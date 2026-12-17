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
}

fn story_of(item: &tl::enums::StoryItem, max_read: i32) -> Option<Story> {
    let tl::enums::StoryItem::Item(s) = item else { return None };
    let (kind, mime) = match &s.media {
        tl::enums::MessageMedia::Photo(_) => ("photo", Some("image/jpeg".to_owned())),
        tl::enums::MessageMedia::Document(d) => match &d.document {
            Some(tl::enums::Document::Document(d)) => ("video", Some(d.mime_type.clone())),
            _ => ("unsupported", None),
        },
        _ => ("unsupported", None),
    };
    Some(Story {
        id: s.id,
        date: i64::from(s.date),
        expires: i64::from(s.expire_date),
        text: s.caption.clone().unwrap_or_default(),
        entities: s.entities.as_deref().map(parity::entities_from_tl).unwrap_or_default(),
        kind,
        mime,
        views: s.views.as_ref().map(|tl::enums::StoryViews::Views(v)| v.views_count),
        reaction: match &s.sent_reaction {
            Some(tl::enums::Reaction::Emoji(e)) => Some(e.emoticon.clone()),
            _ => None,
        },
        out: s.out,
        seen: s.id <= max_read,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StoryAudience {
    Everybody,
    Contacts,
    CloseFriends,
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
        use tl::enums::InputPrivacyRule as P;
        let (caption, entities) = parse(&bounded(caption, 2048, "the caption")?);
        // Fails with the server's reason when the account may not post now.
        self.client.invoke(&tl::functions::stories::CanSendStory { peer: tl::enums::InputPeer::PeerSelf }).await?;
        let file = self.upload_path(path, "story.jpg").await?;
        self.apply(&tl::functions::stories::SendStory {
            pinned: false,
            noforwards: false,
            fwd_modified: false,
            peer: tl::enums::InputPeer::PeerSelf,
            media: tl::types::InputMediaUploadedPhoto { spoiler: false, live_photo: false, file, stickers: None, ttl_seconds: None, video: None }.into(),
            media_areas: None,
            caption: Some(caption).filter(|c| !c.is_empty()),
            entities,
            privacy_rules: vec![match audience {
                StoryAudience::Everybody => P::InputPrivacyValueAllowAll,
                StoryAudience::Contacts => P::InputPrivacyValueAllowContacts,
                StoryAudience::CloseFriends => P::InputPrivacyValueAllowCloseFriends,
            }],
            random_id: random_id(),
            period: None,
            fwd_from_id: None,
            fwd_from_story: None,
            albums: None,
            music: None,
        })
        .await?;
        Ok(())
    }

    pub async fn delete_story(&self, story_id: i32) -> Result<()> {
        self.client.invoke(&tl::functions::stories::DeleteStories { peer: tl::enums::InputPeer::PeerSelf, id: vec![story_id] }).await?;
        Ok(())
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
}
