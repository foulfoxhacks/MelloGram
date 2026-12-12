//! Commands for shared media, global search, contacts, new groups and
//! channels, polls, privacy, blocked users, the sticker/GIF picker, invite
//! links and forum topics (see `mellogram_telegram::features`).

use std::sync::Arc;

use mellogram_core::IncomingMessage;
use mellogram_telegram::features::{
    DocPart, ForumTopic, GlobalResults, InviteLink, NewPoll, Person, PickerItem, PrivacyKey, PrivacyLevel, PrivacySetting, SharedKind, StickerCatalog,
};
use serde::Deserialize;
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn shared_media(state: S<'_>, chat_id: i64, kind: SharedKind, before: Option<i32>, limit: Option<usize>) -> R<Vec<IncomingMessage>> {
    let tg = state.telegram().await?;
    let msgs = tg.shared_media(chat_id, kind, before, limit.unwrap_or(40)).await.map_err(err)?;
    state.traffic.record("out", "telegram", "messages.search", 32, "shared media");
    Ok(msgs)
}

#[tauri::command]
pub async fn search_global(state: S<'_>, query: String) -> R<GlobalResults> {
    let tg = state.telegram().await?;
    let found = tg.search_global(&query, 30).await.map_err(err)?;
    state.traffic.record("out", "telegram", "messages.searchGlobal", query.len() as u64, "global search");
    Ok(found)
}

#[tauri::command]
pub async fn list_contacts(state: S<'_>) -> R<Vec<Person>> {
    state.telegram().await?.contacts().await.map_err(err)
}

#[derive(Deserialize)]
pub struct CreateChatRequest {
    title: String,
    #[serde(default)]
    about: String,
    #[serde(default)]
    channel: bool,
    #[serde(default)]
    members: Vec<i64>,
}

/// Creates a group or channel; returns its chat id.
#[tauri::command]
pub async fn create_chat(state: S<'_>, request: CreateChatRequest) -> R<i64> {
    let tg = state.telegram().await?;
    tg.create_chat(&request.title, &request.about, request.channel, &request.members).await.map_err(err)
}

#[tauri::command]
pub async fn vote_poll(state: S<'_>, chat_id: i64, message_id: i32, options: Vec<usize>) -> R<()> {
    state.telegram().await?.vote(chat_id, message_id, &options).await.map_err(err)
}

#[tauri::command]
pub async fn send_poll(state: S<'_>, chat_id: i64, poll: NewPoll) -> R<()> {
    state.telegram().await?.send_poll(chat_id, &poll).await.map_err(err)
}

#[tauri::command]
pub async fn get_privacy(state: S<'_>) -> R<Vec<PrivacySetting>> {
    state.telegram().await?.privacy().await.map_err(err)
}

#[tauri::command]
pub async fn set_privacy(state: S<'_>, key: PrivacyKey, level: PrivacyLevel) -> R<PrivacySetting> {
    state.telegram().await?.set_privacy(key, level).await.map_err(err)
}

#[tauri::command]
pub async fn list_blocked(state: S<'_>) -> R<Vec<Person>> {
    state.telegram().await?.blocked().await.map_err(err)
}

#[tauri::command]
pub async fn set_blocked(state: S<'_>, chat_id: i64, blocked: bool) -> R<()> {
    state.telegram().await?.set_blocked(chat_id, blocked).await.map_err(err)
}

#[tauri::command]
pub async fn picker_stickers(state: S<'_>) -> R<StickerCatalog> {
    state.telegram().await?.stickers(30).await.map_err(err)
}

#[tauri::command]
pub async fn picker_gifs(state: S<'_>) -> R<Vec<PickerItem>> {
    state.telegram().await?.saved_gifs().await.map_err(err)
}

fn doc_id(id: &str) -> R<i64> {
    if id.is_empty() || id.len() > 20 {
        return Err("invalid sticker id".into());
    }
    id.parse().map_err(|_| "invalid sticker id".to_string())
}

/// Downloads (once) a picker thumbnail or file into the encrypted cache and
/// returns its `mgmedia:` URL. Animated (TGS) stickers come back as Lottie JSON text
/// in `lottie` instead.
#[derive(serde::Serialize)]
pub struct PickerFile {
    url: Option<String>,
    lottie: Option<String>,
}

#[tauri::command]
pub async fn picker_file(state: S<'_>, id: String, part: String, mime: Option<String>) -> R<Option<PickerFile>> {
    let doc = doc_id(&id)?;
    let thumb = part == "thumb";
    let ext = crate::media::extension_for(if thumb { Some("image/webp") } else { mime.as_deref() }, false);
    let ext = if thumb { "webp" } else { ext };
    let dir = state.media_dir()?;
    let stored_ext = if ext == "tgs" { "json" } else { ext };
    let name = format!("doc{}_{}.{stored_ext}", doc.unsigned_abs(), if thumb { "thumb" } else { "full" });
    if !crate::media_vault::valid_name(&name) {
        return Err("unsupported sticker format".into());
    }
    let sealed = crate::media_vault::sealed_path(&dir, &name);
    let key = state.media.key.get(&state.secrets)?;
    if !sealed.is_file() {
        let tg = state.telegram().await?;
        let raw = dir.join(format!("doc{}_{}.dl", doc.unsigned_abs(), part.len()));
        let max = if thumb { 256 * 1024 } else { 8 * 1024 * 1024 };
        if !tg.download_picker_item(doc, if thumb { DocPart::Thumbnail } else { DocPart::Full }, &raw, max).await.map_err(err)? {
            return Ok(None);
        }
        let (n, k, s) = (name.clone(), key.clone(), sealed.clone());
        tauri::async_runtime::spawn_blocking(move || {
            if ext == "tgs" {
                let bytes = std::fs::read(&raw).map_err(err);
                let _ = std::fs::remove_file(&raw);
                let json = crate::media::inflate_tgs(&bytes?)?;
                crate::media_vault::seal_from(&k, &n, json.as_slice(), json.len() as u64, &s)
            } else {
                crate::media_vault::seal_file(&k, &n, &raw, &s)
            }
        })
        .await
        .map_err(err)??;
        state.traffic.record("in", "telegram", "upload.getFile", 0, "sticker picker");
    }
    if stored_ext == "json" {
        let mut file = crate::media_vault::open(&key, &name, &sealed)?;
        let mut bytes = Vec::new();
        file.copy_to(&mut bytes)?;
        return Ok(Some(PickerFile { url: None, lottie: Some(String::from_utf8(bytes).map_err(|_| "invalid animated sticker".to_string())?) }));
    }
    Ok(Some(PickerFile { url: Some(crate::media_vault::url(&name)), lottie: None }))
}

#[tauri::command]
pub async fn send_picker_item(state: S<'_>, chat_id: i64, id: String, reply_to: Option<i32>, silent: Option<bool>) -> R<()> {
    let doc = doc_id(&id)?;
    let tg = state.telegram().await?;
    tg.send_picker_item(chat_id, doc, reply_to, silent.unwrap_or(false)).await.map_err(err)?;
    state.traffic.record("out", "telegram", "messages.sendMedia", 32, "sticker or GIF");
    Ok(())
}

#[tauri::command]
pub async fn invite_link(state: S<'_>, chat_id: i64) -> R<InviteLink> {
    state.telegram().await?.invite_link(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn forum_topics(state: S<'_>, chat_id: i64) -> R<Vec<ForumTopic>> {
    state.telegram().await?.forum_topics(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn topic_history(state: S<'_>, chat_id: i64, topic_id: i32, before: Option<i32>) -> R<Vec<IncomingMessage>> {
    state.telegram().await?.topic_history(chat_id, topic_id, before, 50).await.map_err(err)
}

#[tauri::command]
pub async fn send_to_topic(state: S<'_>, chat_id: i64, topic_id: i32, text: String) -> R<()> {
    if text.chars().count() > 4096 {
        return Err("messages can be at most 4096 characters".into());
    }
    state.telegram().await?.send_to_topic(chat_id, topic_id, &text).await.map_err(err)
}

/// The message a `t.me` link points at, for an inline preview. `username`
/// is a public chat; `channel` is the number in a private `t.me/c/<n>/…`
/// link, which only works for chats you are in. Anything Telegram will not
/// show (private chat, deleted message) comes back as None.
#[tauri::command]
pub async fn message_link(state: S<'_>, username: Option<String>, channel: Option<i64>, message_id: i32) -> R<Option<serde_json::Value>> {
    if message_id <= 0 {
        return Ok(None);
    }
    let tg = state.telegram().await?;
    let chat_id = match (username, channel) {
        (Some(name), _) => {
            let name = name.trim_start_matches('@').to_ascii_lowercase();
            let valid = (4..=32).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
            if !valid {
                return Ok(None);
            }
            match tg.resolve_chat(&name).await {
                Ok(Some(id)) => id,
                _ => return Ok(None),
            }
        }
        (None, Some(n)) if (1..1_000_000_000_000).contains(&n) => -1_000_000_000_000 - n,
        _ => return Ok(None),
    };
    let Ok(Some(mut m)) = tg.message(chat_id, message_id).await else {
        return Ok(None);
    };
    if mellogram_e2e::is_overlay_text(&m.text) {
        m.text = "🔒 Encrypted message".into();
    }
    Ok(Some(serde_json::json!({ "chat_id": chat_id, "message": m })))
}

#[tauri::command]
pub async fn get_message(state: S<'_>, chat_id: i64, message_id: i32) -> R<Option<IncomingMessage>> {
    let msg = state.telegram().await?.message(chat_id, message_id).await.map_err(err)?;
    // Never show overlay ciphertext as a preview.
    Ok(msg.map(|mut m| {
        if mellogram_e2e::is_overlay_text(&m.text) {
            m.text = "🔒 Encrypted message".into();
        }
        m
    }))
}
