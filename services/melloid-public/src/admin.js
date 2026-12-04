// MelloControl: what MelloID admins (ADMIN_TELEGRAM_IDS) can see and do, plus
// reporting a public profile. Every admin action is permission-checked here
// and written to admin_audit; nothing an admin does is silent.
import { REPORT_REASONS, validateReport } from "./communities.js";

const now = () => Math.floor(Date.now() / 1000);

/** Records one admin action. `detail` is short JSON or text, never a secret. */
export async function audit(env, actor, action, target, detail = "") {
  await env.DB.prepare("INSERT INTO admin_audit (actor_telegram_id, action, target, detail, at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(String(actor), action, String(target), String(detail).slice(0, 500), now()).run();
}

export function adminRoutes({ json, requireSameOrigin, requireSession, isAdmin }) {
  async function body(request) { try { return await request.json(); } catch { return null; } }

  async function signedIn(request, env, { write = false } = {}) {
    if (write && !requireSameOrigin(request, env)) return { error: json({ error: "Origin check failed." }, 403) };
    const session = await requireSession(request, env);
    if (!session) return { error: json({ error: "Sign in with Telegram first." }, 401) };
    return { session };
  }
  async function admin(request, env, opts) {
    const s = await signedIn(request, env, opts);
    if (s.error) return s;
    if (!isAdmin(env, s.session.telegramId)) return { error: json({ error: "Only MelloID admins can do that." }, 403) };
    return s;
  }
  const count = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...args).first())?.n || 0;

  async function overview(request, env) {
    const a = await admin(request, env);
    if (a.error) return a.error;
    const providers = await env.DB.prepare("SELECT provider, COUNT(*) AS n FROM connections GROUP BY provider").all();
    return json({
      profiles: {
        total: await count(env, "SELECT COUNT(*) AS n FROM profiles"),
        public: await count(env, "SELECT COUNT(*) AS n FROM profiles WHERE visibility = 'public' AND moderation = 'ok'"),
        hidden_by_admins: await count(env, "SELECT COUNT(*) AS n FROM profiles WHERE moderation = 'hidden'"),
        open_reports: await count(env, "SELECT COUNT(*) AS n FROM profile_reports WHERE status = 'open'"),
      },
      communities: {
        total: await count(env, "SELECT COUNT(*) AS n FROM communities"),
        hidden: await count(env, "SELECT COUNT(*) AS n FROM communities WHERE status = 'hidden'"),
        open_reports: await count(env, "SELECT COUNT(*) AS n FROM community_reports WHERE status = 'open'"),
      },
      connections: Object.fromEntries((providers.results || []).map((r) => [r.provider, r.n])),
      badges_issued: await count(env, "SELECT COUNT(*) AS n FROM issued_badges"),
      active_sessions: await count(env, "SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?1", now()),
    });
  }

  async function reports(request, env) {
    const a = await admin(request, env);
    if (a.error) return a.error;
    const profiles = await env.DB.prepare(
      "SELECT r.id, r.slug, r.reason, r.detail, r.created_at, p.moderation, (SELECT COUNT(DISTINCT reporter_telegram_id) FROM profile_reports x WHERE x.slug = r.slug AND x.status = 'open') AS reporters FROM profile_reports r LEFT JOIN profiles p ON p.slug = r.slug WHERE r.status = 'open' ORDER BY r.created_at DESC LIMIT 100"
    ).all();
    const communities = await env.DB.prepare(
      "SELECT c.slug, c.name, c.status, COUNT(r.id) AS reports, MAX(r.created_at) AS latest FROM community_reports r JOIN communities c ON c.slug = r.slug WHERE r.status = 'open' GROUP BY c.slug ORDER BY latest DESC LIMIT 100"
    ).all();
    // Reporter ids are left out: admins act on the content, not on who reported it.
    return json({
      profiles: (profiles.results || []).map((r) => ({ ...r, created_at: new Date(r.created_at * 1000).toISOString() })),
      communities: (communities.results || []).map((r) => ({ ...r, latest: new Date(r.latest * 1000).toISOString() })),
    });
  }

  async function auditLog(request, env, url) {
    const a = await admin(request, env);
    if (a.error) return a.error;
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
    const rows = await env.DB.prepare("SELECT id, actor_telegram_id, action, target, detail, at FROM admin_audit ORDER BY id DESC LIMIT ?1").bind(limit).all();
    return json({ entries: (rows.results || []).map((r) => ({ ...r, at: new Date(r.at * 1000).toISOString() })) });
  }

  async function moderateProfile(request, env, slug) {
    const a = await admin(request, env, { write: true });
    if (a.error) return a.error;
    const b = (await body(request)) || {};
    if (!["ok", "hidden"].includes(b.status)) return json({ error: "Status is ok or hidden." }, 400);
    const reason = String(b.reason || "").trim().slice(0, 200);
    if (b.status === "hidden" && !reason) return json({ error: "Say why the profile is hidden; it goes in the audit log." }, 400);
    const row = await env.DB.prepare("SELECT slug FROM profiles WHERE slug = ?1").bind(slug).first();
    if (!row) return json({ error: "Profile not found." }, 404);
    await env.DB.prepare("UPDATE profiles SET moderation = ?2 WHERE slug = ?1").bind(slug, b.status).run();
    // Acting on a profile settles its open reports.
    await env.DB.prepare("UPDATE profile_reports SET status = ?2 WHERE slug = ?1 AND status = 'open'").bind(slug, b.status === "hidden" ? "resolved" : "dismissed").run();
    await audit(env, a.session.telegramId, b.status === "hidden" ? "profile.hide" : "profile.restore", slug, reason);
    return json({ ok: true, slug, moderation: b.status });
  }

  async function resolveReport(request, env, id) {
    const a = await admin(request, env, { write: true });
    if (a.error) return a.error;
    const b = (await body(request)) || {};
    if (!["resolved", "dismissed"].includes(b.status)) return json({ error: "Status is resolved or dismissed." }, 400);
    const r = await env.DB.prepare("UPDATE profile_reports SET status = ?2 WHERE id = ?1 AND status = 'open'").bind(Number(id), b.status).run();
    if (!r.meta?.changes) return json({ error: "No open report with that id." }, 404);
    await audit(env, a.session.telegramId, `profile-report.${b.status}`, id);
    return json({ ok: true });
  }

  async function reportProfile(request, env, slug) {
    const s = await signedIn(request, env, { write: true });
    if (s.error) return s.error;
    const row = await env.DB.prepare("SELECT owner_telegram_id, visibility FROM profiles WHERE slug = ?1").bind(slug).first();
    if (!row || row.visibility === "private") return json({ error: "Profile not found." }, 404);
    if (row.owner_telegram_id === String(s.session.telegramId)) return json({ error: "You can't report your own profile." }, 400);
    let rep;
    try { rep = validateReport(await body(request)); } catch (e) { return json({ error: e.message }, 400); }
    const recent = await env.DB.prepare("SELECT 1 FROM profile_reports WHERE slug = ?1 AND reporter_telegram_id = ?2 AND created_at > ?3").bind(slug, String(s.session.telegramId), now() - 86400).first();
    if (recent) return json({ error: "You already reported this profile today. Thanks — it's being looked at." }, 429);
    await env.DB.prepare("INSERT INTO profile_reports (slug, reporter_telegram_id, reason, detail, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind(slug, String(s.session.telegramId), rep.reason, rep.detail, now()).run();
    return json({ ok: true }, 201);
  }

  return async function handle(request, env, url, path) {
    const m = request.method;
    if (path === "/api/v1/admin/overview" && m === "GET") return overview(request, env);
    if (path === "/api/v1/admin/reports" && m === "GET") return reports(request, env);
    if (path === "/api/v1/admin/audit" && m === "GET") return auditLog(request, env, url);
    let k = path.match(/^\/api\/v1\/admin\/profiles\/([a-z0-9-]{1,32})\/moderation$/);
    if (k && m === "PUT") return moderateProfile(request, env, k[1]);
    k = path.match(/^\/api\/v1\/admin\/profile-reports\/(\d{1,12})$/);
    if (k && m === "PUT") return resolveReport(request, env, k[1]);
    k = path.match(/^\/api\/v1\/profiles\/([a-z0-9-]{1,32})\/reports$/);
    if (k && m === "POST") return reportProfile(request, env, k[1]);
    return null;
  };
}

export { REPORT_REASONS };
