//! Story commands beyond viewing: photo and video posting with privacy lists,
//! editing, the archive, profile highlights and albums, viewers, replies,
//! channel stories and stealth mode (see `mellogram_telegram::stories`).

use std::path::PathBuf;
use std::sync::Arc;

use mellogram_telegram::features::Person;
use mellogram_telegram::stories::{NewStory, Stealth, StoryAlbum, StoryEdit, StoryPage, StoryPeer, StoryViewers};
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

const MAX_PHOTO: u64 = 10 * 1024 * 1024;
const MAX_VIDEO: u64 = 100 * 1024 * 1024;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// A file the uploader staged; removed once used, whether or not posting works.
struct StagedMedia(PathBuf);

impl StagedMedia {
    fn new(state: &AppState, path: &str, video: bool) -> R<Self> {
        let path = PathBuf::from(path);
        if !crate::uploads::is_staged(&state.app, &path) {
            return Err(if video { "choose a video first" } else { "choose a photo first" }.into());
        }
        let staged = Self(path);
        let (max, what) = if video { (MAX_VIDEO, "story videos can be at most 100 MB") } else { (MAX_PHOTO, "photos can be at most 10 MB") };
        if std::fs::metadata(&staged.0).map_err(err)?.len() > max {
            return Err(what.into());
        }
        Ok(staged)
    }
}

impl Drop for StagedMedia {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Posts a photo or video story; `chat_id` posts as a channel or group you run.
#[tauri::command]
pub async fn send_story(state: S<'_>, chat_id: Option<i64>, path: String, story: NewStory) -> R<()> {
    let media = StagedMedia::new(&state, &path, story.video.is_some())?;
    state.telegram().await?.send_story(chat_id, &media.0, &story).await.map_err(err)
}

/// Changes a story's caption, audience and/or media (`path` = new file).
#[tauri::command]
pub async fn edit_story(state: S<'_>, chat_id: Option<i64>, story_id: i32, edit: StoryEdit, path: Option<String>) -> R<()> {
    let media = path.map(|p| StagedMedia::new(&state, &p, edit.video.is_some())).transpose()?;
    state.telegram().await?.edit_story(chat_id, story_id, &edit, media.as_ref().map(|m| m.0.as_path())).await.map_err(err)
}

#[tauri::command]
pub async fn delete_stories(state: S<'_>, chat_id: Option<i64>, ids: Vec<i32>) -> R<()> {
    state.telegram().await?.delete_stories(chat_id, &ids).await.map_err(err)
}

#[tauri::command]
pub async fn story_archive(state: S<'_>, chat_id: Option<i64>, offset_id: Option<i32>) -> R<StoryPage> {
    state.telegram().await?.story_archive(chat_id, offset_id.unwrap_or(0)).await.map_err(err)
}

#[tauri::command]
pub async fn pinned_stories(state: S<'_>, chat_id: Option<i64>, offset_id: Option<i32>) -> R<StoryPage> {
    state.telegram().await?.pinned_stories(chat_id, offset_id.unwrap_or(0)).await.map_err(err)
}

#[tauri::command]
pub async fn set_stories_pinned(state: S<'_>, chat_id: Option<i64>, ids: Vec<i32>, pinned: bool) -> R<()> {
    state.telegram().await?.set_stories_pinned(chat_id, &ids, pinned).await.map_err(err)
}

#[tauri::command]
pub async fn pin_stories_to_top(state: S<'_>, chat_id: Option<i64>, ids: Vec<i32>) -> R<()> {
    state.telegram().await?.pin_stories_to_top(chat_id, &ids).await.map_err(err)
}

#[tauri::command]
pub async fn story_albums(state: S<'_>, chat_id: Option<i64>) -> R<Vec<StoryAlbum>> {
    state.telegram().await?.story_albums(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn album_stories(state: S<'_>, chat_id: Option<i64>, album_id: i32, offset: Option<i32>) -> R<StoryPage> {
    state.telegram().await?.album_stories(chat_id, album_id, offset.unwrap_or(0)).await.map_err(err)
}

#[tauri::command]
pub async fn create_story_album(state: S<'_>, chat_id: Option<i64>, title: String, stories: Vec<i32>) -> R<StoryAlbum> {
    state.telegram().await?.create_story_album(chat_id, &title, &stories).await.map_err(err)
}

#[tauri::command]
pub async fn update_story_album(state: S<'_>, chat_id: Option<i64>, album_id: i32, title: Option<String>, add: Vec<i32>, remove: Vec<i32>) -> R<()> {
    state.telegram().await?.update_story_album(chat_id, album_id, title, &add, &remove).await.map_err(err)
}

#[tauri::command]
pub async fn delete_story_album(state: S<'_>, chat_id: Option<i64>, album_id: i32) -> R<()> {
    state.telegram().await?.delete_story_album(chat_id, album_id).await.map_err(err)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn story_viewers(state: S<'_>, chat_id: Option<i64>, story_id: i32, query: Option<String>, offset: Option<String>, just_contacts: Option<bool>, reactions_first: Option<bool>) -> R<StoryViewers> {
    state
        .telegram()
        .await?
        .story_viewers(chat_id, story_id, query.as_deref().unwrap_or(""), offset.as_deref().unwrap_or(""), just_contacts.unwrap_or(false), reactions_first.unwrap_or(false))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn reply_story(state: S<'_>, chat_id: i64, story_id: i32, text: String) -> R<()> {
    state.telegram().await?.reply_story(chat_id, story_id, &text).await.map_err(err)
}

#[tauri::command]
pub async fn peer_stories(state: S<'_>, chat_id: i64) -> R<Option<StoryPeer>> {
    state.telegram().await?.peer_stories(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn story_targets(state: S<'_>) -> R<Vec<Person>> {
    state.telegram().await?.story_targets().await.map_err(err)
}

#[tauri::command]
pub async fn story_link(state: S<'_>, chat_id: Option<i64>, story_id: i32) -> R<String> {
    state.telegram().await?.story_link(chat_id, story_id).await.map_err(err)
}

#[tauri::command]
pub async fn stealth_status(state: S<'_>) -> R<Stealth> {
    state.telegram().await?.stealth_status().await.map_err(err)
}

#[tauri::command]
pub async fn activate_stealth(state: S<'_>) -> R<Stealth> {
    state.telegram().await?.activate_stealth().await.map_err(err)
}
