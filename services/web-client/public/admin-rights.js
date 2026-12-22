// Group and channel moderation helpers: admin rights and member restrictions
// as Telegram TL objects, slow-mode steps, ban durations and readable admin
// log entries. DOM-free so `node --test` covers them.

/** Admin rights (chatAdminRights flags) with the chat kinds they apply to. */
export const ADMIN_RIGHTS = [
  ["changeInfo", "Change chat info", "both"],
  ["postMessages", "Post messages", "channel"],
  ["editMessages", "Edit messages of others", "channel"],
  ["deleteMessages", "Delete messages", "both"],
  ["banUsers", "Ban users", "group"],
  ["inviteUsers", "Invite users via link", "both"],
  ["pinMessages", "Pin messages", "group"],
  ["manageTopics", "Manage topics", "group"],
  ["postStories", "Post stories", "both"],
  ["editStories", "Edit stories of others", "both"],
  ["deleteStories", "Delete stories of others", "both"],
  ["manageCall", "Manage video chats", "both"],
  ["anonymous", "Remain anonymous", "group"],
  ["addAdmins", "Add new admins", "both"],
];

/** Member permissions (chatBannedRights flags; true there means "not allowed"). */
export const MEMBER_PERMISSIONS = [
  ["sendPlain", "Send text messages"],
  ["sendPhotos", "Send photos"],
  ["sendVideos", "Send videos"],
  ["sendRoundvideos", "Send video messages"],
  ["sendAudios", "Send music"],
  ["sendVoices", "Send voice messages"],
  ["sendDocs", "Send files"],
  ["sendStickers", "Send stickers and GIFs"],
  ["sendPolls", "Send polls"],
  ["embedLinks", "Add link previews"],
  ["inviteUsers", "Add members"],
  ["pinMessages", "Pin messages"],
  ["changeInfo", "Change chat info"],
  ["manageTopics", "Create topics"],
];

/** Slow mode steps Telegram accepts, in seconds. */
export const SLOW_MODE = [0, 10, 30, 60, 300, 900, 3600];

export const slowModeLabel = (s) => (!s ? "Off" : s < 60 ? `${s}s` : s < 3600 ? `${s / 60}m` : `${s / 3600}h`);

export const rightsFor = (kind) => ADMIN_RIGHTS.filter(([, , on]) => on === "both" || on === kind);

/** A chatAdminRights object with the given rights switched on. */
export function adminRightsTL(granted) {
  const set = new Set(granted);
  const out = { _: "chatAdminRights" };
  for (const [key] of ADMIN_RIGHTS) if (set.has(key)) out[key] = true;
  // Telegram also expects `other` for any admin, so the person is listed as one.
  if (set.size) out.other = true;
  return out;
}

export const grantedRights = (rights) => ADMIN_RIGHTS.map(([k]) => k).filter((k) => rights?.[k]);

/**
 * A chatBannedRights object that forbids everything not in `allowed`. Media
 * sub-permissions are mirrored onto the legacy flags (sendMedia, sendGifs…)
 * so older clients read the same restriction.
 */
export function bannedRightsTL(allowed, untilDate = 0) {
  const ok = new Set(allowed);
  const out = { _: "chatBannedRights", untilDate: Math.max(0, Math.floor(untilDate)) };
  for (const [key] of MEMBER_PERMISSIONS) if (!ok.has(key)) out[key] = true;
  const media = ["sendPhotos", "sendVideos", "sendRoundvideos", "sendAudios", "sendVoices", "sendDocs"];
  if (media.every((k) => out[k])) out.sendMedia = true;
  if (out.sendStickers) { out.sendGifs = true; out.sendGames = true; out.sendInline = true; }
  if (out.sendPlain && out.sendMedia) out.sendMessages = true;
  return out;
}

/** The permissions a chatBannedRights object leaves allowed. */
export function allowedPermissions(banned) {
  return MEMBER_PERMISSIONS.map(([k]) => k).filter((k) => {
    if (banned?.[k]) return false;
    if (banned?.sendMessages && k === "sendPlain") return false;
    if (banned?.sendMedia && ["sendPhotos", "sendVideos", "sendRoundvideos", "sendAudios", "sendVoices", "sendDocs"].includes(k)) return false;
    return true;
  });
}

/** A full ban: the person cannot even read the chat. */
export const kickRightsTL = (untilDate = 0) => ({ _: "chatBannedRights", untilDate, viewMessages: true, sendMessages: true, sendMedia: true, sendStickers: true, sendGifs: true, sendGames: true, sendInline: true, embedLinks: true });
/** Lifts every restriction. */
export const liftRightsTL = () => ({ _: "chatBannedRights", untilDate: 0 });

export const BAN_DURATIONS = [["forever", "Forever", 0], ["1d", "1 day", 86400], ["1w", "1 week", 7 * 86400], ["1m", "30 days", 30 * 86400]];

/** Unix time a restriction ends, or 0 for "forever". */
export function banUntil(choice, now = Date.now()) {
  const entry = BAN_DURATIONS.find(([k]) => k === choice);
  return entry && entry[2] ? Math.floor(now / 1000) + entry[2] : 0;
}

/** Participant filters for channels.getParticipants. */
export function participantsFilter(kind, q = "") {
  switch (kind) {
    case "admins": return { _: "channelParticipantsAdmins" };
    case "banned": return { _: "channelParticipantsKicked", q };
    case "restricted": return { _: "channelParticipantsBanned", q };
    case "bots": return { _: "channelParticipantsBots" };
    default: return q ? { _: "channelParticipantsSearch", q } : { _: "channelParticipantsRecent" };
  }
}

const who = (users, id) => {
  const u = users?.get?.(String(id));
  return u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.title || "Deleted account" : `user ${id}`;
};
const peerUser = (p) => p?.userId ?? p?.peer?.userId ?? null;
const textOf = (v) => (typeof v === "string" ? v : v?.text ?? "");

/** One admin log event as a sentence. `users` maps id → raw user. */
export function describeAdminEvent(event, users) {
  const actor = who(users, event?.userId);
  const a = event?.action || {};
  const name = String(a._ || "").replace(/^channelAdminLogEventAction/, "");
  switch (name) {
    case "ChangeTitle": return `${actor} renamed the chat from “${a.prevValue}” to “${a.newValue}”`;
    case "ChangeAbout": return `${actor} changed the description`;
    case "ChangeUsername": return a.newValue ? `${actor} set the public link to t.me/${a.newValue}` : `${actor} made the chat private`;
    case "ChangeUsernames": return `${actor} changed the public links`;
    case "ChangePhoto": return `${actor} changed the chat photo`;
    case "ToggleInvites": return `${actor} ${a.newValue ? "allowed" : "stopped"} members adding people`;
    case "ToggleSignatures": return `${actor} turned signatures ${a.newValue ? "on" : "off"}`;
    case "UpdatePinned": return `${actor} pinned or unpinned a message`;
    case "EditMessage": return `${actor} edited a message`;
    case "DeleteMessage": return `${actor} deleted a message${textOf(a.message?.message) ? `: “${textOf(a.message.message).slice(0, 80)}”` : ""}`;
    case "ParticipantJoin": return `${actor} joined`;
    case "ParticipantLeave": return `${actor} left`;
    case "ParticipantInvite": return `${actor} added ${who(users, peerUser(a.participant))}`;
    case "ParticipantJoinByInvite": return `${actor} joined with an invite link`;
    case "ParticipantJoinByRequest": return `${actor} was approved to join`;
    case "ParticipantToggleBan": return `${actor} changed restrictions for ${who(users, peerUser(a.newParticipant) ?? peerUser(a.prevParticipant))}`;
    case "ParticipantToggleAdmin": return `${actor} changed admin rights for ${who(users, peerUser(a.newParticipant) ?? peerUser(a.prevParticipant))}`;
    case "DefaultBannedRights": return `${actor} changed what members can do`;
    case "ToggleSlowMode": return `${actor} set slow mode to ${slowModeLabel(a.newValue)}`;
    case "TogglePreHistoryHidden": return `${actor} ${a.newValue ? "hid" : "showed"} chat history for new members`;
    case "ToggleNoForwards": return `${actor} ${a.newValue ? "restricted" : "allowed"} saving content`;
    case "StopPoll": return `${actor} stopped a poll`;
    case "ChangeLinkedChat": return `${actor} changed the linked chat`;
    case "ChangeStickerSet": return `${actor} changed the group sticker set`;
    case "ChangeHistoryTTL": return `${actor} set auto-delete to ${a.newValue ? `${Math.round(a.newValue / 86400)} days` : "off"}`;
    case "ChangeAvailableReactions": return `${actor} changed the allowed reactions`;
    case "ExportedInviteDelete": return `${actor} deleted an invite link`;
    case "ExportedInviteRevoke": return `${actor} revoked an invite link`;
    case "ExportedInviteEdit": return `${actor} edited an invite link`;
    case "StartGroupCall": return `${actor} started a video chat`;
    case "DiscardGroupCall": return `${actor} ended the video chat`;
    case "ToggleForum": return `${actor} turned topics ${a.newValue ? "on" : "off"}`;
    case "CreateTopic": return `${actor} created topic “${a.topic?.title ?? ""}”`;
    case "EditTopic": return `${actor} edited topic “${a.newTopic?.title ?? ""}”`;
    case "DeleteTopic": return `${actor} deleted topic “${a.topic?.title ?? ""}”`;
    case "PinTopic": return `${actor} pinned or unpinned a topic`;
    case "ToggleAntiSpam": return `${actor} turned aggressive anti-spam ${a.newValue ? "on" : "off"}`;
    case "SendMessage": return `${actor} posted a message`;
    default: return `${actor}: ${name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase() || "an action"}`;
  }
}

/** Filter groups offered in the admin log, as channelAdminLogEventsFilter. */
export const ADMIN_LOG_FILTERS = [
  ["all", "All actions", null],
  ["members", "Members", { join: true, leave: true, invite: true }],
  ["restrictions", "Bans and restrictions", { ban: true, unban: true, kick: true, unkick: true }],
  ["admins", "Admin changes", { promote: true, demote: true }],
  ["info", "Chat info and settings", { info: true, settings: true }],
  ["messages", "Messages", { pinned: true, edit: true, delete: true }],
  ["invites", "Invite links", { invites: true }],
];

export function adminLogFilter(key) {
  const entry = ADMIN_LOG_FILTERS.find(([k]) => k === key);
  return entry?.[2] ? { _: "channelAdminLogEventsFilter", ...entry[2] } : undefined;
}
