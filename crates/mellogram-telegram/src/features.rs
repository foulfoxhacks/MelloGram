//! Features the official Telegram apps have that MelloGram adds here on the
//! documented MTProto methods: shared media, global search, contacts, new
//! groups and channels, polls, privacy and blocked users, stickers and GIFs,
//! invite links and forum topics. Behaviour was studied from Telegram's
//! clients; no client code was copied.

use grammers_client::session::types::PeerInfo;
use grammers_client::session::Session as _;
use grammers_client::tl;
use mellogram_core::model::PollInfo;
use mellogram_core::IncomingMessage;
use serde::{Deserialize, Serialize};

use crate::{convert, parity, presence_of, Presence, Result, Telegram, TgError};

/// Most documents kept for the sticker/GIF picker.
const MAX_DOCS: usize = 4000;

fn bad(msg: &str) -> TgError {
    TgError::Login(msg.into())
}

fn random_id() -> i64 {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    i64::from_le_bytes(b)
}

// ---- polls -------------------------------------------------------------------------

/// Results and your votes from a poll's raw results.
pub(crate) fn poll_results(poll: &tl::types::Poll, r: &tl::types::PollResults) -> PollInfo {
    let mut out = PollInfo::default();
    let Some(results) = &r.results else { return out };
    for (i, answer) in poll.answers.iter().enumerate() {
        let tl::enums::PollAnswer::Answer(a) = answer else { continue };
        let found = results.iter().find_map(|v| {
            let tl::enums::PollAnswerVoters::Voters(v) = v;
            (v.option == a.option).then_some(v)
        });
        out.results.push(found.and_then(|v| v.voters).unwrap_or(0));
        if found.is_some_and(|v| v.chosen) {
            out.chosen.push(i as u32);
        }
        if found.is_some_and(|v| v.correct) {
            out.correct = Some(i as u32);
        }
    }
    out
}

#[derive(Debug, Clone, Deserialize)]
pub struct NewPoll {
    pub question: String,
    pub options: Vec<String>,
    #[serde(default)]
    pub multiple: bool,
    #[serde(default)]
    pub anonymous: Option<bool>,
    /// Makes it a quiz with this right answer.
    #[serde(default)]
    pub correct: Option<usize>,
}

impl NewPoll {
    fn validate(&self) -> Result<()> {
        let q = self.question.trim();
        if q.is_empty() || q.chars().count() > 255 {
            return Err(bad("the question must be 1–255 characters"));
        }
        if !(2..=10).contains(&self.options.len()) {
            return Err(bad("a poll needs 2–10 options"));
        }
        if self.options.iter().any(|o| o.trim().is_empty() || o.chars().count() > 100) {
            return Err(bad("each option must be 1–100 characters"));
        }
        if self.correct.is_some_and(|c| c >= self.options.len()) {
            return Err(bad("the right answer must be one of the options"));
        }
        if self.correct.is_some() && self.multiple {
            return Err(bad("a quiz has exactly one right answer"));
        }
        Ok(())
    }
}

fn text(s: &str) -> tl::enums::TextWithEntities {
    tl::types::TextWithEntities { text: s.trim().to_owned(), entities: Vec::new() }.into()
}

// ---- people ------------------------------------------------------------------------

/// A person or chat found in contacts, search or the blocked list.
#[derive(Debug, Clone, Serialize)]
pub struct Person {
    /// Chat id (Bot API style), usable with every chat command.
    pub id: i64,
    pub name: String,
    pub username: Option<String>,
    pub kind: &'static str,
    pub photo: Option<String>,
    pub presence: Option<Presence>,
    pub bot: bool,
    pub phone: Option<String>,
}

impl Telegram {
    pub(crate) fn person_from_user(&self, u: &tl::types::User) -> Person {
        let photo = match &u.photo {
            Some(tl::enums::UserProfilePhoto::Photo(p)) => {
                self.photo_dcs.lock().unwrap().insert(p.photo_id, p.dc_id);
                Some(p.photo_id.to_string())
            }
            _ => None,
        };
        let name = format!("{} {}", u.first_name.as_deref().unwrap_or(""), u.last_name.as_deref().unwrap_or("")).trim().to_owned();
        Person {
            id: u.id,
            name: if name.is_empty() { "Deleted account".into() } else { name },
            username: u.username.clone(),
            kind: "user",
            photo,
            presence: u.status.as_ref().map(presence_of),
            bot: u.bot,
            phone: u.phone.clone().filter(|p| !p.is_empty()),
        }
    }

    pub(crate) fn person_from_chat(&self, c: &tl::enums::Chat) -> Option<Person> {
        let (id, title, username, kind, photo) = match c {
            tl::enums::Chat::Chat(c) => (-c.id, c.title.clone(), None, "group", chat_photo(&c.photo)),
            tl::enums::Chat::Channel(c) => (
                -1_000_000_000_000 - c.id,
                c.title.clone(),
                c.username.clone(),
                if c.broadcast { "channel" } else { "group" },
                chat_photo(&c.photo),
            ),
            _ => return None,
        };
        if let Some((pid, dc)) = photo {
            self.photo_dcs.lock().unwrap().insert(pid, dc);
        }
        Some(Person { id, name: title, username, kind, photo: photo.map(|(p, _)| p.to_string()), presence: None, bot: false, phone: None })
    }

    /// Remembers the access hashes of users and chats in a response, so they
    /// can be opened afterwards.
    pub(crate) async fn remember(&self, users: &[tl::enums::User], chats: &[tl::enums::Chat]) {
        let peers: Vec<PeerInfo> = users.iter().map(PeerInfo::from).chain(chats.iter().map(PeerInfo::from)).collect();
        if let Err(e) = self.session.cache_peers(peers).await {
            tracing::debug!("could not cache peers: {e}");
        }
    }

    pub(crate) fn people(&self, users: &[tl::enums::User]) -> Vec<Person> {
        users
            .iter()
            .filter_map(|u| match u {
                tl::enums::User::User(u) => Some(self.person_from_user(u)),
                _ => None,
            })
            .collect()
    }
}

fn chat_photo(p: &tl::enums::ChatPhoto) -> Option<(i64, i32)> {
    match p {
        tl::enums::ChatPhoto::Photo(p) => Some((p.photo_id, p.dc_id)),
        _ => None,
    }
}

// ---- shared media ------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SharedKind {
    Media,
    Files,
    Links,
    Voice,
    Music,
    Gifs,
}

impl SharedKind {
    fn filter(self) -> tl::enums::MessagesFilter {
        use tl::enums::MessagesFilter as F;
        match self {
            SharedKind::Media => F::InputMessagesFilterPhotoVideo,
            SharedKind::Files => F::InputMessagesFilterDocument,
            SharedKind::Links => F::InputMessagesFilterUrl,
            SharedKind::Voice => F::InputMessagesFilterRoundVoice,
            SharedKind::Music => F::InputMessagesFilterMusic,
            SharedKind::Gifs => F::InputMessagesFilterGif,
        }
    }
}

/// Global search results: chats and people by name, and messages by text.
#[derive(Debug, Clone, Serialize)]
pub struct GlobalResults {
    pub chats: Vec<Person>,
    pub messages: Vec<IncomingMessage>,
}

// ---- privacy -----------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PrivacyKey {
    LastSeen,
    ProfilePhoto,
    PhoneNumber,
    Forwards,
    Calls,
    GroupInvites,
    VoiceMessages,
    Bio,
    Birthday,
}

impl PrivacyKey {
    pub const ALL: [PrivacyKey; 9] = [
        PrivacyKey::LastSeen,
        PrivacyKey::ProfilePhoto,
        PrivacyKey::PhoneNumber,
        PrivacyKey::Forwards,
        PrivacyKey::Calls,
        PrivacyKey::GroupInvites,
        PrivacyKey::VoiceMessages,
        PrivacyKey::Bio,
        PrivacyKey::Birthday,
    ];

    fn tl(self) -> tl::enums::InputPrivacyKey {
        use tl::enums::InputPrivacyKey as K;
        match self {
            PrivacyKey::LastSeen => K::StatusTimestamp,
            PrivacyKey::ProfilePhoto => K::ProfilePhoto,
            PrivacyKey::PhoneNumber => K::PhoneNumber,
            PrivacyKey::Forwards => K::Forwards,
            PrivacyKey::Calls => K::PhoneCall,
            PrivacyKey::GroupInvites => K::ChatInvite,
            PrivacyKey::VoiceMessages => K::VoiceMessages,
            PrivacyKey::Bio => K::About,
            PrivacyKey::Birthday => K::Birthday,
        }
    }
}

/// Who may see or do something. Exceptions for specific people are kept
/// as they are when the level changes.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PrivacyLevel {
    Everybody,
    Contacts,
    Nobody,
}

#[derive(Debug, Clone, Serialize)]
pub struct PrivacySetting {
    pub key: PrivacyKey,
    pub level: PrivacyLevel,
    /// People always allowed / never allowed, beyond the level.
    pub allowed: usize,
    pub disallowed: usize,
}

fn level_of(rules: &[tl::enums::PrivacyRule]) -> PrivacyLevel {
    use tl::enums::PrivacyRule as R;
    if rules.iter().any(|r| matches!(r, R::PrivacyValueAllowAll)) {
        PrivacyLevel::Everybody
    } else if rules.iter().any(|r| matches!(r, R::PrivacyValueAllowContacts)) {
        PrivacyLevel::Contacts
    } else {
        PrivacyLevel::Nobody
    }
}

/// The input rules for `level`, keeping the per-person exceptions.
fn rules_for(level: PrivacyLevel, current: &[tl::enums::PrivacyRule], users: &[tl::enums::User]) -> Vec<tl::enums::InputPrivacyRule> {
    use tl::enums::{InputPrivacyRule as I, PrivacyRule as R};
    let input_user = |id: i64| {
        users.iter().find_map(|u| match u {
            tl::enums::User::User(u) if u.id == id => {
                Some(tl::enums::InputUser::User(tl::types::InputUser { user_id: u.id, access_hash: u.access_hash.unwrap_or(0) }))
            }
            _ => None,
        })
    };
    let mut out = Vec::new();
    for r in current {
        match r {
            R::PrivacyValueAllowUsers(x) if level != PrivacyLevel::Everybody => {
                out.push(I::InputPrivacyValueAllowUsers(tl::types::InputPrivacyValueAllowUsers { users: x.users.iter().filter_map(|&id| input_user(id)).collect() }));
            }
            R::PrivacyValueDisallowUsers(x) if level != PrivacyLevel::Nobody => {
                out.push(I::InputPrivacyValueDisallowUsers(tl::types::InputPrivacyValueDisallowUsers { users: x.users.iter().filter_map(|&id| input_user(id)).collect() }));
            }
            R::PrivacyValueAllowChatParticipants(x) if level != PrivacyLevel::Everybody => {
                out.push(I::InputPrivacyValueAllowChatParticipants(tl::types::InputPrivacyValueAllowChatParticipants { chats: x.chats.clone() }));
            }
            R::PrivacyValueDisallowChatParticipants(x) if level != PrivacyLevel::Nobody => {
                out.push(I::InputPrivacyValueDisallowChatParticipants(tl::types::InputPrivacyValueDisallowChatParticipants { chats: x.chats.clone() }));
            }
            _ => {}
        }
    }
    out.push(match level {
        PrivacyLevel::Everybody => I::InputPrivacyValueAllowAll,
        PrivacyLevel::Contacts => I::InputPrivacyValueAllowContacts,
        PrivacyLevel::Nobody => I::InputPrivacyValueDisallowAll,
    });
    out
}

fn count_users(rules: &[tl::enums::PrivacyRule], allow: bool) -> usize {
    use tl::enums::PrivacyRule as R;
    rules
        .iter()
        .map(|r| match (r, allow) {
            (R::PrivacyValueAllowUsers(x), true) => x.users.len(),
            (R::PrivacyValueDisallowUsers(x), false) => x.users.len(),
            (R::PrivacyValueAllowChatParticipants(x), true) => x.chats.len(),
            (R::PrivacyValueDisallowChatParticipants(x), false) => x.chats.len(),
            _ => 0,
        })
        .sum()
}

// ---- stickers and GIFs -------------------------------------------------------------

/// One sticker or GIF in the picker. `id` is the document id as a string.
#[derive(Debug, Clone, Serialize)]
pub struct PickerItem {
    pub id: String,
    /// "sticker" | "animated-sticker" | "video-sticker" | "gif"
    pub kind: &'static str,
    pub emoji: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub mime: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct StickerSetView {
    pub id: String,
    pub title: String,
    pub items: Vec<PickerItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StickerCatalog {
    pub recent: Vec<PickerItem>,
    pub sets: Vec<StickerSetView>,
}

fn picker_item(d: &tl::types::Document) -> PickerItem {
    use tl::enums::DocumentAttribute as A;
    let mut emoji = None;
    let (mut width, mut height) = (None, None);
    let mut sticker = false;
    let mut animated = false;
    for a in &d.attributes {
        match a {
            A::Sticker(s) => {
                sticker = true;
                emoji = Some(s.alt.clone()).filter(|e| !e.is_empty());
            }
            A::ImageSize(s) => {
                width = Some(s.w);
                height = Some(s.h);
            }
            A::Video(v) => {
                width = width.or(Some(v.w));
                height = height.or(Some(v.h));
            }
            A::Animated => animated = true,
            _ => {}
        }
    }
    let kind = if sticker {
        match d.mime_type.as_str() {
            "application/x-tgsticker" => "animated-sticker",
            "video/webm" => "video-sticker",
            _ => "sticker",
        }
    } else if animated || d.mime_type == "video/mp4" || d.mime_type == "image/gif" {
        "gif"
    } else {
        "sticker"
    };
    PickerItem { id: d.id.to_string(), kind, emoji, width, height, mime: d.mime_type.clone() }
}

/// Which file of a picker document to download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocPart {
    Full,
    Thumbnail,
}

// ---- forum topics ------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct ForumTopic {
    pub id: i32,
    pub title: String,
    pub color: i32,
    pub unread: i32,
    pub pinned: bool,
    pub closed: bool,
    pub top_message: i32,
}

#[derive(Debug, Clone, Serialize)]
pub struct InviteLink {
    pub link: String,
    pub usage: Option<i32>,
    pub expires: Option<i64>,
}

pub(crate) fn message_id(m: &tl::enums::Message) -> i32 {
    match m {
        tl::enums::Message::Message(m) => m.id,
        tl::enums::Message::Service(m) => m.id,
        tl::enums::Message::Empty(m) => m.id,
    }
}

// ---- the calls ---------------------------------------------------------------------

impl Telegram {
    /// Photos/videos, files, links, voice, music or GIFs shared in a chat,
    /// newest first. Pass the oldest id you have as `before` for the next page.
    pub async fn shared_media(&self, chat_id: i64, kind: SharedKind, before: Option<i32>, limit: usize) -> Result<Vec<IncomingMessage>> {
        let peer = self.peer_ref(chat_id).await?;
        let mut iter = self.client.search_messages(peer).filter(kind.filter());
        if let Some(id) = before {
            iter = iter.offset_id(id);
        }
        let mut out = Vec::new();
        while out.len() < limit.clamp(1, 100) {
            let Some(m) = iter.next().await? else { break };
            out.push(convert(&m));
        }
        Ok(out)
    }

    /// Searches your chats and public chats and people by name
    /// (`contacts.search`), and messages in all your chats by text.
    pub async fn search_global(&self, query: &str, limit: usize) -> Result<GlobalResults> {
        let q: String = query.trim().chars().take(128).collect();
        if q.chars().count() < 2 {
            return Ok(GlobalResults { chats: Vec::new(), messages: Vec::new() });
        }
        let tl::enums::contacts::Found::Found(found) = self.client.invoke(&tl::functions::contacts::Search { broadcasts: false, bots: false, q: q.clone(), limit: 20 }).await?;
        self.remember(&found.users, &found.chats).await;
        let mut chats = Vec::new();
        for peer in found.my_results.iter().chain(found.results.iter()) {
            let person = match peer {
                tl::enums::Peer::User(p) => found.users.iter().find_map(|u| match u {
                    tl::enums::User::User(u) if u.id == p.user_id => Some(self.person_from_user(u)),
                    _ => None,
                }),
                tl::enums::Peer::Chat(p) => found.chats.iter().find(|c| matches!(c, tl::enums::Chat::Chat(c) if c.id == p.chat_id)).and_then(|c| self.person_from_chat(c)),
                tl::enums::Peer::Channel(p) => found.chats.iter().find(|c| matches!(c, tl::enums::Chat::Channel(c) if c.id == p.channel_id)).and_then(|c| self.person_from_chat(c)),
            };
            if let Some(p) = person.filter(|p| !chats.iter().any(|c: &Person| c.id == p.id)) {
                chats.push(p);
            }
        }
        let mut iter = self.client.search_all_messages().query(&q);
        let mut messages = Vec::new();
        while messages.len() < limit.clamp(1, 50) {
            let Some(m) = iter.next().await? else { break };
            let mut msg = convert(&m);
            if msg.display_name.is_none() {
                msg.display_name = m.peer().and_then(|p| p.name()).map(str::to_owned);
            }
            messages.push(msg);
        }
        Ok(GlobalResults { chats, messages })
    }

    /// Your Telegram contacts, sorted by name.
    pub async fn contacts(&self) -> Result<Vec<Person>> {
        let list = match self.client.invoke(&tl::functions::contacts::GetContacts { hash: 0 }).await? {
            tl::enums::contacts::Contacts::Contacts(c) => c,
            tl::enums::contacts::Contacts::NotModified => return Ok(Vec::new()),
        };
        self.remember(&list.users, &[]).await;
        let mut out = self.people(&list.users);
        out.sort_by_key(|p| p.name.to_lowercase());
        Ok(out)
    }

    /// Creates a group (with the given members) or a channel; returns its chat id.
    pub async fn create_chat(&self, title: &str, about: &str, channel: bool, members: &[i64]) -> Result<i64> {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 128 {
            return Err(bad("the name must be 1–128 characters"));
        }
        let about: String = about.trim().chars().take(255).collect();
        let updates = self
            .client
            .invoke(&tl::functions::channels::CreateChannel {
                broadcast: channel,
                megagroup: !channel,
                for_import: false,
                forum: false,
                title: title.to_owned(),
                about,
                geo_point: None,
                address: None,
                ttl_period: None,
            })
            .await?;
        let chats = match &updates {
            tl::enums::Updates::Updates(u) => u.chats.clone(),
            tl::enums::Updates::Combined(u) => u.chats.clone(),
            _ => Vec::new(),
        };
        self.remember(&[], &chats).await;
        let Some(tl::enums::Chat::Channel(created)) = chats.iter().find(|c| matches!(c, tl::enums::Chat::Channel(_))) else {
            return Err(bad("Telegram did not return the new chat"));
        };
        let id = -1_000_000_000_000 - created.id;
        if !members.is_empty() {
            let mut users = Vec::new();
            for m in members.iter().take(200) {
                if let Ok(peer) = self.peer_ref(*m).await {
                    if let tl::enums::InputPeer::User(u) = tl::enums::InputPeer::from(peer) {
                        users.push(tl::enums::InputUser::User(tl::types::InputUser { user_id: u.user_id, access_hash: u.access_hash }));
                    }
                }
            }
            if !users.is_empty() {
                let channel = tl::enums::InputChannel::Channel(tl::types::InputChannel { channel_id: created.id, access_hash: created.access_hash.unwrap_or(0) });
                self.client.invoke(&tl::functions::channels::InviteToChannel { channel, users }).await?;
            }
        }
        Ok(id)
    }

    /// Votes in a poll (`options` are option indices; empty retracts your vote).
    pub async fn vote(&self, chat_id: i64, message_id: i32, options: &[usize]) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let msgs = self.client.get_messages_by_id(peer, &[message_id]).await?;
        let Some(Some(msg)) = msgs.into_iter().next() else { return Err(bad("the poll was not found")) };
        let Some(grammers_client::media::Media::Poll(poll)) = msg.media() else { return Err(bad("that message is not a poll")) };
        if poll.raw.closed {
            return Err(bad("the poll is closed"));
        }
        if options.len() > 1 && !poll.raw.multiple_choice {
            return Err(bad("this poll allows one answer"));
        }
        let mut chosen = Vec::new();
        for &i in options.iter().take(10) {
            match poll.raw.answers.get(i) {
                Some(tl::enums::PollAnswer::Answer(a)) => chosen.push(a.option.clone()),
                _ => return Err(bad("no such option")),
            }
        }
        self.client.invoke(&tl::functions::messages::SendVote { peer: peer.into(), msg_id: message_id, options: chosen }).await?;
        Ok(())
    }

    async fn send_media(&self, chat_id: i64, media: tl::enums::InputMedia, reply_to: Option<i32>, silent: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client
            .invoke(&tl::functions::messages::SendMedia {
                silent,
                background: false,
                clear_draft: false,
                noforwards: false,
                update_stickersets_order: false,
                invert_media: false,
                allow_paid_floodskip: false,
                peer: peer.into(),
                reply_to: reply_to.map(|id| {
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
                }),
                media,
                message: String::new(),
                random_id: random_id(),
                reply_markup: None,
                entities: None,
                schedule_date: None,
                schedule_repeat_period: None,
                send_as: None,
                quick_reply_shortcut: None,
                effect: None,
                allow_paid_stars: None,
                suggested_post: None,
            })
            .await?;
        Ok(())
    }

    /// Sends a poll or quiz.
    pub async fn send_poll(&self, chat_id: i64, poll: &NewPoll) -> Result<()> {
        poll.validate()?;
        let answers = poll
            .options
            .iter()
            .enumerate()
            .map(|(i, o)| tl::enums::PollAnswer::Answer(tl::types::PollAnswer { text: text(o), option: vec![i as u8], media: None, added_by: None, date: None }))
            .collect();
        let raw = tl::types::Poll {
            id: random_id(),
            closed: false,
            public_voters: poll.anonymous == Some(false),
            multiple_choice: poll.multiple,
            quiz: poll.correct.is_some(),
            open_answers: false,
            revoting_disabled: false,
            shuffle_answers: false,
            hide_results_until_close: false,
            creator: false,
            subscribers_only: false,
            question: text(&poll.question),
            answers,
            close_period: None,
            close_date: None,
            countries_iso2: None,
            hash: 0,
        };
        let media = tl::enums::InputMedia::Poll(Box::new(tl::types::InputMediaPoll {
            poll: raw.into(),
            correct_answers: poll.correct.map(|c| vec![c as i32]),
            attached_media: None,
            solution: None,
            solution_entities: None,
            solution_media: None,
        }));
        self.send_media(chat_id, media, None, false).await
    }

    /// Every privacy setting, as a level plus how many exceptions it has.
    pub async fn privacy(&self) -> Result<Vec<PrivacySetting>> {
        let mut out = Vec::new();
        for key in PrivacyKey::ALL {
            let tl::enums::account::PrivacyRules::Rules(r) = self.client.invoke(&tl::functions::account::GetPrivacy { key: key.tl() }).await?;
            out.push(PrivacySetting { key, level: level_of(&r.rules), allowed: count_users(&r.rules, true), disallowed: count_users(&r.rules, false) });
        }
        Ok(out)
    }

    pub async fn set_privacy(&self, key: PrivacyKey, level: PrivacyLevel) -> Result<PrivacySetting> {
        let tl::enums::account::PrivacyRules::Rules(current) = self.client.invoke(&tl::functions::account::GetPrivacy { key: key.tl() }).await?;
        let rules = rules_for(level, &current.rules, &current.users);
        let tl::enums::account::PrivacyRules::Rules(r) = self.client.invoke(&tl::functions::account::SetPrivacy { key: key.tl(), rules }).await?;
        Ok(PrivacySetting { key, level: level_of(&r.rules), allowed: count_users(&r.rules, true), disallowed: count_users(&r.rules, false) })
    }

    /// People and chats you blocked (first 200).
    pub async fn blocked(&self) -> Result<Vec<Person>> {
        let (blocked, users, chats) = match self.client.invoke(&tl::functions::contacts::GetBlocked { my_stories_from: false, offset: 0, limit: 200 }).await? {
            tl::enums::contacts::Blocked::Blocked(b) => (b.blocked, b.users, b.chats),
            tl::enums::contacts::Blocked::Slice(b) => (b.blocked, b.users, b.chats),
        };
        self.remember(&users, &chats).await;
        let mut out = Vec::new();
        for tl::enums::PeerBlocked::Blocked(b) in &blocked {
            let p = match &b.peer_id {
                tl::enums::Peer::User(p) => users.iter().find_map(|u| match u {
                    tl::enums::User::User(u) if u.id == p.user_id => Some(self.person_from_user(u)),
                    _ => None,
                }),
                tl::enums::Peer::Channel(p) => chats.iter().find(|c| matches!(c, tl::enums::Chat::Channel(c) if c.id == p.channel_id)).and_then(|c| self.person_from_chat(c)),
                tl::enums::Peer::Chat(_) => None,
            };
            out.extend(p);
        }
        Ok(out)
    }

    pub async fn set_blocked(&self, chat_id: i64, blocked: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        if blocked {
            self.client.invoke(&tl::functions::contacts::Block { my_stories_from: false, id: peer.into() }).await?;
        } else {
            self.client.invoke(&tl::functions::contacts::Unblock { my_stories_from: false, id: peer.into() }).await?;
        }
        Ok(())
    }

    fn keep_docs(&self, docs: impl IntoIterator<Item = tl::types::Document>) -> Vec<PickerItem> {
        let mut map = self.docs.lock().unwrap();
        if map.len() > MAX_DOCS {
            map.clear();
        }
        docs.into_iter()
            .map(|d| {
                let item = picker_item(&d);
                map.insert(d.id, d);
                item
            })
            .collect()
    }

    fn docs_of(list: Vec<tl::enums::Document>) -> impl Iterator<Item = tl::types::Document> {
        list.into_iter().filter_map(|d| match d {
            tl::enums::Document::Document(d) => Some(d),
            _ => None,
        })
    }

    /// Recently used stickers and your installed sticker sets (up to `max_sets`).
    pub async fn stickers(&self, max_sets: usize) -> Result<StickerCatalog> {
        let recent = match self.client.invoke(&tl::functions::messages::GetRecentStickers { attached: false, hash: 0 }).await? {
            tl::enums::messages::RecentStickers::Stickers(r) => self.keep_docs(Self::docs_of(r.stickers).take(40)),
            tl::enums::messages::RecentStickers::NotModified => Vec::new(),
        };
        let sets = match self.client.invoke(&tl::functions::messages::GetAllStickers { hash: 0 }).await? {
            tl::enums::messages::AllStickers::Stickers(a) => a.sets,
            tl::enums::messages::AllStickers::NotModified => Vec::new(),
        };
        let mut out = Vec::new();
        for tl::enums::StickerSet::Set(set) in sets.into_iter().filter(|tl::enums::StickerSet::Set(s)| !s.archived).take(max_sets.clamp(1, 60)) {
            let input = tl::enums::InputStickerSet::Id(tl::types::InputStickerSetId { id: set.id, access_hash: set.access_hash });
            match self.client.invoke(&tl::functions::messages::GetStickerSet { stickerset: input, hash: 0 }).await {
                Ok(tl::enums::messages::StickerSet::Set(full)) => {
                    out.push(StickerSetView { id: set.id.to_string(), title: set.title.clone(), items: self.keep_docs(Self::docs_of(full.documents).take(120)) });
                }
                Ok(_) => {}
                Err(e) => tracing::debug!("sticker set {}: {e}", set.short_name),
            }
        }
        Ok(StickerCatalog { recent, sets: out })
    }

    /// Your saved GIFs.
    pub async fn saved_gifs(&self) -> Result<Vec<PickerItem>> {
        Ok(match self.client.invoke(&tl::functions::messages::GetSavedGifs { hash: 0 }).await? {
            tl::enums::messages::SavedGifs::Gifs(g) => self.keep_docs(Self::docs_of(g.gifs).take(200)),
            tl::enums::messages::SavedGifs::NotModified => Vec::new(),
        })
    }

    fn picker_doc(&self, doc_id: i64) -> Result<tl::types::Document> {
        self.docs.lock().unwrap().get(&doc_id).cloned().ok_or_else(|| bad("open the picker again to refresh stickers"))
    }

    /// Sends a sticker or GIF from the picker.
    pub async fn send_picker_item(&self, chat_id: i64, doc_id: i64, reply_to: Option<i32>, silent: bool) -> Result<()> {
        let d = self.picker_doc(doc_id)?;
        let media = tl::enums::InputMedia::Document(tl::types::InputMediaDocument {
            spoiler: false,
            id: tl::enums::InputDocument::Document(tl::types::InputDocument { id: d.id, access_hash: d.access_hash, file_reference: d.file_reference.clone() }),
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
            query: None,
        });
        self.send_media(chat_id, media, reply_to, silent).await
    }

    /// Downloads a picker document (or its thumbnail) to `dest`.
    pub async fn download_picker_item(&self, doc_id: i64, part: DocPart, dest: &std::path::Path, max_bytes: u64) -> Result<bool> {
        let d = self.picker_doc(doc_id)?;
        if part == DocPart::Full && d.size as u64 > max_bytes {
            return Ok(false);
        }
        let doc = grammers_client::media::Document::from_raw_media(tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: false,
            round: false,
            voice: false,
            document: Some(tl::enums::Document::Document(d)),
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
        });
        let tmp = dest.with_extension("part");
        match part {
            DocPart::Full => self.client.download_media(&doc, &tmp).await?,
            DocPart::Thumbnail => {
                let Some(thumb) = doc.thumbs().into_iter().filter(|t| t.size() <= 256 * 1024).max_by_key(|t| t.size()) else { return Ok(false) };
                self.client.download_media(&thumb, &tmp).await?
            }
        }
        let len = tokio::fs::metadata(&tmp).await.map(|m| m.len()).unwrap_or(0);
        if len == 0 || len > max_bytes {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Ok(false);
        }
        tokio::fs::rename(&tmp, dest).await?;
        Ok(true)
    }

    /// The chat's primary invite link (creates one if needed; admins only).
    pub async fn invite_link(&self, chat_id: i64) -> Result<InviteLink> {
        let peer = self.peer_ref(chat_id).await?;
        let invite = self
            .client
            .invoke(&tl::functions::messages::ExportChatInvite {
                legacy_revoke_permanent: false,
                request_needed: false,
                peer: peer.into(),
                expire_date: None,
                usage_limit: None,
                title: None,
                subscription_pricing: None,
            })
            .await?;
        match invite {
            tl::enums::ExportedChatInvite::ChatInviteExported(i) => Ok(InviteLink { link: i.link, usage: i.usage, expires: i.expire_date.map(i64::from) }),
            _ => Err(bad("Telegram returned no invite link")),
        }
    }

    /// Topics of a forum group, pinned first.
    pub async fn forum_topics(&self, chat_id: i64) -> Result<Vec<ForumTopic>> {
        let peer = self.peer_ref(chat_id).await?;
        let tl::enums::messages::ForumTopics::Topics(list) = self
            .client
            .invoke(&tl::functions::messages::GetForumTopics { peer: peer.into(), q: None, offset_date: 0, offset_id: 0, offset_topic: 0, limit: 100 })
            .await?;
        let mut out: Vec<ForumTopic> = list
            .topics
            .into_iter()
            .filter_map(|t| match t {
                tl::enums::ForumTopic::Topic(t) => Some(ForumTopic { id: t.id, title: t.title, color: t.icon_color, unread: t.unread_count, pinned: t.pinned, closed: t.closed, top_message: t.top_message }),
                _ => None,
            })
            .collect();
        out.sort_by(|a, b| b.pinned.cmp(&a.pinned).then(b.top_message.cmp(&a.top_message)));
        Ok(out)
    }

    /// Newest-first page of one forum topic.
    pub async fn topic_history(&self, chat_id: i64, topic_id: i32, before: Option<i32>, limit: usize) -> Result<Vec<IncomingMessage>> {
        let peer = self.peer_ref(chat_id).await?;
        let ids: Vec<i32> = match self
            .client
            .invoke(&tl::functions::messages::GetReplies {
                peer: peer.into(),
                msg_id: topic_id,
                offset_id: before.unwrap_or(0),
                offset_date: 0,
                add_offset: 0,
                limit: limit.clamp(1, 100) as i32,
                max_id: 0,
                min_id: 0,
                hash: 0,
            })
            .await?
        {
            tl::enums::messages::Messages::ChannelMessages(r) => {
                self.remember(&r.users, &r.chats).await;
                r.messages.iter().map(message_id).collect()
            }
            tl::enums::messages::Messages::Messages(r) => r.messages.iter().map(message_id).collect(),
            tl::enums::messages::Messages::Slice(r) => r.messages.iter().map(message_id).collect(),
            tl::enums::messages::Messages::NotModified(_) => Vec::new(),
        };
        // Re-read by id so grammers resolves senders and media as for any history.
        let mut out: Vec<IncomingMessage> =
            self.client.get_messages_by_id(peer, &ids).await?.into_iter().flatten().map(|m| convert(&m)).collect();
        out.sort_by_key(|m| m.id);
        Ok(out)
    }

    /// The chat id behind a public @username, or None when nobody has it.
    /// Resolving also caches the peer, so its messages can be read by id.
    pub async fn resolve_chat(&self, username: &str) -> Result<Option<i64>> {
        Ok(self.client.resolve_username(username).await?.map(|p| p.id().bot_api_dialog_id_unchecked()))
    }

    /// One message by id (for example the pinned message), if it still exists.
    pub async fn message(&self, chat_id: i64, message_id: i32) -> Result<Option<IncomingMessage>> {
        let peer = self.peer_ref(chat_id).await?;
        Ok(self.client.get_messages_by_id(peer, &[message_id]).await?.into_iter().flatten().next().map(|m| convert(&m)))
    }

    /// Sends text into a forum topic.
    pub async fn send_to_topic(&self, chat_id: i64, topic_id: i32, text: &str) -> Result<()> {
        let text = text.trim();
        if text.is_empty() {
            return Ok(());
        }
        let (plain, entities) = mellogram_core::format::parse(text);
        let peer = self.peer_ref(chat_id).await?;
        self.client
            .invoke(&tl::functions::messages::SendMessage {
                no_webpage: false,
                silent: false,
                background: false,
                clear_draft: true,
                noforwards: false,
                update_stickersets_order: false,
                invert_media: false,
                allow_paid_floodskip: false,
                peer: peer.into(),
                reply_to: Some(tl::enums::InputReplyTo::Message(tl::types::InputReplyToMessage {
                    reply_to_msg_id: topic_id,
                    top_msg_id: Some(topic_id),
                    reply_to_peer_id: None,
                    quote_text: None,
                    quote_entities: None,
                    quote_offset: None,
                    monoforum_peer_id: None,
                    todo_item_id: None,
                    poll_option: None,
                    quote_rich: None,
                })),
                message: plain,
                rich_message: None,
                random_id: random_id(),
                reply_markup: None,
                entities: Some(parity::entities_to_tl(&entities)).filter(|e| !e.is_empty()),
                schedule_date: None,
                schedule_repeat_period: None,
                send_as: None,
                quick_reply_shortcut: None,
                effect: None,
                allow_paid_stars: None,
                suggested_post: None,
            })
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn poll(q: &str, opts: &[&str]) -> NewPoll {
        NewPoll { question: q.into(), options: opts.iter().map(|s| s.to_string()).collect(), multiple: false, anonymous: None, correct: None }
    }

    #[test]
    fn poll_validation() {
        assert!(poll("Lunch?", &["Pizza", "Sushi"]).validate().is_ok());
        assert!(poll("", &["a", "b"]).validate().is_err());
        assert!(poll("q", &["a"]).validate().is_err());
        assert!(poll("q", &["a", " "]).validate().is_err());
        let mut quiz = poll("q", &["a", "b"]);
        quiz.correct = Some(2);
        assert!(quiz.validate().is_err());
        quiz.correct = Some(1);
        assert!(quiz.validate().is_ok());
        quiz.multiple = true;
        assert!(quiz.validate().is_err());
    }

    #[test]
    fn privacy_levels_keep_exceptions() {
        use tl::enums::{InputPrivacyRule as I, PrivacyRule as R};
        let current = vec![
            R::PrivacyValueAllowContacts,
            R::PrivacyValueDisallowUsers(tl::types::PrivacyValueDisallowUsers { users: vec![7] }),
            R::PrivacyValueAllowUsers(tl::types::PrivacyValueAllowUsers { users: vec![8] }),
        ];
        assert_eq!(level_of(&current), PrivacyLevel::Contacts);
        assert_eq!((count_users(&current, true), count_users(&current, false)), (1, 1));
        // Everybody: the "always allow" list is meaningless and dropped; "never" kept.
        let r = rules_for(PrivacyLevel::Everybody, &current, &[]);
        assert!(matches!(r.last(), Some(I::InputPrivacyValueAllowAll)));
        assert!(r.iter().any(|x| matches!(x, I::InputPrivacyValueDisallowUsers(_))));
        assert!(!r.iter().any(|x| matches!(x, I::InputPrivacyValueAllowUsers(_))));
        // Nobody: the reverse.
        let r = rules_for(PrivacyLevel::Nobody, &current, &[]);
        assert!(matches!(r.last(), Some(I::InputPrivacyValueDisallowAll)));
        assert!(r.iter().any(|x| matches!(x, I::InputPrivacyValueAllowUsers(_))));
        assert!(!r.iter().any(|x| matches!(x, I::InputPrivacyValueDisallowUsers(_))));
        assert_eq!(level_of(&[]), PrivacyLevel::Nobody);
    }

    #[test]
    fn picker_kinds() {
        let mut d = tl::types::Document {
            id: 5,
            access_hash: 0,
            file_reference: Vec::new(),
            date: 0,
            mime_type: "application/x-tgsticker".into(),
            size: 10,
            thumbs: None,
            video_thumbs: None,
            dc_id: 2,
            attributes: vec![tl::enums::DocumentAttribute::Sticker(tl::types::DocumentAttributeSticker {
                mask: false,
                alt: "😀".into(),
                stickerset: tl::enums::InputStickerSet::Empty,
                mask_coords: None,
            })],
        };
        let item = picker_item(&d);
        assert_eq!((item.kind, item.emoji.as_deref(), item.id.as_str()), ("animated-sticker", Some("😀"), "5"));
        d.mime_type = "video/mp4".into();
        d.attributes = vec![tl::enums::DocumentAttribute::Animated];
        assert_eq!(picker_item(&d).kind, "gif");
    }
}
