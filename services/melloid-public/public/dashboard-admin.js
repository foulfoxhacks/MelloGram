"use strict";
// Dashboard → MelloControl, shown only to MelloID admins (the server checks
// every call again). Overview, reports with hide/restore and resolve,
// community reports, badge grants and the audit log.
(() => {
  const { el, api } = window.Zone;
  const $ = (id) => document.getElementById(id);
  const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const section = $("control");
  if (!section) return;

  const out = el("p", { class: "zone-out", role: "status" });
  const say = (text, kind = "ok") => { out.textContent = text; out.dataset.kind = kind; };
  const run = async (button, fn, done) => {
    button.disabled = true;
    try { await fn(); if (done) say(done); await draw(); }
    catch (e) { say(e.message, "error"); }
    finally { button.disabled = false; }
  };

  const tile = (label, value) => el("div", { class: "control-tile" }, el("strong", { text: String(value) }), el("span", { class: "muted", text: label }));

  function overviewBox(o) {
    return el("div", { class: "control-tiles" },
      tile("Profiles", o.profiles.total), tile("Public", o.profiles.public), tile("Hidden by admins", o.profiles.hidden_by_admins),
      tile("Open profile reports", o.profiles.open_reports), tile("Communities", o.communities.total), tile("Hidden communities", o.communities.hidden),
      tile("Open community reports", o.communities.open_reports), tile("Badges issued", o.badges_issued), tile("Active sessions", o.active_sessions),
      ...Object.entries(o.connections).map(([p, n]) => tile(`${p[0].toUpperCase()}${p.slice(1)} links`, n)));
  }

  function profileReport(r) {
    const why = el("input", { placeholder: "Reason for hiding (goes in the audit log)", maxlength: "200", "aria-label": `Reason for hiding ${r.slug}` });
    const hide = el("button", { type: "button", class: "button danger small", text: "Hide profile" });
    hide.addEventListener("click", () => run(hide, () => api(`/api/v1/admin/profiles/${r.slug}/moderation`, { method: "PUT", body: { status: "hidden", reason: why.value } }), `@${r.slug} is hidden.`));
    const dismiss = el("button", { type: "button", class: "button small", text: "Dismiss report" });
    dismiss.addEventListener("click", () => run(dismiss, () => api(`/api/v1/admin/profile-reports/${r.id}`, { method: "PUT", body: { status: "dismissed" } }), "Report dismissed."));
    return el("li", { class: "control-item" },
      el("div", {}, el("a", { href: `/@/${r.slug}`, text: `@${r.slug}`, target: "_blank", rel: "noopener" }), " · ", el("strong", { text: r.reason }),
        el("span", { class: "muted", text: ` · ${r.reporters} reporter${r.reporters === 1 ? "" : "s"} · ${when(r.created_at)}${r.moderation === "hidden" ? " · already hidden" : ""}` })),
      r.detail ? el("p", { class: "muted", text: r.detail }) : null,
      r.moderation === "hidden" ? null : why,
      el("div", { class: "control-actions" }, r.moderation === "hidden" ? null : hide, dismiss));
  }

  function communityReport(c) {
    const toggle = el("button", { type: "button", class: `button small${c.status === "hidden" ? "" : " danger"}`, text: c.status === "hidden" ? "Restore" : "Hide" });
    toggle.addEventListener("click", () => run(toggle, () => api(`/api/v1/admin/communities/${c.slug}`, { method: "PUT", body: { status: c.status === "hidden" ? "active" : "hidden" } }), c.status === "hidden" ? "Community restored; its reports were dismissed." : "Community hidden."));
    return el("li", { class: "control-item" },
      el("div", {}, el("a", { href: `/c/${c.slug}`, text: c.name, target: "_blank", rel: "noopener" }),
        el("span", { class: "muted", text: ` · ${c.reports} open report${c.reports === 1 ? "" : "s"} · ${c.status} · latest ${when(c.latest)}` })),
      el("div", { class: "control-actions" }, toggle));
  }

  function restoreForm() {
    const slug = el("input", { placeholder: "profile handle", maxlength: "32", "aria-label": "Profile handle to restore" });
    const go = el("button", { type: "button", class: "button small", text: "Restore profile" });
    go.addEventListener("click", () => run(go, () => api(`/api/v1/admin/profiles/${encodeURIComponent(slug.value.trim().toLowerCase())}/moderation`, { method: "PUT", body: { status: "ok" } }), "Profile restored."));
    return el("div", { class: "control-row" }, slug, go);
  }

  function badgeForm() {
    const slug = el("input", { placeholder: "profile handle", maxlength: "32", "aria-label": "Profile handle" });
    const key = el("input", { placeholder: "badge key (e.g. contributor)", maxlength: "32", "aria-label": "Badge key" });
    const title = el("input", { placeholder: "Title", maxlength: "40", "aria-label": "Badge title" });
    const desc = el("input", { placeholder: "Description (optional)", maxlength: "120", "aria-label": "Badge description" });
    const grant = el("button", { type: "button", class: "button primary small", text: "Grant" });
    grant.addEventListener("click", () => run(grant, () => api(`/api/v1/admin/profiles/${encodeURIComponent(slug.value.trim().toLowerCase())}/badges`, { method: "PUT", body: { key: key.value.trim(), title: title.value, description: desc.value } }), "Badge granted."));
    const revoke = el("button", { type: "button", class: "button danger small", text: "Revoke" });
    revoke.addEventListener("click", () => run(revoke, () => api(`/api/v1/admin/profiles/${encodeURIComponent(slug.value.trim().toLowerCase())}/badges?key=${encodeURIComponent(key.value.trim())}`, { method: "DELETE" }), "Badge revoked."));
    return el("div", { class: "control-row" }, slug, key, title, desc, grant, revoke);
  }

  async function draw() {
    const [o, r, a] = await Promise.all([api("/api/v1/admin/overview"), api("/api/v1/admin/reports"), api("/api/v1/admin/audit?limit=50")]);
    $("control-body").replaceChildren(
      overviewBox(o),
      el("h3", { text: "Profile reports" }),
      r.profiles.length ? el("ul", { class: "control-list" }, ...r.profiles.map(profileReport)) : el("p", { class: "muted", text: "No open profile reports." }),
      restoreForm(),
      el("h3", { text: "Community reports" }),
      r.communities.length ? el("ul", { class: "control-list" }, ...r.communities.map(communityReport)) : el("p", { class: "muted", text: "No open community reports." }),
      el("h3", { text: "Badges" }),
      el("p", { class: "muted", text: "MelloID-issued badges show as verified on the profile. Granting a key the profile already has replaces its title." }),
      badgeForm(),
      el("h3", { text: "Audit log" }),
      a.entries.length ? el("table", { class: "control-audit" },
        el("thead", {}, el("tr", {}, ...["When", "Admin", "Action", "Target", "Detail"].map((t) => el("th", { text: t })))),
        el("tbody", {}, ...a.entries.map((e) => el("tr", {}, el("td", { text: when(e.at) }), el("td", { text: e.actor_telegram_id }), el("td", { text: e.action }), el("td", { text: e.target }), el("td", { class: "muted", text: e.detail })))))
        : el("p", { class: "muted", text: "Nothing yet." }),
      out);
  }

  (async () => {
    const me = await api("/api/v1/me").catch(() => null);
    if (!me?.is_admin) return;
    section.hidden = false;
    try { await draw(); } catch (e) { $("control-body").replaceChildren(el("p", { class: "zone-out", "data-kind": "error", text: e.message })); }
  })();
})();
