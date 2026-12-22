//! Telegram Communities (API layer 233; Telegram Desktop 7.0): a community
//! groups chats and channels under one name. It shows in the chat list as
//! its own row that expands to its linked chats (or collapses them away),
//! has its own notification settings, and admins link chats, handle link
//! requests from other chats' owners and ban people community-wide.
//!
//! Implemented on the documented `communities.*` methods and the channel
//! methods communities share (`channels.getFullChannel`, join, leave, edit
//! title); behaviour was studied, no client code was copied.

use grammers_client::tl;
use mellogram_core::IncomingMessage;
use serde::Serialize;

use crate::actions::peer_chat_id;
use crate::features::Person;
use crate::{Result, Telegram, TgError};

fn bad(msg: impl Into<String>) -> TgError {
    TgError::Login(msg.into())
}

fn channel_chat_id(id: i64) -> i64 {
    -1_000_000_000_000 - id
}

/// A community in the chat list or the "joined" list.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CommunitySummary {
    /// Bot-API style id (-100…), usable with the community commands.
    pub id: i64,
    pub title: String,
    pub photo: Option<String>,
    pub creator: bool,
    /// You can edit it and handle link requests.
    pub admin: bool,
    pub left: bool,
    /// Its chats are folded into the community's row in the chat list.
    pub collapsed: bool,
}

/// A chat linked to a community.
#[derive(Debug, Clone, Serialize)]
pub struct LinkedPeer {
    pub chat_id: i64,
    pub title: String,
    pub kind: &'static str,
    pub username: Option<String>,
    pub photo: Option<String>,
    /// Shown to members (`None`: Telegram did not say).
    pub visible: Option<bool>,
    /// Community members may read its history without joining.
    pub can_view_history: bool,
    /// You are a member of this chat.
    pub joined: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommunityInfo {
    #[serde(flatten)]
    pub summary: CommunitySummary,
    pub about: String,
    pub linked: Vec<LinkedPeer>,
    pub admins: Option<i32>,
    pub banned: Option<i32>,
    /// Link requests waiting for an admin.
    pub pending_requests: Option<i32>,
}

/// Someone asked to link their chat to the community.
#[derive(Debug, Clone, Serialize)]
pub struct LinkRequest {
    pub chat_id: i64,
    pub title: String,
    pub kind: &'static str,
    pub requested_by: Option<Person>,
    pub date: i64,
    /// They asked for the chat to be shown to members.
    pub visible: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LinkRequestPage {
    pub total: i32,
    pub requests: Vec<LinkRequest>,
    pub next_offset: Option<String>,
}

/// The chats of a community a member created or joined.
#[derive(Debug, Clone, Serialize)]
pub struct MemberChats {
    pub created: Vec<LinkedPeer>,
    pub joined: Vec<LinkedPeer>,
}

fn photo_of(p: &tl::enums::ChatPhoto) -> Option<(i64, i32)> {
    match p {
        tl::enums::ChatPhoto::Photo(p) => Some((p.photo_id, p.dc_id)),
        _ => None,
    }
}

/// The summary of a community chat object (`None` for other chats).
pub fn summary_of(c: &tl::enums::Chat) -> Option<CommunitySummary> {
    match c {
        tl::enums::Chat::Community(c) => Some(CommunitySummary {
            id: channel_chat_id(c.id),
            title: c.title.clone(),
            photo: photo_of(&c.photo).map(|(id, _)| id.to_string()),
            creator: c.creator,
            admin: c.creator || c.admin_rights.is_some(),
            left: c.left,
            collapsed: c.collapsed_in_dialogs,
        }),
        tl::enums::Chat::CommunityForbidden(c) => Some(CommunitySummary {
            id: channel_chat_id(c.id),
            title: c.title.clone(),
            photo: None,
            creator: false,
            admin: false,
            left: true,
            collapsed: false,
        }),
        _ => None,
    }
}

/// The community a chat object is linked to, as a chat id.
pub fn linked_community_of_chat(c: &tl::enums::Chat) -> Option<i64> {
    match c {
        tl::enums::Chat::Channel(c) => c.linked_community_id.map(channel_chat_id),
        _ => None,
    }
}

/// Describes a chat object for the linked-chats list.
fn peer_of(chat_id: i64, chats: &[tl::enums::Chat], users: &[tl::enums::User]) -> (String, &'static str, Option<String>, Option<String>, bool) {
    for c in chats {
        match c {
            tl::enums::Chat::Channel(ch) if channel_chat_id(ch.id) == chat_id => {
                return (ch.title.clone(), if ch.broadcast { "channel" } else { "group" }, ch.username.clone(), photo_of(&ch.photo).map(|p| p.0.to_string()), !ch.left);
            }
            tl::enums::Chat::ChannelForbidden(ch) if channel_chat_id(ch.id) == chat_id => return (ch.title.clone(), if ch.broadcast { "channel" } else { "group" }, None, None, false),
            tl::enums::Chat::Chat(g) if -g.id == chat_id => return (g.title.clone(), "group", None, photo_of(&g.photo).map(|p| p.0.to_string()), !g.left),
            tl::enums::Chat::Forbidden(g) if -g.id == chat_id => return (g.title.clone(), "group", None, None, false),
            _ => {}
        }
    }
    for u in users {
        if let tl::enums::User::User(u) = u {
            if u.id == chat_id {
                let name = format!("{} {}", u.first_name.as_deref().unwrap_or(""), u.last_name.as_deref().unwrap_or("")).trim().to_owned();
                let photo = match &u.photo {
                    Some(tl::enums::UserProfilePhoto::Photo(p)) => Some(p.photo_id.to_string()),
                    _ => None,
                };
                return (if name.is_empty() { "Deleted account".into() } else { name }, "user", u.username.clone(), photo, true);
            }
        }
    }
    ("Private chat".into(), "group", None, None, false)
}

fn linked_peer(cp: &tl::enums::CommunityPeer, chats: &[tl::enums::Chat], users: &[tl::enums::User]) -> LinkedPeer {
    let tl::enums::CommunityPeer::Peer(p) = cp;
    let chat_id = peer_chat_id(&p.peer);
    let (title, kind, username, photo, joined) = peer_of(chat_id, chats, users);
    LinkedPeer { chat_id, title, kind, username, photo, visible: p.visible, can_view_history: p.can_view_history, joined }
}

/// What a community service message says. `who` is the sender's name.
pub fn service_text(action: &tl::enums::MessageAction, who: Option<&str>) -> Option<(String, Option<i64>)> {
    let who = who.filter(|w| !w.is_empty()).unwrap_or("An admin");
    match action {
        tl::enums::MessageAction::ChangeCommunity(a) => Some(match a.community_id {
            Some(id) => (format!("{who} added this chat to a community"), Some(channel_chat_id(id))),
            None => (format!("{who} removed this chat from its community"), None),
        }),
        tl::enums::MessageAction::ChatJoinedViaCommunity(a) => Some((format!("{who} joined from a community"), Some(channel_chat_id(a.community_id)))),
        _ => None,
    }
}

/// Fills in the text of community service messages.
pub(crate) fn decorate(m: &grammers_client::message::Message, out: &mut IncomingMessage) {
    let Some(action) = m.action() else { return };
    if let Some((text, community)) = service_text(action, out.sender_name.as_deref()) {
        out.service = Some(text);
        out.classes.push("mg-service".into());
        if let Some(id) = community {
            // The UI swaps "a community" for its name when it knows it.
            out.classes.push(format!("mg-community-{}", id.unsigned_abs()));
        }
    }
}

fn chats_of(c: tl::enums::messages::Chats) -> Vec<tl::enums::Chat> {
    match c {
        tl::enums::messages::Chats::Chats(c) => c.chats,
        tl::enums::messages::Chats::Slice(c) => c.chats,
    }
}

fn updates_chats(u: &tl::enums::Updates) -> Vec<tl::enums::Chat> {
    match u {
        tl::enums::Updates::Updates(u) => u.chats.clone(),
        tl::enums::Updates::Combined(u) => u.chats.clone(),
        _ => Vec::new(),
    }
}

/// Telegram reports "nothing changed" as an error; for toggles it isn't one.
fn tolerate_unchanged<T: Default>(r: std::result::Result<T, grammers_client::InvocationError>) -> Result<T> {
    match r {
        Err(e) if e.is("*_NOT_MODIFIED") => Ok(T::default()),
        other => Ok(other?),
    }
}

impl Telegram {
    async fn community_channel(&self, community_id: i64) -> Result<tl::enums::InputChannel> {
        match tl::enums::InputChannel::from(self.peer_ref(community_id).await?) {
            tl::enums::InputChannel::Empty => Err(bad("that is not a community")),
            c => Ok(c),
        }
    }

    /// Communities you are a member of.
    pub async fn joined_communities(&self) -> Result<Vec<CommunitySummary>> {
        let chats = chats_of(self.client.invoke(&tl::functions::communities::GetJoinedCommunities {}).await?);
        self.remember(&[], &chats).await;
        Ok(chats.iter().filter_map(summary_of).collect())
    }

    /// The community page: about text, linked chats and admin counters.
    pub async fn community_info(&self, community_id: i64) -> Result<CommunityInfo> {
        let channel = self.community_channel(community_id).await?;
        let tl::enums::messages::ChatFull::Full(full) = self.client.invoke(&tl::functions::channels::GetFullChannel { channel }).await?;
        self.remember(&full.users, &full.chats).await;
        let tl::enums::ChatFull::CommunityFull(f) = &full.full_chat else { return Err(bad("that is not a community")) };
        let summary = full
            .chats
            .iter()
            .filter_map(summary_of)
            .find(|s| s.id == channel_chat_id(f.id))
            .ok_or_else(|| bad("Telegram did not send the community"))?;
        // Muted state lives in the dialog; ask for it directly.
        Ok(CommunityInfo {
            summary,
            about: f.about.clone(),
            linked: f.linked_peers.iter().map(|p| linked_peer(p, &full.chats, &full.users)).collect(),
            admins: f.admins_count,
            banned: f.kicked_count,
            pending_requests: f.peer_link_requests_pending,
        })
    }

    /// Whether the community's notifications are muted (unix time until, 0 = not).
    pub async fn community_mute_until(&self, community_id: i64) -> Result<i32> {
        let community = self.community_channel(community_id).await?;
        let tl::enums::PeerNotifySettings::Settings(s) = self
            .client
            .invoke(&tl::functions::account::GetNotifySettings { peer: tl::enums::InputNotifyPeer::InputNotifyCommunity(tl::types::InputNotifyCommunity { community }) })
            .await?;
        Ok(s.mute_until.unwrap_or(0))
    }

    /// Mutes the community (until a unix time, `i32::MAX` = forever, 0 = unmute).
    pub async fn set_community_mute(&self, community_id: i64, mute_until: i32) -> Result<()> {
        let community = self.community_channel(community_id).await?;
        self.client
            .invoke(&tl::functions::account::UpdateNotifySettings {
                peer: tl::enums::InputNotifyPeer::InputNotifyCommunity(tl::types::InputNotifyCommunity { community }),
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
        self.forget_dialogs();
        Ok(())
    }

    /// Creates a community around one of your chats. Returns its id.
    pub async fn create_community(&self, title: &str, about: &str, first_chat: i64, hidden: bool) -> Result<i64> {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 128 {
            return Err(bad("a community name needs 1 to 128 characters"));
        }
        if about.chars().count() > 255 {
            return Err(bad("the description can be at most 255 characters"));
        }
        let peer = self.peer_ref(first_chat).await?;
        let updates = self
            .apply(&tl::functions::communities::Create { hidden, title: title.to_owned(), about: Some(about.trim().to_owned()).filter(|a| !a.is_empty()), peer: peer.into() })
            .await?;
        self.forget_dialogs();
        updates_chats(&updates).iter().filter_map(summary_of).map(|s| s.id).next().ok_or_else(|| bad("Telegram did not return the new community"))
    }

    /// Links a chat to the community (shown to members or hidden), or
    /// unlinks it (`remove`). Owners of the chat asking a community they
    /// don't run send a link request instead; Telegram decides which.
    pub async fn set_community_link(&self, community_id: i64, chat_id: i64, visible: bool, remove: bool) -> Result<bool> {
        let community = self.community_channel(community_id).await?;
        let peer = self.peer_ref(chat_id).await?;
        let ok = tolerate_unchanged(
            self.client
                .invoke(&tl::functions::communities::TogglePeerLink { visible: !remove && visible, hidden: !remove && !visible, deleted: remove, community, peer: peer.into() })
                .await,
        )?;
        self.forget_dialogs();
        Ok(ok)
    }

    /// Folds the community's chats into its row in the chat list, or shows them.
    pub async fn set_community_collapsed(&self, community_id: i64, collapsed: bool) -> Result<()> {
        let community = self.community_channel(community_id).await?;
        tolerate_unchanged(self.client.invoke(&tl::functions::communities::ToggleCommunityCollapsedInDialogs { collapsed, community }).await.map(|_| ()))?;
        self.forget_dialogs();
        Ok(())
    }

    /// Pins the community at the top of the chat list.
    pub async fn set_community_pinned(&self, community_id: i64, pinned: bool) -> Result<()> {
        let community = self.community_channel(community_id).await?;
        self.client
            .invoke(&tl::functions::messages::ToggleDialogPin { pinned, peer: tl::enums::InputDialogPeer::Community(tl::types::InputDialogPeerCommunity { community }) })
            .await?;
        self.forget_dialogs();
        Ok(())
    }

    pub async fn join_community(&self, community_id: i64) -> Result<()> {
        let channel = self.community_channel(community_id).await?;
        self.client.invoke(&tl::functions::channels::JoinChannel { channel }).await?;
        self.forget_dialogs();
        Ok(())
    }

    pub async fn leave_community(&self, community_id: i64) -> Result<()> {
        let channel = self.community_channel(community_id).await?;
        self.apply(&tl::functions::channels::LeaveChannel { channel }).await?;
        self.forget_dialogs();
        Ok(())
    }

    /// Renames the community and/or changes its description (admins).
    pub async fn edit_community(&self, community_id: i64, title: Option<&str>, about: Option<&str>) -> Result<()> {
        if let Some(t) = title {
            let t = t.trim();
            if t.is_empty() || t.chars().count() > 128 {
                return Err(bad("a community name needs 1 to 128 characters"));
            }
            let channel = self.community_channel(community_id).await?;
            let r = self.apply(&tl::functions::channels::EditTitle { channel, title: t.to_owned() }).await;
            match r {
                Err(TgError::Rpc(e)) if e.is("CHAT_NOT_MODIFIED") => {}
                other => {
                    other?;
                }
            }
        }
        if let Some(a) = about {
            if a.chars().count() > 255 {
                return Err(bad("the description can be at most 255 characters"));
            }
            let peer = self.peer_ref(community_id).await?;
            tolerate_unchanged(self.client.invoke(&tl::functions::messages::EditChatAbout { peer: peer.into(), about: a.trim().to_owned() }).await)?;
        }
        self.forget_dialogs();
        Ok(())
    }

    /// Chats waiting to be linked (admins).
    pub async fn community_link_requests(&self, community_id: i64, offset: Option<String>) -> Result<LinkRequestPage> {
        let community = self.community_channel(community_id).await?;
        let tl::enums::communities::PeerLinkRequests::Requests(r) = self
            .client
            .invoke(&tl::functions::communities::GetPeerLinkRequests { community, offset: offset.unwrap_or_default(), limit: 50 })
            .await?;
        self.remember(&r.users, &r.chats).await;
        let requests = r
            .requests
            .iter()
            .map(|tl::enums::CommunityPeerRequest::Request(q)| {
                let chat_id = peer_chat_id(&q.peer);
                let (title, kind, ..) = peer_of(chat_id, &r.chats, &r.users);
                let requested_by = r.users.iter().find_map(|u| match u {
                    tl::enums::User::User(u) if u.id == q.requested_by => Some(self.person_from_user(u)),
                    _ => None,
                });
                LinkRequest { chat_id, title, kind, requested_by, date: i64::from(q.date), visible: q.visible }
            })
            .collect();
        Ok(LinkRequestPage { total: r.total_count, requests, next_offset: r.next_offset.filter(|o| !o.is_empty()) })
    }

    /// Approves or rejects one link request, or every request (`chat_id` None).
    pub async fn answer_link_request(&self, community_id: i64, chat_id: Option<i64>, approve: bool) -> Result<()> {
        let community = self.community_channel(community_id).await?;
        match chat_id {
            Some(id) => {
                let peer = self.peer_ref(id).await?;
                self.client.invoke(&tl::functions::communities::TogglePeerLinkRequestApproval { reject: !approve, community, peer: peer.into() }).await?;
            }
            None => {
                self.client.invoke(&tl::functions::communities::ToggleAllPeerLinkRequestApproval { reject: !approve, community }).await?;
            }
        }
        Ok(())
    }

    /// Bans someone from every chat of the community (or lifts the ban).
    pub async fn set_community_ban(&self, community_id: i64, user_id: i64, banned: bool) -> Result<()> {
        let community = self.community_channel(community_id).await?;
        let participant = self.peer_ref(user_id).await?;
        self.client.invoke(&tl::functions::communities::ToggleParticipantBanned { unban: !banned, community, participant: participant.into() }).await?;
        Ok(())
    }

    /// Which of the community's chats a member created and joined.
    pub async fn community_member_chats(&self, community_id: i64, user_id: i64) -> Result<MemberChats> {
        let community = self.community_channel(community_id).await?;
        let participant = self.peer_ref(user_id).await?;
        let tl::enums::communities::ParticipantJoinedChats::Chats(r) =
            self.client.invoke(&tl::functions::communities::GetParticipantJoinedChats { community, participant: participant.into() }).await?;
        self.remember(&r.users, &r.chats).await;
        let describe = |ids: &[i64]| {
            ids.iter()
                .map(|&bare| {
                    // Ids are bare: find whether each is a channel or a basic group.
                    let chat_id = r
                        .chats
                        .iter()
                        .find_map(|c| match c {
                            tl::enums::Chat::Chat(g) if g.id == bare => Some(-bare),
                            tl::enums::Chat::Forbidden(g) if g.id == bare => Some(-bare),
                            _ => None,
                        })
                        .unwrap_or_else(|| channel_chat_id(bare));
                    let (title, kind, username, photo, joined) = peer_of(chat_id, &r.chats, &r.users);
                    LinkedPeer { chat_id, title, kind, username, photo, visible: None, can_view_history: false, joined }
                })
                .collect()
        };
        Ok(MemberChats { created: describe(&r.creator_chat_ids), joined: describe(&r.joined_chat_ids) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn community(collapsed: bool) -> tl::enums::Chat {
        tl::enums::Chat::Community(tl::types::Community {
            creator: false,
            left: false,
            min: false,
            collapsed_in_dialogs: collapsed,
            id: 77,
            access_hash: Some(5),
            title: "Makers".into(),
            photo: tl::enums::ChatPhoto::Empty,
            date: 0,
            admin_rights: None,
            default_banned_rights: None,
        })
    }

    #[test]
    fn community_summaries() {
        let s = summary_of(&community(true)).unwrap();
        assert_eq!(s, CommunitySummary { id: -1_000_000_000_077, title: "Makers".into(), photo: None, creator: false, admin: false, left: false, collapsed: true });
        let gone = summary_of(&tl::enums::Chat::CommunityForbidden(tl::types::CommunityForbidden { id: 3, access_hash: None, title: "Old".into() })).unwrap();
        assert!(gone.left && !gone.admin);
        assert!(summary_of(&tl::enums::Chat::Empty(tl::types::ChatEmpty { id: 1 })).is_none());
    }

    #[test]
    fn service_messages() {
        let linked = tl::enums::MessageAction::ChangeCommunity(tl::types::MessageActionChangeCommunity { community_id: Some(77) });
        assert_eq!(service_text(&linked, Some("Ada")), Some(("Ada added this chat to a community".into(), Some(-1_000_000_000_077))));
        let removed = tl::enums::MessageAction::ChangeCommunity(tl::types::MessageActionChangeCommunity { community_id: None });
        assert_eq!(service_text(&removed, None).unwrap().0, "An admin removed this chat from its community");
        let joined = tl::enums::MessageAction::ChatJoinedViaCommunity(tl::types::MessageActionChatJoinedViaCommunity { community_id: 9 });
        assert_eq!(service_text(&joined, Some("Lin")).unwrap().0, "Lin joined from a community");
        assert!(service_text(&tl::enums::MessageAction::Empty, None).is_none());
    }

    #[test]
    fn linked_peers_are_described() {
        let chats = vec![tl::enums::Chat::Chat(tl::types::Chat {
            creator: false,
            left: false,
            deactivated: false,
            call_active: false,
            call_not_empty: false,
            noforwards: false,
            id: 12,
            title: "Basic".into(),
            photo: tl::enums::ChatPhoto::Empty,
            participants_count: 3,
            date: 0,
            version: 0,
            migrated_to: None,
            admin_rights: None,
            default_banned_rights: None,
        })];
        let p = tl::enums::CommunityPeer::Peer(tl::types::CommunityPeer { can_view_history: true, visible: Some(false), peer: tl::enums::Peer::Chat(tl::types::PeerChat { chat_id: 12 }) });
        let l = linked_peer(&p, &chats, &[]);
        assert_eq!((l.chat_id, l.title.as_str(), l.kind, l.visible, l.can_view_history, l.joined), (-12, "Basic", "group", Some(false), true, true));
        let unknown = tl::enums::CommunityPeer::Peer(tl::types::CommunityPeer { can_view_history: false, visible: None, peer: tl::enums::Peer::Channel(tl::types::PeerChannel { channel_id: 4 }) });
        assert_eq!(linked_peer(&unknown, &[], &[]).title, "Private chat");
    }
}
