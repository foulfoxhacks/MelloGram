//! Telegram secret chats (experimental, off by default).
//!
//! Telegram's own end-to-end chats, interoperable with official apps that
//! support them (Telegram Desktop does not; Android, iOS and others do). Not
//! to be confused with MelloGram's in-app overlay (`e2e.rs`), which encrypts
//! inside ordinary cloud chats.
//!
//! The protocol lives in `mellogram-secret`; Telegram calls in
//! `mellogram_telegram::secret`. This module keeps per-account state and the
//! decrypted messages, sealed at rest with the install's device key under
//! `<config>/secret-chats/<account slot>/vault.sealed`. That folder is never
//! part of a settings backup or export, and the device key never leaves the
//! device, so a secret chat exists only here, as in Telegram's own apps.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use base64::Engine as _;
use mellogram_core::format::{EntityKind as CoreKind, TextEntity};
use mellogram_secret::chat::{Event, Outgoing, MIN_LAYER};
use mellogram_secret::tl::{self, Action, DecryptedMessage, DocAttr, Entity, EntityKind, FileKey, Media, TextMessage};
use mellogram_secret::{dh, DhConfig, FileSecret, KeyPair, SecretChat, Status};
use mellogram_telegram::secret::{EncChat, EncFile, SecretUpdate, UploadedEnc};
use mellogram_telegram::Telegram;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, Mutex as AsyncMutex};
use zeroize::Zeroizing;

use crate::state::AppState;

type R<T> = Result<T, String>;
type S<'a> = State<'a, Arc<AppState>>;
type SC<'a> = State<'a, Arc<SecretChats>>;

/// Shown wherever the feature can be switched on.
pub const WARNING: &str = "Experimental. This is an independent implementation of Telegram's secret chat protocol and has not had an external security review. Do not rely on it for anything sensitive yet.";

/// Largest file sent from the page (base64 over IPC).
const MAX_SEND: usize = 20 * 1024 * 1024;
/// Largest file downloaded and decrypted for viewing.
const MAX_DOWNLOAD: u64 = 64 * 1024 * 1024;
/// Largest thumbnail embedded in a message.
const MAX_THUMB: usize = 64 * 1024;
/// Messages kept per chat on this device.
const MAX_MESSAGES: usize = 5000;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}

fn unb64(s: &str, max: usize, what: &str) -> R<Vec<u8>> {
    if s.len() > max / 3 * 4 + 8 {
        return Err(format!("{what} is too large"));
    }
    base64::engine::general_purpose::STANDARD.decode(s.trim()).map_err(|_| format!("{what} is not valid base64"))
}

fn parse_id(s: &str) -> R<i64> {
    s.trim().parse().map_err(|_| "invalid message id".to_string())
}

// ---- stored state ---------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
struct StoredMsg {
    random_id: i64,
    out: bool,
    date: i32,
    text: String,
    entities: Vec<Entity>,
    media: Option<Media>,
    file: Option<EncFile>,
    reply_to: Option<i64>,
    ttl: i32,
    expires_at: Option<i64>,
    read: bool,
    /// A notice ("timer set", "screenshot taken") rather than a message.
    service: Option<String>,
}

impl StoredMsg {
    fn notice(text: impl Into<String>, out: bool) -> Self {
        let random_id = mellogram_secret::random_i64().unwrap_or(1);
        StoredMsg { random_id, out, date: now() as i32, text: String::new(), entities: Vec::new(), media: None, file: None, reply_to: None, ttl: 0, expires_at: None, read: true, service: Some(text.into()) }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    chat: SecretChat,
    peer_name: String,
    messages: Vec<StoredMsg>,
    unread: u32,
}

impl Entry {
    fn push(&mut self, m: StoredMsg) {
        if self.messages.iter().any(|x| x.random_id == m.random_id) {
            return;
        }
        self.messages.push(m);
        if self.messages.len() > MAX_MESSAGES {
            let extra = self.messages.len() - MAX_MESSAGES;
            self.messages.drain(..extra);
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Vault {
    dh: Option<DhConfig>,
    chats: Vec<Entry>,
}

impl Vault {
    fn entry(&mut self, id: i32) -> R<&mut Entry> {
        self.chats.iter_mut().find(|e| e.chat.id == id).ok_or_else(|| "no such secret chat on this device".to_string())
    }
}

#[derive(Default)]
struct Inner {
    slot: Option<u32>,
    vault: Vault,
}

pub struct SecretChats {
    app: AppHandle,
    dir: PathBuf,
    enabled: AtomicBool,
    inner: AsyncMutex<Inner>,
    tx: mpsc::UnboundedSender<SecretUpdate>,
}

/// Queues a secret-chat update from the update loop. Updates are handled one
/// at a time, in order, by a single worker (sequence numbers depend on it).
pub fn on_update(app: &AppHandle, update: SecretUpdate) {
    if let Some(sc) = app.try_state::<Arc<SecretChats>>() {
        let _ = sc.tx.send(update);
    }
}

// ---- views for the page ----------------------------------------------------------------

#[derive(Serialize)]
pub struct ChatView {
    id: i32,
    peer_user_id: i64,
    peer_name: String,
    status: Status,
    originator: bool,
    ttl: i32,
    unread: u32,
    last_text: String,
    last_date: i32,
    close_reason: Option<String>,
    peer_layer: i32,
    created: i64,
}

#[derive(Serialize)]
pub struct MediaView {
    kind: &'static str,
    mime: Option<String>,
    size: Option<i64>,
    name: Option<String>,
    duration: Option<i32>,
    w: Option<i32>,
    h: Option<i32>,
    caption: Option<String>,
    /// Inline thumbnail as a data: URL.
    thumb: Option<String>,
    /// Can be downloaded and decrypted with `secret_open_media`.
    downloadable: bool,
    /// Sticker emoji, contact name, venue title, link…
    label: Option<String>,
    lat: Option<f64>,
    long: Option<f64>,
}

#[derive(Serialize)]
pub struct MsgView {
    random_id: String,
    out: bool,
    date: i32,
    text: String,
    entities: Vec<TextEntity>,
    media: Option<MediaView>,
    reply_to: Option<String>,
    ttl: i32,
    expires_at: Option<i64>,
    read: bool,
    service: Option<String>,
}

#[derive(Serialize)]
pub struct StatusView {
    enabled: bool,
    warning: &'static str,
    chats: Vec<ChatView>,
}

#[derive(Serialize)]
pub struct KeyView {
    /// 144 colour indices (0–3), 12 per row.
    grid: Vec<u8>,
    hex: String,
    fingerprint: String,
    peer_layer: i32,
    my_layer: i32,
    rekeying: bool,
}

#[derive(Serialize)]
pub struct OpenedMedia {
    mime: String,
    name: String,
    data: String,
}

fn chat_view(e: &Entry) -> ChatView {
    let last = e.messages.last();
    ChatView {
        id: e.chat.id,
        peer_user_id: e.chat.peer_user_id,
        peer_name: e.peer_name.clone(),
        status: e.chat.status,
        originator: e.chat.originator,
        ttl: e.chat.ttl,
        unread: e.unread,
        last_text: last.map(preview).unwrap_or_default(),
        last_date: last.map(|m| m.date).unwrap_or(e.chat.created as i32),
        close_reason: e.chat.close_reason.clone(),
        peer_layer: e.chat.peer_layer,
        created: e.chat.created,
    }
}

fn preview(m: &StoredMsg) -> String {
    if let Some(s) = &m.service {
        return s.clone();
    }
    if !m.text.is_empty() {
        return m.text.chars().take(80).collect::<String>().replace('\n', " ");
    }
    match m.media.as_ref().map(media_kind) {
        Some("photo") => "🖼 Photo".into(),
        Some("voice") => "🎤 Voice message".into(),
        Some("video" | "round") => "🎬 Video".into(),
        Some("sticker") => "Sticker".into(),
        Some(_) => "📎 Attachment".into(),
        None => String::new(),
    }
}

fn media_kind(m: &Media) -> &'static str {
    match m {
        Media::Empty => "empty",
        Media::Photo { .. } => "photo",
        Media::Video { .. } => "video",
        Media::Audio { .. } => "audio",
        Media::Geo { .. } => "geo",
        Media::Contact { .. } => "contact",
        Media::Venue { .. } => "venue",
        Media::WebPage { .. } => "webpage",
        Media::ExternalDocument { .. } => "sticker",
        Media::Document { attributes, .. } => {
            for a in attributes {
                match a {
                    DocAttr::Audio { voice: true, .. } => return "voice",
                    DocAttr::Audio { .. } => return "audio",
                    DocAttr::Video { round: true, .. } => return "round",
                    DocAttr::Video { .. } => return "video",
                    DocAttr::Sticker { .. } => return "sticker",
                    DocAttr::Animated => return "gif",
                    _ => {}
                }
            }
            "file"
        }
    }
}

fn thumb_url(bytes: &[u8]) -> Option<String> {
    (!bytes.is_empty() && bytes.len() <= MAX_THUMB).then(|| format!("data:image/jpeg;base64,{}", b64(bytes)))
}

fn media_view(m: &Media, has_file: bool) -> MediaView {
    let mut v = MediaView { kind: media_kind(m), mime: None, size: None, name: None, duration: None, w: None, h: None, caption: None, thumb: None, downloadable: false, label: None, lat: None, long: None };
    match m {
        Media::Photo { thumb, w, h, size, caption, .. } => {
            (v.thumb, v.w, v.h, v.size, v.caption, v.mime) = (thumb_url(thumb), Some(*w), Some(*h), Some(*size), Some(caption.clone()), Some("image/jpeg".into()));
        }
        Media::Video { thumb, duration, mime, w, h, size, caption, .. } => {
            (v.thumb, v.duration, v.mime, v.w, v.h, v.size, v.caption) = (thumb_url(thumb), Some(*duration), Some(mime.clone()), Some(*w), Some(*h), Some(*size), Some(caption.clone()));
        }
        Media::Document { thumb, mime, size, attributes, caption, .. } => {
            (v.thumb, v.mime, v.size, v.caption) = (thumb_url(thumb), Some(mime.clone()), Some(*size), Some(caption.clone()));
            for a in attributes {
                match a {
                    DocAttr::Filename { name } => v.name = Some(name.clone()),
                    DocAttr::Audio { duration, .. } => v.duration = Some(*duration),
                    DocAttr::Video { duration, w, h, .. } => (v.duration, v.w, v.h) = (Some(*duration), Some(*w), Some(*h)),
                    DocAttr::ImageSize { w, h } => (v.w, v.h) = (Some(*w), Some(*h)),
                    DocAttr::Sticker { alt, .. } => v.label = Some(alt.clone()),
                    DocAttr::Animated => {}
                }
            }
        }
        Media::Audio { duration, mime, size, .. } => (v.duration, v.mime, v.size) = (Some(*duration), Some(mime.clone()), Some(*size)),
        Media::Geo { lat, long } => (v.lat, v.long) = (Some(*lat), Some(*long)),
        Media::Contact { phone, first_name, last_name, .. } => v.label = Some(format!("{first_name} {last_name} · {phone}").trim().to_owned()),
        Media::Venue { lat, long, title, address, .. } => (v.lat, v.long, v.label) = (Some(*lat), Some(*long), Some(format!("{title}, {address}"))),
        Media::WebPage { url } => v.label = Some(url.clone()),
        Media::ExternalDocument { mime, size, thumb, attributes, .. } => {
            (v.mime, v.size) = (Some(mime.clone()), Some(i64::from(*size)));
            v.thumb = thumb.bytes.as_deref().and_then(thumb_url);
            for a in attributes {
                if let DocAttr::Sticker { alt, .. } = a {
                    v.label = Some(alt.clone());
                }
            }
        }
        Media::Empty => {}
    }
    v.downloadable = has_file && m.file_key().is_some();
    v
}

fn msg_view(m: &StoredMsg) -> MsgView {
    MsgView {
        random_id: m.random_id.to_string(),
        out: m.out,
        date: m.date,
        text: m.text.clone(),
        entities: entities_to_core(&m.entities),
        media: m.media.as_ref().map(|x| media_view(x, m.file.is_some())),
        reply_to: m.reply_to.map(|r| r.to_string()),
        ttl: m.ttl,
        expires_at: m.expires_at,
        read: m.read,
        service: m.service.clone(),
    }
}

// ---- entity conversion ------------------------------------------------------------------

fn entities_to_core(list: &[Entity]) -> Vec<TextEntity> {
    list.iter()
        .filter_map(|e| {
            let (offset, length) = (u32::try_from(e.offset).ok()?, u32::try_from(e.length).ok().filter(|l| *l > 0)?);
            let (kind, extra) = match &e.kind {
                EntityKind::Unknown => return None,
                EntityKind::Mention => (CoreKind::Mention, None),
                EntityKind::Hashtag => (CoreKind::Hashtag, None),
                EntityKind::BotCommand => (CoreKind::BotCommand, None),
                EntityKind::Url => (CoreKind::Url, None),
                EntityKind::Email => (CoreKind::Email, None),
                EntityKind::Bold => (CoreKind::Bold, None),
                EntityKind::Italic => (CoreKind::Italic, None),
                EntityKind::Code => (CoreKind::Code, None),
                EntityKind::Pre { language } => (CoreKind::Pre, Some(language.clone()).filter(|l| !l.is_empty())),
                EntityKind::TextUrl { url } => (CoreKind::TextUrl, Some(url.clone())),
                EntityKind::Underline => (CoreKind::Underline, None),
                EntityKind::Strike => (CoreKind::Strike, None),
                EntityKind::Blockquote => (CoreKind::Blockquote, None),
                EntityKind::Spoiler => (CoreKind::Spoiler, None),
                EntityKind::CustomEmoji { document_id } => (CoreKind::CustomEmoji, Some(document_id.to_string())),
            };
            Some(TextEntity { kind, offset, length, extra })
        })
        .take(200)
        .collect()
}

fn entities_from_core(list: &[TextEntity]) -> Vec<Entity> {
    list.iter()
        .filter_map(|e| {
            let kind = match e.kind {
                CoreKind::Bold => EntityKind::Bold,
                CoreKind::Italic => EntityKind::Italic,
                CoreKind::Underline => EntityKind::Underline,
                CoreKind::Strike => EntityKind::Strike,
                CoreKind::Spoiler => EntityKind::Spoiler,
                CoreKind::Code => EntityKind::Code,
                CoreKind::Pre => EntityKind::Pre { language: e.extra.clone().unwrap_or_default() },
                CoreKind::TextUrl => EntityKind::TextUrl { url: e.extra.clone()? },
                CoreKind::Url => EntityKind::Url,
                CoreKind::Mention => EntityKind::Mention,
                CoreKind::Hashtag => EntityKind::Hashtag,
                CoreKind::BotCommand => EntityKind::BotCommand,
                CoreKind::Email => EntityKind::Email,
                CoreKind::Blockquote => EntityKind::Blockquote,
                CoreKind::CustomEmoji => EntityKind::CustomEmoji { document_id: e.extra.as_deref()?.parse().ok()? },
                // Not in the secret chat schema.
                CoreKind::MentionName | CoreKind::Cashtag | CoreKind::Phone | CoreKind::Other => return None,
            };
            Some(Entity { offset: i32::try_from(e.offset).ok()?, length: i32::try_from(e.length).ok()?, kind })
        })
        .collect()
}

fn stored_from(m: TextMessage, out: bool, date: i32, file: Option<EncFile>) -> StoredMsg {
    StoredMsg {
        random_id: m.random_id,
        out,
        date,
        text: m.message,
        entities: m.entities,
        // Media that names a file must come with one, or nothing can be shown.
        file: if m.media.as_ref().and_then(Media::file_key).is_some() { file } else { None },
        media: m.media,
        reply_to: m.reply_to_random_id,
        ttl: m.ttl.clamp(0, 365 * 24 * 3600),
        expires_at: None,
        read: out,
        service: None,
    }
}

fn ttl_label(seconds: i32) -> String {
    match seconds {
        0 => "Self-destruct timer turned off".into(),
        s if s < 60 => format!("Self-destruct timer set to {s} s"),
        s if s < 3600 => format!("Self-destruct timer set to {} min", s / 60),
        s if s < 86400 => format!("Self-destruct timer set to {} h", s / 3600),
        s => format!("Self-destruct timer set to {} days", s / 86400),
    }
}

// ---- the manager --------------------------------------------------------------------------

impl SecretChats {
    pub fn new(app: AppHandle) -> Result<Arc<Self>, Box<dyn std::error::Error>> {
        let dir = app.path().app_config_dir()?.join("secret-chats");
        let enabled = dir.join("enabled").is_file();
        let (tx, rx) = mpsc::unbounded_channel();
        let me = Arc::new(Self { app, dir, enabled: AtomicBool::new(enabled), inner: AsyncMutex::new(Inner::default()), tx });
        let worker = Arc::clone(&me);
        tauri::async_runtime::spawn(async move { worker.run(rx).await });
        Ok(me)
    }

    fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    fn require_enabled(&self) -> R<()> {
        if self.enabled() {
            Ok(())
        } else {
            Err("Secret chats are off. Turn them on in Settings → Secret Chats (experimental).".into())
        }
    }

    fn app_state(&self) -> Arc<AppState> {
        Arc::clone(&self.app.state::<Arc<AppState>>())
    }

    fn vault_path(&self, slot: u32) -> PathBuf {
        self.dir.join(slot.to_string()).join("vault.sealed")
    }

    fn aad(slot: u32) -> Vec<u8> {
        format!("mellogram-secret-chats/v1/{slot}").into_bytes()
    }

    /// Loads the vault of the active account (switching accounts swaps it).
    fn load(&self, inner: &mut Inner) -> R<()> {
        let state = self.app_state();
        let slot = state.accounts.lock().unwrap().active;
        if inner.slot == Some(slot) {
            return Ok(());
        }
        let path = self.vault_path(slot);
        inner.vault = match std::fs::read(&path) {
            Ok(sealed) => {
                let key = state.secrets.device_key()?;
                let plain = ametherian_truee2e::open_at_rest(&key, &sealed, &Self::aad(slot)).map_err(|_| "the secret chat store could not be opened on this device".to_string())?;
                let mut vault: Vault = serde_json::from_slice(&plain).map_err(err)?;
                for e in &mut vault.chats {
                    e.chat = e.chat.clone().restore();
                }
                vault
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vault::default(),
            Err(e) => return Err(e.to_string()),
        };
        inner.slot = Some(slot);
        Ok(())
    }

    fn save(&self, inner: &Inner) -> R<()> {
        let Some(slot) = inner.slot else { return Ok(()) };
        let state = self.app_state();
        let key = state.secrets.device_key()?;
        let plain = Zeroizing::new(serde_json::to_vec(&inner.vault).map_err(err)?);
        let sealed = ametherian_truee2e::seal_at_rest(&key, &plain, &Self::aad(slot)).map_err(err)?;
        let path = self.vault_path(slot);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(err)?;
        }
        write_private(&path, &sealed)
    }

    fn emit(&self, payload: serde_json::Value) {
        let _ = self.app.emit("mg://secret", payload);
    }

    fn changed(&self, chat_id: i32) {
        self.emit(serde_json::json!({ "type": "changed", "chat_id": chat_id }));
    }

    /// Telegram's DH parameters, validated (cached by version), plus fresh
    /// server randomness for key generation.
    async fn dh(&self, inner: &mut Inner, tg: &Telegram) -> R<(DhConfig, Vec<u8>)> {
        let version = inner.vault.dh.as_ref().map(|d| d.version).unwrap_or(0);
        let reply = tg.secret_dh_config(version).await.map_err(err)?;
        if let Some((g, p, v)) = reply.config {
            let cfg = tauri::async_runtime::spawn_blocking(move || DhConfig::validate(g, &p, v)).await.map_err(err)?.map_err(err)?;
            inner.vault.dh = Some(cfg);
        }
        let cfg = inner.vault.dh.clone().ok_or("Telegram sent no DH parameters")?;
        if reply.random.len() < 256 {
            return Err("Telegram sent too little randomness".into());
        }
        Ok((cfg, reply.random))
    }

    /// Sends encrypted messages in order. A message that carried a file is
    /// resent with the same file. Failures are logged: the peer notices the
    /// gap and asks for a resend.
    async fn send_all(tg: &Telegram, entry: &Entry, outs: Vec<Outgoing>) -> Vec<(i64, i32)> {
        let mut dates = Vec::new();
        for o in outs {
            let file = entry.messages.iter().find(|m| m.random_id == o.random_id && m.out).and_then(|m| m.file.clone());
            let r = match file {
                Some(f) if !o.service => tg.secret_send_file(entry.chat.id, entry.chat.access_hash, o.random_id, o.data, UploadedEnc::existing(&f), false).await.map(|(d, _)| d),
                _ => tg.secret_send(entry.chat.id, entry.chat.access_hash, o.random_id, o.data, o.service, false).await,
            };
            match r {
                Ok(date) => dates.push((o.random_id, date)),
                Err(e) => tracing::warn!("secret chat {}: send failed: {e}", entry.chat.id),
            }
        }
        dates
    }

    // ---- update worker ----

    async fn run(self: Arc<Self>, mut rx: mpsc::UnboundedReceiver<SecretUpdate>) {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(5));
        loop {
            tokio::select! {
                u = rx.recv() => {
                    let Some(u) = u else { break };
                    // While the feature is off nothing is touched or acknowledged.
                    if !self.enabled() {
                        continue;
                    }
                    if let Err(e) = self.handle(u).await {
                        tracing::warn!("secret chat update: {e}");
                    }
                }
                _ = tick.tick() => {
                    if self.enabled() {
                        self.sweep_expired().await;
                    }
                }
            }
        }
    }

    async fn sweep_expired(&self) {
        let mut inner = self.inner.lock().await;
        if inner.slot.is_none() {
            return;
        }
        let t = now();
        let mut any = false;
        for e in &mut inner.vault.chats {
            let gone: Vec<String> = e.messages.iter().filter(|m| m.expires_at.is_some_and(|x| x <= t)).map(|m| m.random_id.to_string()).collect();
            if !gone.is_empty() {
                e.messages.retain(|m| !m.expires_at.is_some_and(|x| x <= t));
                any = true;
                self.emit(serde_json::json!({ "type": "deleted", "chat_id": e.chat.id, "ids": gone }));
            }
        }
        if any {
            let _ = self.save(&inner);
        }
    }

    async fn handle(&self, u: SecretUpdate) -> R<()> {
        let state = self.app_state();
        let tg = state.telegram().await?;
        let mut inner = self.inner.lock().await;
        self.load(&mut inner)?;
        match u {
            SecretUpdate::Chat { chat, .. } => self.on_chat(&mut inner, &tg, &state, chat).await?,
            SecretUpdate::Message { chat_id, date, bytes, file, qts, .. } => {
                let r = self.on_message(&mut inner, &tg, chat_id, date, &bytes, file).await;
                // Acknowledge even messages we could not use, so Telegram stops
                // re-sending them; a decryption failure never becomes readable later.
                if let Err(e) = tg.secret_received_queue(qts).await {
                    tracing::debug!("receivedQueue: {e}");
                }
                r?;
            }
            SecretUpdate::Typing { chat_id } => {
                if inner.vault.chats.iter().any(|e| e.chat.id == chat_id) {
                    self.emit(serde_json::json!({ "type": "typing", "chat_id": chat_id }));
                }
                return Ok(());
            }
            SecretUpdate::Read { chat_id, max_date } => {
                let Ok(e) = inner.vault.entry(chat_id) else { return Ok(()) };
                let t = now();
                for m in e.messages.iter_mut().filter(|m| m.out && m.date <= max_date && !m.read) {
                    m.read = true;
                    if m.ttl > 0 && m.expires_at.is_none() {
                        m.expires_at = Some(t + i64::from(m.ttl));
                    }
                }
                self.changed(chat_id);
            }
        }
        self.save(&inner)
    }

    async fn on_chat(&self, inner: &mut Inner, tg: &Telegram, state: &AppState, chat: EncChat) -> R<()> {
        let id = chat.id;
        let exists = inner.vault.chats.iter().any(|e| e.chat.id == id);
        match chat.kind {
            "requested" if !exists => {
                let (cfg, _) = self.dh(inner, tg).await?;
                let peer = chat.admin_id;
                let name = peer_name(state, tg, peer).await;
                let c = SecretChat::incoming(id, chat.access_hash, peer, chat.g_a_or_b.clone(), cfg, now());
                inner.vault.chats.push(Entry { chat: c, peer_name: name.clone(), messages: vec![StoredMsg::notice(format!("{name} wants to start a secret chat"), false)], unread: 1 });
                crate::background::notify_text(state, "MelloGram", "New secret chat request");
                self.changed(id);
            }
            "ready" if exists => {
                let e = inner.vault.entry(id)?;
                e.chat.access_hash = chat.access_hash;
                if e.chat.status == Status::Waiting {
                    match e.chat.complete(&chat.g_a_or_b, chat.key_fingerprint, now()) {
                        Ok(outs) => {
                            e.push(StoredMsg::notice("Secret chat started. Messages are end-to-end encrypted and exist only on this device.", true));
                            let snapshot = e.clone();
                            Self::send_all(tg, &snapshot, outs).await;
                        }
                        Err(err_) => {
                            e.chat.close(Some(err_.to_string()));
                            e.push(StoredMsg::notice(format!("Secret chat closed: {err_}"), true));
                            let _ = tg.secret_discard(id, false).await;
                        }
                    }
                }
                self.changed(id);
            }
            "waiting" if exists => inner.vault.entry(id)?.chat.access_hash = chat.access_hash,
            "discarded" if exists => {
                let e = inner.vault.entry(id)?;
                if e.chat.status != Status::Closed {
                    e.chat.close(Some("closed".into()));
                    e.push(StoredMsg::notice("Secret chat closed", false));
                }
                if chat.history_deleted {
                    e.messages.retain(|m| m.service.is_some());
                }
                self.changed(id);
            }
            _ => {}
        }
        Ok(())
    }

    async fn on_message(&self, inner: &mut Inner, tg: &Telegram, chat_id: i32, date: i32, bytes: &[u8], file: Option<EncFile>) -> R<()> {
        let e = inner.vault.entry(chat_id)?;
        if !e.chat.is_ready() {
            return Ok(());
        }
        let t = now();
        let r = match e.chat.receive(bytes, t) {
            Ok(r) => r,
            Err(x) => {
                // Fail closed: dropped, nothing changes, nothing is shown.
                tracing::warn!("secret chat {chat_id}: message rejected: {x}");
                return Ok(());
            }
        };
        let mut fresh = false;
        for ev in r.events {
            match ev {
                Event::Message(m) => {
                    e.push(stored_from(m, false, date, file.clone()));
                    e.unread += 1;
                    fresh = true;
                }
                Event::Unsupported { .. } => e.push(StoredMsg::notice("A message this app cannot show yet (sent from a newer app)", false)),
                Event::SetTtl(s) => e.push(StoredMsg::notice(ttl_label(s), false)),
                Event::Read(ids) => {
                    for m in e.messages.iter_mut().filter(|m| m.out && ids.contains(&m.random_id)) {
                        m.read = true;
                        if m.ttl > 0 && m.expires_at.is_none() {
                            m.expires_at = Some(t + i64::from(m.ttl));
                        }
                    }
                }
                Event::Delete(ids) => {
                    e.messages.retain(|m| !ids.contains(&m.random_id));
                    self.emit(serde_json::json!({ "type": "deleted", "chat_id": chat_id, "ids": ids.iter().map(i64::to_string).collect::<Vec<_>>() }));
                }
                Event::Screenshot(_) => e.push(StoredMsg::notice(format!("{} took a screenshot", e.peer_name), false)),
                Event::Flush => {
                    e.messages.clear();
                    e.unread = 0;
                }
                Event::Typing(_) => self.emit(serde_json::json!({ "type": "typing", "chat_id": chat_id })),
                Event::PeerLayer(l) if l < MIN_LAYER => e.push(StoredMsg::notice("The other person's app is too old for secret chats", false)),
                Event::PeerLayer(_) | Event::Rekeyed => {}
            }
        }
        let mut outs = r.replies;
        if let Some(reason) = &r.aborted {
            e.push(StoredMsg::notice(format!("Secret chat closed: {reason}"), false));
        } else if let Ok(Some(rekey)) = e.chat.maybe_rekey(t, &[]) {
            outs.push(rekey);
        }
        let snapshot = e.clone();
        if r.aborted.is_some() {
            let _ = tg.secret_discard(chat_id, false).await;
        } else {
            Self::send_all(tg, &snapshot, outs).await;
        }
        if fresh {
            let state = self.app_state();
            // No names or text in the notification: the chat is meant to stay on this device.
            crate::background::notify_text(&state, "MelloGram", "New secret chat message");
        }
        self.changed(chat_id);
        Ok(())
    }

    // ---- sending from commands ----

    async fn send_message(&self, chat_id: i32, msg: TextMessage, upload: Option<(Vec<u8>, i32)>) -> R<MsgView> {
        self.require_enabled()?;
        let state = self.app_state();
        let tg = state.telegram().await?;
        let mut inner = self.inner.lock().await;
        self.load(&mut inner)?;
        let e = inner.vault.entry(chat_id)?;
        let mut msg = msg;
        msg.ttl = e.chat.ttl;
        let out = e.chat.encrypt(DecryptedMessage::Message(msg.clone())).map_err(err)?;
        let (date, file) = match upload {
            Some((encrypted, fp)) => {
                let up = tg.secret_upload(encrypted, fp).await.map_err(err)?;
                let (date, file) = tg.secret_send_file(e.chat.id, e.chat.access_hash, out.random_id, out.data, up, false).await.map_err(err)?;
                (date, file)
            }
            None => (tg.secret_send(e.chat.id, e.chat.access_hash, out.random_id, out.data, false, false).await.map_err(err)?, None),
        };
        let stored = stored_from(msg, true, date, file);
        let view = msg_view(&stored);
        e.push(stored);
        let rekey = e.chat.maybe_rekey(now(), &[]).ok().flatten();
        if let Some(r) = rekey {
            let snapshot = e.clone();
            Self::send_all(&tg, &snapshot, vec![r]).await;
        }
        self.save(&inner)?;
        self.changed(chat_id);
        Ok(view)
    }

    async fn send_service(&self, chat_id: i32, action: Action) -> R<()> {
        self.require_enabled()?;
        let state = self.app_state();
        let tg = state.telegram().await?;
        let mut inner = self.inner.lock().await;
        self.load(&mut inner)?;
        let e = inner.vault.entry(chat_id)?;
        let random_id = mellogram_secret::random_i64().map_err(err)?;
        let out = e.chat.encrypt(DecryptedMessage::Service { random_id, action: action.clone() }).map_err(err)?;
        tg.secret_send(e.chat.id, e.chat.access_hash, out.random_id, out.data, true, false).await.map_err(err)?;
        match action {
            Action::SetTtl { seconds } => {
                e.chat.ttl = seconds;
                e.push(StoredMsg::notice(ttl_label(seconds), true));
            }
            Action::DeleteMessages { random_ids } => e.messages.retain(|m| !random_ids.contains(&m.random_id)),
            Action::FlushHistory => {
                e.messages.clear();
                e.unread = 0;
            }
            _ => {}
        }
        self.save(&inner)?;
        self.changed(chat_id);
        Ok(())
    }
}

async fn peer_name(state: &AppState, tg: &Telegram, user_id: i64) -> String {
    if let Some(n) = state.background.user_names.lock().unwrap().get(&user_id).cloned() {
        return n;
    }
    match tg.chat_info(user_id).await {
        Ok(info) if !info.title.is_empty() => info.title,
        _ => format!("User {user_id}"),
    }
}

fn write_private(path: &std::path::Path, bytes: &[u8]) -> R<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(err)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).map_err(err)?;
    }
    std::fs::rename(&tmp, path).map_err(err)
}

// ---- commands ----------------------------------------------------------------------------

#[tauri::command]
pub async fn secret_status(sc: SC<'_>) -> R<StatusView> {
    if !sc.enabled() {
        return Ok(StatusView { enabled: false, warning: WARNING, chats: Vec::new() });
    }
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    let mut chats: Vec<ChatView> = inner.vault.chats.iter().map(chat_view).collect();
    chats.sort_by_key(|c| std::cmp::Reverse(c.last_date));
    Ok(StatusView { enabled: true, warning: WARNING, chats })
}

/// Turns the experimental feature on or off (per device). Turning it off keeps
/// existing chats sealed on disk; `secret_wipe` removes them.
#[tauri::command]
pub fn secret_set_enabled(sc: SC<'_>, enabled: bool) -> R<()> {
    std::fs::create_dir_all(&sc.dir).map_err(err)?;
    let flag = sc.dir.join("enabled");
    if enabled {
        std::fs::write(&flag, b"1").map_err(err)?;
    } else {
        let _ = std::fs::remove_file(&flag);
    }
    sc.enabled.store(enabled, Ordering::Relaxed);
    Ok(())
}

/// Deletes every secret chat of the active account from this device (asks
/// Telegram to close the open ones first). Cannot be undone.
#[tauri::command]
pub async fn secret_wipe(state: S<'_>, sc: SC<'_>) -> R<usize> {
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    if let Ok(tg) = state.telegram().await {
        for e in inner.vault.chats.iter().filter(|e| e.chat.status != Status::Closed) {
            let _ = tg.secret_discard(e.chat.id, true).await;
        }
    }
    let n = inner.vault.chats.len();
    inner.vault.chats.clear();
    if let Some(slot) = inner.slot {
        let _ = std::fs::remove_file(sc.vault_path(slot));
    }
    Ok(n)
}

#[tauri::command]
pub async fn secret_start(state: S<'_>, sc: SC<'_>, user_id: i64, name: Option<String>) -> R<i32> {
    sc.require_enabled()?;
    if user_id <= 0 {
        return Err("secret chats are one-to-one, with a person".into());
    }
    let tg = state.telegram().await?;
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    if let Some(e) = inner.vault.chats.iter().find(|e| e.chat.peer_user_id == user_id && e.chat.status != Status::Closed) {
        return Ok(e.chat.id);
    }
    let (cfg, random) = sc.dh(&mut inner, &tg).await?;
    let pair = KeyPair::generate(&cfg, &random).map_err(err)?;
    let random_id = mellogram_secret::random_i32().map_err(err)?;
    let enc = tg.secret_request(user_id, random_id, pair.public.clone()).await.map_err(err)?;
    let name = match name.filter(|n| !n.trim().is_empty()) {
        Some(n) => n,
        None => peer_name(&state, &tg, user_id).await,
    };
    let chat = SecretChat::outgoing(enc.id, enc.access_hash, user_id, cfg, pair, now());
    inner.vault.chats.push(Entry { chat, peer_name: name.clone(), messages: vec![StoredMsg::notice(format!("Waiting for {name} to come online…"), true)], unread: 0 });
    sc.save(&inner)?;
    sc.changed(enc.id);
    Ok(enc.id)
}

#[tauri::command]
pub async fn secret_accept(state: S<'_>, sc: SC<'_>, chat_id: i32) -> R<()> {
    sc.require_enabled()?;
    let tg = state.telegram().await?;
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    let (_, random) = sc.dh(&mut inner, &tg).await?;
    let e = inner.vault.entry(chat_id)?;
    let (g_b, fp, notes) = e.chat.accept(&random, now()).map_err(err)?;
    match tg.secret_accept(chat_id, e.chat.access_hash, g_b, fp).await {
        Ok(enc) if enc.kind == "ready" => {
            e.push(StoredMsg::notice("Secret chat started. Messages are end-to-end encrypted and exist only on this device.", true));
            let snapshot = e.clone();
            SecretChats::send_all(&tg, &snapshot, notes).await;
        }
        Ok(enc) => {
            e.chat.close(Some(format!("Telegram answered with a {} chat", enc.kind)));
        }
        Err(x) => {
            e.chat.close(Some(x.to_string()));
            sc.save(&inner)?;
            return Err(x.to_string());
        }
    }
    sc.save(&inner)?;
    sc.changed(chat_id);
    Ok(())
}

/// Closes (or declines) a chat. `delete_history` also asks the other side to
/// delete it; `forget` removes it from this device.
#[tauri::command]
pub async fn secret_close(state: S<'_>, sc: SC<'_>, chat_id: i32, delete_history: bool, forget: bool) -> R<()> {
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    let e = inner.vault.entry(chat_id)?;
    if e.chat.status != Status::Closed {
        if let Ok(tg) = state.telegram().await {
            tg.secret_discard(chat_id, delete_history).await.map_err(err)?;
        }
        e.chat.close(None);
        e.push(StoredMsg::notice("You closed this secret chat", true));
    }
    if delete_history {
        e.messages.clear();
    }
    if forget {
        inner.vault.chats.retain(|e| e.chat.id != chat_id);
    }
    sc.save(&inner)?;
    sc.changed(chat_id);
    Ok(())
}

#[tauri::command]
pub async fn secret_history(sc: SC<'_>, chat_id: i32) -> R<Vec<MsgView>> {
    sc.require_enabled()?;
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    Ok(inner.vault.entry(chat_id)?.messages.iter().map(msg_view).collect())
}

#[tauri::command]
pub async fn secret_send_text(sc: SC<'_>, chat_id: i32, text: String, reply_to: Option<String>) -> R<MsgView> {
    let (plain, entities) = mellogram_core::format::parse(&text);
    if plain.trim().is_empty() {
        return Err("message is empty".into());
    }
    if plain.chars().count() > 4096 {
        return Err("message is longer than 4096 characters".into());
    }
    let msg = TextMessage {
        random_id: mellogram_secret::random_i64().map_err(err)?,
        message: plain,
        entities: entities_from_core(&entities),
        reply_to_random_id: reply_to.as_deref().map(parse_id).transpose()?,
        ..Default::default()
    };
    sc.send_message(chat_id, msg, None).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileArgs {
    name: String,
    mime: String,
    data: String,
    /// "photo" | "video" | "round" | "voice" | "audio" | "file"
    kind: String,
    #[serde(default)]
    caption: String,
    thumb: Option<String>,
    #[serde(default)]
    thumb_w: i32,
    #[serde(default)]
    thumb_h: i32,
    #[serde(default)]
    w: i32,
    #[serde(default)]
    h: i32,
    #[serde(default)]
    duration: i32,
    waveform: Option<String>,
}

fn build_media(a: &FileArgs, size: i64, file: FileKey) -> R<Media> {
    let thumb = match &a.thumb {
        Some(t) => unb64(t, MAX_THUMB, "thumbnail")?,
        None => Vec::new(),
    };
    let name = a.name.chars().take(200).collect::<String>();
    let caption = a.caption.chars().take(1024).collect::<String>();
    let mime = if a.mime.is_empty() { "application/octet-stream".to_owned() } else { a.mime.chars().take(100).collect() };
    let (tw, th) = if thumb.is_empty() { (0, 0) } else { (a.thumb_w.max(0), a.thumb_h.max(0)) };
    Ok(match a.kind.as_str() {
        "photo" => Media::Photo { thumb, thumb_w: tw, thumb_h: th, w: a.w.max(0), h: a.h.max(0), size, file, caption },
        "video" | "round" => Media::Document {
            thumb,
            thumb_w: tw,
            thumb_h: th,
            mime,
            size,
            file,
            attributes: vec![DocAttr::Video { round: a.kind == "round", duration: a.duration.max(0), w: a.w.max(0), h: a.h.max(0) }, DocAttr::Filename { name }],
            caption,
        },
        "voice" => {
            let waveform = a.waveform.as_deref().map(|w| unb64(w, 256, "waveform")).transpose()?;
            Media::Document { thumb, thumb_w: tw, thumb_h: th, mime, size, file, attributes: vec![DocAttr::Audio { voice: true, duration: a.duration.max(0), title: None, performer: None, waveform }], caption }
        }
        "audio" => Media::Document {
            thumb,
            thumb_w: tw,
            thumb_h: th,
            mime,
            size,
            file,
            attributes: vec![DocAttr::Audio { voice: false, duration: a.duration.max(0), title: None, performer: None, waveform: None }, DocAttr::Filename { name }],
            caption,
        },
        "file" => Media::Document { thumb, thumb_w: tw, thumb_h: th, mime, size, file, attributes: vec![DocAttr::Filename { name }], caption },
        other => return Err(format!("unknown attachment kind {other}")),
    })
}

#[tauri::command]
pub async fn secret_send_file(sc: SC<'_>, chat_id: i32, file: FileArgs) -> R<MsgView> {
    let data = Zeroizing::new(unb64(&file.data, MAX_SEND, "file")?);
    if data.is_empty() {
        return Err("file is empty".into());
    }
    let secret = FileSecret::generate().map_err(err)?;
    let encrypted = secret.encrypt(&data).map_err(err)?;
    let key = FileKey { key: secret.key.to_vec(), iv: secret.iv.to_vec() };
    let media = build_media(&file, data.len() as i64, key)?;
    let msg = TextMessage { random_id: mellogram_secret::random_i64().map_err(err)?, media: Some(media), ..Default::default() };
    sc.send_message(chat_id, msg, Some((encrypted, secret.fingerprint()))).await
}

/// Sends a sticker from the picker (by its document id, as a string).
#[tauri::command]
pub async fn secret_send_sticker(state: S<'_>, sc: SC<'_>, chat_id: i32, doc_id: String) -> R<MsgView> {
    let s = state.telegram().await?.secret_sticker(parse_id(&doc_id)?).map_err(err)?;
    let media = Media::ExternalDocument {
        id: s.id,
        access_hash: s.access_hash,
        date: s.date,
        mime: s.mime,
        size: s.size,
        thumb: tl::PhotoSize::empty(),
        dc_id: s.dc_id,
        attributes: vec![DocAttr::ImageSize { w: s.w, h: s.h }, DocAttr::Sticker { alt: s.alt, set_short_name: None }],
    };
    let msg = TextMessage { random_id: mellogram_secret::random_i64().map_err(err)?, media: Some(media), ..Default::default() };
    sc.send_message(chat_id, msg, None).await
}

/// Downloads and decrypts a message's file, returned as base64 (never written
/// to disk in the clear).
#[tauri::command]
pub async fn secret_open_media(state: S<'_>, sc: SC<'_>, chat_id: i32, random_id: String) -> R<OpenedMedia> {
    sc.require_enabled()?;
    let rid = parse_id(&random_id)?;
    let (file, key, media) = {
        let mut inner = sc.inner.lock().await;
        sc.load(&mut inner)?;
        let m = inner.vault.entry(chat_id)?.messages.iter().find(|m| m.random_id == rid).cloned().ok_or("message not found")?;
        let media = m.media.clone().ok_or("no attachment")?;
        let key = media.file_key().cloned().ok_or("this attachment has no file")?;
        (m.file.clone().ok_or("this attachment has no file")?, key, media)
    };
    let secret = FileSecret::from_parts(&key.key, &key.iv).map_err(err)?;
    // The file must be the one the message describes (fail closed).
    if secret.fingerprint() != file.key_fingerprint {
        return Err("the file does not match its message: refused".into());
    }
    let size = match &media {
        Media::Photo { size, .. } | Media::Video { size, .. } | Media::Document { size, .. } | Media::Audio { size, .. } => *size,
        _ => file.size,
    };
    if size < 0 || size > file.size {
        return Err("the file is smaller than its message says".into());
    }
    let encrypted = state.telegram().await?.secret_download(&file, MAX_DOWNLOAD).await.map_err(err)?;
    let plain = Zeroizing::new(secret.decrypt(&encrypted, size as u64).map_err(err)?);
    let view = media_view(&media, true);
    Ok(OpenedMedia { mime: view.mime.unwrap_or_else(|| "application/octet-stream".into()), name: view.name.unwrap_or_else(|| "file".into()), data: b64(&plain) })
}

#[tauri::command]
pub async fn secret_set_ttl(sc: SC<'_>, chat_id: i32, seconds: i32) -> R<()> {
    if !(0..=7 * 24 * 3600).contains(&seconds) {
        return Err("the timer can be at most a week".into());
    }
    sc.send_service(chat_id, Action::SetTtl { seconds }).await
}

/// Deletes messages for both sides.
#[tauri::command]
pub async fn secret_delete(sc: SC<'_>, chat_id: i32, random_ids: Vec<String>) -> R<()> {
    let ids = random_ids.iter().map(|s| parse_id(s)).collect::<R<Vec<_>>>()?;
    if ids.is_empty() || ids.len() > 100 {
        return Err("choose 1 to 100 messages".into());
    }
    sc.send_service(chat_id, Action::DeleteMessages { random_ids: ids }).await
}

/// Clears the history for both sides.
#[tauri::command]
pub async fn secret_clear(sc: SC<'_>, chat_id: i32) -> R<()> {
    sc.send_service(chat_id, Action::FlushHistory).await
}

#[tauri::command]
pub async fn secret_typing(state: S<'_>, sc: SC<'_>, chat_id: i32) -> R<()> {
    sc.require_enabled()?;
    let access_hash = {
        let mut inner = sc.inner.lock().await;
        sc.load(&mut inner)?;
        let e = inner.vault.entry(chat_id)?;
        if !e.chat.is_ready() {
            return Ok(());
        }
        e.chat.access_hash
    };
    state.telegram().await?.secret_typing(chat_id, access_hash, true).await.map_err(err)
}

/// Marks everything read: tells Telegram (read receipts), starts the timers
/// of self-destructing messages and tells the sender so theirs start too.
#[tauri::command]
pub async fn secret_mark_read(state: S<'_>, sc: SC<'_>, chat_id: i32) -> R<()> {
    sc.require_enabled()?;
    let tg = state.telegram().await?;
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    let e = inner.vault.entry(chat_id)?;
    let t = now();
    let mut max_date = 0;
    let mut timed = Vec::new();
    for m in e.messages.iter_mut().filter(|m| !m.out && !m.read) {
        m.read = true;
        max_date = max_date.max(m.date);
        if m.ttl > 0 {
            m.expires_at = Some(t + i64::from(m.ttl));
            timed.push(m.random_id);
        }
    }
    e.unread = 0;
    if e.chat.is_ready() && max_date > 0 {
        tg.secret_read(chat_id, e.chat.access_hash, max_date).await.map_err(err)?;
        if !timed.is_empty() {
            let random_id = mellogram_secret::random_i64().map_err(err)?;
            let out = e.chat.encrypt(DecryptedMessage::Service { random_id, action: Action::ReadMessages { random_ids: timed } }).map_err(err)?;
            let snapshot = e.clone();
            SecretChats::send_all(&tg, &snapshot, vec![out]).await;
        }
    }
    sc.save(&inner)?;
    sc.changed(chat_id);
    Ok(())
}

#[tauri::command]
pub async fn secret_key(sc: SC<'_>, chat_id: i32) -> R<KeyView> {
    sc.require_enabled()?;
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    let e = inner.vault.entry(chat_id)?;
    let vis = e.chat.visualization().ok_or("the key is not ready yet")?;
    Ok(KeyView {
        grid: dh::visualization_grid(&vis),
        hex: dh::visualization_hex(&vis),
        fingerprint: format!("{:016x}", e.chat.key_fingerprint().unwrap_or(0)),
        peer_layer: e.chat.peer_layer,
        my_layer: mellogram_secret::MY_LAYER,
        rekeying: e.chat.rekey_in_progress(),
    })
}

/// Starts a key change now (forward secrecy; also happens automatically
/// every 100 messages or week).
#[tauri::command]
pub async fn secret_rekey(state: S<'_>, sc: SC<'_>, chat_id: i32) -> R<()> {
    sc.require_enabled()?;
    let tg = state.telegram().await?;
    let mut inner = sc.inner.lock().await;
    sc.load(&mut inner)?;
    let e = inner.vault.entry(chat_id)?;
    let out = e.chat.start_rekey(&[]).map_err(err)?;
    let snapshot = e.clone();
    SecretChats::send_all(&tg, &snapshot, vec![out]).await;
    sc.save(&inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entities_round_trip_between_core_and_secret() {
        let core = vec![
            TextEntity { kind: CoreKind::Bold, offset: 0, length: 3, extra: None },
            TextEntity { kind: CoreKind::TextUrl, offset: 4, length: 2, extra: Some("https://t.me".into()) },
            TextEntity { kind: CoreKind::Pre, offset: 0, length: 1, extra: Some("rust".into()) },
            TextEntity { kind: CoreKind::CustomEmoji, offset: 1, length: 2, extra: Some("123".into()) },
            TextEntity { kind: CoreKind::Spoiler, offset: 1, length: 1, extra: None },
        ];
        let secret = entities_from_core(&core);
        assert_eq!(secret.len(), 5);
        assert_eq!(entities_to_core(&secret), core);
        // Kinds the secret schema lacks are dropped, not mangled.
        let dropped = entities_from_core(&[TextEntity { kind: CoreKind::Phone, offset: 0, length: 1, extra: None }, TextEntity { kind: CoreKind::TextUrl, offset: 0, length: 1, extra: None }]);
        assert!(dropped.is_empty());
        assert!(entities_to_core(&[Entity { offset: -1, length: 2, kind: EntityKind::Bold }]).is_empty());
    }

    fn fk() -> FileKey {
        FileKey { key: vec![1; 32], iv: vec![2; 32] }
    }

    fn args(kind: &str) -> FileArgs {
        FileArgs { name: "a.bin".into(), mime: "audio/ogg".into(), data: String::new(), kind: kind.into(), caption: "c".into(), thumb: None, thumb_w: 90, thumb_h: 90, w: 10, h: 20, duration: 3, waveform: None }
    }

    #[test]
    fn attachments_map_to_the_right_media() {
        assert_eq!(media_kind(&build_media(&args("photo"), 5, fk()).unwrap()), "photo");
        assert_eq!(media_kind(&build_media(&args("voice"), 5, fk()).unwrap()), "voice");
        assert_eq!(media_kind(&build_media(&args("round"), 5, fk()).unwrap()), "round");
        assert_eq!(media_kind(&build_media(&args("video"), 5, fk()).unwrap()), "video");
        assert_eq!(media_kind(&build_media(&args("audio"), 5, fk()).unwrap()), "audio");
        assert_eq!(media_kind(&build_media(&args("file"), 5, fk()).unwrap()), "file");
        assert!(build_media(&args("exe"), 5, fk()).is_err());
        // No thumbnail: its size is reported as 0×0.
        let Media::Photo { thumb_w, .. } = build_media(&args("photo"), 5, fk()).unwrap() else { panic!() };
        assert_eq!(thumb_w, 0);
        let v = media_view(&build_media(&args("file"), 5, fk()).unwrap(), true);
        assert!(v.downloadable);
        assert_eq!(v.name.as_deref(), Some("a.bin"));
        let v = media_view(&build_media(&args("file"), 5, fk()).unwrap(), false);
        assert!(!v.downloadable, "no file on Telegram: nothing to download");
    }

    #[test]
    fn media_without_its_file_is_not_downloadable_and_text_keeps_no_file() {
        let m = TextMessage { random_id: 1, message: "hi".into(), ..Default::default() };
        let f = EncFile { id: 1, access_hash: 2, size: 3, dc_id: 4, key_fingerprint: 5 };
        assert!(stored_from(m, false, 0, Some(f)).file.is_none());
    }

    #[test]
    fn ttl_labels() {
        assert_eq!(ttl_label(0), "Self-destruct timer turned off");
        assert_eq!(ttl_label(5), "Self-destruct timer set to 5 s");
        assert_eq!(ttl_label(3600), "Self-destruct timer set to 1 h");
        assert_eq!(ttl_label(7 * 86400), "Self-destruct timer set to 7 days");
    }

    #[test]
    fn base64_inputs_are_bounded() {
        assert!(unb64(&"A".repeat(1000), 100, "x").is_err());
        assert!(unb64("!!!", 100, "x").is_err());
        assert_eq!(unb64("AQID", 100, "x").unwrap(), vec![1, 2, 3]);
        assert!(parse_id("12x").is_err());
        assert_eq!(parse_id("-5").unwrap(), -5);
    }

    #[test]
    fn previews_and_entry_bounds() {
        let mut e = Entry {
            chat: SecretChat::incoming(1, 1, 2, vec![], DhConfig { g: 3, p: vec![], version: 0 }, 0),
            peer_name: "A".into(),
            messages: vec![],
            unread: 0,
        };
        for i in 0..(MAX_MESSAGES + 10) {
            let mut m = StoredMsg::notice("n", true);
            m.random_id = i as i64 + 1;
            e.push(m);
        }
        assert_eq!(e.messages.len(), MAX_MESSAGES);
        let dup = e.messages[0].clone();
        e.push(dup);
        assert_eq!(e.messages.len(), MAX_MESSAGES);
        let v = chat_view(&e);
        assert_eq!(v.last_text, "n");
        assert_eq!(v.status, Status::Incoming);
    }
}
