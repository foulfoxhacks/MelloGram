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
    "-1000000000022": [msg(-1000000000022, 5, "A post", { views: 15300, comments: 4 }), msg(-1000000000022, 6, "", { views: 900, has_media: true, media: { kind: "unsupported", mime: "telegram/giveaway", title: "Giveaway: 3 × Telegram Premium for 3 months", emoji: "🎁" } })],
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
    // Stories and channel tools (channels.js, stories.js).
    story_targets: () => [{ ...person(-1000000000022, "News"), kind: "channel" }], send_story: () => null, edit_story: () => null, story_link: () => "https://t.me/me/s/1",
    story_archive: () => ({ count: 2, pinned_to_top: [1], next_offset: null, stories: [1, 2].map((id) => ({ id, date: now - id * 86400, expires: now - id * 86400 + 86400, text: `Story ${id}`, entities: [], kind: id === 2 ? "video" : "photo", mime: id === 2 ? "video/mp4" : "image/jpeg", views: 40 + id, reaction: null, out: true, seen: true, pinned: id === 1, edited: false, protected: false, audience: "contacts", duration: id === 2 ? 12 : null, forwards: 1, reactions: 3, albums: [] })) }),
    pinned_stories: () => ({ count: 1, pinned_to_top: [], next_offset: null, stories: [{ id: 1, date: now - 86400, expires: now, text: "Story 1", entities: [], kind: "photo", mime: "image/jpeg", views: 41, reaction: null, out: true, seen: true, pinned: true, edited: false, protected: false, audience: "everybody", duration: null, forwards: 0, reactions: 0, albums: [] }] }),
    story_albums: () => [{ id: 1, title: "Trips" }], album_stories: () => ({ count: 0, pinned_to_top: [], next_offset: null, stories: [] }), create_story_album: ({ title }) => ({ id: 2, title }),
    story_viewers: () => ({ count: 2, views: 2, forwards: 0, reactions: 1, next_offset: null, viewers: [{ person: person(11, "Ada"), date: now - 30, reaction: "❤", kind: "view", blocked: false }, { person: person(31, "Lin"), date: now - 90, reaction: null, kind: "view", blocked: false }] }),
    peer_stories: ({ chatId }) => ({ person: { ...person(chatId, "News"), kind: "channel" }, unseen: false, stories: [{ id: 3, date: now - 50, expires: now + 999, text: "Channel story", entities: [], kind: "photo", mime: "image/jpeg", views: 120, reaction: null, out: true, seen: true, pinned: false, edited: false, protected: false, audience: "everybody", duration: null, forwards: 2, reactions: 5, albums: [] }] }),
    stealth_status: () => ({ active_until: null, cooldown_until: null }), activate_stealth: () => ({ active_until: now + 1500, cooldown_until: now + 3600 }),
    chat_stats: ({ chatId }) => {
      const x = Array.from({ length: 30 }, (_, i) => (now - (29 - i) * 86400) * 1000);
      const chart = (title, series, o = {}) => ({ state: "ready", zoom_token: "z", chart: { title, x, percentage: false, stacked: false, y_scaled: false, ...o, series: series.map(([key, name, kind, f]) => ({ key, name, kind, color: null, values: x.map((_, i) => f(i)) })) } });
      return { kind: chatId === -1000000000022 ? "channel" : "group", period: [now - 30 * 86400, now], dc: 2,
        metrics: [{ key: "followers", label: "Followers", current: 15300, previous: 14900, percent: false }, { key: "notifications", label: "Notifications enabled", current: 38.2, previous: null, percent: true }, { key: "views_per_post", label: "Views per post", current: 2100, previous: 2300, percent: false }],
        graphs: [{ key: "growth", title: "Growth", graph: chart("Growth", [["y0", "Total", "line", (i) => 14900 + i * 13]]) }, { key: "followers", title: "Followers", graph: chart("Followers", [["y0", "Joined", "bar", (i) => 20 + (i % 7) * 3], ["y1", "Left", "bar", (i) => 5 + (i % 3)]], { stacked: true }) },
          { key: "views_by_source", title: "Views by source", graph: chart("Sources", [["y0", "Channel", "area", (i) => 60 + (i % 5)], ["y1", "Search", "area", (i) => 20 + (i % 4)]], { percentage: true, stacked: true }) }, { key: "languages", title: "Languages", graph: { state: "async", token: "lang" } }, { key: "mute", title: "Notifications", graph: { state: "error", error: "Not enough data to show this graph." } }],
        recent: [{ kind: "message", id: 5, views: 15300, forwards: 12, reactions: 40 }, { kind: "story", id: 3, views: 120, forwards: 2, reactions: 5 }],
        top_posters: chatId === -1000000000022 ? [] : [{ person: person(11, "Ada"), detail: "120 messages · 40 characters on average" }], top_admins: [], top_inviters: [] };
    },
    load_stats_graph: () => ({ state: "ready", zoom_token: null, chart: { title: "Languages", x: [0, 1, 2], percentage: false, stacked: false, y_scaled: false, series: [{ key: "y0", name: "English", kind: "bar", color: "#3497ed", values: [5, 7, 6] }] } }),
    message_stats: () => ({ public_forwards: 3, dc: 2, views: { state: "async", token: "v" }, reactions: { state: "error", error: "No reactions yet." } }), story_stats: () => ({ public_forwards: 0, dc: 2, views: { state: "async", token: "v" }, reactions: { state: "error", error: "No reactions yet." } }),
    boost_status: () => ({ level: 2, current_level_boosts: 7, boosts: 9, gift_boosts: null, next_level_boosts: 15, premium_audience: 12.5, url: "https://t.me/boost/samplenews", my_boost: false, my_boost_slots: [], prepaid_giveaways: 0, progress: 0.25 }),
    my_boosts: () => [{ slot: 1, chat: null, date: now, expires: now + 30 * 86400, cooldown_until: null }], apply_boost: () => [],
    list_boosters: () => ({ count: 9, next_offset: null, boosters: [{ person: person(11, "Ada"), date: now - 86400, expires: now + 29 * 86400, multiplier: 1, gift: false, giveaway: false, unclaimed: false }] }),
    boost_link_chat: () => -1000000000022,
    update_story_album: () => null, reply_story: () => null, add_welcome_message: () => null,
    giveaway_info: () => ({ kind: "giveaway", quantity: 3, months: 3, stars: null, prize: null, until: now + 86400, only_new_subscribers: false, winners_visible: true, countries: [], channels: [{ ...person(-1000000000022, "News"), kind: "channel" }], winners: [], unclaimed: 0, additional_channels: 0, refunded: false, status: { state: "active", participating: true, preparing_results: false, start_date: now - 3600, joined_too_early: null, admin_of: null, disallowed_country: null } }),
    welcome_messages: () => [{ id: 1, date: now - 3600, text: "Welcome! Read the pinned message first.", entities: [], has_media: false }],
    channel_recommendations: () => [{ ...person(-1000000000041, "Science Daily"), kind: "channel" }],
    news_feed: () => ({ posts: [{ channel: { ...person(-1000000000022, "News"), kind: "channel" }, message: msg(-1000000000022, 5, "A post", { views: 15300 }) }], recommended: [{ channel: { ...person(-1000000000041, "Science Daily"), kind: "channel" }, message: msg(-1000000000041, 9, "Recommended post", { views: 900 }) }], recommended_channels: [{ ...person(-1000000000041, "Science Daily"), kind: "channel" }] }),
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
