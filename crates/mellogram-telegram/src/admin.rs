//! Group and channel moderation: members, kick/ban/restrict, admin rights,
//! default permissions, slow mode and the recent-actions log.

use grammers_client::session::types::{PeerKind, PeerRef};
use grammers_client::tl;
use serde::{Deserialize, Serialize};

use crate::features::Person;
use crate::{Result, Telegram, TgError};

fn bad(msg: &str) -> TgError {
    TgError::Login(msg.into())
}

/// What members may do. `true` means allowed (Telegram stores the opposite).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Permissions {
    pub send_messages: bool,
    pub send_media: bool,
    pub send_stickers: bool,
    pub embed_links: bool,
    pub send_polls: bool,
    pub change_info: bool,
    pub invite_users: bool,
    pub pin_messages: bool,
    pub manage_topics: bool,
}

impl Permissions {
    pub const ALL: Permissions = Permissions {
        send_messages: true,
        send_media: true,
        send_stickers: true,
        embed_links: true,
        send_polls: true,
        change_info: true,
        invite_users: true,
        pin_messages: true,
        manage_topics: true,
    };

    pub fn from_banned(r: &tl::types::ChatBannedRights) -> Self {
        Permissions {
            send_messages: !r.send_messages,
            send_media: !r.send_media,
            send_stickers: !(r.send_stickers || r.send_gifs),
            embed_links: !r.embed_links,
            send_polls: !r.send_polls,
            change_info: !r.change_info,
            invite_users: !r.invite_users,
            pin_messages: !r.pin_messages,
            manage_topics: !r.manage_topics,
        }
    }

    /// Telegram's "banned rights" for these permissions. `view` false bans
    /// the member outright. `until` is a Unix time, 0 for forever.
    pub fn to_banned(self, view: bool, until: i32) -> tl::types::ChatBannedRights {
        let media = !self.send_media;
        tl::types::ChatBannedRights {
            view_messages: !view,
            send_messages: !self.send_messages,
            send_media: media,
            send_stickers: !self.send_stickers,
            send_gifs: !self.send_stickers,
            send_games: !self.send_stickers,
            send_inline: !self.send_stickers,
            embed_links: !self.embed_links,
            send_polls: !self.send_polls,
            change_info: !self.change_info,
            invite_users: !self.invite_users,
            pin_messages: !self.pin_messages,
            manage_topics: !self.manage_topics,
            send_photos: media,
            send_videos: media,
            send_roundvideos: media,
            send_audios: media,
            send_voices: media,
            send_docs: media,
            send_plain: !self.send_messages,
            edit_rank: false,
            send_reactions: false,
            manage_linked_peers: false,
            until_date: until,
        }
    }
}

/// What an admin may do.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AdminRights {
    pub change_info: bool,
    pub post_messages: bool,
    pub edit_messages: bool,
    pub delete_messages: bool,
    pub ban_users: bool,
    pub invite_users: bool,
    pub pin_messages: bool,
    pub add_admins: bool,
    pub anonymous: bool,
    pub manage_call: bool,
    pub manage_topics: bool,
}

impl AdminRights {
    pub fn from_tl(r: &tl::types::ChatAdminRights) -> Self {
        AdminRights {
            change_info: r.change_info,
            post_messages: r.post_messages,
            edit_messages: r.edit_messages,
            delete_messages: r.delete_messages,
            ban_users: r.ban_users,
            invite_users: r.invite_users,
            pin_messages: r.pin_messages,
            add_admins: r.add_admins,
            anonymous: r.anonymous,
            manage_call: r.manage_call,
            manage_topics: r.manage_topics,
        }
    }

    pub fn any(&self) -> bool {
        *self != AdminRights::default()
    }

    pub fn to_tl(self) -> tl::types::ChatAdminRights {
        tl::types::ChatAdminRights {
            change_info: self.change_info,
            post_messages: self.post_messages,
            edit_messages: self.edit_messages,
            delete_messages: self.delete_messages,
            ban_users: self.ban_users,
            invite_users: self.invite_users,
            pin_messages: self.pin_messages,
            add_admins: self.add_admins,
            anonymous: self.anonymous,
            manage_call: self.manage_call,
            other: self.any(),
            manage_topics: self.manage_topics,
            post_stories: false,
            edit_stories: false,
            delete_stories: false,
            manage_direct_messages: false,
            manage_ranks: false,
            manage_linked_peers: false,
            manage_welcome_messages: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemberFilter {
    Recent,
    Admins,
    Restricted,
    Banned,
    Bots,
}

#[derive(Debug, Clone, Serialize)]
pub struct Member {
    pub person: Person,
    /// creator, admin, member, restricted, banned or left.
    pub role: &'static str,
    pub rank: Option<String>,
    pub admin: Option<AdminRights>,
    pub permissions: Option<Permissions>,
    /// Unix time a restriction or ban ends; 0 = forever.
    pub until: Option<i64>,
    pub can_edit: bool,
}

/// What the signed-in account may do in the chat, and the chat's settings.
#[derive(Debug, Clone, Serialize)]
pub struct ChatAdmin {
    pub kind: &'static str,
    pub creator: bool,
    pub rights: Option<AdminRights>,
    pub defaults: Permissions,
    pub slow_mode: i32,
    pub slow_mode_supported: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LogEntry {
    pub id: i64,
    pub date: i64,
    pub by: String,
    pub text: String,
}

pub const SLOW_MODE_STEPS: [i32; 7] = [0, 10, 30, 60, 300, 900, 3600];

fn participant_user(p: &tl::enums::ChannelParticipant) -> Option<i64> {
    use tl::enums::ChannelParticipant as P;
    match p {
        P::Participant(p) => Some(p.user_id),
        P::ParticipantSelf(p) => Some(p.user_id),
        P::Creator(p) => Some(p.user_id),
        P::Admin(p) => Some(p.user_id),
        P::Banned(p) => match &p.peer {
            tl::enums::Peer::User(u) => Some(u.user_id),
            _ => None,
        },
        P::Left(p) => match &p.peer {
            tl::enums::Peer::User(u) => Some(u.user_id),
            _ => None,
        },
    }
}

fn banned_role(r: &tl::types::ChatBannedRights) -> &'static str {
    if r.view_messages {
        "banned"
    } else {
        "restricted"
    }
}

fn until_of(r: &tl::types::ChatBannedRights) -> i64 {
    // Telegram uses dates more than a year away (or 0) for "forever".
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let u = i64::from(r.until_date);
    if u == 0 || u - now > 366 * 86400 {
        0
    } else {
        u
    }
}

fn describe(action: &tl::enums::ChannelAdminLogEventAction, name_of: &dyn Fn(i64) -> String) -> String {
    use tl::enums::ChannelAdminLogEventAction as A;
    let target = |p: &tl::enums::ChannelParticipant| participant_user(p).map(name_of).unwrap_or_else(|| "someone".into());
    match action {
        A::ChangeTitle(a) => format!("renamed the chat from “{}” to “{}”", a.prev_value, a.new_value),
        A::ChangeAbout(a) => format!("changed the description to “{}”", a.new_value),
        A::ChangeUsername(a) => if a.new_value.is_empty() { "removed the public link".into() } else { format!("set the public link to @{}", a.new_value) },
        A::ChangePhoto(_) => "changed the chat photo".into(),
        A::ToggleInvites(a) => format!("{} member invites", if a.new_value { "allowed" } else { "disabled" }),
        A::ToggleSignatures(a) => format!("{} signatures", if a.new_value { "enabled" } else { "disabled" }),
        A::UpdatePinned(_) => "pinned or unpinned a message".into(),
        A::EditMessage(_) => "edited a message".into(),
        A::DeleteMessage(_) => "deleted a message".into(),
        A::ParticipantJoin => "joined".into(),
        A::ParticipantLeave => "left".into(),
        A::ParticipantInvite(a) => format!("invited {}", target(&a.participant)),
        A::ParticipantToggleBan(a) => match &a.new_participant {
            tl::enums::ChannelParticipant::Banned(b) => {
                let tl::enums::ChatBannedRights::Rights(r) = &b.banned_rights;
                format!("{} {}", if r.view_messages { "banned" } else { "restricted" }, target(&a.new_participant))
            }
            p => format!("lifted restrictions on {}", target(p)),
        },
        A::ParticipantToggleAdmin(a) => match &a.new_participant {
            tl::enums::ChannelParticipant::Admin(_) => format!("changed admin rights of {}", target(&a.new_participant)),
            p => format!("removed {} as admin", target(p)),
        },
        A::DefaultBannedRights(_) => "changed the default member permissions".into(),
        A::StopPoll(_) => "stopped a poll".into(),
        A::ToggleSlowMode(a) => if a.new_value == 0 { "turned slow mode off".into() } else { format!("set slow mode to {} s", a.new_value) },
        A::TogglePreHistoryHidden(a) => format!("{} chat history for new members", if a.new_value { "hid" } else { "showed" }),
        A::ParticipantJoinByInvite(_) => "joined with an invite link".into(),
        A::ParticipantJoinByRequest(_) => "joined after a join request".into(),
        A::ExportedInviteRevoke(_) => "revoked an invite link".into(),
        A::ExportedInviteDelete(_) => "deleted an invite link".into(),
        A::ExportedInviteEdit(_) => "edited an invite link".into(),
        A::StartGroupCall(_) => "started a voice chat".into(),
        A::DiscardGroupCall(_) => "ended a voice chat".into(),
        A::ToggleNoForwards(a) => format!("{} saving and forwarding", if a.new_value { "restricted" } else { "allowed" }),
        A::ToggleForum(a) => format!("{} topics", if a.new_value { "enabled" } else { "disabled" }),
        A::CreateTopic(_) => "created a topic".into(),
        A::EditTopic(_) => "edited a topic".into(),
        A::DeleteTopic(_) => "deleted a topic".into(),
        A::ChangeHistoryTtl(a) => if a.new_value == 0 { "turned off auto-delete".into() } else { format!("set auto-delete to {} s", a.new_value) },
        A::ParticipantEditRank(a) => format!("changed the title of {} to “{}”", name_of(a.user_id), a.new_rank),
        _ => "changed a chat setting".into(),
    }
}

impl Telegram {
    async fn admin_peer(&self, chat_id: i64) -> Result<PeerRef> {
        let peer = self.peer_ref(chat_id).await?;
        match peer.id.kind() {
            PeerKind::User => Err(bad("This is a private chat, not a group or channel.")),
            _ => Ok(peer),
        }
    }

    /// Your rights in a group or channel, its default member permissions and slow mode.
    pub async fn chat_admin(&self, chat_id: i64) -> Result<ChatAdmin> {
        let peer = self.admin_peer(chat_id).await?;
        let chats = match peer.id.kind() {
            PeerKind::Channel => match self.client.invoke(&tl::functions::channels::GetChannels { id: vec![peer.into()] }).await? {
                tl::enums::messages::Chats::Chats(c) => c.chats,
                tl::enums::messages::Chats::Slice(c) => c.chats,
            },
            _ => match self.client.invoke(&tl::functions::messages::GetChats { id: vec![peer.into()] }).await? {
                tl::enums::messages::Chats::Chats(c) => c.chats,
                tl::enums::messages::Chats::Slice(c) => c.chats,
            },
        };
        let defaults = |d: &Option<tl::enums::ChatBannedRights>| match d {
            Some(tl::enums::ChatBannedRights::Rights(r)) => Permissions::from_banned(r),
            None => Permissions::ALL,
        };
        let admin = |a: &Option<tl::enums::ChatAdminRights>| a.as_ref().map(|tl::enums::ChatAdminRights::Rights(r)| AdminRights::from_tl(r));
        for chat in &chats {
            match chat {
                tl::enums::Chat::Channel(c) => {
                    let mut slow = 0;
                    if c.slowmode_enabled {
                        let tl::enums::messages::ChatFull::Full(full) = self.client.invoke(&tl::functions::channels::GetFullChannel { channel: peer.into() }).await?;
                        if let tl::enums::ChatFull::ChannelFull(f) = full.full_chat {
                            slow = f.slowmode_seconds.unwrap_or(0);
                        }
                    }
                    return Ok(ChatAdmin {
                        kind: if c.broadcast { "channel" } else { "supergroup" },
                        creator: c.creator,
                        rights: if c.creator { Some(AdminRights { add_admins: true, ..admin(&c.admin_rights).unwrap_or_default() }) } else { admin(&c.admin_rights) },
                        defaults: defaults(&c.default_banned_rights),
                        slow_mode: slow,
                        slow_mode_supported: !c.broadcast,
                    });
                }
                tl::enums::Chat::Chat(c) => {
                    return Ok(ChatAdmin {
                        kind: "group",
                        creator: c.creator,
                        rights: if c.creator { Some(AdminRights { add_admins: true, ban_users: true, change_info: true, delete_messages: true, invite_users: true, pin_messages: true, ..admin(&c.admin_rights).unwrap_or_default() }) } else { admin(&c.admin_rights) },
                        defaults: defaults(&c.default_banned_rights),
                        slow_mode: 0,
                        slow_mode_supported: false,
                    });
                }
                _ => {}
            }
        }
        Err(TgError::UnknownChat(chat_id))
    }

    /// Members of a group or channel. Basic groups return everyone (filters
    /// apply locally); supergroups and channels page with `offset`.
    pub async fn members(&self, chat_id: i64, filter: MemberFilter, query: &str, offset: i32, limit: i32) -> Result<Vec<Member>> {
        let peer = self.admin_peer(chat_id).await?;
        let limit = limit.clamp(1, 200);
        if peer.id.kind() == PeerKind::Chat {
            let full = self.client.invoke(&tl::functions::messages::GetFullChat { chat_id: peer.into() }).await?;
            let tl::enums::messages::ChatFull::Full(full) = full;
            self.remember(&full.users, &full.chats).await;
            let tl::enums::ChatFull::Full(info) = full.full_chat else { return Ok(Vec::new()) };
            let tl::enums::ChatParticipants::Participants(list) = info.participants else { return Ok(Vec::new()) };
            let people = self.people(&full.users);
            let q = query.to_lowercase();
            let mut out = Vec::new();
            for p in list.participants {
                let (uid, role, rank) = match p {
                    tl::enums::ChatParticipant::Participant(p) => (p.user_id, "member", p.rank),
                    tl::enums::ChatParticipant::Creator(p) => (p.user_id, "creator", p.rank),
                    tl::enums::ChatParticipant::Admin(p) => (p.user_id, "admin", p.rank),
                };
                let Some(person) = people.iter().find(|x| x.id == uid).cloned() else { continue };
                let keep = match filter {
                    MemberFilter::Recent => true,
                    MemberFilter::Admins => role != "member",
                    MemberFilter::Bots => person.bot,
                    MemberFilter::Restricted | MemberFilter::Banned => false,
                };
                if !keep || (!q.is_empty() && !person.name.to_lowercase().contains(&q) && !person.username.as_deref().unwrap_or("").to_lowercase().contains(&q)) {
                    continue;
                }
                out.push(Member { person, role, rank, admin: None, permissions: None, until: None, can_edit: role != "creator" });
            }
            return Ok(out.into_iter().skip(offset.max(0) as usize).take(limit as usize).collect());
        }
        let q = query.to_owned();
        let filter = match filter {
            MemberFilter::Recent if q.is_empty() => tl::enums::ChannelParticipantsFilter::ChannelParticipantsRecent,
            MemberFilter::Recent => tl::types::ChannelParticipantsSearch { q }.into(),
            MemberFilter::Admins => tl::enums::ChannelParticipantsFilter::ChannelParticipantsAdmins,
            MemberFilter::Bots => tl::enums::ChannelParticipantsFilter::ChannelParticipantsBots,
            MemberFilter::Restricted => tl::types::ChannelParticipantsBanned { q }.into(),
            MemberFilter::Banned => tl::types::ChannelParticipantsKicked { q }.into(),
        };
        let res = self
            .client
            .invoke(&tl::functions::channels::GetParticipants { channel: peer.into(), filter, offset: offset.max(0), limit, hash: 0 })
            .await?;
        let tl::enums::channels::ChannelParticipants::Participants(res) = res else { return Ok(Vec::new()) };
        self.remember(&res.users, &res.chats).await;
        let people = self.people(&res.users);
        let mut out = Vec::new();
        for p in &res.participants {
            let Some(uid) = participant_user(p) else { continue };
            let Some(person) = people.iter().find(|x| x.id == uid).cloned() else { continue };
            use tl::enums::ChannelParticipant as P;
            let m = match p {
                P::Participant(x) => Member { person, role: "member", rank: x.rank.clone(), admin: None, permissions: None, until: None, can_edit: true },
                P::ParticipantSelf(x) => Member { person, role: "member", rank: x.rank.clone(), admin: None, permissions: None, until: None, can_edit: false },
                P::Creator(x) => {
                    let tl::enums::ChatAdminRights::Rights(r) = &x.admin_rights;
                    Member { person, role: "creator", rank: x.rank.clone(), admin: Some(AdminRights::from_tl(r)), permissions: None, until: None, can_edit: false }
                }
                P::Admin(x) => {
                    let tl::enums::ChatAdminRights::Rights(r) = &x.admin_rights;
                    Member { person, role: "admin", rank: x.rank.clone(), admin: Some(AdminRights::from_tl(r)), permissions: None, until: None, can_edit: x.can_edit }
                }
                P::Banned(x) => {
                    let tl::enums::ChatBannedRights::Rights(r) = &x.banned_rights;
                    Member { person, role: banned_role(r), rank: None, admin: None, permissions: Some(Permissions::from_banned(r)), until: Some(until_of(r)), can_edit: true }
                }
                P::Left(_) => Member { person, role: "left", rank: None, admin: None, permissions: None, until: None, can_edit: true },
            };
            out.push(m);
        }
        Ok(out)
    }

    /// Removes a member; they can rejoin with a link.
    pub async fn kick(&self, chat_id: i64, user_id: i64) -> Result<()> {
        let chat = self.admin_peer(chat_id).await?;
        let user = self.peer_ref(user_id).await?;
        self.client.kick_participant(chat, user).await?;
        Ok(())
    }

    /// Bans (or with `permissions`, restricts) a member of a supergroup or
    /// channel until `until` (Unix time; 0 = forever). Basic groups only
    /// support removing members.
    pub async fn restrict(&self, chat_id: i64, user_id: i64, permissions: Option<Permissions>, until: i64) -> Result<()> {
        let chat = self.admin_peer(chat_id).await?;
        let user = self.peer_ref(user_id).await?;
        if chat.id.kind() != PeerKind::Channel {
            if permissions.is_some() {
                return Err(bad("Basic groups can't restrict single members. Upgrade it to a supergroup in Telegram first."));
            }
            return self.kick(chat_id, user_id).await;
        }
        let until = i32::try_from(until.max(0)).map_err(|_| bad("That end date is too far away."))?;
        let rights = match permissions {
            Some(p) => p.to_banned(true, until),
            None => Permissions::default().to_banned(false, until),
        };
        self.client
            .invoke(&tl::functions::channels::EditBanned { channel: chat.into(), participant: user.into(), banned_rights: rights.into() })
            .await?;
        Ok(())
    }

    /// Lifts a ban or restriction.
    pub async fn unrestrict(&self, chat_id: i64, user_id: i64) -> Result<()> {
        let chat = self.admin_peer(chat_id).await?;
        let user = self.peer_ref(user_id).await?;
        if chat.id.kind() != PeerKind::Channel {
            return Ok(());
        }
        self.client
            .invoke(&tl::functions::channels::EditBanned { channel: chat.into(), participant: user.into(), banned_rights: Permissions::ALL.to_banned(true, 0).into() })
            .await?;
        Ok(())
    }

    /// Makes someone an admin with `rights` (all false removes them as admin).
    /// Basic groups only have "admin or not".
    pub async fn set_admin(&self, chat_id: i64, user_id: i64, rights: AdminRights, rank: Option<String>) -> Result<()> {
        let chat = self.admin_peer(chat_id).await?;
        let user = self.peer_ref(user_id).await?;
        if let Some(r) = &rank {
            if r.chars().count() > 16 {
                return Err(bad("Admin titles can be at most 16 characters."));
            }
        }
        if chat.id.kind() == PeerKind::Chat {
            self.client
                .invoke(&tl::functions::messages::EditChatAdmin { chat_id: chat.into(), user_id: user.into(), is_admin: rights.any() })
                .await?;
            return Ok(());
        }
        self.client
            .invoke(&tl::functions::channels::EditAdmin { channel: chat.into(), user_id: user.into(), admin_rights: rights.to_tl().into(), rank: rank.filter(|r| !r.trim().is_empty()) })
            .await?;
        Ok(())
    }

    /// What every member may do by default.
    pub async fn set_default_permissions(&self, chat_id: i64, permissions: Permissions) -> Result<()> {
        let chat = self.admin_peer(chat_id).await?;
        self.client
            .invoke(&tl::functions::messages::EditChatDefaultBannedRights { peer: chat.into(), banned_rights: permissions.to_banned(true, 0).into() })
            .await?;
        Ok(())
    }

    /// Slow mode in a supergroup: 0, 10, 30, 60, 300, 900 or 3600 seconds.
    pub async fn set_slow_mode(&self, chat_id: i64, seconds: i32) -> Result<()> {
        if !SLOW_MODE_STEPS.contains(&seconds) {
            return Err(bad("Slow mode can be off, 10 s, 30 s, 1 min, 5 min, 15 min or 1 h."));
        }
        let chat = self.admin_peer(chat_id).await?;
        if chat.id.kind() != PeerKind::Channel {
            return Err(bad("Slow mode needs a supergroup."));
        }
        match self.client.invoke(&tl::functions::channels::ToggleSlowMode { channel: chat.into(), seconds }).await {
            Ok(_) => Ok(()),
            // Setting the value it already has is not an error for the user.
            Err(e) if e.to_string().contains("NOT_MODIFIED") => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// Recent admin actions (supergroups and channels; admins only).
    pub async fn admin_log(&self, chat_id: i64, query: &str, before: Option<i64>, limit: i32) -> Result<Vec<LogEntry>> {
        let chat = self.admin_peer(chat_id).await?;
        if chat.id.kind() != PeerKind::Channel {
            return Err(bad("Basic groups have no recent actions log."));
        }
        let tl::enums::channels::AdminLogResults::Results(res) = self
            .client
            .invoke(&tl::functions::channels::GetAdminLog {
                channel: chat.into(),
                q: query.to_owned(),
                events_filter: None,
                admins: None,
                max_id: before.unwrap_or(0),
                min_id: 0,
                limit: limit.clamp(1, 100),
            })
            .await?;
        self.remember(&res.users, &res.chats).await;
        let people = self.people(&res.users);
        let name_of = |id: i64| people.iter().find(|p| p.id == id).map(|p| p.name.clone()).unwrap_or_else(|| "Someone".into());
        Ok(res
            .events
            .iter()
            .map(|tl::enums::ChannelAdminLogEvent::Event(e)| LogEntry { id: e.id, date: i64::from(e.date), by: name_of(e.user_id), text: describe(&e.action, &name_of) })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permissions_round_trip() {
        let p = Permissions { send_messages: true, send_media: false, send_stickers: true, embed_links: false, send_polls: true, change_info: false, invite_users: true, pin_messages: false, manage_topics: false };
        let banned = p.to_banned(true, 0);
        assert!(!banned.view_messages);
        assert!(banned.send_photos && banned.send_docs, "no media covers every media kind");
        assert_eq!(Permissions::from_banned(&banned), p);
        assert!(Permissions::default().to_banned(false, 0).view_messages, "a ban hides the chat");
        assert_eq!(Permissions::from_banned(&Permissions::ALL.to_banned(true, 0)), Permissions::ALL);
    }

    #[test]
    fn admin_rights_round_trip() {
        let r = AdminRights { ban_users: true, pin_messages: true, ..Default::default() };
        let t = r.to_tl();
        assert!(t.other, "any right marks the user as an admin");
        assert_eq!(AdminRights::from_tl(&t), r);
        assert!(!AdminRights::default().to_tl().other);
    }

    #[test]
    fn until_forever() {
        let mut r = Permissions::ALL.to_banned(true, 0);
        assert_eq!(until_of(&r), 0);
        r.until_date = i32::MAX;
        assert_eq!(until_of(&r), 0);
    }

    #[test]
    fn describes_actions() {
        let name = |_| "Pat".to_string();
        let a = tl::enums::ChannelAdminLogEventAction::ToggleSlowMode(tl::types::ChannelAdminLogEventActionToggleSlowMode { prev_value: 0, new_value: 30 });
        assert_eq!(describe(&a, &name), "set slow mode to 30 s");
        let a = tl::enums::ChannelAdminLogEventAction::ParticipantEditRank(tl::types::ChannelAdminLogEventActionParticipantEditRank { user_id: 1, prev_rank: String::new(), new_rank: "Mod".into() });
        assert_eq!(describe(&a, &name), "changed the title of Pat to “Mod”");
    }
}
