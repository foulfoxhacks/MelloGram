//! Message types exposed to plugins.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// A message the user is about to send. `before_send` hooks may rewrite it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct OutgoingMessage {
    /// Bot-API style dialog id (users > 0, groups < 0, channels -100…).
    pub chat_id: i64,
    pub text: String,
    /// Deliver without a notification sound.
    pub silent: bool,
    pub reply_to: Option<i32>,
    /// Ask Telegram to generate a link preview.
    pub link_preview: bool,
    pub attachments: Vec<OutgoingFile>,
    /// Unix time to deliver at (Telegram scheduled message). `None` sends now.
    #[serde(default)]
    pub schedule_at: Option<i64>,
    /// Formatting (bold, links…) for `text`, UTF-16 offsets.
    #[serde(default)]
    pub entities: Vec<crate::format::TextEntity>,
    /// Send pictures as uncompressed files instead of photos.
    #[serde(default)]
    pub as_files: bool,
}

impl OutgoingMessage {
    pub fn text(chat_id: i64, text: impl Into<String>) -> Self {
        Self {
            chat_id,
            text: text.into(),
            link_preview: true,
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OutgoingFile {
    pub path: PathBuf,
    /// Name shown to recipients. Plugins may rename it.
    pub file_name: String,
    /// Send as a voice note (Ogg/Opus) rather than a file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<VoiceNoteInfo>,
}

/// Voice-note metadata Telegram shows: length and a 5-bit packed waveform.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceNoteInfo {
    pub duration: u32,
    pub waveform: Vec<u8>,
}

/// A message as displayed in the client.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct IncomingMessage {
    pub chat_id: i64,
    pub id: i32,
    pub sender_id: Option<i64>,
    /// Display name as Telegram reports it. Plugins may rewrite `display_name`.
    pub sender_name: Option<String>,
    pub sender_username: Option<String>,
    /// Sender's current profile photo id (string: does not fit a JS number).
    #[serde(default)]
    pub sender_photo: Option<String>,
    pub display_name: Option<String>,
    pub text: String,
    /// Unix seconds.
    pub date: i64,
    pub edit_date: Option<i64>,
    pub outgoing: bool,
    pub silent: bool,
    pub reply_to: Option<i32>,
    pub has_media: bool,
    /// Plugin-provided decorations rendered next to the message.
    pub badges: Vec<MessageBadge>,
    /// Previous versions of the text, oldest first (filled by history plugins).
    pub edit_history: Vec<String>,
    /// Set when the message was deleted but a plugin asked to keep showing it.
    pub deleted: bool,
    /// Extra CSS classes (sanitised to `[a-z0-9-]`) added by plugins.
    pub classes: Vec<String>,
    /// Highlight colour from a highlighting plugin (already validated).
    pub highlight: Option<String>,
    /// What the attachment is, so the UI can render it.
    pub media: Option<MediaInfo>,
    /// Messages sharing this id form one album.
    pub grouped_id: Option<i64>,
    /// Bold, italic, links, spoilers, code… (UTF-16 offsets).
    #[serde(default)]
    pub entities: Vec<crate::format::TextEntity>,
    /// Reaction counts; `chosen` marks the ones you added.
    #[serde(default)]
    pub reactions: Vec<ReactionCount>,
    /// Pinned in its chat.
    #[serde(default)]
    pub pinned: bool,
    /// Channel post view and forward counts.
    #[serde(default)]
    pub views: Option<i32>,
    #[serde(default)]
    pub forwards: Option<i32>,
    /// Original author when the message was forwarded.
    #[serde(default)]
    pub forwarded_from: Option<String>,
    /// Comment count of a channel post with a discussion group.
    #[serde(default)]
    pub comments: Option<i32>,
    /// Quoted part of the message this one replies to.
    #[serde(default)]
    pub quote: Option<String>,
    /// The sender or chat forbids saving and forwarding this message.
    #[serde(default)]
    pub protected: bool,
    /// Bot buttons under the message.
    #[serde(default)]
    pub buttons: Vec<Vec<MessageButton>>,
    /// Bot keyboard offered instead of typing.
    #[serde(default)]
    pub keyboard: Option<ReplyKeyboard>,
    /// Block-structured body (headings, lists, tables, buttons, files) of a
    /// rich message; `text` then holds its plain-text fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rich: Option<crate::rich::RichDoc>,
    /// What a service message says ("Ada linked this chat to a community").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    /// Games, HTML widgets and "only you can see this" bot messages.
    #[serde(default)]
    pub bot_extra: Option<BotExtra>,
}

/// Bot content beyond text and buttons.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotExtra {
    #[serde(default)]
    pub game: Option<GameInfo>,
    #[serde(default)]
    pub widget: Option<WidgetInfo>,
    /// An ephemeral ("invisible") bot message: only you see it, and it is
    /// not part of the chat history.
    #[serde(default)]
    pub ephemeral: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GameInfo {
    pub short_name: String,
    pub title: String,
    pub description: String,
}

/// An HTML widget a bot attached to a message. The HTML is untrusted and is
/// only ever rendered inside a sandboxed iframe with a strict CSP.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WidgetInfo {
    pub width: i32,
    pub height: i32,
    /// None when the payload could not be decoded as HTML.
    pub html: Option<String>,
    pub can_query: bool,
    #[serde(default)]
    pub public_data: Option<String>,
    #[serde(default)]
    pub chat_data: Option<String>,
}

/// One inline button. Callback data stays in the backend: the UI presses a
/// button by its row and column.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageButton {
    pub text: String,
    /// "callback" | "url" | "url-auth" | "web-app" | "game" | "buy" | "copy" |
    /// "switch-inline" | "user" | "unsupported"
    pub kind: String,
    /// Address, text to copy, inline query or user id, depending on `kind`.
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyKeyboard {
    /// No rows removes the keyboard shown before.
    pub rows: Vec<Vec<String>>,
    pub single_use: bool,
    #[serde(default)]
    pub placeholder: Option<String>,
    /// Parallel to `rows`: the mini app address of a `web_app` button, so
    /// pressing it opens the app instead of sending the label.
    #[serde(default)]
    pub web_app_urls: Vec<Vec<Option<String>>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReactionCount {
    /// The emoji, or "custom" / "paid" for reactions shown as a generic mark.
    pub emoji: String,
    pub count: i32,
    pub chosen: bool,
}

/// Backend-neutral description of a message attachment.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MediaInfo {
    pub kind: MediaKind,
    pub mime: Option<String>,
    pub file_name: Option<String>,
    pub size: Option<u64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// Seconds (audio/video).
    pub duration: Option<f64>,
    pub title: Option<String>,
    pub performer: Option<String>,
    /// Sticker emoji / dice emoji.
    pub emoji: Option<String>,
    pub has_thumbnail: bool,
    pub spoiler: bool,
    pub geo: Option<GeoInfo>,
    pub web: Option<WebPreview>,
    pub contact: Option<ContactInfo>,
    pub poll: Option<PollInfo>,
    /// Dice value.
    pub value: Option<i32>,
    /// Self-destruct timer of a photo or video, in seconds (see `view_once`).
    #[serde(default)]
    pub ttl_seconds: Option<i32>,
    /// Opens once, then is gone.
    #[serde(default)]
    pub view_once: bool,
    /// A self-destructing photo or video whose time is up.
    #[serde(default)]
    pub expired: bool,
    /// The recipient has not opened this media yet (voice notes, round
    /// videos and self-destructing media).
    #[serde(default)]
    pub unopened: bool,
    /// The video can be played while it downloads.
    #[serde(default)]
    pub streaming: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MediaKind {
    Photo,
    Video,
    /// Looping silent animation (GIF / MP4).
    Gif,
    RoundVideo,
    Voice,
    Audio,
    Sticker,
    /// Lottie (TGS) sticker.
    AnimatedSticker,
    /// WebM sticker.
    VideoSticker,
    Document,
    Location,
    LiveLocation,
    Venue,
    Contact,
    Poll,
    Dice,
    WebPage,
    #[default]
    Unsupported,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GeoInfo {
    pub lat: f64,
    pub long: f64,
    pub accuracy_m: Option<i32>,
    pub title: Option<String>,
    pub address: Option<String>,
    /// Live location: seconds it is shared for.
    pub live_period: Option<i32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebPreview {
    pub url: String,
    pub site_name: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContactInfo {
    pub name: String,
    pub phone: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollInfo {
    pub question: String,
    pub options: Vec<String>,
    pub voters: Option<i32>,
    pub closed: bool,
    pub quiz: bool,
    /// Several answers may be chosen.
    #[serde(default)]
    pub multiple: bool,
    /// Votes per option (empty until results are visible to you).
    #[serde(default)]
    pub results: Vec<i32>,
    /// Indices of the options you voted for.
    #[serde(default)]
    pub chosen: Vec<u32>,
    /// Index of the right answer of a quiz, once you have answered.
    #[serde(default)]
    pub correct: Option<u32>,
}

impl IncomingMessage {
    /// Adds a CSS class, dropping anything that is not `[a-z0-9-]`.
    pub fn add_class(&mut self, class: &str) {
        let clean: String = class.chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-').collect();
        if !clean.is_empty() && !self.classes.contains(&clean) {
            self.classes.push(clean);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageBadge {
    pub plugin: String,
    pub label: String,
    pub tooltip: Option<String>,
}
