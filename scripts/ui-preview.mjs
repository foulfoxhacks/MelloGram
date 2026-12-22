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
    12: [msg(12, 1, "Choose", { buttons: [[{ text: "Press", kind: "callback" }, { text: "Site", kind: "url", value: "https://example.com" }], [{ text: "Pay", kind: "unsupported" }]], keyboard: { rows: [["Yes", "No"]], single_use: true } }),
      msg(12, 2, "Bot apps", { sender_id: 12, sender_name: "Test Bot", buttons: [[{ text: "Open shop", kind: "web-app", value: "https://example.com/app" }, { text: "Log in", kind: "url-auth", value: "https://example.com/login" }], [{ text: "Buy", kind: "buy" }]] }),
      msg(12, 3, "", { sender_id: 12, sender_name: "Test Bot", bot_extra: { game: { short_name: "tetris", title: "Tetris", description: "Stack the blocks" }, widget: null, ephemeral: false }, buttons: [[{ text: "Play Tetris", kind: "game" }]] }),
      msg(12, 4, "Weather", { sender_id: 12, sender_name: "Test Bot", bot_extra: { game: null, widget: { width: 300, height: 90, html: "<p style='font:16px sans-serif;margin:8px'>☀️ 21° <b>Sunny</b></p><script>parent.document.title='pwned'</script>", can_query: false }, ephemeral: false } }),
      msg(12, 5, "Tap the keyboard", { sender_id: 12, sender_name: "Test Bot", keyboard: { rows: [["Order", "Help"]], single_use: false, web_app_urls: [["https://example.com/order", null]] } })],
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
    // bots and mini apps (bots.js)
    open_mini_app: ({ request }) => ({ id: (window.MG_APPS = (window.MG_APPS || 0) + 1), url: "/miniapp-demo.html", mode: "frame", fullscreen: false, bot_id: request.botId, chat_id: request.chatId ?? request.botId, keep_alive: !["game", "keyboard"].includes(request.kind), query_id: "77", can_send_data: request.kind === "keyboard", game: request.kind === "game" }),
    mini_app_prolong: () => true, mini_app_close: () => null, mini_app_confirm_close: () => null, mini_app_focus: () => null, mini_app_deliver: () => null, mini_app_fullscreen: () => true,
    mini_app_send_data: () => null, mini_app_custom_method: ({ method }) => ({ ok: true, method }), mini_app_can_write: () => false, mini_app_allow_write: () => null, mini_app_share_phone: () => null,
    bot_apps: ({ botId }) => ({ bot_id: botId, name: "Test Bot", username: "sample_bot", menu_button: { text: "Shop", url: "https://example.com/app" }, has_main_app: true, attach_menu: true, attach_menu_enabled: false, privacy_policy_url: "https://example.com/privacy", has_welcome_messages: true }),
    attach_menu_bots: () => [{ bot_id: 12, name: "Test Bot", request_write_access: false, inactive: false, in_attach_menu: true, in_side_menu: false, peer_types: ["users", "groups", "same-bot"] }],
    toggle_attach_menu: () => null, bot_app_info: ({ botId, shortName }) => ({ bot_id: botId, short_name: shortName, title: "Sample app", description: "A demo mini app.", request_write_access: true, inactive: true }),
    resolve_app_link: ({ link }) => (/\/sample_bot\/shop/.test(link) ? { bot_id: 12, link: { kind: "named", bot: "sample_bot", app: "shop", start: null, compact: false, fullscreen: false } } : /startapp/.test(link) ? { bot_id: 12, link: { kind: "main", bot: "sample_bot", start: null, compact: false, fullscreen: false } } : null),
    game_high_scores: () => [{ position: 1, user_id: 11, name: "Ada", score: 4200 }, { position: 2, user_id: 1, name: "Me", score: 900 }],
    request_url_auth: () => ({ status: "request", bot_id: 12, bot_name: "Test Bot", bot_username: "sample_bot", domain: "example.com", request_write_access: true, request_phone_number: true, browser: "Firefox", platform: "Linux", ip: "203.0.113.5", region: "Earth", match_codes: ["12", "47", "83"], verified_app_name: null }),
    accept_url_auth: () => ({ status: "accepted", url: null }), decline_url_auth: () => null, press_ephemeral_button: () => ({ message: "Ephemeral pressed", alert: false, url: null }),
    bot_welcome_messages: ({ chatId }) => [msg(chatId, 1, "Welcome! Only you can see this.", { sender_id: chatId, bot_extra: { ephemeral: true }, buttons: [[{ text: "Got it", kind: "callback" }]] })],
    sticker_set_of: () => ({ short_name: "s", title: "Set", installed: false }), get_message: () => null, create_invite: () => ({ link: "https://t.me/+new" }), add_members: () => 1,
  };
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

/** A stand-in mini app speaking the official iframe protocol. */
const DEMO_APP = `<!doctype html><meta charset="utf-8"><title>Demo mini app</title>
<body style="font:15px system-ui;padding:16px"><h3>Demo mini app</h3><p id="log">ready</p>
<button id="phone">Request phone</button> <button id="write">Request write access</button> <button id="clip">Read clipboard</button>
<button id="cloud">Cloud storage</button> <button id="popup">Popup</button> <button id="link">Open link</button> <button id="close">Close</button>
<script>
const post = (eventType, eventData) => parent.postMessage(JSON.stringify({ eventType, eventData }), "*");
const log = (t) => { document.getElementById("log").textContent = t; window.LOG = (window.LOG || []).concat(t); };
addEventListener("message", (e) => { try { const m = JSON.parse(e.data); log(m.eventType + " " + JSON.stringify(m.eventData)); if (m.eventType === "main_button_pressed") post("web_app_open_popup", { title: "Buy", message: "Buy it?", buttons: [{ id: "y", type: "ok" }, { type: "cancel" }] }); } catch {} });
post("iframe_ready", { reload_supported: false }); post("web_app_ready"); post("web_app_request_viewport");
post("web_app_setup_main_button", { is_visible: true, is_active: true, text: "Buy", color: "#2481cc", text_color: "#ffffff" });
post("web_app_setup_back_button", { is_visible: true });
const on = (id, f) => document.getElementById(id).onclick = f;
on("phone", () => post("web_app_request_phone")); on("write", () => post("web_app_request_write_access"));
on("clip", () => post("web_app_read_text_from_clipboard", { req_id: "c1" })); on("cloud", () => post("web_app_invoke_custom_method", { req_id: "r1", method: "getStorageValues", params: { keys: ["a"] } }));
on("popup", () => post("web_app_open_popup", { message: "Hello from the app", buttons: [{ id: "x", type: "destructive", text: "Delete" }, { type: "close" }] }));
on("link", () => post("web_app_open_link", { url: "https://example.com" })); on("close", () => post("web_app_close"));
</script>`;

const port = Number(process.argv[2]) || 4179;
createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://localhost").pathname)).replace(/^([\\/]|\.\.)+/, "") || "index.html";
  if (path === "miniapp-demo.html") return res.writeHead(200, { "content-type": "text/html" }).end(DEMO_APP);
  if (path === "mock.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(`(${mock})();`);
  try {
    let body = await readFile(join(root, path));
    if (path === "index.html") body = String(body).replace("<script ", '<script src="mock.js"></script>\n  <script ');
    res.writeHead(200, { "content-type": types[extname(path)] || "application/octet-stream", "cache-control": "no-store" }).end(body);
  } catch { res.writeHead(404).end(); }
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
