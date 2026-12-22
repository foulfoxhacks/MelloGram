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
  };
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
