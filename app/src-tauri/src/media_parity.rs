//! Commands for the media features of the official clients: videos with
//! playable metadata, round video messages, music, self-destructing and
//! view-once media, and video profile photos (see
//! `mellogram_telegram::media_parity`).
//!
//! Every file comes from the upload staging folder (`uploads.rs`): the
//! webview measures and, where asked, re-encodes the media, then streams the
//! result there. Staged files are deleted once Telegram has them.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use mellogram_core::{OutgoingFile, OutgoingMessage};
use mellogram_telegram::media_parity::{RichMedia, RichSend};
use mellogram_telegram::SendResult;
use serde::Deserialize;
use tauri::State;

use crate::commands::SendOutcome;
use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Staged files that are removed when the command is done with them, sent
/// or not (except the main file of a failed send, kept for a retry).
struct Staged(Vec<PathBuf>);

impl Staged {
    fn check(state: &AppState, path: &Path) -> R<()> {
        if crate::uploads::is_staged(&state.app, path) && path.is_file() {
            Ok(())
        } else {
            Err("that file is no longer staged; attach it again".into())
        }
    }
    fn clean(self) {
        for p in self.0 {
            let _ = std::fs::remove_file(p);
        }
    }
}

#[derive(Deserialize)]
pub struct RichRequest {
    chat_id: i64,
    #[serde(default)]
    text: String,
    #[serde(default)]
    format: bool,
    #[serde(default)]
    reply_to: Option<i32>,
    #[serde(default)]
    silent: bool,
    #[serde(default)]
    schedule_at: Option<i64>,
    media: RichMedia,
}

/// Sends one photo, video, round video or music track with its metadata,
/// thumbnail, cover and optional self-destruct timer. Plugins see it like
/// any other outgoing message and may change the caption or cancel it.
#[tauri::command]
pub async fn send_rich_media(state: S<'_>, request: RichRequest) -> R<SendOutcome> {
    let mut media = request.media;
    Staged::check(&state, &media.path)?;
    for p in media.thumb.iter().chain(media.cover.iter()) {
        Staged::check(&state, p)?;
    }
    media.file_name = crate::media::safe_file_name(&media.file_name);
    if state.e2e.chat_enabled(request.chat_id) {
        return Err("Encrypted messages can't carry attachments yet — send the file separately or turn encryption off for this chat.".into());
    }
    let schedule_at = match request.schedule_at {
        Some(at) => {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
            Some(crate::commands::validate_schedule(at, now)?)
        }
        None => None,
    };
    if schedule_at.is_some() && media.ttl_seconds.unwrap_or(0) != 0 {
        return Err("Self-destructing media can't be scheduled.".into());
    }
    let mut msg = OutgoingMessage::text(request.chat_id, request.text);
    msg.reply_to = request.reply_to;
    msg.silent = request.silent;
    msg.attachments = vec![OutgoingFile { path: media.path.clone(), file_name: media.file_name.clone(), voice: None }];
    let extras = Staged(media.thumb.iter().chain(media.cover.iter()).cloned().collect());
    let msg = match state.plugins.lock().unwrap().process_outgoing(msg) {
        Ok(m) => m,
        Err(reason) => {
            crate::state::Counters::bump(&state.counters.cancelled_sends);
            extras.clean();
            return Ok(SendOutcome::Cancelled { reason });
        }
    };
    let (caption, entities) = if request.format {
        mellogram_core::format::parse(&msg.text)
    } else {
        (msg.text.clone(), Vec::new())
    };
    let send = RichSend { chat_id: msg.chat_id, caption, entities, reply_to: msg.reply_to, silent: msg.silent, schedule_at };
    let tg = state.telegram().await?;
    let bytes = std::fs::metadata(&media.path).map(|m| m.len()).unwrap_or(0);
    let started = std::time::Instant::now();
    let sent = tg.send_rich_media(&send, &media).await;
    state.traffic.record("out", "telegram", "messages.sendMedia", bytes, "media");
    extras.clean();
    let mut message = match sent {
        Ok(m) => m,
        Err(e) => {
            crate::state::Counters::bump(&state.counters.send_failures);
            return Err(err(e));
        }
    };
    let _ = std::fs::remove_file(&media.path);
    crate::state::Counters::bump(&state.counters.sends);
    if let Some(at) = schedule_at {
        return Ok(SendOutcome::Scheduled { at });
    }
    state.decorate(std::slice::from_mut(&mut message));
    Ok(SendOutcome::Sent(SendResult { message, more: Vec::new(), latency_ms: started.elapsed().as_millis() as u64 }))
}

/// Opens self-destructing media: tells Telegram, which starts the timer.
#[tauri::command]
pub async fn open_ttl_media(state: S<'_>, chat_id: i64, message_id: i32) -> R<()> {
    state.telegram().await?.open_ttl_media(chat_id, message_id).await.map_err(err)
}

/// The cache file names of one message's media start with this.
fn message_prefix(chat_id: i64, message_id: i32) -> String {
    format!("{chat_id}_{message_id}_")
}

/// Removes a message's downloaded media from the cache (self-destructing
/// media once its time is up). Returns how many files were removed.
#[tauri::command]
pub fn purge_message_media(state: S<'_>, chat_id: i64, message_id: i32) -> R<usize> {
    let dir = state.media_dir()?;
    let prefix = message_prefix(chat_id, message_id);
    let mut removed = 0;
    for e in std::fs::read_dir(dir).map_err(err)?.flatten() {
        if e.file_name().to_string_lossy().starts_with(&prefix) && std::fs::remove_file(e.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

fn check_profile_video(state: &AppState, path: &Path, still: Option<&Path>) -> R<()> {
    Staged::check(state, path)?;
    if std::fs::metadata(path).map_err(err)?.len() > mellogram_telegram::media_parity::MAX_PROFILE_VIDEO_BYTES {
        return Err("profile videos can be at most 20 MB; choose a lower quality".into());
    }
    if let Some(s) = still {
        Staged::check(state, s)?;
    }
    Ok(())
}

/// Sets an animated profile photo for yourself.
#[tauri::command]
pub async fn set_profile_video(state: S<'_>, path: String, duration: f64, start_ts: f64, still: Option<String>) -> R<()> {
    let (path, still) = (PathBuf::from(path), still.map(PathBuf::from));
    let files = Staged([Some(path.clone()), still.clone()].into_iter().flatten().collect());
    let result = match check_profile_video(&state, &path, still.as_deref()) {
        Ok(()) => state.telegram().await?.set_profile_video(&path, duration, start_ts, still.as_deref()).await.map_err(err),
        Err(e) => Err(e),
    };
    files.clean();
    result
}

/// Sets an animated photo for a group or channel.
#[tauri::command]
pub async fn set_chat_video(state: S<'_>, chat_id: i64, path: String, duration: f64, start_ts: f64, still: Option<String>) -> R<()> {
    let (path, still) = (PathBuf::from(path), still.map(PathBuf::from));
    let files = Staged([Some(path.clone()), still.clone()].into_iter().flatten().collect());
    let result = match check_profile_video(&state, &path, still.as_deref()) {
        Ok(()) => state.telegram().await?.set_chat_video(chat_id, &path, duration, start_ts, still.as_deref()).await.map_err(err),
        Err(e) => Err(e),
    };
    files.clean();
    result
}

/// The animated profile video of a chat, from the encrypted media cache, or
/// `None` when its current photo is a still picture.
#[tauri::command]
pub async fn chat_photo_video(state: S<'_>, chat_id: i64) -> R<Option<String>> {
    let tg = state.telegram().await?;
    let dir = state.media_dir()?;
    let key = state.media.key.get(&state.secrets)?;
    let name_for = |photo_id: i64| format!("avatarvid_{chat_id}_{photo_id}.mp4");
    let cached_dir = dir.clone();
    let found = tg
        .download_profile_video(chat_id, |photo_id| {
            // Already sealed: point at the sealed file so it is not fetched again.
            let name = name_for(photo_id);
            let sealed = crate::media_vault::sealed_path(&cached_dir, &name);
            if sealed.is_file() {
                sealed
            } else {
                cached_dir.join(format!("{name}.dl"))
            }
        })
        .await
        .map_err(err)?;
    let Some((photo_id, path)) = found else { return Ok(None) };
    let name = name_for(photo_id);
    let sealed = crate::media_vault::sealed_path(&dir, &name);
    if path != sealed {
        let sealed_ok = crate::media_vault::seal_file(&key, &name, &path, &sealed);
        let _ = std::fs::remove_file(&path);
        sealed_ok?;
        state.traffic.record("in", "telegram", "upload.getFile", std::fs::metadata(&sealed).map(|m| m.len()).unwrap_or(0), "profile video");
    }
    Ok(Some(crate::media_vault::url(&name)))
}

#[cfg(test)]
mod tests {
    use super::message_prefix;

    #[test]
    fn purge_prefix_never_matches_another_message() {
        let p = message_prefix(11, 5);
        assert!("11_5_full.jpg".starts_with(&p));
        assert!(!"11_50_full.jpg".starts_with(&p));
        assert!(!"211_5_full.jpg".starts_with(&p));
        assert!("-1001_5_thumb.jpg".starts_with(&message_prefix(-1001, 5)));
        assert!(!"-1001_5_thumb.jpg".starts_with(&message_prefix(-100, 5)));
    }

    #[test]
    fn cached_profile_video_names_are_valid() {
        assert!(crate::media_vault::valid_name(&format!("avatarvid_{}_{}.mp4", -1001234, 987654321)));
    }
}
