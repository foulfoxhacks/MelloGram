//! Restore opened windows and chats on relaunch (Telegram Desktop 7.1).
//!
//! When the setting is on (the default, as in Telegram Desktop), MelloGram
//! remembers per account the open chat, the message at the top of the view
//! (scroll position) and whether the info panel was open, plus on desktop
//! the main window's size, position and maximised state and every chat that
//! was open in its own window ("Open in new window"), with that window's
//! geometry. Turning it off deletes the file, so no chat ids stay on disk.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

const FILE: &str = "restore.json";
/// Only so many accounts' views are kept.
const MAX_ACCOUNTS: usize = 16;
/// Chat windows kept open at most (per account).
pub const MAX_DETACHED: usize = 12;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ChatView {
    pub chat_id: Option<i64>,
    /// Message shown at the top of the list (scroll position).
    #[serde(default)]
    pub anchor_id: Option<i32>,
    #[serde(default)]
    pub info_open: bool,
    /// Pixels between the anchor message and the top of the list.
    #[serde(default)]
    pub anchor_offset: i32,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
pub struct WindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

/// A chat open in its own window.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DetachedChat {
    pub account: String,
    pub chat_id: i64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub window: Option<WindowGeometry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RestoreFile {
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub accounts: HashMap<String, ChatView>,
    #[serde(default)]
    pub window: Option<WindowGeometry>,
    #[serde(default)]
    pub detached: Vec<DetachedChat>,
}

fn yes() -> bool {
    true
}

impl Default for RestoreFile {
    fn default() -> Self {
        Self { enabled: true, accounts: HashMap::new(), window: None, detached: Vec::new() }
    }
}

static LOCK: Mutex<()> = Mutex::new(());

pub fn load(dir: &Path) -> RestoreFile {
    std::fs::read_to_string(dir.join(FILE)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(dir: &Path, f: &RestoreFile) -> R<()> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{FILE}.tmp"));
    std::fs::write(&tmp, serde_json::to_vec(f).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, dir.join(FILE)).map_err(|e| e.to_string())
}

fn update(dir: &Path, f: impl FnOnce(&mut RestoreFile)) -> R<()> {
    let _g = LOCK.lock().unwrap();
    let mut file = load(dir);
    f(&mut file);
    if !file.enabled {
        // Off: only the switch itself is kept.
        file = RestoreFile { enabled: false, ..Default::default() };
    }
    save(dir, &file)
}

/// Keeps one account's view; drops the oldest-looking extras past the cap.
pub fn put_view(file: &mut RestoreFile, account: &str, view: ChatView) {
    if view.chat_id.is_none() {
        file.accounts.remove(account);
    } else {
        file.accounts.insert(account.to_owned(), view);
    }
    while file.accounts.len() > MAX_ACCOUNTS {
        let Some(k) = file.accounts.keys().next().cloned() else { break };
        file.accounts.remove(&k);
    }
}

/// Remembers a chat window (keeping its geometry if it was open before).
pub fn put_detached(file: &mut RestoreFile, account: &str, chat_id: i64, title: &str) {
    if let Some(d) = file.detached.iter_mut().find(|d| d.account == account && d.chat_id == chat_id) {
        d.title = title.to_owned();
        return;
    }
    file.detached.push(DetachedChat { account: account.to_owned(), chat_id, title: title.to_owned(), window: None });
    let mine: Vec<usize> = file.detached.iter().enumerate().filter(|(_, d)| d.account == account).map(|(i, _)| i).collect();
    if mine.len() > MAX_DETACHED {
        file.detached.remove(mine[0]);
    }
}

pub fn drop_detached(file: &mut RestoreFile, account: &str, chat_id: i64) {
    file.detached.retain(|d| !(d.account == account && d.chat_id == chat_id));
}

/// Window label for a chat window: `chat-<account>-<id>`, digits and `m`
/// for the minus sign (labels allow only a few characters).
pub fn window_label(account: &str, chat_id: i64) -> String {
    let id = if chat_id < 0 { format!("m{}", chat_id.unsigned_abs()) } else { chat_id.to_string() };
    let account: String = account.chars().filter(char::is_ascii_digit).collect();
    format!("chat-{account}-{id}")
}

/// The reverse of [`window_label`].
pub fn parse_label(label: &str) -> Option<(String, i64)> {
    let rest = label.strip_prefix("chat-")?;
    let (account, id) = rest.split_once('-')?;
    let digits = |t: &str| !t.is_empty() && t.len() <= 20 && t.bytes().all(|b| b.is_ascii_digit());
    let (negative, n) = match id.strip_prefix('m') {
        Some(n) => (true, n),
        None => (false, id),
    };
    if !digits(account) || !digits(n) {
        return None;
    }
    let n: i64 = n.parse().ok()?;
    let chat_id = if negative { -n } else { n };
    Some((account.to_owned(), chat_id))
}

#[derive(Serialize)]
pub struct DetachedView {
    chat_id: i64,
    title: String,
}

#[derive(Serialize)]
pub struct RestoreView {
    enabled: bool,
    view: Option<ChatView>,
    /// Chats that were open in their own windows (desktop).
    detached: Vec<DetachedView>,
}

#[tauri::command]
pub fn restore_get(state: S<'_>, account: i64) -> RestoreView {
    let f = load(&state.dir);
    let key = account.to_string();
    let detached = if f.enabled && cfg!(desktop) {
        f.detached.iter().filter(|d| d.account == key).map(|d| DetachedView { chat_id: d.chat_id, title: d.title.clone() }).collect()
    } else {
        Vec::new()
    };
    RestoreView { enabled: f.enabled, view: if f.enabled { f.accounts.get(&key).cloned() } else { None }, detached }
}

#[tauri::command]
pub fn restore_save(state: S<'_>, account: i64, view: ChatView) -> R<()> {
    if !load(&state.dir).enabled {
        return Ok(());
    }
    update(&state.dir, |f| put_view(f, &account.to_string(), view))
}

#[tauri::command]
pub fn restore_set_enabled(state: S<'_>, enabled: bool) -> R<()> {
    update(&state.dir, |f| f.enabled = enabled)
}

/// Opens a chat in its own window (Telegram Desktop's "Open in new window").
/// The window runs the same interface with only that chat.
#[tauri::command]
pub fn open_chat_window(app: tauri::AppHandle, state: S<'_>, account: i64, chat_id: i64, title: String) -> R<()> {
    #[cfg(desktop)]
    {
        let account = account.to_string();
        let title: String = title.chars().take(128).collect();
        let saved = load(&state.dir);
        let geometry = saved.detached.iter().find(|d| d.account == account && d.chat_id == chat_id).and_then(|d| d.window).filter(|_| saved.enabled);
        if saved.enabled {
            update(&state.dir, |f| put_detached(f, &account, chat_id, &title))?;
        }
        create_chat_window(&app, state.dir.clone(), &account, chat_id, &title, geometry)
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, state, account, chat_id, title);
        Err("chats open in their own window only on desktop".into())
    }
}

#[cfg(desktop)]
fn create_chat_window(app: &tauri::AppHandle, dir: std::path::PathBuf, account: &str, chat_id: i64, title: &str, geometry: Option<WindowGeometry>) -> R<()> {
    use tauri::webview::{PermissionKind, PermissionResponse};
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    let label = window_label(account, chat_id);
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let url = WebviewUrl::App(format!("index.html?chat={chat_id}").into());
    let mut builder = WebviewWindowBuilder::new(app, &label, url)
        // This window may call MelloGram's commands (bots::main_window_only),
        // so it must never show anything but MelloGram's own pages. Links
        // open in the browser through the interface, never in here.
        .on_navigation(|url| app_page(url))
        .title(if title.is_empty() { "MelloGram".to_owned() } else { format!("{title} — MelloGram") })
        .inner_size(480.0, 720.0)
        .min_inner_size(360.0, 420.0)
        // Voice notes, round videos and calls from this window, like the main one.
        .on_permission_request(|_, kind| match kind {
            PermissionKind::Microphone | PermissionKind::Camera | PermissionKind::DisplayCapture => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        });
    if let Some(g) = geometry.filter(|g| g.width >= 320 && g.height >= 240) {
        builder = builder.inner_size(f64::from(g.width), f64::from(g.height)).position(f64::from(g.x), f64::from(g.y));
    }
    let win = builder.build().map_err(|e| e.to_string())?;
    if geometry.is_some_and(|g| g.maximized) {
        let _ = win.maximize();
    }
    // Geometry is in physical pixels from here on; the builder took logical
    // ones, which match on the usual 100% scale and are close enough elsewhere.
    track_geometry(&win, dir, account.to_owned(), chat_id);
    Ok(())
}

#[cfg(desktop)]
fn track_geometry(win: &tauri::WebviewWindow, dir: std::path::PathBuf, account: String, chat_id: i64) {
    let w = win.clone();
    win.on_window_event(move |event| match event {
        // Closed by the user: not reopened next time. (Windows closed because
        // MelloGram quits are destroyed without this event and stay listed.)
        tauri::WindowEvent::CloseRequested { .. } => {
            let _ = update(&dir, |f| drop_detached(f, &account, chat_id));
        }
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
            if w.is_minimized().unwrap_or(false) {
                return;
            }
            let maximized = w.is_maximized().unwrap_or(false);
            let (Ok(pos), Ok(size), Ok(scale)) = (w.outer_position(), w.inner_size(), w.scale_factor()) else { return };
            let logical = |v: f64| (v / scale).round();
            let g = WindowGeometry { x: logical(pos.x as f64) as i32, y: logical(pos.y as f64) as i32, width: logical(size.width as f64) as u32, height: logical(size.height as f64) as u32, maximized };
            let _ = update(&dir, |f| {
                if let Some(d) = f.detached.iter_mut().find(|d| d.account == account && d.chat_id == chat_id) {
                    d.window = Some(match d.window.filter(|_| maximized) {
                        Some(old) => WindowGeometry { maximized: true, ..old },
                        None => g,
                    });
                }
            });
        }
        _ => {}
    });
}

/// MelloGram's own bundled pages (`tauri://localhost`, or
/// `http(s)://tauri.localhost` on Windows and Android).
pub fn app_page(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// The main window closed for good: chat windows close with it (they are
/// remembered for next time).
#[cfg(desktop)]
pub fn close_chat_windows(app: &tauri::AppHandle) {
    use tauri::Manager;
    for (label, w) in app.webview_windows() {
        if parse_label(&label).is_some() {
            let _ = w.destroy();
        }
    }
}

/// Desktop: put the main window back where it was and remember changes.
#[cfg(desktop)]
pub fn attach(app: &tauri::AppHandle, dir: std::path::PathBuf) {
    use tauri::Manager;
    let Some(win) = app.get_webview_window("main") else { return };
    let file = load(&dir);
    if let (true, Some(g)) = (file.enabled, file.window) {
        if g.width >= 320 && g.height >= 240 && on_some_monitor(&win, &g) {
            let _ = win.set_size(tauri::PhysicalSize::new(g.width, g.height));
            let _ = win.set_position(tauri::PhysicalPosition::new(g.x, g.y));
        }
        if g.maximized {
            let _ = win.maximize();
        }
    }
    let w = win.clone();
    win.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) | tauri::WindowEvent::CloseRequested { .. }) {
            let maximized = w.is_maximized().unwrap_or(false);
            let minimized = w.is_minimized().unwrap_or(false);
            if minimized {
                return;
            }
            let (Ok(pos), Ok(size)) = (w.outer_position(), w.inner_size()) else { return };
            let dir = dir.clone();
            let _ = update(&dir, |f| {
                let keep = f.window.filter(|_| maximized);
                // While maximised keep the normal-size geometry for later.
                f.window = Some(match keep {
                    Some(old) => WindowGeometry { maximized: true, ..old },
                    None => WindowGeometry { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized },
                });
            });
        }
    });
}

#[cfg(desktop)]
fn on_some_monitor(win: &tauri::WebviewWindow, g: &WindowGeometry) -> bool {
    let Ok(monitors) = win.available_monitors() else { return true };
    monitors.iter().any(|m| {
        let (p, s) = (m.position(), m.size());
        let cx = g.x + (g.width / 2) as i32;
        let cy = g.y + 20;
        cx >= p.x && cx < p.x + s.width as i32 && cy >= p.y && cy < p.y + s.height as i32
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn views_are_kept_and_cleared() {
        let mut f = RestoreFile::default();
        put_view(&mut f, "1", ChatView { chat_id: Some(5), anchor_id: Some(9), info_open: true, anchor_offset: 3 });
        assert_eq!(f.accounts["1"].anchor_id, Some(9));
        put_view(&mut f, "1", ChatView::default());
        assert!(f.accounts.is_empty());
        for i in 0..40 {
            put_view(&mut f, &i.to_string(), ChatView { chat_id: Some(i), ..Default::default() });
        }
        assert_eq!(f.accounts.len(), MAX_ACCOUNTS);
    }

    #[test]
    fn disabling_wipes_the_file() {
        let dir = std::env::temp_dir().join(format!("mg-restore-{}", std::process::id()));
        update(&dir, |f| {
            put_view(f, "1", ChatView { chat_id: Some(1), ..Default::default() });
            put_detached(f, "1", -100, "Group");
        })
        .unwrap();
        assert_eq!(load(&dir).accounts.len(), 1);
        assert_eq!(load(&dir).detached.len(), 1);
        update(&dir, |f| f.enabled = false).unwrap();
        let f = load(&dir);
        assert!(!f.enabled && f.accounts.is_empty() && f.window.is_none() && f.detached.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn defaults_to_on() {
        let f: RestoreFile = serde_json::from_str("{}").unwrap();
        assert!(f.enabled);
        assert!(f.detached.is_empty());
    }

    #[test]
    fn detached_windows_are_listed_once_and_capped() {
        let mut f = RestoreFile::default();
        put_detached(&mut f, "7", 5, "Ada");
        put_detached(&mut f, "7", 5, "Ada L.");
        put_detached(&mut f, "8", 5, "Other account");
        assert_eq!(f.detached.len(), 2);
        assert_eq!(f.detached[0].title, "Ada L.");
        for i in 0..20 {
            put_detached(&mut f, "7", 100 + i, "x");
        }
        assert_eq!(f.detached.iter().filter(|d| d.account == "7").count(), MAX_DETACHED);
        assert!(f.detached.iter().any(|d| d.account == "8"), "other accounts untouched");
        drop_detached(&mut f, "8", 5);
        assert!(!f.detached.iter().any(|d| d.account == "8"));
    }

    #[test]
    fn chat_windows_stay_on_app_pages() {
        for ok in ["tauri://localhost/index.html?chat=5", "http://tauri.localhost/index.html?chat=-1", "https://tauri.localhost/"] {
            assert!(app_page(&tauri::Url::parse(ok).unwrap()), "{ok}");
        }
        for bad in ["https://example.com/", "http://tauri.localhost.evil.com/", "file:///etc/passwd", "tauri://evil/"] {
            assert!(!app_page(&tauri::Url::parse(bad).unwrap()), "{bad}");
        }
    }

    #[test]
    fn labels_round_trip() {
        for (account, id) in [("12345", -1_000_000_000_021i64), ("1", 11), ("99", -5)] {
            let label = window_label(account, id);
            assert!(label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'), "{label}");
            assert_eq!(parse_label(&label), Some((account.to_owned(), id)));
        }
        assert_eq!(parse_label("main"), None);
        assert_eq!(parse_label("chat-1-x"), None);
        assert_eq!(parse_label("chat--5"), None);
        assert_eq!(parse_label("chat-1-+5"), None);
        assert_eq!(parse_label("miniapp-1"), None);
    }
}
