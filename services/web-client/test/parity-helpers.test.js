import assert from "node:assert/strict";
import test from "node:test";

import { MiB, KiB, MAX_FILE, BIG_FILE, fetchPages, formatBytes, memorySink, planPages, planUpload, progressLabel, validPage } from "../public/media-paging.js";
import { linkFor, messageLink, parseInlineQuery, parseTmeLink } from "../public/link-parse.js";
import { MAX_ACCOUNTS, PRIMARY_DB, REGISTRY_KEY, addAccount, others, readAccounts, rememberUser, removeAccount, switchTo, validDb, writeAccounts } from "../public/accounts-store.js";
import { ADMIN_RIGHTS, SLOW_MODE, adminLogFilter, adminRightsTL, allowedPermissions, banUntil, bannedRightsTL, describeAdminEvent, grantedRights, kickRightsTL, participantsFilter, rightsFor, slowModeLabel } from "../public/admin-rights.js";
import { activeReplyKeyboard, aroundWindow, commandList, commandText, commentsOf, keyboardAction, quoteOf, reactionRows, readLabel, replyParams, selectionActions, selectionText, sortReaders, sortTopics, topicColor } from "../public/thread-tools.js";
import { chatInFolder, folderDraft, folderProblems, folderTL, folderTitle, folderUnread, markedId, moveItem, nextFolderId, orderInFolder } from "../public/folder-rules.js";

// ---- media paging ----------------------------------------------------------------

test("download pages follow upload.getFile's offset and limit rules", () => {
  assert.equal(validPage(0, MiB), true);
  assert.equal(validPage(MiB, 512 * KiB), true);
  assert.equal(validPage(512 * KiB, 512 * KiB), true);
  assert.equal(validPage(512 * KiB, MiB), false, "crosses a 1 MiB boundary");
  assert.equal(validPage(1000, 4096), false, "offset not 4 KiB aligned");
  assert.equal(validPage(0, 3 * 4096), false, "limit does not divide 1 MiB");
  assert.equal(validPage(0, 2 * MiB), false);
  assert.equal(validPage(-4096, 4096), false);
  const pages = planPages(2 * MiB + 5);
  assert.deepEqual(pages.map((p) => p.offset), [0, MiB, 2 * MiB]);
  for (const p of pages) assert.equal(validPage(p.offset, p.limit), true);
  assert.deepEqual(planPages(0), []);
  assert.throws(() => planPages(-1));
});

test("uploads use big-file parts above 10 MiB and stay inside Telegram's part limits", () => {
  assert.deepEqual(planUpload(1000), { partSize: 128 * KiB, parts: 1, big: false });
  assert.equal(planUpload(BIG_FILE + 1).big, true);
  const big = planUpload(MAX_FILE);
  assert.equal(big.partSize, 512 * KiB);
  assert.ok(big.parts <= 4000);
  assert.equal((512 * KiB) % big.partSize, 0);
  assert.throws(() => planUpload(MAX_FILE + 1), /limited/);
  assert.ok(planUpload(MAX_FILE + 1, { premium: true }).parts <= 8000);
  assert.throws(() => planUpload(0));
});

test("paged downloads arrive in order, retry a dropped page and report progress", async () => {
  const size = 3 * MiB + 100;
  const source = new Uint8Array(size).map((_, i) => i % 251);
  const failures = new Map([[MiB, 2]]); // the second page fails twice, like a relay reset
  const asked = [];
  const written = [];
  const progress = [];
  const total = await fetchPages({
    size,
    backoff: 1,
    async fetchPage(offset, limit) {
      asked.push(offset);
      if (failures.get(offset) > 0) { failures.set(offset, failures.get(offset) - 1); throw new Error("connection closed"); }
      // Finish out of order: later pages return first.
      await new Promise((r) => setTimeout(r, offset === 0 ? 5 : 0));
      return source.slice(offset, offset + limit);
    },
    async write(bytes, page) { written.push(page.offset); assert.equal(bytes[0], source[page.offset]); },
    onProgress(done) { progress.push(done); },
  });
  assert.equal(total, size);
  assert.deepEqual(written, [0, MiB, 2 * MiB, 3 * MiB]);
  assert.equal(asked.filter((o) => o === MiB).length, 3);
  assert.equal(progress.at(-1), size);
});

test("paged downloads give up after the retry budget and reject short pages", async () => {
  await assert.rejects(fetchPages({ size: MiB, backoff: 1, retries: 2, fetchPage: async () => { throw new Error("gone"); }, write: async () => {} }), /gone/);
  await assert.rejects(fetchPages({ size: MiB, backoff: 1, retries: 1, fetchPage: async () => new Uint8Array(10), write: async () => {} }), /short page/);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(fetchPages({ size: MiB, signal: abort.signal, fetchPage: async () => new Uint8Array(MiB), write: async () => {} }));
});

test("memory sinks build an opaque blob and refuse to grow past their limit", async () => {
  const sink = memorySink("application/octet-stream", 8);
  await sink.write(new Uint8Array([1, 2, 3]));
  const blob = await sink.close();
  assert.equal(blob.type, "application/octet-stream");
  assert.equal(blob.size, 3);
  const small = memorySink("x", 2);
  await assert.rejects(small.write(new Uint8Array(3)), /memory/);
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(5 * MiB), "5.0 MB");
  assert.match(progressLabel(MiB, 4 * MiB), /^25% /);
});

// ---- t.me links ---------------------------------------------------------------------

test("t.me links parse into what they open", () => {
  assert.deepEqual(parseTmeLink("https://t.me/durov"), { kind: "user", name: "durov" });
  assert.deepEqual(parseTmeLink("t.me/telegram/42"), { kind: "user", name: "telegram", post: 42 });
  assert.deepEqual(parseTmeLink("https://t.me/somegroup/7/99"), { kind: "user", name: "somegroup", thread: 7, post: 99 });
  assert.deepEqual(parseTmeLink("https://t.me/channel/5?comment=12"), { kind: "user", name: "channel", post: 5, comment: 12 });
  assert.deepEqual(parseTmeLink("https://t.me/somebot?start=ref_1"), { kind: "user", name: "somebot", start: "ref_1" });
  assert.deepEqual(parseTmeLink("https://t.me/+AbCdEf123"), { kind: "invite", hash: "AbCdEf123" });
  assert.deepEqual(parseTmeLink("https://telegram.me/joinchat/AbCdEf123"), { kind: "invite", hash: "AbCdEf123" });
  assert.deepEqual(parseTmeLink("https://t.me/addstickers/Animals"), { kind: "stickers", name: "Animals" });
  assert.deepEqual(parseTmeLink("https://t.me/c/1234567/89"), { kind: "private-post", channelId: 1234567, post: 89 });
  assert.deepEqual(parseTmeLink("https://t.me/c/1234567/3/89"), { kind: "private-post", channelId: 1234567, thread: 3, post: 89 });
  assert.deepEqual(parseTmeLink("https://t.me/durov/s/5"), { kind: "story", name: "durov", id: 5 });
  assert.deepEqual(parseTmeLink("https://durov.t.me/"), { kind: "user", name: "durov" });
  assert.deepEqual(parseTmeLink("tg://resolve?domain=durov&post=3"), { kind: "user", name: "durov", post: 3 });
  assert.deepEqual(parseTmeLink("tg://join?invite=AbCdEf123"), { kind: "invite", hash: "AbCdEf123" });
  assert.deepEqual(parseTmeLink("https://t.me/addlist/abc-1"), { kind: "folder", slug: "abc-1" });
});

test("t.me parsing refuses lookalikes and flags links that must not be followed", () => {
  for (const bad of ["https://t.me.evil.example/durov", "https://evil.example/t.me/durov", "javascript:alert(1)", "https://user:pw@t.me/durov",
    "https://t.me/", "https://t.me/ab", "https://t.me/iv?url=x", "ftp://t.me/durov", "https://t.me:8443/durov", "", null]) {
    assert.equal(parseTmeLink(bad), null, String(bad));
  }
  assert.equal(parseTmeLink("https://t.me/proxy?server=1.2.3.4").kind, "proxy");
  assert.equal(parseTmeLink("https://t.me/login/12345").kind, "login-code");
  assert.equal(parseTmeLink("tg://login?code=1").kind, "login-code");
});

test("message links are rebuilt for public and private chats", () => {
  assert.equal(messageLink({ username: "news", kind: "channel", id: -1000000000001 }, 5), "https://t.me/news/5");
  assert.equal(messageLink({ kind: "group", id: -1000000000123 }, 9), "https://t.me/c/123/9");
  assert.equal(messageLink({ kind: "group", id: -1000000000123 }, 9, 4), "https://t.me/c/123/4/9");
  assert.equal(messageLink({ kind: "user", id: 5 }, 9), null);
  assert.equal(messageLink({ kind: "group", id: -55 }, 9), null);
  assert.equal(linkFor({ kind: "invite", hash: "x1y2" }), "https://t.me/+x1y2");
});

test("inline bot queries are only '@bot ' at the start of the message", () => {
  assert.deepEqual(parseInlineQuery("@gif cats"), { bot: "gif", query: "cats" });
  assert.deepEqual(parseInlineQuery("@vid "), { bot: "vid", query: "" });
  assert.equal(parseInlineQuery("hello @gif cats"), null);
  assert.equal(parseInlineQuery("@gif"), null);
  assert.equal(parseInlineQuery("@1bad query"), null);
});

// ---- accounts -------------------------------------------------------------------------

const memoryStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: m };
};

test("the account registry keeps database names and display names only", () => {
  const storage = memoryStorage();
  let state = readAccounts(storage);
  assert.deepEqual(state, { active: PRIMARY_DB, list: [{ db: PRIMARY_DB, name: "", username: "" }] });
  state = rememberUser(state, PRIMARY_DB, { displayName: "Ada", username: "ada", phone: "+15550100" });
  state = addAccount(state, "a1b2c3d4");
  assert.equal(state.active, "mellogram-web-a1b2c3d4");
  writeAccounts(storage, state);
  const stored = storage.raw.get(REGISTRY_KEY);
  assert.doesNotMatch(stored, /15550100/);
  assert.deepEqual(readAccounts(storage), state);
  assert.deepEqual(others(state).map((a) => a.name), ["Ada"]);
  assert.equal(switchTo(state, PRIMARY_DB).active, PRIMARY_DB);
  assert.throws(() => switchTo(state, "mellogram-web-nothere"));
});

test("the registry repairs bad input and enforces the account limit", () => {
  const storage = memoryStorage();
  storage.setItem(REGISTRY_KEY, JSON.stringify({ active: "evil", list: [{ db: "../other" }, { db: "mellogram-web-good1", name: "B" }, { db: "mellogram-web-good1" }] }));
  const state = readAccounts(storage);
  assert.equal(state.active, PRIMARY_DB);
  assert.deepEqual(state.list.map((a) => a.db), [PRIMARY_DB, "mellogram-web-good1"]);
  storage.setItem(REGISTRY_KEY, "{not json");
  assert.equal(readAccounts(storage).list.length, 1);
  let full = readAccounts(memoryStorage());
  for (let i = 1; i < MAX_ACCOUNTS; i++) full = addAccount(full, `acct${i}xx`);
  assert.throws(() => addAccount(full, "onemore1"), /Up to/);
  assert.throws(() => addAccount(readAccounts(memoryStorage()), "x"), /reserve/);
  assert.equal(validDb("mellogram-web"), true);
  assert.equal(validDb("mellogram-web-UPPER1"), false);
});

test("removing an account falls back to another signed-in account", () => {
  let state = rememberUser(readAccounts(memoryStorage()), PRIMARY_DB, { displayName: "Ada" });
  state = addAccount(state, "second1");
  state = rememberUser(state, "mellogram-web-second1", { displayName: "Bo" });
  const after = removeAccount(state, "mellogram-web-second1");
  assert.equal(after.active, PRIMARY_DB);
  assert.equal(after.list.length, 1);
  const primaryGone = removeAccount(switchTo(state, PRIMARY_DB), PRIMARY_DB);
  assert.equal(primaryGone.active, "mellogram-web-second1");
  assert.equal(primaryGone.list.find((a) => a.db === PRIMARY_DB).name, "");
});

// ---- admin tools ------------------------------------------------------------------------

test("admin rights and member permissions become Telegram TL objects", () => {
  const rights = adminRightsTL(["deleteMessages", "banUsers"]);
  assert.equal(rights._, "chatAdminRights");
  assert.equal(rights.deleteMessages, true);
  assert.equal(rights.other, true);
  assert.equal(rights.addAdmins, undefined);
  assert.deepEqual(grantedRights(rights), ["deleteMessages", "banUsers"]);
  assert.deepEqual(adminRightsTL([]), { _: "chatAdminRights" });
  assert.ok(rightsFor("channel").some(([k]) => k === "postMessages"));
  assert.ok(!rightsFor("group").some(([k]) => k === "postMessages"));
  assert.ok(ADMIN_RIGHTS.length > 10);

  const readOnly = bannedRightsTL([]);
  assert.equal(readOnly.sendMessages, true);
  assert.equal(readOnly.sendMedia, true);
  assert.equal(readOnly.sendGifs, true);
  assert.equal(readOnly.viewMessages, undefined, "restricting never removes someone");
  const textOnly = bannedRightsTL(["sendPlain"], 1234.9);
  assert.equal(textOnly.untilDate, 1234);
  assert.equal(textOnly.sendPlain, undefined);
  assert.equal(textOnly.sendMessages, undefined);
  assert.deepEqual(allowedPermissions(textOnly), ["sendPlain"]);
  assert.deepEqual(allowedPermissions({ sendMedia: true }).includes("sendPhotos"), false);
  assert.equal(kickRightsTL().viewMessages, true);
});

test("slow mode, ban durations and participant filters", () => {
  assert.deepEqual(SLOW_MODE.map(slowModeLabel), ["Off", "10s", "30s", "1m", "5m", "15m", "1h"]);
  assert.equal(banUntil("forever"), 0);
  assert.equal(banUntil("1d", 1_000_000), 1000 + 86400);
  assert.deepEqual(participantsFilter("admins"), { _: "channelParticipantsAdmins" });
  assert.deepEqual(participantsFilter("banned", "x"), { _: "channelParticipantsKicked", q: "x" });
  assert.deepEqual(participantsFilter("recent", "bo"), { _: "channelParticipantsSearch", q: "bo" });
  assert.deepEqual(participantsFilter("recent"), { _: "channelParticipantsRecent" });
  assert.equal(adminLogFilter("all"), undefined);
  assert.equal(adminLogFilter("admins").promote, true);
});

test("admin log events read as sentences", () => {
  const users = new Map([["1", { firstName: "Ada" }], ["2", { firstName: "Bo", lastName: "C" }]]);
  assert.equal(describeAdminEvent({ userId: 1, action: { _: "channelAdminLogEventActionChangeTitle", prevValue: "A", newValue: "B" } }, users), "Ada renamed the chat from “A” to “B”");
  assert.equal(describeAdminEvent({ userId: 1, action: { _: "channelAdminLogEventActionToggleSlowMode", newValue: 60 } }, users), "Ada set slow mode to 1m");
  assert.equal(describeAdminEvent({ userId: 1, action: { _: "channelAdminLogEventActionParticipantToggleBan", newParticipant: { _: "channelParticipantBanned", peer: { _: "peerUser", userId: 2 } } } }, users), "Ada changed restrictions for Bo C");
  assert.match(describeAdminEvent({ userId: 9, action: { _: "channelAdminLogEventActionSomethingNew" } }, users), /^user 9: something new$/);
});

// ---- conversation helpers ------------------------------------------------------------------

test("the newest bot keyboard wins, and a hide removes it", () => {
  const kb = (id, markup, out = false) => ({ id, isOutgoing: out, raw: { replyMarkup: markup } });
  const show = { _: "replyKeyboardMarkup", resize: true, rows: [{ buttons: [{ _: "keyboardButton", text: "Yes" }, { _: "keyboardButtonRequestPhone", text: "Phone" }] }] };
  const active = activeReplyKeyboard([kb(5, show), kb(2, { _: "replyKeyboardHide" }), kb(9, show, true)]);
  assert.equal(active.messageId, 5);
  assert.deepEqual(active.rows[0].map((b) => [b.text, b.action.kind]), [["Yes", "text"], ["Phone", "unsupported"]]);
  assert.equal(activeReplyKeyboard([kb(5, show), kb(6, { _: "replyKeyboardHide" })]), null);
  assert.equal(activeReplyKeyboard([kb(1, { _: "replyInlineMarkup", rows: [] })]), null);
  assert.equal(keyboardAction({ _: "keyboardButtonRequestGeoLocation" }).kind, "unsupported");
});

test("bot commands are listed once and addressed in groups", () => {
  const list = commandList([{ userId: 1, commands: [{ command: "start", description: "Begin" }, { command: "bad command" }] }, { userId: 2, commands: [{ command: "start" }, { command: "help", description: "Help" }] }],
    new Map([["1", { username: "abot" }], ["2", { username: "bbot" }]]));
  assert.deepEqual(list.map((c) => c.command), ["start", "help"]);
  assert.equal(commandText(list[1], true), "/help@bbot");
  assert.equal(commandText(list[1], false), "/help");
});

test("jumping loads a window around the message", () => {
  assert.deepEqual(aroundWindow(500, 40), { offset: { id: 500, date: 0 }, addOffset: -20, limit: 40 });
  assert.equal(aroundWindow(1, 1000).limit, 100);
});

test("quotes, reply parameters and comment counts come from the raw message", () => {
  assert.deepEqual(quoteOf({ raw: { replyTo: { _: "messageReplyHeader", quote: true, quoteText: "hi", quoteOffset: 3 } } }), { text: "hi", entities: [], offset: 3 });
  assert.equal(quoteOf({ raw: { replyTo: { _: "messageReplyHeader", replyToMsgId: 4 } } }), null);
  assert.deepEqual(replyParams({ replyTo: 7, quote: { text: "part", offset: 2 } }), { _: "inputReplyToMessage", replyToMsgId: 7, quoteText: "part", quoteOffset: 2 });
  assert.deepEqual(replyParams({ thread: { topId: 10, replyTo: 10 } }), { _: "inputReplyToMessage", replyToMsgId: 10 });
  assert.deepEqual(replyParams({ replyTo: 12, thread: { topId: 10, replyTo: 10 } }), { _: "inputReplyToMessage", replyToMsgId: 12, topMsgId: 10 });
  assert.equal(replyParams({}), undefined);
  assert.deepEqual(commentsOf({ raw: { replies: { _: "messageReplies", comments: true, replies: 4, channelId: 9 } } }).count, 4);
  assert.equal(commentsOf({ raw: { replies: { _: "messageReplies", replies: 4 } } }), null);
});

test("multi-select actions respect protected chats and ownership", () => {
  const mine = { id: 2, isOutgoing: true, text: "b", date: new Date(0), raw: {} };
  const theirs = { id: 1, isOutgoing: false, text: "a", sender: { displayName: "Bo" }, date: new Date(0), raw: {} };
  assert.deepEqual(selectionActions([mine, theirs]), { count: 2, forward: true, copy: true, delete: false });
  assert.equal(selectionActions([mine, theirs], { canDeleteOthers: true }).delete, true);
  assert.equal(selectionActions([{ ...theirs, raw: { noforwards: true } }]).forward, false);
  assert.match(selectionText([mine, theirs]), /Bo: a\n\n.*You: b$/s);
});

test("readers, reactions, topics and read dates", () => {
  assert.deepEqual(sortReaders([{ userId: 1, date: 5 }, { userId: 2, date: 9 }]).map((r) => r.userId), [2, 1]);
  const rows = reactionRows({ reactions: [{ peerId: { _: "peerUser", userId: 1 }, reaction: { _: "reactionEmoji", emoticon: "👍" }, date: 3 }], users: [{ id: 1, firstName: "Ada" }], chats: [] });
  assert.deepEqual(rows, [{ name: "Ada", emoji: "👍", date: 3 }]);
  assert.deepEqual(sortTopics([{ _: "forumTopic", id: 1, topMessage: 5 }, { _: "forumTopic", id: 2, topMessage: 9 }, { _: "forumTopic", id: 3, topMessage: 1, pinned: true }, { _: "forumTopicDeleted", id: 4 }]).map((t) => t.id), [3, 2, 1]);
  assert.equal(topicColor(0x6fb9f0), "#6fb9f0");
  assert.equal(readLabel(0), "Read");
  const now = new Date(2026, 5, 10, 12).getTime();
  assert.match(readLabel(now / 1000 - 60, now), /^Read today at /);
  assert.match(readLabel(now / 1000 - 86400, now), /^Read yesterday at /);
});

// ---- folders -----------------------------------------------------------------------------

test("folder membership follows Telegram's include, exclude and type rules", () => {
  const user = (id, extra = {}) => ({ id, kind: "user", unreadCount: 0, ...extra });
  const folder = {
    _: "dialogFilter", id: 2, title: { _: "textWithEntities", text: "Work", entities: [] },
    groups: true, excludeMuted: true,
    includePeers: [{ _: "inputPeerUser", userId: 7, accessHash: 1n }],
    excludePeers: [{ _: "inputPeerChannel", channelId: 5, accessHash: 1n }],
    pinnedPeers: [{ _: "inputPeerChat", chatId: 3 }],
  };
  assert.equal(folderTitle(folder), "Work");
  assert.equal(chatInFolder(user(7, { muted: true }), folder), true, "explicit includes ignore the muted rule");
  assert.equal(chatInFolder(user(8), folder), false);
  assert.equal(chatInFolder({ id: -10, kind: "group" }, folder), true);
  assert.equal(chatInFolder({ id: -10, kind: "group", muted: true }, folder), false);
  assert.equal(chatInFolder({ id: -1000000000005, kind: "group" }, folder), false, "explicit excludes win");
  assert.equal(chatInFolder({ id: -3, kind: "group", muted: true }, folder), true, "pinned chats are included");
  assert.equal(chatInFolder({ id: -1000000000006, kind: "channel" }, folder), false);
  assert.equal(chatInFolder(user(1, { contact: true }), { _: "dialogFilter", contacts: true }), true);
  assert.equal(chatInFolder(user(1, { bot: true, contact: true }), { _: "dialogFilter", contacts: true }), false);
  assert.equal(chatInFolder(user(1), { _: "dialogFilter", nonContacts: true, excludeRead: true }), false);
  assert.equal(chatInFolder(user(1, { unreadCount: 2 }), { _: "dialogFilter", nonContacts: true, excludeRead: true }), true);
  assert.equal(chatInFolder(user(1), { _: "dialogFilterDefault" }), false);
  assert.equal(markedId({ _: "inputPeerSelf" }, 42), 42);

  const chats = [{ id: -10, kind: "group", unreadCount: 1 }, { id: -3, kind: "group", unreadCount: 0 }, user(7, { unreadCount: 1, muted: true })];
  assert.deepEqual(orderInFolder(chats, folder).map((c) => c.id), [-3, -10, 7]);
  assert.equal(folderUnread(chats, folder), 1);
});

test("folder drafts validate and round-trip to dialogFilter objects", () => {
  assert.deepEqual(folderProblems({ title: "" }), ["Give the folder a name.", "Choose chat types or add at least one chat."]);
  assert.match(folderProblems({ title: "A very long folder name", flags: { groups: true } })[0], /at most 12/);
  const tlFolder = folderTL({ id: 3, title: " Bots ", flags: { bots: true, excludeRead: true }, include: [], exclude: [], pinned: [] });
  assert.deepEqual(tlFolder, { _: "dialogFilter", id: 3, title: { _: "textWithEntities", text: "Bots", entities: [] }, pinnedPeers: [], includePeers: [], excludePeers: [], bots: true, excludeRead: true });
  const back = folderDraft(tlFolder);
  assert.equal(back.title, "Bots");
  assert.equal(back.flags.bots, true);
  assert.equal(back.flags.groups, false);
  assert.throws(() => folderTL({ title: "x" }), /Choose/);
  assert.equal(nextFolderId([{ id: 2 }, { id: 3 }, { id: 5 }]), 4);
  assert.deepEqual(moveItem(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
  assert.deepEqual(moveItem(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
});
