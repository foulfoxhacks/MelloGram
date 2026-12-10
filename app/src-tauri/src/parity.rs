//! Commands for the Telegram-parity message and chat actions: reactions,
//! forwarding, pinning, in-chat search, mute, archive and active sessions.

use std::sync::Arc;

use mellogram_telegram::parity::SessionInfo;
use serde::Deserialize;
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn react_message(state: S<'_>, chat_id: i64, message_id: i32, emoji: Option<String>) -> R<()> {
    let tg = state.telegram().await?;
    tg.react(chat_id, message_id, emoji).await.map_err(err)?;
    state.traffic.record("out", "telegram", "messages.sendReaction", 16, "reaction");
    Ok(())
}

#[derive(Deserialize)]
pub struct ForwardRequest {
    from_chat: i64,
    ids: Vec<i32>,
    to_chats: Vec<i64>,
    #[serde(default)]
    hide_sender: bool,
    #[serde(default)]
    silent: bool,
}

/// Forwards to up to 20 chats at once. Returns how many chats received it.
#[tauri::command]
pub async fn forward_messages(state: S<'_>, request: ForwardRequest) -> R<usize> {
    let tg = state.telegram().await?;
    let mut done = 0;
    for to in request.to_chats.iter().take(20) {
        tg.forward(request.from_chat, &request.ids, *to, request.hide_sender, request.silent).await.map_err(err)?;
        state.traffic.record("out", "telegram", "messages.forwardMessages", 8 * request.ids.len() as u64, "forward");
        done += 1;
    }
    Ok(done)
}

#[tauri::command]
pub async fn pin_message(state: S<'_>, chat_id: i64, message_id: i32, pinned: bool, silent: Option<bool>) -> R<()> {
    let tg = state.telegram().await?;
    tg.set_pinned(chat_id, message_id, pinned, silent.unwrap_or(true)).await.map_err(err)
}

#[tauri::command]
pub async fn search_chat(state: S<'_>, chat_id: i64, query: String, limit: Option<usize>) -> R<Vec<mellogram_core::IncomingMessage>> {
    let tg = state.telegram().await?;
    let mut msgs = tg.search_chat(chat_id, &query, limit.unwrap_or(50)).await.map_err(err)?;
    state.traffic.record("out", "telegram", "messages.search", query.len() as u64, "search");
    state.decorate(&mut msgs);
    Ok(msgs)
}

/// `minutes`: None = unmute, 0 = forever, otherwise mute for that long.
#[tauri::command]
pub async fn mute_chat(state: S<'_>, chat_id: i64, minutes: Option<u32>) -> R<()> {
    let until = match minutes {
        None => 0,
        Some(0) => i32::MAX,
        Some(m) => {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            i32::try_from(now + u64::from(m.min(525_600)) * 60).unwrap_or(i32::MAX)
        }
    };
    let tg = state.telegram().await?;
    tg.set_mute(chat_id, until).await.map_err(err)
}

#[tauri::command]
pub async fn archive_chat(state: S<'_>, chat_id: i64, archived: bool) -> R<()> {
    let tg = state.telegram().await?;
    tg.set_archived(chat_id, archived).await.map_err(err)
}

/// How the composer text will look once sent: the same markdown parser the
/// send path uses, so the preview never disagrees with the result.
#[tauri::command]
pub fn preview_format(text: String) -> Translation {
    let text: String = text.chars().take(4096).collect();
    let (text, entities) = mellogram_core::format::parse(&text);
    Translation { text, entities }
}

#[tauri::command]
pub async fn pin_chat(state: S<'_>, chat_id: i64, pinned: bool) -> R<()> {
    let tg = state.telegram().await?;
    tg.set_dialog_pinned(chat_id, pinned).await.map_err(err)
}

#[derive(serde::Serialize)]
pub struct Translation {
    text: String,
    entities: Vec<mellogram_core::format::TextEntity>,
}

#[tauri::command]
pub async fn translate_message(state: S<'_>, chat_id: i64, message_id: i32, to_lang: String) -> R<Translation> {
    let to = to_lang.trim().to_ascii_lowercase();
    let tg = state.telegram().await?;
    let (text, entities) = tg.translate(chat_id, message_id, &to).await.map_err(err)?;
    state.traffic.record("out", "telegram", "messages.translateText", 16, "translation");
    Ok(Translation { text, entities })
}

#[tauri::command]
pub async fn list_sessions(state: S<'_>) -> R<Vec<SessionInfo>> {
    let tg = state.telegram().await?;
    tg.sessions().await.map_err(err)
}

#[tauri::command]
pub async fn terminate_session(state: S<'_>, hash: String) -> R<()> {
    let hash: i64 = hash.parse().map_err(|_| "invalid session id".to_string())?;
    let tg = state.telegram().await?;
    tg.terminate_session(hash).await.map_err(err)
}
