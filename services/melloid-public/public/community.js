"use strict";
(() => {
  const { el, api, icon, LABELS } = window.Zone;
  const $ = (id) => document.getElementById(id);
  const slug = location.pathname.split("/").filter(Boolean)[1] || "";
  const date = (iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  const fmt = (n) => (n == null ? "" : Intl.NumberFormat(undefined, { notation: "compact" }).format(n));

  // External links show their real host, so a label can't disguise where it goes.
  function external(link) {
    let host = "";
    try { host = new URL(link.url).hostname.replace(/^www\./, ""); } catch { return null; }
    return el("li", {}, el("a", { href: link.url, rel: "noopener noreferrer nofollow ugc", target: "_blank", text: link.title }), el("small", { class: "muted", text: ` ${host}` }));
  }

  function reportForm(signedIn) {
    if (!signedIn) return el("p", { class: "muted" }, "Something wrong here? ", el("a", { href: "/auth/telegram/start", text: "Sign in" }), " to report it.");
    const reason = el("select", { "aria-label": "Reason" }, ...[["spam", "Spam"], ["scam", "Scam or fraud"], ["impersonation", "Pretends to be someone else"], ["abuse", "Harassment or hate"], ["illegal", "Illegal content"], ["other", "Something else"]].map(([v, t]) => el("option", { value: v, text: t })));
    const detail = el("textarea", { maxlength: "500", rows: "3", placeholder: "What's wrong? (optional)" });
    const out = el("p", { class: "muted", role: "status" });
    return el("details", { class: "zone-report" }, el("summary", { text: "Report this community" }),
      el("p", { class: "muted", text: "Reports go to the community's moderators without your name, and to MelloID. Several reports hide a community until it's reviewed." }),
      reason, detail,
      el("button", { class: "button danger", type: "button", text: "Send report", onclick: async (e) => {
        e.target.disabled = true;
        try { await api(`/api/v1/communities/${slug}/reports`, { method: "POST", body: { reason: reason.value, detail: detail.value } }); out.textContent = "Thanks — your report was sent."; }
        catch (err) { out.textContent = err.message; e.target.disabled = false; }
      } }), out);
  }

  async function main() {
    let data;
    try { data = await api(`/api/v1/communities/${encodeURIComponent(slug)}?view=1`); }
    catch (e) { $("status").textContent = e.status === 404 ? "This community doesn't exist or isn't public." : e.message; return; }
    const signedIn = await api("/api/v1/me").then(() => true, () => false);
    const c = data.community;
    document.title = `${c.name} — MelloZone`;
    const banner = el("div", { class: "zone-banner" }, c.banner_url ? el("img", { src: c.banner_url, alt: "", referrerpolicy: "no-referrer" }) : null);
    const chats = data.chats.length
      ? el("ul", { class: "zone-chats" }, ...data.chats.map((ch) => el("li", {},
        el("div", {}, el("strong", { text: ch.title || `@${ch.username}` }), el("small", { class: "muted", text: ` ${ch.kind === "channel" ? "Channel" : "Group"} · @${ch.username}${ch.member_count ? ` · ${fmt(ch.member_count)} members` : ""}` }),
          el("div", { class: "verified-label", text: `✓ Admin confirmed with Telegram, ${date(ch.verified_at)}` })),
        el("a", { class: "button primary small", href: ch.url, rel: "noopener noreferrer", target: "_blank", text: "Open in Telegram" }))))
      : el("p", { class: "muted", text: "No Telegram chats linked yet." });
    const team = data.team.named.length || data.team.unnamed
      ? el("ul", { class: "zone-team" }, ...data.team.named.map((p) => el("li", {}, el("a", { href: `/@/${p.profile}`, text: p.name }), el("span", { class: "zone-pill", text: p.role }))),
        data.team.unnamed ? el("li", { class: "muted", text: `+${data.team.unnamed} more without a public profile` }) : null)
      : null;
    $("root").replaceChildren(...[
      banner,
      el("header", { class: "zone-page-head" }, icon(c, 96),
        el("div", {}, el("h1", { text: c.name }),
          el("div", { class: "zone-tags" }, ...c.categories.map((k) => el("a", { class: "zone-tag", href: `/communities?category=${k}`, text: LABELS[k] || k })), ...c.tags.map((t) => el("a", { class: "zone-tag zone-hash", href: `/communities?tag=${encodeURIComponent(t)}`, text: `#${t}` }))),
          c.status === "hidden" ? el("p", { class: "zone-warning", text: "Hidden from the directory while reports are reviewed." }) : null),
        data.your_permissions.length ? el("a", { class: "button", href: `/dashboard#community=${slug}`, text: "Manage" }) : null),
      c.description ? el("p", { class: "lead zone-desc", text: c.description }) : null,
      el("section", { class: "zone-section" }, el("h2", { text: "Chats" }), chats),
      data.announcements.length ? el("section", { class: "zone-section" }, el("h2", { text: "Announcements" }),
        ...data.announcements.map((a) => el("article", { class: "zone-news" }, el("h3", { text: a.title }), el("small", { class: "muted", text: date(a.created_at) }), a.body ? el("p", { text: a.body }) : null))) : null,
      c.rules ? el("section", { class: "zone-section" }, el("h2", { text: "Rules" }), el("p", { class: "zone-rules", text: c.rules })) : null,
      c.links.length ? el("section", { class: "zone-section" }, el("h2", { text: "Links" }), el("ul", { class: "zone-links" }, ...c.links.map(external))) : null,
      team ? el("section", { class: "zone-section" }, el("h2", { text: "Team" }), team) : null,
      el("section", { class: "zone-section" }, reportForm(signedIn))].filter(Boolean));
    $("status").hidden = true;
    $("root").hidden = false;
  }
  main();
})();
