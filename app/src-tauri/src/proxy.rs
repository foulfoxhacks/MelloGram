//! Connection settings with the parity of Telegram's apps: a list of proxies
//! (SOCKS5 with auth, HTTP, MTProto with plain / dd / ee secrets, WEB),
//! adding from tg://proxy, t.me/proxy and t.me/socks links, latency checks,
//! auto-switch to the fastest working proxy, the "use proxy for calls" flag,
//! the sponsored proxy channel (help.getPromoData), the connection status and
//! per-network data-saver profiles.
//!
//! Every proxy is carried by the loopback relay in
//! `mellogram_telegram::proxy::relay`. Once the relay carries the connection,
//! switching proxies (or back to a direct connection) takes effect at once;
//! only the very first switch from "no relay" needs a reconnect.
//!
//! The list lives in `connectivity.json`; passwords and MTProxy secrets are
//! kept in the sealed secret store under `proxy:<id>`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use mellogram_telegram::proxy::relay::{self, Health, Relay, RelayConfig, Upstream};
use mellogram_telegram::proxy::{parse_link, MtMode, MtSecret, PromoInfo, ProxySpec};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

const FILE: &str = "connectivity.json";
const MAX_PROXIES: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StoredProxy {
    pub id: String,
    /// Credentials removed (they are in the secret store).
    pub spec: ProxySpec,
    #[serde(default)]
    pub added_at: u64,
}

/// Auto-download limits per network type, applied to the media settings when
/// the network changes (Telegram's "Data and storage → Automatic download").
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DataPrefs {
    /// Telegram's "Data saver": nothing downloads or autoplays by itself.
    #[serde(default)]
    pub data_saver: bool,
    #[serde(default = "wifi_mb")]
    pub wifi_mb: u32,
    #[serde(default = "cellular_mb")]
    pub cellular_mb: u32,
    #[serde(default)]
    pub autoplay_on_cellular: bool,
    /// Follow the system "reduce data usage" hint (Save-Data).
    #[serde(default = "yes")]
    pub follow_system_saver: bool,
    /// Saved at least once. Until then the Wi-Fi limit follows the single
    /// limit from Media & Storage, so an older install keeps its choice.
    #[serde(default)]
    pub customized: bool,
}

fn wifi_mb() -> u32 {
    15
}
fn cellular_mb() -> u32 {
    1
}
fn yes() -> bool {
    true
}

impl Default for DataPrefs {
    fn default() -> Self {
        Self { data_saver: false, wifi_mb: wifi_mb(), cellular_mb: cellular_mb(), autoplay_on_cellular: false, follow_system_saver: true, customized: false }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Connectivity {
    #[serde(default)]
    pub proxies: Vec<StoredProxy>,
    /// Use the selected proxy (off: direct connection).
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub selected: Option<String>,
    #[serde(default)]
    pub auto_switch: bool,
    /// For the calls module: route call signalling/relays through the proxy.
    #[serde(default)]
    pub use_for_calls: bool,
    #[serde(default)]
    pub data: DataPrefs,
}

static LOCK: Mutex<()> = Mutex::new(());
static RELAY: OnceLock<Arc<Relay>> = OnceLock::new();
static RELAY_IN_USE: AtomicBool = AtomicBool::new(false);
static RELAY_START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn load(dir: &Path) -> Connectivity {
    std::fs::read_to_string(dir.join(FILE)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(dir: &Path, c: &Connectivity) -> R<()> {
    let text = serde_json::to_string_pretty(c).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{FILE}.tmp"));
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, dir.join(FILE)).map_err(|e| e.to_string())
}

fn update<T>(state: &AppState, f: impl FnOnce(&mut Connectivity) -> R<T>) -> R<T> {
    let _g = LOCK.lock().unwrap();
    let mut c = load(&state.dir);
    let out = f(&mut c)?;
    save(&state.dir, &c)?;
    Ok(out)
}

fn secret_name(id: &str) -> String {
    format!("proxy:{id}")
}

fn new_id() -> String {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).expect("system random source");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The stored proxy with its secret put back.
fn full_spec(state: &AppState, p: &StoredProxy) -> ProxySpec {
    p.spec.with_secret(state.secrets.get(&secret_name(&p.id)).map(|s| s.to_string()))
}

/// Same host, port and kind (and user): adding it again updates it instead.
fn same_proxy(a: &ProxySpec, b: &ProxySpec) -> bool {
    let user = |s: &ProxySpec| match s {
        ProxySpec::Socks5 { username, .. } | ProxySpec::Http { username, .. } => username.clone(),
        _ => None,
    };
    a.kind() == b.kind() && a.host().eq_ignore_ascii_case(b.host()) && a.port() == b.port() && user(a) == user(b)
}

/// Routes for the relay: the selected proxy first, then the rest.
pub fn relay_config(c: &Connectivity, full: impl Fn(&StoredProxy) -> ProxySpec, obfuscate: bool, legacy: Option<ProxySpec>) -> Option<RelayConfig> {
    if c.enabled && !c.proxies.is_empty() {
        let selected = c.selected.as_deref().and_then(|id| c.proxies.iter().find(|p| p.id == id)).or(c.proxies.first())?;
        let mut upstreams = vec![Upstream { id: selected.id.clone(), spec: Some(full(selected)) }];
        upstreams.extend(c.proxies.iter().filter(|p| p.id != selected.id).map(|p| Upstream { id: p.id.clone(), spec: Some(full(p)) }));
        return Some(RelayConfig { upstreams, auto_switch: c.auto_switch, obfuscate });
    }
    legacy.map(|spec| RelayConfig { upstreams: vec![Upstream { id: "legacy".into(), spec: Some(spec) }], auto_switch: false, obfuscate })
}

/// The proxy from the older single-URL setting (Network & Tunnels), if any.
fn legacy_spec(state: &AppState, stored: Option<String>) -> Option<ProxySpec> {
    let url = crate::network::proxy_for_connect(state, stored)?;
    parse_link(&url).ok()
}

async fn relay() -> R<Arc<Relay>> {
    if let Some(r) = RELAY.get() {
        return Ok(Arc::clone(r));
    }
    let _g = RELAY_START.lock().await;
    if let Some(r) = RELAY.get() {
        return Ok(Arc::clone(r));
    }
    let r = Relay::start().await.map_err(|e| format!("could not start the proxy relay: {e}"))?;
    let _ = RELAY.set(Arc::clone(&r));
    Ok(r)
}

fn desired(state: &AppState) -> Option<RelayConfig> {
    let net = state.store.lock().unwrap().settings.network.clone();
    let c = load(&state.dir);
    relay_config(&c, |p| full_spec(state, p), net.obfuscated_transport, legacy_spec(state, net.proxy_url))
}

/// Called by the connect path: the proxy URL for grammers and whether it is
/// the relay.
pub async fn route_for_connect(state: &AppState) -> (Option<String>, bool) {
    let Some(cfg) = desired(state) else {
        RELAY_IN_USE.store(false, Ordering::Relaxed);
        return (None, false);
    };
    match relay().await {
        Ok(r) => {
            r.set_config(cfg);
            RELAY_IN_USE.store(true, Ordering::Relaxed);
            (Some(r.socks_url()), true)
        }
        Err(e) => {
            tracing::warn!("{e}; connecting directly");
            RELAY_IN_USE.store(false, Ordering::Relaxed);
            (None, false)
        }
    }
}

/// Teaches the relay the DC addresses of the account just connected.
pub fn learn_dcs(tg: Arc<mellogram_telegram::Telegram>) {
    if !RELAY_IN_USE.load(Ordering::Relaxed) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        match tg.dc_addresses().await {
            Ok(list) => {
                if let Some(r) = RELAY.get() {
                    r.learn_dcs(&list);
                }
            }
            Err(e) => tracing::debug!("could not read Telegram's DC list: {e}"),
        }
    });
}

/// Applies saved changes. Returns true when a reconnect is needed.
fn apply(state: &AppState) -> bool {
    let cfg = desired(state);
    if RELAY_IN_USE.load(Ordering::Relaxed) {
        if let Some(r) = RELAY.get() {
            let obfuscate = state.store.lock().unwrap().settings.network.obfuscated_transport;
            // No proxy any more: the relay keeps carrying, straight to Telegram.
            r.set_config(cfg.unwrap_or(RelayConfig { upstreams: vec![Upstream { id: "direct".into(), spec: None }], auto_switch: false, obfuscate }));
            return false;
        }
    }
    cfg.is_some()
}

/// The proxy calls should use, with its credentials (for the calls module):
/// the selected proxy, or the older single SOCKS5 setting, while "Use proxy
/// for calls" is on.
pub fn calls_proxy(state: &AppState) -> Option<ProxySpec> {
    let c = load(&state.dir);
    if !c.use_for_calls {
        return None;
    }
    let legacy = || {
        let stored = state.store.lock().unwrap().settings.network.proxy_url.clone();
        legacy_spec(state, stored)
    };
    calls_route(&c, legacy).map(|p| match p {
        CallsRoute::Saved(p) => full_spec(state, p),
        CallsRoute::Legacy(spec) => spec,
    })
}

enum CallsRoute<'a> {
    Saved(&'a StoredProxy),
    Legacy(ProxySpec),
}

/// Which proxy calls follow: none unless "Use proxy for calls" is on and a
/// proxy actually carries the connection.
fn calls_route(c: &Connectivity, legacy: impl FnOnce() -> Option<ProxySpec>) -> Option<CallsRoute<'_>> {
    if !c.use_for_calls {
        return None;
    }
    if c.enabled {
        let selected = c.selected.as_deref().and_then(|id| c.proxies.iter().find(|p| p.id == id)).or(c.proxies.first());
        if let Some(p) = selected {
            return Some(CallsRoute::Saved(p));
        }
    }
    legacy().map(CallsRoute::Legacy)
}

/// For `call_capabilities`: calls go through TURN relays only.
pub fn calls_use_proxy(state: &AppState) -> bool {
    calls_proxy(state).is_some()
}

// ---- views --------------------------------------------------------------------------

#[derive(Serialize)]
pub struct ProxyView {
    id: String,
    kind: &'static str,
    host: String,
    port: u16,
    address: String,
    username: Option<String>,
    has_secret: bool,
    connectable: bool,
    /// "plain", "dd" (random padding) or "faketls" for MTProto proxies.
    mode: Option<&'static str>,
    tls_domain: Option<String>,
    health: Option<Health>,
    active: bool,
}

fn view(spec: &ProxySpec, id: &str, has_secret: bool, health: Option<Health>, active: bool) -> ProxyView {
    let (mode, tls_domain) = match spec {
        ProxySpec::Mtproto { secret, .. } => match MtSecret::parse(secret).map(|s| s.mode) {
            Ok(MtMode::Plain) => (Some("plain"), None),
            Ok(MtMode::Padded) => (Some("dd"), None),
            Ok(MtMode::FakeTls { domain }) => (Some("faketls"), Some(domain)),
            Err(_) => (None, None),
        },
        _ => (None, None),
    };
    let username = match spec {
        ProxySpec::Socks5 { username, .. } | ProxySpec::Http { username, .. } => username.clone(),
        _ => None,
    };
    ProxyView {
        id: id.to_owned(),
        kind: spec.kind(),
        host: spec.host().to_owned(),
        port: spec.port(),
        address: spec.address(),
        username,
        has_secret,
        connectable: spec.connectable(),
        mode,
        tls_domain,
        health,
        active,
    }
}

#[derive(Serialize)]
pub struct ProxySettingsView {
    enabled: bool,
    selected: Option<String>,
    auto_switch: bool,
    use_for_calls: bool,
    obfuscated_transport: bool,
    proxies: Vec<ProxyView>,
    /// The relay carries the Telegram connection (switches apply at once).
    live: bool,
    /// The older single SOCKS5 URL from Network & Tunnels, without password.
    legacy_proxy: Option<String>,
}

#[tauri::command]
pub fn proxy_settings(state: S<'_>) -> ProxySettingsView {
    let c = load(&state.dir);
    let net = state.store.lock().unwrap().settings.network.clone();
    let (health, active) = RELAY.get().map(|r| (r.health(), r.active())).unwrap_or_default();
    let live = RELAY_IN_USE.load(Ordering::Relaxed);
    ProxySettingsView {
        enabled: c.enabled,
        selected: c.selected.clone(),
        auto_switch: c.auto_switch,
        use_for_calls: c.use_for_calls,
        obfuscated_transport: net.obfuscated_transport,
        proxies: c
            .proxies
            .iter()
            .map(|p| view(&p.spec, &p.id, state.secrets.has(&secret_name(&p.id)), health.get(&p.id).cloned(), live && c.enabled && active.as_deref() == Some(&p.id)))
            .collect(),
        live,
        legacy_proxy: net.proxy_url.map(|u| crate::network::split_password(&u).0),
    }
}

/// Parses a link for the "Add proxy?" confirmation, without echoing secrets.
#[tauri::command]
pub fn proxy_parse_link(link: String) -> R<ProxyView> {
    let spec = parse_link(&link)?;
    let has = spec.secret().is_some_and(|s| !s.is_empty());
    Ok(view(&spec, "", has, None, false))
}

#[derive(Deserialize)]
pub struct ProxyInput {
    /// A link or URL; or the fields below.
    link: Option<String>,
    kind: Option<String>,
    host: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    /// Password or MTProxy secret. Empty when editing keeps the saved one.
    secret: Option<String>,
}

fn spec_from_input(input: &ProxyInput) -> R<ProxySpec> {
    if let Some(link) = input.link.as_deref().map(str::trim).filter(|l| !l.is_empty()) {
        return parse_link(link);
    }
    let host = input.host.clone().unwrap_or_default().trim().trim_start_matches('[').trim_end_matches(']').to_owned();
    let port = input.port.unwrap_or(0);
    let username = input.username.clone().map(|u| u.trim().to_owned()).filter(|u| !u.is_empty());
    let secret = input.secret.clone().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    let spec = match input.kind.as_deref() {
        Some("socks5") => ProxySpec::Socks5 { host, port, username, password: secret },
        Some("http") => ProxySpec::Http { host, port, username, password: secret },
        Some("mtproto") => ProxySpec::Mtproto { host, port, secret: secret.map(|s| MtSecret::parse(&s).map(|m| m.to_hex())).transpose()?.unwrap_or_default() },
        Some("web") => ProxySpec::Web { host: host.to_ascii_lowercase(), secret: secret.unwrap_or_default() },
        _ => return Err("choose a proxy type".into()),
    };
    Ok(spec)
}

/// Adds a proxy (or updates `id`). Returns its id.
#[tauri::command]
pub fn proxy_save(state: S<'_>, id: Option<String>, proxy: ProxyInput) -> R<String> {
    let mut spec = spec_from_input(&proxy)?;
    let id = update(&state, |c| {
        let existing = id.as_deref().and_then(|i| c.proxies.iter().position(|p| p.id == i)).or_else(|| c.proxies.iter().position(|p| same_proxy(&p.spec, &spec)));
        // Editing without retyping the secret keeps the saved one.
        if spec.secret().is_none_or(str::is_empty) {
            if let Some(i) = existing {
                if let Some(saved) = state.secrets.get(&secret_name(&c.proxies[i].id)) {
                    spec = spec.with_secret(Some(saved.to_string()));
                }
            }
        }
        spec.validate()?;
        let id = match existing {
            Some(i) => {
                c.proxies[i].spec = spec.with_secret(None);
                c.proxies[i].id.clone()
            }
            None => {
                if c.proxies.len() >= MAX_PROXIES {
                    return Err(format!("at most {MAX_PROXIES} proxies can be saved"));
                }
                let id = new_id();
                c.proxies.push(StoredProxy { id: id.clone(), spec: spec.with_secret(None), added_at: now() });
                id
            }
        };
        match spec.secret().filter(|s| !s.is_empty()) {
            Some(s) => state.secrets.set(&secret_name(&id), s)?,
            None => state.secrets.delete(&secret_name(&id)),
        }
        if c.selected.is_none() {
            c.selected = Some(id.clone());
        }
        Ok(id)
    })?;
    apply(&state);
    Ok(id)
}

#[tauri::command]
pub fn proxy_remove(state: S<'_>, id: String) -> R<bool> {
    update(&state, |c| {
        c.proxies.retain(|p| p.id != id);
        if c.selected.as_deref() == Some(&id) {
            c.selected = c.proxies.first().map(|p| p.id.clone());
        }
        if c.proxies.is_empty() {
            c.enabled = false;
        }
        Ok(())
    })?;
    state.secrets.delete(&secret_name(&id));
    Ok(apply(&state))
}

#[derive(Serialize)]
pub struct Applied {
    /// Restart the connection to take effect (first switch to a proxy).
    reconnect_needed: bool,
}

/// Selects a proxy and turns proxies on (`None`: direct connection).
#[tauri::command]
pub fn proxy_select(state: S<'_>, id: Option<String>) -> R<Applied> {
    update(&state, |c| {
        match &id {
            Some(id) => {
                if !c.proxies.iter().any(|p| &p.id == id) {
                    return Err("that proxy is not in the list".into());
                }
                c.selected = Some(id.clone());
                c.enabled = true;
            }
            None => c.enabled = false,
        }
        Ok(())
    })?;
    Ok(Applied { reconnect_needed: apply(&state) })
}

#[derive(Deserialize)]
pub struct ProxyOptions {
    enabled: Option<bool>,
    auto_switch: Option<bool>,
    use_for_calls: Option<bool>,
}

#[tauri::command]
pub fn proxy_set_options(state: S<'_>, options: ProxyOptions) -> R<Applied> {
    update(&state, |c| {
        if let Some(v) = options.enabled {
            if v && c.proxies.is_empty() {
                return Err("add a proxy first".into());
            }
            c.enabled = v;
        }
        if let Some(v) = options.auto_switch {
            c.auto_switch = v;
        }
        if let Some(v) = options.use_for_calls {
            c.use_for_calls = v;
        }
        Ok(())
    })?;
    Ok(Applied { reconnect_needed: apply(&state) })
}

/// Checks one proxy (or all, plus the direct route as `direct`) and returns
/// the latest results by id.
#[tauri::command]
pub async fn proxy_check(state: S<'_>, id: Option<String>) -> R<HashMap<String, Health>> {
    let c = load(&state.dir);
    let obfuscate = state.store.lock().unwrap().settings.network.obfuscated_transport;
    let targets: Vec<(String, Option<ProxySpec>)> = match &id {
        Some(id) => vec![(id.clone(), Some(full_spec(&state, c.proxies.iter().find(|p| &p.id == id).ok_or("that proxy is not in the list")?)))],
        None => std::iter::once(("direct".to_owned(), None)).chain(c.proxies.iter().map(|p| (p.id.clone(), Some(full_spec(&state, p))))).collect(),
    };
    let r = relay().await?;
    let tasks: Vec<_> = targets
        .into_iter()
        .map(|(id, spec)| {
            tauri::async_runtime::spawn(async move {
                let res = match &spec {
                    Some(s) => relay::ping(s, obfuscate).await,
                    None => relay::ping_direct(obfuscate).await,
                };
                (id, res)
            })
        })
        .collect();
    for t in tasks {
        if let Ok((id, res)) = t.await {
            r.record(&id, &res);
        }
    }
    Ok(r.health())
}

/// A shareable link (contains the secret: the UI asks first).
#[tauri::command]
pub fn proxy_share_link(state: S<'_>, id: String) -> R<String> {
    let c = load(&state.dir);
    let p = c.proxies.iter().find(|p| p.id == id).ok_or("that proxy is not in the list")?;
    Ok(full_spec(&state, p).to_link())
}

/// Reconnects the active account (the UI reloads afterwards).
#[tauri::command]
pub async fn proxy_reconnect(state: S<'_>) -> R<()> {
    state.reopen_account().await;
    Ok(())
}

#[derive(Serialize)]
pub struct CallsProxyView {
    enabled: bool,
    kind: Option<&'static str>,
    address: Option<String>,
}

/// What the calls module should use (no credentials in the view).
#[tauri::command]
pub fn proxy_for_calls(state: S<'_>) -> CallsProxyView {
    match calls_proxy(&state) {
        Some(p) => CallsProxyView { enabled: true, kind: Some(p.kind()), address: Some(p.address()) },
        None => CallsProxyView { enabled: false, kind: None, address: None },
    }
}

// ---- sponsored channel --------------------------------------------------------------

static PROMO: Mutex<Option<(PromoInfo, u64)>> = Mutex::new(None);

/// `help.getPromoData`, cached until Telegram's `expires`.
#[tauri::command]
pub async fn proxy_promo(state: S<'_>) -> R<PromoInfo> {
    if let Some((info, until)) = PROMO.lock().unwrap().clone() {
        if now() < until {
            return Ok(info);
        }
    }
    let tg = state.telegram().await?;
    let info = tg.promo_data().await.map_err(|e| e.to_string())?;
    // At least a minute, at most an hour between asks.
    let until = (info.expires.max(0) as u64).clamp(now() + 60, now() + 3600);
    *PROMO.lock().unwrap() = Some((info.clone(), until));
    Ok(info)
}

/// Hides a public service announcement. A proxy sponsor cannot be hidden
/// (Telegram's terms); it goes away with the proxy.
#[tauri::command]
pub async fn proxy_hide_promo(state: S<'_>, chat_id: i64) -> R<()> {
    let cached = PROMO.lock().unwrap().clone();
    if cached.as_ref().is_some_and(|(i, _)| i.proxy && i.chat_id == Some(chat_id)) {
        return Err("a proxy's sponsored channel cannot be hidden; turn the proxy off instead".into());
    }
    let tg = state.telegram().await?;
    tg.hide_promo(chat_id).await.map_err(|e| e.to_string())?;
    *PROMO.lock().unwrap() = None;
    Ok(())
}

// ---- status and data saver ----------------------------------------------------------

#[derive(Serialize)]
pub struct ConnectionStatus {
    /// "connected", "connecting" or "offline" (no client yet).
    state: &'static str,
    /// Kind and address of the proxy carrying the connection.
    proxy: Option<ProxyView>,
    /// Connections the relay carries right now.
    relay_connections: usize,
}

#[tauri::command]
pub async fn connection_status(state: S<'_>) -> R<ConnectionStatus> {
    let has_client = state.tg.lock().await.is_some();
    let stale = state.connection_stale.load(Ordering::Relaxed);
    let st = match (has_client, stale) {
        (true, false) => "connected",
        (true, true) => "connecting",
        (false, _) => "offline",
    };
    let mut proxy = None;
    let mut relay_connections = 0;
    if RELAY_IN_USE.load(Ordering::Relaxed) {
        if let Some(r) = RELAY.get() {
            relay_connections = r.open_connections();
            let c = load(&state.dir);
            if let Some(id) = r.active() {
                if let Some(p) = c.proxies.iter().find(|p| p.id == id).filter(|_| c.enabled) {
                    proxy = Some(view(&p.spec, &p.id, false, r.health().get(&id).cloned(), true));
                }
            }
        }
    }
    let st = if st == "connected" && RELAY_IN_USE.load(Ordering::Relaxed) && relay_connections == 0 { "connecting" } else { st };
    Ok(ConnectionStatus { state: st, proxy, relay_connections })
}

/// The saved data prefs, with the Wi-Fi limit taken from Media & Storage
/// until the user saves this page once.
fn effective_prefs(state: &AppState) -> DataPrefs {
    let media_mb = state.store.lock().unwrap().settings.media.auto_download_mb;
    seeded(load(&state.dir).data, media_mb)
}

pub fn seeded(prefs: DataPrefs, media_mb: u32) -> DataPrefs {
    if prefs.customized {
        prefs
    } else {
        DataPrefs { wifi_mb: media_mb.min(200), ..prefs }
    }
}

#[tauri::command]
pub fn get_data_prefs(state: S<'_>) -> DataPrefs {
    effective_prefs(&state)
}

#[tauri::command]
pub fn set_data_prefs(state: S<'_>, prefs: DataPrefs) -> R<()> {
    let prefs = DataPrefs { wifi_mb: prefs.wifi_mb.min(200), cellular_mb: prefs.cellular_mb.min(200), customized: true, ..prefs };
    update(&state, |c| {
        c.data = prefs;
        Ok(())
    })
}

/// The auto-download limit (MB) for the network the webview reports
/// (`navigator.connection.type` / `effectiveType`) and its Save-Data hint.
#[tauri::command]
pub fn auto_download_limit(state: S<'_>, network: String, save_data: bool) -> u32 {
    auto_download_for(&effective_prefs(&state), &network, save_data)
}

/// The auto-download limit (MB) for a network type and the saver flags.
pub fn auto_download_for(prefs: &DataPrefs, network: &str, system_saver: bool) -> u32 {
    if prefs.data_saver || (prefs.follow_system_saver && system_saver) {
        return 0;
    }
    match network {
        "cellular" | "2g" | "3g" | "slow-2g" => prefs.cellular_mb,
        _ => prefs.wifi_mb,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sp(id: &str, host: &str) -> StoredProxy {
        StoredProxy { id: id.into(), spec: ProxySpec::Socks5 { host: host.into(), port: 1080, username: None, password: None }, added_at: 0 }
    }

    #[test]
    fn relay_config_puts_selected_first() {
        let mut c = Connectivity { proxies: vec![sp("a", "a.example"), sp("b", "b.example")], selected: Some("b".into()), ..Default::default() };
        let full = |p: &StoredProxy| p.spec.clone();
        assert!(relay_config(&c, full, true, None).is_none(), "off means direct");
        c.enabled = true;
        let cfg = relay_config(&c, full, true, None).unwrap();
        assert_eq!(cfg.upstreams.iter().map(|u| u.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        c.selected = Some("gone".into());
        assert_eq!(relay_config(&c, full, true, None).unwrap().upstreams[0].id, "a");
        c.enabled = false;
        let legacy = ProxySpec::Socks5 { host: "127.0.0.1".into(), port: 9050, username: None, password: None };
        assert_eq!(relay_config(&c, full, false, Some(legacy)).unwrap().upstreams[0].id, "legacy");
    }

    #[test]
    fn calls_follow_the_proxy_only_when_asked() {
        let legacy = || Some(ProxySpec::Socks5 { host: "127.0.0.1".into(), port: 9050, username: None, password: None });
        let mut c = Connectivity { proxies: vec![sp("a", "a.example"), sp("b", "b.example")], selected: Some("b".into()), enabled: true, ..Default::default() };
        assert!(calls_route(&c, legacy).is_none(), "off by default, as in Telegram");
        c.use_for_calls = true;
        assert!(matches!(calls_route(&c, legacy), Some(CallsRoute::Saved(p)) if p.id == "b"));
        c.enabled = false;
        assert!(matches!(calls_route(&c, legacy), Some(CallsRoute::Legacy(_))), "older single proxy setting");
        assert!(calls_route(&c, || None).is_none(), "direct connection: calls direct too");
    }

    #[test]
    fn duplicates_are_recognised() {
        let a = ProxySpec::Mtproto { host: "Proxy.Example".into(), port: 443, secret: "x".into() };
        let b = ProxySpec::Mtproto { host: "proxy.example".into(), port: 443, secret: "y".into() };
        assert!(same_proxy(&a, &b));
        assert!(!same_proxy(&a, &ProxySpec::Socks5 { host: "proxy.example".into(), port: 443, username: None, password: None }));
    }

    #[test]
    fn input_forms() {
        let link = ProxyInput { link: Some("tg://socks?server=h.example&port=1&user=u&pass=p".into()), kind: None, host: None, port: None, username: None, secret: None };
        assert_eq!(spec_from_input(&link).unwrap().kind(), "socks5");
        let form = ProxyInput { link: None, kind: Some("mtproto".into()), host: Some("h.example".into()), port: Some(443), username: None, secret: Some("DD00112233445566778899AABBCCDDEEFF".into()) };
        let ProxySpec::Mtproto { secret, .. } = spec_from_input(&form).unwrap() else { panic!() };
        assert_eq!(secret, "dd00112233445566778899aabbccddeeff");
        let bad = ProxyInput { link: None, kind: None, host: None, port: None, username: None, secret: None };
        assert!(spec_from_input(&bad).is_err());
    }

    #[test]
    fn data_saver_profiles() {
        let p = DataPrefs::default();
        assert_eq!(auto_download_for(&p, "wifi", false), 15);
        assert_eq!(auto_download_for(&p, "cellular", false), 1);
        assert_eq!(auto_download_for(&p, "3g", false), 1);
        assert_eq!(auto_download_for(&p, "wifi", true), 0, "system saver followed");
        let off = DataPrefs { follow_system_saver: false, ..p.clone() };
        assert_eq!(auto_download_for(&off, "wifi", true), 15);
        assert_eq!(auto_download_for(&DataPrefs { data_saver: true, ..p.clone() }, "wifi", false), 0);
        assert_eq!(seeded(p.clone(), 8).wifi_mb, 8, "older installs keep their Media & Storage limit");
        assert_eq!(seeded(DataPrefs { customized: true, ..p }, 8).wifi_mb, 15);
    }

    #[test]
    fn file_round_trip_and_defaults() {
        let c: Connectivity = serde_json::from_str("{}").unwrap();
        assert!(!c.enabled);
        assert_eq!(c.data, DataPrefs::default());
        let c = Connectivity { proxies: vec![sp("a", "a.example")], enabled: true, selected: Some("a".into()), ..Default::default() };
        let back: Connectivity = serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        assert_eq!(back, c);
    }
}
