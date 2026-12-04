// Badges MelloID itself awards. Unlike the collectible badges people put on
// their own profile, these are computed or stored on the server and can't be
// written through the profile upload.

/** Profiles created before this date get the Early member badge. */
export const EARLY_MEMBER_BEFORE = "2027-01-01T00:00:00.000Z";

const PROVIDER_LABEL = { github: "GitHub", discord: "Discord", steam: "Steam" };

/**
 * Automatic badges: one per verified connection, plus Early member.
 * `createdAt` is the profile's ISO creation time (may be null for old rows).
 */
export function automaticBadges({ createdAt = null, connections = [] } = {}) {
  const out = [];
  if (createdAt && createdAt < EARLY_MEMBER_BEFORE) {
    out.push({ key: "early-member", title: "Early member", description: "Joined MelloID in its first year." });
  }
  for (const c of connections) {
    const label = PROVIDER_LABEL[c?.provider];
    if (label && c.visible) out.push({ key: `verified-${c.provider}`, title: `Verified ${label}`, description: `Owns the linked ${label} account (checked by MelloID).` });
  }
  return out;
}

/** Shapes server badges like profile badges, marked as issued by MelloID. */
export function serverBadges(automatic = [], issued = []) {
  const seen = new Set();
  return [...issued.map((b) => ({ key: b.badge_key, title: b.title, description: b.description, awarded_at: new Date(b.issued_at * 1000).toISOString() })), ...automatic]
    .filter((b) => (seen.has(b.key) ? false : seen.add(b.key)))
    .map((b) => ({ id: `melloid-${b.key}`, title: b.title, description: b.description || "", category: "melloid", issuer: "melloid", server_issued: true, awarded_at: b.awarded_at || null, visible: true }));
}

/** Validates an admin's badge grant. Returns the clean badge or throws. */
export function validateGrant(input) {
  const key = String(input?.key || "");
  const title = String(input?.title || "").trim();
  const description = String(input?.description || "").trim();
  if (!/^[a-z0-9-]{1,32}$/.test(key) || key.startsWith("verified-") || key === "early-member") throw new Error("Badge key must be 1–32 lowercase letters, numbers or hyphens, and not an automatic badge.");
  if (!title || [...title].length > 48) throw new Error("Badge title must be 1–48 characters.");
  if ([...description].length > 160) throw new Error("Badge description is too long.");
  return { key, title, description };
}

/** Telegram ids allowed to grant badges (ADMIN_TELEGRAM_IDS, comma-separated). */
export function isAdmin(env, telegramId) {
  return String(env.ADMIN_TELEGRAM_IDS || "").split(",").map((s) => s.trim()).filter(Boolean).includes(String(telegramId));
}
