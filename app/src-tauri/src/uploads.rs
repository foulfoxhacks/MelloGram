//! Files picked with the composer's attach button. A webview file picker hands
//! the page file *contents*, not a path, and Tauri's raw-bytes IPC is not
//! available on Android, so the page streams each file here in base64 chunks.
//! Chunks land in `<cache>/uploads/`, a private staging folder; the send path
//! then treats the staged file like a dropped one and deletes it afterwards.
//! Leftovers older than a day are cleared at startup.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use serde::Serialize;
use tauri::{Manager, State};

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

/// Telegram's own limit for a single file (non-Premium).
pub const MAX_UPLOAD: u64 = 2000 * 1024 * 1024;
/// Largest chunk the page may send at once (decoded bytes).
const MAX_CHUNK: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub struct Uploads {
    active: Mutex<HashMap<String, Staging>>,
}

struct Staging {
    path: PathBuf,
    name: String,
    declared: u64,
    written: u64,
}

#[derive(Serialize)]
pub struct StagedFile {
    path: String,
    name: String,
    bytes: u64,
}

pub fn uploads_dir(app: &tauri::AppHandle) -> R<PathBuf> {
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("uploads");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// True for files this module staged (and may therefore delete).
pub fn is_staged(app: &tauri::AppHandle, path: &Path) -> bool {
    match (uploads_dir(app), path.parent()) {
        (Ok(dir), Some(parent)) => parent == dir,
        _ => false,
    }
}

/// Removes staged files older than a day (crashes, cancelled sends).
pub fn clean_stale(app: &tauri::AppHandle) {
    let Ok(dir) = uploads_dir(app) else { return };
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() > 86_400);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

fn random_id() -> R<String> {
    let mut b = [0u8; 12];
    getrandom::getrandom(&mut b).map_err(|e| e.to_string())?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

#[tauri::command]
pub fn begin_upload(state: S<'_>, name: String, size: u64) -> R<String> {
    if size == 0 {
        return Err("That file is empty.".into());
    }
    if size > MAX_UPLOAD {
        return Err("Telegram accepts files up to 2 GB.".into());
    }
    let name = crate::media::safe_file_name(&name);
    let id = random_id()?;
    let path = uploads_dir(&state.app)?.join(format!("{id}-{name}"));
    std::fs::File::create(&path).map_err(|e| e.to_string())?;
    state.uploads.active.lock().unwrap().insert(id.clone(), Staging { path, name, declared: size, written: 0 });
    Ok(id)
}

#[tauri::command]
pub fn upload_chunk(state: S<'_>, id: String, data: String) -> R<u64> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).map_err(|_| "corrupt upload chunk".to_string())?;
    if bytes.len() > MAX_CHUNK {
        return Err("upload chunk too large".into());
    }
    let mut active = state.uploads.active.lock().unwrap();
    let s = active.get_mut(&id).ok_or("unknown upload")?;
    if s.written + bytes.len() as u64 > s.declared {
        let path = s.path.clone();
        active.remove(&id);
        let _ = std::fs::remove_file(path);
        return Err("the file is larger than announced".into());
    }
    let mut f = std::fs::OpenOptions::new().append(true).open(&s.path).map_err(|e| e.to_string())?;
    f.write_all(&bytes).map_err(|e| e.to_string())?;
    s.written += bytes.len() as u64;
    Ok(s.written)
}

#[tauri::command]
pub fn finish_upload(state: S<'_>, id: String) -> R<StagedFile> {
    let s = state.uploads.active.lock().unwrap().remove(&id).ok_or("unknown upload")?;
    if s.written != s.declared {
        let _ = std::fs::remove_file(&s.path);
        return Err("the upload was incomplete".into());
    }
    Ok(StagedFile { path: s.path.to_string_lossy().into_owned(), name: s.name, bytes: s.written })
}

#[tauri::command]
pub fn cancel_upload(state: S<'_>, id: String) {
    if let Some(s) = state.uploads.active.lock().unwrap().remove(&id) {
        let _ = std::fs::remove_file(s.path);
    }
}

/// Deletes a staged file the user removed from the composer before sending.
#[tauri::command]
pub fn discard_staged(state: S<'_>, path: String) {
    let p = PathBuf::from(path);
    if is_staged(&state.app, &p) {
        let _ = std::fs::remove_file(p);
    }
}
