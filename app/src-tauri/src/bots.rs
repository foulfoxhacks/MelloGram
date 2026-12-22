//! Mini apps (Telegram WebApps), games, login buttons, attachment-menu bots,
//! widgets and ephemeral bot messages (see `mellogram_telegram::bots`).
//!
//! # Sandbox model
//!
//! A mini app or game is a web page written by whoever runs the bot, so it is
//! treated as hostile:
//!
//! * Desktop: it opens in its own webview window (`miniapp-<n>`), never in
//!   the main window. No capability names that window (`capabilities/
//!   miniapp.json` lists it with no permissions), Tauri refuses app commands
//!   from remote origins, and [`main_window_only`] additionally rejects every
//!   command that does not come from the `main` webview. Navigation is limited
//!   to public `https` pages (so it can never reach `tauri.localhost` or one of
//!   MelloGram's own protocols), new windows are refused and every device
//!   permission (camera, microphone, location…) is denied.
//! * Its only way out is the `mgbridge:` protocol: the injected bridge script
//!   (`miniapp_bridge.js`) posts `{token, event, data}` there. The token is
//!   random per window, the event must be on a fixed list, and the payload is
//!   size-limited; accepted events are handed to the main window's `bots.js`,
//!   which decides and asks the user in MelloGram's own UI.
//! * Android: one window only, so the page runs in a sandboxed `<iframe>` in
//!   the main window and talks the official iframe protocol (`postMessage`).
//!   Android's WebView reports each frame's own origin to Tauri, so the page
//!   is a remote origin there too and every command is refused.
//! * Every command that acts for an app (sending data, sharing the phone
//!   number, cloud storage…) takes the app's session id and acts for the bot
//!   recorded when it was opened, never for a bot the page names.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

use mellogram_core::IncomingMessage;
use mellogram_telegram::actions::BotAnswer;
use mellogram_telegram::bots::{self, AppLink, AttachMenuBot, BotAppInfo, BotApps, HighScoreRow, UrlAuth, WebApp, WebViewSource};
use serde::{Deserialize, Serialize};
use tauri::http::{Request, Response, StatusCode};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Protocol the mini app bridge posts its events to.
pub const BRIDGE_SCHEME: &str = "mgbridge";
/// The bridge script injected into every mini app window.
#[cfg_attr(mobile, allow(dead_code))]
const BRIDGE_JS: &str = include_str!("miniapp_bridge.js");
/// Largest event body the bridge accepts.
const MAX_EVENT: usize = 64 * 1024;
/// Events the page may send to MelloGram. Everything else is dropped.
const HOST_EVENTS: &[&str] = &[
    "web_app_close",
    "web_app_data_send",
    "web_app_open_link",
    "web_app_open_tg_link",
    "web_app_open_invoice",
    "web_app_request_phone",
    "web_app_request_write_access",
    "web_app_read_text_from_clipboard",
    "web_app_invoke_custom_method",
    "web_app_switch_inline_query",
    "web_app_setup_closing_behavior",
    "web_app_request_fullscreen",
    "web_app_exit_fullscreen",
    "web_app_ready",
    "web_app_expand",
    "share_score",
    "share_game",
    "game_over",
    "game_loaded",
];

/// What the official clients report as their platform.
#[cfg(desktop)]
const PLATFORM: &str = "tdesktop";
#[cfg(mobile)]
const PLATFORM: &str = "android";

/// Only the main window may call MelloGram's commands, plus chat windows
/// ("Open in new window", `chat-<account>-<id>`, see `restore`), which show
/// MelloGram's own interface and may not leave it. Mini app windows (and
/// anything else) are refused before any command runs.
pub fn main_window_only<Rt: Runtime>(handler: impl Fn(tauri::ipc::Invoke<Rt>) -> bool + Send + Sync + 'static) -> impl Fn(tauri::ipc::Invoke<Rt>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let label = invoke.message.webview_ref().label().to_owned();
        if label != "main" && crate::restore::parse_label(&label).is_none() {
            invoke.resolver.reject("this window may not use MelloGram's commands");
            return true;
        }
        handler(invoke)
    }
}

/// Pages a mini app window may navigate to: public https pages only.
pub fn navigation_allowed(url: &str) -> bool {
    url == "about:blank" || bots::checked_web_app_url(url).is_ok()
}

fn valid_event(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

// ---- sessions -----------------------------------------------------------------------

/// One open mini app.
#[derive(Debug, Clone)]
struct Session {
    token: String,
    bot_id: i64,
    chat_id: i64,
    query_id: Option<i64>,
    /// Label of the keyboard button that opened it (`web_app_data_send`).
    button_text: Option<String>,
    silent: bool,
    reply_to: Option<i32>,
    confirm_close: bool,
}

static SESSIONS: LazyLock<Mutex<HashMap<u32, Session>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_ID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);

fn session(id: u32) -> R<Session> {
    SESSIONS.lock().unwrap().get(&id).cloned().ok_or_else(|| "this mini app is closed".to_owned())
}

fn new_token() -> R<String> {
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).map_err(err)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// The session a bridge token belongs to (constant time per comparison).
fn session_for_token(token: &str) -> Option<u32> {
    let eq = |a: &str, b: &str| a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0;
    SESSIONS.lock().unwrap().iter().find(|(_, s)| eq(&s.token, token)).map(|(id, _)| *id)
}

// ---- opening -------------------------------------------------------------------------

/// Where a mini app is opened from.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum OpenRequest {
    /// An inline `web_app` button under a message.
    Button { chat_id: i64, message_id: i32, row: usize, column: usize, bot_id: i64 },
    /// A `web_app` button of a reply keyboard.
    Keyboard { bot_id: i64, url: String, button_text: String },
    /// The bot's menu button.
    Menu { bot_id: i64 },
    /// The bot's main Mini App (profile button, `t.me/<bot>?startapp`).
    Main { chat_id: i64, bot_id: i64, start: Option<String> },
    /// A named Mini App (`t.me/<bot>/<app>`), after the user agreed.
    Named { chat_id: i64, bot_id: i64, short_name: String, start: Option<String>, write_allowed: bool },
    /// An attachment-menu bot, opened in a chat.
    Attach { chat_id: i64, bot_id: i64, start: Option<String> },
    /// A game button.
    Game { chat_id: i64, message_id: i32, row: usize, column: usize, bot_id: i64 },
}

#[derive(Debug, Clone, Serialize)]
pub struct Opened {
    pub id: u32,
    pub url: String,
    /// "window" (own webview window) or "frame" (sandboxed iframe, Android).
    pub mode: &'static str,
    pub fullscreen: bool,
    pub bot_id: i64,
    pub chat_id: i64,
    /// Keep it alive with `mini_app_prolong` every minute.
    pub keep_alive: bool,
    /// Matches `web-view-result-sent` events (the bot answered: close it).
    pub query_id: Option<String>,
    /// It may send data back once (`web_app_data_send`).
    pub can_send_data: bool,
    pub game: bool,
}

/// Opens a mini app or game. `theme` is the UI's colours as JSON
/// (`bg_color`…); `title` names the window.
#[tauri::command]
pub async fn open_mini_app(app: AppHandle, state: S<'_>, request: OpenRequest, theme: Option<String>, title: String) -> R<Opened> {
    let tg = state.telegram().await?;
    let theme = theme.as_deref().and_then(bots::sanitize_theme);
    let t = theme.as_deref();
    let (web, bot_id, chat_id, button_text, game) = match request {
        OpenRequest::Button { chat_id, message_id, row, column, bot_id } => {
            let url = tg.button_web_app_url(chat_id, message_id, row, column).await.map_err(err)?;
            let src = WebViewSource { chat_id, bot_id, url: Some(url), ..Default::default() };
            (tg.request_web_view(&src, t, PLATFORM).await.map_err(err)?, bot_id, chat_id, None, false)
        }
        OpenRequest::Keyboard { bot_id, url, button_text } => (tg.request_simple_web_view(bot_id, &url, false, t, PLATFORM).await.map_err(err)?, bot_id, bot_id, Some(button_text), false),
        OpenRequest::Menu { bot_id } => {
            let menu = tg.bot_apps(bot_id).await.map_err(err)?.menu_button.ok_or("this bot has no mini app menu")?;
            let src = WebViewSource { chat_id: bot_id, bot_id, url: Some(menu.url), from_bot_menu: true, ..Default::default() };
            (tg.request_web_view(&src, t, PLATFORM).await.map_err(err)?, bot_id, bot_id, None, false)
        }
        OpenRequest::Main { chat_id, bot_id, start } => (tg.request_main_web_view(chat_id, bot_id, start.as_deref(), t, PLATFORM).await.map_err(err)?, bot_id, chat_id, None, false),
        OpenRequest::Named { chat_id, bot_id, short_name, start, write_allowed } => {
            (tg.request_app_web_view(chat_id, bot_id, &short_name, start.as_deref(), write_allowed, t, PLATFORM).await.map_err(err)?, bot_id, chat_id, None, false)
        }
        OpenRequest::Attach { chat_id, bot_id, start } => {
            let src = WebViewSource { chat_id, bot_id, start_param: start, ..Default::default() };
            (tg.request_web_view(&src, t, PLATFORM).await.map_err(err)?, bot_id, chat_id, None, false)
        }
        OpenRequest::Game { chat_id, message_id, row, column, bot_id } => {
            let url = tg.game_url(chat_id, message_id, row, column).await.map_err(err)?;
            (WebApp { url, query_id: None, fullscreen: false, fullsize: true }, bot_id, chat_id, None, true)
        }
    };
    let id = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let query_id = web.query_id.as_deref().and_then(|q| q.parse().ok());
    let can_send_data = button_text.is_some();
    let token = new_token()?;
    SESSIONS.lock().unwrap().insert(id, Session { token: token.clone(), bot_id, chat_id, query_id, button_text, silent: false, reply_to: None, confirm_close: false });
    #[cfg(desktop)]
    if let Err(e) = open_window(&app, id, &token, &web.url, &title, theme.as_deref(), web.fullscreen) {
        SESSIONS.lock().unwrap().remove(&id);
        return Err(e);
    }
    #[cfg(mobile)]
    let _ = (&app, &title);
    Ok(Opened {
        id,
        url: web.url,
        mode: if cfg!(desktop) { "window" } else { "frame" },
        fullscreen: web.fullscreen,
        bot_id,
        chat_id,
        keep_alive: query_id.is_some(),
        query_id: web.query_id.clone(),
        can_send_data,
        game,
    })
}

fn label(id: u32) -> String {
    format!("miniapp-{id}")
}

/// The bridge script with this window's endpoint, token, theme and bot name.
#[cfg_attr(mobile, allow(dead_code))]
fn bridge_script(token: &str, theme: Option<&str>, bot: &str) -> String {
    let endpoint = if cfg!(any(windows, target_os = "android")) { format!("http://{BRIDGE_SCHEME}.localhost/") } else { format!("{BRIDGE_SCHEME}://localhost/") };
    let json = |s: &str| serde_json::Value::String(s.to_owned()).to_string();
    // The theme was sanitised to an object of `#rrggbb` colours.
    let theme = theme.filter(|t| serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(t).is_ok()).unwrap_or("null");
    BRIDGE_JS.replace("__MG_ENDPOINT__", &json(&endpoint)).replace("__MG_TOKEN__", &json(token)).replace("__MG_THEME__", theme).replace("__MG_BOT__", &json(bot))
}

#[cfg(desktop)]
fn open_window(app: &AppHandle, id: u32, token: &str, url: &str, title: &str, theme: Option<&str>, fullscreen: bool) -> R<()> {
    use tauri::webview::{NewWindowResponse, PermissionResponse};
    let parsed: tauri::Url = url.parse().map_err(err)?;
    let title: String = title.chars().filter(|c| !c.is_control()).take(64).collect();
    let window = tauri::WebviewWindowBuilder::new(app, label(id), tauri::WebviewUrl::External(parsed))
        .title(if title.is_empty() { "Mini app".to_owned() } else { title.clone() })
        .inner_size(420.0, 720.0)
        .min_inner_size(320.0, 420.0)
        .initialization_script(bridge_script(token, theme, &title))
        .on_navigation(|u| navigation_allowed(u.as_str()))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .build()
        .map_err(err)?;
    if fullscreen {
        let _ = window.set_fullscreen(true);
    }
    let app = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            if SESSIONS.lock().unwrap().get(&id).is_some_and(|s| s.confirm_close) {
                api.prevent_close();
                let _ = app.emit_to("main", "mg://miniapp", MiniAppEvent { id, event: "close_requested".into(), data: serde_json::Value::Null });
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.set_focus();
                }
            }
        }
        tauri::WindowEvent::Destroyed if SESSIONS.lock().unwrap().remove(&id).is_some() => {
            let _ = app.emit_to("main", "mg://miniapp", MiniAppEvent { id, event: "closed".into(), data: serde_json::Value::Null });
        }
        _ => {}
    });
    Ok(())
}

/// An event from a mini app page, for `bots.js`.
#[derive(Debug, Clone, Serialize)]
pub struct MiniAppEvent {
    pub id: u32,
    pub event: String,
    pub data: serde_json::Value,
}

/// Checks one bridge post. `None` for anything not from a live mini app.
fn bridge_event(body: &[u8]) -> Option<MiniAppEvent> {
    if body.len() > MAX_EVENT {
        return None;
    }
    let v: serde_json::Value = serde_json::from_slice(body).ok()?;
    let id = session_for_token(v.get("t")?.as_str()?)?;
    let event = v.get("e")?.as_str()?;
    if !HOST_EVENTS.contains(&event) {
        return None;
    }
    let data = v.get("d").cloned().unwrap_or(serde_json::Value::Null);
    if !(data.is_object() || data.is_null()) {
        return None;
    }
    Some(MiniAppEvent { id, event: event.to_owned(), data })
}

/// The `mgbridge:` protocol: mini app pages post their events here.
pub fn bridge_respond<Rt: Runtime>(app: &AppHandle<Rt>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method() == "POST" {
        if let Some(ev) = bridge_event(request.body()) {
            let _ = app.emit_to("main", "mg://miniapp", ev);
        }
    }
    Response::builder().status(StatusCode::NO_CONTENT).header("Cache-Control", "no-store").body(Vec::new()).unwrap_or_default()
}

// ---- talking to an open app ---------------------------------------------------------------

/// Sends an event to the page (desktop windows; the Android frame is
/// reached with `postMessage` from the UI).
#[tauri::command]
pub fn mini_app_deliver(app: AppHandle, id: u32, event: String, data: serde_json::Value) -> R<()> {
    session(id)?;
    if !valid_event(&event) {
        return Err("invalid event".into());
    }
    let window = app.get_webview_window(&label(id)).ok_or("this mini app is closed")?;
    let script = format!(
        "(function(t,d){{try{{var W=window.Telegram&&window.Telegram.WebView;if(W&&typeof W.receiveEvent==='function')W.receiveEvent(t,d);var G=window.TelegramGameProxy;if(G&&typeof G.receiveEvent==='function')G.receiveEvent(t,d);}}catch(e){{}}}})({},{});",
        serde_json::Value::String(event),
        data
    );
    window.eval(script).map_err(err)
}

/// Closes a mini app (no confirmation; the UI asked already).
#[tauri::command]
pub fn mini_app_close(app: AppHandle, id: u32) {
    SESSIONS.lock().unwrap().remove(&id);
    if let Some(w) = app.get_webview_window(&label(id)) {
        let _ = w.destroy();
    }
}

/// Puts a mini app window in or out of full screen. Returns the new state.
#[tauri::command]
pub fn mini_app_fullscreen(app: AppHandle, id: u32, on: bool) -> R<bool> {
    session(id)?;
    let w = app.get_webview_window(&label(id)).ok_or("this mini app is closed")?;
    w.set_fullscreen(on).map_err(err)?;
    w.is_fullscreen().map_err(err)
}

/// Brings a mini app window to the front (after a dialog in the main window).
#[tauri::command]
pub fn mini_app_focus(app: AppHandle, id: u32) {
    if let Some(w) = app.get_webview_window(&label(id)) {
        let _ = w.set_focus();
    }
}

/// `web_app_setup_closing_behavior`: ask before closing.
#[tauri::command]
pub fn mini_app_confirm_close(id: u32, on: bool) -> R<()> {
    SESSIONS.lock().unwrap().get_mut(&id).map(|s| s.confirm_close = on).ok_or_else(|| "this mini app is closed".to_owned())
}

/// Keeps a `requestWebView` app alive. False once Telegram dropped it.
#[tauri::command]
pub async fn mini_app_prolong(state: S<'_>, id: u32) -> R<bool> {
    let s = session(id)?;
    let Some(query_id) = s.query_id else { return Ok(false) };
    state.telegram().await?.prolong_web_view(s.chat_id, s.bot_id, query_id, s.silent, s.reply_to).await.map_err(err)
}

/// `web_app_data_send`, only for apps opened from a keyboard button. The app
/// is closed afterwards, like in the official apps.
#[tauri::command]
pub async fn mini_app_send_data(app: AppHandle, state: S<'_>, id: u32, data: String) -> R<()> {
    let s = session(id)?;
    let text = s.button_text.ok_or("this mini app cannot send data")?;
    state.telegram().await?.send_web_view_data(s.bot_id, &text, &data).await.map_err(err)?;
    mini_app_close(app, id);
    Ok(())
}

/// `web_app_invoke_custom_method` (cloud storage and the bot's own methods).
#[tauri::command]
pub async fn mini_app_custom_method(state: S<'_>, id: u32, method: String, params: serde_json::Value) -> R<serde_json::Value> {
    let s = session(id)?;
    let out = state.telegram().await?.invoke_web_view_method(s.bot_id, &method, &params.to_string()).await.map_err(err)?;
    serde_json::from_str(&out).map_err(err)
}

/// Whether the app's bot may already message you.
#[tauri::command]
pub async fn mini_app_can_write(state: S<'_>, id: u32) -> R<bool> {
    let s = session(id)?;
    state.telegram().await?.bot_can_write(s.bot_id).await.map_err(err)
}

/// Lets the app's bot message you (after the user agreed).
#[tauri::command]
pub async fn mini_app_allow_write(state: S<'_>, id: u32) -> R<()> {
    let s = session(id)?;
    state.telegram().await?.allow_bot_write(s.bot_id).await.map_err(err)
}

/// Sends your phone number to the app's bot (after the user agreed).
#[tauri::command]
pub async fn mini_app_share_phone(state: S<'_>, id: u32) -> R<()> {
    let s = session(id)?;
    state.telegram().await?.share_phone_with_bot(s.bot_id).await.map_err(err)
}

// ---- bots, links, games, logins, ephemeral messages -------------------------------------

#[tauri::command]
pub async fn bot_apps(state: S<'_>, bot_id: i64) -> R<BotApps> {
    state.telegram().await?.bot_apps(bot_id).await.map_err(err)
}

#[tauri::command]
pub async fn attach_menu_bots(state: S<'_>) -> R<Vec<AttachMenuBot>> {
    state.telegram().await?.attach_menu_bots().await.map_err(err)
}

#[tauri::command]
pub async fn toggle_attach_menu(state: S<'_>, bot_id: i64, enabled: bool, write_allowed: bool) -> R<()> {
    state.telegram().await?.toggle_attach_menu(bot_id, enabled, write_allowed).await.map_err(err)
}

#[tauri::command]
pub async fn bot_app_info(state: S<'_>, bot_id: i64, short_name: String) -> R<BotAppInfo> {
    state.telegram().await?.bot_app(bot_id, &short_name).await.map_err(err)
}

/// A mini app link with its bot looked up. `None` for other links.
#[derive(Debug, Clone, Serialize)]
pub struct AppLinkTarget {
    pub bot_id: i64,
    pub link: AppLink,
}

#[tauri::command]
pub async fn resolve_app_link(state: S<'_>, link: String) -> R<Option<AppLinkTarget>> {
    let Some(link) = bots::parse_app_link(&link) else { return Ok(None) };
    let bot = match &link {
        AppLink::Named { bot, .. } | AppLink::Main { bot, .. } | AppLink::Attach { bot, .. } => bot.clone(),
    };
    let bot_id = state.telegram().await?.resolve_chat(&bot).await.map_err(err)?.ok_or_else(|| format!("Nobody on Telegram is called @{bot}"))?;
    Ok(Some(AppLinkTarget { bot_id, link }))
}

#[tauri::command]
pub async fn game_high_scores(state: S<'_>, chat_id: i64, message_id: i32) -> R<Vec<HighScoreRow>> {
    state.telegram().await?.game_high_scores(chat_id, message_id).await.map_err(err)
}

#[tauri::command]
pub async fn request_url_auth(state: S<'_>, chat_id: i64, message_id: i32, row: usize, column: usize) -> R<UrlAuth> {
    state.telegram().await?.request_url_auth(chat_id, message_id, row, column).await.map_err(err)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn accept_url_auth(state: S<'_>, chat_id: i64, message_id: i32, row: usize, column: usize, write_allowed: bool, share_phone: bool, match_code: Option<String>) -> R<UrlAuth> {
    state.telegram().await?.accept_url_auth(chat_id, message_id, row, column, write_allowed, share_phone, match_code).await.map_err(err)
}

#[tauri::command]
pub async fn decline_url_auth(state: S<'_>, chat_id: i64, message_id: i32, row: usize, column: usize) -> R<()> {
    state.telegram().await?.decline_url_auth(chat_id, message_id, row, column).await.map_err(err)
}

#[tauri::command]
pub async fn press_ephemeral_button(state: S<'_>, chat_id: i64, message_id: i32, row: usize, column: usize) -> R<BotAnswer> {
    state.telegram().await?.press_ephemeral_button(chat_id, message_id, row, column).await.map_err(err)
}

#[tauri::command]
pub async fn bot_welcome_messages(state: S<'_>, chat_id: i64) -> R<Vec<IncomingMessage>> {
    state.telegram().await?.bot_welcome_messages(chat_id).await.map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_stays_on_public_https() {
        assert!(navigation_allowed("https://app.example.org/x"));
        assert!(navigation_allowed("about:blank"));
        for no in ["http://example.org", "http://tauri.localhost/index.html", "https://tauri.localhost/", "tauri://localhost/", "http://mgbridge.localhost/", "mgmedia://localhost/a", "javascript:alert(1)", "file:///C:/x"] {
            assert!(!navigation_allowed(no), "{no}");
        }
    }

    #[test]
    fn event_names() {
        assert!(valid_event("theme_changed"));
        assert!(!valid_event("x');alert(1);//"));
        assert!(!valid_event(""));
    }

    #[test]
    fn bridge_script_is_filled_in() {
        let s = bridge_script("abc", Some(r##"{"bg_color":"#000000"}"##), "Shop \"bot\"</script>");
        assert!(!s.contains("__MG_"));
        assert!(s.contains(r#"const TOKEN = "abc";"#));
        assert!(s.contains(r##"const THEME = {"bg_color":"#000000"};"##));
        assert!(s.contains(r#""Shop \"bot\"</script>""#));
        // Anything but a JSON object never reaches the script.
        assert!(bridge_script("t", Some("alert(1)"), "b").contains("const THEME = null;"));
    }

    #[test]
    fn bridge_accepts_only_known_events_from_live_sessions() {
        let token = new_token().unwrap();
        assert_eq!(token.len(), 48);
        SESSIONS.lock().unwrap().insert(9_999, Session { token: token.clone(), bot_id: 1, chat_id: 1, query_id: None, button_text: None, silent: false, reply_to: None, confirm_close: false });
        let post = |t: &str, e: &str, d: &str| bridge_event(format!(r#"{{"t":"{t}","e":"{e}","d":{d}}}"#).as_bytes());
        let ev = post(&token, "web_app_close", "null").unwrap();
        assert_eq!((ev.id, ev.event.as_str()), (9_999, "web_app_close"));
        assert!(post(&token, "web_app_data_send", r#"{"data":"x"}"#).is_some());
        assert!(post(&token, "eval_anything", "null").is_none());
        assert!(post("wrong", "web_app_close", "null").is_none());
        assert!(post(&token, "web_app_close", "[1]").is_none());
        assert!(bridge_event(&vec![b' '; MAX_EVENT + 1]).is_none());
        SESSIONS.lock().unwrap().remove(&9_999);
        assert!(post(&token, "web_app_close", "null").is_none());
    }
}
