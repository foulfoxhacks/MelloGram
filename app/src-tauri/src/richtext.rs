//! Commands for rich messages (layer 233 block bodies: headings, lists,
//! tables, buttons, file blocks): send, edit, save a file block, press a
//! button in a block.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use mellogram_core::rich::{RichBlock, RichDoc};
use mellogram_core::IncomingMessage;
use serde::Serialize;
use tauri::{Manager, State};

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Staged uploads named by file and photo blocks. Anything that is not in
/// the app's private staging folder is refused, so a page can't make the
/// app upload an arbitrary file from disk.
fn staged_files(app: &tauri::AppHandle, doc: &RichDoc) -> R<Vec<PathBuf>> {
    let mut out = Vec::new();
    for b in doc.walk() {
        if let RichBlock::File { upload: Some(p), .. } | RichBlock::Photo { upload: Some(p), .. } = b {
            let path = PathBuf::from(p);
            if !crate::uploads::is_staged(app, &path) {
                return Err("attach files with the file button in the editor".into());
            }
            out.push(path);
        }
    }
    Ok(out)
}

fn check(state: &AppState, chat_id: i64, doc: &RichDoc) -> R<Vec<PathBuf>> {
    if state.e2e.chat_enabled(chat_id) {
        return Err("Rich messages can't be end-to-end encrypted; turn the lock off for this message.".into());
    }
    doc.validate_outgoing()?;
    staged_files(&state.app, doc)
}

#[tauri::command]
pub async fn send_rich_message(state: S<'_>, chat_id: i64, doc: RichDoc, reply_to: Option<i32>, silent: Option<bool>) -> R<Option<IncomingMessage>> {
    let staged = check(&state, chat_id, &doc)?;
    let tg = state.telegram().await?;
    let result = tg.send_rich(chat_id, &doc, reply_to, silent.unwrap_or(false)).await.map_err(err);
    for p in &staged {
        let _ = std::fs::remove_file(p);
    }
    let mut msg = result?;
    state.traffic.record("out", "telegram", "messages.sendMessage", doc.plain_text().len() as u64, "rich message");
    if let Some(m) = msg.as_mut() {
        state.decorate(std::slice::from_mut(m));
    }
    Ok(msg)
}

#[tauri::command]
pub async fn edit_rich_message(state: S<'_>, chat_id: i64, id: i32, doc: RichDoc) -> R<()> {
    let staged = check(&state, chat_id, &doc)?;
    let tg = state.telegram().await?;
    let result = tg.edit_rich(chat_id, id, &doc).await.map_err(err);
    for p in &staged {
        let _ = std::fs::remove_file(p);
    }
    result
}

#[derive(Serialize)]
pub struct SavedRichFile {
    path: String,
    risky: bool,
}

const RISKY: &[&str] = &["exe", "msi", "bat", "cmd", "com", "scr", "ps1", "vbs", "js", "jse", "wsf", "hta", "jar", "apk", "app", "dmg", "pkg", "sh", "run", "deb", "rpm", "appimage", "lnk", "reg", "dll", "so", "dylib"];

fn free_name(dir: &Path, name: &str) -> PathBuf {
    let mut dest = dir.join(name);
    let mut n = 1;
    while dest.exists() {
        let stem = Path::new(name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let ext = Path::new(name).extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
        dest = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    dest
}

/// Saves a file block to Downloads/MelloGram. Never opens it.
#[tauri::command]
pub async fn save_rich_file(state: S<'_>, chat_id: i64, message_id: i32, document_id: String, name: Option<String>) -> R<SavedRichFile> {
    let id: i64 = document_id.parse().map_err(|_| "invalid file id".to_string())?;
    let max_bytes = u64::from(state.store.lock().unwrap().settings.media.max_download_mb.clamp(1, 4000)) * 1024 * 1024;
    let downloads = state.app.path().download_dir().map_err(err)?.join("MelloGram");
    std::fs::create_dir_all(&downloads).map_err(err)?;
    let wanted = crate::media::safe_file_name(name.as_deref().unwrap_or(&format!("mellogram-{message_id}-{id}")));
    let dest = free_name(&downloads, &wanted);
    let tg = state.telegram().await?;
    let info = tg.download_rich_file(chat_id, message_id, id, &dest, max_bytes).await.map_err(err)?;
    state.traffic.record("in", "telegram", "upload.getFile", info.size.unwrap_or(0), "rich message file");
    let risky = dest.extension().is_some_and(|e| RISKY.contains(&e.to_string_lossy().to_ascii_lowercase().as_str()));
    Ok(SavedRichFile { path: dest.to_string_lossy().into_owned(), risky })
}

/// Presses a bot button in a rich message. Returns the bot's answer text or URL.
#[tauri::command]
pub async fn press_rich_button(state: S<'_>, chat_id: i64, message_id: i32, row: usize, column: usize) -> R<Option<String>> {
    let tg = state.telegram().await?;
    tg.press_rich_button(chat_id, message_id, row, column).await.map_err(err)
}

/// Text and entities as the lossless markers the composer stores (the
/// inverse of the send path's parser), for editing a message in place.
#[tauri::command]
pub fn to_markup(text: String, entities: Vec<mellogram_core::format::TextEntity>) -> String {
    let text: String = text.chars().take(65_536).collect();
    mellogram_core::format::to_markup(&text, &entities)
}
