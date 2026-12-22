//! Scheduled messages, cloud drafts, folder editing, profile and group
//! settings, joining and leaving, contacts, bots, receipts, topics, invite
//! links, comments and sticker sets, on the documented MTProto methods.
//! Stories and sponsored messages are in `stories`.

use grammers_client::tl;
use mellogram_core::model::{MessageButton, ReplyKeyboard};
use mellogram_core::IncomingMessage;
use serde::{Deserialize, Serialize};

use crate::features::Person;
use crate::{parity, ChatFolder, PeerKind, Result, Telegram, TgError};

pub(crate) type Entities = Option<Vec<tl::enums::MessageEntity>>;

pub(crate) fn bad(msg: impl Into<String>) -> TgError {
    TgError::Login(msg.into())
}

pub(crate) fn random_id() -> i64 {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    i64::from_le_bytes(b)
}

fn channel_chat_id(id: i64) -> i64 {
    -1_000_000_000_000 - id
}

pub(crate) fn peer_chat_id(peer: &tl::enums::Peer) -> i64 {
    match peer {
        tl::enums::Peer::User(p) => p.user_id,
        tl::enums::Peer::Chat(p) => -p.chat_id,
        tl::enums::Peer::Channel(p) => channel_chat_id(p.channel_id),
    }
}

/// Markdown in, plain text and Telegram entities out, as for sending.
pub(crate) fn parse(text: &str) -> (String, Entities) {
    let (plain, entities) = mellogram_core::format::parse(text);
    (plain, Some(parity::entities_to_tl(&entities)).filter(|e| !e.is_empty()))
}

pub(crate) fn bounded(value: &str, max: usize, what: &str) -> Result<String> {
    let v = value.trim();
    if v.chars().count() > max {
        return Err(bad(format!("{what} can be at most {max} characters")));
    }
    Ok(v.to_owned())
}

/// Letters, digits and single underscores, starting with a letter.
pub fn valid_username(name: &str) -> bool {
    (4..=32).contains(&name.len())
        && name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !name.ends_with('_')
        && !name.contains("__")
}

// ---- links -----------------------------------------------------------------------

/// Where a `t.me` or `tg://` link leads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum LinkTarget {
    Invite { hash: String },
    Public { username: String, message: Option<i32>, start: Option<String> },
    /// `t.me/c/<channel>/<message>`: a chat you are already in.
    Private { chat_id: i64, message: i32 },
}

fn token(s: &str) -> Option<String> {
    (!s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')).then(|| s.to_owned())
}

/// Reads a Telegram link. `None` for anything that is not one.
pub fn parse_link(link: &str) -> Option<LinkTarget> {
    let link = link.trim();
    if let Some(name) = link.strip_prefix('@') {
        return valid_username(name).then(|| LinkTarget::Public { username: name.to_owned(), message: None, start: None });
    }
    let param = |query: &str, key: &str| query.split('&').find_map(|kv| kv.strip_prefix(key)?.strip_prefix('=').map(str::to_owned));
    if let Some(rest) = link.strip_prefix("tg://").or_else(|| link.strip_prefix("tg:")) {
        let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
        return match path.trim_end_matches('/') {
            "join" => Some(LinkTarget::Invite { hash: token(&param(query, "invite")?)? }),
            "resolve" => {
                let username = param(query, "domain").filter(|n| valid_username(n))?;
                Some(LinkTarget::Public { username, message: param(query, "post").and_then(|p| p.parse().ok()), start: param(query, "start").and_then(|s| token(&s)) })
            }
            "privatepost" => Some(LinkTarget::Private { chat_id: channel_chat_id(param(query, "channel")?.parse().ok()?), message: param(query, "post")?.parse().ok()? }),
            _ => None,
        };
    }
    let rest = link.strip_prefix("https://").or_else(|| link.strip_prefix("http://")).unwrap_or(link);
    let rest = rest.strip_prefix("www.").unwrap_or(rest);
    let rest = ["t.me/", "telegram.me/", "telegram.dog/"].iter().find_map(|h| rest.strip_prefix(h))?;
    let rest = rest.split('#').next()?;
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        ["joinchat", hash] => Some(LinkTarget::Invite { hash: token(hash)? }),
        [first] if first.starts_with('+') => {
            // `t.me/+<digits>` is a phone number, not an invite.
            let hash = &first[1..];
            if hash.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some(LinkTarget::Invite { hash: token(hash)? })
        }
        ["c", channel, .., message] => Some(LinkTarget::Private { chat_id: channel_chat_id(channel.parse().ok()?), message: message.parse().ok()? }),
        ["s", name, rest @ ..] | [name, rest @ ..] if valid_username(name) => Some(LinkTarget::Public {
            username: (*name).to_owned(),
            message: rest.last().and_then(|m| m.parse().ok()),
            start: param(query, "start").and_then(|s| token(&s)),
        }),
        _ => None,
    }
}

/// What joining an invite link would do, shown before anyone joins.
#[derive(Debug, Clone, Serialize)]
pub struct InvitePreview {
    /// Set when you are already a member (or may look without joining).
    pub chat_id: Option<i64>,
    pub title: String,
    pub about: Option<String>,
    pub members: i32,
    pub channel: bool,
    pub request_needed: bool,
    pub paid: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum Joined {
    Joined { chat_id: Option<i64> },
    /// An admin has to approve you first.
    Requested,
    /// Telegram wants a step only its own apps can show.
    NeedsOfficialApp,
}

// ---- message extras ----------------------------------------------------------------

/// Buttons, forwards, views and quotes.
pub(crate) fn decorate(m: &grammers_client::message::Message, out: &mut IncomingMessage) {
    let tl::enums::Message::Message(raw) = &m.raw else { return };
    out.views = raw.views;
    out.forwards = raw.forwards;
    out.protected = raw.noforwards;
    if let Some(tl::enums::MessageFwdHeader::Header(f)) = &raw.fwd_from {
        // The sender and chat of this message are the only peers at hand.
        let known = f.from_id.as_ref().map(peer_chat_id).and_then(|id| {
            [m.sender(), m.peer()].into_iter().flatten().find(|p| p.id().bot_api_dialog_id_unchecked() == id).and_then(|p| p.name()).map(str::to_owned)
        });
        out.forwarded_from = f.from_name.clone().or(known).or_else(|| f.post_author.clone()).or_else(|| Some("another chat".into()));
    }
    if let Some(tl::enums::MessageReplies::Replies(r)) = &raw.replies {
        out.comments = r.comments.then_some(r.replies);
    }
    if let Some(tl::enums::MessageReplyHeader::Header(r)) = &raw.reply_to {
        out.quote = r.quote_text.clone().filter(|q| !q.is_empty());
    }
    match &raw.reply_markup {
        Some(tl::enums::ReplyMarkup::ReplyInlineMarkup(k)) => out.buttons = inline_buttons(k),
        Some(tl::enums::ReplyMarkup::ReplyKeyboardMarkup(k)) => {
            let rows = k
                .rows
                .iter()
                .map(|tl::enums::KeyboardButtonRow::Row(r)| r.buttons.iter().map(|tl::enums::KeyboardButton::Button(b)| b.text.clone()).collect())
                .collect();
            let web_app_urls = crate::bots::keyboard_web_app_urls(k);
            out.keyboard = Some(ReplyKeyboard { rows, single_use: k.single_use, placeholder: k.placeholder.clone(), web_app_urls });
        }
        Some(tl::enums::ReplyMarkup::ReplyKeyboardHide(_)) => out.keyboard = Some(ReplyKeyboard::default()),
        _ => {}
    }
}

pub(crate) fn inline_buttons(k: &tl::types::ReplyInlineMarkup) -> Vec<Vec<MessageButton>> {
    use tl::enums::InlineButtonType as T;
    k.rows
        .iter()
        .map(|tl::enums::KeyboardInlineButtonRow::Row(r)| {
            r.buttons
                .iter()
                .map(|tl::enums::KeyboardInlineButton::Button(b)| {
                    let (kind, value) = match &b.r#type {
                        T::Callback(c) if !c.requires_password => ("callback", None),
                        T::Url(u) => ("url", Some(u.url.clone())),
                        // Login and mini app buttons are resolved by the
                        // backend from the message itself (see `bots`).
                        T::UrlAuth(u) => ("url-auth", Some(u.url.clone())),
                        T::WebView(u) => ("web-app", Some(u.url.clone())),
                        T::Game => ("game", None),
                        T::Buy => ("buy", None),
                        T::Copy(c) => ("copy", Some(c.copy_text.clone())),
                        T::SwitchInline(s) => ("switch-inline", Some(s.query.clone())),
                        T::UserProfile(u) => ("user", Some(u.user_id.to_string())),
                        _ => ("unsupported", None),
                    };
                    MessageButton { text: b.text.clone(), kind: kind.into(), value }
                })
                .collect()
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct BotAnswer {
    pub message: Option<String>,
    pub alert: bool,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InlineResults {
    /// A string: it does not fit a JS number.
    pub query_id: String,
    pub results: Vec<InlineItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InlineItem {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct BotCommandInfo {
    pub command: String,
    pub description: String,
}

// ---- receipts ----------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct Reactor {
    pub person: Option<Person>,
    pub emoji: String,
    pub date: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Reader {
    pub person: Person,
    pub date: i64,
}

/// Who saw a message, as far as Telegram shares it.
#[derive(Debug, Clone, Serialize, Default)]
pub struct Receipts {
    /// Private chats: when it was read.
    pub read_at: Option<i64>,
    /// Small groups: who read it and when.
    pub readers: Vec<Reader>,
    pub reactions: Vec<Reactor>,
}

// ---- profile -----------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct OwnProfile {
    pub id: i64,
    pub first_name: String,
    pub last_name: String,
    pub about: String,
    pub username: String,
    pub phone: Option<String>,
    pub photo: Option<String>,
    pub premium: bool,
    /// Days without activity after which Telegram deletes the account.
    pub delete_after_days: i32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProfileEdit {
    pub first_name: String,
    #[serde(default)]
    pub last_name: String,
    #[serde(default)]
    pub about: String,
}

/// A website you signed in to with Telegram.
#[derive(Debug, Clone, Serialize)]
pub struct WebLogin {
    pub hash: String,
    pub domain: String,
    pub browser: String,
    pub platform: String,
    pub active: i64,
    pub ip: String,
    pub region: String,
}

// ---- groups ------------------------------------------------------------------------

/// Switches an admin can flip in a supergroup or channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChatSwitch {
    Signatures,
    Topics,
    HideHistory,
    JoinRequests,
    ProtectContent,
}

#[derive(Debug, Clone, Serialize)]
pub struct InviteDetails {
    pub link: String,
    pub title: Option<String>,
    pub permanent: bool,
    pub request_needed: bool,
    pub usage: i32,
    pub usage_limit: Option<i32>,
    pub expires: Option<i64>,
    pub pending: i32,
}

fn invite_details(i: &tl::enums::ExportedChatInvite) -> Option<InviteDetails> {
    let tl::enums::ExportedChatInvite::ChatInviteExported(i) = i else { return None };
    Some(InviteDetails {
        link: i.link.clone(),
        title: i.title.clone(),
        permanent: i.permanent,
        request_needed: i.request_needed,
        usage: i.usage.unwrap_or(0),
        usage_limit: i.usage_limit,
        expires: i.expire_date.map(i64::from),
        pending: i.requested.unwrap_or(0),
    })
}

#[derive(Debug, Clone, Deserialize)]
pub struct NewInvite {
    #[serde(default)]
    pub title: String,
    /// Unix time.
    pub expires: Option<i32>,
    pub usage_limit: Option<i32>,
    #[serde(default)]
    pub request_needed: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct JoinRequest {
    pub person: Person,
    pub about: Option<String>,
    pub date: i64,
}

// ---- folders -----------------------------------------------------------------------

/// A folder as the editor sends it; `id` 0 creates a new one.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct FolderEdit {
    pub id: i32,
    pub title: String,
    pub emoticon: Option<String>,
    pub contacts: bool,
    pub non_contacts: bool,
    pub groups: bool,
    pub broadcasts: bool,
    pub bots: bool,
    pub exclude_muted: bool,
    pub exclude_read: bool,
    pub include: Vec<i64>,
    pub exclude: Vec<i64>,
    pub pinned: Vec<i64>,
}

impl FolderEdit {
    pub fn validate(&self) -> Result<()> {
        let n = self.title.trim().chars().count();
        if n == 0 || n > 12 {
            return Err(bad("a folder name has 1 to 12 characters"));
        }
        let typed = self.contacts || self.non_contacts || self.groups || self.broadcasts || self.bots;
        if !typed && self.include.is_empty() && self.pinned.is_empty() {
            return Err(bad("choose at least one chat or chat type for the folder"));
        }
        Ok(())
    }
}

/// The lowest free folder id (Telegram reserves 0 and 1).
pub fn next_folder_id(used: &[i32]) -> Option<i32> {
    (2..=255).find(|id| !used.contains(id))
}

fn folder_id(f: &tl::enums::DialogFilter) -> Option<i32> {
    match f {
        tl::enums::DialogFilter::Filter(f) => Some(f.id),
        tl::enums::DialogFilter::Chatlist(f) => Some(f.id),
        tl::enums::DialogFilter::Default => None,
    }
}

// ---- response helpers ----------------------------------------------------------------

fn updates_parts(u: &tl::enums::Updates) -> (Vec<tl::enums::User>, Vec<tl::enums::Chat>) {
    match u {
        tl::enums::Updates::Updates(u) => (u.users.clone(), u.chats.clone()),
        tl::enums::Updates::Combined(u) => (u.users.clone(), u.chats.clone()),
        _ => (Vec::new(), Vec::new()),
    }
}

fn chat_id_of(c: &tl::enums::Chat) -> Option<i64> {
    match c {
        tl::enums::Chat::Chat(c) => Some(-c.id),
        tl::enums::Chat::Channel(c) => Some(channel_chat_id(c.id)),
        _ => None,
    }
}

fn messages_of(list: tl::enums::messages::Messages) -> (Vec<tl::enums::Message>, Vec<tl::enums::User>, Vec<tl::enums::Chat>) {
    use tl::enums::messages::Messages as M;
    match list {
        M::Messages(m) => (m.messages, m.users, m.chats),
        M::Slice(m) => (m.messages, m.users, m.chats),
        M::ChannelMessages(m) => (m.messages, m.users, m.chats),
        M::NotModified(_) => Default::default(),
    }
}

/// Saving a setting that already has that value is not an error.
fn unless_same<T>(r: std::result::Result<T, grammers_client::InvocationError>) -> Result<()> {
    match r {
        Err(e) if !e.is("*_NOT_MODIFIED") => Err(e.into()),
        _ => Ok(()),
    }
}

pub(crate) fn reply_target(id: i32) -> tl::enums::InputReplyTo {
    tl::enums::InputReplyTo::Message(tl::types::InputReplyToMessage {
        reply_to_msg_id: id,
        top_msg_id: None,
        reply_to_peer_id: None,
        quote_text: None,
        quote_entities: None,
        quote_offset: None,
        monoforum_peer_id: None,
        todo_item_id: None,
        poll_option: None,
        quote_rich: None,
    })
}

impl Telegram {
    // ---- peers ----

    pub(crate) async fn input_user(&self, chat_id: i64) -> Result<tl::enums::InputUser> {
        match tl::enums::InputPeer::from(self.peer_ref(chat_id).await?) {
            tl::enums::InputPeer::User(u) => Ok(tl::enums::InputUser::User(tl::types::InputUser { user_id: u.user_id, access_hash: u.access_hash })),
            tl::enums::InputPeer::PeerSelf => Ok(tl::enums::InputUser::UserSelf),
            _ => Err(bad("that is not a person")),
        }
    }

    /// A user's `InputUser` (for crate modules outside this one).
    pub(crate) async fn input_user_pub(&self, user_id: i64) -> Result<tl::enums::InputUser> {
        self.input_user(user_id).await
    }

    async fn input_channel(&self, chat_id: i64) -> Result<tl::enums::InputChannel> {
        match tl::enums::InputPeer::from(self.peer_ref(chat_id).await?) {
            tl::enums::InputPeer::Channel(c) => Ok(tl::enums::InputChannel::Channel(tl::types::InputChannel { channel_id: c.channel_id, access_hash: c.access_hash })),
            _ => Err(bad("this only works in supergroups and channels")),
        }
    }

    async fn is_basic_group(&self, chat_id: i64) -> Result<bool> {
        Ok(self.peer_ref(chat_id).await?.id.kind() == PeerKind::Chat)
    }

    pub(crate) async fn upload_path(&self, path: &std::path::Path, name: &str) -> Result<tl::enums::InputFile> {
        let mut f = tokio::fs::File::open(path).await?;
        let size = f.metadata().await?.len() as usize;
        Ok(self.client.upload_stream(&mut f, size, name.to_owned()).await?.raw)
    }

    /// Runs a call that answers with `Updates`, keeping the peers it mentions.
    pub(crate) async fn apply<R: tl::RemoteCall<Return = tl::enums::Updates>>(&self, call: &R) -> Result<tl::enums::Updates> {
        let updates = self.client.invoke(call).await?;
        let (users, chats) = updates_parts(&updates);
        self.remember(&users, &chats).await;
        Ok(updates)
    }

    // ---- scheduled messages ----

    pub async fn scheduled(&self, chat_id: i64) -> Result<Vec<IncomingMessage>> {
        let peer = self.peer_ref(chat_id).await?;
        let (messages, users, chats) = messages_of(self.client.invoke(&tl::functions::messages::GetScheduledHistory { peer: peer.into(), hash: 0 }).await?);
        self.remember(&users, &chats).await;
        let mut out: Vec<IncomingMessage> = messages
            .into_iter()
            .filter_map(|m| {
                let tl::enums::Message::Message(m) = m else { return None };
                Some(IncomingMessage {
                    chat_id,
                    id: m.id,
                    date: i64::from(m.date),
                    outgoing: true,
                    silent: m.silent,
                    has_media: m.media.is_some(),
                    entities: m.entities.as_deref().map(parity::entities_from_tl).unwrap_or_default(),
                    text: m.message,
                    ..Default::default()
                })
            })
            .collect();
        out.sort_by_key(|m| (m.date, m.id));
        Ok(out)
    }

    pub async fn send_scheduled_now(&self, chat_id: i64, ids: &[i32]) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.apply(&tl::functions::messages::SendScheduledMessages { peer: peer.into(), id: ids.to_vec() }).await?;
        Ok(())
    }

    pub async fn delete_scheduled(&self, chat_id: i64, ids: &[i32]) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.apply(&tl::functions::messages::DeleteScheduledMessages { peer: peer.into(), id: ids.to_vec() }).await?;
        Ok(())
    }

    /// Edits text with the same formatting rules as sending. `schedule_at`
    /// edits (and times) a scheduled message; `None` edits a sent one.
    pub async fn edit_formatted(&self, chat_id: i64, id: i32, text: &str, schedule_at: Option<i32>) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let (message, entities) = parse(text);
        self.apply(&tl::functions::messages::EditMessage {
            no_webpage: false,
            invert_media: false,
            peer: peer.into(),
            id,
            message: Some(message),
            media: None,
            reply_markup: None,
            entities,
            schedule_date: schedule_at,
            schedule_repeat_period: None,
            quick_reply_shortcut_id: None,
            rich_message: None,
        })
        .await?;
        Ok(())
    }

    // ---- drafts ----

    /// Saves (or, with empty text, clears) a chat's draft on every device.
    pub async fn save_draft(&self, chat_id: i64, text: &str, reply_to: Option<i32>) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client
            .invoke(&tl::functions::messages::SaveDraft {
                no_webpage: false,
                invert_media: false,
                reply_to: reply_to.map(reply_target),
                peer: peer.into(),
                message: text.chars().take(4096).collect(),
                entities: None,
                media: None,
                effect: None,
                suggested_post: None,
                rich_message: None,
            })
            .await?;
        self.forget_dialogs();
        Ok(())
    }

    // ---- folders ----

    /// Creates or changes a folder and returns its id.
    pub async fn save_folder(&self, edit: &FolderEdit) -> Result<i32> {
        edit.validate()?;
        let tl::enums::messages::DialogFilters::Filters(existing) = self.client.invoke(&tl::functions::messages::GetDialogFilters {}).await?;
        let existing = existing.filters;
        let current = existing.iter().find(|f| folder_id(f) == Some(edit.id));
        if let Some(tl::enums::DialogFilter::Chatlist(_)) = current {
            return Err(bad("shared folders can only be changed in an official Telegram app"));
        }
        let id = if edit.id == 0 {
            let used: Vec<i32> = existing.iter().filter_map(folder_id).collect();
            next_folder_id(&used).ok_or_else(|| bad("there is no room for another folder"))?
        } else {
            edit.id
        };
        // Settings this editor does not show are kept.
        let (exclude_archived, title_noanimate, color) = match current {
            Some(tl::enums::DialogFilter::Filter(f)) => (f.exclude_archived, f.title_noanimate, f.color),
            _ => (true, false, None),
        };
        let include: Vec<i64> = edit.include.iter().copied().filter(|c| !edit.pinned.contains(c)).collect();
        let title = tl::types::TextWithEntities { text: edit.title.trim().to_owned(), entities: Vec::new() };
        let filter = tl::types::DialogFilter {
            contacts: edit.contacts,
            non_contacts: edit.non_contacts,
            groups: edit.groups,
            broadcasts: edit.broadcasts,
            bots: edit.bots,
            exclude_muted: edit.exclude_muted,
            exclude_read: edit.exclude_read,
            exclude_archived,
            title_noanimate,
            id,
            title: title.into(),
            emoticon: edit.emoticon.clone().filter(|e| !e.is_empty()),
            color,
            pinned_peers: self.input_peers(&edit.pinned).await?,
            include_peers: self.input_peers(&include).await?,
            exclude_peers: self.input_peers(&edit.exclude).await?,
        };
        self.client.invoke(&tl::functions::messages::UpdateDialogFilter { id, filter: Some(filter.into()) }).await?;
        Ok(id)
    }

    pub async fn delete_folder(&self, id: i32) -> Result<()> {
        self.client.invoke(&tl::functions::messages::UpdateDialogFilter { id, filter: None }).await?;
        Ok(())
    }

    /// Folder order; "All chats" (id 0) keeps its place at the front.
    pub async fn order_folders(&self, ids: &[i32]) -> Result<Vec<ChatFolder>> {
        let order = std::iter::once(0).chain(ids.iter().copied().filter(|i| *i != 0)).collect();
        self.client.invoke(&tl::functions::messages::UpdateDialogFiltersOrder { order }).await?;
        self.chat_folders().await
    }

    async fn input_peers(&self, ids: &[i64]) -> Result<Vec<tl::enums::InputPeer>> {
        let mut out = Vec::new();
        for id in ids.iter().take(200) {
            out.push(self.peer_ref(*id).await?.into());
        }
        Ok(out)
    }

    // ---- your profile ----

    async fn own_full(&self) -> Result<(tl::types::UserFull, tl::types::User)> {
        let tl::enums::users::UserFull::Full(full) = self.client.invoke(&tl::functions::users::GetFullUser { id: tl::enums::InputUser::UserSelf }).await?;
        let tl::enums::UserFull::Full(f) = full.full_user;
        let user = full.users.into_iter().find_map(|u| match u {
            tl::enums::User::User(u) if u.id == f.id => Some(u),
            _ => None,
        });
        Ok((f, user.ok_or_else(|| bad("Telegram did not return your profile"))?))
    }

    pub async fn own_profile(&self) -> Result<OwnProfile> {
        let (f, u) = self.own_full().await?;
        let tl::enums::AccountDaysTtl::Ttl(ttl) = self.client.invoke(&tl::functions::account::GetAccountTtl {}).await?;
        Ok(OwnProfile {
            id: u.id,
            first_name: u.first_name.unwrap_or_default(),
            last_name: u.last_name.unwrap_or_default(),
            about: f.about.unwrap_or_default(),
            username: u.username.unwrap_or_default(),
            phone: u.phone,
            photo: match &u.photo {
                Some(tl::enums::UserProfilePhoto::Photo(p)) => Some(p.photo_id.to_string()),
                _ => None,
            },
            premium: u.premium,
            delete_after_days: ttl.days,
        })
    }

    pub async fn edit_profile(&self, edit: &ProfileEdit) -> Result<()> {
        let first_name = bounded(&edit.first_name, 64, "the first name")?;
        if first_name.is_empty() {
            return Err(bad("a first name is required"));
        }
        // Telegram itself enforces the bio length, which is longer with Premium.
        self.client
            .invoke(&tl::functions::account::UpdateProfile {
                first_name: Some(first_name),
                last_name: Some(bounded(&edit.last_name, 64, "the last name")?),
                about: Some(bounded(&edit.about, 140, "the bio")?),
            })
            .await?;
        Ok(())
    }

    /// Sets your public username; empty removes it.
    pub async fn set_username(&self, name: &str) -> Result<()> {
        let username = name.trim().trim_start_matches('@').to_owned();
        if !username.is_empty() && !valid_username(&username) {
            return Err(bad("usernames have 5 to 32 letters, digits or underscores and start with a letter"));
        }
        unless_same(self.client.invoke(&tl::functions::account::UpdateUsername { username }).await)
    }

    pub async fn set_profile_photo(&self, path: &std::path::Path) -> Result<()> {
        let file = Some(self.upload_path(path, "photo.jpg").await?);
        self.client.invoke(&tl::functions::photos::UploadProfilePhoto { fallback: false, bot: None, file, video: None, video_start_ts: None, video_emoji_markup: None }).await?;
        Ok(())
    }

    /// Removes the current profile photo; the previous one becomes current.
    pub async fn delete_profile_photo(&self) -> Result<()> {
        let (f, _) = self.own_full().await?;
        let Some(tl::enums::Photo::Photo(p)) = f.profile_photo else { return Err(bad("you have no profile photo")) };
        let id = tl::enums::InputPhoto::Photo(tl::types::InputPhoto { id: p.id, access_hash: p.access_hash, file_reference: p.file_reference });
        self.client.invoke(&tl::functions::photos::DeletePhotos { id: vec![id] }).await?;
        Ok(())
    }

    pub async fn set_account_ttl(&self, days: i32) -> Result<()> {
        if !(30..=730).contains(&days) {
            return Err(bad("choose between 30 and 730 days"));
        }
        self.client.invoke(&tl::functions::account::SetAccountTtl { ttl: tl::types::AccountDaysTtl { days }.into() }).await?;
        Ok(())
    }

    /// Signs every other device out.
    pub async fn terminate_other_sessions(&self) -> Result<()> {
        self.client.invoke(&tl::functions::auth::ResetAuthorizations {}).await?;
        Ok(())
    }

    pub async fn web_logins(&self) -> Result<Vec<WebLogin>> {
        let tl::enums::account::WebAuthorizations::Authorizations(list) = self.client.invoke(&tl::functions::account::GetWebAuthorizations {}).await?;
        Ok(list
            .authorizations
            .into_iter()
            .map(|tl::enums::WebAuthorization::Authorization(a)| WebLogin {
                hash: a.hash.to_string(),
                domain: a.domain,
                browser: a.browser,
                platform: a.platform,
                active: i64::from(a.date_active),
                ip: a.ip,
                region: a.region,
            })
            .collect())
    }

    pub async fn end_web_login(&self, hash: i64) -> Result<()> {
        self.client.invoke(&tl::functions::account::ResetWebAuthorization { hash }).await?;
        Ok(())
    }

    // ---- joining, leaving, clearing ----

    pub async fn check_invite(&self, hash: &str) -> Result<InvitePreview> {
        use tl::enums::ChatInvite as I;
        let chat = match self.client.invoke(&tl::functions::messages::CheckChatInvite { hash: hash.to_owned() }).await? {
            I::Already(i) => i.chat,
            I::Peek(i) => i.chat,
            I::Invite(i) => {
                return Ok(InvitePreview {
                    chat_id: None,
                    title: i.title,
                    about: i.about.filter(|a| !a.is_empty()),
                    members: i.participants_count,
                    channel: i.broadcast,
                    request_needed: i.request_needed,
                    paid: i.subscription_pricing.is_some(),
                })
            }
        };
        self.remember(&[], std::slice::from_ref(&chat)).await;
        let (title, members, channel) = match &chat {
            tl::enums::Chat::Chat(c) => (c.title.clone(), c.participants_count, false),
            tl::enums::Chat::Channel(c) => (c.title.clone(), c.participants_count.unwrap_or(0), c.broadcast),
            _ => ("Chat".into(), 0, false),
        };
        Ok(InvitePreview { chat_id: chat_id_of(&chat), title, about: None, members, channel, request_needed: false, paid: false })
    }

    async fn joined(&self, result: std::result::Result<tl::enums::messages::ChatInviteJoinResult, grammers_client::InvocationError>) -> Result<Joined> {
        use tl::enums::messages::ChatInviteJoinResult as J;
        self.forget_dialogs();
        match result {
            Ok(J::Ok(ok)) => {
                let (users, chats) = updates_parts(&ok.updates);
                self.remember(&users, &chats).await;
                Ok(Joined::Joined { chat_id: chats.iter().find_map(chat_id_of) })
            }
            Ok(_) => Ok(Joined::NeedsOfficialApp),
            Err(e) if e.is("INVITE_REQUEST_SENT") => Ok(Joined::Requested),
            Err(e) => Err(e.into()),
        }
    }

    pub async fn join_invite(&self, hash: &str) -> Result<Joined> {
        let r = self.client.invoke(&tl::functions::messages::ImportChatInvite { hash: hash.to_owned() }).await;
        self.joined(r).await
    }

    /// Joins a public group or channel you have open.
    pub async fn join_public(&self, chat_id: i64) -> Result<Joined> {
        let channel = self.input_channel(chat_id).await?;
        let r = self.client.invoke(&tl::functions::channels::JoinChannel { channel }).await;
        self.joined(r).await
    }

    pub async fn leave(&self, chat_id: i64) -> Result<()> {
        match self.peer_ref(chat_id).await?.id.kind() {
            PeerKind::Channel => {
                let channel = self.input_channel(chat_id).await?;
                self.apply(&tl::functions::channels::LeaveChannel { channel }).await?;
            }
            PeerKind::Chat => {
                self.apply(&tl::functions::messages::DeleteChatUser { revoke_history: false, chat_id: -chat_id, user_id: tl::enums::InputUser::UserSelf }).await?;
            }
            PeerKind::User => return Err(bad("a private chat can be deleted, not left")),
        }
        self.forget_dialogs();
        Ok(())
    }

    /// Clears a chat's messages. `keep_chat` leaves the empty chat in the
    /// list; `both` also clears them for the other person.
    pub async fn clear_history(&self, chat_id: i64, keep_chat: bool, both: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        if peer.id.kind() == PeerKind::Channel {
            return Err(bad("the history of a supergroup or channel cannot be cleared"));
        }
        // Telegram deletes in batches and says whether more is left.
        for _ in 0..1000 {
            let tl::enums::messages::AffectedHistory::History(r) = self
                .client
                .invoke(&tl::functions::messages::DeleteHistory { just_clear: keep_chat, revoke: both, peer: peer.into(), max_id: 0, min_date: None, max_date: None })
                .await?;
            if r.offset <= 0 {
                break;
            }
        }
        self.forget_dialogs();
        Ok(())
    }

    /// Deletes a supergroup or channel you own, for everyone.
    pub async fn delete_channel(&self, chat_id: i64) -> Result<()> {
        let channel = self.input_channel(chat_id).await?;
        self.apply(&tl::functions::channels::DeleteChannel { channel }).await?;
        self.forget_dialogs();
        Ok(())
    }

    pub async fn mark_unread(&self, chat_id: i64, unread: bool) -> Result<()> {
        let peer = tl::types::InputDialogPeer { peer: self.peer_ref(chat_id).await?.into() }.into();
        self.client.invoke(&tl::functions::messages::MarkDialogUnread { unread, parent_peer: None, peer }).await?;
        self.forget_dialogs();
        Ok(())
    }

    /// Unread messages that mention you, oldest first.
    pub async fn unread_mentions(&self, chat_id: i64) -> Result<Vec<i32>> {
        let peer = self.peer_ref(chat_id).await?;
        let call = tl::functions::messages::GetUnreadMentions { peer: peer.into(), top_msg_id: None, offset_id: 0, add_offset: 0, limit: 100, max_id: 0, min_id: 0 };
        let (messages, ..) = messages_of(self.client.invoke(&call).await?);
        let mut ids: Vec<i32> = messages.iter().map(crate::features::message_id).collect();
        ids.sort_unstable();
        Ok(ids)
    }

    pub async fn read_mentions(&self, chat_id: i64) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client.invoke(&tl::functions::messages::ReadMentions { peer: peer.into(), top_msg_id: None }).await?;
        Ok(())
    }

    /// A page of history centred on one message, for jumping far back.
    pub async fn history_around(&self, chat_id: i64, message_id: i32, limit: usize) -> Result<Vec<IncomingMessage>> {
        let peer = self.peer_ref(chat_id).await?;
        let limit = limit.clamp(10, 100) as i32;
        // Ids are not consecutive within a chat, so the page is placed by count.
        let call = tl::functions::messages::GetHistory { peer: peer.into(), offset_id: message_id, offset_date: 0, add_offset: -limit / 2, limit, max_id: 0, min_id: 0, hash: 0 };
        let (messages, users, chats) = messages_of(self.client.invoke(&call).await?);
        self.remember(&users, &chats).await;
        let ids: Vec<i32> = messages.iter().map(crate::features::message_id).collect();
        // Re-read by id so grammers resolves senders and media as for any history.
        let mut out: Vec<IncomingMessage> = self.client.get_messages_by_id(peer, &ids).await?.into_iter().flatten().map(|m| crate::convert(&m)).collect();
        out.sort_by_key(|m| m.id);
        Ok(out)
    }

    pub async fn unpin_all(&self, chat_id: i64) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client.unpin_all_messages(peer).await?;
        Ok(())
    }

    // ---- contacts ----

    pub async fn add_contact(&self, chat_id: i64, first: &str, last: &str, share_phone: bool) -> Result<()> {
        let id = self.input_user(chat_id).await?;
        let first_name = bounded(first, 64, "the first name")?;
        if first_name.is_empty() {
            return Err(bad("a first name is required"));
        }
        let last_name = bounded(last, 64, "the last name")?;
        self.apply(&tl::functions::contacts::AddContact { add_phone_privacy_exception: share_phone, id, first_name, last_name, phone: String::new(), note: None }).await?;
        self.forget_dialogs();
        Ok(())
    }

    pub async fn delete_contact(&self, chat_id: i64) -> Result<()> {
        let id = self.input_user(chat_id).await?;
        self.apply(&tl::functions::contacts::DeleteContacts { id: vec![id] }).await?;
        self.forget_dialogs();
        Ok(())
    }

    /// Adds someone by phone number. `None` when the number is not on Telegram.
    pub async fn add_contact_by_phone(&self, phone: &str, first: &str, last: &str) -> Result<Option<Person>> {
        let phone = crate::normalize_phone(phone).ok_or_else(|| bad("use international format, for example +1 555 123 4567"))?;
        let first_name = bounded(first, 64, "the first name")?;
        if first_name.is_empty() {
            return Err(bad("a first name is required"));
        }
        let contact = tl::types::InputPhoneContact { client_id: random_id(), phone, first_name, last_name: bounded(last, 64, "the last name")?, note: None };
        let tl::enums::contacts::ImportedContacts::Contacts(r) = self.client.invoke(&tl::functions::contacts::ImportContacts { contacts: vec![contact.into()] }).await?;
        self.remember(&r.users, &[]).await;
        Ok(self.people(&r.users).into_iter().next())
    }

    // ---- editing a group or channel ----

    pub async fn set_chat_title(&self, chat_id: i64, title: &str) -> Result<()> {
        let title = bounded(title, 128, "the name")?;
        if title.is_empty() {
            return Err(bad("the name cannot be empty"));
        }
        let r = if self.is_basic_group(chat_id).await? {
            self.client.invoke(&tl::functions::messages::EditChatTitle { chat_id: -chat_id, title }).await
        } else {
            let channel = self.input_channel(chat_id).await?;
            self.client.invoke(&tl::functions::channels::EditTitle { channel, title }).await
        };
        self.forget_dialogs();
        unless_same(r)
    }

    pub async fn set_chat_about(&self, chat_id: i64, about: &str) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let about = bounded(about, 255, "the description")?;
        unless_same(self.client.invoke(&tl::functions::messages::EditChatAbout { peer: peer.into(), about }).await)
    }

    /// Sets the group photo, or removes it with `None`.
    pub async fn set_chat_photo(&self, chat_id: i64, path: Option<&std::path::Path>) -> Result<()> {
        let photo = match path {
            Some(p) => {
                let file = Some(self.upload_path(p, "photo.jpg").await?);
                tl::types::InputChatUploadedPhoto { file, video: None, video_start_ts: None, video_emoji_markup: None }.into()
            }
            None => tl::enums::InputChatPhoto::Empty,
        };
        if self.is_basic_group(chat_id).await? {
            self.apply(&tl::functions::messages::EditChatPhoto { chat_id: -chat_id, photo }).await?;
        } else {
            let channel = self.input_channel(chat_id).await?;
            self.apply(&tl::functions::channels::EditPhoto { channel, photo }).await?;
        }
        self.forget_dialogs();
        Ok(())
    }

    /// Makes a supergroup or channel public under `name`; empty makes it private.
    pub async fn set_chat_username(&self, chat_id: i64, name: &str) -> Result<()> {
        let channel = self.input_channel(chat_id).await?;
        let username = name.trim().trim_start_matches('@').to_owned();
        if !username.is_empty() && !valid_username(&username) {
            return Err(bad("links have 5 to 32 letters, digits or underscores and start with a letter"));
        }
        unless_same(self.client.invoke(&tl::functions::channels::UpdateUsername { channel, username }).await)
    }

    pub async fn set_chat_switch(&self, chat_id: i64, switch: ChatSwitch, on: bool) -> Result<()> {
        if switch == ChatSwitch::ProtectContent {
            let peer = self.peer_ref(chat_id).await?;
            return unless_same(self.client.invoke(&tl::functions::messages::ToggleNoForwards { peer: peer.into(), enabled: on, request_msg_id: None }).await);
        }
        let channel = self.input_channel(chat_id).await?;
        unless_same(match switch {
            ChatSwitch::Signatures => self.client.invoke(&tl::functions::channels::ToggleSignatures { signatures_enabled: on, profiles_enabled: false, channel }).await,
            ChatSwitch::Topics => self.client.invoke(&tl::functions::channels::ToggleForum { channel, enabled: on, tabs: false, sidebar: false }).await,
            ChatSwitch::HideHistory => self.client.invoke(&tl::functions::channels::TogglePreHistoryHidden { channel, enabled: on }).await,
            ChatSwitch::JoinRequests | ChatSwitch::ProtectContent => {
                self.client.invoke(&tl::functions::channels::ToggleJoinRequest { apply_to_invites: false, channel, enabled: on, guard_bot: None }).await
            }
        })
    }

    /// Auto-delete timer in seconds; 0 turns it off.
    pub async fn set_auto_delete(&self, chat_id: i64, seconds: i32) -> Result<()> {
        if !(0..=366 * 86400).contains(&seconds) {
            return Err(bad("the timer can be at most one year"));
        }
        let peer = self.peer_ref(chat_id).await?;
        unless_same(self.client.invoke(&tl::functions::messages::SetHistoryTtl { peer: peer.into(), period: seconds }).await)
    }

    /// Adds people to a group. Returns how many Telegram would not add
    /// (usually because of their privacy settings).
    pub async fn add_members(&self, chat_id: i64, members: &[i64]) -> Result<usize> {
        let mut users = Vec::new();
        for m in members.iter().take(100) {
            users.push(self.input_user(*m).await?);
        }
        if users.is_empty() {
            return Ok(0);
        }
        if !self.is_basic_group(chat_id).await? {
            let channel = self.input_channel(chat_id).await?;
            let tl::enums::messages::InvitedUsers::Users(r) = self.client.invoke(&tl::functions::channels::InviteToChannel { channel, users }).await?;
            return Ok(r.missing_invitees.len());
        }
        let mut missing = 0;
        for user_id in users {
            let tl::enums::messages::InvitedUsers::Users(r) = self.client.invoke(&tl::functions::messages::AddChatUser { chat_id: -chat_id, user_id, fwd_limit: 50 }).await?;
            missing += r.missing_invitees.len();
        }
        Ok(missing)
    }

    // ---- invite links and join requests ----

    pub async fn invites(&self, chat_id: i64) -> Result<Vec<InviteDetails>> {
        let peer = self.peer_ref(chat_id).await?;
        let call = tl::functions::messages::GetExportedChatInvites { revoked: false, peer: peer.into(), admin_id: tl::enums::InputUser::UserSelf, offset_date: None, offset_link: None, limit: 50 };
        let tl::enums::messages::ExportedChatInvites::Invites(r) = self.client.invoke(&call).await?;
        Ok(r.invites.iter().filter_map(invite_details).collect())
    }

    pub async fn create_invite(&self, chat_id: i64, new: &NewInvite) -> Result<InviteDetails> {
        if new.request_needed && new.usage_limit.is_some() {
            return Err(bad("a link with admin approval cannot also have a member limit"));
        }
        let peer = self.peer_ref(chat_id).await?;
        let invite = self
            .client
            .invoke(&tl::functions::messages::ExportChatInvite {
                legacy_revoke_permanent: false,
                request_needed: new.request_needed,
                peer: peer.into(),
                expire_date: new.expires,
                usage_limit: new.usage_limit.map(|n| n.clamp(1, 99_999)),
                title: Some(bounded(&new.title, 32, "the link name")?).filter(|t| !t.is_empty()),
                subscription_pricing: None,
            })
            .await?;
        invite_details(&invite).ok_or_else(|| bad("Telegram returned no invite link"))
    }

    pub async fn revoke_invite(&self, chat_id: i64, link: &str) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client
            .invoke(&tl::functions::messages::EditExportedChatInvite { revoked: true, peer: peer.into(), link: link.to_owned(), expire_date: None, usage_limit: None, request_needed: None, title: None })
            .await?;
        Ok(())
    }

    pub async fn join_requests(&self, chat_id: i64) -> Result<Vec<JoinRequest>> {
        let peer = self.peer_ref(chat_id).await?;
        let call = tl::functions::messages::GetChatInviteImporters {
            requested: true,
            subscription_expired: false,
            peer: peer.into(),
            link: None,
            q: None,
            offset_date: 0,
            offset_user: tl::enums::InputUser::Empty,
            limit: 100,
        };
        let tl::enums::messages::ChatInviteImporters::Importers(r) = self.client.invoke(&call).await?;
        self.remember(&r.users, &[]).await;
        let people = self.people(&r.users);
        Ok(r.importers
            .into_iter()
            .filter_map(|tl::enums::ChatInviteImporter::Importer(i)| {
                let person = people.iter().find(|p| p.id == i.user_id)?.clone();
                Some(JoinRequest { person, about: i.about, date: i64::from(i.date) })
            })
            .collect())
    }

    pub async fn answer_join_request(&self, chat_id: i64, user_id: i64, approve: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let user_id = self.input_user(user_id).await?;
        self.apply(&tl::functions::messages::HideChatJoinRequest { approved: approve, peer: peer.into(), user_id }).await?;
        Ok(())
    }

    // ---- topics and comments ----

    pub async fn create_topic(&self, chat_id: i64, title: &str) -> Result<()> {
        let title = bounded(title, 128, "the topic name")?;
        if title.is_empty() {
            return Err(bad("give the topic a name"));
        }
        let peer = self.peer_ref(chat_id).await?;
        self.apply(&tl::functions::messages::CreateForumTopic { title_missing: false, peer: peer.into(), title, icon_color: None, icon_emoji_id: None, random_id: random_id(), send_as: None }).await?;
        Ok(())
    }

    pub async fn edit_topic(&self, chat_id: i64, topic_id: i32, title: Option<String>, closed: Option<bool>) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let title = title.map(|t| bounded(&t, 128, "the topic name")).transpose()?.filter(|t| !t.is_empty());
        unless_same(self.client.invoke(&tl::functions::messages::EditForumTopic { peer: peer.into(), topic_id, title, icon_emoji_id: None, closed, hidden: None }).await)
    }

    pub async fn pin_topic(&self, chat_id: i64, topic_id: i32, pinned: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        unless_same(self.client.invoke(&tl::functions::messages::UpdatePinnedForumTopic { peer: peer.into(), topic_id, pinned }).await)
    }

    pub async fn delete_topic(&self, chat_id: i64, topic_id: i32) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        for _ in 0..1000 {
            let tl::enums::messages::AffectedHistory::History(r) = self.client.invoke(&tl::functions::messages::DeleteTopicHistory { peer: peer.into(), top_msg_id: topic_id }).await?;
            if r.offset <= 0 {
                break;
            }
        }
        Ok(())
    }

    /// The discussion thread of a channel post: (group chat id, thread id).
    pub async fn comments_of(&self, chat_id: i64, message_id: i32) -> Result<(i64, i32)> {
        let peer = self.peer_ref(chat_id).await?;
        let tl::enums::messages::DiscussionMessage::Message(d) = self.client.invoke(&tl::functions::messages::GetDiscussionMessage { peer: peer.into(), msg_id: message_id }).await?;
        self.remember(&d.users, &d.chats).await;
        // The last message returned is the thread's root in the discussion group.
        match d.messages.last() {
            Some(tl::enums::Message::Message(m)) => Ok((peer_chat_id(&m.peer_id), m.id)),
            _ => Err(bad("this post has no comments")),
        }
    }

    // ---- receipts ----

    pub async fn receipts(&self, chat_id: i64, message_id: i32) -> Result<Receipts> {
        let peer = self.peer_ref(chat_id).await?;
        let mut out = Receipts::default();
        if peer.id.kind() == PeerKind::User {
            match self.client.invoke(&tl::functions::messages::GetOutboxReadDate { peer: peer.into(), msg_id: message_id }).await {
                Ok(tl::enums::OutboxReadDate::Date(d)) => out.read_at = Some(i64::from(d.date)),
                // Hidden by either side's privacy, unread or too old: no date.
                Err(e) => tracing::debug!("read date: {e}"),
            }
        } else if let Ok(list) = self.client.invoke(&tl::functions::messages::GetMessageReadParticipants { peer: peer.into(), msg_id: message_id }).await {
            // Only small groups share this, and only for recent messages.
            let dates: std::collections::HashMap<i64, i64> = list.iter().map(|tl::enums::ReadParticipantDate::Date(d)| (d.user_id, i64::from(d.date))).collect();
            let mut id = Vec::new();
            for user in dates.keys().take(100) {
                if let Ok(u) = self.input_user(*user).await {
                    id.push(u);
                }
            }
            if !id.is_empty() {
                let users = self.client.invoke(&tl::functions::users::GetUsers { id }).await?;
                out.readers = self.people(&users).into_iter().map(|person| Reader { date: dates.get(&person.id).copied().unwrap_or(0), person }).collect();
                out.readers.sort_by_key(|r| std::cmp::Reverse(r.date));
            }
        }
        match self.client.invoke(&tl::functions::messages::GetMessageReactionsList { peer: peer.into(), id: message_id, reaction: None, offset: None, limit: 100 }).await {
            Ok(tl::enums::messages::MessageReactionsList::List(r)) => {
                self.remember(&r.users, &r.chats).await;
                let people = self.people(&r.users);
                out.reactions = r
                    .reactions
                    .into_iter()
                    .map(|tl::enums::MessagePeerReaction::Reaction(x)| {
                        let id = peer_chat_id(&x.peer_id);
                        Reactor { person: people.iter().find(|p| p.id == id).cloned(), emoji: parity::reaction_label(&x.reaction), date: i64::from(x.date) }
                    })
                    .collect();
            }
            Err(e) => tracing::debug!("reaction list: {e}"),
        }
        Ok(out)
    }

    // ---- bots ----

    /// Presses a callback button, named by its place under the message.
    pub async fn press_button(&self, chat_id: i64, message_id: i32, row: usize, column: usize) -> Result<BotAnswer> {
        let peer = self.peer_ref(chat_id).await?;
        let msg = self.client.get_messages_by_id(peer, &[message_id]).await?.into_iter().flatten().next().ok_or_else(|| bad("that message is gone"))?;
        let button = match msg.reply_markup() {
            Some(tl::enums::ReplyMarkup::ReplyInlineMarkup(k)) => k.rows.into_iter().nth(row).and_then(|tl::enums::KeyboardInlineButtonRow::Row(r)| r.buttons.into_iter().nth(column)),
            _ => None,
        };
        let data = match button {
            Some(tl::enums::KeyboardInlineButton::Button(b)) => match b.r#type {
                tl::enums::InlineButtonType::Callback(c) if !c.requires_password => Some(c.data),
                _ => None,
            },
            None => None,
        };
        let data = Some(data.ok_or_else(|| bad("the bot changed this message; look at it again"))?);
        match self.client.invoke(&tl::functions::messages::GetBotCallbackAnswer { game: false, peer: peer.into(), msg_id: message_id, data, password: None }).await {
            Ok(tl::enums::messages::BotCallbackAnswer::Answer(a)) => Ok(BotAnswer { message: a.message.filter(|m| !m.is_empty()), alert: a.alert, url: a.url }),
            Err(e) if e.is("BOT_RESPONSE_TIMEOUT") => Err(bad("the bot did not answer")),
            Err(e) => Err(e.into()),
        }
    }

    /// Starts a bot, with the parameter from a `?start=` link if there is one.
    pub async fn start_bot(&self, chat_id: i64, param: &str) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let bot = self.input_user(chat_id).await?;
        self.apply(&tl::functions::messages::StartBot { bot, peer: peer.into(), random_id: random_id(), start_param: param.to_owned() }).await?;
        Ok(())
    }

    /// The commands a bot offers in its private chat.
    pub async fn bot_commands(&self, chat_id: i64) -> Result<Vec<BotCommandInfo>> {
        let id = self.input_user(chat_id).await?;
        let tl::enums::users::UserFull::Full(full) = self.client.invoke(&tl::functions::users::GetFullUser { id }).await?;
        let tl::enums::UserFull::Full(f) = full.full_user;
        let Some(tl::enums::BotInfo::Info(info)) = f.bot_info else { return Ok(Vec::new()) };
        Ok(info.commands.unwrap_or_default().into_iter().map(|tl::enums::BotCommand::Command(c)| BotCommandInfo { command: c.command, description: c.description }).collect())
    }

    /// Asks an inline bot (`@gif cats`) for results to send into `chat_id`.
    pub async fn inline_query(&self, bot: &str, chat_id: i64, query: &str) -> Result<InlineResults> {
        let name = bot.trim_start_matches('@');
        if !valid_username(name) {
            return Err(bad("that is not a bot username"));
        }
        let bot_id = self.resolve_chat(name).await?.ok_or_else(|| bad("no bot has that name"))?;
        let bot = self.input_user(bot_id).await?;
        let peer = self.peer_ref(chat_id).await?;
        let call = tl::functions::messages::GetInlineBotResults { bot, peer: peer.into(), geo_point: None, query: query.chars().take(256).collect(), offset: String::new() };
        let tl::enums::messages::BotResults::Results(r) = self.client.invoke(&call).await?;
        self.remember(&r.users, &[]).await;
        let item = |id, kind: String, title: Option<String>, description: Option<String>| InlineItem { id, title: title.unwrap_or_else(|| kind.clone()), kind, description: description.unwrap_or_default() };
        let results = r
            .results
            .into_iter()
            .take(50)
            .map(|x| match x {
                tl::enums::BotInlineResult::Result(x) => item(x.id, x.r#type, x.title, x.description.or(x.url)),
                tl::enums::BotInlineResult::BotInlineMediaResult(x) => item(x.id, x.r#type, x.title, x.description),
            })
            .collect();
        Ok(InlineResults { query_id: r.query_id.to_string(), results })
    }

    pub async fn send_inline_result(&self, chat_id: i64, query_id: i64, id: &str, reply_to: Option<i32>, silent: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.apply(&tl::functions::messages::SendInlineBotResult {
            silent,
            background: false,
            clear_draft: true,
            hide_via: false,
            peer: peer.into(),
            reply_to: reply_to.map(reply_target),
            random_id: random_id(),
            query_id,
            id: id.to_owned(),
            schedule_date: None,
            send_as: None,
            quick_reply_shortcut: None,
            allow_paid_stars: None,
        })
        .await?;
        Ok(())
    }

    // ---- stickers ----

    /// The set a sticker message belongs to: short name, title, installed.
    pub async fn sticker_set_of(&self, chat_id: i64, message_id: i32) -> Result<(String, String, bool)> {
        let peer = self.peer_ref(chat_id).await?;
        let msg = self.client.get_messages_by_id(peer, &[message_id]).await?.into_iter().flatten().next().ok_or_else(|| bad("that message is gone"))?;
        let doc = match &msg.raw {
            tl::enums::Message::Message(m) => match &m.media {
                Some(tl::enums::MessageMedia::Document(d)) => d.document.as_ref(),
                _ => None,
            },
            _ => None,
        };
        let Some(tl::enums::Document::Document(d)) = doc else { return Err(bad("that is not a sticker")) };
        let set = d.attributes.iter().find_map(|a| match a {
            tl::enums::DocumentAttribute::Sticker(s) => Some(s.stickerset.clone()),
            _ => None,
        });
        let stickerset = set.filter(|s| !matches!(s, tl::enums::InputStickerSet::Empty)).ok_or_else(|| bad("this sticker is not part of a set"))?;
        match self.client.invoke(&tl::functions::messages::GetStickerSet { stickerset, hash: 0 }).await? {
            tl::enums::messages::StickerSet::Set(s) => {
                let tl::enums::StickerSet::Set(s) = s.set;
                Ok((s.short_name, s.title, s.installed_date.is_some()))
            }
            _ => Err(bad("Telegram did not return the sticker set")),
        }
    }

    pub async fn install_sticker_set(&self, short_name: &str, install: bool) -> Result<()> {
        let short_name = token(short_name).ok_or_else(|| bad("that is not a sticker set name"))?;
        let stickerset = tl::types::InputStickerSetShortName { short_name }.into();
        if install {
            self.client.invoke(&tl::functions::messages::InstallStickerSet { stickerset, archived: false }).await?;
        } else {
            self.client.invoke(&tl::functions::messages::UninstallStickerSet { stickerset }).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links() {
        let public = |u: &str, m, s: Option<&str>| Some(LinkTarget::Public { username: u.into(), message: m, start: s.map(str::to_owned) });
        let invite = |h: &str| Some(LinkTarget::Invite { hash: h.into() });
        assert_eq!(parse_link("https://t.me/durov"), public("durov", None, None));
        assert_eq!(parse_link("t.me/durov/42?single"), public("durov", Some(42), None));
        assert_eq!(parse_link("https://t.me/s/durov"), public("durov", None, None));
        assert_eq!(parse_link("https://t.me/some_bot?start=abc-1"), public("some_bot", None, Some("abc-1")));
        assert_eq!(parse_link("@durov"), public("durov", None, None));
        assert_eq!(parse_link("tg://resolve?domain=durov&post=7"), public("durov", Some(7), None));
        assert_eq!(parse_link("https://t.me/+AbC_d-1"), invite("AbC_d-1"));
        assert_eq!(parse_link("https://t.me/joinchat/AbC"), invite("AbC"));
        assert_eq!(parse_link("tg://join?invite=AbC"), invite("AbC"));
        assert_eq!(parse_link("https://t.me/c/123/9"), Some(LinkTarget::Private { chat_id: -1_000_000_000_123, message: 9 }));
        for no in ["https://example.com/durov", "https://t.me/+15551234567", "https://t.me/", "https://t.me.evil.com/durov", "tg://settings", "https://t.me/+a%20b"] {
            assert_eq!(parse_link(no), None, "{no}");
        }
    }

    #[test]
    fn usernames() {
        assert!(valid_username("durov") && valid_username("a_b_c1"));
        assert!(!valid_username("1abcd") && !valid_username("ab") && !valid_username("a__bc") && !valid_username("abcd_") && !valid_username("añbcd"));
    }

    #[test]
    fn folder_rules() {
        assert_eq!(next_folder_id(&[0, 2, 3, 5]), Some(4));
        assert_eq!(next_folder_id(&(2..=255).collect::<Vec<_>>()), None);
        let ok = |title: &str, groups, include| FolderEdit { title: title.into(), groups, include, ..Default::default() }.validate().is_ok();
        assert!(ok("Work", true, vec![]) && ok("Work", false, vec![5]));
        assert!(!ok("Work", false, vec![]) && !ok("  ", true, vec![]) && !ok("A name that is too long", true, vec![]));
    }

    #[test]
    fn buttons_hide_callback_data() {
        let button = |text: &str, r#type| tl::types::KeyboardInlineButton { style: None, text: text.into(), r#type }.into();
        let buttons = vec![
            button("Go", tl::types::InlineButtonTypeCallback { requires_password: false, data: b"secret".to_vec() }.into()),
            button("Pay", tl::enums::InlineButtonType::Buy),
            button("Site", tl::types::InlineButtonTypeUrl { url: "https://x.io".into() }.into()),
        ];
        let rows = vec![tl::types::KeyboardInlineButtonRow { buttons }.into()];
        let b = inline_buttons(&tl::types::ReplyInlineMarkup { force_reply: false, rows });
        assert_eq!(b[0].iter().map(|b| b.kind.as_str()).collect::<Vec<_>>(), ["callback", "buy", "url"]);
        assert!(b[0][0].value.is_none());
    }
}
