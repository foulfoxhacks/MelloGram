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
    11: [...Array.from({ length: 200 }, (_, i) => msg(11, 801 + i, `Old message ${801 + i}`)), msg(11, 1001, "Hi"), msg(11, 1002, "Read by Ada", { outgoing: true }), msg(11, 1003, "Not read yet", { outgoing: true, entities: [{ kind: "bold", offset: 0, length: 3 }] }), msg(11, 1004, "See https://t.me/samplenews/5", { forwarded_from: "Grace", reply_to: 900, quote: "the quoted part" }),
      // Media parity: self-destructing, view-once and expired media, and music for the playlist.
      msg(11, 1005, "", { has_media: true, media: { kind: "photo", mime: "image/jpeg", ttl_seconds: 10, view_once: false, expired: false, unopened: true } }),
      msg(11, 1006, "", { has_media: true, media: { kind: "video", mime: "video/mp4", duration: 4, ttl_seconds: 2147483647, view_once: true, expired: false, unopened: true } }),
      msg(11, 1007, "", { has_media: true, media: { kind: "photo", ttl_seconds: 5, view_once: false, expired: true } }),
      msg(11, 1008, "", { has_media: true, media: { kind: "audio", mime: "audio/mpeg", title: "First Song", performer: "Sample Band", duration: 185, file_name: "first.mp3", size: 3000000 } }),
      msg(11, 1009, "", { has_media: true, media: { kind: "audio", mime: "audio/mpeg", title: "Second Song", performer: "Sample Band", duration: 201, file_name: "second.mp3", size: 3200000 } })],
    12: [msg(12, 1, "Choose", { buttons: [[{ text: "Press", kind: "callback" }, { text: "Site", kind: "url", value: "https://example.com" }], [{ text: "Pay", kind: "unsupported" }]], keyboard: { rows: [["Yes", "No"]], single_use: true } }),
      msg(12, 2, "Bot apps", { sender_id: 12, sender_name: "Test Bot", buttons: [[{ text: "Open shop", kind: "web-app", value: "https://example.com/app" }, { text: "Log in", kind: "url-auth", value: "https://example.com/login" }], [{ text: "Buy", kind: "buy" }]] }),
      msg(12, 3, "", { sender_id: 12, sender_name: "Test Bot", bot_extra: { game: { short_name: "tetris", title: "Tetris", description: "Stack the blocks" }, widget: null, ephemeral: false }, buttons: [[{ text: "Play Tetris", kind: "game" }]] }),
      msg(12, 4, "Weather", { sender_id: 12, sender_name: "Test Bot", bot_extra: { game: null, widget: { width: 300, height: 90, html: "<p style='font:16px sans-serif;margin:8px'>☀️ 21° <b>Sunny</b></p><script>parent.document.title='pwned'</script>", can_query: false }, ephemeral: false } }),
      msg(12, 5, "Tap the keyboard", { sender_id: 12, sender_name: "Test Bot", keyboard: { rows: [["Order", "Help"]], single_use: false, web_app_urls: [["https://example.com/order", null]] } })],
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
    // Media parity (app/ui/media_parity.js)
    begin_upload: () => "up1", upload_chunk: () => 0, finish_upload: ({ id }) => ({ path: `/staged/${id}`, name: "file", bytes: 1 }), cancel_upload: () => null,
    media_file: () => ({ url: "logo.png" }), open_ttl_media: () => null, purge_message_media: () => 1, chat_photo_video: () => null,
    send_rich_media: ({ request }) => ({ status: "sent", latency_ms: 5, more: [], message: msg(request.chat_id, Math.floor(Math.random() * 1e6) + 1000, request.text, { outgoing: true, has_media: true, media: { kind: { photo: "photo", video: "video", round: "round-video", audio: "audio", file: "document" }[request.media.kind], ttl_seconds: request.media.ttl_seconds, view_once: request.media.ttl_seconds === 2147483647, title: request.media.audio?.title, performer: request.media.audio?.performer, duration: request.media.video?.duration ?? request.media.audio?.duration, file_name: request.media.file_name } }) }),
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
    send_rich_message: ({ chatId, doc }) => msg(chatId, Math.floor(Math.random() * 1e6) + 1000, "rich", { outgoing: true, rich: doc }),
    save_rich_file: ({ name }) => ({ path: `Downloads/MelloGram/${name || "file"}`, risky: false }), press_rich_button: () => "Pressed", to_markup: ({ text }) => text,
    list_communities: () => [{ id: -1000000000050, title: "Makers", photo: null, creator: true, admin: true, left: false, collapsed: false }],
    community_info: ({ communityId }) => ({ id: communityId, title: "Makers", photo: null, creator: true, admin: true, left: false, collapsed: false, about: "Groups and channels for makers", admins: 2, banned: 0, pending_requests: 1, mute_until: null,
      linked: [{ chat_id: -1000000000021, title: "Workshop", kind: "supergroup", username: null, photo: null, visible: true, can_view_history: true, joined: true }, { chat_id: -1000000000022, title: "News", kind: "channel", username: "samplenews", photo: null, visible: false, can_view_history: true, joined: true }, { chat_id: -1000000000023, title: "Help desk", kind: "supergroup", username: "help", photo: null, visible: true, can_view_history: false, joined: false }] }),
    community_link_requests: () => ({ total: 1, next_offset: null, requests: [{ chat_id: -1000000000024, title: "Robotics", kind: "supergroup", requested_by: person(31, "Lin"), date: now - 300, visible: true }] }),
    community_member_chats: () => ({ created: [], joined: [{ chat_id: -1000000000021, title: "Workshop", kind: "supergroup", username: null, photo: null, visible: true, can_view_history: true, joined: true }] }),
    community_link: () => true, mute_community: () => null, collapse_community: () => null, join_community: () => null, community_ban: () => null, create_community: () => -1000000000050,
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
    // account security (account_security.js)
    two_step_status: () => ({ has_password: true, has_recovery: true, hint: "pet", email_unconfirmed_pattern: null, login_email_pattern: "a***@example.com", reset: { state: "none" }, has_secure_values: false, supported: true }),
    password_strength: ({ password }) => ({ score: Math.min(4, Math.floor(password.length / 4)), advice: password.length < 8 ? "Add more words" : null }),
    check_two_step_password: () => "a***@example.com", set_two_step_password: () => ({ result: "email-code-sent", length: 6 }), set_two_step_hint: () => ({ result: "done" }),
    set_recovery_email: () => ({ result: "email-code-sent", length: 6 }), request_password_recovery: () => "a***@example.com", check_recovery_code: () => true,
    recover_two_step_password: () => null, reset_two_step_password: () => ({ result: "requested", until: now + 7 * 86400 }), login_request_recovery: () => "a***@example.com",
    login_recover: () => ({ state: "ready", me: { id: 1, name: "Me", username: "me" } }), login_reset_password: () => ({ result: "requested", until: now + 7 * 86400 }),
    send_change_phone_code: ({ phone }) => ({ phone: phone.replace(/\D/g, ""), hash: "h", delivery: { via: "sms", length: 5 } }), change_phone: () => ({ id: 1, name: "Me", username: "me" }),
    send_login_email_code: () => ({ pattern: "n***@example.com", length: 6 }), verify_login_email: () => "new@example.com",
    list_passkeys: () => [{ id: "pk1", name: "Laptop", date: now - 86400 * 30, last_used: now - 3600 }],
    // money (money.js)
    stars_overview: () => ({ balance: { value: 1250, nanos: 0, ton: false }, ton: { value: 2500000000, nanos: 0, ton: true } }),
    stars_transactions: ({ ton }) => ({ balance: { value: 1250, nanos: 0, ton: !!ton }, next_offset: null, items: [
      { id: "t1", amount: { value: ton ? 1500000000 : 500, nanos: 0, ton: !!ton }, date: now - 3600, peer: { kind: "fragment", id: null, name: "Fragment" }, title: null, description: null, photo: null, refund: false, pending: false, failed: false, gift: false, reaction: false, subscription_period: null, msg_id: null, url: null, premium_months: null, paid_messages: null, stargift: false },
      { id: "t2", amount: { value: -50, nanos: 0, ton: false }, date: now - 7200, peer: { kind: "user", id: 12, name: "Test Bot" }, title: "Pro plan", description: "One month", photo: null, refund: false, pending: false, failed: false, gift: false, reaction: false, subscription_period: 2592000, msg_id: null, url: null, premium_months: null, paid_messages: null, stargift: false }] }),
    stars_subscriptions: () => ({ next_offset: null, missing_balance: null, items: [{ id: "s1", peer: { kind: "user", id: 12, name: "Test Bot" }, until: now + 86400 * 20, period: 2592000, amount: 50, title: "Pro plan", photo: null, canceled: false, can_refulfill: false, missing_balance: false, bot_canceled: false }] }),
    stars_topup_options: () => [{ stars: 100, currency: "USD", amount: 199, extended: false }, { stars: 500, currency: "USD", amount: 999, extended: false }],
    invoice_form: ({ invoice, link }) => (invoice?.kind === "stars-topup" || /card/.test(link || "")
      ? { form_id: "9007199254740993", kind: "card", title: "Stars", description: "", photo: null, recipient: { id: 12, name: "Test Bot", username: "sample_bot" }, currency: "USD", prices: [{ label: "100 Stars", amount: 199 }], total: 199, test: true, recurring: false, subscription_period: null, terms_url: null, needs: { name: false, phone: false, email: true, shipping: false, flexible: false }, max_tip: 0, suggested_tips: [], saved_info: null, can_save: true, provider_url: "https://pay.example.com/form", native_provider: null, other_methods: [], balance: null }
      : { form_id: "9007199254740995", kind: "stars", title: "Pro plan", description: "One month of extras", photo: null, recipient: { id: 12, name: "Test Bot", username: "sample_bot" }, currency: "XTR", prices: [{ label: "Pro", amount: 50 }], total: 50, test: false, recurring: false, subscription_period: null, terms_url: null, needs: { name: false, phone: false, email: false, shipping: false, flexible: false }, max_tip: null, suggested_tips: [], saved_info: null, can_save: false, provider_url: null, native_provider: null, other_methods: [], balance: { value: 1250, nanos: 0, ton: false } }),
    pay_stars_invoice: () => ({ result: "done" }), validate_payment_info: () => [], pay_with_provider: () => ({ result: "cancelled" }),
    payment_receipt: () => ({ date: now - 100, title: "Pro plan", description: "One month", photo: null, recipient: { id: 12, name: "Test Bot" }, currency: "XTR", total: 50, prices: [{ label: "Pro", amount: 50 }], tip: null, shipping: null, info: null, paid_with: null, transaction_id: "tx1", stars: true }),
    saved_payment_info: () => ({ info: { name: "Ada", email: "ada@example.com", phone: null, shipping_address: null }, has_credentials: false }),
    revenue_stats: () => ({ current: { value: 900, nanos: 0, ton: false }, available: { value: 800, nanos: 0, ton: false }, overall: { value: 5000, nanos: 0, ton: false }, withdrawal_enabled: true, next_withdrawal_at: null, usd_rate: 0.013 }),
    revenue_withdrawal_url: () => "https://fragment.com/", revenue_ads_url: () => "https://ads.telegram.org/",
    star_gifts: () => [{ id: "5170145012310081615", stars: 15, convert_stars: 13, upgrade_stars: null, limited: false, sold_out: false, remains: null, total: null, require_premium: false, birthday: false, title: null, sticker: null, sticker_mime: null, per_user_remains: null, locked_until: null, auction: false }, { id: "2", stars: 350, convert_stars: 300, upgrade_stars: 25, limited: true, sold_out: false, remains: 12, total: 1000, require_premium: false, birthday: false, title: "Rose", sticker: null, sticker_mime: null, per_user_remains: null, locked_until: null, auction: false }],
    can_send_gift: () => null, unique_gift: () => ({ id: "1", title: "Plush Pepe", slug: "PlushPepe-1", num: 1, owner: "Ada", owner_address: null, attributes: [{ kind: "model", name: "Frog", rarity_permille: 12, rarity: null, colors: null }], issued: 1000, total: 5000, value: null, resale: [], sticker: null, sticker_mime: null, link: "https://t.me/nft/PlushPepe-1" }),
    saved_gifts: () => ({ count: 1, next_offset: null, items: [{ gift_ref: "u:5", from: { kind: "user", id: 11, name: "Ada" }, date: now - 86400, message: "Happy birthday", name_hidden: false, unsaved: false, pinned: false, refunded: false, can_upgrade: false, convert_stars: 13, upgrade_stars: null, transfer_stars: null, gift: { id: "1", stars: 15, convert_stars: 13, limited: false, sold_out: false, sticker: null }, unique: null }] }),
    premium_promo: () => ({ status: "Go beyond the limits.", sections: ["double_limits"], options: [{ months: 1, currency: "USD", amount: 499, bot_url: "https://t.me/$premium1", current: false, can_upgrade: false }, { months: 12, currency: "USD", amount: 3599, bot_url: "https://t.me/PremiumBot?start=12", current: false, can_upgrade: false }] }),
    premium_gift_options: () => [{ users: 1, months: 3, currency: "XTR", amount: 1000 }], check_gift_code: () => ({ from: { kind: "chat", id: -1000000000022, name: "News" }, to: null, date: now - 100, days: 90, used: null, via_giveaway: true }),
    wallet_state: () => null, wallet_transactions: () => ({ balance: 0, items: [], next_offset: null }),
    ...callAnswers(),
    ...connectivityAnswers(),
  };
  // ---- connectivity (connectivity.js, restore.js, dictation.js): stateful proxy list ----
  function connectivityAnswers() {
    const net = { proxies: [
      { id: "p1", kind: "mtproto", host: "proxy.example.org", port: 443, address: "proxy.example.org:443", username: null, has_secret: true, connectable: true, mode: "faketls", tls_domain: "example.com", health: { ok: true, latency_ms: 84, error: null, checked_at: now }, active: false },
      { id: "p2", kind: "socks5", host: "127.0.0.1", port: 9050, address: "127.0.0.1:9050", username: "alice", has_secret: true, connectable: true, mode: null, tls_domain: null, health: { ok: false, latency_ms: null, error: "connection refused", checked_at: now }, active: false },
      { id: "p3", kind: "web", host: "web.example.net", port: 443, address: "web.example.net:443", username: null, has_secret: true, connectable: false, mode: null, tls_domain: null, health: null, active: false },
    ], enabled: false, selected: "p1", auto_switch: false, use_for_calls: false, live: false };
    let data = { data_saver: false, wifi_mb: 15, cellular_mb: 1, autoplay_on_cellular: false, follow_system_saver: true, customized: false };
    // Kept in localStorage so a reload shows the restore working.
    let restore = (() => { try { return JSON.parse(localStorage.getItem("mg-preview-restore")) || null; } catch { return null; } })() || { enabled: true, views: {}, detached: [] };
    const keep = () => { try { localStorage.setItem("mg-preview-restore", JSON.stringify(restore)); } catch { /* private mode */ } };
    let seq = 4;
    const parse = (link) => {
      const u = new URL(link.replace(/^tg:(\/\/)?/, "https://t.me/").replace(/^(?!\w+:)/, "https://"));
      const q = Object.fromEntries(u.searchParams);
      const kind = /socks/.test(u.pathname) || /^socks/.test(u.protocol) ? "socks5" : /webproxy/.test(u.pathname) ? "web" : u.protocol === "http:" ? "http" : "mtproto";
      const host = q.server || u.hostname;
      if (!host || (kind !== "web" && !(Number(q.port || u.port) > 0))) throw "the link has no server or port";
      const secret = q.secret || "";
      const mode = kind !== "mtproto" ? null : /^ee/i.test(secret) ? "faketls" : /^dd/i.test(secret) ? "dd" : "plain";
      return { id: "", kind, host, port: kind === "web" ? 443 : Number(q.port || u.port), address: `${host}:${kind === "web" ? 443 : q.port || u.port}`, username: q.user || null, has_secret: !!(secret || q.pass), connectable: kind !== "web", mode, tls_domain: mode === "faketls" ? "example.com" : null, health: null, active: false };
    };
    const view = () => ({ ...net, obfuscated_transport: true, legacy_proxy: null, proxies: net.proxies.map((p) => ({ ...p, active: net.enabled && net.live && p.id === net.selected })) });
    return {
      proxy_settings: view,
      proxy_parse_link: ({ link }) => parse(link),
      proxy_save: ({ id, proxy }) => {
        const p = proxy.link ? parse(proxy.link) : { kind: proxy.kind, host: proxy.host, port: proxy.port, address: `${proxy.host}:${proxy.port}`, username: proxy.username, has_secret: !!proxy.secret, connectable: proxy.kind !== "web", mode: proxy.kind === "mtproto" ? "plain" : null, tls_domain: null, health: null };
        if (!p.host) throw "“” is not a valid proxy host";
        const old = net.proxies.find((x) => x.id === id || (x.host === p.host && x.port === p.port && x.kind === p.kind));
        if (old) { Object.assign(old, p, { id: old.id }); return old.id; }
        const nid = `p${seq++}`; net.proxies.push({ ...p, id: nid }); return nid;
      },
      proxy_remove: ({ id }) => { net.proxies = net.proxies.filter((p) => p.id !== id); if (!net.proxies.length) net.enabled = false; return false; },
      proxy_select: ({ id }) => { if (id) { net.selected = id; net.enabled = true; } else net.enabled = false; const first = !net.live && net.enabled; net.live = net.live || net.enabled; return { reconnect_needed: first }; },
      proxy_set_options: ({ options }) => { Object.assign(net, Object.fromEntries(Object.entries(options).filter(([, v]) => v != null))); return { reconnect_needed: false }; },
      proxy_check: ({ id }) => { for (const p of net.proxies) if (!id || p.id === id) p.health = p.connectable ? (p.kind === "socks5" ? { ok: false, latency_ms: null, error: "connection refused", checked_at: now } : { ok: true, latency_ms: 40 + Math.floor(Math.random() * 200), error: null, checked_at: now }) : null; return Object.fromEntries(net.proxies.filter((p) => p.health).map((p) => [p.id, p.health])); },
      proxy_share_link: ({ id }) => { const p = net.proxies.find((x) => x.id === id); return p.kind === "socks5" ? `https://t.me/socks?server=${p.host}&port=${p.port}` : `https://t.me/proxy?server=${p.host}&port=${p.port}&secret=ee00112233445566778899aabbccddeeff6578616d706c652e636f6d`; },
      proxy_reconnect: () => null,
      proxy_for_calls: () => ({ enabled: net.enabled && net.use_for_calls, kind: "mtproto", address: "proxy.example.org:443" }),
      proxy_promo: () => (net.enabled && net.selected === "p1" ? { proxy: true, chat_id: -1000000000099, title: "Proxy Sponsor Channel", username: "sponsorchannel", psa_type: null, psa_message: null, expires: now + 3600 } : { proxy: false, chat_id: null, title: null, username: null, psa_type: null, psa_message: null, expires: now + 3600 }),
      proxy_hide_promo: () => null,
      connection_status: () => ({ state: "connected", proxy: net.enabled ? net.proxies.find((p) => p.id === net.selected) || null : null, relay_connections: net.enabled ? 2 : 0 }),
      get_data_prefs: () => data, set_data_prefs: ({ prefs }) => { data = { ...prefs, customized: true }; return null; },
      auto_download_limit: ({ network, saveData }) => (data.data_saver || (data.follow_system_saver && saveData) ? 0 : /cellular|2g|3g/.test(network) ? data.cellular_mb : data.wifi_mb),
      restore_get: ({ account }) => ({ enabled: restore.enabled, view: restore.enabled ? restore.views[account] || null : null, detached: restore.enabled ? restore.detached : [] }),
      restore_save: ({ account, view }) => { if (restore.enabled) restore.views[account] = view; keep(); return null; },
      restore_set_enabled: ({ enabled }) => { restore = { enabled, views: enabled ? restore.views : {}, detached: enabled ? restore.detached : [] }; keep(); return null; },
      open_chat_window: ({ chatId, title }) => { if (!restore.detached.some((d) => d.chat_id === chatId)) restore.detached.push({ chat_id: chatId, title }); window.open(`index.html?chat=${chatId}`, "_blank"); keep(); return null; },
      dictation_transcribe: () => ({ text: "This text came from Telegram's speech recognition", trial_remaining: null, trial_until: null }),
    };
  }
  // ---- calls: a loopback "other side" so the call UI and WebRTC can be tried without an account ----
  function callAnswers() {
    const emit = (c) => window.MG_EMIT("mg://event", { type: "call", call: c });
    const emojis = ["😉", "🐼", "🍕", "🚀"];
    let remote = null, callId = null;
    const ready = (outgoing, video) => emit({ kind: "ready", call_id: callId, user_id: 11, outgoing, video, emojis, ice_servers: [], p2p_allowed: true, version: "10.0.0", custom_parameters: null });
    function ensureRemote() {
      if (!remote) {
        remote = new RTCPeerConnection();
        try { const ctx = new AudioContext(); const o = ctx.createOscillator(); const d = ctx.createMediaStreamDestination(); o.frequency.value = 330; o.connect(d); o.start(); remote.addTrack(d.stream.getAudioTracks()[0], d.stream); } catch {}
        remote.onicecandidate = (e) => e.candidate && emit({ kind: "signaling", call_id: callId, data: JSON.stringify({ "@type": "candidate", sdp: e.candidate.candidate, mid: e.candidate.sdpMid, mline: e.candidate.sdpMLineIndex }) });
      }
    }
    async function remoteOffer() {
      ensureRemote();
      remote.addTransceiver("video", { direction: "recvonly" });
      await remote.setLocalDescription();
      emit({ kind: "signaling", call_id: callId, data: JSON.stringify({ "@type": "offer", sdp: remote.localDescription.sdp }) });
    }
    async function remoteSignal(data) {
      const m = JSON.parse(data);
      ensureRemote();
      if (m["@type"] === "answer") await remote.setRemoteDescription({ type: "answer", sdp: m.sdp });
      else if (m["@type"] === "offer") {
        await remote.setRemoteDescription({ type: "offer", sdp: m.sdp });
        await remote.setLocalDescription();
        emit({ kind: "signaling", call_id: callId, data: JSON.stringify({ "@type": "answer", sdp: remote.localDescription.sdp }) });
        emit({ kind: "signaling", call_id: callId, data: JSON.stringify({ "@type": "MediaState", muted: false, lowBattery: false, videoState: "inactive", videoRotation: 0, screencastState: "inactive" }) });
      } else if (m["@type"] === "candidate") await remote.addIceCandidate({ candidate: m.sdp, sdpMid: m.mid, sdpMLineIndex: m.mline }).catch(() => {});
    }
    const end = (reason) => { remote?.close(); remote = null; const id = callId; callId = null; if (id) emit({ kind: "ended", call_id: id, access_hash: "1", reason, duration: 12, need_rating: reason === "hangup", need_debug: false, video: false }); };
    window.MG_FAKE_INCOMING = (video = false) => { callId = String(Date.now()); emit({ kind: "incoming", call_id: callId, user_id: 11, name: "Ada", photo: null, video }); };
    const gcall = { id: "77", access_hash: "88", chat_id: -1000000000021, title: "Weekly sync", participants_count: 3, join_muted: false, can_change_join_muted: true, can_start_video: true, rtmp_stream: false, record_start_date: null, record_video_active: false, schedule_date: null, schedule_start_subscribed: false, unmuted_video_limit: 30, creator: true, conference: false, listeners_hidden: false, invite_link: null, version: 1, discarded: false, duration: null };
    const member = (peer_id, name, o) => ({ peer_id, name, photo: null, is_self: false, muted: true, can_self_unmute: true, muted_by_you: false, left: false, just_joined: false, raise_hand: false, volume: null, volume_by_admin: false, source: 1000 + peer_id, about: null, date: now - 100, active_date: now - peer_id, video: null, presentation: null, ...o });
    const members = [member(1, "Me", { is_self: true }), member(11, "Ada", { muted: false }), member(31, "Lin", { raise_hand: true, can_self_unmute: false })];
    const flip = (sdp) => sdp.split("\r\n").filter((l) => !/^a=(ssrc|candidate|ice-options|msid)/.test(l)).map((l) => l.replace("a=setup:actpass", "a=setup:active").replace(/^a=(sendonly|recvonly)$/, (_, d) => (d === "sendonly" ? "a=recvonly" : "a=sendonly"))).join("\r\n");
    return {
      chat_admin: () => ({ kind: "supergroup", creator: true, rights: null, defaults: {}, slow_mode: 0, slow_mode_supported: true }),
      call_capabilities: () => ({ platform: "windows", relay_only: false, library_versions: ["10.0.0"] }),
      call_config: () => "{}",
      call_request: ({ video }) => { callId = String(Date.now()); setTimeout(() => emit({ kind: "state", call_id: callId, state: "ringing" }), 600); setTimeout(() => emit({ kind: "state", call_id: callId, state: "exchanging-keys" }), 1800); setTimeout(() => ready(true, video), 2200); return callId; },
      call_accept: () => { setTimeout(() => ready(false, false), 400); setTimeout(() => remoteOffer().catch((e) => console.warn("fake remote", e)), 900); return null; },
      call_discard: ({ reason }) => { setTimeout(() => end(reason || "hangup"), 100); return null; },
      call_signal: ({ data }) => { remoteSignal(data).catch((e) => console.warn("fake remote", e)); return null; },
      call_rate: () => null, call_save_debug: () => null, call_active: () => null,
      call_history: ({ missed }) => [
        { chat_id: 11, message_id: 50, date: now - 3600, outgoing: false, video: false, reason: "missed", duration: null, name: "Ada", photo: null },
        { chat_id: 31, message_id: 49, date: now - 7200, outgoing: true, video: true, reason: "hangup", duration: 754, name: "Lin", photo: null },
        { chat_id: -1000000000021, message_id: 48, date: now - 86400, outgoing: false, video: false, reason: "group", duration: 3000, name: "Workshop", photo: null },
      ].filter((c) => !missed || c.reason === "missed"),
      call_history_delete: () => null,
      group_call_for_chat: ({ chatId }) => (chatId === -1000000000021 ? gcall : null),
      group_call_create: ({ chatId, title }) => ({ ...gcall, chat_id: chatId, title }),
      group_call_get: () => ({ call: gcall, participants: members, next_offset: "" }),
      group_call_participants: () => ({ participants: members, next_offset: "", version: 1 }),
      group_call_join: () => JSON.stringify({ transport: { ufrag: "fake", pwd: "fakepasswordfakepassword", fingerprints: [{ hash: "sha-256", fingerprint: "00", setup: "active" }], candidates: [] } }),
      group_call_present: () => JSON.stringify({ transport: { ufrag: "fake", pwd: "fakepasswordfakepassword", fingerprints: [{ hash: "sha-256", fingerprint: "00", setup: "active" }], candidates: [] } }),
      group_call_leave: () => null, group_call_end: () => null, group_call_edit_participant: () => null, group_call_record: () => null, group_call_set_title: () => null, group_call_settings: () => null,
      group_call_invite_link: () => "https://t.me/workshop?videochat=abc", group_call_invite: () => null, group_call_start_scheduled: () => null, group_call_subscribe: () => null, group_call_stop_presenting: () => null,
      group_call_check: ({ sources }) => sources, group_call_rtmp: () => ({ url: "rtmps://dc4-1.rtmp.t.me/s/", key: "1234:secret-key" }),
      group_call_join_as: () => [person(1, "Me"), { ...person(-1000000000022, "News"), kind: "channel" }],
      call_sdp_munge: ({ offer }) => offer,
      call_sdp_local: ({ offer }) => ({ payload: "{}", audio_ssrc: Number((offer.match(/a=ssrc:(\d+)/) || [0, 1])[1]), video_ssrcs: [] }),
      call_sdp_answer: ({ offer }) => ({ sdp: flip(offer), stream: false }),
      call_video_constraints: () => "{}",
    };
  }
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
  const quiet = /^(cancel_recovery_email|confirm_recovery_email|resend_recovery_email|remove_two_step_password|decline_password_reset|delete_passkey|renew_stars_subscription|apply_gift_code|convert_gift|mark_read|typing|save_draft|set_|edit_|delete_|send_|leave_|clear_|read_|react_|pin_|unpin_|start_|sponsored_event|order_|terminate_|answer_|revoke_|create_|end_|add_contact|mark_unread|install_|join_chat|discard_)/;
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
