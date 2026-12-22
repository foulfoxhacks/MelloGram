//! Message and chat actions that Telegram's official clients offer
//! (Desktop: history/view, dialogs, settings_active_sessions; Android:
//! ChatActivity, SessionsActivity…), implemented here on the documented MTProto
//! methods. Behaviour was studied, no client code was copied.

use grammers_client::tl;
use mellogram_core::format::{EntityKind, TextEntity};
use mellogram_core::model::ReactionCount;
use mellogram_core::IncomingMessage;
use serde::Serialize;

use crate::{convert, Result, Telegram, TgError};

// ---- entities ---------------------------------------------------------------------

pub fn entities_from_tl(list: &[tl::enums::MessageEntity]) -> Vec<TextEntity> {
    use tl::enums::MessageEntity as E;
    let mut out = Vec::new();
    for e in list.iter().take(200) {
        let (kind, offset, length, extra) = match e {
            E::Bold(x) => (EntityKind::Bold, x.offset, x.length, None),
            E::Italic(x) => (EntityKind::Italic, x.offset, x.length, None),
            E::Underline(x) => (EntityKind::Underline, x.offset, x.length, None),
            E::Strike(x) => (EntityKind::Strike, x.offset, x.length, None),
            E::Spoiler(x) => (EntityKind::Spoiler, x.offset, x.length, None),
            E::Code(x) => (EntityKind::Code, x.offset, x.length, None),
            E::Pre(x) => (EntityKind::Pre, x.offset, x.length, Some(x.language.clone()).filter(|l| !l.is_empty())),
            E::TextUrl(x) => (EntityKind::TextUrl, x.offset, x.length, Some(x.url.clone())),
            E::Url(x) => (EntityKind::Url, x.offset, x.length, None),
            E::Mention(x) => (EntityKind::Mention, x.offset, x.length, None),
            E::MentionName(x) => (EntityKind::MentionName, x.offset, x.length, Some(x.user_id.to_string())),
            E::Hashtag(x) => (EntityKind::Hashtag, x.offset, x.length, None),
            E::Cashtag(x) => (EntityKind::Cashtag, x.offset, x.length, None),
            E::BotCommand(x) => (EntityKind::BotCommand, x.offset, x.length, None),
            E::Email(x) => (EntityKind::Email, x.offset, x.length, None),
            E::Phone(x) => (EntityKind::Phone, x.offset, x.length, None),
            E::Blockquote(x) => (EntityKind::Blockquote, x.offset, x.length, x.collapsed.then(|| "collapsed".to_owned())),
            E::CustomEmoji(x) => (EntityKind::CustomEmoji, x.offset, x.length, Some(x.document_id.to_string())),
            _ => continue,
        };
        if offset < 0 || length <= 0 {
            continue;
        }
        out.push(TextEntity { kind, offset: offset as u32, length: length as u32, extra });
    }
    out
}

pub fn entities_to_tl(list: &[TextEntity]) -> Vec<tl::enums::MessageEntity> {
    use tl::enums::MessageEntity as E;
    list.iter()
        .filter_map(|e| {
            let (offset, length) = (i32::try_from(e.offset).ok()?, i32::try_from(e.length).ok()?);
            Some(match e.kind {
                EntityKind::Bold => E::Bold(tl::types::MessageEntityBold { offset, length }),
                EntityKind::Italic => E::Italic(tl::types::MessageEntityItalic { offset, length }),
                EntityKind::Underline => E::Underline(tl::types::MessageEntityUnderline { offset, length }),
                EntityKind::Strike => E::Strike(tl::types::MessageEntityStrike { offset, length }),
                EntityKind::Spoiler => E::Spoiler(tl::types::MessageEntitySpoiler { offset, length }),
                EntityKind::Code => E::Code(tl::types::MessageEntityCode { offset, length }),
                EntityKind::Pre => E::Pre(tl::types::MessageEntityPre { offset, length, language: e.extra.clone().unwrap_or_default() }),
                EntityKind::TextUrl => E::TextUrl(tl::types::MessageEntityTextUrl { offset, length, url: e.extra.clone()? }),
                EntityKind::Blockquote => E::Blockquote(tl::types::MessageEntityBlockquote { collapsed: e.extra.as_deref() == Some("collapsed"), offset, length }),
                EntityKind::CustomEmoji => E::CustomEmoji(tl::types::MessageEntityCustomEmoji { offset, length, document_id: e.extra.as_deref()?.parse().ok()? }),
                _ => return None,
            })
        })
        .collect()
}

pub fn reactions_of(m: &grammers_client::message::Message) -> Vec<ReactionCount> {
    let tl::enums::Message::Message(raw) = &m.raw else { return Vec::new() };
    let Some(tl::enums::MessageReactions::Reactions(r)) = &raw.reactions else { return Vec::new() };
    reaction_counts(r)
}

pub(crate) fn reaction_label(r: &tl::enums::Reaction) -> String {
    match r {
        tl::enums::Reaction::Emoji(e) => e.emoticon.clone(),
        tl::enums::Reaction::CustomEmoji(_) => "custom".into(),
        tl::enums::Reaction::Paid => "paid".into(),
        tl::enums::Reaction::Empty => "?".into(),
    }
}

pub(crate) fn reaction_counts(r: &tl::types::MessageReactions) -> Vec<ReactionCount> {
    r.results
        .iter()
        .map(|tl::enums::ReactionCount::Count(c)| ReactionCount {
            emoji: reaction_label(&c.reaction),
            count: c.count,
            chosen: c.chosen_order.is_some(),
        })
        .collect()
}

pub fn decorate(m: &grammers_client::message::Message, out: &mut IncomingMessage) {
    out.entities = m.fmt_entities().map(|e| entities_from_tl(e)).unwrap_or_default();
    out.reactions = reactions_of(m);
    if let tl::enums::Message::Message(raw) = &m.raw {
        out.pinned = raw.pinned;
    }
}

// ---- sessions -----------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct SessionInfo {
    /// Opaque id for terminating (string: does not fit a JS number).
    pub hash: String,
    pub current: bool,
    pub app: String,
    pub device: String,
    pub platform: String,
    pub official: bool,
    pub created: i64,
    pub active: i64,
    pub ip: String,
    pub location: String,
    pub password_pending: bool,
    pub unconfirmed: bool,
}

fn random_ids(n: usize) -> Vec<i64> {
    (0..n)
        .map(|_| {
            let mut b = [0u8; 8];
            let _ = getrandom::fill(&mut b);
            i64::from_le_bytes(b)
        })
        .collect()
}

impl Telegram {
    /// Adds `emoji` as your reaction (replacing any previous one), or removes
    /// yours when `emoji` is None.
    pub async fn react(&self, chat_id: i64, message_id: i32, emoji: Option<String>) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let reaction = match emoji {
            Some(e) if !e.is_empty() && e.chars().count() <= 8 => Some(vec![tl::enums::Reaction::Emoji(tl::types::ReactionEmoji { emoticon: e })]),
            Some(_) => return Err(TgError::Login("invalid reaction".into())),
            None => None,
        };
        self.client
            .invoke(&tl::functions::messages::SendReaction { big: false, add_to_recent: true, peer: peer.into(), msg_id: message_id, reaction })
            .await?;
        Ok(())
    }

    /// Forwards messages (up to 100) from one chat to another.
    pub async fn forward(&self, from_chat: i64, ids: &[i32], to_chat: i64, drop_author: bool, silent: bool) -> Result<usize> {
        let ids: Vec<i32> = ids.iter().copied().take(100).collect();
        if ids.is_empty() {
            return Ok(0);
        }
        let from = self.peer_ref(from_chat).await?;
        let to = self.peer_ref(to_chat).await?;
        self.client
            .invoke(&tl::functions::messages::ForwardMessages {
                silent,
                background: false,
                with_my_score: false,
                drop_author,
                drop_media_captions: false,
                noforwards: false,
                allow_paid_floodskip: false,
                from_ephemeral: false,
                from_peer: from.into(),
                random_id: random_ids(ids.len()),
                id: ids.clone(),
                to_peer: to.into(),
                top_msg_id: None,
                reply_to: None,
                schedule_date: None,
                schedule_repeat_period: None,
                send_as: None,
                quick_reply_shortcut: None,
                effect: None,
                video_timestamp: None,
                allow_paid_stars: None,
                suggested_post: None,
            })
            .await?;
        Ok(ids.len())
    }

    pub async fn set_pinned(&self, chat_id: i64, message_id: i32, pinned: bool, silent: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client
            .invoke(&tl::functions::messages::UpdatePinnedMessage { silent, unpin: !pinned, pm_oneside: false, peer: peer.into(), id: message_id })
            .await?;
        Ok(())
    }

    /// Full-text search inside one chat, newest first.
    pub async fn search_chat(&self, chat_id: i64, query: &str, limit: usize) -> Result<Vec<IncomingMessage>> {
        let query: String = query.trim().chars().take(256).collect();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let peer = self.peer_ref(chat_id).await?;
        let mut iter = self.client.search_messages(peer).query(&query);
        let mut out = Vec::new();
        while out.len() < limit.min(100) {
            let Some(m) = iter.next().await? else { break };
            let mut msg = convert(&m);
            decorate(&m, &mut msg);
            out.push(msg);
        }
        Ok(out)
    }

    /// Mutes (`Some(until)`, 0 = unmute, i32::MAX = forever) a chat's notifications.
    pub async fn set_mute(&self, chat_id: i64, mute_until: i32) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client
            .invoke(&tl::functions::account::UpdateNotifySettings {
                peer: tl::enums::InputNotifyPeer::Peer(tl::types::InputNotifyPeer { peer: peer.into() }),
                settings: tl::enums::InputPeerNotifySettings::Settings(tl::types::InputPeerNotifySettings {
                    show_previews: None,
                    silent: None,
                    mute_until: Some(mute_until.max(0)),
                    sound: None,
                    stories_muted: None,
                    stories_hide_sender: None,
                    stories_sound: None,
                }),
            })
            .await?;
        Ok(())
    }

    /// Moves a chat to the Archive (folder 1) or back to the main list.
    pub async fn set_archived(&self, chat_id: i64, archived: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client
            .invoke(&tl::functions::folders::EditPeerFolders {
                folder_peers: vec![tl::enums::InputFolderPeer::Peer(tl::types::InputFolderPeer { peer: peer.into(), folder_id: i32::from(archived) })],
            })
            .await?;
        self.forget_dialogs();
        Ok(())
    }

    /// Pin or unpin a chat at the top of the chat list (Telegram allows 5 in
    /// the main list, more with Premium; the server enforces the limit).
    pub async fn set_dialog_pinned(&self, chat_id: i64, pinned: bool) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client
            .invoke(&tl::functions::messages::ToggleDialogPin {
                pinned,
                peer: tl::enums::InputDialogPeer::Peer(tl::types::InputDialogPeer { peer: peer.into() }),
            })
            .await?;
        self.forget_dialogs();
        Ok(())
    }

    /// Devices signed in to this account (Settings → Devices in the official apps).
    pub async fn sessions(&self) -> Result<Vec<SessionInfo>> {
        let tl::enums::account::Authorizations::Authorizations(list) = self.client.invoke(&tl::functions::account::GetAuthorizations {}).await?;
        let mut out: Vec<SessionInfo> = list
            .authorizations
            .into_iter()
            .map(|tl::enums::Authorization::Authorization(a)| SessionInfo {
                hash: a.hash.to_string(),
                current: a.current,
                app: format!("{} {}", a.app_name, a.app_version).trim().to_owned(),
                device: a.device_model,
                platform: format!("{} {}", a.platform, a.system_version).trim().to_owned(),
                official: a.official_app,
                created: i64::from(a.date_created),
                active: i64::from(a.date_active),
                ip: a.ip,
                location: [a.region, a.country].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", "),
                password_pending: a.password_pending,
                unconfirmed: a.unconfirmed,
            })
            .collect();
        out.sort_by(|a, b| b.current.cmp(&a.current).then(b.active.cmp(&a.active)));
        Ok(out)
    }

    /// Translates one message with Telegram's own translator (as Telegram
    /// Desktop's lib_translate does). `to_lang` is an ISO 639-1 code.
    pub async fn translate(&self, chat_id: i64, message_id: i32, to_lang: &str) -> Result<(String, Vec<TextEntity>)> {
        if !valid_lang(to_lang) {
            return Err(TgError::Login("invalid language code".into()));
        }
        let peer = self.peer_ref(chat_id).await?;
        let tl::enums::messages::TranslatedText::TranslateResult(r) = self
            .client
            .invoke(&tl::functions::messages::TranslateText { peer: Some(peer.into()), id: Some(vec![message_id]), text: None, to_lang: to_lang.to_owned(), tone: None })
            .await?;
        let Some(tl::enums::TextWithEntities::Entities(t)) = r.result.into_iter().next() else {
            return Err(TgError::Login("Telegram returned no translation".into()));
        };
        Ok((t.text, entities_from_tl(&t.entities)))
    }

    /// Signs one other device out. The current session cannot be ended here.
    pub async fn terminate_session(&self, hash: i64) -> Result<()> {
        if hash == 0 {
            return Err(TgError::Login("the current session can't be terminated from here; use Log out".into()));
        }
        self.client.invoke(&tl::functions::account::ResetAuthorization { hash }).await?;
        Ok(())
    }
}

/// ISO 639-1 (optionally with a region/script suffix such as `pt-br`, `zh-hant`).
pub fn valid_lang(code: &str) -> bool {
    let mut parts = code.split('-');
    let base = parts.next().unwrap_or("");
    base.len() == 2 && base.bytes().all(|b| b.is_ascii_lowercase())
        && parts.all(|p| (2..=4).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_alphanumeric()))
        && code.len() <= 8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_codes() {
        assert!(valid_lang("en") && valid_lang("pt-br") && valid_lang("zh-hant"));
        assert!(!valid_lang("english") && !valid_lang("EN") && !valid_lang("e") && !valid_lang("en-"));
    }

    #[test]
    fn entity_round_trip() {
        let (_, ents) = mellogram_core::format::parse("**a** [b](https://x.io) `c`");
        let tl = entities_to_tl(&ents);
        assert_eq!(tl.len(), 3);
        assert_eq!(entities_from_tl(&tl), ents);
    }
}
