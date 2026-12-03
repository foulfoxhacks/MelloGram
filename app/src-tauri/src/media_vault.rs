//! Encrypted media cache.
//!
//! Every cached photo, video, sticker, voice note, file and avatar is stored
//! sealed (`<name>.mgc`, see `ametherian_truee2e::SealedStream`) under a key
//! derived from this install's device key, with the file name bound into the
//! encryption so files cannot be swapped. Nothing in `<app cache>/media/` is
//! readable without the key, which lives in the app-private config directory.
//!
//! The webview loads media through the `mgmedia:` protocol, which decrypts
//! only the requested byte range (64 KiB chunks), so video seeking works and
//! large files are never decrypted whole. Responses are `no-store`, so the
//! webview never writes the plaintext to its own disk cache.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use ametherian_truee2e::{DeviceKey, SealedStream, STREAM_CHUNK, STREAM_HEADER_LEN};
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime};

type R<T> = Result<T, String>;

/// Protocol scheme the webview loads media from.
pub const SCHEME: &str = "mgmedia";
/// Suffix of sealed files.
pub const SEALED_SUFFIX: &str = ".mgc";
/// Largest body returned for one range request.
const MAX_RANGE: u64 = 8 * 1024 * 1024;
/// Files up to this size are returned whole when no range is asked for.
const MAX_WHOLE: u64 = 32 * 1024 * 1024;

/// The device key, loaded once.
#[derive(Default)]
pub struct VaultKey(OnceLock<DeviceKey>);

impl VaultKey {
    pub fn get(&self, secrets: &crate::secrets::Secrets) -> R<DeviceKey> {
        if let Some(key) = self.0.get() {
            return Ok(key.clone());
        }
        let key = secrets.device_key()?;
        Ok(self.0.get_or_init(|| key).clone())
    }
}

/// Names the app generates (`123_45_full.jpg`, `avatar_1_2_big.jpg`): ASCII
/// letters, digits, `_`, `-` and one `.` before an allow-listed extension.
pub fn valid_name(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    !stem.is_empty()
        && name.len() <= 96
        && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && mime_for(ext).is_some()
}

fn context(name: &str) -> Vec<u8> {
    format!("media/{name}").into_bytes()
}

/// MIME type for an allow-listed extension.
pub fn mime_for(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "jpg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "ogg" => "audio/ogg",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "json" => "application/json",
        "pdf" => "application/pdf",
        "txt" => "text/plain; charset=utf-8",
        "bin" => "application/octet-stream",
        _ => return None,
    })
}

/// URL the webview loads `name` from, in the form Tauri uses for custom
/// protocols on this platform.
pub fn url(name: &str) -> String {
    if cfg!(any(windows, target_os = "android")) {
        format!("http://{SCHEME}.localhost/{name}")
    } else {
        format!("{SCHEME}://localhost/{name}")
    }
}

pub fn sealed_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}{SEALED_SUFFIX}"))
}

/// Seals `len` bytes from `reader` into `dst` (written to a temporary file,
/// then renamed, so a reader never sees a half-written file).
pub fn seal_from(key: &DeviceKey, name: &str, mut reader: impl Read, len: u64, dst: &Path) -> R<()> {
    let stream = SealedStream::create(key, &context(name), len).map_err(|e| e.to_string())?;
    let tmp = dst.with_extension("mgc.tmp");
    let result = (|| -> R<()> {
        let mut out = std::io::BufWriter::new(File::create(&tmp).map_err(|e| e.to_string())?);
        out.write_all(stream.header()).map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; STREAM_CHUNK];
        for i in 0..stream.chunk_count() {
            let n = stream.plain_chunk_len(i).map_err(|e| e.to_string())?;
            let chunk = buf.get_mut(..n).ok_or("chunk size")?;
            reader.read_exact(chunk).map_err(|_| "the file changed while it was being cached".to_string())?;
            out.write_all(&stream.seal_chunk(i, chunk).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        }
        out.flush().map_err(|e| e.to_string())?;
        drop(out);
        std::fs::rename(&tmp, dst).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Seals a plaintext file and deletes it.
pub fn seal_file(key: &DeviceKey, name: &str, src: &Path, dst: &Path) -> R<()> {
    let len = std::fs::metadata(src).map_err(|e| e.to_string())?.len();
    let file = File::open(src).map_err(|e| e.to_string())?;
    let result = seal_from(key, name, std::io::BufReader::new(file), len, dst);
    let _ = std::fs::remove_file(src);
    result
}

/// A sealed file opened for reading.
pub struct Opened {
    stream: SealedStream,
    file: File,
}

pub fn open(key: &DeviceKey, name: &str, path: &Path) -> R<Opened> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut header = [0u8; STREAM_HEADER_LEN];
    file.read_exact(&mut header).map_err(|_| "cached file is damaged".to_string())?;
    let stream = SealedStream::from_header(key, &context(name), &header).map_err(|_| "cached file is damaged".to_string())?;
    if file.metadata().map_err(|e| e.to_string())?.len() != stream.sealed_len() {
        return Err("cached file is damaged".into());
    }
    Ok(Opened { stream, file })
}

impl Opened {
    pub fn len(&self) -> u64 {
        self.stream.plaintext_len()
    }

    /// Plaintext bytes `start..end`.
    pub fn read_range(&mut self, start: u64, end: u64) -> R<Vec<u8>> {
        let end = end.min(self.len());
        let mut out = Vec::with_capacity(end.saturating_sub(start) as usize);
        if start >= end {
            return Ok(out);
        }
        let chunk = STREAM_CHUNK as u64;
        for i in start / chunk..=(end - 1) / chunk {
            let plain = self.chunk(i)?;
            let base = i * chunk;
            let from = (start.max(base) - base) as usize;
            let to = (end.min(base + plain.len() as u64) - base) as usize;
            out.extend_from_slice(plain.get(from..to).ok_or("range")?);
        }
        Ok(out)
    }

    fn chunk(&mut self, i: u64) -> R<zeroize::Zeroizing<Vec<u8>>> {
        let mut sealed = vec![0u8; self.stream.sealed_chunk_len(i).map_err(|e| e.to_string())?];
        self.file.seek(SeekFrom::Start(SealedStream::sealed_offset(i))).map_err(|e| e.to_string())?;
        self.file.read_exact(&mut sealed).map_err(|_| "cached file is damaged".to_string())?;
        self.stream.open_chunk(i, &sealed).map_err(|_| "cached file is damaged".to_string())
    }

    /// Writes the whole plaintext to `out`, one chunk at a time.
    pub fn copy_to(&mut self, out: &mut impl Write) -> R<()> {
        for i in 0..self.stream.chunk_count() {
            out.write_all(&self.chunk(i)?).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

/// Parses a single `Range: bytes=…` into `start..end` (end exclusive).
/// `None` = header absent; `Some(Err(()))` = unsatisfiable.
fn parse_range(value: Option<&str>, len: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = value?.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return Some(Err(()));
    }
    let (a, b) = spec.split_once('-')?;
    let range = match (a.trim(), b.trim()) {
        ("", n) => n.parse::<u64>().ok().filter(|&n| n > 0).map(|n| (len.saturating_sub(n), len)),
        (s, "") => s.parse::<u64>().ok().map(|s| (s, len)),
        (s, e) => s.parse::<u64>().ok().zip(e.parse::<u64>().ok()).filter(|(s, e)| s <= e).map(|(s, e)| (s, e.saturating_add(1).min(len))),
    };
    Some(range.filter(|(s, _)| *s < len).ok_or(()))
}

fn plain(status: StatusCode, text: &str) -> Response<Vec<u8>> {
    Response::builder().status(status).header(header::CONTENT_TYPE, "text/plain").body(text.as_bytes().to_vec()).unwrap_or_default()
}

/// Answers one `mgmedia:` request.
pub fn respond<Rt: Runtime>(app: &AppHandle<Rt>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    match serve(app, request) {
        Ok(response) => response,
        Err((status, text)) => plain(status, &text),
    }
}

fn serve<Rt: Runtime>(app: &AppHandle<Rt>, request: &Request<Vec<u8>>) -> Result<Response<Vec<u8>>, (StatusCode, String)> {
    let name = request.uri().path().trim_start_matches('/');
    if !valid_name(name) {
        return Err((StatusCode::NOT_FOUND, "not found".into()));
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("bin");
    let state = app.state::<std::sync::Arc<crate::state::AppState>>();
    let internal = |e: String| (StatusCode::INTERNAL_SERVER_ERROR, e);
    let key = state.media.key.get(&state.secrets).map_err(internal)?;
    let dir = app.path().app_cache_dir().map_err(|e| internal(e.to_string()))?.join("media");
    let path = sealed_path(&dir, name);
    if !path.is_file() {
        return Err((StatusCode::NOT_FOUND, "not found".into()));
    }
    let mut file = open(&key, name, &path).map_err(internal)?;
    let len = file.len();
    let range = parse_range(request.headers().get(header::RANGE).and_then(|v| v.to_str().ok()), len);
    let builder = Response::builder()
        .header(header::CONTENT_TYPE, mime_for(ext).unwrap_or("application/octet-stream"))
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    let (status, start, end) = match range {
        Some(Err(())) => {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Vec::new())
                .map_err(|e| internal(e.to_string()));
        }
        Some(Ok((s, e))) => (StatusCode::PARTIAL_CONTENT, s, e.min(s + MAX_RANGE)),
        None if len <= MAX_WHOLE => (StatusCode::OK, 0, len),
        None => (StatusCode::PARTIAL_CONTENT, 0, MAX_RANGE),
    };
    let body = file.read_range(start, end).map_err(internal)?;
    let builder = if status == StatusCode::PARTIAL_CONTENT {
        builder.header(header::CONTENT_RANGE, format!("bytes {start}-{}/{len}", start + body.len() as u64 - 1))
    } else {
        builder
    };
    builder.status(status).body(body).map_err(|e| internal(e.to_string()))
}

/// Deletes anything in the media cache that is not a sealed file: caches
/// written by older versions (plaintext) and interrupted downloads.
pub fn purge_plaintext<Rt: Runtime>(app: &AppHandle<Rt>) {
    let Ok(dir) = app.path().app_cache_dir().map(|d| d.join("media")) else { return };
    let Ok(entries) = std::fs::read_dir(&dir) else { return };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let sealed = path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(SEALED_SUFFIX));
        if !sealed && path.is_file() && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    if removed > 0 {
        tracing::info!("removed {removed} unencrypted media cache files");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_restricted() {
        assert!(valid_name("123_45_full.jpg"));
        assert!(valid_name("avatar_-100123_99_big.jpg"));
        assert!(!valid_name("../secrets/device.key"));
        assert!(!valid_name("a.exe"));
        assert!(!valid_name("a/b.jpg"));
        assert!(!valid_name(".jpg"));
        assert!(!valid_name("a..jpg"));
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 100), None);
        assert_eq!(parse_range(Some("bytes=0-"), 100), Some(Ok((0, 100))));
        assert_eq!(parse_range(Some("bytes=10-19"), 100), Some(Ok((10, 20))));
        assert_eq!(parse_range(Some("bytes=90-500"), 100), Some(Ok((90, 100))));
        assert_eq!(parse_range(Some("bytes=-10"), 100), Some(Ok((90, 100))));
        assert_eq!(parse_range(Some("bytes=100-"), 100), Some(Err(())));
        assert_eq!(parse_range(Some("bytes=5-1"), 100), Some(Err(())));
        assert_eq!(parse_range(Some("bytes=0-1,5-6"), 100), Some(Err(())));
    }

    #[test]
    fn seal_open_and_read_ranges() {
        let dir = std::env::temp_dir().join(format!("mg-vault-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let key = DeviceKey::generate().unwrap();
        let data: Vec<u8> = (0..(3 * STREAM_CHUNK + 999)).map(|i| (i % 253) as u8).collect();
        let src = dir.join("1_2_full.mp4.dl");
        std::fs::write(&src, &data).unwrap();
        let dst = sealed_path(&dir, "1_2_full.mp4");
        seal_file(&key, "1_2_full.mp4", &src, &dst).unwrap();
        assert!(!src.exists(), "plaintext is deleted");
        let on_disk = std::fs::read(&dst).unwrap();
        assert!(!on_disk.windows(64).any(|w| data.windows(64).next() == Some(w)), "no plaintext on disk");
        let mut f = open(&key, "1_2_full.mp4", &dst).unwrap();
        assert_eq!(f.len(), data.len() as u64);
        for (s, e) in [(0, 10), (STREAM_CHUNK as u64 - 3, STREAM_CHUNK as u64 + 3), (100, data.len() as u64), (data.len() as u64 - 1, data.len() as u64)] {
            assert_eq!(f.read_range(s, e).unwrap(), data[s as usize..e as usize]);
        }
        let mut all = Vec::new();
        f.copy_to(&mut all).unwrap();
        assert_eq!(all, data);
        // Renamed to another message's slot: refused.
        let other = sealed_path(&dir, "9_9_full.mp4");
        std::fs::copy(&dst, &other).unwrap();
        assert!(open(&key, "9_9_full.mp4", &other).and_then(|mut o| o.read_range(0, 10)).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
