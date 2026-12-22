//! Channel and group tools: statistics, boosts, giveaways, welcome messages
//! and the news feed (see `mellogram_telegram::channels`).

use std::sync::Arc;

use mellogram_telegram::channels::{BoostList, BoostStatus, ChatStats, Giveaway, Graph, ItemStats, MyBoost, NewsFeed, WelcomeMessage};
use mellogram_telegram::features::Person;
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn chat_stats(state: S<'_>, chat_id: i64, dark: Option<bool>) -> R<ChatStats> {
    state.telegram().await?.chat_stats(chat_id, dark.unwrap_or(false)).await.map_err(err)
}

#[tauri::command]
pub async fn load_stats_graph(state: S<'_>, token: String, x: Option<i64>, dc: Option<i32>) -> R<Graph> {
    state.telegram().await?.load_stats_graph(&token, x, dc).await.map_err(err)
}

#[tauri::command]
pub async fn message_stats(state: S<'_>, chat_id: i64, message_id: i32, dark: Option<bool>) -> R<ItemStats> {
    state.telegram().await?.message_stats(chat_id, message_id, dark.unwrap_or(false)).await.map_err(err)
}

#[tauri::command]
pub async fn story_stats(state: S<'_>, chat_id: Option<i64>, story_id: i32, dark: Option<bool>) -> R<ItemStats> {
    state.telegram().await?.story_stats(chat_id, story_id, dark.unwrap_or(false)).await.map_err(err)
}

#[tauri::command]
pub async fn boost_status(state: S<'_>, chat_id: i64) -> R<BoostStatus> {
    state.telegram().await?.boost_status(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn my_boosts(state: S<'_>) -> R<Vec<MyBoost>> {
    state.telegram().await?.my_boosts().await.map_err(err)
}

#[tauri::command]
pub async fn apply_boost(state: S<'_>, chat_id: i64, slots: Vec<i32>) -> R<Vec<MyBoost>> {
    state.telegram().await?.apply_boost(chat_id, &slots).await.map_err(err)
}

#[tauri::command]
pub async fn list_boosters(state: S<'_>, chat_id: i64, gifts: Option<bool>, offset: Option<String>) -> R<BoostList> {
    state.telegram().await?.boosters(chat_id, gifts.unwrap_or(false), offset.as_deref().unwrap_or("")).await.map_err(err)
}

#[tauri::command]
pub async fn boost_link_chat(state: S<'_>, link: String) -> R<i64> {
    state.telegram().await?.boost_link_chat(&link).await.map_err(err)
}

#[tauri::command]
pub async fn giveaway_info(state: S<'_>, chat_id: i64, message_id: i32) -> R<Option<Giveaway>> {
    state.telegram().await?.giveaway(chat_id, message_id).await.map_err(err)
}

#[tauri::command]
pub async fn welcome_messages(state: S<'_>, chat_id: i64) -> R<Vec<WelcomeMessage>> {
    state.telegram().await?.welcome_messages(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn add_welcome_message(state: S<'_>, chat_id: i64, text: String) -> R<()> {
    state.telegram().await?.add_welcome_message(chat_id, &text).await.map_err(err)
}

#[tauri::command]
pub async fn edit_welcome_message(state: S<'_>, chat_id: i64, id: i32, text: String) -> R<()> {
    state.telegram().await?.edit_welcome_message(chat_id, id, &text).await.map_err(err)
}

/// Deletes one welcome message, or all of them when `id` is absent.
#[tauri::command]
pub async fn delete_welcome_message(state: S<'_>, chat_id: i64, id: Option<i32>) -> R<()> {
    state.telegram().await?.delete_welcome_message(chat_id, id).await.map_err(err)
}

#[tauri::command]
pub async fn channel_recommendations(state: S<'_>, chat_id: Option<i64>) -> R<Vec<Person>> {
    state.telegram().await?.channel_recommendations(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn news_feed(state: S<'_>, exclude: Option<Vec<i64>>, max_channels: Option<usize>, per_channel: Option<usize>) -> R<NewsFeed> {
    let exclude = exclude.unwrap_or_default();
    if exclude.len() > 1000 {
        return Err("too many hidden channels".into());
    }
    state.telegram().await?.news_feed(&exclude, max_channels.unwrap_or(25), per_channel.unwrap_or(4)).await.map_err(err)
}
