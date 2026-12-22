// Telegram Communities (layer 233+) for the web: pure helpers, DOM-free.
// A community groups linked groups and channels under one name; ported from
// the rules of MelloGram's app/ui/communities.js and telegram/communities.rs.

/** A raw `community` / `communityForbidden` chat -> a summary, or null. */
export function communityOf(raw) {
  if (raw?._ !== "community" && raw?._ !== "communityForbidden") return null;
  return {
    id: String(raw.id),
    title: raw.title || "Community",
    input: { _: "inputChannel", channelId: raw.id, accessHash: raw.accessHash },
    forbidden: raw._ === "communityForbidden",
    creator: Boolean(raw.creator),
    left: Boolean(raw.left),
    collapsed: Boolean(raw.collapsedInDialogs),
    admin: Boolean(raw.creator || raw.adminRights),
    raw,
  };
}

/** "Workshop, News…": the names of a folded community's chats. */
export function foldedPreview(names, max = 3) {
  const list = names.filter(Boolean);
  if (!list.length) return "No chats yet";
  return list.length > max ? `${list.slice(0, max).join(", ")}…` : list.join(", ");
}

/**
 * Groups the shown chats by community, in the order the list shows them:
 * a community's header goes where its first chat is. Returns
 * [{ community, chats, unread, mutedUnread }] for communities that have chats
 * shown (or, when `all`, every known community).
 */
export function groupByCommunity(chats, communities, all = false) {
  const byId = new Map(communities.map((c) => [c.id, c]));
  const groups = new Map();
  for (const chat of chats) {
    const c = chat.communityId != null ? byId.get(String(chat.communityId)) : null;
    if (!c) continue;
    if (!groups.has(c.id)) groups.set(c.id, { community: c, chats: [], unread: 0, mutedUnread: 0 });
    const g = groups.get(c.id);
    g.chats.push(chat);
    if (chat.muted) g.mutedUnread += chat.unreadCount || 0;
    else g.unread += chat.unreadCount || 0;
  }
  if (all) for (const c of communities) if (!groups.has(c.id) && !c.left) groups.set(c.id, { community: c, chats: [], unread: 0, mutedUnread: 0 });
  return [...groups.values()];
}

/** The service line for a community action, or null for other actions. */
export function communityService(action, name, communities) {
  const c = action && communities?.get?.(String(action.communityId));
  const title = c ? `“${c.title}”` : "a community";
  if (action?._ === "messageActionChangeCommunity") {
    return action.communityId ? `${name || "An admin"} added this chat to ${title}` : `${name || "An admin"} removed this chat from its community`;
  }
  if (action?._ === "messageActionChatJoinedViaCommunity") return `${name || "Someone"} joined from ${title}`;
  return null;
}

export const MUTE_CHOICES = [
  ["1 hour", 3600],
  ["8 hours", 8 * 3600],
  ["2 days", 2 * 86400],
  ["Forever", Infinity],
];

/** mute_until for account.updateNotifySettings (0 = unmute). */
export function muteUntil(seconds, now = Date.now() / 1000) {
  if (!seconds) return 0;
  if (seconds === Infinity) return 2147483647;
  return Math.floor(now + seconds);
}

/** Why a new community's name/about can't be used, or null. */
export function communityProblem(title, about = "") {
  const t = String(title || "").trim();
  if (!t) return "Give the community a name.";
  if (t.length > 128) return "The name can be up to 128 characters.";
  if (String(about).length > 255) return "The description can be up to 255 characters.";
  return null;
}

/** A linked peer of communityFull -> { key, visible, canViewHistory } (key matches chat ids from listChats). */
export function linkedPeer(p) {
  const peer = p?.peer;
  const key = peer?._ === "peerChannel" ? String(-1000000000000 - Number(peer.channelId)) : peer?._ === "peerChat" ? String(-Number(peer.chatId)) : peer?._ === "peerUser" ? String(peer.userId) : null;
  const rawId = peer?.channelId ?? peer?.chatId ?? peer?.userId;
  return key ? { key, rawId: String(rawId), visible: p.visible?._ !== "boolFalse" && p.visible !== false, canViewHistory: Boolean(p.canViewHistory) } : null;
}
