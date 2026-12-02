import assert from "node:assert/strict";
import test from "node:test";

import { initials, messageTime, senderLine, unreadBadge } from "../public/chat-format.js";

test("initials survive single names, emoji and empty values", () => {
  assert.equal(initials("Ada Lovelace"), "AL");
  assert.equal(initials("MelloGram"), "M");
  assert.equal(initials("  ada   byron  lovelace "), "AL");
  assert.equal(initials("🦊 Fox"), "🦊F");
  assert.equal(initials(""), "?");
  assert.equal(initials(undefined), "?");
});

test("unread badges cap at 99+ and stay empty when read", () => {
  assert.equal(unreadBadge({ unreadCount: 0 }), "");
  assert.equal(unreadBadge({}), "");
  assert.equal(unreadBadge({ unreadCount: -3 }), "");
  assert.equal(unreadBadge({ unreadCount: 7 }), "7");
  assert.equal(unreadBadge({ unreadCount: 99 }), "99");
  assert.equal(unreadBadge({ unreadCount: 1400 }), "99+");
  assert.equal(unreadBadge({ unreadCount: 2.9 }), "2");
});

test("message times are 24-hour and invalid dates stay blank", () => {
  assert.match(messageTime(new Date(2026, 10, 28, 9, 5)), /^09:05$/);
  assert.match(messageTime("2026-11-28T21:30:00Z"), /^\d{2}:\d{2}$/);
  assert.equal(messageTime("not a date"), "");
  assert.equal(messageTime(undefined), "");
});

test("the sender line says You for outgoing messages", () => {
  const date = new Date(2026, 10, 28, 14, 4);
  assert.match(senderLine({ isOutgoing: true, date }), /^You · 14:04$/);
  assert.match(senderLine({ isOutgoing: false, date, sender: { displayName: "Ada" } }), /^Ada · 14:04$/);
  assert.match(senderLine({ isOutgoing: false, sender: {} }), /^Unknown$/);
});

test("desktop-parity helpers: avatar colour, list time, day label, subtitle, preview", async () => {
  const { avatarColor, AVATAR_COLORS, chatTime, dayLabel, chatSubtitle, chatPreview } = await import("../public/chat-format.js");
  assert.equal(avatarColor(9), AVATAR_COLORS[1]);
  assert.equal(avatarColor(-9), AVATAR_COLORS[1]);
  const now = new Date(2026, 10, 30, 18, 0);
  assert.equal(chatTime(new Date(2026, 10, 30, 9, 5), now), "09:05");
  assert.equal(chatTime(new Date(2026, 10, 28, 9, 5), now), "Sat");
  assert.equal(chatTime(new Date(2026, 9, 3), now), "3 Oct");
  assert.equal(chatTime(null, now), "");
  assert.equal(dayLabel(new Date(2026, 10, 30, 1), now), "Today");
  assert.equal(dayLabel(new Date(2026, 10, 29, 23), now), "Yesterday");
  assert.equal(chatSubtitle({ kind: "group", members: 48 }), "48 members");
  assert.equal(chatSubtitle({ kind: "group", members: null }), "Group");
  assert.equal(chatSubtitle({ kind: "user", status: "online", username: "ada" }), "online · @ada");
  assert.equal(chatSubtitle({ kind: "user" }), "Private chat");
  assert.equal(chatPreview({ lastText: "hi\n there", lastOutgoing: true }), "You: hi there");
  assert.equal(chatPreview({ lastText: "" }), "");
});

test("exact last-seen times are shown when Telegram shares them", async () => {
  const { chatSubtitle, lastSeenText } = await import("../public/chat-format.js");
  const now = new Date(2026, 11, 2, 18, 0);
  assert.equal(lastSeenText(new Date(2026, 11, 2, 14, 3), now), "today at 14:03");
  assert.equal(lastSeenText(new Date(2026, 11, 1, 9, 10), now), "yesterday at 09:10");
  assert.equal(lastSeenText(new Date(2026, 10, 28, 14, 3), now), "28 Nov at 14:03");
  assert.match(chatSubtitle({ kind: "user", status: "offline", lastSeen: Date.now(), username: "ada" }), /^last seen today at \d\d:\d\d · @ada$/);
  assert.equal(chatSubtitle({ kind: "user", status: "offline", lastSeen: null }), "last seen recently");
});
