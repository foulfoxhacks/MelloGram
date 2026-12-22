//! Restore opened windows and chats on relaunch (Telegram Desktop 7.1).
//!
//! When the setting is on (the default, as in Telegram Desktop), MelloGram
//! remembers per account the open chat, the message at the top of the view
//! and whether the info panel was open, plus the main window's size,
//! position and maximised state on desktop. Turning it off deletes the file,
//! so no chat ids stay on disk. MelloGram has no detached chat windows, so
//! there are none to restore.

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RestoreFile {
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub accounts: HashMap<String, ChatView>,
    #[serde(default)]
    pub window: Option<WindowGeometry>,
}

fn yes() -> bool {
    true
}

impl Default for RestoreFile {
    fn default() -> Self {
        Self { enabled: true, accounts: HashMap::new(), window: None }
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

#[derive(Serialize)]
pub struct RestoreView {
    enabled: bool,
    view: Option<ChatView>,
}

#[tauri::command]
pub fn restore_get(state: S<'_>, account: i64) -> RestoreView {
    let f = load(&state.dir);
    RestoreView { enabled: f.enabled, view: if f.enabled { f.accounts.get(&account.to_string()).cloned() } else { None } }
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
        update(&dir, |f| put_view(f, "1", ChatView { chat_id: Some(1), ..Default::default() })).unwrap();
        assert_eq!(load(&dir).accounts.len(), 1);
        update(&dir, |f| f.enabled = false).unwrap();
        let f = load(&dir);
        assert!(!f.enabled && f.accounts.is_empty() && f.window.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn defaults_to_on() {
        let f: RestoreFile = serde_json::from_str("{}").unwrap();
        assert!(f.enabled);
    }
}
