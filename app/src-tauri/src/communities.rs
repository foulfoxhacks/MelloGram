//! Commands for Telegram Communities: the community page, join and leave,
//! notifications, collapse and pin in the chat list, and admin tools
//! (create, edit, link chats, link requests, community-wide bans).

use std::sync::Arc;

use mellogram_telegram::communities::{CommunityInfo, CommunitySummary, LinkRequestPage, MemberChats};
use serde::Serialize;
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Serialize)]
pub struct CommunityPage {
    #[serde(flatten)]
    info: CommunityInfo,
    /// Unix time notifications are muted until (0 = not muted).
    mute_until: i32,
}

#[tauri::command]
pub async fn list_communities(state: S<'_>) -> R<Vec<CommunitySummary>> {
    state.telegram().await?.joined_communities().await.map_err(err)
}

#[tauri::command]
pub async fn community_info(state: S<'_>, community_id: i64) -> R<CommunityPage> {
    let tg = state.telegram().await?;
    let info = tg.community_info(community_id).await.map_err(err)?;
    let mute_until = tg.community_mute_until(community_id).await.unwrap_or(0);
    Ok(CommunityPage { info, mute_until })
}

/// `minutes`: None = unmute, 0 = forever, otherwise mute for that long.
#[tauri::command]
pub async fn mute_community(state: S<'_>, community_id: i64, minutes: Option<u32>) -> R<()> {
    let until = match minutes {
        None => 0,
        Some(0) => i32::MAX,
        Some(m) => {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            i32::try_from(now + u64::from(m.min(525_600)) * 60).unwrap_or(i32::MAX)
        }
    };
    state.telegram().await?.set_community_mute(community_id, until).await.map_err(err)
}

#[tauri::command]
pub async fn create_community(state: S<'_>, title: String, about: Option<String>, chat_id: i64, hidden: Option<bool>) -> R<i64> {
    state.telegram().await?.create_community(&title, about.as_deref().unwrap_or(""), chat_id, hidden.unwrap_or(false)).await.map_err(err)
}

/// Links (`visible` or hidden) or unlinks (`remove`) a chat.
#[tauri::command]
pub async fn community_link(state: S<'_>, community_id: i64, chat_id: i64, visible: Option<bool>, remove: Option<bool>) -> R<bool> {
    state.telegram().await?.set_community_link(community_id, chat_id, visible.unwrap_or(true), remove.unwrap_or(false)).await.map_err(err)
}

#[tauri::command]
pub async fn collapse_community(state: S<'_>, community_id: i64, collapsed: bool) -> R<()> {
    state.telegram().await?.set_community_collapsed(community_id, collapsed).await.map_err(err)
}

#[tauri::command]
pub async fn pin_community(state: S<'_>, community_id: i64, pinned: bool) -> R<()> {
    state.telegram().await?.set_community_pinned(community_id, pinned).await.map_err(err)
}

#[tauri::command]
pub async fn join_community(state: S<'_>, community_id: i64) -> R<()> {
    state.telegram().await?.join_community(community_id).await.map_err(err)
}

#[tauri::command]
pub async fn leave_community(state: S<'_>, community_id: i64) -> R<()> {
    state.telegram().await?.leave_community(community_id).await.map_err(err)
}

#[tauri::command]
pub async fn edit_community(state: S<'_>, community_id: i64, title: Option<String>, about: Option<String>) -> R<()> {
    state.telegram().await?.edit_community(community_id, title.as_deref(), about.as_deref()).await.map_err(err)
}

#[tauri::command]
pub async fn community_link_requests(state: S<'_>, community_id: i64, offset: Option<String>) -> R<LinkRequestPage> {
    state.telegram().await?.community_link_requests(community_id, offset).await.map_err(err)
}

/// Approves or rejects one request (`chat_id`) or all of them.
#[tauri::command]
pub async fn answer_link_request(state: S<'_>, community_id: i64, chat_id: Option<i64>, approve: bool) -> R<()> {
    state.telegram().await?.answer_link_request(community_id, chat_id, approve).await.map_err(err)
}

#[tauri::command]
pub async fn community_ban(state: S<'_>, community_id: i64, user_id: i64, banned: bool) -> R<()> {
    state.telegram().await?.set_community_ban(community_id, user_id, banned).await.map_err(err)
}

#[tauri::command]
pub async fn community_member_chats(state: S<'_>, community_id: i64, user_id: i64) -> R<MemberChats> {
    state.telegram().await?.community_member_chats(community_id, user_id).await.map_err(err)
}
