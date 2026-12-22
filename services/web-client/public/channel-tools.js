// Pure helpers for stories, statistics, boosts, giveaways and the news feed
// (web-story-post.js, web-channels.js). They follow the desktop/Android app
// (crates/mellogram-telegram/src/stories.rs and channels.rs). No DOM, so
// `node --test` covers them (test/channel-tools.test.js).

// ---- stories --------------------------------------------------------------------------

/** Story lifetimes the post dialog offers, in hours (48 h and up need Premium). */
export const STORY_PERIODS = [6, 12, 24, 48];
export const STORY_VIDEO_SECONDS = 60;
export const STORY_CAPTION = 200;
export const STORY_CAPTION_PREMIUM = 2048;

/**
 * Telegram privacy rules for a story audience: "everyone" and "contacts"
 * take a "hide from" list, "close" is close friends, "selected" allows only
 * the people picked. `users` are InputUser objects.
 */
export function storyPrivacy(audience, { allow = [], except = [] } = {}) {
  const hide = except.length ? [{ _: "inputPrivacyValueDisallowUsers", users: except }] : [];
  switch (audience) {
    case "everyone": return [{ _: "inputPrivacyValueAllowAll" }, ...hide];
    case "contacts": return [{ _: "inputPrivacyValueAllowContacts" }, ...hide];
    case "close": return [{ _: "inputPrivacyValueAllowCloseFriends" }];
    case "selected":
      if (!allow.length) throw new Error("Pick at least one person who can see the story.");
      return [{ _: "inputPrivacyValueAllowUsers", users: allow }];
    default: throw new Error("Unknown audience");
  }
}

/** The audience of a posted story, read back from its raw privacy rules. */
export function storyAudience(story) {
  const raw = story?.raw || story || {};
  if (raw.closeFriends) return "Close friends";
  if (raw.selectedContacts) return "Selected people";
  if (raw.contacts) return "Contacts";
  if (raw.public) return "Everyone";
  const rules = raw.privacy || [];
  if (rules.some((r) => r._ === "privacyValueAllowAll")) return "Everyone";
  if (rules.some((r) => r._ === "privacyValueAllowContacts")) return "Contacts";
  if (rules.some((r) => r._ === "privacyValueAllowCloseFriends")) return "Close friends";
  return rules.length ? "Selected people" : "Everyone";
}

/** Checks a story before upload. Returns the problem, or null. */
export function storyProblem({ type = "", duration = 0, size = 0, hours = 24, premium = false, caption = "" }) {
  if (!/^image\/(jpeg|png)$|^video\/mp4$/.test(type)) return "Stories can be JPEG or PNG photos, or MP4 videos.";
  if (type === "video/mp4" && duration > STORY_VIDEO_SECONDS + 0.5) return `A story video can be at most ${STORY_VIDEO_SECONDS} seconds.`;
  if (!size) return "The file is empty.";
  if (!STORY_PERIODS.includes(hours)) return "Pick how long the story stays up.";
  if (hours !== 24 && !premium) return "Only Telegram Premium can choose how long a story stays up.";
  const limit = premium ? STORY_CAPTION_PREMIUM : STORY_CAPTION;
  if (caption.length > limit) return `A story caption can be at most ${limit} characters.`;
  return null;
}

// ---- statistics ------------------------------------------------------------------------

const COLOR = /^#[0-9a-f]{3,8}$/i;

/**
 * Parses a Telegram statistics graph (the JSON inside statsGraph.json.data)
 * into { kind, x: [ms], series: [{ key, name, color, type, values }] }.
 * Colours that are not plain hex are dropped; unknown series types become lines.
 */
export function parseGraph(json) {
  let data;
  try { data = typeof json === "string" ? JSON.parse(json) : json; } catch { return null; }
  if (!data || !Array.isArray(data.columns)) return null;
  const types = data.types || {};
  let x = [];
  const series = [];
  for (const col of data.columns) {
    if (!Array.isArray(col) || typeof col[0] !== "string") continue;
    const [key, ...values] = col;
    if (types[key] === "x") { x = values.map(Number); continue; }
    const type = ["line", "bar", "area", "step"].includes(types[key]) ? types[key] : "line";
    const color = String(data.colors?.[key] || "").replace(/^.*#/, "#");
    series.push({ key, name: String(data.names?.[key] || key).slice(0, 64), color: COLOR.test(color) ? color : null, type, values: values.map((v) => (v == null ? 0 : Number(v) || 0)) });
  }
  if (!series.length) return null;
  const kind = data.percentage ? "percentage" : data.stacked ? "stacked" : series.some((s) => s.type === "step") ? "step" : series.every((s) => s.type === "bar") ? "bar" : "line";
  return { kind, x, series, scaled: Boolean(data.y_scaled) };
}

/** "1.2K", "3.4M" for big counts. */
export function compact(n) {
  const v = Number(n) || 0;
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(v));
}

/** A statsAbsValueAndPrev as a tile: value and change in percent. */
export function metric(v) {
  if (!v || v._ !== "statsAbsValueAndPrev") return null;
  const diff = v.current - v.previous;
  const pct = v.previous ? (diff / v.previous) * 100 : 0;
  return { value: compact(v.current), change: `${diff >= 0 ? "+" : ""}${compact(diff)}${v.previous ? ` (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)` : ""}`, up: diff >= 0 };
}

/** An SVG path ("M x y L …") for values scaled into w×h. */
export function linePath(values, w, h, max = Math.max(1, ...values), min = 0) {
  if (!values.length) return "";
  const step = values.length > 1 ? w / (values.length - 1) : 0;
  const span = Math.max(1e-9, max - min);
  return values.map((v, i) => `${i ? "L" : "M"}${(i * step).toFixed(1)} ${(h - ((v - min) / span) * h).toFixed(1)}`).join(" ");
}

/** The data centre a STATS_MIGRATE_n error points to, or null. */
export function statsDc(error) {
  const m = /STATS_MIGRATE_(\d)/.exec(String(error?.text || error?.message || ""));
  const dc = m ? Number(m[1]) : NaN;
  return dc >= 1 && dc <= 5 ? dc : null;
}

// ---- boosts ----------------------------------------------------------------------------

/** Progress to the next level from premium.boostsStatus. */
export function boostProgress(s) {
  const level = s?.level || 0;
  const boosts = s?.boosts || 0;
  const from = s?.currentLevelBoosts || 0;
  const to = s?.nextLevelBoosts;
  if (!to) return { level, boosts, percent: 100, left: 0, max: true };
  const percent = Math.max(0, Math.min(100, Math.round(((boosts - from) / Math.max(1, to - from)) * 100)));
  return { level, boosts, percent, left: Math.max(0, to - boosts), max: false };
}

/** The channel a t.me/boost link points to: { username } or { channelId }, or null. */
export function parseBoostLink(link) {
  let url;
  try { url = new URL(/^[a-z]+:/i.test(link) ? link : `https://${link}`); } catch { return null; }
  if (url.protocol === "tg:") {
    if (url.hostname !== "boost") return null;
    const domain = url.searchParams.get("domain");
    const channel = url.searchParams.get("channel");
    if (domain && /^[A-Za-z][\w]{3,31}$/.test(domain)) return { username: domain };
    if (channel && /^\d{1,15}$/.test(channel)) return { channelId: Number(channel) };
    return null;
  }
  if (url.protocol !== "https:" || !["t.me", "telegram.me"].includes(url.hostname.toLowerCase())) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "boost" && parts.length === 2 && /^[A-Za-z][\w]{3,31}$/.test(parts[1])) return { username: parts[1] };
  if (parts[0] === "boost" && parts.length === 1 && /^\d{1,15}$/.test(url.searchParams.get("c") || "")) return { channelId: Number(url.searchParams.get("c")) };
  if (parts.length === 1 && url.search === "?boost" && /^[A-Za-z][\w]{3,31}$/.test(parts[0])) return { username: parts[0] };
  return null;
}

/** Which of my boost slots to use: a free one first, else the one free soonest. */
export function pickBoostSlot(myBoosts, now = Date.now() / 1000) {
  const usable = (myBoosts || []).filter((b) => !b.cooldownUntilDate || b.cooldownUntilDate <= now);
  const free = usable.find((b) => !b.peer);
  return free?.slot ?? usable[0]?.slot ?? null;
}

// ---- giveaways -------------------------------------------------------------------------

const prize = (m) => [m.quantity ? `${m.quantity}×` : "", m.stars ? `${Number(m.stars).toLocaleString()} Stars` : m.months ? `Telegram Premium for ${m.months} month${m.months === 1 ? "" : "s"}` : "", m.prizeDescription ? `+ ${m.prizeDescription}` : ""].filter(Boolean).join(" ");

/** The card text of a giveaway or giveaway-results message (raw media). */
export function giveawayCard(media) {
  if (media?._ === "messageMediaGiveaway") {
    const until = new Date(media.untilDate * 1000);
    return {
      title: "🎁 Giveaway",
      lines: [prize(media), `${media.channels?.length || 1} channel${(media.channels?.length || 1) === 1 ? "" : "s"}${media.onlyNewSubscribers ? " · new subscribers only" : ""}`,
        media.countriesIso2?.length ? `Countries: ${media.countriesIso2.join(", ")}` : null, `Winners chosen ${until.toLocaleString()}`].filter(Boolean),
    };
  }
  if (media?._ === "messageMediaGiveawayResults") {
    return {
      title: media.refunded ? "🎁 Giveaway refunded" : "🎁 Giveaway results",
      lines: [prize(media), `${media.winnersCount} winner${media.winnersCount === 1 ? "" : "s"}${media.unclaimedCount ? `, ${media.unclaimedCount} unclaimed` : ""}`].filter(Boolean),
    };
  }
  return null;
}

/** What payments.getGiveawayInfo means for you. */
export function giveawayStatus(info, now = Date.now() / 1000) {
  if (!info) return "";
  if (info._ === "payments.giveawayInfoResults") {
    if (info.refunded) return "The giveaway was refunded.";
    if (info.winner) return info.giftCodeSlug ? `You won! Your gift code: ${info.giftCodeSlug}` : info.starsPrize ? `You won ${Number(info.starsPrize).toLocaleString()} Stars!` : "You won!";
    return `The giveaway ended with ${info.winnersCount} winner${info.winnersCount === 1 ? "" : "s"}${info.activatedCount != null ? ` (${info.activatedCount} activated)` : ""}. You did not win.`;
  }
  if (info.participating) return "You are taking part in this giveaway.";
  if (info.preparingResults) return "The winners are being chosen.";
  if (info.adminDisallowedChatId) return "You can't take part: you are an admin of a participating channel.";
  if (info.disallowedCountry) return `You can't take part from your country (${info.disallowedCountry}).`;
  if (info.joinedTooEarlyDate) return "You can't take part: only new subscribers can.";
  return info.startDate > now ? "The giveaway has not started yet." : "Subscribe to the channels to take part.";
}

// ---- news feed -------------------------------------------------------------------------

/**
 * Merges channel posts into one feed: newest first, one post per album,
 * hidden channels and duplicates left out.
 */
export function mergeFeed(lists, hidden = new Set(), limit = 100) {
  const seen = new Set();
  const albums = new Set();
  const out = [];
  for (const post of lists.flat()) {
    const chat = String(post.chatId);
    if (hidden.has(chat)) continue;
    const key = `${chat}:${post.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (post.groupedId) {
      const album = `${chat}:${post.groupedId}`;
      if (albums.has(album)) continue;
      albums.add(album);
    }
    out.push(post);
  }
  return out.sort((a, b) => b.date - a.date).slice(0, limit);
}

/** Channels for the feed: the most recently active, at most `n`. */
export function feedChannels(chats, n = 25) {
  return (chats || []).filter((c) => c.kind === "channel" && !c.archived).sort((a, b) => (b.lastDate || 0) - (a.lastDate || 0)).slice(0, n);
}

// ---- welcome messages ------------------------------------------------------------------

/** Who can edit welcome messages: the owner, or admins who can change info. */
export const canWelcome = (chat) => Boolean(chat && chat.kind !== "user" && chat.supergroup && (chat.creator || chat.adminRights?.changeInfo));
