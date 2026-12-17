//! Commands for scheduled messages, drafts, folders, your profile, group
//! editing, joining and leaving, contacts, bots, receipts, topics, comments,
//! invite links, sticker sets, sponsored messages and stories (see
//! `mellogram_telegram::{actions, stories}`).

use std::path::PathBuf;
use std::sync::Arc;

use mellogram_core::IncomingMessage;
use mellogram_telegram::actions::{
    self, BotAnswer, BotCommandInfo, ChatSwitch, FolderEdit, InlineResults, InviteDetails, InvitePreview, JoinRequest, Joined, LinkTarget, NewInvite, OwnProfile, ProfileEdit, Receipts, WebLogin,
};
use mellogram_telegram::features::Person;
use mellogram_telegram::stories::{Sponsored, StoryAudience, StoryPeer};
use mellogram_telegram::ChatFolder;
use serde::Serialize;
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

/// Photos for profiles, groups and stories.
const MAX_PHOTO: u64 = 10 * 1024 * 1024;
const MAX_STORY: u64 = 100 * 1024 * 1024;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Commands that only forward their arguments to one backend call.
macro_rules! forward {
    ($($(#[$doc:meta])* $name:ident => $method:ident($($arg:ident: $ty:ty $(=> $pass:expr)?),*) -> $out:ty;)*) => {$(
        $(#[$doc])*
        #[tauri::command]
        pub async fn $name(state: S<'_>, $($arg: $ty),*) -> R<$out> {
            state.telegram().await?.$method($(forward!(@ $arg $(=> $pass)?)),*).await.map_err(err)
        }
    )*};
    (@ $arg:ident) => { $arg };
    (@ $arg:ident => $pass:expr) => { $pass };
}

forward! {
    list_scheduled => scheduled(chat_id: i64) -> Vec<IncomingMessage>;
    send_scheduled_now => send_scheduled_now(chat_id: i64, ids: Vec<i32> => &ids) -> ();
    delete_scheduled => delete_scheduled(chat_id: i64, ids: Vec<i32> => &ids) -> ();
    save_folder => save_folder(folder: FolderEdit => &folder) -> i32;
    delete_folder => delete_folder(id: i32) -> ();
    order_folders => order_folders(ids: Vec<i32> => &ids) -> Vec<ChatFolder>;
    own_profile => own_profile() -> OwnProfile;
    edit_profile => edit_profile(profile: ProfileEdit => &profile) -> ();
    set_username => set_username(name: String => &name) -> ();
    delete_profile_photo => delete_profile_photo() -> ();
    set_account_ttl => set_account_ttl(days: i32) -> ();
    terminate_other_sessions => terminate_other_sessions() -> ();
    list_web_logins => web_logins() -> Vec<WebLogin>;
    check_invite => check_invite(hash: String => &hash) -> InvitePreview;
    join_invite => join_invite(hash: String => &hash) -> Joined;
    join_chat => join_public(chat_id: i64) -> Joined;
    leave_chat => leave(chat_id: i64) -> ();
    clear_history => clear_history(chat_id: i64, keep_chat: bool, both: bool) -> ();
    delete_channel => delete_channel(chat_id: i64) -> ();
    mark_unread => mark_unread(chat_id: i64, unread: bool) -> ();
    unread_mentions => unread_mentions(chat_id: i64) -> Vec<i32>;
    read_mentions => read_mentions(chat_id: i64) -> ();
    unpin_all => unpin_all(chat_id: i64) -> ();
    add_contact => add_contact(chat_id: i64, first: String => &first, last: String => &last, share_phone: bool) -> ();
    delete_contact => delete_contact(chat_id: i64) -> ();
    add_contact_by_phone => add_contact_by_phone(phone: String => &phone, first: String => &first, last: String => &last) -> Option<Person>;
    set_chat_title => set_chat_title(chat_id: i64, title: String => &title) -> ();
    set_chat_about => set_chat_about(chat_id: i64, about: String => &about) -> ();
    set_chat_username => set_chat_username(chat_id: i64, name: String => &name) -> ();
    set_chat_switch => set_chat_switch(chat_id: i64, switch: ChatSwitch, on: bool) -> ();
    set_auto_delete => set_auto_delete(chat_id: i64, seconds: i32) -> ();
    /// Returns how many people Telegram would not add.
    add_members => add_members(chat_id: i64, members: Vec<i64> => &members) -> usize;
    list_invites => invites(chat_id: i64) -> Vec<InviteDetails>;
    create_invite => create_invite(chat_id: i64, invite: NewInvite => &invite) -> InviteDetails;
    revoke_invite => revoke_invite(chat_id: i64, link: String => &link) -> ();
    join_requests => join_requests(chat_id: i64) -> Vec<JoinRequest>;
    answer_join_request => answer_join_request(chat_id: i64, user_id: i64, approve: bool) -> ();
    create_topic => create_topic(chat_id: i64, title: String => &title) -> ();
    edit_topic => edit_topic(chat_id: i64, topic_id: i32, title: Option<String>, closed: Option<bool>) -> ();
    pin_topic => pin_topic(chat_id: i64, topic_id: i32, pinned: bool) -> ();
    delete_topic => delete_topic(chat_id: i64, topic_id: i32) -> ();
    message_receipts => receipts(chat_id: i64, message_id: i32) -> Receipts;
    press_button => press_button(chat_id: i64, message_id: i32, row: usize, column: usize) -> BotAnswer;
    start_bot => start_bot(chat_id: i64, param: String => &param) -> ();
    bot_commands => bot_commands(chat_id: i64) -> Vec<BotCommandInfo>;
    inline_query => inline_query(bot: String => &bot, chat_id: i64, query: String => &query) -> InlineResults;
    install_sticker_set => install_sticker_set(short_name: String => &short_name, install: bool) -> ();
    list_sponsored => sponsored(chat_id: i64) -> Vec<Sponsored>;
    sponsored_event => sponsored_event(id: String => &id, clicked: bool) -> ();
    list_stories => stories() -> Vec<StoryPeer>;
    read_stories => read_stories(chat_id: i64, max_id: i32) -> ();
    react_story => react_story(chat_id: i64, story_id: i32, emoji: Option<String>) -> ();
    delete_story => delete_story(story_id: i32) -> ();
}

/// Overlay chats keep their drafts on this device: a cloud draft would hand
/// Telegram the text before it is encrypted.
#[tauri::command]
pub async fn save_draft(state: S<'_>, chat_id: i64, text: String, reply_to: Option<i32>) -> R<()> {
    if state.e2e.chat_enabled(chat_id) {
        return Ok(());
    }
    state.telegram().await?.save_draft(chat_id, &text, reply_to).await.map_err(err)
}

#[tauri::command]
pub async fn edit_scheduled(state: S<'_>, chat_id: i64, id: i32, text: String, at: i64) -> R<()> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let at = crate::commands::validate_schedule(at, now)?;
    let at = i32::try_from(at).map_err(|_| "that date is too far away".to_string())?;
    state.telegram().await?.edit_formatted(chat_id, id, &text, Some(at)).await.map_err(err)
}

#[tauri::command]
pub async fn history_around(state: S<'_>, chat_id: i64, message_id: i32) -> R<Vec<IncomingMessage>> {
    let mut msgs = state.telegram().await?.history_around(chat_id, message_id, 50).await.map_err(err)?;
    state.decorate(&mut msgs);
    Ok(msgs)
}

#[derive(Serialize)]
pub struct Thread {
    chat_id: i64,
    topic_id: i32,
}

#[tauri::command]
pub async fn comments_thread(state: S<'_>, chat_id: i64, message_id: i32) -> R<Thread> {
    let (chat_id, topic_id) = state.telegram().await?.comments_of(chat_id, message_id).await.map_err(err)?;
    Ok(Thread { chat_id, topic_id })
}

#[tauri::command]
pub async fn end_web_login(state: S<'_>, hash: String) -> R<()> {
    let hash = hash.parse().map_err(|_| "invalid session id".to_string())?;
    state.telegram().await?.end_web_login(hash).await.map_err(err)
}

#[tauri::command]
pub async fn send_inline_result(state: S<'_>, chat_id: i64, query_id: String, id: String, reply_to: Option<i32>, silent: Option<bool>) -> R<()> {
    let query = query_id.parse().map_err(|_| "invalid inline result".to_string())?;
    state.telegram().await?.send_inline_result(chat_id, query, &id, reply_to, silent.unwrap_or(false)).await.map_err(err)
}

#[derive(Serialize)]
pub struct StickerSetInfo {
    short_name: String,
    title: String,
    installed: bool,
}

#[tauri::command]
pub async fn sticker_set_of(state: S<'_>, chat_id: i64, message_id: i32) -> R<StickerSetInfo> {
    let (short_name, title, installed) = state.telegram().await?.sticker_set_of(chat_id, message_id).await.map_err(err)?;
    Ok(StickerSetInfo { short_name, title, installed })
}

// ---- links -----------------------------------------------------------------------

/// Where a Telegram link leads, with its public name already looked up.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum OpenLink {
    Chat { chat_id: i64, message: Option<i32>, start: Option<String> },
    Invite { hash: String },
    /// Not a Telegram link, or one only Telegram's own apps handle.
    Other,
}

#[tauri::command]
pub async fn open_link(state: S<'_>, link: String) -> R<OpenLink> {
    Ok(match actions::parse_link(&link) {
        Some(LinkTarget::Invite { hash }) => OpenLink::Invite { hash },
        Some(LinkTarget::Private { chat_id, message }) => OpenLink::Chat { chat_id, message: Some(message), start: None },
        Some(LinkTarget::Public { username, message, start }) => {
            let found = state.telegram().await?.resolve_chat(&username).await.map_err(err)?;
            let chat_id = found.ok_or_else(|| format!("Nobody on Telegram is called @{username}"))?;
            OpenLink::Chat { chat_id, message, start }
        }
        None => OpenLink::Other,
    })
}

// ---- photos ------------------------------------------------------------------------

/// A photo the composer's uploader staged. Only staged files are accepted, so
/// page script cannot name an arbitrary file on disk.
struct Staged(PathBuf);

impl Staged {
    fn photo(state: &AppState, path: &str) -> R<Self> {
        let path = PathBuf::from(path);
        if !crate::uploads::is_staged(&state.app, &path) {
            return Err("choose a photo first".into());
        }
        let staged = Self(path);
        if std::fs::metadata(&staged.0).map_err(err)?.len() > MAX_PHOTO {
            return Err("photos can be at most 10 MB".into());
        }
        Ok(staged)
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[tauri::command]
pub async fn set_profile_photo(state: S<'_>, path: String) -> R<()> {
    let photo = Staged::photo(&state, &path)?;
    state.telegram().await?.set_profile_photo(&photo.0).await.map_err(err)
}

/// Sets a group or channel photo; no path removes it.
#[tauri::command]
pub async fn set_chat_photo(state: S<'_>, chat_id: i64, path: Option<String>) -> R<()> {
    let photo = path.map(|p| Staged::photo(&state, &p)).transpose()?;
    state.telegram().await?.set_chat_photo(chat_id, photo.as_ref().map(|p| p.0.as_path())).await.map_err(err)
}

#[tauri::command]
pub async fn post_story(state: S<'_>, path: String, caption: String, audience: StoryAudience) -> R<()> {
    let photo = Staged::photo(&state, &path)?;
    state.telegram().await?.post_story(&photo.0, &caption, audience).await.map_err(err)
}

/// Downloads a story into the encrypted media cache and returns its
/// `mgmedia:` address.
#[tauri::command]
pub async fn story_file(state: S<'_>, chat_id: i64, story_id: i32, mime: Option<String>) -> R<Option<String>> {
    let ext = crate::media::extension_for(mime.as_deref(), false);
    let dir = state.media_dir()?;
    let name = format!("{}{}_{}_story.{ext}", if chat_id < 0 { "n" } else { "" }, chat_id.unsigned_abs(), story_id);
    if story_id <= 0 || !crate::media_vault::valid_name(&name) {
        return Err("unsupported story".into());
    }
    let sealed = crate::media_vault::sealed_path(&dir, &name);
    if !sealed.is_file() {
        let key = state.media.key.get(&state.secrets)?;
        let raw = dir.join(format!("{name}.dl"));
        if !state.telegram().await?.download_story(chat_id, story_id, &raw, MAX_STORY).await.map_err(err)? {
            return Ok(None);
        }
        let n = name.clone();
        tauri::async_runtime::spawn_blocking(move || crate::media_vault::seal_file(&key, &n, &raw, &sealed)).await.map_err(err)??;
    }
    Ok(Some(crate::media_vault::url(&name)))
}
