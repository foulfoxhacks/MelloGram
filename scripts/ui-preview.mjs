// Serves app/ui in a plain browser with a fake backend, for checking the
// interface without a Telegram account: node scripts/ui-preview.mjs [port]
// Every backend call the page makes is kept in window.MG_CALLS. Calls the fake
// backend does not know are rejected and listed in window.MG_UNKNOWN.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "app", "ui");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };

/** Runs in the page. */
function mock() {
  const now = Math.floor(Date.now() / 1000);
  const listeners = {};
  window.MG_CALLS = [];
  window.MG_UNKNOWN = [];
  window.MG_EMIT = (event, payload) => (listeners[event] || []).forEach((f) => f(payload));
  const person = (id, name) => ({ id, name, username: null, photo: null, kind: "user", bot: false, phone: null, presence: { state: "recently" } });
  const chat = (id, title, kind, o) => ({ id, title, kind, username: null, unread: 0, pinned: false, muted: false, archived: false, last_message: "Hello", last_date: now - 60, last_out: false, last_read: false, read_max: 1002, mentions: 0, draft: null, bot: false, verified: false, photo: null, ...o });
  const chats = [
    chat(11, "Ada", "user", { draft: "half a thought", last_out: true }),
    chat(12, "Test Bot", "user", { bot: true, username: "sample_bot" }),
    chat(-1000000000021, "Workshop", "supergroup", { unread: 3, mentions: 1 }),
    chat(-1000000000022, "News", "channel", { username: "samplenews" }),
  ];
  const msg = (chat_id, id, text, o) => ({ chat_id, id, text, date: now - 1000 + id, outgoing: false, sender_id: 11, sender_name: "Ada", display_name: "Ada", entities: [], badges: [], classes: [], reactions: [], buttons: [], media: null, has_media: false, views: null, forwards: null, comments: null, keyboard: null, quote: null, forwarded_from: null, protected: false, ...o });
  const history = {
    11: [...Array.from({ length: 200 }, (_, i) => msg(11, 801 + i, `Old message ${801 + i}`)), msg(11, 1001, "Hi"), msg(11, 1002, "Read by Ada", { outgoing: true }), msg(11, 1003, "Not read yet", { outgoing: true, entities: [{ kind: "bold", offset: 0, length: 3 }] }), msg(11, 1004, "See https://t.me/samplenews/5", { forwarded_from: "Grace", reply_to: 900, quote: "the quoted part" })],
    12: [msg(12, 1, "Choose", { buttons: [[{ text: "Press", kind: "callback" }, { text: "Site", kind: "url", value: "https://example.com" }], [{ text: "Pay", kind: "unsupported" }]], keyboard: { rows: [["Yes", "No"]], single_use: true } })],
    "-1000000000021": [msg(-1000000000021, 5, "Hello @you")],
    "-1000000000022": [msg(-1000000000022, 5, "A post", { views: 15300, comments: 4 })],
  };
  const info = (c) => ({ ...c, about: "About text", members: 12, admin: c.id < 0, creator: c.id < 0, left: !!c.left, forum: c.id === -1000000000021, join_requests: 2, contact: false, extra_usernames: [], can_view_members: true, pinned_message_id: 5 });
  const settings = { general: { developer_mode: false }, media: {}, notifications: { timeout_ms: 5000, position: "bottom-right" }, appearance: {}, telegram: { has_hash: true }, startup: {} };
  const answers = {
    login_state: () => ({ state: "ready", step: "ready", me: { id: 1, name: "Me", username: "me" } }),
    startup_status: () => ({}), unlock_status: () => ({ locked: false }), lock_status: () => ({ locked: false }), get_settings: () => settings,
    get_stylesheet: () => "", list_chats: () => chats, chat_folders: () => [{ id: 2, title: "Work", emoticon: "💼", contacts: false, non_contacts: false, groups: true, broadcasts: false, bots: false, exclude_muted: false, exclude_read: false, include: [11], exclude: [], pinned: [] }],
    load_history: ({ chatId, before }) => (history[chatId] || []).filter((m) => !before || m.id < before).slice(-50),
    history_around: ({ chatId, messageId }) => { const all = history[chatId] || []; const i = all.findIndex((m) => m.id >= messageId); return all.slice(Math.max(0, i - 25), i + 25); },
    chat_info: ({ chatId }) => info(chats.find((c) => c.id === chatId) || { id: chatId, title: "Other", kind: "channel", left: true }),
    send_message: ({ request }) => ({ status: "sent", latency_ms: 5, more: [], message: msg(request.chat_id, Math.floor(Math.random() * 1e6) + 1000, request.text, { outgoing: true }) }),
    list_scheduled: ({ chatId }) => [msg(chatId, 7, "Later", { date: now + 7200, outgoing: true })],
    message_receipts: () => ({ read_at: now - 5, readers: [], reactions: [{ person: person(11, "Ada"), emoji: "👍", date: now - 4 }] }),
    press_button: () => ({ message: "Pressed", alert: false, url: null }), bot_commands: () => [{ command: "start", description: "Begin" }],
    unread_mentions: () => [5], list_sponsored: () => [{ id: "00ff", title: "Sample sponsor", text: "Sponsored text", entities: [], url: "https://example.com", button: "Visit", recommended: false, info: null }],
    open_link: ({ link }) => (/\+/.test(link) ? { kind: "invite", hash: "abc" } : { kind: "chat", chat_id: -1000000000022, message: 5, start: null }),
    check_invite: () => ({ chat_id: null, title: "Invited", about: "By link", members: 5, channel: false, request_needed: false, paid: false }), join_chat: ({ chatId }) => ({ status: "joined", chat_id: chatId }), join_invite: () => ({ status: "joined", chat_id: -1000000000021 }),
    own_profile: () => ({ id: 1, first_name: "Me", last_name: "", about: "Bio", username: "me", phone: "15550000000", photo: null, premium: false, delete_after_days: 548 }),
    list_web_logins: () => [{ hash: "9", domain: "example.com", browser: "Firefox", platform: "Linux", active: now, ip: "", region: "Earth" }],
    list_stories: () => [{ person: person(11, "Ada"), unseen: true, stories: [{ id: 1, date: now - 50, expires: now + 999, text: "A story", entities: [], kind: "photo", mime: "image/jpeg", views: null, reaction: null, out: false, seen: false }] }],
    story_file: () => "icon.png", list_invites: () => [{ link: "https://t.me/+abc", title: null, permanent: true, request_needed: false, usage: 3, usage_limit: null, expires: null, pending: 0 }],
    join_requests: () => [{ person: person(31, "Lin"), about: "Let me in", date: now }], forum_topics: () => [{ id: 4, title: "Ideas", color: 7322096, unread: 2, pinned: false, closed: false, top_message: 9 }],
    topic_history: () => [msg(-1000000000021, 6, "In the thread")], comments_thread: () => ({ chat_id: -1000000000021, topic_id: 3 }), list_contacts: () => [person(11, "Ada"), person(31, "Lin")],
    inline_query: () => ({ query_id: "1", results: [{ id: "a", kind: "gif", title: "Cat", description: "A cat" }] }), ui_plugins: () => [], list_plugins: () => [], list_commands: () => [], list_accounts: () => [], list_workspaces: () => [], list_themes: () => [],
    e2e_chat_state: () => null, e2e_group_state: () => null,
    get_media_settings: () => ({ settings: {} }), get_wallpapers: () => ({}), get_appearance: () => ({}), shared_media: () => [], app_info: () => ({ version: "preview", os: "browser" }), save_folder: () => 3, order_folders: () => [],
    sticker_set_of: () => ({ short_name: "s", title: "Set", installed: false }), get_message: () => null, create_invite: () => ({ link: "https://t.me/+new" }), add_members: () => 1,
  };
  // Secret chats (secret.js): a small stateful fake; off until enabled in Settings.
  const sc = { enabled: false, chats: [
    { id: 501, peer_user_id: 11, peer_name: "Ada", status: "ready", originator: true, ttl: 0, unread: 1, last_text: "Only on this device", last_date: now - 30, close_reason: null, peer_layer: 144, created: now - 900 },
    { id: 502, peer_user_id: 31, peer_name: "Lin", status: "incoming", originator: false, ttl: 0, unread: 1, last_text: "", last_date: now - 10, close_reason: null, peer_layer: 46, created: now - 10 },
  ], history: {
    501: [
      { random_id: "1", out: true, date: now - 900, text: "", entities: [], media: null, reply_to: null, ttl: 0, expires_at: null, read: true, service: "Secret chat started. Messages are end-to-end encrypted and exist only on this device." },
      { random_id: "2", out: false, date: now - 60, text: "Only on this device", entities: [{ kind: "bold", offset: 0, length: 4 }], media: null, reply_to: null, ttl: 0, expires_at: null, read: false, service: null },
      { random_id: "3", out: false, date: now - 50, text: "", entities: [], media: { kind: "photo", mime: "image/jpeg", size: 120000, name: null, duration: null, w: 800, h: 600, caption: "A photo", thumb: null, downloadable: true, label: null, lat: null, long: null }, reply_to: null, ttl: 30, expires_at: null, read: false, service: null },
    ],
    502: [{ random_id: "4", out: false, date: now - 10, text: "", entities: [], media: null, reply_to: null, ttl: 0, expires_at: null, read: true, service: "Lin wants to start a secret chat" }],
  } };
  const scChat = (id) => sc.chats.find((c) => c.id === id);
  const scMsg = (chatId, o) => { const m = { random_id: String(Math.floor(Math.random() * 1e12)), out: true, date: Math.floor(Date.now() / 1000), text: "", entities: [], media: null, reply_to: null, ttl: scChat(chatId)?.ttl || 0, expires_at: null, read: false, service: null, ...o }; (sc.history[chatId] ||= []).push(m); return m; };
  Object.assign(answers, {
    secret_status: () => ({ enabled: sc.enabled, warning: "Experimental. No external security review yet (preview).", chats: sc.enabled ? sc.chats : [] }),
    secret_set_enabled: ({ enabled }) => { sc.enabled = enabled; return null; },
    secret_wipe: () => { const n = sc.chats.length; sc.chats = []; return n; },
    secret_start: ({ userId, name }) => { const id = 600 + sc.chats.length; sc.chats.unshift({ id, peer_user_id: userId, peer_name: name || "Someone", status: "waiting", originator: true, ttl: 0, unread: 0, last_text: "", last_date: now, close_reason: null, peer_layer: 46, created: now }); sc.history[id] = []; return id; },
    secret_accept: ({ chatId }) => { scChat(chatId).status = "ready"; scChat(chatId).unread = 0; return null; },
    secret_close: ({ chatId, forget }) => { if (forget) sc.chats = sc.chats.filter((c) => c.id !== chatId); else scChat(chatId).status = "closed"; return null; },
    secret_history: ({ chatId }) => sc.history[chatId] || [],
    secret_send_text: ({ chatId, text, replyTo }) => scMsg(chatId, { text, reply_to: replyTo }),
    secret_send_file: ({ chatId, file }) => scMsg(chatId, { media: { kind: file.kind, mime: file.mime, size: Math.floor(file.data.length * 0.75), name: file.name, duration: file.duration || null, w: file.w || null, h: file.h || null, caption: "", thumb: file.thumb ? `data:image/jpeg;base64,${file.thumb}` : null, downloadable: true, label: null, lat: null, long: null } }),
    secret_send_sticker: ({ chatId }) => scMsg(chatId, { media: { kind: "sticker", mime: "image/webp", size: 1000, name: null, duration: null, w: 512, h: 512, caption: null, thumb: null, downloadable: false, label: "😀", lat: null, long: null } }),
    secret_open_media: () => ({ mime: "image/png", name: "photo.png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }),
    secret_set_ttl: ({ chatId, seconds }) => { scChat(chatId).ttl = seconds; scMsg(chatId, { service: seconds ? `Self-destruct timer set to ${seconds} s` : "Self-destruct timer turned off", read: true }); return null; },
    secret_delete: ({ chatId, randomIds }) => { sc.history[chatId] = (sc.history[chatId] || []).filter((m) => !randomIds.includes(m.random_id)); return null; },
    secret_clear: ({ chatId }) => { sc.history[chatId] = []; return null; },
    secret_typing: () => null,
    secret_mark_read: ({ chatId }) => { scChat(chatId).unread = 0; return null; },
    secret_key: () => ({ grid: Array.from({ length: 144 }, (_, i) => (i * 7) % 4), hex: "1a2b3c4d 5e6f7081 92a3b4c5 d6e7f809 1a2b3c4d 5e6f7081 92a3b4c5 d6e7f809 aabbccdd", fingerprint: "00112233aabbccdd", peer_layer: 144, my_layer: 144, rekeying: false }),
    secret_rekey: () => null,
    picker_stickers: () => ({ recent: [{ id: "77", kind: "sticker", emoji: "😀", width: 512, height: 512, mime: "image/webp" }], sets: [] }),
  });
  const quiet = /^(mark_read|typing|save_draft|set_|edit_|delete_|send_|leave_|clear_|read_|react_|pin_|unpin_|start_|sponsored_event|order_|terminate_|answer_|revoke_|create_|end_|add_contact|mark_unread|install_|join_chat|discard_)/;
  window.MG_MOCK = {
    async invoke(cmd, args = {}) {
      window.MG_CALLS.push([cmd, args]);
      if (answers[cmd]) return structuredClone(answers[cmd](args));
      if (quiet.test(cmd)) return null;
      window.MG_UNKNOWN.push(cmd);
      throw `preview: no answer for ${cmd}`;
    },
    async listen(event, fn) { (listeners[event] ||= []).push(fn); return () => {}; },
  };
}

const port = Number(process.argv[2]) || 4179;
createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://localhost").pathname)).replace(/^([\\/]|\.\.)+/, "") || "index.html";
  if (path === "mock.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(`(${mock})();`);
  try {
    let body = await readFile(join(root, path));
    if (path === "index.html") body = String(body).replace("<script ", '<script src="mock.js"></script>\n  <script ');
    res.writeHead(200, { "content-type": types[extname(path)] || "application/octet-stream", "cache-control": "no-store" }).end(body);
  } catch { res.writeHead(404).end(); }
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
