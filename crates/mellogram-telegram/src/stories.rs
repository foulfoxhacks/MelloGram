//! Stories, and the sponsored messages Telegram's API terms require
//! third-party clients to show in channels.

use grammers_client::tl;
use mellogram_core::format::TextEntity;
use serde::{Deserialize, Serialize};

use crate::actions::{bad, bounded, parse, peer_chat_id, random_id};
use crate::features::Person;
use crate::{parity, Result, Telegram};

/// A channel's sponsored message.
#[derive(Debug, Clone, Serialize)]
pub struct Sponsored {
    pub id: String,
    pub title: String,
    pub text: String,
    pub entities: Vec<TextEntity>,
    pub url: String,
    pub button: String,
    pub recommended: bool,
    pub info: Option<String>,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.is_empty() || !s.len().is_multiple_of(2) || s.len() > 256 || !s.is_ascii() {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct StoryPeer {
    pub person: Person,
    pub stories: Vec<Story>,
    pub unseen: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Story {
    pub id: i32,
    pub date: i64,
    pub expires: i64,
    pub text: String,
    pub entities: Vec<TextEntity>,
    /// "photo" | "video" | "unsupported"
    pub kind: &'static str,
    pub mime: Option<String>,
    pub views: Option<i32>,
    pub reaction: Option<String>,
    pub out: bool,
    pub seen: bool,
    /// Kept on the profile after it expires.
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub edited: bool,
    /// Others may not forward or save it.
    #[serde(default)]
    pub protected: bool,
    /// "everybody" | "contacts" | "close-friends" | "selected" | "unknown"
    pub audience: &'static str,
    /// Seconds, for videos.
    pub duration: Option<f64>,
    pub forwards: Option<i32>,
    pub reactions: Option<i32>,
    /// Albums (profile highlights) the story is in.
    #[serde(default)]
    pub albums: Vec<i32>,
}

/// Who a story was shown to, from its flags.
pub(crate) fn audience_of(s: &tl::types::StoryItem) -> &'static str {
    if s.public {
        "everybody"
    } else if s.close_friends {
        "close-friends"
    } else if s.selected_contacts {
        "selected"
    } else if s.contacts {
        "contacts"
    } else {
        "unknown"
    }
}

fn video_duration(d: &tl::types::Document) -> Option<f64> {
    d.attributes.iter().find_map(|a| match a {
        tl::enums::DocumentAttribute::Video(v) => Some(v.duration),
        _ => None,
    })
}

fn story_of(item: &tl::enums::StoryItem, max_read: i32) -> Option<Story> {
    let tl::enums::StoryItem::Item(s) = item else { return None };
    let (kind, mime, duration) = match &s.media {
        tl::enums::MessageMedia::Photo(_) => ("photo", Some("image/jpeg".to_owned()), None),
        tl::enums::MessageMedia::Document(d) => match &d.document {
            Some(tl::enums::Document::Document(d)) => ("video", Some(d.mime_type.clone()), video_duration(d)),
            _ => ("unsupported", None, None),
        },
        _ => ("unsupported", None, None),
    };
    let views = s.views.as_ref().map(|tl::enums::StoryViews::Views(v)| v);
    Some(Story {
        id: s.id,
        date: i64::from(s.date),
        expires: i64::from(s.expire_date),
        text: s.caption.clone().unwrap_or_default(),
        entities: s.entities.as_deref().map(parity::entities_from_tl).unwrap_or_default(),
        kind,
        mime,
        views: views.map(|v| v.views_count),
        reaction: match &s.sent_reaction {
            Some(tl::enums::Reaction::Emoji(e)) => Some(e.emoticon.clone()),
            _ => None,
        },
        out: s.out,
        seen: s.id <= max_read,
        pinned: s.pinned,
        edited: s.edited,
        protected: s.noforwards,
        audience: audience_of(s),
        duration,
        forwards: views.and_then(|v| v.forwards_count),
        reactions: views.and_then(|v| v.reactions_count),
        albums: s.albums.clone().unwrap_or_default(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StoryAudience {
    Everybody,
    #[default]
    Contacts,
    CloseFriends,
    /// Only the people listed in [`StoryPrivacy::allow`].
    Selected,
}

impl Telegram {
    pub async fn sponsored(&self, chat_id: i64) -> Result<Vec<Sponsored>> {
        let peer = self.peer_ref(chat_id).await?;
        let tl::enums::messages::SponsoredMessages::Messages(r) = self.client.invoke(&tl::functions::messages::GetSponsoredMessages { peer: peer.into(), msg_id: None }).await? else {
            return Ok(Vec::new());
        };
        Ok(r.messages
            .into_iter()
            .map(|tl::enums::SponsoredMessage::Message(m)| Sponsored {
                id: hex(&m.random_id),
                title: m.title,
                text: m.message,
                entities: m.entities.as_deref().map(parity::entities_from_tl).unwrap_or_default(),
                url: m.url,
                button: m.button_text,
                recommended: m.recommended,
                info: m.sponsor_info,
            })
            .collect())
    }

    /// Reports that a sponsored message was shown, or opened.
    pub async fn sponsored_event(&self, id: &str, clicked: bool) -> Result<()> {
        let random_id = unhex(id).ok_or_else(|| bad("invalid sponsored message"))?;
        if clicked {
            self.client.invoke(&tl::functions::messages::ClickSponsoredMessage { media: false, fullscreen: false, random_id }).await?;
        } else {
            self.client.invoke(&tl::functions::messages::ViewSponsoredMessage { random_id }).await?;
        }
        Ok(())
    }

    /// Active stories of people and channels you follow, unseen first.
    pub async fn stories(&self) -> Result<Vec<StoryPeer>> {
        let tl::enums::stories::AllStories::Stories(r) = self.client.invoke(&tl::functions::stories::GetAllStories { next: false, hidden: false, state: None }).await? else {
            return Ok(Vec::new());
        };
        self.remember(&r.users, &r.chats).await;
        let mut people = self.people(&r.users);
        people.extend(r.chats.iter().filter_map(|c| self.person_from_chat(c)));
        let mut out = Vec::new();
        for tl::enums::PeerStories::Stories(p) in r.peer_stories {
            let id = peer_chat_id(&p.peer);
            let Some(person) = people.iter().find(|x| x.id == id).cloned() else { continue };
            let max_read = p.max_read_id.unwrap_or(0);
            let mut stories: Vec<Story> = p.stories.iter().filter_map(|s| story_of(s, max_read)).collect();
            // The list abbreviates some stories to their ids; fetch those whole.
            let skipped: Vec<i32> = p
                .stories
                .iter()
                .filter_map(|s| match s {
                    tl::enums::StoryItem::Skipped(s) => Some(s.id),
                    _ => None,
                })
                .take(100)
                .collect();
            if !skipped.is_empty() {
                if let Ok(items) = self.story_items(id, &skipped).await {
                    stories.extend(items.iter().filter_map(|s| story_of(s, max_read)));
                }
            }
            stories.sort_by_key(|s| s.id);
            if !stories.is_empty() {
                out.push(StoryPeer { unseen: stories.iter().any(|s| !s.seen), person, stories });
            }
        }
        out.sort_by_key(|p| !p.unseen);
        Ok(out)
    }

    async fn story_items(&self, chat_id: i64, ids: &[i32]) -> Result<Vec<tl::enums::StoryItem>> {
        let peer = self.peer_ref(chat_id).await?;
        let tl::enums::stories::Stories::Stories(r) = self.client.invoke(&tl::functions::stories::GetStoriesById { peer: peer.into(), id: ids.to_vec() }).await?;
        Ok(r.stories)
    }

    /// Downloads a story's photo or video.
    pub async fn download_story(&self, chat_id: i64, story_id: i32, dest: &std::path::Path, max_bytes: u64) -> Result<bool> {
        let item = self.story_items(chat_id, &[story_id]).await?.into_iter().next();
        let Some(tl::enums::StoryItem::Item(item)) = item else { return Ok(false) };
        let Some(media) = grammers_client::media::Media::from_raw(item.media) else { return Ok(false) };
        let size = match &media {
            grammers_client::media::Media::Photo(p) => p.size(),
            grammers_client::media::Media::Document(d) => d.size(),
            _ => return Ok(false),
        };
        if size.is_some_and(|s| s as u64 > max_bytes) {
            return Err(bad(format!("the story is larger than the {} MB limit", max_bytes / 1024 / 1024)));
        }
        let tmp = dest.with_extension("part");
        self.client.download_media(&media, &tmp).await?;
        tokio::fs::rename(&tmp, dest).await?;
        Ok(true)
    }

    pub async fn read_stories(&self, chat_id: i64, max_id: i32) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client.invoke(&tl::functions::stories::ReadStories { peer: peer.into(), max_id }).await?;
        Ok(())
    }

    pub async fn react_story(&self, chat_id: i64, story_id: i32, emoji: Option<String>) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let reaction = match emoji.filter(|e| !e.is_empty() && e.chars().count() <= 8) {
            Some(emoticon) => tl::types::ReactionEmoji { emoticon }.into(),
            None => tl::enums::Reaction::Empty,
        };
        self.apply(&tl::functions::stories::SendReaction { add_to_recent: true, peer: peer.into(), story_id, reaction }).await?;
        Ok(())
    }

    /// Posts a photo story to your profile for 24 hours.
    pub async fn post_story(&self, path: &std::path::Path, caption: &str, audience: StoryAudience) -> Result<()> {
        let story = NewStory { caption: caption.to_owned(), privacy: StoryPrivacy { audience, ..Default::default() }, ..Default::default() };
        self.send_story(None, path, &story).await
    }

    pub async fn delete_story(&self, story_id: i32) -> Result<()> {
        self.client.invoke(&tl::functions::stories::DeleteStories { peer: tl::enums::InputPeer::PeerSelf, id: vec![story_id] }).await?;
        Ok(())
    }
}

// ---- posting, editing, archive, highlights, viewers ----------------------------------

/// Who may see a story. Channel stories are always public.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct StoryPrivacy {
    pub audience: StoryAudience,
    /// Chat ids of the people who may see it ([`StoryAudience::Selected`]).
    #[serde(default)]
    pub allow: Vec<i64>,
    /// Chat ids of people hidden from it (everybody / contacts).
    #[serde(default)]
    pub except: Vec<i64>,
}

/// A video's properties, read by the UI from the file before uploading.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct VideoMeta {
    pub duration: f64,
    pub width: i32,
    pub height: i32,
}

/// Longest story video Telegram accepts, in seconds.
pub const MAX_STORY_VIDEO_SECONDS: f64 = 60.0;
/// The lifetimes Telegram offers; anything but 24 hours needs Premium.
pub const STORY_PERIODS: [i32; 4] = [6 * 3600, 12 * 3600, 86_400, 2 * 86_400];
const MAX_PRIVACY_USERS: usize = 200;

#[derive(Debug, Clone, Default, Deserialize)]
pub struct NewStory {
    #[serde(default)]
    pub caption: String,
    #[serde(default)]
    pub privacy: StoryPrivacy,
    /// Seconds until it expires; one of [`STORY_PERIODS`]. Default 24 hours.
    #[serde(default)]
    pub period: Option<i32>,
    /// Keep it on the profile after it expires.
    #[serde(default)]
    pub pinned: bool,
    /// Others may not forward or screenshot it.
    #[serde(default)]
    pub protect: bool,
    /// Present for a video story; absent for a photo.
    #[serde(default)]
    pub video: Option<VideoMeta>,
}

/// What to change in a posted story; absent fields stay as they are.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct StoryEdit {
    pub caption: Option<String>,
    pub privacy: Option<StoryPrivacy>,
    /// For new media: a video's properties (absent = the new file is a photo).
    #[serde(default)]
    pub video: Option<VideoMeta>,
}

pub fn check_video(v: &VideoMeta) -> Result<()> {
    if !v.duration.is_finite() || v.duration <= 0.0 {
        return Err(bad("the video's length could not be read"));
    }
    // Containers often round the length up a little.
    if v.duration > MAX_STORY_VIDEO_SECONDS + 0.5 {
        return Err(bad(format!("story videos can be at most {} seconds long", MAX_STORY_VIDEO_SECONDS as i32)));
    }
    if !(1..=4096).contains(&v.width) || !(1..=4096).contains(&v.height) {
        return Err(bad("the video's size could not be read"));
    }
    Ok(())
}

pub fn check_period(period: Option<i32>) -> Result<Option<i32>> {
    match period {
        None | Some(86_400) => Ok(None),
        Some(p) if STORY_PERIODS.contains(&p) => Ok(Some(p)),
        Some(_) => Err(bad("stories can last 6, 12, 24 or 48 hours")),
    }
}

/// Privacy rules for an audience, with the people already resolved.
pub(crate) fn privacy_rules(audience: StoryAudience, allow: Vec<tl::enums::InputUser>, except: Vec<tl::enums::InputUser>) -> Result<Vec<tl::enums::InputPrivacyRule>> {
    use tl::enums::InputPrivacyRule as P;
    if allow.len() > MAX_PRIVACY_USERS || except.len() > MAX_PRIVACY_USERS {
        return Err(bad(format!("a story can list at most {MAX_PRIVACY_USERS} people")));
    }
    let mut rules = match audience {
        StoryAudience::Everybody => vec![P::InputPrivacyValueAllowAll],
        StoryAudience::Contacts => vec![P::InputPrivacyValueAllowContacts],
        StoryAudience::CloseFriends => return Ok(vec![P::InputPrivacyValueAllowCloseFriends]),
        StoryAudience::Selected => {
            if allow.is_empty() {
                return Err(bad("choose at least one person who can see it"));
            }
            return Ok(vec![tl::types::InputPrivacyValueAllowUsers { users: allow }.into()]);
        }
    };
    if !except.is_empty() {
        rules.push(tl::types::InputPrivacyValueDisallowUsers { users: except }.into());
    }
    Ok(rules)
}

#[derive(Debug, Clone, Serialize)]
pub struct StoryPage {
    pub count: i32,
    pub stories: Vec<Story>,
    /// Pinned to the top of the profile's story list.
    pub pinned_to_top: Vec<i32>,
    /// Pass as `offset_id` for the next page; absent at the end.
    pub next_offset: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StoryAlbum {
    pub id: i32,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct StoryViewer {
    pub person: Person,
    pub date: Option<i64>,
    pub reaction: Option<String>,
    /// "view" | "forward" | "repost"
    pub kind: &'static str,
    pub blocked: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StoryViewers {
    pub count: i32,
    pub views: i32,
    pub forwards: i32,
    pub reactions: i32,
    pub viewers: Vec<StoryViewer>,
    pub next_offset: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Stealth {
    /// Unix seconds; stealth mode is on until then.
    pub active_until: Option<i64>,
    /// Unix seconds; it can't be turned on again before then.
    pub cooldown_until: Option<i64>,
}

fn reaction_text(r: &Option<tl::enums::Reaction>) -> Option<String> {
    match r {
        Some(tl::enums::Reaction::Emoji(e)) => Some(e.emoticon.clone()),
        Some(tl::enums::Reaction::CustomEmoji(_)) => Some("★".into()),
        Some(tl::enums::Reaction::Paid) => Some("⭐".into()),
        _ => None,
    }
}

fn page_of(r: tl::types::stories::Stories, limit: usize) -> StoryPage {
    let stories: Vec<Story> = r.stories.iter().filter_map(|s| story_of(s, i32::MAX)).collect();
    let next_offset = if r.stories.len() >= limit { r.stories.iter().map(|s| match s {
        tl::enums::StoryItem::Item(s) => s.id,
        tl::enums::StoryItem::Skipped(s) => s.id,
        tl::enums::StoryItem::Deleted(s) => s.id,
    }).min() } else { None };
    StoryPage { count: r.count, stories, pinned_to_top: r.pinned_to_top.unwrap_or_default(), next_offset }
}

impl Telegram {
    /// The peer stories are posted as: your profile, or a channel/group you run.
    pub(crate) async fn story_peer(&self, chat_id: Option<i64>) -> Result<tl::enums::InputPeer> {
        match chat_id {
            None => Ok(tl::enums::InputPeer::PeerSelf),
            Some(id) if id == self.ensure_self_id().await? => Ok(tl::enums::InputPeer::PeerSelf),
            Some(id) => Ok(self.peer_ref(id).await?.into()),
        }
    }

    async fn story_users(&self, ids: &[i64]) -> Result<Vec<tl::enums::InputUser>> {
        if ids.len() > MAX_PRIVACY_USERS {
            return Err(bad(format!("a story can list at most {MAX_PRIVACY_USERS} people")));
        }
        let mut out = Vec::with_capacity(ids.len());
        for &id in ids {
            match tl::enums::InputPeer::from(self.peer_ref(id).await?) {
                tl::enums::InputPeer::User(u) => out.push(tl::types::InputUser { user_id: u.user_id, access_hash: u.access_hash }.into()),
                _ => return Err(bad("only people can be chosen for a story's audience")),
            }
        }
        Ok(out)
    }

    async fn story_rules(&self, peer: &tl::enums::InputPeer, p: &StoryPrivacy) -> Result<Vec<tl::enums::InputPrivacyRule>> {
        // Stories of channels and groups are visible to everyone.
        if !matches!(peer, tl::enums::InputPeer::PeerSelf) {
            return Ok(vec![tl::enums::InputPrivacyRule::InputPrivacyValueAllowAll]);
        }
        let allow = if p.audience == StoryAudience::Selected { self.story_users(&p.allow).await? } else { Vec::new() };
        let except = if matches!(p.audience, StoryAudience::Everybody | StoryAudience::Contacts) { self.story_users(&p.except).await? } else { Vec::new() };
        privacy_rules(p.audience, allow, except)
    }

    async fn story_media(&self, path: &std::path::Path, video: Option<VideoMeta>) -> Result<tl::enums::InputMedia> {
        Ok(match video {
            None => {
                let file = self.upload_path(path, "story.jpg").await?;
                tl::types::InputMediaUploadedPhoto { spoiler: false, live_photo: false, file, stickers: None, ttl_seconds: None, video: None }.into()
            }
            Some(v) => {
                check_video(&v)?;
                let file = self.upload_path(path, "story.mp4").await?;
                tl::types::InputMediaUploadedDocument {
                    nosound_video: false,
                    force_file: false,
                    spoiler: false,
                    file,
                    thumb: None,
                    mime_type: "video/mp4".into(),
                    attributes: vec![tl::types::DocumentAttributeVideo {
                        round_message: false,
                        supports_streaming: true,
                        nosound: false,
                        duration: v.duration.min(MAX_STORY_VIDEO_SECONDS),
                        w: v.width,
                        h: v.height,
                        preload_prefix_size: None,
                        video_start_ts: None,
                        video_codec: None,
                    }
                    .into()],
                    stickers: None,
                    video_cover: None,
                    video_timestamp: None,
                    ttl_seconds: None,
                }
                .into()
            }
        })
    }

    /// Posts a photo or video story to your profile, or to a channel or
    /// group you may post stories in (`chat_id`).
    pub async fn send_story(&self, chat_id: Option<i64>, path: &std::path::Path, story: &NewStory) -> Result<()> {
        let (caption, entities) = parse(&bounded(&story.caption, 2048, "the caption")?);
        let period = check_period(story.period)?;
        if let Some(v) = &story.video {
            check_video(v)?;
        }
        let peer = self.story_peer(chat_id).await?;
        let privacy_rules = self.story_rules(&peer, &story.privacy).await?;
        // Fails with the server's reason when the account may not post now.
        self.client.invoke(&tl::functions::stories::CanSendStory { peer: peer.clone() }).await?;
        let media = self.story_media(path, story.video).await?;
        self.apply(&tl::functions::stories::SendStory {
            pinned: story.pinned,
            noforwards: story.protect,
            fwd_modified: false,
            peer,
            media,
            media_areas: None,
            caption: Some(caption).filter(|c| !c.is_empty()),
            entities,
            privacy_rules,
            random_id: random_id(),
            period,
            fwd_from_id: None,
            fwd_from_story: None,
            albums: None,
            music: None,
        })
        .await?;
        Ok(())
    }

    /// Changes a posted story's caption, audience or photo/video.
    pub async fn edit_story(&self, chat_id: Option<i64>, story_id: i32, edit: &StoryEdit, media: Option<&std::path::Path>) -> Result<()> {
        let peer = self.story_peer(chat_id).await?;
        let (caption, entities) = match &edit.caption {
            Some(c) => {
                let (c, e) = parse(&bounded(c, 2048, "the caption")?);
                (Some(c), Some(e.unwrap_or_default()))
            }
            None => (None, None),
        };
        let privacy_rules = match &edit.privacy {
            Some(p) => Some(self.story_rules(&peer, p).await?),
            None => None,
        };
        let media = match media {
            Some(path) => Some(self.story_media(path, edit.video).await?),
            None => None,
        };
        if caption.is_none() && privacy_rules.is_none() && media.is_none() {
            return Ok(());
        }
        self.apply(&tl::functions::stories::EditStory { peer, id: story_id, media, media_areas: None, caption, entities, privacy_rules, music: None }).await?;
        Ok(())
    }

    pub async fn delete_stories(&self, chat_id: Option<i64>, ids: &[i32]) -> Result<()> {
        let peer = self.story_peer(chat_id).await?;
        self.client.invoke(&tl::functions::stories::DeleteStories { peer, id: ids.iter().copied().take(100).collect() }).await?;
        Ok(())
    }

    /// All your stories, expired ones too (or a channel's, if you run it).
    pub async fn story_archive(&self, chat_id: Option<i64>, offset_id: i32) -> Result<StoryPage> {
        let peer = self.story_peer(chat_id).await?;
        let tl::enums::stories::Stories::Stories(r) = self.client.invoke(&tl::functions::stories::GetStoriesArchive { peer, offset_id, limit: 50 }).await?;
        self.remember(&r.users, &r.chats).await;
        Ok(page_of(r, 50))
    }

    /// Stories kept on a profile ("Posts" on the profile page).
    pub async fn pinned_stories(&self, chat_id: Option<i64>, offset_id: i32) -> Result<StoryPage> {
        let peer = self.story_peer(chat_id).await?;
        let tl::enums::stories::Stories::Stories(r) = self.client.invoke(&tl::functions::stories::GetPinnedStories { peer, offset_id, limit: 50 }).await?;
        self.remember(&r.users, &r.chats).await;
        Ok(page_of(r, 50))
    }

    /// Keeps stories on the profile after they expire, or takes them off.
    pub async fn set_stories_pinned(&self, chat_id: Option<i64>, ids: &[i32], pinned: bool) -> Result<()> {
        let peer = self.story_peer(chat_id).await?;
        self.client.invoke(&tl::functions::stories::TogglePinned { peer, id: ids.iter().copied().take(100).collect(), pinned }).await?;
        Ok(())
    }

    /// Puts up to three profile stories first (an empty list clears it).
    pub async fn pin_stories_to_top(&self, chat_id: Option<i64>, ids: &[i32]) -> Result<()> {
        let peer = self.story_peer(chat_id).await?;
        self.client.invoke(&tl::functions::stories::TogglePinnedToTop { peer, id: ids.iter().copied().take(3).collect() }).await?;
        Ok(())
    }

    pub async fn story_albums(&self, chat_id: Option<i64>) -> Result<Vec<StoryAlbum>> {
        let peer = self.story_peer(chat_id).await?;
        Ok(match self.client.invoke(&tl::functions::stories::GetAlbums { peer, hash: 0 }).await? {
            tl::enums::stories::Albums::Albums(r) => r.albums.into_iter().map(|tl::enums::StoryAlbum::Album(a)| StoryAlbum { id: a.album_id, title: a.title }).collect(),
            tl::enums::stories::Albums::NotModified => Vec::new(),
        })
    }

    pub async fn album_stories(&self, chat_id: Option<i64>, album_id: i32, offset: i32) -> Result<StoryPage> {
        let peer = self.story_peer(chat_id).await?;
        let tl::enums::stories::Stories::Stories(r) = self.client.invoke(&tl::functions::stories::GetAlbumStories { peer, album_id, offset, limit: 50 }).await?;
        self.remember(&r.users, &r.chats).await;
        let mut page = page_of(r, 50);
        page.next_offset = page.next_offset.map(|_| offset + 50);
        Ok(page)
    }

    pub async fn create_story_album(&self, chat_id: Option<i64>, title: &str, stories: &[i32]) -> Result<StoryAlbum> {
        let title = bounded(title, 64, "the album name")?;
        if title.is_empty() {
            return Err(bad("give the album a name"));
        }
        let peer = self.story_peer(chat_id).await?;
        let tl::enums::StoryAlbum::Album(a) = self.client.invoke(&tl::functions::stories::CreateAlbum { peer, title, stories: stories.iter().copied().take(100).collect() }).await?;
        Ok(StoryAlbum { id: a.album_id, title: a.title })
    }

    pub async fn update_story_album(&self, chat_id: Option<i64>, album_id: i32, title: Option<String>, add: &[i32], remove: &[i32]) -> Result<()> {
        let title = title.map(|t| bounded(&t, 64, "the album name")).transpose()?.filter(|t| !t.is_empty());
        let peer = self.story_peer(chat_id).await?;
        let some = |v: &[i32]| Some(v.iter().copied().take(100).collect::<Vec<_>>()).filter(|v| !v.is_empty());
        self.client.invoke(&tl::functions::stories::UpdateAlbum { peer, album_id, title, delete_stories: some(remove), add_stories: some(add), order: None }).await?;
        Ok(())
    }

    pub async fn delete_story_album(&self, chat_id: Option<i64>, album_id: i32) -> Result<()> {
        let peer = self.story_peer(chat_id).await?;
        self.client.invoke(&tl::functions::stories::DeleteAlbum { peer, album_id }).await?;
        Ok(())
    }

    /// Who viewed one of your stories, with their reactions.
    pub async fn story_viewers(&self, chat_id: Option<i64>, story_id: i32, query: &str, offset: &str, just_contacts: bool, reactions_first: bool) -> Result<StoryViewers> {
        let peer = self.story_peer(chat_id).await?;
        let q = bounded(query, 64, "the search text")?;
        let offset = bounded(offset, 128, "the offset")?;
        let tl::enums::stories::StoryViewsList::List(r) = self
            .client
            .invoke(&tl::functions::stories::GetStoryViewsList { just_contacts, reactions_first, forwards_first: false, peer, q: Some(q).filter(|q| !q.is_empty()), id: story_id, offset, limit: 50 })
            .await?;
        self.remember(&r.users, &r.chats).await;
        let mut people = self.people(&r.users);
        people.extend(r.chats.iter().filter_map(|c| self.person_from_chat(c)));
        let find = |id: i64| people.iter().find(|p| p.id == id).cloned();
        let viewers = r
            .views
            .iter()
            .filter_map(|v| match v {
                tl::enums::StoryView::View(v) => Some(StoryViewer { person: find(v.user_id)?, date: Some(i64::from(v.date)), reaction: reaction_text(&v.reaction), kind: "view", blocked: v.blocked }),
                tl::enums::StoryView::PublicForward(v) => {
                    let tl::enums::Message::Message(m) = &v.message else { return None };
                    let from = m.from_id.as_ref().unwrap_or(&m.peer_id);
                    Some(StoryViewer { person: find(peer_chat_id(from))?, date: Some(i64::from(m.date)), reaction: None, kind: "forward", blocked: v.blocked })
                }
                tl::enums::StoryView::PublicRepost(v) => Some(StoryViewer { person: find(peer_chat_id(&v.peer_id))?, date: None, reaction: None, kind: "repost", blocked: v.blocked }),
            })
            .collect();
        Ok(StoryViewers { count: r.count, views: r.views_count, forwards: r.forwards_count, reactions: r.reactions_count, viewers, next_offset: r.next_offset })
    }

    /// Replies to someone's story in your private chat with them.
    pub async fn reply_story(&self, chat_id: i64, story_id: i32, text: &str) -> Result<()> {
        let text = bounded(text, 4096, "the reply")?;
        if text.is_empty() {
            return Err(bad("write a reply first"));
        }
        let (message, entities) = parse(&text);
        let peer: tl::enums::InputPeer = self.peer_ref(chat_id).await?.into();
        self.apply(&tl::functions::messages::SendMessage {
            no_webpage: false,
            silent: false,
            background: false,
            clear_draft: false,
            noforwards: false,
            update_stickersets_order: false,
            invert_media: false,
            allow_paid_floodskip: false,
            peer: peer.clone(),
            reply_to: Some(tl::types::InputReplyToStory { peer, story_id }.into()),
            message,
            random_id: random_id(),
            reply_markup: None,
            entities,
            schedule_date: None,
            schedule_repeat_period: None,
            send_as: None,
            quick_reply_shortcut: None,
            effect: None,
            allow_paid_stars: None,
            suggested_post: None,
            rich_message: None,
        })
        .await?;
        Ok(())
    }

    /// A channel's or person's active stories (for a profile, or a channel
    /// that isn't in the story strip).
    pub async fn peer_stories(&self, chat_id: i64) -> Result<Option<StoryPeer>> {
        let peer = self.story_peer(Some(chat_id)).await?;
        let tl::enums::stories::PeerStories::Stories(r) = self.client.invoke(&tl::functions::stories::GetPeerStories { peer }).await?;
        self.remember(&r.users, &r.chats).await;
        let mut people = self.people(&r.users);
        people.extend(r.chats.iter().filter_map(|c| self.person_from_chat(c)));
        let tl::enums::PeerStories::Stories(p) = r.stories;
        let id = peer_chat_id(&p.peer);
        let Some(person) = people.into_iter().find(|x| x.id == id) else { return Ok(None) };
        let max_read = p.max_read_id.unwrap_or(0);
        let mut stories: Vec<Story> = p.stories.iter().filter_map(|s| story_of(s, max_read)).collect();
        stories.sort_by_key(|s| s.id);
        Ok((!stories.is_empty()).then(|| StoryPeer { unseen: stories.iter().any(|s| !s.seen), person, stories }))
    }

    /// Channels and groups you may post stories in.
    pub async fn story_targets(&self) -> Result<Vec<Person>> {
        let chats = match self.client.invoke(&tl::functions::stories::GetChatsToSend {}).await? {
            tl::enums::messages::Chats::Chats(c) => c.chats,
            tl::enums::messages::Chats::Slice(c) => c.chats,
        };
        self.remember(&[], &chats).await;
        Ok(chats.iter().filter_map(|c| self.person_from_chat(c)).collect())
    }

    pub async fn story_link(&self, chat_id: Option<i64>, story_id: i32) -> Result<String> {
        let peer = self.story_peer(chat_id).await?;
        let tl::enums::ExportedStoryLink::Link(l) = self.client.invoke(&tl::functions::stories::ExportStoryLink { peer, id: story_id }).await?;
        Ok(l.link)
    }

    /// Telegram's stealth mode (Premium): hides your views of the last five
    /// minutes and the next 25.
    pub async fn stealth_status(&self) -> Result<Stealth> {
        let mode = match self.client.invoke(&tl::functions::stories::GetAllStories { next: false, hidden: false, state: None }).await? {
            tl::enums::stories::AllStories::Stories(r) => r.stealth_mode,
            tl::enums::stories::AllStories::NotModified(r) => r.stealth_mode,
        };
        let tl::enums::StoriesStealthMode::Mode(m) = mode;
        Ok(Stealth { active_until: m.active_until_date.map(i64::from), cooldown_until: m.cooldown_until_date.map(i64::from) })
    }

    pub async fn activate_stealth(&self) -> Result<Stealth> {
        self.apply(&tl::functions::stories::ActivateStealthMode { past: true, future: true }).await?;
        self.stealth_status().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trip() {
        assert_eq!(unhex(&hex(&[0, 15, 255])), Some(vec![0, 15, 255]));
        assert!(unhex("").is_none() && unhex("0").is_none() && unhex("zz").is_none() && unhex("é").is_none());
    }

    fn user(id: i64) -> tl::enums::InputUser {
        tl::types::InputUser { user_id: id, access_hash: 1 }.into()
    }

    #[test]
    fn privacy_rules_per_audience() {
        use tl::enums::InputPrivacyRule as P;
        let r = privacy_rules(StoryAudience::Everybody, vec![], vec![user(5)]).unwrap();
        assert!(matches!(r.as_slice(), [P::InputPrivacyValueAllowAll, P::InputPrivacyValueDisallowUsers(d)] if d.users.len() == 1));
        let r = privacy_rules(StoryAudience::Contacts, vec![], vec![]).unwrap();
        assert!(matches!(r.as_slice(), [P::InputPrivacyValueAllowContacts]));
        // Close friends ignore exceptions.
        let r = privacy_rules(StoryAudience::CloseFriends, vec![], vec![user(5)]).unwrap();
        assert!(matches!(r.as_slice(), [P::InputPrivacyValueAllowCloseFriends]));
        let r = privacy_rules(StoryAudience::Selected, vec![user(1), user(2)], vec![]).unwrap();
        assert!(matches!(r.as_slice(), [P::InputPrivacyValueAllowUsers(a)] if a.users.len() == 2));
        assert!(privacy_rules(StoryAudience::Selected, vec![], vec![]).is_err());
        assert!(privacy_rules(StoryAudience::Everybody, vec![], (0..201).map(user).collect()).is_err());
    }

    #[test]
    fn video_and_period_limits() {
        let ok = VideoMeta { duration: 12.5, width: 720, height: 1280 };
        assert!(check_video(&ok).is_ok());
        assert!(check_video(&VideoMeta { duration: 60.3, ..ok }).is_ok());
        assert!(check_video(&VideoMeta { duration: 61.0, ..ok }).is_err());
        assert!(check_video(&VideoMeta { duration: f64::NAN, ..ok }).is_err());
        assert!(check_video(&VideoMeta { duration: 0.0, ..ok }).is_err());
        assert!(check_video(&VideoMeta { width: 0, ..ok }).is_err());
        assert_eq!(check_period(None).unwrap(), None);
        assert_eq!(check_period(Some(86_400)).unwrap(), None);
        assert_eq!(check_period(Some(21_600)).unwrap(), Some(21_600));
        assert!(check_period(Some(100)).is_err());
    }

    #[test]
    fn privacy_deserializes_from_ui() {
        let p: StoryPrivacy = serde_json::from_str(r#"{"audience":"selected","allow":[5,6]}"#).unwrap();
        assert_eq!((p.audience, p.allow.len(), p.except.len()), (StoryAudience::Selected, 2, 0));
        let s: NewStory = serde_json::from_str(r#"{"caption":"hi","privacy":{"audience":"close-friends"},"video":{"duration":3.0,"width":10,"height":20}}"#).unwrap();
        assert_eq!(s.privacy.audience, StoryAudience::CloseFriends);
        assert!(s.video.is_some() && !s.pinned);
    }
}
