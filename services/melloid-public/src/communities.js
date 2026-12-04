// MelloZone: a directory of communities built on Telegram groups and
// channels. MelloID stores the profile (name, art, rules, tags, links),
// MelloGram-side roles, announcements, reports and a manager log. Telegram
// stays authoritative for the chats: a chat is linked only after the Bot API
// lists the person linking it as its creator or an administrator, and nothing
// here pretends to change Telegram permissions.

export const CATEGORIES = ["gaming", "technology", "development", "art", "music", "education", "science", "news", "sports", "anime", "languages", "business", "lifestyle", "support", "other"];
export const ROLES = ["owner", "admin", "moderator", "manager", "developer", "contributor", "member", "guest"];
export const REPORT_REASONS = ["spam", "scam", "impersonation", "abuse", "illegal", "other"];

/** What each MelloGram-side role may do with the community entry. */
export const PERMISSIONS = {
  owner: ["manage_profile", "manage_links", "manage_roles", "manage_announcements", "view_analytics", "moderate", "delete"],
  admin: ["manage_profile", "manage_links", "manage_roles", "manage_announcements", "view_analytics", "moderate"],
  moderator: ["view_analytics", "moderate"],
  manager: ["manage_profile", "manage_links", "manage_announcements", "view_analytics"],
  developer: [], contributor: [], member: [], guest: [],
};
export const can = (role, permission) => Boolean(role && PERMISSIONS[role]?.includes(permission));

/** Roles a person holding `actor` may hand out or take away. */
export function canAssign(actor, from, to) {
  if (actor === "owner") return from !== "owner" && to !== "owner";
  if (actor === "admin") return !["owner", "admin"].includes(from) && !["owner", "admin"].includes(to);
  return false;
}

export const MAX_OWNED = 10;
export const AUTO_HIDE_REPORTS = 5;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const RESERVED = new Set(["new", "admin", "api", "search", "featured", "recent", "melloid", "mellogram", "telegram", "official", "support-team"]);
const TG_USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

const len = (v) => [...String(v)].length;
const clean = (v, max) => {
  const s = String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (len(s) > max) throw new Error(`Keep it under ${max} characters.`);
  return s;
};
function httpsUrl(value, field) {
  if (value == null || value === "") return null;
  let url;
  try { url = new URL(String(value)); } catch { throw new Error(`${field} must be a full https:// link.`); }
  if (url.protocol !== "https:" || url.username || url.password || String(value).length > 500) throw new Error(`${field} must be a full https:// link.`);
  return url.toString();
}

export function validSlug(slug) {
  return typeof slug === "string" && SLUG.test(slug) && !RESERVED.has(slug) && !slug.includes("--");
}

/** Normalises "@name", "t.me/name" or "https://t.me/name" to "name". */
export function telegramUsername(input) {
  let s = String(input || "").trim();
  s = s.replace(/^(https?:\/\/)?(www\.)?(t|telegram)\.me\//i, "").replace(/^@/, "").replace(/[/?#].*$/, "");
  return TG_USERNAME.test(s) ? s.toLowerCase() : null;
}

/** Validates a community profile from the dashboard. Throws with a person-readable message. */
export function validateCommunity(input, { creating = false } = {}) {
  if (!input || typeof input !== "object") throw new Error("Send the community as JSON.");
  const out = {};
  if (creating) {
    const slug = String(input.slug || "").toLowerCase();
    if (!validSlug(slug)) throw new Error("The address must be 3–32 lowercase letters, numbers or single hyphens, and not a reserved word.");
    out.slug = slug;
  }
  out.name = clean(input.name, 64);
  if (!out.name) throw new Error("Give the community a name.");
  out.description = clean(input.description, 600);
  out.rules = clean(input.rules, 4000);
  out.icon_url = httpsUrl(input.icon_url, "Icon");
  out.banner_url = httpsUrl(input.banner_url, "Banner");
  const categories = [...new Set((Array.isArray(input.categories) ? input.categories : []).map(String))];
  if (categories.some((c) => !CATEGORIES.includes(c))) throw new Error("Pick categories from the list.");
  if (categories.length > 3) throw new Error("Pick up to three categories.");
  out.categories = categories;
  const tags = [...new Set((Array.isArray(input.tags) ? input.tags : []).map((t) => String(t).trim().toLowerCase().replace(/^#/, "")).filter(Boolean))];
  if (tags.length > 10 || tags.some((t) => !/^[\p{L}\p{N}][\p{L}\p{N}-]{0,23}$/u.test(t))) throw new Error("Use up to 10 tags of letters, numbers and hyphens (24 characters each).");
  out.tags = tags;
  const links = Array.isArray(input.links) ? input.links : [];
  if (links.length > 8) throw new Error("Add up to 8 links.");
  out.links = links.map((l) => ({ title: clean(l?.title, 40) || "Link", url: httpsUrl(l?.url, "Each link") })).filter((l) => l.url);
  out.visibility = input.visibility === "unlisted" ? "unlisted" : "public";
  return out;
}

export function validateAnnouncement(input) {
  const title = clean(input?.title, 120);
  const body = clean(input?.body, 2000);
  if (!title) throw new Error("Give the announcement a title.");
  return { title, body };
}

export function validateReport(input) {
  const reason = String(input?.reason || "");
  if (!REPORT_REASONS.includes(reason)) throw new Error("Choose a reason.");
  return { reason, detail: clean(input?.detail, 500) };
}

/** Escapes LIKE wildcards so a search for "100%" means the text "100%". */
export function likePattern(q) {
  return `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const parseList = (raw) => { try { const v = JSON.parse(raw || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };

/** The public shape of a directory row. */
export function publicCommunity(row, base) {
  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    icon_url: row.icon_url || null,
    banner_url: row.banner_url || null,
    categories: parseList(row.categories),
    tags: parseList(row.tags),
    featured: Boolean(row.featured),
    url: new URL(`/c/${row.slug}`, base).toString(),
    updated_at: new Date(row.updated_at * 1000).toISOString(),
  };
}

// ---- Telegram Bot API -------------------------------------------------------------------

/** Base URL for the Bot API; a local mock is allowed only on localhost (tests). */
export function botApiBase(env) {
  const custom = String(env?.TELEGRAM_API_BASE || "");
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(custom)) return custom;
  return "https://api.telegram.org";
}

/**
 * Asks the Bot API about @username and whether `telegramId` administers it.
 * Returns { ok, kind, title, member_count } or { ok: false, error }.
 */
export async function verifyChatAdmin(env, username, telegramId, fetchImpl = fetch) {
  const token = typeof env?.TELEGRAM_BOT_TOKEN === "string" ? env.TELEGRAM_BOT_TOKEN.trim() : "";
  if (!token) return { ok: false, error: "Linking chats isn't configured on this MelloID server." };
  const base = `${botApiBase(env)}/bot${token}`;
  const call = async (method) => {
    const res = await fetchImpl(`${base}/${method}?chat_id=${encodeURIComponent("@" + username)}`);
    return res.json().catch(() => ({ ok: false }));
  };
  const chat = await call("getChat");
  if (!chat.ok) return { ok: false, error: `Telegram doesn't know a public group or channel called @${username}.` };
  const type = chat.result?.type;
  if (!["group", "supergroup", "channel"].includes(type)) return { ok: false, error: `@${username} is not a group or channel.` };
  const admins = await call("getChatAdministrators");
  if (!admins.ok) {
    const bot = String(env.TELEGRAM_BOT_USERNAME || "the MelloID bot");
    return { ok: false, error: `Telegram won't list @${username}'s admins to MelloID. Add @${bot} to it (no rights needed), try again, then remove it.` };
  }
  const me = (admins.result || []).find((m) => String(m?.user?.id) === String(telegramId));
  if (!me || !["creator", "administrator"].includes(me.status)) return { ok: false, error: `Telegram doesn't list you as an admin of @${username}.` };
  const count = await call("getChatMemberCount");
  return { ok: true, kind: type === "channel" ? "channel" : "group", title: String(chat.result.title || username).slice(0, 128), member_count: count.ok ? Number(count.result) || null : null };
}

// ---- routes ---------------------------------------------------------------------------

/**
 * Returns a handler `(request, env, url, path) => Response | null` for every
 * MelloZone route. `deps` supplies the worker's helpers.
 */
export function communityRoutes({ json, requireSameOrigin, requireSession, isAdmin, fetchImpl, audit }) {
  const now = () => Math.floor(Date.now() / 1000);
  const base = (env) => env.PUBLIC_BASE_URL;
  const log = (env, slug, actor, action, detail = "") =>
    env.DB.prepare("INSERT INTO community_log (slug, actor_telegram_id, action, detail, at) VALUES (?1, ?2, ?3, ?4, ?5)").bind(slug, String(actor), action, String(detail).slice(0, 200), now()).run();
  const roleOf = async (env, slug, telegramId) =>
    (await env.DB.prepare("SELECT role FROM community_roles WHERE slug = ?1 AND telegram_id = ?2").bind(slug, String(telegramId)).first())?.role || null;
  const community = (env, slug) => env.DB.prepare("SELECT * FROM communities WHERE slug = ?1").bind(slug).first();
  const body = async (request) => { try { return await request.json(); } catch { return null; } };

  async function signedIn(request, env, { write = false } = {}) {
    if (write && !requireSameOrigin(request, env)) return { error: json({ error: "Origin check failed." }, 403) };
    const session = await requireSession(request, env);
    if (!session) return { error: json({ error: "Sign in with Telegram first." }, 401) };
    return { session };
  }
  async function withRole(request, env, slug, permission, opts) {
    const s = await signedIn(request, env, opts);
    if (s.error) return s;
    const row = await community(env, slug);
    if (!row) return { error: json({ error: "Community not found." }, 404) };
    const role = await roleOf(env, slug, s.session.telegramId);
    if (permission && !can(role, permission)) return { error: json({ error: "Your role in this community can't do that." }, 403) };
    return { ...s, row, role };
  }

  async function list(url, env) {
    const q = String(url.searchParams.get("q") || "").trim().slice(0, 64);
    const category = url.searchParams.get("category");
    const tag = String(url.searchParams.get("tag") || "").toLowerCase().replace(/^#/, "").slice(0, 24);
    const sort = url.searchParams.get("sort") || "featured";
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 24, 1), 50);
    const offset = Math.min(Math.max(Number(url.searchParams.get("offset")) || 0, 0), 2000);
    const where = ["visibility = 'public'", "status = 'active'"];
    const args = [];
    if (q) { args.push(likePattern(q)); where.push(`(name LIKE ?${args.length} ESCAPE '\\' OR description LIKE ?${args.length} ESCAPE '\\' OR tags LIKE ?${args.length} ESCAPE '\\')`); }
    if (category && CATEGORIES.includes(category)) { args.push(`%"${category}"%`); where.push(`categories LIKE ?${args.length}`); }
    if (tag && /^[\p{L}\p{N}-]+$/u.test(tag)) { args.push(`%"${tag}"%`); where.push(`tags LIKE ?${args.length}`); }
    const order = sort === "recent" ? "updated_at DESC"
      : sort === "popular" ? "(SELECT COALESCE(SUM(views), 0) FROM community_views v WHERE v.slug = communities.slug AND v.day >= date('now', '-30 days')) DESC, updated_at DESC"
        : sort === "new" ? "created_at DESC" : "featured DESC, updated_at DESC";
    const rows = await env.DB.prepare(`SELECT * FROM communities WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${limit + 1} OFFSET ${offset}`).bind(...args).all();
    const results = rows.results || [];
    return json({ communities: results.slice(0, limit).map((r) => publicCommunity(r, base(env))), more: results.length > limit, categories: CATEGORIES }, 200, { "Cache-Control": "public, max-age=60" });
  }

  async function team(env, slug) {
    const rows = await env.DB.prepare(
      "SELECT r.role, p.slug AS profile, p.profile_json FROM community_roles r LEFT JOIN profiles p ON p.owner_telegram_id = r.telegram_id AND p.visibility = 'public' WHERE r.slug = ?1 AND r.role NOT IN ('member', 'guest')"
    ).bind(slug).all();
    // Only people with a public MelloID profile are named; the rest are counted.
    const order = Object.fromEntries(ROLES.map((r, i) => [r, i]));
    const named = [];
    let unnamed = 0;
    for (const r of rows.results || []) {
      if (!r.profile) { unnamed++; continue; }
      let name = r.profile;
      try { name = JSON.parse(r.profile_json).display_name || r.profile; } catch { /* keep slug */ }
      named.push({ role: r.role, profile: r.profile, name: String(name).slice(0, 64) });
    }
    named.sort((a, b) => order[a.role] - order[b.role]);
    return { named, unnamed };
  }

  async function show(request, env, slug, url) {
    const row = await community(env, slug);
    const session = await requireSession(request, env).catch(() => null);
    const role = session ? await roleOf(env, slug, session.telegramId) : null;
    if (!row || (row.status === "hidden" && !role && !(session && isAdmin(env, session.telegramId)))) return json({ error: "Community not found." }, 404);
    const chats = await env.DB.prepare("SELECT username, kind, title, member_count, verified_at FROM community_chats WHERE slug = ?1 ORDER BY kind, title").bind(slug).all();
    const news = await env.DB.prepare("SELECT id, title, body, created_at FROM community_announcements WHERE slug = ?1 ORDER BY created_at DESC LIMIT 10").bind(slug).all();
    if (url.searchParams.get("view") === "1" && row.status === "active") {
      await env.DB.prepare("INSERT INTO community_views (slug, day, views) VALUES (?1, date('now'), 1) ON CONFLICT(slug, day) DO UPDATE SET views = views + 1").bind(slug).run();
    }
    return json({
      community: {
        ...publicCommunity(row, base(env)),
        rules: row.rules,
        links: parseList(row.links),
        visibility: row.visibility,
        status: row.status,
        created_at: new Date(row.created_at * 1000).toISOString(),
      },
      chats: (chats.results || []).map((c) => ({ ...c, url: `https://t.me/${c.username}`, verified_at: new Date(c.verified_at * 1000).toISOString() })),
      announcements: (news.results || []).map((a) => ({ ...a, created_at: new Date(a.created_at * 1000).toISOString() })),
      team: await team(env, slug),
      your_role: role,
      your_permissions: role ? PERMISSIONS[role] : [],
    }, 200, { "Cache-Control": role ? "no-store" : "public, max-age=60" });
  }

  async function create(request, env) {
    const s = await signedIn(request, env, { write: true });
    if (s.error) return s.error;
    const profile = await env.DB.prepare("SELECT slug FROM profiles WHERE owner_telegram_id = ?1").bind(s.session.telegramId).first();
    if (!profile) return json({ error: "Publish your MelloID profile first, so people can see who runs the community." }, 409);
    const owned = await env.DB.prepare("SELECT COUNT(*) AS n FROM communities WHERE owner_telegram_id = ?1").bind(s.session.telegramId).first();
    if ((owned?.n || 0) >= MAX_OWNED) return json({ error: `You can own up to ${MAX_OWNED} communities.` }, 409);
    let c;
    try { c = validateCommunity(await body(request), { creating: true }); } catch (e) { return json({ error: e.message }, 400); }
    if (await community(env, c.slug)) return json({ error: "That address is taken." }, 409);
    const t = now();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO communities (slug, name, description, icon_url, banner_url, categories, tags, rules, links, visibility, owner_telegram_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)")
        .bind(c.slug, c.name, c.description, c.icon_url, c.banner_url, JSON.stringify(c.categories), JSON.stringify(c.tags), c.rules, JSON.stringify(c.links), c.visibility, s.session.telegramId, t),
      env.DB.prepare("INSERT INTO community_roles (slug, telegram_id, role, granted_by, granted_at) VALUES (?1, ?2, 'owner', ?2, ?3)").bind(c.slug, s.session.telegramId, t),
    ]);
    await log(env, c.slug, s.session.telegramId, "created", c.name);
    return json({ ok: true, slug: c.slug, url: new URL(`/c/${c.slug}`, base(env)).toString() }, 201);
  }

  async function update(request, env, slug) {
    const r = await withRole(request, env, slug, "manage_profile", { write: true });
    if (r.error) return r.error;
    let c;
    try { c = validateCommunity(await body(request)); } catch (e) { return json({ error: e.message }, 400); }
    await env.DB.prepare("UPDATE communities SET name = ?2, description = ?3, icon_url = ?4, banner_url = ?5, categories = ?6, tags = ?7, rules = ?8, links = ?9, visibility = ?10, updated_at = ?11 WHERE slug = ?1")
      .bind(slug, c.name, c.description, c.icon_url, c.banner_url, JSON.stringify(c.categories), JSON.stringify(c.tags), c.rules, JSON.stringify(c.links), c.visibility, now()).run();
    await log(env, slug, r.session.telegramId, "profile-updated");
    return json({ ok: true });
  }

  async function remove(request, env, slug) {
    const r = await withRole(request, env, slug, "delete", { write: true });
    if (r.error) return r.error;
    await deleteCommunity(env, slug);
    return json({ ok: true });
  }

  async function linkChat(request, env, slug) {
    const r = await withRole(request, env, slug, "manage_links", { write: true });
    if (r.error) return r.error;
    const username = telegramUsername((await body(request))?.username);
    if (!username) return json({ error: "Enter the public @username or t.me link of the group or channel." }, 400);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM community_chats WHERE slug = ?1").bind(slug).first();
    if ((count?.n || 0) >= 20) return json({ error: "A community can link up to 20 chats." }, 409);
    const check = await verifyChatAdmin(env, username, r.session.telegramId, fetchImpl);
    if (!check.ok) return json({ error: check.error }, 422);
    await env.DB.prepare("INSERT INTO community_chats (slug, username, kind, title, member_count, verified_by, verified_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(slug, username) DO UPDATE SET kind = excluded.kind, title = excluded.title, member_count = excluded.member_count, verified_by = excluded.verified_by, verified_at = excluded.verified_at")
      .bind(slug, username, check.kind, check.title, check.member_count, r.session.telegramId, now()).run();
    await env.DB.prepare("UPDATE communities SET updated_at = ?2 WHERE slug = ?1").bind(slug, now()).run();
    await log(env, slug, r.session.telegramId, "chat-linked", `@${username}`);
    return json({ ok: true, chat: { username, kind: check.kind, title: check.title, member_count: check.member_count } });
  }

  async function unlinkChat(request, env, slug, username) {
    const r = await withRole(request, env, slug, "manage_links", { write: true });
    if (r.error) return r.error;
    await env.DB.prepare("DELETE FROM community_chats WHERE slug = ?1 AND username = ?2").bind(slug, username).run();
    await log(env, slug, r.session.telegramId, "chat-unlinked", `@${username}`);
    return json({ ok: true });
  }

  async function setRole(request, env, slug, profileSlug, method) {
    const r = await withRole(request, env, slug, "manage_roles", { write: true });
    if (r.error) return r.error;
    const person = await env.DB.prepare("SELECT owner_telegram_id FROM profiles WHERE slug = ?1").bind(profileSlug).first();
    if (!person) return json({ error: "No MelloID profile with that handle." }, 404);
    const target = String(person.owner_telegram_id);
    const current = await roleOf(env, slug, target);
    if (method === "DELETE") {
      if (!current) return json({ ok: true });
      if (!canAssign(r.role, current, "guest")) return json({ error: "You can't remove that role." }, 403);
      await env.DB.prepare("DELETE FROM community_roles WHERE slug = ?1 AND telegram_id = ?2").bind(slug, target).run();
      await log(env, slug, r.session.telegramId, "role-removed", `${profileSlug} (${current})`);
      return json({ ok: true });
    }
    const role = String((await body(request))?.role || "");
    if (!ROLES.includes(role)) return json({ error: "Unknown role." }, 400);
    if (target === String(r.session.telegramId)) return json({ error: "You can't change your own role." }, 403);
    if (!canAssign(r.role, current, role)) return json({ error: "Your role can't give that role." }, 403);
    await env.DB.prepare("INSERT INTO community_roles (slug, telegram_id, role, granted_by, granted_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(slug, telegram_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, granted_at = excluded.granted_at")
      .bind(slug, target, role, r.session.telegramId, now()).run();
    await log(env, slug, r.session.telegramId, "role-set", `${profileSlug} → ${role}`);
    return json({ ok: true });
  }

  async function transfer(request, env, slug) {
    const r = await withRole(request, env, slug, "delete", { write: true });
    if (r.error) return r.error;
    const profileSlug = String((await body(request))?.profile || "");
    const person = await env.DB.prepare("SELECT owner_telegram_id FROM profiles WHERE slug = ?1").bind(profileSlug).first();
    if (!person) return json({ error: "No MelloID profile with that handle." }, 404);
    const target = String(person.owner_telegram_id);
    if (target === String(r.session.telegramId)) return json({ error: "You already own it." }, 400);
    const t = now();
    await env.DB.batch([
      env.DB.prepare("UPDATE communities SET owner_telegram_id = ?2, updated_at = ?3 WHERE slug = ?1").bind(slug, target, t),
      env.DB.prepare("INSERT INTO community_roles (slug, telegram_id, role, granted_by, granted_at) VALUES (?1, ?2, 'owner', ?3, ?4) ON CONFLICT(slug, telegram_id) DO UPDATE SET role = 'owner', granted_by = excluded.granted_by, granted_at = excluded.granted_at").bind(slug, target, r.session.telegramId, t),
      env.DB.prepare("UPDATE community_roles SET role = 'admin' WHERE slug = ?1 AND telegram_id = ?2").bind(slug, r.session.telegramId),
    ]);
    await log(env, slug, r.session.telegramId, "ownership-transferred", profileSlug);
    return json({ ok: true });
  }

  async function announce(request, env, slug) {
    const r = await withRole(request, env, slug, "manage_announcements", { write: true });
    if (r.error) return r.error;
    let a;
    try { a = validateAnnouncement(await body(request)); } catch (e) { return json({ error: e.message }, 400); }
    const t = now();
    await env.DB.prepare("INSERT INTO community_announcements (slug, title, body, author_telegram_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").bind(slug, a.title, a.body, r.session.telegramId, t).run();
    // Keep the newest 100.
    await env.DB.prepare("DELETE FROM community_announcements WHERE slug = ?1 AND id NOT IN (SELECT id FROM community_announcements WHERE slug = ?1 ORDER BY created_at DESC LIMIT 100)").bind(slug).run();
    await env.DB.prepare("UPDATE communities SET updated_at = ?2 WHERE slug = ?1").bind(slug, t).run();
    await log(env, slug, r.session.telegramId, "announced", a.title);
    return json({ ok: true }, 201);
  }

  async function unannounce(request, env, slug, id) {
    const r = await withRole(request, env, slug, "manage_announcements", { write: true });
    if (r.error) return r.error;
    await env.DB.prepare("DELETE FROM community_announcements WHERE slug = ?1 AND id = ?2").bind(slug, Number(id)).run();
    await log(env, slug, r.session.telegramId, "announcement-deleted", String(id));
    return json({ ok: true });
  }

  async function report(request, env, slug) {
    const s = await signedIn(request, env, { write: true });
    if (s.error) return s.error;
    const row = await community(env, slug);
    if (!row) return json({ error: "Community not found." }, 404);
    let rep;
    try { rep = validateReport(await body(request)); } catch (e) { return json({ error: e.message }, 400); }
    const recent = await env.DB.prepare("SELECT 1 FROM community_reports WHERE slug = ?1 AND reporter_telegram_id = ?2 AND created_at > ?3").bind(slug, s.session.telegramId, now() - 86400).first();
    if (recent) return json({ error: "You already reported this community today. Thanks — it's being looked at." }, 429);
    await env.DB.prepare("INSERT INTO community_reports (slug, reporter_telegram_id, reason, detail, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").bind(slug, s.session.telegramId, rep.reason, rep.detail, now()).run();
    // Enough separate people reporting hides the entry from discovery until
    // a MelloID admin reviews it.
    const distinct = await env.DB.prepare("SELECT COUNT(DISTINCT reporter_telegram_id) AS n FROM community_reports WHERE slug = ?1 AND status = 'open'").bind(slug).first();
    if ((distinct?.n || 0) >= AUTO_HIDE_REPORTS && row.status === "active") {
      await env.DB.prepare("UPDATE communities SET status = 'hidden' WHERE slug = ?1").bind(slug).run();
      await log(env, slug, "melloid", "auto-hidden", `${distinct.n} open reports`);
    }
    return json({ ok: true }, 201);
  }

  async function moderation(request, env, slug) {
    const r = await withRole(request, env, slug, "moderate");
    if (r.error) return r.error;
    const reports = await env.DB.prepare("SELECT id, reason, detail, status, created_at FROM community_reports WHERE slug = ?1 ORDER BY created_at DESC LIMIT 100").bind(slug).all();
    const entries = await env.DB.prepare("SELECT l.action, l.detail, l.at, p.slug AS actor FROM community_log l LEFT JOIN profiles p ON p.owner_telegram_id = l.actor_telegram_id WHERE l.slug = ?1 ORDER BY l.at DESC LIMIT 200").bind(slug).all();
    // Reporters stay anonymous to the community's own team.
    return json({
      reports: (reports.results || []).map((x) => ({ ...x, created_at: new Date(x.created_at * 1000).toISOString() })),
      log: (entries.results || []).map((x) => ({ action: x.action, detail: x.detail, actor: x.actor || null, at: new Date(x.at * 1000).toISOString() })),
    });
  }

  async function resolveReport(request, env, slug, id) {
    const r = await withRole(request, env, slug, "moderate", { write: true });
    if (r.error) return r.error;
    const status = (await body(request))?.status;
    if (!["resolved", "dismissed"].includes(status)) return json({ error: "Mark it resolved or dismissed." }, 400);
    await env.DB.prepare("UPDATE community_reports SET status = ?3 WHERE slug = ?1 AND id = ?2").bind(slug, Number(id), status).run();
    await log(env, slug, r.session.telegramId, `report-${status}`, String(id));
    return json({ ok: true });
  }

  async function analytics(request, env, slug) {
    const r = await withRole(request, env, slug, "view_analytics");
    if (r.error) return r.error;
    const views = await env.DB.prepare("SELECT day, views FROM community_views WHERE slug = ?1 AND day >= date('now', '-90 days') ORDER BY day").bind(slug).all();
    const chats = await env.DB.prepare("SELECT username, kind, title, member_count FROM community_chats WHERE slug = ?1").bind(slug).all();
    const reports = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM community_reports WHERE slug = ?1 GROUP BY status").bind(slug).all();
    const roles = await env.DB.prepare("SELECT role, COUNT(*) AS n FROM community_roles WHERE slug = ?1 GROUP BY role").bind(slug).all();
    const members = (chats.results || []).reduce((sum, c) => sum + (c.member_count || 0), 0);
    return json({ views: views.results || [], members_at_last_check: members, chats: chats.results || [], reports: Object.fromEntries((reports.results || []).map((x) => [x.status, x.n])), roles: Object.fromEntries((roles.results || []).map((x) => [x.role, x.n])) });
  }

  async function mine(request, env) {
    const s = await signedIn(request, env);
    if (s.error) return s.error;
    const rows = await env.DB.prepare("SELECT c.*, r.role FROM community_roles r JOIN communities c ON c.slug = r.slug WHERE r.telegram_id = ?1 ORDER BY c.updated_at DESC").bind(s.session.telegramId).all();
    return json({ communities: (rows.results || []).map((row) => ({ ...publicCommunity(row, base(env)), role: row.role, status: row.status, visibility: row.visibility, permissions: PERMISSIONS[row.role] })) });
  }

  async function recommended(request, env) {
    const s = await signedIn(request, env);
    if (s.error) return s.error;
    // Communities in the categories of the ones you're part of; featured otherwise.
    const yours = await env.DB.prepare("SELECT c.slug, c.categories FROM community_roles r JOIN communities c ON c.slug = r.slug WHERE r.telegram_id = ?1").bind(s.session.telegramId).all();
    const own = new Set((yours.results || []).map((r) => r.slug));
    const cats = [...new Set((yours.results || []).flatMap((r) => parseList(r.categories)))].filter((c) => CATEGORIES.includes(c)).slice(0, 6);
    const where = cats.length ? `AND (${cats.map((c) => `categories LIKE '%"${c}"%'`).join(" OR ")})` : "";
    const rows = await env.DB.prepare(`SELECT * FROM communities WHERE visibility = 'public' AND status = 'active' ${where} ORDER BY featured DESC, updated_at DESC LIMIT 30`).all();
    return json({ communities: (rows.results || []).filter((r) => !own.has(r.slug)).slice(0, 12).map((r) => publicCommunity(r, base(env))), based_on: cats });
  }

  async function byChat(env, username) {
    const rows = await env.DB.prepare("SELECT c.* FROM community_chats k JOIN communities c ON c.slug = k.slug WHERE k.username = ?1 AND c.status = 'active' AND c.visibility = 'public' LIMIT 3").bind(username).all();
    return json({ communities: (rows.results || []).map((r) => publicCommunity(r, base(env))) }, 200, { "Cache-Control": "public, max-age=300" });
  }

  async function adminUpdate(request, env, slug) {
    const s = await signedIn(request, env, { write: true });
    if (s.error) return s.error;
    if (!isAdmin(env, s.session.telegramId)) return json({ error: "Only MelloID admins can do that." }, 403);
    if (!(await community(env, slug))) return json({ error: "Community not found." }, 404);
    const b = (await body(request)) || {};
    if (b.featured !== undefined) await env.DB.prepare("UPDATE communities SET featured = ?2 WHERE slug = ?1").bind(slug, b.featured ? 1 : 0).run();
    if (b.status !== undefined) {
      if (!["active", "hidden"].includes(b.status)) return json({ error: "Status is active or hidden." }, 400);
      await env.DB.prepare("UPDATE communities SET status = ?2 WHERE slug = ?1").bind(slug, b.status).run();
      if (b.status === "active") await env.DB.prepare("UPDATE community_reports SET status = 'dismissed' WHERE slug = ?1 AND status = 'open'").bind(slug).run();
    }
    await log(env, slug, s.session.telegramId, "melloid-admin", JSON.stringify({ featured: b.featured, status: b.status }));
    await audit?.(env, s.session.telegramId, "community.update", slug, JSON.stringify({ featured: b.featured, status: b.status }));
    return json({ ok: true });
  }

  return async function handle(request, env, url, path) {
    const m = request.method;
    if (path === "/api/v1/communities" && m === "GET") return list(url, env);
    if (path === "/api/v1/communities" && m === "POST") return create(request, env);
    if (path === "/api/v1/me/communities" && m === "GET") return mine(request, env);
    if (path === "/api/v1/me/communities/recommended" && m === "GET") return recommended(request, env);
    let k = path.match(/^\/api\/v1\/communities\/by-chat\/([A-Za-z0-9_]{4,32})$/);
    if (k && m === "GET") return byChat(env, k[1].toLowerCase());
    k = path.match(/^\/api\/v1\/admin\/communities\/([a-z0-9-]{3,32})$/);
    if (k && m === "PUT") return adminUpdate(request, env, k[1]);
    k = path.match(/^\/api\/v1\/communities\/([a-z0-9-]{3,32})(\/.*)?$/);
    if (!k) return null;
    const [slug, rest = ""] = [k[1], k[2]];
    if (!rest && m === "GET") return show(request, env, slug, url);
    if (!rest && m === "PUT") return update(request, env, slug);
    if (!rest && m === "DELETE") return remove(request, env, slug);
    if (rest === "/chats" && m === "POST") return linkChat(request, env, slug);
    let x = rest.match(/^\/chats\/([a-z0-9_]{4,32})$/);
    if (x && m === "DELETE") return unlinkChat(request, env, slug, x[1]);
    x = rest.match(/^\/roles\/([a-z0-9-]{1,32})$/);
    if (x && (m === "PUT" || m === "DELETE")) return setRole(request, env, slug, x[1], m);
    if (rest === "/transfer" && m === "POST") return transfer(request, env, slug);
    if (rest === "/announcements" && m === "POST") return announce(request, env, slug);
    x = rest.match(/^\/announcements\/(\d{1,12})$/);
    if (x && m === "DELETE") return unannounce(request, env, slug, x[1]);
    if (rest === "/reports" && m === "POST") return report(request, env, slug);
    x = rest.match(/^\/reports\/(\d{1,12})$/);
    if (x && m === "PUT") return resolveReport(request, env, slug, x[1]);
    if (rest === "/moderation" && m === "GET") return moderation(request, env, slug);
    if (rest === "/analytics" && m === "GET") return analytics(request, env, slug);
    return null;
  };
}

/** Removes a community and everything attached to it. */
export async function deleteCommunity(env, slug) {
  await env.DB.batch(["community_chats", "community_roles", "community_announcements", "community_reports", "community_views", "community_log"]
    .map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE slug = ?1`).bind(slug))
    .concat(env.DB.prepare("DELETE FROM communities WHERE slug = ?1").bind(slug)));
}
