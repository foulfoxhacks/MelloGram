// Account settings helpers: devices, website logins, self-destruct timer,
// username and profile validation, mute durations. DOM-free so `node --test`
// covers them.

/** Account self-destruct choices Telegram offers, in days. */
export const TTL_CHOICES = [30, 90, 180, 365, 548, 730];

export function ttlLabel(days) {
  const months = Math.round(days / 30.4);
  if (days >= 365 && days % 365 === 0) return days === 365 ? "1 year" : `${days / 365} years`;
  if (days === 548) return "18 months";
  return months === 1 ? "1 month" : `${months} months`;
}

/** The choice closest to what the account has (Telegram may report e.g. 183). */
export const nearestTtl = (days) => TTL_CHOICES.reduce((best, d) => (Math.abs(d - days) < Math.abs(best - days) ? d : best), TTL_CHOICES[0]);

const when = (unix) => (unix ? new Date(unix * 1000).toLocaleString() : "");

/** account.getAuthorizations rows: this device first, then most recently active. */
export function sessionRows(list) {
  return [...(list || [])]
    .filter((a) => a?._ === "authorization")
    .sort((a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)) || (b.dateActive || 0) - (a.dateActive || 0))
    .map((a) => ({
      hash: a.hash,
      current: Boolean(a.current),
      pending: Boolean(a.passwordPending || a.unconfirmed),
      title: [a.appName, a.appVersion].filter(Boolean).join(" ") || "Unknown app",
      device: [a.deviceModel, [a.platform, a.systemVersion].filter(Boolean).join(" ")].filter(Boolean).join(", "),
      place: [a.ip, [a.region, a.country].filter(Boolean).join(", ")].filter(Boolean).join(" · "),
      active: a.current ? "online" : when(a.dateActive),
    }));
}

/** account.getWebAuthorizations rows with the bot that logged in. */
export function webLoginRows(result) {
  const bots = new Map((result?.users || []).map((u) => [String(u.id), u]));
  return (result?.authorizations || []).filter((a) => a?._ === "webAuthorization").sort((a, b) => (b.dateActive || 0) - (a.dateActive || 0)).map((a) => {
    const bot = bots.get(String(a.botId));
    return {
      hash: a.hash,
      domain: a.domain || "",
      bot: bot?.username ? `@${bot.username}` : bot?.firstName || "",
      device: [a.browser, a.platform].filter(Boolean).join(", "),
      place: [a.ip, a.region].filter(Boolean).join(" · "),
      active: when(a.dateActive),
    };
  });
}

/** Why a username can't be used, or "" when it is well-formed ("" clears it). */
export function usernameProblem(name) {
  const v = String(name ?? "").trim().replace(/^@/, "");
  if (!v) return "";
  if (v.length < 5) return "Usernames have at least 5 characters.";
  if (v.length > 32) return "Usernames have at most 32 characters.";
  if (!/^[A-Za-z]/.test(v)) return "Usernames start with a letter.";
  if (!/^\w+$/.test(v)) return "Use only letters, numbers and underscores.";
  if (/_$/.test(v) || /__/.test(v)) return "Usernames can't end with or repeat an underscore.";
  return "";
}

/** Trimmed profile fields within Telegram's lengths, or an error message. */
export function profileFields({ firstName, lastName, about }, { premium = false } = {}) {
  const first = String(firstName ?? "").trim();
  const last = String(lastName ?? "").trim();
  const bio = String(about ?? "").trim();
  if (!first) return { error: "Your first name can't be empty." };
  if ([...first].length > 64 || [...last].length > 64) return { error: "Names are at most 64 characters." };
  const max = premium ? 140 : 70;
  if ([...bio].length > max) return { error: `Your bio is at most ${max} characters.` };
  return { firstName: first, lastName: last, about: bio };
}

/** Mute choices: label and seconds (0 = unmute, Infinity = forever). */
export const MUTE_CHOICES = [["1 hour", 3600], ["8 hours", 8 * 3600], ["2 days", 2 * 86400], ["Forever", Infinity]];

/** mute_until for inputPeerNotifySettings. Telegram reads 2^31-1 as "forever". */
export function muteUntil(seconds, now = Date.now()) {
  if (!seconds) return 0;
  if (!Number.isFinite(seconds)) return 2147483647;
  return Math.min(2147483647, Math.floor(now / 1000) + Math.floor(seconds));
}
