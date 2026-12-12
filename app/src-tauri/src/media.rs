//! Media cache, downloads, saving and location sending.
//!
//! Files are stored encrypted in `<app cache>/media/` (see `media_vault`)
//! under names the app generates (`<chat>_<message>_<variant>.<ext>.mgc`); the
//! extension comes from a fixed allow-list, never from Telegram-supplied file
//! names. The webview loads them through the `mgmedia:` protocol, which
//! decrypts on the fly.

use std::collections::HashMap;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use mellogram_telegram::MediaVariant;
use serde::Serialize;
use tauri::{Manager, State};

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

/// Decompressed Lottie JSON is capped; real stickers are well under 1 MB.
const MAX_LOTTIE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Default)]
pub struct MediaState {
    /// One lock per file so concurrent requests download it once.
    inflight: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Device key for the encrypted cache.
    pub key: crate::media_vault::VaultKey,
    /// The last few media failures, shown in Settings → Diagnostics (on
    /// Windows and Android there is no console to read warnings from).
    errors: Mutex<std::collections::VecDeque<MediaError>>,
}

#[derive(Clone, Serialize)]
pub struct MediaError {
    at: i64,
    what: String,
}

impl MediaState {
    pub fn note(&self, what: String) {
        tracing::warn!("{what}");
        let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
        let mut list = self.errors.lock().unwrap();
        if list.len() >= 30 {
            list.pop_front();
        }
        list.push_back(MediaError { at, what });
    }
}

/// Lets the window report a media file that downloaded but would not
/// display (bad URL, unreadable bytes), so Diagnostics shows both halves.
#[tauri::command]
pub fn media_report(state: S<'_>, what: String) {
    let what: String = what.chars().filter(|c| !c.is_control()).take(200).collect();
    state.media.note(format!("display: {what}"));
}

#[tauri::command]
pub fn media_errors(state: S<'_>) -> Vec<MediaError> {
    state.media.errors.lock().unwrap().iter().rev().cloned().collect()
}

/// An 8×8 PNG sealed into the encrypted cache and served back through the
/// `mgmedia:` protocol: checks the whole media path without Telegram.
const SELFTEST_PNG: [u8; 74] = [
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0, 75, 109, 41, 220, 0, 0, 0, 17, 73, 68, 65, 84, 120, 156, 99, 168,
    137, 249, 143, 21, 49, 12, 45, 9, 0, 225, 171, 117, 193, 249, 229, 170, 134, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

#[tauri::command]
pub fn media_selftest(state: S<'_>) -> R<String> {
    let run = || -> R<String> {
        let dir = cache_dir(&state)?;
        let key = state.media.key.get(&state.secrets)?;
        let name = "selftest.png";
        let path = crate::media_vault::sealed_path(&dir, name);
        crate::media_vault::seal_from(&key, name, &SELFTEST_PNG[..], SELFTEST_PNG.len() as u64, &path)?;
        Ok(crate::media_vault::url(name))
    };
    run().map_err(|e| {
        state.media.note(format!("media self-test could not write the encrypted cache: {e}"));
        e
    })
}

/// Longest wait for one profile photo or thumbnail.
const PHOTO_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(25);

fn cache_dir(state: &AppState) -> R<PathBuf> {
    state.media_dir()
}

/// File extension from a MIME type, from a fixed allow-list.
pub fn extension_for(mime: Option<&str>, thumbnail: bool) -> &'static str {
    if thumbnail {
        return "jpg";
    }
    match mime.unwrap_or("") {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/quicktime" => "mov",
        "audio/ogg" | "audio/opus" => "ogg",
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "m4a",
        "audio/flac" => "flac",
        "audio/wav" | "audio/x-wav" => "wav",
        "application/x-tgsticker" => "tgs",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        _ => "bin",
    }
}

/// Inflates a TGS (gzip-compressed Lottie) file to JSON with a size cap.
pub fn inflate_tgs(compressed: &[u8]) -> R<Vec<u8>> {
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(compressed)
        .take(MAX_LOTTIE_BYTES + 1)
        .read_to_end(&mut out)
        .map_err(|_| "animated sticker is not valid gzip".to_string())?;
    if out.len() as u64 > MAX_LOTTIE_BYTES {
        return Err("animated sticker is too large".into());
    }
    serde_json::from_slice::<serde::de::IgnoredAny>(&out).map_err(|_| "animated sticker is not valid Lottie JSON".to_string())?;
    Ok(out)
}

#[derive(Serialize)]
pub struct MediaFile {
    url: String,
    bytes: u64,
}

/// Downloads (once) and returns a loadable URL for a message's media.
#[tauri::command]
pub async fn media_file(state: S<'_>, chat_id: i64, message_id: i32, variant: String, mime: Option<String>) -> R<Option<MediaFile>> {
    let thumb = variant == "thumb";
    let max_bytes = u64::from(state.store.lock().unwrap().settings.media.max_download_mb.clamp(1, 4000)) * 1024 * 1024;
    let ext = extension_for(mime.as_deref(), thumb);
    let dir = cache_dir(&state)?;
    let stem = format!("{chat_id}_{message_id}_{}", if thumb { "thumb" } else { "full" });
    let name = format!("{stem}.{}", if ext == "tgs" { "json" } else { ext });
    let final_path = crate::media_vault::sealed_path(&dir, &name);
    let key = state.media.key.get(&state.secrets)?;

    let lock = {
        let mut map = state.media.inflight.lock().unwrap();
        Arc::clone(map.entry(stem.clone()).or_default())
    };
    let _guard = lock.lock().await;
    let downloaded = !final_path.is_file();
    if downloaded {
        let tg = state.telegram().await?;
        let raw = dir.join(format!("{stem}.{ext}.dl"));
        let variant = if thumb { MediaVariant::Thumbnail } else { MediaVariant::Full };
        // Thumbnails are small: give up quickly so the next one can load.
        let limit = if thumb { PHOTO_TIMEOUT } else { std::time::Duration::from_secs(600) };
        let got = tokio::time::timeout(limit, tg.download_media(chat_id, message_id, variant, &raw, max_bytes))
            .await
            .map_err(|_| format!("timed out after {}s", limit.as_secs()))
            .and_then(|r| r.map_err(|e| e.to_string()));
        let got = match got {
            Ok(g) => g,
            Err(e) => {
                state.media.inflight.lock().unwrap().remove(&stem);
                state.media.note(format!("media {chat_id}/{message_id} ({}): {e}", if thumb { "thumbnail" } else { "file" }));
                return Err(e);
            }
        };
        if !got {
            state.media.inflight.lock().unwrap().remove(&stem);
            return Ok(None);
        }
        let (raw2, name2, final2, key2) = (raw.clone(), name.clone(), final_path.clone(), key.clone());
        tauri::async_runtime::spawn_blocking(move || {
            if ext == "tgs" {
                let bytes = std::fs::read(&raw2).map_err(|e| e.to_string());
                let _ = std::fs::remove_file(&raw2);
                let json = inflate_tgs(&bytes?)?;
                crate::media_vault::seal_from(&key2, &name2, json.as_slice(), json.len() as u64, &final2)
            } else {
                crate::media_vault::seal_file(&key2, &name2, &raw2, &final2)
            }
        })
        .await
        .map_err(|e| e.to_string())??;
    }
    state.media.inflight.lock().unwrap().remove(&stem);
    let bytes = crate::media_vault::open(&key, &name, &final_path).map(|f| f.len()).unwrap_or(0);
    if downloaded {
        state.traffic.record("in", "telegram", "upload.getFile", bytes, if thumb { "media thumbnail" } else { "media file" });
    }
    Ok(Some(MediaFile { url: crate::media_vault::url(&name), bytes }))
}

/// Largest text file whose contents can be copied or previewed.
const TEXT_LIMIT: u64 = 256 * 1024;

/// The text inside a small text file (up to 256 KB of UTF-8), for "Copy
/// contents" and the inline preview. Binary files are refused.
#[tauri::command]
pub async fn media_text(state: S<'_>, chat_id: i64, message_id: i32, mime: Option<String>, size: Option<u64>) -> R<String> {
    if size.is_some_and(|s| s > TEXT_LIMIT) {
        return Err("That file is larger than 256 KB.".into());
    }
    if media_file(state.clone(), chat_id, message_id, "full".into(), mime.clone()).await?.is_none() {
        return Err("That file is no longer available.".into());
    }
    let ext = extension_for(mime.as_deref(), false);
    let name = format!("{chat_id}_{message_id}_full.{}", if ext == "tgs" { "json" } else { ext });
    let path = crate::media_vault::sealed_path(&cache_dir(&state)?, &name);
    let key = state.media.key.get(&state.secrets)?;
    let mut file = crate::media_vault::open(&key, &name, &path)?;
    if file.len() > TEXT_LIMIT {
        return Err("That file is larger than 256 KB.".into());
    }
    let bytes = file.read_range(0, file.len())?;
    text_contents(bytes)
}

/// UTF-8 text without NUL bytes, or an error saying the file is not text.
fn text_contents(bytes: Vec<u8>) -> R<String> {
    if bytes.contains(&0) {
        return Err("That file isn't plain text.".into());
    }
    String::from_utf8(bytes).map_err(|_| "That file isn't UTF-8 text.".to_string())
}

/// A chat's small profile photo, cached by photo id (a new photo gets a new
/// file). Only digits are accepted for the id, so it can never form a path.
#[tauri::command]
pub async fn chat_photo(state: S<'_>, chat_id: i64, photo_id: String, big: Option<bool>) -> R<Option<String>> {
    let big = big.unwrap_or(false);
    if photo_id.is_empty() || photo_id.len() > 20 || !photo_id.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err("invalid photo id".into());
    }
    let id: i64 = photo_id.parse().map_err(|_| "invalid photo id".to_string())?;
    let dir = cache_dir(&state)?;
    let stem = format!("avatar_{chat_id}_{id}{}", if big { "_big" } else { "" });
    let name = format!("{stem}.jpg");
    let path = crate::media_vault::sealed_path(&dir, &name);
    let key = state.media.key.get(&state.secrets)?;
    let lock = {
        let mut map = state.media.inflight.lock().unwrap();
        Arc::clone(map.entry(stem.clone()).or_default())
    };
    let _guard = lock.lock().await;
    let cached = path.is_file();
    let result = if cached {
        Ok(true)
    } else {
        match state.telegram().await {
            Ok(tg) => {
                let raw = dir.join(format!("{name}.dl"));
                // Bounded: a download from another data centre that never
                // answers would otherwise hold one of the UI's four avatar
                // slots forever, and every avatar after it stays as initials.
                let dl = tokio::time::timeout(PHOTO_TIMEOUT, tg.download_profile_photo(chat_id, id, big, &raw)).await;
                let dl = dl.map_err(|_| format!("timed out after {}s", PHOTO_TIMEOUT.as_secs())).and_then(|r| r.map_err(|e| e.to_string()));
                match dl {
                    Ok(true) => crate::media_vault::seal_file(&key, &name, &raw, &path).map(|()| true),
                    other => {
                        let _ = std::fs::remove_file(&raw);
                        other
                    }
                }
            }
            Err(e) => Err(e),
        }
    };
    state.media.inflight.lock().unwrap().remove(&stem);
    if let Err(e) = &result {
        // Previously swallowed by the UI, which is how most avatars silently
        // stayed as initials. Chat ids are not secret; photo bytes are not logged.
        state.media.note(format!("profile photo for chat {chat_id}: {e}"));
    }
    let ok = result?;
    if ok && !cached {
        state.traffic.record("in", "telegram", "upload.getFile", std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0), "profile photo");
    }
    Ok(ok.then(|| crate::media_vault::url(&name)))
}

/// Lottie JSON for an animated (TGS) sticker, delivered over IPC so the UI
/// never needs fetch/CORS access to the cache.
#[tauri::command]
pub async fn media_lottie(state: S<'_>, chat_id: i64, message_id: i32) -> R<Option<String>> {
    let Some(_) = media_file(state.clone(), chat_id, message_id, "full".into(), Some("application/x-tgsticker".into())).await? else {
        return Ok(None);
    };
    let name = format!("{chat_id}_{message_id}_full.json");
    let key = state.media.key.get(&state.secrets)?;
    let mut file = crate::media_vault::open(&key, &name, &crate::media_vault::sealed_path(&cache_dir(&state)?, &name))?;
    let mut bytes = Vec::new();
    file.copy_to(&mut bytes)?;
    String::from_utf8(bytes).map(Some).map_err(|_| "animated sticker is not valid text".to_string())
}

/// Extensions that could run code if opened; saved files never auto-open,
/// and the UI warns for these.
const RISKY: &[&str] = &["exe", "msi", "bat", "cmd", "com", "scr", "ps1", "vbs", "js", "jse", "wsf", "hta", "jar", "apk", "app", "dmg", "pkg", "sh", "run", "deb", "rpm", "appimage", "lnk", "reg", "dll", "so", "dylib"];

/// Keeps letters, digits and a few safe characters; never a path.
pub fn safe_file_name(name: &str) -> String {
    let base = Path::new(name).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let cleaned: String = base.chars().map(|c| if c.is_alphanumeric() || " ._-()[]".contains(c) { c } else { '_' }).collect();
    let cleaned = cleaned.trim().trim_start_matches('.').chars().take(120).collect::<String>();
    if cleaned.is_empty() { "file".into() } else { cleaned }
}

#[derive(Serialize)]
pub struct SavedFile {
    path: String,
    risky: bool,
}

/// Copies a downloaded file to Downloads/MelloGram. Never opens it.
#[tauri::command]
pub async fn save_media(state: S<'_>, chat_id: i64, message_id: i32, mime: Option<String>, file_name: Option<String>) -> R<SavedFile> {
    let Some(file) = media_file(state.clone(), chat_id, message_id, "full".into(), mime.clone()).await? else {
        return Err("this message has no downloadable file".into());
    };
    let _ = file;
    let ext = extension_for(mime.as_deref(), false);
    let src_name = format!("{chat_id}_{message_id}_full.{}", if ext == "tgs" { "json" } else { ext });
    let src = crate::media_vault::sealed_path(&cache_dir(&state)?, &src_name);
    let key = state.media.key.get(&state.secrets)?;
    let downloads = state.app.path().download_dir().map_err(|e| e.to_string())?.join("MelloGram");
    std::fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
    let mut name = safe_file_name(file_name.as_deref().unwrap_or(&format!("mellogram-{message_id}.{ext}")));
    if Path::new(&name).extension().is_none() {
        name.push('.');
        name.push_str(ext);
    }
    let mut dest = downloads.join(&name);
    let mut n = 1;
    while dest.exists() {
        let stem = Path::new(&name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let e = Path::new(&name).extension().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        dest = downloads.join(format!("{stem} ({n}).{e}"));
        n += 1;
    }
    // Decrypted only into the file the user asked to save.
    let mut out = std::io::BufWriter::new(std::fs::File::create(&dest).map_err(|e| e.to_string())?);
    crate::media_vault::open(&key, &src_name, &src)?.copy_to(&mut out)?;
    std::io::Write::flush(&mut out).map_err(|e| e.to_string())?;
    let risky = dest.extension().map(|e| RISKY.contains(&e.to_string_lossy().to_ascii_lowercase().as_str())).unwrap_or(false);
    Ok(SavedFile { path: dest.to_string_lossy().into_owned(), risky })
}

#[tauri::command]
pub async fn send_location(state: S<'_>, chat_id: i64, lat: f64, long: f64, silent: Option<bool>) -> R<mellogram_core::IncomingMessage> {
    let mut msg = state.telegram().await?.send_location(chat_id, lat, long, silent.unwrap_or(false)).await.map_err(|e| e.to_string())?;
    state.decorate(std::slice::from_mut(&mut msg));
    Ok(msg)
}

#[tauri::command]
pub fn get_media_settings(state: S<'_>) -> mellogram_core::settings::MediaSettings {
    state.store.lock().unwrap().settings.media.clone()
}

#[tauri::command]
pub fn set_media_settings(state: S<'_>, media: mellogram_core::settings::MediaSettings) -> R<()> {
    state.store.lock().unwrap().settings.media = media;
    state.save()
}

/// Deletes the media cache.
#[tauri::command]
pub fn clear_media_cache(state: S<'_>) -> R<u64> {
    let dir = cache_dir(&state)?;
    let mut freed = 0;
    for e in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        if let Ok(m) = e.metadata() {
            if m.is_file() && std::fs::remove_file(e.path()).is_ok() {
                freed += m.len();
            }
        }
    }
    Ok(freed)
}

#[cfg(test)]
mod tests {

    #[test]
    fn text_contents_accepts_utf8_and_refuses_binary() {
        assert_eq!(text_contents(b"hello\nworld".to_vec()).unwrap(), "hello\nworld");
        assert!(text_contents(vec![0x68, 0x00, 0x69]).is_err());
        assert!(text_contents(vec![0xff, 0xfe, 0x41]).is_err());
    }

    use super::*;

    #[test]
    fn extensions_are_allow_listed() {
        assert_eq!(extension_for(Some("image/jpeg"), false), "jpg");
        assert_eq!(extension_for(Some("application/x-msdownload"), false), "bin");
        assert_eq!(extension_for(Some("text/html"), false), "bin");
        assert_eq!(extension_for(Some("video/mp4"), true), "jpg");
    }

    #[test]
    fn file_names_are_sanitised() {
        assert_eq!(safe_file_name("../../etc/passwd"), "passwd");
        // `\` is a path separator on Windows (only the last component is kept)
        // and an ordinary character elsewhere (replaced); either way nothing
        // can escape the download folder.
        let win = safe_file_name("C:\\Windows\\evil.exe");
        assert!(win == "evil.exe" || win == "C__Windows_evil.exe", "{win}");
        assert!(!win.contains(['\\', '/', ':']));
        assert_eq!(safe_file_name(".bashrc"), "bashrc");
        assert_eq!(safe_file_name(""), "file");
        assert_eq!(safe_file_name("photo 2026 (1).jpg"), "photo 2026 (1).jpg");
    }

    #[test]
    fn tgs_inflation_is_capped_and_validated() {
        use std::io::Write as _;
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(br#"{"v":"5.5.2","fr":60,"layers":[]}"#).unwrap();
        let ok = gz.finish().unwrap();
        assert!(inflate_tgs(&ok).is_ok());
        assert!(inflate_tgs(b"not gzip").is_err());
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        gz.write_all(&vec![b' '; (MAX_LOTTIE_BYTES + 10) as usize]).unwrap();
        assert!(inflate_tgs(&gz.finish().unwrap()).is_err(), "gzip bomb rejected");
    }
}
