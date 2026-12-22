// Message-level helpers shared by the conversation modules: reply keyboards,
// bot command menus, history windows around a message, quotes, comment
// counts, read receipts, multi-select and forum topics. DOM-free so
// `node --test` covers them.

/**
 * The reply keyboard a chat currently shows: the newest message that set or
 * removed one decides. `messages` may be in any order; each is an mtcute
 * message (or anything with `id`, `isOutgoing` and `raw.replyMarkup`).
 */
export function activeReplyKeyboard(messages) {
  let newest = null;
  for (const m of messages || []) {
    const markup = m?.raw?.replyMarkup;
    if (!markup || m.isOutgoing) continue;
    if (!["replyKeyboardMarkup", "replyKeyboardHide", "replyKeyboardForceReply"].includes(markup._)) continue;
    if (!newest || m.id > newest.id) newest = m;
  }
  const markup = newest?.raw?.replyMarkup;
  if (!markup || markup._ !== "replyKeyboardMarkup") return null;
  return {
    messageId: newest.id,
    rows: (markup.rows || []).map((r) => (r.buttons || []).map((b) => ({ text: String(b.text ?? ""), action: keyboardAction(b) }))),
    resize: Boolean(markup.resize),
    singleUse: Boolean(markup.singleUse),
    placeholder: markup.placeholder || "",
  };
}

/** What a reply-keyboard button does in the browser. */
export function keyboardAction(button) {
  switch (button?._) {
    case "keyboardButton": return { kind: "text" };
    case "keyboardButtonRequestPhone": return { kind: "unsupported", why: "Sharing your phone number is only offered in Telegram's own apps." };
    case "keyboardButtonRequestGeoLocation": return { kind: "unsupported", why: "Sharing your location is not available on the web." };
    case "keyboardButtonRequestPoll": return { kind: "poll" };
    case "keyboardButtonWebView": case "keyboardButtonSimpleWebView": return /^https:\/\//i.test(button.url || "") ? { kind: "webView", url: button.url } : { kind: "unsupported", why: "This mini app has no safe address." };
    case "keyboardButtonRequestPeer": case "inputKeyboardButtonRequestPeer": return { kind: "unsupported", why: "Sharing a chat with a bot is not available on the web yet." };
    default: return { kind: "text" };
  }
}

/** Bot commands from users.getFullUser / channels.getFullChannel botInfo, de-duplicated. */
export function commandList(botInfos, bots = new Map()) {
  const seen = new Set();
  const out = [];
  for (const info of [].concat(botInfos || [])) {
    for (const c of info?.commands || []) {
      const command = String(c.command || "");
      if (!/^[a-z0-9_]{1,32}$/i.test(command) || seen.has(command)) continue;
      seen.add(command);
      const bot = bots.get?.(String(info.userId));
      out.push({ command, description: String(c.description || ""), bot: bot?.username || "" });
    }
  }
  return out;
}

/** In a group with several bots, commands are addressed as /cmd@bot. */
export const commandText = (c, group) => `/${c.command}${group && c.bot ? `@${c.bot}` : ""}`;

/** getHistory parameters that put `id` in the middle of a page. */
export function aroundWindow(id, limit = 40) {
  const size = Math.max(2, Math.min(100, Math.floor(limit)));
  return { offset: { id: Math.floor(id), date: 0 }, addOffset: -Math.floor(size / 2), limit: size };
}

/** The quoted fragment of a reply, if the sender quoted part of the message. */
export function quoteOf(message) {
  const header = message?.raw?.replyTo;
  if (header?._ !== "messageReplyHeader" || !header.quote || !header.quoteText) return null;
  return { text: String(header.quoteText), entities: header.quoteEntities || [], offset: header.quoteOffset ?? null };
}

/** Reply parameters for sending: plain reply, quote, or into a topic/comment thread. */
export function replyParams({ replyTo, quote, thread } = {}) {
  if (!replyTo && !thread) return undefined;
  const out = { _: "inputReplyToMessage", replyToMsgId: replyTo || thread.replyTo };
  if (thread?.topId && (replyTo || thread.replyTo) !== thread.topId) out.topMsgId = thread.topId;
  if (quote?.text) {
    out.quoteText = quote.text.slice(0, 1024);
    if (quote.entities?.length) out.quoteEntities = quote.entities;
    if (Number.isInteger(quote.offset)) out.quoteOffset = quote.offset;
  }
  return out;
}

/** Comment or reply count under a channel post, from `raw.replies`. */
export function commentsOf(message) {
  const r = message?.raw?.replies;
  if (r?._ !== "messageReplies" || !r.comments) return null;
  return { count: r.replies || 0, channelId: r.channelId ?? null, maxId: r.maxId ?? null, readMaxId: r.readMaxId ?? null };
}

/** "Read at 14:05" / "Read yesterday" from a unix time. */
export function readLabel(unix, now = Date.now()) {
  if (!unix) return "Read";
  const d = new Date(unix * 1000);
  const today = new Date(now);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, today)) return `Read today at ${time}`;
  const y = new Date(today);
  y.setDate(y.getDate() - 1);
  if (sameDay(d, y)) return `Read yesterday at ${time}`;
  return `Read ${d.toLocaleDateString()} at ${time}`;
}

/** What can be done with a set of selected messages. */
export function selectionActions(messages, { canDeleteOthers = false } = {}) {
  const list = [...(messages || [])];
  const protectedContent = list.some((m) => m?.raw?.noforwards || m?.chat?.raw?.noforwards);
  return {
    count: list.length,
    forward: list.length > 0 && !protectedContent,
    copy: list.some((m) => m?.text) && !protectedContent,
    delete: list.length > 0 && (canDeleteOthers || list.every((m) => m?.isOutgoing)),
  };
}

/** Selected messages as plain text, oldest first, the way Telegram copies them. */
export function selectionText(messages) {
  return [...(messages || [])]
    .sort((a, b) => a.id - b.id)
    .filter((m) => m?.text)
    .map((m) => {
      const who = m.isOutgoing ? "You" : m.sender?.displayName || "";
      const when = m.date instanceof Date ? m.date.toLocaleString() : "";
      return `[${when}] ${who}: ${m.text}`;
    })
    .join("\n\n");
}

/** Forum topic icon colours Telegram accepts. */
export const TOPIC_COLORS = [0x6fb9f0, 0xffd67e, 0xcb86db, 0x8eee98, 0xff93b2, 0xfb6f5f];
export const topicColor = (c) => `#${(Number(c) || TOPIC_COLORS[0]).toString(16).padStart(6, "0")}`;

/** Topics from a getForumTopics result, pinned first, then newest activity. */
export function sortTopics(topics) {
  return [...(topics || [])].filter((t) => t?._ === "forumTopic").sort((a, b) => (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) || ((b.topMessage || 0) - (a.topMessage || 0)));
}

/** Readers from messages.getMessageReadParticipants, newest first. */
export const sortReaders = (list) => [...(list || [])].map((r) => ({ userId: r.userId, date: r.date || 0 })).sort((a, b) => b.date - a.date);

/** Reactions list rows from messages.getMessageReactionsList. */
export function reactionRows(result) {
  const users = new Map((result?.users || []).map((u) => [String(u.id), u]));
  const chats = new Map((result?.chats || []).map((c) => [String(c.id), c]));
  return (result?.reactions || []).map((r) => {
    const p = r.peerId || {};
    const entity = p.userId != null ? users.get(String(p.userId)) : chats.get(String(p.channelId ?? p.chatId));
    const name = entity ? ([entity.firstName, entity.lastName].filter(Boolean).join(" ") || entity.title || "Deleted account") : "Someone";
    const emoji = r.reaction?._ === "reactionEmoji" ? r.reaction.emoticon : r.reaction?._ === "reactionPaid" ? "⭐" : "✨";
    return { name, emoji, date: r.date || 0 };
  });
}
