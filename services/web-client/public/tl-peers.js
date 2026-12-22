// InputPeer conversions for raw Telegram calls (channels.*, users.*), which
// take InputChannel and InputUser rather than InputPeer. DOM-free.

export function inputChannelOf(peer) {
  if (peer?._ === "inputPeerChannel") return { _: "inputChannel", channelId: peer.channelId, accessHash: peer.accessHash };
  if (peer?._ === "inputPeerChannelFromMessage") return { _: "inputChannelFromMessage", peer: peer.peer, msgId: peer.msgId, channelId: peer.channelId };
  throw new Error("This works in supergroups and channels only.");
}

export function inputUserOf(peer) {
  switch (peer?._) {
    case "inputPeerSelf": return { _: "inputUserSelf" };
    case "inputPeerUser": return { _: "inputUser", userId: peer.userId, accessHash: peer.accessHash };
    case "inputPeerUserFromMessage": return { _: "inputUserFromMessage", peer: peer.peer, msgId: peer.msgId, userId: peer.userId };
    default: throw new Error("That is not a user.");
  }
}

/** An InputPeer for a raw user or chat object from a result's users/chats. */
export function inputPeerOfRaw(entity) {
  if (!entity) return null;
  if (entity._ === "user") return entity.accessHash != null ? { _: "inputPeerUser", userId: entity.id, accessHash: entity.accessHash } : null;
  if (entity._ === "channel") return entity.accessHash != null ? { _: "inputPeerChannel", channelId: entity.id, accessHash: entity.accessHash } : null;
  if (entity._ === "chat") return { _: "inputPeerChat", chatId: entity.id };
  return null;
}

/** "First Last", a title, or a fallback for a raw user or chat. */
export const rawName = (e) => (e ? [e.firstName, e.lastName].filter(Boolean).join(" ") || e.title || "Deleted account" : "Unknown");

/** Maps a result's users and chats by string id. */
export function entityIndex(result) {
  const users = new Map((result?.users || []).map((u) => [String(u.id), u]));
  const chats = new Map((result?.chats || []).map((c) => [String(c.id), c]));
  return { users, chats, user: (id) => users.get(String(id)), chat: (id) => chats.get(String(id)) };
}
