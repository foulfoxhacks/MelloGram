//! Group and channel moderation commands (see `mellogram_telegram::admin`).

use std::sync::Arc;

use mellogram_telegram::admin::{AdminRights, ChatAdmin, LogEntry, Member, MemberFilter, Permissions};
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn chat_admin(state: S<'_>, chat_id: i64) -> R<ChatAdmin> {
    state.telegram().await?.chat_admin(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn manage_members(state: S<'_>, chat_id: i64, filter: MemberFilter, query: Option<String>, offset: Option<i32>) -> R<Vec<Member>> {
    let query = query.unwrap_or_default();
    if query.chars().count() > 64 {
        return Err("search text is too long".into());
    }
    state.telegram().await?.members(chat_id, filter, &query, offset.unwrap_or(0), 100).await.map_err(err)
}

#[tauri::command]
pub async fn kick_member(state: S<'_>, chat_id: i64, user_id: i64) -> R<()> {
    state.telegram().await?.kick(chat_id, user_id).await.map_err(err)
}

/// `permissions` absent = full ban; present = restriction. `until` 0 = forever.
#[tauri::command]
pub async fn restrict_member(state: S<'_>, chat_id: i64, user_id: i64, permissions: Option<Permissions>, until: Option<i64>) -> R<()> {
    state.telegram().await?.restrict(chat_id, user_id, permissions, until.unwrap_or(0)).await.map_err(err)
}

#[tauri::command]
pub async fn unrestrict_member(state: S<'_>, chat_id: i64, user_id: i64) -> R<()> {
    state.telegram().await?.unrestrict(chat_id, user_id).await.map_err(err)
}

#[tauri::command]
pub async fn set_admin(state: S<'_>, chat_id: i64, user_id: i64, rights: AdminRights, rank: Option<String>) -> R<()> {
    state.telegram().await?.set_admin(chat_id, user_id, rights, rank).await.map_err(err)
}

#[tauri::command]
pub async fn set_default_permissions(state: S<'_>, chat_id: i64, permissions: Permissions) -> R<()> {
    state.telegram().await?.set_default_permissions(chat_id, permissions).await.map_err(err)
}

#[tauri::command]
pub async fn set_slow_mode(state: S<'_>, chat_id: i64, seconds: i32) -> R<()> {
    state.telegram().await?.set_slow_mode(chat_id, seconds).await.map_err(err)
}

#[tauri::command]
pub async fn admin_log(state: S<'_>, chat_id: i64, query: Option<String>, before: Option<i64>) -> R<Vec<LogEntry>> {
    let query = query.unwrap_or_default();
    if query.chars().count() > 64 {
        return Err("search text is too long".into());
    }
    state.telegram().await?.admin_log(chat_id, &query, before, 50).await.map_err(err)
}
