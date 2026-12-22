// Chat folders (Telegram dialog filters): which chats a folder shows, and the
// TL objects for creating, editing and reordering folders. DOM-free so
// `node --test` covers it.
//
// Chat ids use mtcute's "marked" form: users are positive, basic groups are
// -id, and channels and supergroups are -1000000000000 - id.

export const MAX_TITLE = 12;
export const MAX_PEERS = 100;
/** Folder ids 0 (All chats) and 1 (Archive) are reserved by Telegram. */
export const FIRST_FOLDER_ID = 2;
export const LAST_FOLDER_ID = 255;

const CHANNEL_SHIFT = 1000000000000;

/** The marked chat id of an InputPeer or Peer. */
export function markedId(peer, selfId) {
  switch (peer?._) {
    case "inputPeerSelf": return selfId != null ? Number(selfId) : null;
    case "inputPeerUser": case "inputPeerUserFromMessage": case "peerUser": return Number(peer.userId);
    case "inputPeerChat": case "peerChat": return -Number(peer.chatId);
    case "inputPeerChannel": case "inputPeerChannelFromMessage": case "peerChannel": return -CHANNEL_SHIFT - Number(peer.channelId);
    default: return null;
  }
}

/** A folder's title as plain text (it is TextWithEntities in current layers). */
export const folderTitle = (folder) => (typeof folder?.title === "string" ? folder.title : folder?.title?.text ?? "");

/** True for folders that list chats (not the "All chats" placeholder). */
export const isUserFolder = (folder) => folder?._ === "dialogFilter" || folder?._ === "dialogFilterChatlist";

const idSet = (peers, selfId) => new Set((peers || []).map((p) => markedId(p, selfId)).filter((n) => n != null).map(String));

/**
 * Whether `chat` belongs in `folder`. `chat` is the page's chat row:
 * { id, kind: "user"|"group"|"channel", bot, contact, muted, archived, unreadCount, self }.
 * Explicitly added chats are always shown, explicitly removed ones never; the
 * type and state rules apply to everything else.
 */
export function chatInFolder(chat, folder, selfId) {
  if (!isUserFolder(folder) || !chat) return false;
  const id = String(chat.id);
  if (idSet(folder.excludePeers, selfId).has(id)) return false;
  if (idSet(folder.pinnedPeers, selfId).has(id) || idSet(folder.includePeers, selfId).has(id)) return true;
  if (folder._ === "dialogFilterChatlist") return false;
  if (folder.excludeMuted && chat.muted) return false;
  if (folder.excludeRead && !(chat.unreadCount > 0) && !chat.markedUnread) return false;
  if (folder.excludeArchived && chat.archived) return false;
  if (chat.kind === "channel") return Boolean(folder.broadcasts);
  if (chat.kind === "group") return Boolean(folder.groups);
  if (chat.bot) return Boolean(folder.bots);
  return chat.contact || chat.self ? Boolean(folder.contacts) : Boolean(folder.nonContacts);
}

/** Pinned chats of a folder first, in the folder's order, then the rest in list order. */
export function orderInFolder(chats, folder, selfId) {
  const pinned = (folder?.pinnedPeers || []).map((p) => String(markedId(p, selfId)));
  const rank = new Map(pinned.map((id, i) => [id, i]));
  const shown = chats.filter((c) => chatInFolder(c, folder, selfId));
  return [...shown.filter((c) => rank.has(String(c.id))).sort((a, b) => rank.get(String(a.id)) - rank.get(String(b.id))), ...shown.filter((c) => !rank.has(String(c.id)))];
}

/** Unread chats in a folder, for its tab badge. */
export const folderUnread = (chats, folder, selfId) => chats.filter((c) => (c.unreadCount > 0 || c.markedUnread) && !c.muted && chatInFolder(c, folder, selfId)).length;

/** A free folder id. */
export function nextFolderId(folders) {
  const used = new Set((folders || []).map((f) => f?.id));
  for (let id = FIRST_FOLDER_ID; id <= LAST_FOLDER_ID; id++) if (!used.has(id)) return id;
  throw new Error("No more folders can be created.");
}

export const FOLDER_TYPES = [
  ["contacts", "Contacts"], ["nonContacts", "Non-contacts"], ["groups", "Groups"], ["broadcasts", "Channels"], ["bots", "Bots"],
];
export const FOLDER_EXCLUDES = [["excludeMuted", "Muted"], ["excludeRead", "Read"], ["excludeArchived", "Archived"]];

/** Problems with a folder draft, or an empty list. */
export function folderProblems(draft) {
  const problems = [];
  const title = String(draft?.title ?? "").trim();
  if (!title) problems.push("Give the folder a name.");
  if ([...title].length > MAX_TITLE) problems.push(`Folder names are at most ${MAX_TITLE} characters.`);
  const types = FOLDER_TYPES.some(([k]) => draft?.flags?.[k]);
  if (!types && !(draft?.include?.length)) problems.push("Choose chat types or add at least one chat.");
  if ((draft?.include?.length || 0) + (draft?.pinned?.length || 0) > MAX_PEERS) problems.push(`A folder can hold at most ${MAX_PEERS} chosen chats.`);
  if ((draft?.exclude?.length || 0) > MAX_PEERS) problems.push(`At most ${MAX_PEERS} chats can be excluded.`);
  return problems;
}

/**
 * The dialogFilter TL object for a draft:
 * { id, title, emoticon, flags: {contacts, …, excludeMuted, …}, include, exclude, pinned }
 * where include/exclude/pinned are InputPeers.
 */
export function folderTL(draft) {
  const problems = folderProblems(draft);
  if (problems.length) throw new Error(problems[0]);
  const out = {
    _: "dialogFilter",
    id: draft.id,
    title: { _: "textWithEntities", text: String(draft.title).trim(), entities: [] },
    pinnedPeers: draft.pinned || [],
    includePeers: draft.include || [],
    excludePeers: draft.exclude || [],
  };
  if (draft.emoticon) out.emoticon = String(draft.emoticon).slice(0, 8);
  for (const [k] of [...FOLDER_TYPES, ...FOLDER_EXCLUDES]) if (draft.flags?.[k]) out[k] = true;
  return out;
}

/** A draft from an existing folder, for the editor. */
export function folderDraft(folder) {
  const flags = {};
  for (const [k] of [...FOLDER_TYPES, ...FOLDER_EXCLUDES]) flags[k] = Boolean(folder?.[k]);
  return {
    id: folder?.id,
    title: folderTitle(folder),
    emoticon: folder?.emoticon || "",
    flags,
    include: [...(folder?.includePeers || [])],
    exclude: [...(folder?.excludePeers || [])],
    pinned: [...(folder?.pinnedPeers || [])],
  };
}

/** Moves one item in a list; used to reorder folders before messages.updateDialogFiltersOrder. */
export function moveItem(list, from, to) {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const [item] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, item);
  return out;
}
