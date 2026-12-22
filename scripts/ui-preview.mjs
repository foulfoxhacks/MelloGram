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
    chat(-1000000000022, "News", "channel", { username: "samplenews", community_id: -1000000000050 }),
    chat(-1000000000050, "Makers", "community", { collapsed: false, last_message: "2 chats" }),
  ];
  chats[2].community_id = -1000000000050;
  const msg = (chat_id, id, text, o) => ({ chat_id, id, text, date: now - 1000 + id, outgoing: false, sender_id: 11, sender_name: "Ada", display_name: "Ada", entities: [], badges: [], classes: [], reactions: [], buttons: [], media: null, has_media: false, views: null, forwards: null, comments: null, keyboard: null, quote: null, forwarded_from: null, protected: false, ...o });
  const history = {
    11: [...Array.from({ length: 200 }, (_, i) => msg(11, 801 + i, `Old message ${801 + i}`)), msg(11, 1001, "Hi"), msg(11, 1002, "Read by Ada", { outgoing: true }), msg(11, 1003, "Not read yet", { outgoing: true, entities: [{ kind: "bold", offset: 0, length: 3 }] }), msg(11, 1004, "See https://t.me/samplenews/5", { forwarded_from: "Grace", reply_to: 900, quote: "the quoted part" })],
    12: [msg(12, 1, "Choose", { buttons: [[{ text: "Press", kind: "callback" }, { text: "Site", kind: "url", value: "https://example.com" }], [{ text: "Pay", kind: "unsupported" }]], keyboard: { rows: [["Yes", "No"]], single_use: true } })],
    "-1000000000021": [msg(-1000000000021, 4, "", { service: "Ada added this chat to a community", classes: ["mg-service", "mg-tgc-1000000000050"] }), msg(-1000000000021, 5, "Hello @you"),
      msg(-1000000000021, 6, "Long story\nline two\nline three\nline four\ndone", { entities: [{ kind: "blockquote", offset: 0, length: 40, extra: "collapsed" }, { kind: "bold", offset: 41, length: 4 }, { kind: "underline", offset: 0, length: 4 }] }),
      msg(-1000000000021, 7, "Release notes", { rich: { rtl: false, blocks: [
        { type: "heading", level: 2, text: { text: "Release notes", entities: [] } },
        { type: "paragraph", text: { text: "What changed this week:", entities: [{ kind: "italic", offset: 0, length: 12 }] } },
        { type: "list", ordered: false, start: null, items: [{ text: { text: "Faster sync", entities: [] }, checkbox: true, checked: true, blocks: [] }, { text: { text: "Rich messages", entities: [] }, checkbox: true, checked: false, blocks: [] }] },
        { type: "table", title: null, bordered: true, striped: true, rows: [[{ text: { text: "Build", entities: [] }, header: true, align: "", colspan: 1, rowspan: 1 }, { text: { text: "Size", entities: [] }, header: true, align: "right", colspan: 1, rowspan: 1 }], [{ text: { text: "desktop", entities: [] }, header: false, align: "", colspan: 1, rowspan: 1 }, { text: { text: "12 MB", entities: [] }, header: false, align: "right", colspan: 1, rowspan: 1 }]] },
        { type: "buttons", align: null, buttons: [{ text: "Changelog", kind: "url", value: "https://example.com", style: null }, { text: "Version", kind: "copy", value: "1.2.3", style: null }] },
        { type: "file", document_id: "77", name: "notes.pdf", size: 20480, mime: "application/pdf", caption: null, upload: null },
      ] } })],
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
    send_rich_message: ({ chatId, doc }) => msg(chatId, Math.floor(Math.random() * 1e6) + 1000, "rich", { outgoing: true, rich: doc }),
    save_rich_file: ({ name }) => ({ path: `Downloads/MelloGram/${name || "file"}`, risky: false }), press_rich_button: () => "Pressed", to_markup: ({ text }) => text,
    list_communities: () => [{ id: -1000000000050, title: "Makers", photo: null, creator: true, admin: true, left: false, collapsed: false }],
    community_info: ({ communityId }) => ({ id: communityId, title: "Makers", photo: null, creator: true, admin: true, left: false, collapsed: false, about: "Groups and channels for makers", admins: 2, banned: 0, pending_requests: 1, mute_until: null,
      linked: [{ chat_id: -1000000000021, title: "Workshop", kind: "supergroup", username: null, photo: null, visible: true, can_view_history: true, joined: true }, { chat_id: -1000000000022, title: "News", kind: "channel", username: "samplenews", photo: null, visible: false, can_view_history: true, joined: true }, { chat_id: -1000000000023, title: "Help desk", kind: "supergroup", username: "help", photo: null, visible: true, can_view_history: false, joined: false }] }),
    community_link_requests: () => ({ total: 1, next_offset: null, requests: [{ chat_id: -1000000000024, title: "Robotics", kind: "supergroup", requested_by: person(31, "Lin"), date: now - 300, visible: true }] }),
    community_member_chats: () => ({ created: [], joined: [{ chat_id: -1000000000021, title: "Workshop", kind: "supergroup", username: null, photo: null, visible: true, can_view_history: true, joined: true }] }),
    community_link: () => true, mute_community: () => null, collapse_community: () => null, join_community: () => null, community_ban: () => null, create_community: () => -1000000000050,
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
