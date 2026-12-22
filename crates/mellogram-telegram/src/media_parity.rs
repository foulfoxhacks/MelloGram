//! Media features of the official clients (Desktop 7.1, Android 13.x) built
//! on the documented MTProto methods: videos sent as playable, streamable
//! video with a thumbnail and optional cover; round video messages; music with
//! title and performer; self-destructing and view-once photos and videos;
//! video profile photos for you, groups and channels, and the animated
//! profile videos other people set. Behaviour was studied, no client code was
//! copied.
//!
//! The webview probes the file (duration, size, a frame for the thumbnail) so
//! no native ffmpeg is needed on desktop or Android; this module checks those
//! values before Telegram sees them.

use std::path::{Path, PathBuf};

use grammers_client::message::InputMessage;
use grammers_client::tl;
use mellogram_core::format::TextEntity;
use mellogram_core::model::{MediaInfo, MediaKind};
use mellogram_core::IncomingMessage;
use serde::Deserialize;

use crate::{convert, parity, PeerKind, Result, Telegram, TgError};

/// `ttl_seconds` value Telegram uses for view-once media.
pub const VIEW_ONCE: i32 = 0x7FFF_FFFF;
/// Round video messages are at most a minute long.
pub const MAX_ROUND_SECONDS: f64 = 60.0;
/// Round videos are square and small; official clients record 384–640 px.
pub const MAX_ROUND_SIDE: u32 = 640;
/// Animated profile photos are at most ten seconds long.
pub const MAX_PROFILE_VIDEO_SECONDS: f64 = 10.0;
/// Telegram ignores document thumbnails over 200 KB (and over 320 px).
pub const MAX_THUMB_BYTES: u64 = 200 * 1024;
/// Profile videos Telegram accepts are small; refuse anything larger early.
pub const MAX_PROFILE_VIDEO_BYTES: u64 = 20 * 1024 * 1024;
/// Largest animated profile video downloaded for display.
const MAX_PROFILE_VIDEO_DOWNLOAD: u64 = 16 * 1024 * 1024;

fn bad(msg: impl Into<String>) -> TgError {
    TgError::Login(msg.into())
}

/// What the attachment is sent as.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RichKind {
    /// A compressed photo.
    Photo,
    /// A playable video (document with a video attribute).
    Video,
    /// A round video message.
    Round,
    /// Music: an audio document with title and performer.
    Audio,
    /// A silent looping animation.
    Gif,
    /// Any file, sent as is (the "send as file" choice).
    File,
}

/// What the webview measured about a video.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct VideoMeta {
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub supports_streaming: bool,
    /// The video has no sound track.
    #[serde(default)]
    pub nosound: bool,
}

/// Music metadata (read from tags or the file name, editable by the user).
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct AudioMeta {
    pub duration: f64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub performer: Option<String>,
}

/// One attachment with everything Telegram needs to show it properly.
#[derive(Debug, Clone, Deserialize)]
pub struct RichMedia {
    pub kind: RichKind,
    pub path: PathBuf,
    pub file_name: String,
    #[serde(default)]
    pub mime: Option<String>,
    #[serde(default)]
    pub video: Option<VideoMeta>,
    #[serde(default)]
    pub audio: Option<AudioMeta>,
    /// JPEG thumbnail (videos, music cover art).
    #[serde(default)]
    pub thumb: Option<PathBuf>,
    /// JPEG cover frame shown before a video plays (`video_cover`).
    #[serde(default)]
    pub cover: Option<PathBuf>,
    /// Seconds after opening, or [`VIEW_ONCE`].
    #[serde(default)]
    pub ttl_seconds: Option<i32>,
    #[serde(default)]
    pub spoiler: bool,
}

/// The message around the attachment.
#[derive(Debug, Clone, Default)]
pub struct RichSend {
    pub chat_id: i64,
    pub caption: String,
    pub entities: Vec<TextEntity>,
    pub reply_to: Option<i32>,
    pub silent: bool,
    pub schedule_at: Option<i64>,
}

/// Checks a self-destruct timer against what Telegram allows for the kind of
/// media: 1–60 seconds or view-once for photos and videos, view-once for round
/// videos, nothing for the rest. `0` means no timer.
pub fn validate_ttl(kind: RichKind, ttl: Option<i32>) -> Result<Option<i32>> {
    match (kind, ttl) {
        (_, None | Some(0)) => Ok(None),
        (RichKind::Photo | RichKind::Video | RichKind::Round, Some(VIEW_ONCE)) => Ok(Some(VIEW_ONCE)),
        (RichKind::Photo | RichKind::Video, Some(s @ 1..=60)) => Ok(Some(s)),
        (RichKind::Photo | RichKind::Video, Some(_)) => Err(bad("a self-destruct timer is between 1 and 60 seconds")),
        (RichKind::Round, Some(_)) => Err(bad("round videos can only be view-once")),
        _ => Err(bad("only photos and videos can self-destruct")),
    }
}

fn clean_tag(s: &Option<String>) -> Option<String> {
    let t: String = s.as_deref()?.chars().filter(|c| !c.is_control()).take(256).collect();
    let t = t.trim().to_owned();
    (!t.is_empty()).then_some(t)
}

/// Checks the probed metadata so Telegram never gets a nonsensical attribute.
pub fn validate(media: &RichMedia) -> Result<()> {
    let ok_duration = |d: f64| d.is_finite() && d >= 0.0 && d <= 24.0 * 3600.0;
    match media.kind {
        RichKind::Video | RichKind::Round | RichKind::Gif => {
            let v = media.video.as_ref().ok_or_else(|| bad("the video's length and size are missing"))?;
            if !ok_duration(v.duration) || v.width == 0 || v.height == 0 || v.width > 8192 || v.height > 8192 {
                return Err(bad("the video's length or size could not be read"));
            }
            if media.kind == RichKind::Round {
                if v.duration > MAX_ROUND_SECONDS + 0.5 {
                    return Err(bad("round videos are at most 60 seconds long"));
                }
                if v.width != v.height || v.width > MAX_ROUND_SIDE {
                    return Err(bad("round videos are square, at most 640×640"));
                }
            }
        }
        RichKind::Audio => {
            let a = media.audio.as_ref().ok_or_else(|| bad("the track's length is missing"))?;
            if !ok_duration(a.duration) {
                return Err(bad("the track's length could not be read"));
            }
        }
        RichKind::Photo | RichKind::File => {}
    }
    validate_ttl(media.kind, media.ttl_seconds)?;
    Ok(())
}

/// The MIME type sent to Telegram: the webview's if it looks like one,
/// otherwise guessed from the extension.
pub fn mime_of(media: &RichMedia) -> String {
    if let Some(m) = media.mime.as_deref() {
        let base = m.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        let valid = base.len() <= 100
            && base.split_once('/').is_some_and(|(a, b)| !a.is_empty() && !b.is_empty() && base.bytes().all(|c| c.is_ascii_alphanumeric() || b"/.+-_".contains(&c)));
        if valid {
            return base;
        }
    }
    let ext = Path::new(&media.file_name).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        _ => "application/octet-stream",
    }
    .to_owned()
}

/// Document attributes for the kind of media.
pub fn attributes(media: &RichMedia) -> Vec<tl::enums::DocumentAttribute> {
    use tl::enums::DocumentAttribute as A;
    let mut out = vec![A::Filename(tl::types::DocumentAttributeFilename { file_name: media.file_name.clone() })];
    let video = |v: &VideoMeta, round: bool, streaming: bool, nosound: bool| {
        A::Video(tl::types::DocumentAttributeVideo {
            round_message: round,
            supports_streaming: streaming,
            nosound,
            duration: v.duration,
            w: v.width as i32,
            h: v.height as i32,
            preload_prefix_size: None,
            video_start_ts: None,
            video_codec: None,
        })
    };
    match (media.kind, media.video.as_ref(), media.audio.as_ref()) {
        (RichKind::Video, Some(v), _) => out.push(video(v, false, v.supports_streaming, v.nosound)),
        (RichKind::Round, Some(v), _) => out.push(video(v, true, false, false)),
        (RichKind::Gif, Some(v), _) => {
            out.push(A::Animated);
            out.push(video(v, false, false, true));
        }
        (RichKind::Audio, _, Some(a)) => out.push(A::Audio(tl::types::DocumentAttributeAudio {
            voice: false,
            duration: a.duration.round().clamp(0.0, f64::from(i32::MAX)) as i32,
            title: clean_tag(&a.title),
            performer: clean_tag(&a.performer),
            waveform: None,
        })),
        _ => {}
    }
    out
}

/// Builds the `InputMedia` for uploaded files.
pub fn input_media(media: &RichMedia, file: tl::enums::InputFile, thumb: Option<tl::enums::InputFile>, cover: Option<tl::enums::InputPhoto>) -> Result<tl::enums::InputMedia> {
    validate(media)?;
    let ttl = validate_ttl(media.kind, media.ttl_seconds)?;
    Ok(match media.kind {
        RichKind::Photo => tl::types::InputMediaUploadedPhoto { spoiler: media.spoiler, live_photo: false, file, stickers: None, ttl_seconds: ttl, video: None }.into(),
        kind => tl::types::InputMediaUploadedDocument {
            nosound_video: kind == RichKind::Gif,
            force_file: kind == RichKind::File,
            spoiler: media.spoiler && matches!(kind, RichKind::Video | RichKind::Gif),
            file,
            thumb,
            mime_type: mime_of(media),
            attributes: attributes(media),
            stickers: None,
            video_cover: if kind == RichKind::Video { cover } else { None },
            video_timestamp: None,
            ttl_seconds: ttl,
        }
        .into(),
    })
}

/// Validates the start of the still frame of an animated profile photo.
pub fn validate_profile_video(duration: f64, start_ts: f64) -> Result<Option<f64>> {
    if !duration.is_finite() || duration <= 0.0 {
        return Err(bad("the video's length could not be read"));
    }
    if duration > MAX_PROFILE_VIDEO_SECONDS + 0.5 {
        return Err(bad("profile videos are at most 10 seconds long; trim it first"));
    }
    if !start_ts.is_finite() || start_ts < 0.0 || start_ts > duration {
        return Err(bad("the cover frame is outside the video"));
    }
    Ok((start_ts > 0.0).then_some(start_ts))
}

/// Media details the generic converter does not carry: timers, view-once,
/// expiry, streaming. Expired self-destructing media has no file left, so
/// it is described here even when the converter saw no media at all.
pub fn decorate(m: &grammers_client::message::Message, out: &mut IncomingMessage) {
    let tl::enums::Message::Message(raw) = &m.raw else { return };
    describe(raw.media.as_ref(), raw.media_unread, out);
}

fn describe(media: Option<&tl::enums::MessageMedia>, media_unread: bool, out: &mut IncomingMessage) {
    let (ttl, expired, kind, streaming) = match media {
        Some(tl::enums::MessageMedia::Photo(p)) => (p.ttl_seconds, p.photo.is_none(), MediaKind::Photo, false),
        Some(tl::enums::MessageMedia::Document(d)) => {
            let attrs: &[tl::enums::DocumentAttribute] = match &d.document {
                Some(tl::enums::Document::Document(doc)) => &doc.attributes,
                _ => &[],
            };
            let streaming = attrs.iter().any(|a| matches!(a, tl::enums::DocumentAttribute::Video(v) if v.supports_streaming));
            let kind = if d.round { MediaKind::RoundVideo } else if d.voice { MediaKind::Voice } else { MediaKind::Video };
            (d.ttl_seconds, d.document.is_none(), kind, streaming)
        }
        _ => return,
    };
    if ttl.is_none() && !streaming && !media_unread {
        return;
    }
    let info = out.media.get_or_insert_with(|| MediaInfo { kind, ..Default::default() });
    info.streaming = streaming;
    info.unopened = media_unread && !out.outgoing;
    if let Some(t) = ttl {
        info.ttl_seconds = Some(t);
        info.view_once = t == VIEW_ONCE;
        info.expired = expired;
        if expired {
            // Nothing is left to download.
            info.kind = kind;
            info.has_thumbnail = false;
            info.size = None;
        }
        out.has_media = true;
    }
}

/// A profile photo's video, located by its data centre.
struct PhotoVideoAt {
    raw: tl::enums::InputFileLocation,
    dc: i32,
    size: usize,
}

impl grammers_client::media::Downloadable for PhotoVideoAt {
    fn to_raw_input_location(&self) -> Option<tl::enums::InputFileLocation> {
        Some(self.raw.clone())
    }
    fn dc_id(&self) -> Option<i32> {
        Some(self.dc)
    }
    fn size(&self) -> Option<usize> {
        Some(self.size)
    }
}

/// The smallest playable video of a profile photo (type "u" is the 160px
/// loop official clients show in lists; "v" a larger one).
pub fn pick_video_size(sizes: &[tl::enums::VideoSize]) -> Option<(String, i32)> {
    sizes
        .iter()
        .filter_map(|s| match s {
            tl::enums::VideoSize::Size(v) if v.size > 0 && u64::try_from(v.size).unwrap_or(u64::MAX) <= MAX_PROFILE_VIDEO_DOWNLOAD => Some((v.r#type.clone(), v.size, v.w)),
            _ => None,
        })
        .max_by_key(|(_, _, w)| *w)
        .map(|(t, s, _)| (t, s))
}

impl Telegram {
    async fn media_input_channel(&self, chat_id: i64) -> Result<tl::enums::InputChannel> {
        match tl::enums::InputPeer::from(self.peer_ref(chat_id).await?) {
            tl::enums::InputPeer::Channel(c) => Ok(tl::enums::InputChannel::Channel(tl::types::InputChannel { channel_id: c.channel_id, access_hash: c.access_hash })),
            _ => Err(bad("this only works in supergroups and channels")),
        }
    }

    /// Uploads a JPEG once as a photo and returns it as an `InputPhoto`
    /// (used for video covers).
    async fn upload_cover(&self, peer: tl::enums::InputPeer, path: &Path) -> Result<tl::enums::InputPhoto> {
        let file = self.upload_path(path, "cover.jpg").await?;
        let media = self
            .client
            .invoke(&tl::functions::messages::UploadMedia {
                business_connection_id: None,
                peer,
                media: tl::types::InputMediaUploadedPhoto { spoiler: false, live_photo: false, file, stickers: None, ttl_seconds: None, video: None }.into(),
            })
            .await?;
        match media {
            tl::enums::MessageMedia::Photo(tl::types::MessageMediaPhoto { photo: Some(tl::enums::Photo::Photo(p)), .. }) => {
                Ok(tl::types::InputPhoto { id: p.id, access_hash: p.access_hash, file_reference: p.file_reference }.into())
            }
            _ => Err(bad("Telegram did not accept the cover image")),
        }
    }

    /// Sends one photo, video, round video, music track or file with full
    /// metadata, a thumbnail and an optional self-destruct timer.
    pub async fn send_rich_media(&self, msg: &RichSend, media: &RichMedia) -> Result<IncomingMessage> {
        validate(media)?;
        let peer = self.peer_ref(msg.chat_id).await?;
        let input_peer: tl::enums::InputPeer = peer.into();
        if media.ttl_seconds.unwrap_or(0) != 0 && !matches!(input_peer, tl::enums::InputPeer::User(_) | tl::enums::InputPeer::PeerSelf | tl::enums::InputPeer::UserFromMessage(_)) {
            return Err(bad("self-destructing media can only be sent in private chats"));
        }
        let file = self.upload_path(&media.path, &media.file_name).await?;
        let thumb = match &media.thumb {
            Some(p) if media.kind != RichKind::Photo && tokio::fs::metadata(p).await.is_ok_and(|m| m.len() > 0 && m.len() <= MAX_THUMB_BYTES) => Some(self.upload_path(p, "thumb.jpg").await?),
            _ => None,
        };
        let cover = match &media.cover {
            Some(p) if media.kind == RichKind::Video => Some(self.upload_cover(input_peer.clone(), p).await?),
            _ => None,
        };
        let mut input = InputMessage::new().text(msg.caption.clone()).silent(msg.silent).reply_to(msg.reply_to).media(input_media(media, file, thumb, cover)?);
        if !msg.entities.is_empty() {
            input = input.fmt_entities(parity::entities_to_tl(&msg.entities));
        }
        if let Some(at) = msg.schedule_at {
            input = input.schedule_date(Some(std::time::UNIX_EPOCH + std::time::Duration::from_secs(u64::try_from(at).unwrap_or(0))));
        }
        let sent = self.client.send_message(peer, input).await?;
        Ok(convert(&sent))
    }

    /// Marks self-destructing (or voice / round) media as opened, which
    /// starts its timer on Telegram's side.
    pub async fn open_ttl_media(&self, chat_id: i64, message_id: i32) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        if peer.id.kind() == PeerKind::Channel {
            let channel = self.media_input_channel(chat_id).await?;
            self.client.invoke(&tl::functions::channels::ReadMessageContents { channel, id: vec![message_id] }).await?;
        } else {
            self.client.invoke(&tl::functions::messages::ReadMessageContents { id: vec![message_id] }).await?;
        }
        Ok(())
    }

    /// Sets an animated profile photo for yourself. `still` is an optional
    /// JPEG of the frame at `start_ts`, shown where video is not played.
    pub async fn set_profile_video(&self, video: &Path, duration: f64, start_ts: f64, still: Option<&Path>) -> Result<()> {
        let start = validate_profile_video(duration, start_ts)?;
        let file = match still {
            Some(p) => Some(self.upload_path(p, "photo.jpg").await?),
            None => None,
        };
        let video = Some(self.upload_path(video, "profile.mp4").await?);
        self.client
            .invoke(&tl::functions::photos::UploadProfilePhoto { fallback: false, bot: None, file, video, video_start_ts: start, video_emoji_markup: None })
            .await?;
        Ok(())
    }

    /// Sets an animated photo for a group or channel you administer.
    pub async fn set_chat_video(&self, chat_id: i64, video: &Path, duration: f64, start_ts: f64, still: Option<&Path>) -> Result<()> {
        let start = validate_profile_video(duration, start_ts)?;
        let kind = self.peer_ref(chat_id).await?.id.kind();
        if kind == PeerKind::User {
            return Err(bad("this is a private chat, not a group or channel"));
        }
        let file = match still {
            Some(p) => Some(self.upload_path(p, "photo.jpg").await?),
            None => None,
        };
        let video = Some(self.upload_path(video, "profile.mp4").await?);
        let photo: tl::enums::InputChatPhoto = tl::types::InputChatUploadedPhoto { file, video, video_start_ts: start, video_emoji_markup: None }.into();
        if kind == PeerKind::Chat {
            self.apply(&tl::functions::messages::EditChatPhoto { chat_id: -chat_id, photo }).await?;
        } else {
            let channel = self.media_input_channel(chat_id).await?;
            self.apply(&tl::functions::channels::EditPhoto { channel, photo }).await?;
        }
        self.forget_dialogs();
        Ok(())
    }

    /// The full current profile photo of a person, group or channel.
    async fn full_photo(&self, chat_id: i64) -> Result<Option<tl::types::Photo>> {
        let peer = self.peer_ref(chat_id).await?;
        let photo = match tl::enums::InputPeer::from(peer) {
            tl::enums::InputPeer::User(u) => {
                let id = tl::enums::InputUser::User(tl::types::InputUser { user_id: u.user_id, access_hash: u.access_hash });
                let tl::enums::users::UserFull::Full(full) = self.client.invoke(&tl::functions::users::GetFullUser { id }).await?;
                let tl::enums::UserFull::Full(f) = full.full_user;
                f.profile_photo
            }
            tl::enums::InputPeer::PeerSelf => {
                let tl::enums::users::UserFull::Full(full) = self.client.invoke(&tl::functions::users::GetFullUser { id: tl::enums::InputUser::UserSelf }).await?;
                let tl::enums::UserFull::Full(f) = full.full_user;
                f.profile_photo
            }
            tl::enums::InputPeer::Chat(c) => {
                let tl::enums::messages::ChatFull::Full(full) = self.client.invoke(&tl::functions::messages::GetFullChat { chat_id: c.chat_id }).await?;
                match full.full_chat {
                    tl::enums::ChatFull::Full(c) => c.chat_photo,
                    tl::enums::ChatFull::ChannelFull(c) => Some(c.chat_photo),
                }
            }
            tl::enums::InputPeer::Channel(c) => {
                let channel = tl::enums::InputChannel::Channel(tl::types::InputChannel { channel_id: c.channel_id, access_hash: c.access_hash });
                let tl::enums::messages::ChatFull::Full(full) = self.client.invoke(&tl::functions::channels::GetFullChannel { channel }).await?;
                match full.full_chat {
                    tl::enums::ChatFull::Full(c) => c.chat_photo,
                    tl::enums::ChatFull::ChannelFull(c) => Some(c.chat_photo),
                }
            }
            _ => None,
        };
        Ok(match photo {
            Some(tl::enums::Photo::Photo(p)) => Some(p),
            _ => None,
        })
    }

    /// Downloads the animated version of a chat's current profile photo, if
    /// it has one. `dest_for(photo_id)` names the file; an existing file is
    /// reused. Returns the photo id and the path, or `None` without a video.
    pub async fn download_profile_video(&self, chat_id: i64, dest_for: impl Fn(i64) -> PathBuf) -> Result<Option<(i64, PathBuf)>> {
        let Some(photo) = self.full_photo(chat_id).await? else { return Ok(None) };
        let Some((thumb_size, size)) = photo.video_sizes.as_deref().and_then(pick_video_size) else { return Ok(None) };
        let dest = dest_for(photo.id);
        if dest.is_file() {
            return Ok(Some((photo.id, dest)));
        }
        let at = PhotoVideoAt {
            raw: tl::types::InputPhotoFileLocation { id: photo.id, access_hash: photo.access_hash, file_reference: photo.file_reference.clone(), thumb_size }.into(),
            dc: photo.dc_id,
            size: usize::try_from(size).unwrap_or(0),
        };
        let tmp = dest.with_extension("part");
        self.client.download_media(&at, &tmp).await?;
        let len = tokio::fs::metadata(&tmp).await.map(|m| m.len()).unwrap_or(0);
        if len == 0 || len > MAX_PROFILE_VIDEO_DOWNLOAD {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Ok(None);
        }
        tokio::fs::rename(&tmp, &dest).await?;
        Ok(Some((photo.id, dest)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn video(kind: RichKind, d: f64, w: u32, h: u32) -> RichMedia {
        RichMedia {
            kind,
            path: "v.mp4".into(),
            file_name: "clip.mp4".into(),
            mime: Some("video/mp4".into()),
            video: Some(VideoMeta { duration: d, width: w, height: h, supports_streaming: true, nosound: false }),
            audio: None,
            thumb: None,
            cover: None,
            ttl_seconds: None,
            spoiler: false,
        }
    }

    #[test]
    fn timers_follow_telegram_rules() {
        assert_eq!(validate_ttl(RichKind::Photo, None).unwrap(), None);
        assert_eq!(validate_ttl(RichKind::Photo, Some(0)).unwrap(), None);
        assert_eq!(validate_ttl(RichKind::Photo, Some(10)).unwrap(), Some(10));
        assert_eq!(validate_ttl(RichKind::Video, Some(VIEW_ONCE)).unwrap(), Some(VIEW_ONCE));
        assert_eq!(validate_ttl(RichKind::Round, Some(VIEW_ONCE)).unwrap(), Some(VIEW_ONCE));
        assert!(validate_ttl(RichKind::Round, Some(10)).is_err());
        assert!(validate_ttl(RichKind::Photo, Some(61)).is_err());
        assert!(validate_ttl(RichKind::Photo, Some(-3)).is_err());
        assert!(validate_ttl(RichKind::Audio, Some(5)).is_err());
        assert!(validate_ttl(RichKind::File, Some(VIEW_ONCE)).is_err());
    }

    #[test]
    fn video_metadata_is_checked() {
        assert!(validate(&video(RichKind::Video, 12.5, 1280, 720)).is_ok());
        assert!(validate(&video(RichKind::Video, f64::NAN, 1280, 720)).is_err());
        assert!(validate(&video(RichKind::Video, f64::INFINITY, 1280, 720)).is_err());
        assert!(validate(&video(RichKind::Video, 3.0, 0, 720)).is_err());
        let mut m = video(RichKind::Video, 3.0, 10, 10);
        m.video = None;
        assert!(validate(&m).is_err());
    }

    #[test]
    fn round_videos_are_square_and_short() {
        assert!(validate(&video(RichKind::Round, 59.9, 384, 384)).is_ok());
        assert!(validate(&video(RichKind::Round, 61.0, 384, 384)).is_err());
        assert!(validate(&video(RichKind::Round, 10.0, 384, 380)).is_err());
        assert!(validate(&video(RichKind::Round, 10.0, 1080, 1080)).is_err());
    }

    #[test]
    fn video_attributes() {
        use tl::enums::DocumentAttribute as A;
        let attrs = attributes(&video(RichKind::Video, 12.5, 1280, 720));
        assert!(matches!(&attrs[0], A::Filename(f) if f.file_name == "clip.mp4"));
        assert!(matches!(&attrs[1], A::Video(v) if v.supports_streaming && !v.round_message && v.w == 1280 && v.h == 720 && (v.duration - 12.5).abs() < 1e-9));
        let attrs = attributes(&video(RichKind::Round, 5.0, 384, 384));
        assert!(matches!(&attrs[1], A::Video(v) if v.round_message && !v.supports_streaming));
        let attrs = attributes(&video(RichKind::Gif, 2.0, 200, 200));
        assert!(matches!(attrs[1], A::Animated));
        assert!(matches!(&attrs[2], A::Video(v) if v.nosound));
    }

    #[test]
    fn music_attributes() {
        use tl::enums::DocumentAttribute as A;
        let m = RichMedia {
            kind: RichKind::Audio,
            path: "a".into(),
            file_name: "song.mp3".into(),
            mime: None,
            video: None,
            audio: Some(AudioMeta { duration: 201.6, title: Some("  Song\u{0}  ".into()), performer: Some("".into()) }),
            thumb: None,
            cover: None,
            ttl_seconds: None,
            spoiler: false,
        };
        assert_eq!(mime_of(&m), "audio/mpeg");
        let attrs = attributes(&m);
        assert!(matches!(&attrs[1], A::Audio(a) if a.duration == 202 && a.title.as_deref() == Some("Song") && a.performer.is_none() && !a.voice));
    }

    #[test]
    fn mime_types_are_sanitised() {
        let mut m = video(RichKind::Video, 1.0, 1, 1);
        m.mime = Some("video/webm;codecs=vp9,opus".into());
        assert_eq!(mime_of(&m), "video/webm");
        m.mime = Some("<script>".into());
        assert_eq!(mime_of(&m), "video/mp4");
        m.mime = None;
        m.file_name = "x.unknown".into();
        assert_eq!(mime_of(&m), "application/octet-stream");
    }

    #[test]
    fn input_media_carries_timer_cover_and_force_file() {
        let file: tl::enums::InputFile = tl::types::InputFile { id: 1, parts: 1, name: "clip.mp4".into(), md5_checksum: String::new() }.into();
        let mut m = video(RichKind::Video, 4.0, 640, 360);
        m.ttl_seconds = Some(VIEW_ONCE);
        let cover: tl::enums::InputPhoto = tl::types::InputPhoto { id: 9, access_hash: 8, file_reference: vec![] }.into();
        match input_media(&m, file.clone(), None, Some(cover)).unwrap() {
            tl::enums::InputMedia::UploadedDocument(d) => {
                assert_eq!(d.ttl_seconds, Some(VIEW_ONCE));
                assert!(d.video_cover.is_some());
                assert!(!d.force_file);
            }
            _ => panic!("expected a document"),
        }
        m.kind = RichKind::File;
        m.ttl_seconds = None;
        match input_media(&m, file.clone(), None, None).unwrap() {
            tl::enums::InputMedia::UploadedDocument(d) => assert!(d.force_file && d.video_cover.is_none()),
            _ => panic!("expected a document"),
        }
        m.kind = RichKind::Photo;
        m.ttl_seconds = Some(15);
        assert!(matches!(input_media(&m, file, None, None).unwrap(), tl::enums::InputMedia::UploadedPhoto(p) if p.ttl_seconds == Some(15)));
    }

    #[test]
    fn profile_video_limits() {
        assert_eq!(validate_profile_video(5.0, 0.0).unwrap(), None);
        assert_eq!(validate_profile_video(5.0, 1.5).unwrap(), Some(1.5));
        assert!(validate_profile_video(12.0, 0.0).is_err());
        assert!(validate_profile_video(5.0, 6.0).is_err());
        assert!(validate_profile_video(f64::NAN, 0.0).is_err());
    }

    #[test]
    fn picks_the_largest_small_profile_video() {
        let size = |t: &str, w: i32, s: i32| tl::enums::VideoSize::Size(tl::types::VideoSize { r#type: t.into(), w, h: w, size: s, video_start_ts: None });
        let sizes = vec![size("u", 160, 50_000), size("v", 800, 900_000), size("x", 4000, 900_000_000)];
        assert_eq!(pick_video_size(&sizes), Some(("v".into(), 900_000)));
        assert_eq!(pick_video_size(&[]), None);
    }

    #[test]
    fn expired_and_view_once_media_is_described() {
        let mut out = IncomingMessage::default();
        let expired = tl::enums::MessageMedia::Photo(tl::types::MessageMediaPhoto { spoiler: false, live_photo: false, photo: None, ttl_seconds: Some(10), video: None });
        describe(Some(&expired), false, &mut out);
        let md = out.media.as_ref().unwrap();
        assert!(md.expired && md.ttl_seconds == Some(10) && !md.view_once && md.kind == MediaKind::Photo);
        assert!(out.has_media);

        let mut out = IncomingMessage::default();
        let once = tl::enums::MessageMedia::Document(tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: true,
            round: true,
            voice: false,
            document: None,
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: Some(VIEW_ONCE),
        });
        describe(Some(&once), true, &mut out);
        let md = out.media.as_ref().unwrap();
        assert!(md.view_once && md.unopened && md.kind == MediaKind::RoundVideo);

        let mut out = IncomingMessage::default();
        let plain = tl::enums::MessageMedia::Photo(tl::types::MessageMediaPhoto { spoiler: false, live_photo: false, photo: None, ttl_seconds: None, video: None });
        describe(Some(&plain), false, &mut out);
        assert!(out.media.is_none());
    }
}
