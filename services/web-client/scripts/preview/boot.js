// UI preview for the signed-in web client, without Telegram: a fake mtcute
// client and SDK with fixture chats, so every feature module can be opened
// and clicked through locally. Served only by `node dev.mjs --preview`; it is
// not part of public/ and never deployed.
import { openChats } from "/chats.js";
import { TELEGRAM_PRIME, dhParams, keyFingerprint, newSecret, sharedKey } from "/call-crypto.js";
import { fromHex } from "/crypto-sync.js";
import { SecretChat } from "/secret-core.js";
import { textMessage } from "/secret-tl.js";

const log = (...a) => console.info("[preview]", ...a);
const now = Math.floor(Date.now() / 1000);
const me = { id: 100, displayName: "Preview User", firstName: "Preview", lastName: "User", username: "preview", isPremium: false, isSelf: true };

const peerUser = (id, hash = 1n) => ({ _: "inputPeerUser", userId: id, accessHash: hash });
const peerChannel = (id) => ({ _: "inputPeerChannel", channelId: id, accessHash: 2n });
const chatRow = (o) => ({
  unreadCount: 0, draft: "", pinned: false, username: null, members: null, status: null, lastSeen: null, bot: false,
  lastText: "", lastOutgoing: false, lastRead: false, photo: null, lastDate: new Date((now - 600) * 1000), canPost: true,
  supergroup: false, forum: false, creator: false, adminRights: null, defaultBannedRights: null, muted: false, archived: false,
  markedUnread: false, contact: false, self: false, protected: false, ...o,
});
const CHATS = [
  chatRow({ id: 101, displayName: "Ada Lovelace", kind: "user", inputPeer: peerUser(101), unreadCount: 2, lastText: "See the quote above", contact: true, username: "ada", pinned: true }),
  chatRow({ id: 102, displayName: "Helper Bot", kind: "user", bot: true, inputPeer: peerUser(102), lastText: "Pick an option", username: "helperbot" }),
  chatRow({ id: -1000000000201, displayName: "Builders (forum)", kind: "group", supergroup: true, forum: true, creator: true, inputPeer: peerChannel(201), lastText: "New topic", communityId: "501" }),
  chatRow({ id: -1000000000202, displayName: "MelloGram News", kind: "channel", supergroup: true, creator: true, inputPeer: peerChannel(202), lastText: "Release notes", username: "mellonews" }),
  chatRow({ id: -1000000000203, displayName: "Weekend Hikers", kind: "group", supergroup: true, adminRights: { banUsers: true, inviteUsers: true, deleteMessages: true }, inputPeer: peerChannel(203), muted: true, unreadCount: 14, lastText: "Saturday?", communityId: "501" }),
  chatRow({ id: -301, displayName: "Family", kind: "group", creator: true, inputPeer: { _: "inputPeerChat", chatId: 301 }, lastText: "Dinner at 7" }),
  chatRow({ id: 103, displayName: "Old Newsletter", kind: "user", inputPeer: peerUser(103), archived: true, lastText: "Archived chat" }),
  chatRow({ id: 100, displayName: "Saved Messages", kind: "user", self: true, inputPeer: { _: "inputPeerSelf" }, lastText: "Notes" }),
];
const byPeer = (peer) => CHATS.find((c) => JSON.stringify(c.inputPeer, (_, v) => (typeof v === "bigint" ? String(v) : v)) === JSON.stringify(peer, (_, v) => (typeof v === "bigint" ? String(v) : v))) || CHATS[0];

function message(chat, id, o = {}) {
  const out = Boolean(o.out);
  const sender = out ? { id: me.id, displayName: me.displayName } : o.sender || { id: chat.id, displayName: chat.displayName };
  return {
    id, chat: { id: chat.id, inputPeer: chat.inputPeer, displayName: chat.displayName, type: chat.kind === "user" ? "user" : "chat" },
    isOutgoing: out, isService: false, sender, text: o.text ?? "", entities: [], date: new Date((now - (500 - id) * 60) * 1000),
    replyToMessage: o.replyTo ? { id: o.replyTo } : null, isPinned: Boolean(o.pinned), editDate: null, media: o.media || null, isService: Boolean(o.service), action: o.action || null,
    reactions: o.reactions ? { reactions: o.reactions } : null,
    raw: { _: o.service ? "messageService" : "message", id, views: o.views, replies: o.replies, replyTo: o.quote ? { _: "messageReplyHeader", replyToMsgId: o.replyTo, quote: true, quoteText: o.quote } : null, replyMarkup: o.markup, entities: o.entities || [], media: o.rawMedia, mediaUnread: o.mediaUnread ?? true, action: o.rawAction, richMessage: o.rich },
  };
}
function historyFor(chat, threadId) {
  const list = [];
  if (chat.id === 101) {
    list.push(message(chat, 10, { text: "Hello! This is the preview of MelloGram Web." }));
    list.push(message(chat, 11, { out: true, text: "Nice. Long-press or right-click a message for its menu.", reactions: [{ emoji: "👍", count: 2, order: 0 }] }));
    list.push(message(chat, 12, { text: "See the quote above", replyTo: 10, quote: "This is the preview" }));
    // Media pass 2: music (a playlist), a self-destructing photo, one you sent.
    const track = (title, performer) => ({ type: "audio", title, performer, duration: 2, fileSize: 32044, mimeType: "audio/wav", fileName: `${title}.wav` });
    list.push(message(chat, 13, { media: track("Morning", "The Previews") }));
    list.push(message(chat, 14, { media: track("Evening", "The Previews") }));
    list.push(message(chat, 15, { media: { type: "photo" }, rawMedia: { _: "messageMediaPhoto", ttlSeconds: 5, photo: { _: "photo" } } }));
    list.push(message(chat, 16, { out: true, media: { type: "video" }, rawMedia: { _: "messageMediaDocument", ttlSeconds: 0x7fffffff, round: true, document: { _: "document" } } }));
  } else if (chat.id === 102) {
    list.push(message(chat, 20, { out: true, text: "/start" }));
    list.push(message(chat, 21, { text: "Pick an option", markup: { _: "replyKeyboardMarkup", resize: true, rows: [{ buttons: [{ _: "keyboardButton", text: "Weather" }, { _: "keyboardButton", text: "News" }] }, { buttons: [{ _: "keyboardButtonRequestPhone", text: "Share phone" }, { _: "keyboardButtonSimpleWebView", text: "Order form", url: "https://app.example/order" }] }] } }));
    list.push(message(chat, 22, { text: "Apps, games and sign-in:", markup: { _: "replyInlineMarkup", rows: [{ buttons: [{ _: "keyboardButtonWebView", text: "Open shop", url: "https://app.example/shop" }, { _: "keyboardButtonGame", text: "Play Snake" }] }, { buttons: [{ _: "keyboardButtonUrlAuth", text: "Log in to the shop", url: "https://shop.example/login", buttonId: 7 }] }] } }));
  } else if (chat.kind === "channel") {
    list.push(message(chat, 30, { text: "Release notes: web parity.", views: 1234, replies: { _: "messageReplies", comments: true, replies: 5, channelId: 999 } }));
    list.push(message(chat, 31, { media: { type: "giveaway" }, rawMedia: { _: "messageMediaGiveaway", channels: [202], quantity: 3, months: 3, untilDate: now + 86400 }, views: 88 }));
  } else {
    const ann = { id: 104, displayName: "Ann" };
    if (chat.communityId && !threadId) {
      // Rich text pass: a community service line, a rich message and formatted text.
      list.push(message(chat, 37, { service: true, action: "community", rawAction: { _: "messageActionChangeCommunity", communityId: 501 }, sender: { id: 100, displayName: "Preview User" } }));
      const p = (t) => ({ _: "textPlain", text: t });
      list.push(message(chat, 38, { text: "Trip plan", sender: ann, rich: { _: "richMessage", blocks: [
        { _: "pageBlockHeading2", text: p("Trip plan") },
        { _: "pageBlockParagraph", text: { _: "textConcat", texts: [p("Meet at the "), { _: "textBold", text: p("station") }, p(" at 9. "), { _: "textUrl", text: p("Map"), url: "https://example.org/map", webpageId: 0n }] } },
        { _: "pageBlockList", items: [{ _: "pageListItemText", checkbox: true, checked: true, text: p("Boots") }, { _: "pageListItemText", checkbox: true, text: p("Water") }] },
        { _: "pageBlockTable", bordered: true, title: { _: "textEmpty" }, rows: [{ _: "pageTableRow", cells: [{ _: "pageTableCell", header: true, text: p("Stop") }, { _: "pageTableCell", header: true, text: p("Time") }] }, { _: "pageTableRow", cells: [{ _: "pageTableCell", text: p("Lake") }, { _: "pageTableCell", text: p("12:00") }] }] },
        { _: "pageBlockBlockquote", collapsed: true, text: p("Bring a jacket: the forecast says wind after 3 pm, and it gets cold by the lake. Better safe than sorry."), caption: { _: "textEmpty" } },
        { _: "pageBlockButtonRow", buttons: [{ _: "pageButton", text: p("Route"), type: { _: "inlineButtonTypeUrl", url: "https://example.org/route" } }, { _: "pageButton", text: p("Meeting code"), type: { _: "inlineButtonTypeCopy", copyText: "HIKE-42" } }] },
      ] } }));
      list.push(message(chat, 39, { out: true, text: "underlined and quoted", entities: [{ _: "messageEntityUnderline", offset: 0, length: 10 }] }));
    }
    list.push(message(chat, 40 + (threadId || 0), { text: threadId ? `Message in topic ${threadId}` : "Saturday?", sender: ann }));
    list.push(message(chat, 41 + (threadId || 0), { out: true, text: "I'm in." }));
  }
  return Object.assign(list.reverse(), { next: undefined });
}

/** A 2 s 440 Hz WAV, so the music player has something to play. */
function toneWav(seconds = 2, rate = 8000) {
  const n = seconds * rate;
  const buf = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, t) => [...t].forEach((c, i) => buf.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); buf.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); buf.setUint32(16, 16, true); buf.setUint16(20, 1, true); buf.setUint16(22, 1, true);
  buf.setUint32(24, rate, true); buf.setUint32(28, rate * 2, true); buf.setUint16(32, 2, true); buf.setUint16(34, 16, true); str(36, "data"); buf.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) buf.setInt16(44 + i * 2, Math.sin((i / rate) * 2 * Math.PI * 440) * 8000, true);
  return new Blob([buf.buffer], { type: "application/octet-stream" });
}
async function picture(text = "Preview") {
  const c = new OffscreenCanvas(320, 200);
  const g = c.getContext("2d");
  g.fillStyle = "#6d4aff"; g.fillRect(0, 0, 320, 200); g.fillStyle = "#fff"; g.font = "28px sans-serif"; g.fillText(text, 90, 110);
  return new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
}

const handlers = new Set();
const ev = () => ({ add: (f) => handlers.add(f), remove: (f) => handlers.delete(f) });
// Raw updates (calls): the fake "other side" of a call answers through these.
const rawHandlers = new Set();
const rawUpdates = { add: (f) => rawHandlers.add(f), remove: (f) => rawHandlers.delete(f) };
const emitRaw = (u) => setTimeout(() => { for (const f of rawHandlers) f(u, { users: new Map() }); }, 0);
const fakeSecret = { peer: null, qts: 0 };
const miniAppUrl = () => `http://localhost:${location.port}/__miniapp/index.html#tgWebAppData=${encodeURIComponent("query_id=preview&user=%7B%22id%22%3A100%7D")}`;
function secretArrived(req, service) {
  const peer = fakeSecret.peer;
  if (!peer) return { _: "messages.sentEncryptedMessage", date: now };
  const r = peer.receive(req.data, now);
  const emit = (o) => emitRaw({ _: "updateNewEncryptedMessage", message: { _: o.service ? "encryptedMessageService" : "encryptedMessage", randomId: o.randomId, chatId: 900, date: Math.floor(Date.now() / 1000), bytes: o.data, file: { _: "encryptedFileEmpty" } }, qts: ++fakeSecret.qts });
  for (const o of r.replies) emit(o);
  for (const e of r.events) {
    if (e.type !== "message") continue;
    log("secret chat message decrypted by the other side:", e.message.message);
    setTimeout(() => emitRaw({ _: "updateEncryptedChatTyping", chatId: 900 }), 300);
    setTimeout(() => emit(peer.encrypt(textMessage(BigInt(Date.now()), `Got it: "${e.message.message}" 🔒`, { entities: [{ type: "bold", offset: 0, length: 7 }] }))), 1500);
  }
  return { _: "messages.sentEncryptedMessage", date: now };
}
const fakeCall = { params: dhParams(3, fromHex(TELEGRAM_PRIME), 1, false) };
// The browser pane has no microphone: a silent one stands in so the call UI can be checked.
if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => { const a = new AudioContext(); return a.createMediaStreamDestination().stream; };
const user = (id, first, extra = {}) => ({ _: "user", id, accessHash: 5n, firstName: first, ...extra });
const RAW = {
  "users.getFullUser": (p) => (p.id?._ === "inputUserSelf"
    ? { fullUser: { about: "Testing the web client" }, users: [user(100, "Preview", { lastName: "User", username: "preview", self: true })] }
    : { fullUser: { botInfo: { userId: 102, menuButton: { _: "botMenuButton", text: "Shop", url: "https://app.example/menu" }, commands: [{ command: "start", description: "Start" }, { command: "help", description: "Help" }] } }, users: [user(102, "Helper Bot", { bot: true, username: "helperbot" })] }),
  "account.checkUsername": () => true,
  "account.getAuthorizations": () => ({ authorizations: [
    { _: "authorization", hash: 1n, current: true, appName: "MelloGram Web", appVersion: "0.2", deviceModel: "Browser", platform: "Web", ip: "192.0.2.1", country: "NL", dateActive: now },
    { _: "authorization", hash: 2n, appName: "Telegram Desktop", appVersion: "5.0", deviceModel: "PC", platform: "Windows", systemVersion: "11", ip: "192.0.2.9", country: "DE", dateActive: now - 3600 },
  ] }),
  "account.getWebAuthorizations": () => ({ authorizations: [{ _: "webAuthorization", hash: 7n, botId: 9, domain: "example.org", browser: "Firefox", platform: "Linux", ip: "192.0.2.2", region: "EU", dateActive: now - 86400 }], users: [user(9, "Login", { username: "loginbot" })] }),
  "account.getAccountTTL": () => ({ days: 365 }),
  "messages.getDialogFilters": () => ({ filters: [{ _: "dialogFilterDefault" }, { _: "dialogFilter", id: 2, title: { _: "textWithEntities", text: "Work", entities: [] }, emoticon: "💼", groups: true, pinnedPeers: [], includePeers: [], excludePeers: [] }] }),
  "messages.getForumTopics": () => ({ topics: [
    { _: "forumTopic", id: 1, title: "General", iconColor: 0x6FB9F0, pinned: true, unreadCount: 0 },
    { _: "forumTopic", id: 7, title: "Releases", iconColor: 0xFFD67E, unreadCount: 3, my: true },
    { _: "forumTopic", id: 9, title: "Archive", iconColor: 0xCB86DB, closed: true, unreadCount: 0 },
  ] }),
  "messages.getMessageReactionsList": () => ({ reactions: [{ peerId: { _: "peerUser", userId: 104 }, reaction: { _: "reactionEmoji", emoticon: "👍" }, date: now - 60 }], users: [user(104, "Ann")], chats: [] }),
  "messages.getMessageReadParticipants": () => [{ userId: 104, date: now - 120 }],
  "messages.getOutboxReadDate": () => ({ date: now - 300 }),
  "messages.translateText": () => ({ result: [{ text: "Hallo! Dies ist die Vorschau.", entities: [] }] }),
  "channels.getParticipants": () => ({ participants: [{ _: "channelParticipantCreator", userId: 100 }, { _: "channelParticipantAdmin", userId: 104, rank: "mod", adminRights: { deleteMessages: true } }, { _: "channelParticipant", userId: 105 }], users: [user(100, "Preview", { self: true }), user(104, "Ann"), user(105, "Bob")], chats: [] }),
  "channels.getAdminLog": () => ({ events: [{ date: now - 100, userId: 104, action: { _: "channelAdminLogEventActionChangeTitle", prevValue: "Hikers", newValue: "Weekend Hikers" } }], users: [user(104, "Ann")], chats: [] }),
  "messages.getExportedChatInvites": (p) => ({ invites: p.revoked ? [] : [{ _: "chatInviteExported", link: "https://t.me/+preview", permanent: true, usage: 3 }] }),
  "messages.getChatInviteImporters": () => ({ importers: [{ userId: 106, date: now - 50, about: "Hi" }], users: [user(106, "Carol", { username: "carol" })] }),
  "messages.getAllStickers": () => ({ sets: [{ id: 1n, accessHash: 1n, title: "Foxes", count: 24 }, { id: 2n, accessHash: 2n, title: "Cats", count: 12 }] }),
  "messages.getArchivedStickers": () => ({ sets: [{ set: { id: 3n, accessHash: 3n, title: "Old set", count: 8 } }] }),
  "messages.searchStickerSets": () => ({ sets: [] }),
  "messages.getSavedGifs": () => ({ gifs: [] }),
  "messages.getScheduledHistory": () => ({ messages: [{ _: "message", id: 900, date: now + 3600, message: "Scheduled hello" }] }),
  "messages.getInlineBotResults": () => ({ queryId: 1n, results: [{ id: "a", type: "article", title: "Result one", description: "From the preview" }] }),
  "messages.getDiscussionMessage": () => ({ messages: [{ _: "message", id: 55, peerId: { channelId: 999 } }], chats: [{ id: 999, accessHash: 9n }] }),
  "messages.getHistory": () => ({ messages: [{ _: "message", id: 10 }] }),
  "account.getPrivacy": () => ({ rules: [{ _: "privacyValueAllowAll" }] }),
  "contacts.getBlocked": () => ({ blocked: [], users: [] }),
  "messages.getSponsoredMessages": () => ({ _: "messages.sponsoredMessagesEmpty" }),
  // Stories, statistics, boosts, giveaways, welcome messages (pass 2).
  // Calls: Ada answers after a second; her side of the key exchange is real.
  "messages.getDhConfig": () => ({ _: "messages.dhConfig", g: 3, p: fromHex(TELEGRAM_PRIME), version: 1, random: new Uint8Array(256).fill(9) }),
  "phone.requestCall": (req) => {
    const call = { id: 7001n, accessHash: 7002n };
    const { secret, pub } = newSecret(fakeCall.params);
    Object.assign(fakeCall, { secretB: secret, gB: pub, gAHash: req.gAHash });
    setTimeout(() => emitRaw({ _: "updatePhoneCall", phoneCall: { _: "phoneCallWaiting", ...call, receiveDate: now } }), 300);
    setTimeout(() => emitRaw({ _: "updatePhoneCall", phoneCall: { _: "phoneCallAccepted", ...call, gB: pub, protocol: req.protocol } }), 1200);
    return { phoneCall: { _: "phoneCallWaiting", ...call } };
  },
  "phone.confirmCall": (req) => {
    const key = sharedKey(fakeCall.params, req.gA, fakeCall.secretB);
    log("call key fingerprints match:", keyFingerprint(key).toString() === String(req.keyFingerprint));
    return { phoneCall: { _: "phoneCall", id: 7001n, accessHash: 7002n, p2pAllowed: false, gAOrB: req.gA, keyFingerprint: req.keyFingerprint, protocol: req.protocol, connections: [{ _: "phoneConnectionWebrtc", turn: true, ip: "127.0.0.1", ipv6: "", port: 3478, username: "u", password: "p" }], startDate: now } };
  },
  "phone.discardCall": () => ({ updates: [] }),
  // Secret chats: Ada's side is a real SecretChat, so the whole protocol runs.
  "messages.requestEncryption": (req) => {
    const peer = SecretChat.incoming(900, 901n, 100, req.gA, { g: 3, p: fromHex(TELEGRAM_PRIME), version: 1 }, now);
    fakeSecret.peer = peer;
    setTimeout(() => {
      const { gB, fingerprint, notes } = peer.accept(new Uint8Array(256).fill(3), now);
      emitRaw({ _: "updateEncryption", chat: { _: "encryptedChat", id: 900, accessHash: 901n, date: now, adminId: 100, participantId: 101, gAOrB: gB, keyFingerprint: fingerprint }, date: now });
      for (const n of notes) setTimeout(() => emitRaw({ _: "updateNewEncryptedMessage", message: { _: "encryptedMessageService", randomId: n.randomId, chatId: 900, date: now, bytes: n.data }, qts: ++fakeSecret.qts }), 200);
    }, 800);
    return { _: "encryptedChatWaiting", id: 900, accessHash: 901n, date: now, adminId: 100, participantId: 101 };
  },
  "messages.sendEncrypted": (req) => secretArrived(req, false),
  "messages.sendEncryptedService": (req) => secretArrived(req, true),
  "messages.acceptEncryption": () => ({ _: "encryptedChat" }),
  "messages.discardEncryption": () => true,
  "messages.readEncryptedHistory": () => true,
  "messages.setEncryptedTyping": () => true,
  "messages.receivedQueue": () => [],
  // Mini apps: a stand-in app on another local origin (dev.mjs serves it).
  "messages.requestWebView": () => ({ _: "webViewResultUrl", queryId: 55n, url: miniAppUrl() }),
  "messages.requestSimpleWebView": () => ({ _: "webViewResultUrl", url: miniAppUrl() }),
  "messages.requestMainWebView": () => ({ _: "webViewResultUrl", queryId: 56n, url: miniAppUrl() }),
  "messages.prolongWebView": () => true,
  "messages.sendWebViewData": () => ({ updates: [] }),
  "messages.getBotCallbackAnswer": (req) => (req.game ? { _: "messages.botCallbackAnswer", cacheTime: 0, url: miniAppUrl() } : { _: "messages.botCallbackAnswer", cacheTime: 0, message: "Done" }),
  "messages.requestUrlAuth": () => ({ _: "urlAuthResultRequest", requestWriteAccess: true, bot: user(102, "Helper Bot", { bot: true, username: "helperbot" }), domain: "shop.example" }),
  "messages.acceptUrlAuth": () => ({ _: "urlAuthResultAccepted", url: "https://shop.example/welcome?login=ok" }),
  "bots.canSendMessage": () => false,
  "bots.allowSendMessage": () => ({ updates: [] }),
  "payments.getStarsTopupOptions": () => [{ _: "starsTopupOption", stars: 50n, currency: "USD", amount: 99n }, { _: "starsTopupOption", stars: 250n, currency: "USD", amount: 499n }],
  "payments.sendPaymentForm": (req) => { log("card payment token:", req.credentials.data.data); return { _: "payments.paymentResult", updates: { updates: [] } }; },
  "payments.getStarsRevenueStats": () => ({ _: "payments.starsRevenueStats", status: { _: "starsRevenueStatus", withdrawalEnabled: true, currentBalance: { _: "starsAmount", amount: 1200n, nanos: 0 }, availableBalance: { _: "starsAmount", amount: 800n, nanos: 0 }, overallRevenue: { _: "starsAmount", amount: 5400n, nanos: 0 } }, usdRate: 0.013, revenueGraph: { _: "statsGraph", json: { _: "dataJSON", data: JSON.stringify({ columns: [["x", 1, 2, 3, 4, 5], ["y0", 100, 300, 250, 600, 800]], types: { x: "x", y0: "bar" }, names: { y0: "Stars" }, colors: { y0: "#f5b301" } }) } } }),
  "account.getPassword": () => ({ _: "account.password", hasPassword: false, newAlgo: { _: "passwordKdfAlgoUnknown" }, newSecureAlgo: { _: "securePasswordKdfAlgoUnknown" }, secureRandom: new Uint8Array(8), loginEmailPattern: "p***@example.com" }),
  "account.sendVerifyEmailCode": (req) => ({ _: "account.sentEmailCode", emailPattern: req.email.replace(/^(.).*@/, "$1***@"), length: 6 }),
  "account.verifyEmail": () => ({ _: "account.emailVerified", email: "new@example.com" }),
  "account.getPasskeys": () => ({ _: "account.passkeys", passkeys: [{ _: "passkey", id: "pk1", name: "Laptop", date: now - 86400 * 30, lastUsageDate: now - 3600 }] }),
  "account.deletePasskey": () => true,
  "payments.getPaymentForm": (req) => req.invoice?._ === "inputInvoiceStars" ? ({ _: "payments.paymentForm", formId: 10n, botId: 102, title: "Telegram Stars", description: `${req.invoice.purpose.stars} Stars`, invoice: { _: "invoice", currency: "USD", prices: [{ _: "labeledPrice", label: "Stars", amount: Number(req.invoice.purpose.amount) }] }, providerId: 1n, url: `http://localhost:${location.port}/__miniapp/pay.html`, users: [] }) : ({ _: "payments.paymentFormStars", formId: 9n, botId: 102, title: "Preview order", description: "Two coffees", invoice: { _: "invoice", currency: "XTR", prices: [{ _: "labeledPrice", label: "Coffee", amount: 25 }] }, users: [user(102, "Helper Bot", { bot: true, username: "helperbot" })] }),
  "payments.sendStarsForm": () => ({ _: "payments.paymentResult", updates: { updates: [] } }),
  // Telegram Communities (rich text pass).
  "communities.getJoinedCommunities": () => ({ chats: [{ _: "community", id: 501, accessHash: 5n, title: "Outdoor Club", creator: true }] }),
  "channels.getFullChannel": (req) => (req.channel?.channelId === 501 ? {
    fullChat: { _: "communityFull", id: 501, about: "Hikes, gear and trip plans.", linkedPeers: [{ _: "communityPeer", peer: { _: "peerChannel", channelId: 201 }, visible: true }, { _: "communityPeer", peer: { _: "peerChannel", channelId: 203 }, visible: true }, { _: "communityPeer", peer: { _: "peerChannel", channelId: 204 }, visible: false, canViewHistory: true }], notifySettings: {}, adminsCount: 2, peerLinkRequestsPending: 1 },
    chats: [{ _: "community", id: 501, accessHash: 5n, title: "Outdoor Club", creator: true }, { _: "channel", id: 201, accessHash: 1n, title: "Builders (forum)", megagroup: true }, { _: "channel", id: 203, accessHash: 3n, title: "Weekend Hikers", megagroup: true }, { _: "channel", id: 204, accessHash: 4n, title: "Gear Deals", broadcast: true }],
    users: [],
  } : { fullChat: { _: "channelFull", about: "" }, chats: [], users: [] }),
  "communities.getPeerLinkRequests": () => ({ totalCount: 1, requests: [{ _: "communityPeerRequest", peer: { _: "peerChannel", channelId: 205 }, requestedBy: 104, date: now, visible: true }], chats: [{ _: "channel", id: 205, accessHash: 6n, title: "Trail Runners", megagroup: true }], users: [user(104, "Ann")] }),
  "communities.getParticipantJoinedChats": () => ({ creatorChatIds: [203], joinedChatIds: [201], chats: [{ _: "channel", id: 201, title: "Builders (forum)" }, { _: "channel", id: 203, title: "Weekend Hikers" }], users: [] }),
  "stories.getChatsToSend": () => ({ chats: [{ _: "channel", id: 202, accessHash: 2n, title: "MelloGram News" }] }),
  "stories.exportStoryLink": () => ({ link: "https://t.me/preview/s/1" }),
  "stats.getBroadcastStats": () => ({
    period: { minDate: now - 30 * 86400, maxDate: now },
    followers: { _: "statsAbsValueAndPrev", current: 1520, previous: 1400 },
    viewsPerPost: { _: "statsAbsValueAndPrev", current: 830, previous: 900 },
    sharesPerPost: { _: "statsAbsValueAndPrev", current: 12, previous: 10 },
    enabledNotifications: { part: 600, total: 1520 },
    growthGraph: { _: "statsGraph", json: { data: JSON.stringify({ columns: [["x", ...Array.from({ length: 10 }, (_, i) => (now - (10 - i) * 86400) * 1000)], ["y0", 1400, 1410, 1430, 1425, 1450, 1470, 1480, 1500, 1510, 1520]], types: { x: "x", y0: "line" }, names: { y0: "Followers" }, colors: { y0: "#3497ED" } }) } },
    followersGraph: { _: "statsGraph", json: { data: JSON.stringify({ columns: [["x", 1, 2, 3, 4], ["y0", 5, 9, 4, 12], ["y1", 1, 2, 1, 3]], types: { x: "x", y0: "bar", y1: "bar" }, names: { y0: "Joined", y1: "Left" }, colors: { y0: "#5fd38d", y1: "#ff7a7a" } }) } },
    interactionsGraph: { _: "statsGraphAsync", token: "t1" },
  }),
  "stats.loadAsyncGraph": () => ({ _: "statsGraph", json: { data: JSON.stringify({ columns: [["x", 1, 2, 3], ["y0", 30, 50, 40]], types: { x: "x", y0: "line" }, names: { y0: "Views" }, colors: { y0: "#a78bfa" } }) } }),
  "stats.getMessageStats": () => ({ viewsGraph: { _: "statsGraph", json: { data: JSON.stringify({ columns: [["x", 1, 2, 3], ["y0", 100, 400, 734]], types: { x: "x", y0: "line" }, names: { y0: "Views" } }) } }, reactionsByEmotionGraph: { _: "statsGraphError", error: "Not enough data" } }),
  "premium.getBoostsStatus": () => ({ level: 1, currentLevelBoosts: 1, boosts: 3, nextLevelBoosts: 5, boostUrl: "https://t.me/boost/mellonews" }),
  "premium.getMyBoosts": () => ({ myBoosts: [{ slot: 1, date: now, expires: now + 86400 * 30 }], chats: [], users: [] }),
  "premium.getBoostsList": () => ({ count: 1, boosts: [{ id: "b1", userId: 104, date: now, expires: now + 86400 * 20 }], users: [user(104, "Ann")] }),
  "payments.getGiveawayInfo": () => ({ _: "payments.giveawayInfo", participating: true, startDate: now - 100 }),
  "ephemeral.getWelcomeMessages": () => ({ messages: [{ id: 1, message: "Welcome to MelloGram News!" }] }),
  "channels.getChannelRecommendations": () => ({ chats: [{ _: "channel", id: 777, accessHash: 7n, title: "Open Source Weekly", username: "osweekly", participantsCount: 12500 }] }),
};

const client = new Proxy({
  onNewMessage: ev(), onEditMessage: ev(), onDeleteMessage: ev(), onRawUpdate: rawUpdates,
  async call(req) { log("call", req._, req); const h = RAW[req._]; return h ? h(req) : true; },
  async getHistory(peer) { return historyFor(byPeer(peer)); },
  async searchMessages({ chatId, threadId, query }) { const chat = byPeer(chatId); return query ? historyFor(chat).filter((m) => m.text.toLowerCase().includes(query.toLowerCase())) : historyFor(chat, threadId); },
  async getAllStories() { return { peerStories: [{ peer: { id: 101, displayName: "Ada Lovelace", inputPeer: peerUser(101) }, maxReadId: 0, stories: [{ id: 1, date: new Date(), caption: "A preview story", media: null }] }] }; },
  async getPeerStories() { return { peer: { id: 101, displayName: "Ada Lovelace" }, maxReadId: 0, stories: [{ id: 3, date: new Date(), caption: "Mine", media: { type: "photo" }, raw: { public: true }, interactions: { viewsCount: 4 } }] }; },
  async getProfileStories(peer, { kind }) { return [{ id: kind === "archived" ? 2 : 1, date: new Date(Date.now() - 86400e3), media: { type: "video" }, isPinned: kind !== "archived", raw: { contacts: true } }]; },
  async getStoryViewers() { return { total: 2, reactionsCount: 1, viewers: [{ peer: { displayName: "Ann" }, date: new Date(), reaction: { emoji: "❤" } }, { peer: { displayName: "Bob" }, date: new Date() }] }; },
  async getUsers(ids) { return ids.map((id) => ({ id, displayName: id === 104 ? "Ann" : `User ${id}` })); },
  async getContacts() { return []; },
  async getInstalledStickers() { return []; },
  async downloadAsBuffer() { return picture("Self-destructing"); },
  async getProfilePhotos() { return []; },
  async destroy() {},
  async logOut() {},
}, {
  get(target, key) {
    if (key in target) return target[key];
    if (typeof key !== "string" || key === "then") return undefined;
    return async (...args) => { log(key, ...args); return null; };
  },
});

const sdk = {
  listChats: async () => CHATS,
  telegramError: (e, fallback) => (e?.message ? `${fallback} (${e.message})` : fallback),
  sessionExpired: () => false,
  mediaFor: () => null,
  previewFor: () => null,
  downloadAvatar: async () => null,
  downloadPreview: async () => null,
  downloadPaged: async () => new Blob([]),
  downloadVideo: async () => new Blob([]),
  downloadMedia: async () => toneWav(),
  forgetDevice: async () => {},
  longZero: 0n,
  longFrom: (v) => BigInt(v),
  randomLong: () => 1n,
  Document: class { constructor(raw) { this.raw = raw; this.thumbnails = []; } },
};

document.getElementById("signin").hidden = true;
openChats(client, sdk, me, (msg) => { log("exit", msg); });
log("signed-in UI with fixture chats");
