// Small pure helpers for the chat console. Kept DOM-free so `node --test` can
// cover them without a browser.

/** One or two initials for an avatar, safe for emoji and empty names. */
export function initials(name) {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  const first = [...parts[0]][0] ?? "";
  const last = parts.length > 1 ? [...parts.at(-1)][0] ?? "" : "";
  return (first + last).toUpperCase() || "?";
}

/** Unread badge text, or "" when nothing is unread. */
export function unreadBadge(chat) {
  const count = Math.max(0, Math.trunc(Number(chat?.unreadCount) || 0));
  if (!count) return "";
  return count > 99 ? "99+" : String(count);
}

/** 24-hour clock time for a message, or "" for an invalid date. */
export function messageTime(date) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return "";
  return value.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/** The sender line above a message: "You" for your own, otherwise the name. */
export function senderLine(message) {
  const name = message?.isOutgoing ? "You" : (message?.sender?.displayName || "Unknown");
  const time = messageTime(message?.date);
  return time ? `${name} · ${time}` : name;
}

/** The desktop app's avatar palette, picked by chat id so colours match across clients. */
export const AVATAR_COLORS = ["#e17076", "#7bc862", "#e5ca77", "#65aadd", "#a695e7", "#ee7aae", "#6ec9cb", "#faa774"];
export function avatarColor(id) {
  const n = Math.abs(Number(id)) || 0;
  return AVATAR_COLORS[n % AVATAR_COLORS.length];
}

/** Chat-list time: clock for today, weekday this week, otherwise "3 Nov". */
export function chatTime(value, now = new Date()) {
  if (value == null) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === now.toDateString()) return messageTime(date);
  const days = (now - date) / 86400000;
  if (days >= 0 && days < 6) return date.toLocaleDateString("en-GB", { weekday: "short" });
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** Day divider text in a conversation, as the desktop app shows it. */
export function dayLabel(value, now = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
}

/** Header subtitle under the chat name. */
export function chatSubtitle(chat) {
  if (!chat) return "";
  if (chat.kind === "channel") {
    return Number.isInteger(chat.members) ? `${chat.members.toLocaleString("en-GB")} subscriber${chat.members === 1 ? "" : "s"}` : "Channel";
  }
  if (chat.kind === "group") {
    return Number.isInteger(chat.members) ? `${chat.members.toLocaleString("en-GB")} member${chat.members === 1 ? "" : "s"}` : "Group";
  }
  if (chat.bot) return "bot";
  if (chat.status === "offline" && chat.lastSeen != null) {
    const handle = chat.username ? ` · @${chat.username}` : "";
    return `last seen ${lastSeenText(chat.lastSeen)}${handle}`;
  }
  const status = {
    online: "online", offline: "last seen recently", recently: "last seen recently",
    within_week: "last seen within a week", within_month: "last seen within a month", long_time_ago: "last seen a long time ago",
  }[chat.status];
  const handle = chat.username ? `@${chat.username}` : "";
  return [status, handle].filter(Boolean).join(" · ") || "Private chat";
}

/** "today at 14:03", "yesterday at 09:10" or "28 Nov at 14:03", like desktop. */
export function lastSeenText(value, now = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "recently";
  const clock = messageTime(date);
  if (date.toDateString() === now.toDateString()) return `today at ${clock}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `yesterday at ${clock}`;
  return `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} at ${clock}`;
}

/** One-line preview under the chat name: "You: …" for your own last message. */
export function chatPreview(chat) {
  const text = String(chat?.lastText ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return chat.lastOutgoing ? `You: ${text}` : text;
}
