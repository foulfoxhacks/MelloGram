// Telegram links (t.me, telegram.me, tg://) and inline bot queries, parsed
// without the DOM so `node --test` covers them. A parsed link is only data:
// the page decides what to do with it, and anything unrecognised stays an
// ordinary external link that opens with a warning.

const USERNAME = /^[A-Za-z][A-Za-z0-9_]{2,31}$/;
const HOSTS = new Set(["t.me", "telegram.me", "telegram.dog", "www.t.me", "www.telegram.me"]);
// Paths on t.me that are not usernames.
const RESERVED = new Set(["joinchat", "addstickers", "addemoji", "addlist", "addtheme", "setlanguage", "share", "proxy", "socks",
  "login", "confirmphone", "bg", "iv", "s", "c", "m", "boost", "giftcode", "invoice", "contact", "nft", "auction", "$"]);

const int = (s) => (/^\d{1,15}$/.test(s || "") ? Number(s) : null);
const name = (s) => (USERNAME.test(s || "") ? s : null);

function fromParams(base, params) {
  const out = { ...base };
  const post = int(params.get("post"));
  if (post) out.post = post;
  const thread = int(params.get("thread")) ?? int(params.get("topic"));
  if (thread) out.thread = thread;
  const comment = int(params.get("comment"));
  if (comment) out.comment = comment;
  const start = params.get("start");
  if (start != null && /^[\w-]{0,64}$/.test(start)) out.start = start;
  if (params.has("startgroup")) out.startGroup = true;
  if (params.has("voicechat") || params.has("livestream") || params.has("videochat")) out.call = true;
  return out;
}

function tgScheme(url) {
  const action = url.hostname || url.pathname.replace(/^\/+/, "").split("/")[0];
  const p = url.searchParams;
  switch (action) {
    case "resolve": {
      const domain = name(p.get("domain"));
      if (domain) return fromParams({ kind: "user", name: domain }, p);
      const phone = p.get("phone");
      return phone && /^\d{5,15}$/.test(phone) ? { kind: "phone", phone } : null;
    }
    case "join": return /^[\w-]{4,64}$/.test(p.get("invite") || "") ? { kind: "invite", hash: p.get("invite") } : null;
    case "addstickers": return name(p.get("set")) || /^\w{1,64}$/.test(p.get("set") || "") ? { kind: "stickers", name: p.get("set") } : null;
    case "addemoji": return /^\w{1,64}$/.test(p.get("set") || "") ? { kind: "emoji", name: p.get("set") } : null;
    case "privatepost": {
      const channelId = int(p.get("channel"));
      const post = int(p.get("post"));
      return channelId && post ? fromParams({ kind: "private-post", channelId, post }, p) : null;
    }
    case "msg_url": case "share": return { kind: "share", url: p.get("url") || "", text: p.get("text") || "" };
    case "proxy": case "socks": return { kind: "proxy" };
    case "login": return { kind: "login-code" };
    case "addlist": return /^[\w-]{1,64}$/.test(p.get("slug") || "") ? { kind: "folder", slug: p.get("slug") } : null;
    default: return null;
  }
}

/**
 * What a Telegram link points to, or null for any other URL. Kinds:
 * user (with post / thread / comment / start), invite, stickers, emoji,
 * private-post, story, folder, share, phone, and the refused kinds proxy and
 * login-code (never acted on from a link).
 */
export function parseTmeLink(raw) {
  const text = String(raw ?? "").trim();
  if (!text || text.length > 2048) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol === "tg:") return tgScheme(url);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || (url.port && url.port !== "443" && url.port !== "80")) return null;
  const host = url.hostname.toLowerCase();
  // username.t.me
  const sub = /^([a-z][a-z0-9_]{2,31})\.t\.me$/i.exec(host);
  const segs = url.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  if (sub && sub[1] !== "www") {
    const post = int(segs[0]);
    return fromParams({ kind: "user", name: sub[1], ...(post ? { post } : {}) }, url.searchParams);
  }
  if (!HOSTS.has(host)) return null;
  const [first = "", second, third] = segs;
  if (!first) return null;
  if (first.startsWith("+")) {
    const rest = first.slice(1);
    if (/^\d{5,15}$/.test(rest)) return { kind: "phone", phone: rest };
    return /^[\w-]{4,64}$/.test(rest) ? { kind: "invite", hash: rest } : null;
  }
  switch (first.toLowerCase()) {
    case "joinchat": return /^[\w-]{4,64}$/.test(second || "") ? { kind: "invite", hash: second } : null;
    case "addstickers": return /^\w{1,64}$/.test(second || "") ? { kind: "stickers", name: second } : null;
    case "addemoji": return /^\w{1,64}$/.test(second || "") ? { kind: "emoji", name: second } : null;
    case "addlist": return /^[\w-]{1,64}$/.test(second || "") ? { kind: "folder", slug: second } : null;
    case "proxy": case "socks": return { kind: "proxy" };
    case "login": return { kind: "login-code" };
    case "share": return { kind: "share", url: url.searchParams.get("url") || "", text: url.searchParams.get("text") || "" };
    case "s": return name(second) ? fromParams({ kind: "user", name: second }, url.searchParams) : null;
    case "c": {
      const channelId = int(second);
      if (!channelId) return null;
      const a = int(third);
      const b = int(segs[3]);
      if (!a) return null;
      // /c/<id>/<thread>/<post> for a topic, /c/<id>/<post> otherwise.
      return fromParams(b ? { kind: "private-post", channelId, thread: a, post: b } : { kind: "private-post", channelId, post: a }, url.searchParams);
    }
    default: break;
  }
  if (RESERVED.has(first.toLowerCase()) || !name(first)) return null;
  if (second === "s" && int(third)) return { kind: "story", name: first, id: int(third) };
  const a = int(second);
  const b = int(third);
  if (a && b) return fromParams({ kind: "user", name: first, thread: a, post: b }, url.searchParams);
  if (a) return fromParams({ kind: "user", name: first, post: a }, url.searchParams);
  if (second) return null;
  return fromParams({ kind: "user", name: first }, url.searchParams);
}

/** `@bot query` at the start of the composer, or null. */
export function parseInlineQuery(text) {
  const m = /^@([A-Za-z][A-Za-z0-9_]{2,31})\s([\s\S]{0,256})$/.exec(String(text ?? ""));
  return m ? { bot: m[1], query: m[2] } : null;
}

/** The web page's own address for a parsed link, used for "Copy link". */
export function linkFor(target) {
  switch (target?.kind) {
    case "user": return `https://t.me/${target.name}${target.thread ? `/${target.thread}` : ""}${target.post ? `/${target.post}` : ""}`;
    case "private-post": return `https://t.me/c/${target.channelId}${target.thread ? `/${target.thread}` : ""}/${target.post}`;
    case "invite": return `https://t.me/+${target.hash}`;
    case "stickers": return `https://t.me/addstickers/${target.name}`;
    default: return null;
  }
}

/** A message's public link (username) or private link (channel id). */
export function messageLink(chat, messageId, threadId) {
  if (!chat || !messageId) return null;
  if (chat.username) return linkFor({ kind: "user", name: chat.username, post: messageId, thread: threadId });
  const id = Number(chat.id);
  if (chat.kind === "user" || !(id < -1e12)) return null;
  return linkFor({ kind: "private-post", channelId: -1e12 - id, post: messageId, thread: threadId });
}
