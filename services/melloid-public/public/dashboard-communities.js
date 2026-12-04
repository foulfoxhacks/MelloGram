"use strict";
// Dashboard → Your communities: create a MelloZone community, then manage it:
// profile, linked Telegram chats, team roles, announcements, reports and the
// manager log, analytics, ownership transfer and deletion. Each tool appears
// only for roles that may use it (the server checks again).
(() => {
  const { el, api, card, LABELS } = window.Zone;
  const $ = (id) => document.getElementById(id);
  const ROLE_NAMES = { owner: "Owner", admin: "Administrator", moderator: "Moderator", manager: "Community manager", developer: "Developer", contributor: "Contributor", member: "Member", guest: "Guest" };
  const date = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

  function status(target, text, kind = "ok") {
    target.textContent = text;
    target.dataset.kind = kind;
  }
  async function act(button, out, fn, done) {
    button.disabled = true;
    try { await fn(); if (done) status(out, done); return true; }
    catch (e) { status(out, e.message, "error"); return false; }
    finally { button.disabled = false; }
  }

  // ---- profile form (create + edit) ------------------------------------------------

  function profileForm(c, onSave) {
    const creating = !c;
    c = c || { name: "", description: "", rules: "", icon_url: "", banner_url: "", categories: [], tags: [], links: [], visibility: "public" };
    const f = {
      slug: creating ? el("input", { placeholder: "address (e.g. rust-builders)", maxlength: "32", pattern: "[a-z0-9-]{3,32}", "aria-label": "Address" }) : null,
      name: el("input", { value: c.name, maxlength: "64", placeholder: "Name", "aria-label": "Name" }),
      description: el("textarea", { rows: "3", maxlength: "600", placeholder: "What is this community about?", "aria-label": "Description" }),
      icon: el("input", { value: c.icon_url || "", placeholder: "Icon image (https://…)", "aria-label": "Icon URL" }),
      banner: el("input", { value: c.banner_url || "", placeholder: "Banner image (https://…)", "aria-label": "Banner URL" }),
      tags: el("input", { value: (c.tags || []).join(", "), placeholder: "Tags, comma separated (up to 10)", "aria-label": "Tags" }),
      rules: el("textarea", { rows: "5", maxlength: "4000", placeholder: "Rules and guidelines", "aria-label": "Rules" }),
      links: el("textarea", { rows: "3", placeholder: "Links, one per line: Title | https://…", "aria-label": "Links" }),
      unlisted: el("input", { type: "checkbox" }),
    };
    f.description.value = c.description || "";
    f.rules.value = c.rules || "";
    f.links.value = (c.links || []).map((l) => `${l.title} | ${l.url}`).join("\n");
    f.unlisted.checked = c.visibility === "unlisted";
    const cats = new Set(c.categories || []);
    const catBox = el("div", { class: "zone-cats", role: "group", "aria-label": "Categories (up to three)" }, ...Object.entries(LABELS).map(([k, label]) => {
      const b = el("button", { type: "button", class: `zone-cat${cats.has(k) ? " active" : ""}`, "aria-pressed": String(cats.has(k)), text: label });
      b.addEventListener("click", () => {
        if (cats.has(k)) cats.delete(k); else if (cats.size < 3) cats.add(k);
        b.classList.toggle("active", cats.has(k));
        b.setAttribute("aria-pressed", String(cats.has(k)));
      });
      return b;
    }));
    const out = el("p", { class: "zone-out", role: "status" });
    const save = el("button", { type: "button", class: "button primary", text: creating ? "Create community" : "Save changes" });
    save.addEventListener("click", () => act(save, out, async () => {
      const body = {
        slug: f.slug?.value.trim().toLowerCase(),
        name: f.name.value, description: f.description.value, rules: f.rules.value,
        icon_url: f.icon.value.trim() || null, banner_url: f.banner.value.trim() || null,
        categories: [...cats], tags: f.tags.value.split(",").map((t) => t.trim()).filter(Boolean),
        links: f.links.value.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
          const [title, url] = line.includes("|") ? line.split("|").map((x) => x.trim()) : ["", line];
          return { title: title || "Link", url };
        }),
        visibility: f.unlisted.checked ? "unlisted" : "public",
      };
      const res = await api(creating ? "/api/v1/communities" : `/api/v1/communities/${c.slug}`, { method: creating ? "POST" : "PUT", body });
      onSave?.(res.slug || c.slug);
    }, creating ? null : "Saved."));
    return el("div", { class: "zone-form" },
      f.slug ? el("label", {}, "Address ", el("small", { class: "muted", text: "(id.mellogram…/c/address — can't be changed)" }), f.slug) : null,
      el("label", {}, "Name", f.name), el("label", {}, "Description", f.description),
      el("div", { class: "zone-row" }, el("label", {}, "Icon", f.icon), el("label", {}, "Banner", f.banner)),
      el("div", {}, el("span", { class: "zone-label", text: "Categories (up to three)" }), catBox),
      el("label", {}, "Tags", f.tags), el("label", {}, "Rules", f.rules), el("label", {}, "Links", f.links),
      el("label", { class: "zone-check" }, f.unlisted, " Unlisted — reachable by link, not shown in the directory"),
      el("div", { class: "actions" }, save), out);
  }

  // ---- management tabs ---------------------------------------------------------------

  function chatsTab(slug, data, refresh) {
    const input = el("input", { placeholder: "@groupname or https://t.me/channel", "aria-label": "Telegram chat" });
    const out = el("p", { class: "zone-out", role: "status" });
    const add = el("button", { type: "button", class: "button primary", text: "Link chat" });
    add.addEventListener("click", () => act(add, out, async () => { await api(`/api/v1/communities/${slug}/chats`, { method: "POST", body: { username: input.value } }); input.value = ""; refresh("chats"); }));
    return [
      el("p", { class: "dash-hint", text: "Only public groups and channels where Telegram lists you as the creator or an admin can be linked. If MelloID can't see the admin list, add the MelloID bot to the chat for a moment." }),
      el("ul", { class: "zone-chats" }, ...data.chats.map((ch) => {
        const rm = el("button", { type: "button", class: "button small danger", text: "Unlink" });
        rm.addEventListener("click", () => act(rm, out, async () => { await api(`/api/v1/communities/${slug}/chats/${ch.username}`, { method: "DELETE" }); refresh("chats"); }));
        return el("li", {}, el("span", {}, el("strong", { text: ch.title }), el("small", { class: "muted", text: ` @${ch.username} · ${ch.kind}` })), rm);
      })),
      el("div", { class: "zone-row" }, input, add), out,
    ];
  }

  function teamTab(slug, data, refresh) {
    const who = el("input", { placeholder: "MelloID handle (e.g. ava)", "aria-label": "MelloID handle" });
    const role = el("select", { "aria-label": "Role" }, ...["admin", "moderator", "manager", "developer", "contributor", "member", "guest"].map((r) => el("option", { value: r, text: ROLE_NAMES[r] })));
    const out = el("p", { class: "zone-out", role: "status" });
    const give = el("button", { type: "button", class: "button primary", text: "Give role" });
    give.addEventListener("click", () => act(give, out, async () => { await api(`/api/v1/communities/${slug}/roles/${encodeURIComponent(who.value.trim().toLowerCase())}`, { method: "PUT", body: { role: role.value } }); refresh("team"); }));
    return [
      el("p", { class: "dash-hint", text: "MelloGram-side roles for this page and its tools. They don't change anyone's rights inside Telegram — Telegram admin rights stay authoritative there." }),
      el("ul", { class: "zone-team" }, ...data.team.named.map((p) => {
        const rm = el("button", { type: "button", class: "button small", text: "Remove" });
        rm.addEventListener("click", () => act(rm, out, async () => { await api(`/api/v1/communities/${slug}/roles/${p.profile}`, { method: "DELETE" }); refresh("team"); }));
        return el("li", {}, el("span", {}, el("a", { href: `/@/${p.profile}`, target: "_blank", rel: "noopener", text: p.name }), el("span", { class: "zone-pill", text: ROLE_NAMES[p.role] || p.role })), p.role === "owner" ? null : rm);
      }), data.team.unnamed ? el("li", { class: "muted", text: `${data.team.unnamed} more without a public profile` }) : null),
      el("div", { class: "zone-row" }, who, role, give), out,
    ];
  }

  function newsTab(slug, data, refresh) {
    const title = el("input", { maxlength: "120", placeholder: "Title", "aria-label": "Announcement title" });
    const body = el("textarea", { rows: "4", maxlength: "2000", placeholder: "Announcement", "aria-label": "Announcement text" });
    const out = el("p", { class: "zone-out", role: "status" });
    const post = el("button", { type: "button", class: "button primary", text: "Post announcement" });
    post.addEventListener("click", () => act(post, out, async () => { await api(`/api/v1/communities/${slug}/announcements`, { method: "POST", body: { title: title.value, body: body.value } }); refresh("news"); }));
    return [
      title, body, el("div", { class: "actions" }, post), out,
      ...data.announcements.map((a) => {
        const rm = el("button", { type: "button", class: "button small danger", text: "Delete" });
        rm.addEventListener("click", () => act(rm, out, async () => { await api(`/api/v1/communities/${slug}/announcements/${a.id}`, { method: "DELETE" }); refresh("news"); }));
        return el("article", { class: "zone-news" }, el("h3", { text: a.title }), el("small", { class: "muted", text: date(a.created_at) }), a.body ? el("p", { text: a.body }) : null, rm);
      }),
    ];
  }

  async function moderationTab(slug, refresh) {
    const data = await api(`/api/v1/communities/${slug}/moderation`);
    const out = el("p", { class: "zone-out", role: "status" });
    const open = data.reports.filter((r) => r.status === "open");
    return [
      el("h3", { text: `Reports (${open.length} open)` }),
      el("p", { class: "dash-hint", text: "Reporters stay anonymous. Several open reports from different people hide the community from the directory until a MelloID admin reviews it." }),
      data.reports.length ? el("ul", { class: "zone-team" }, ...data.reports.map((r) => {
        const buttons = r.status === "open" ? ["resolved", "dismissed"].map((s) => {
          const b = el("button", { type: "button", class: "button small", text: s === "resolved" ? "Resolve" : "Dismiss" });
          b.addEventListener("click", () => act(b, out, async () => { await api(`/api/v1/communities/${slug}/reports/${r.id}`, { method: "PUT", body: { status: s } }); refresh("moderation"); }));
          return b;
        }) : [];
        return el("li", {}, el("span", {}, el("strong", { text: r.reason }), el("small", { class: "muted", text: ` ${date(r.created_at)} · ${r.status}` }), r.detail ? el("div", { text: r.detail }) : null), ...buttons);
      })) : el("p", { class: "muted", text: "No reports." }),
      out,
      el("h3", { text: "Manager log" }),
      el("ul", { class: "zone-log" }, ...data.log.map((l) => el("li", {}, el("small", { class: "muted", text: date(l.at) }), ` ${l.actor ? `@${l.actor}` : "someone"} · ${l.action}${l.detail ? ` — ${l.detail}` : ""}`))),
    ];
  }

  async function analyticsTab(slug) {
    const a = await api(`/api/v1/communities/${slug}/analytics`);
    const total = a.views.reduce((s, d) => s + d.views, 0);
    const max = Math.max(1, ...a.views.map((d) => d.views));
    // A plain bar strip of the last 90 days of page views (no visitor data is kept).
    const bars = el("div", { class: "zone-bars", role: "img", "aria-label": `${total} page views in the last 90 days` },
      ...a.views.map((d) => { const b = el("span", { title: `${d.day}: ${d.views}` }); b.style.height = `${Math.max(4, Math.round((d.views / max) * 100))}%`; return b; }));
    return [
      el("div", { class: "zone-stats" },
        el("div", {}, el("strong", { text: String(total) }), el("small", { text: "page views, 90 days" })),
        el("div", {}, el("strong", { text: Intl.NumberFormat().format(a.members_at_last_check) }), el("small", { text: "members across linked chats (at link time)" })),
        el("div", {}, el("strong", { text: String(a.reports.open || 0) }), el("small", { text: "open reports" })),
        el("div", {}, el("strong", { text: String(Object.values(a.roles).reduce((s, n) => s + n, 0)) }), el("small", { text: "people with roles" }))),
      a.views.length ? bars : el("p", { class: "muted", text: "No page views yet." }),
    ];
  }

  function dangerTab(slug, refresh) {
    const who = el("input", { placeholder: "New owner's MelloID handle", "aria-label": "New owner" });
    const out = el("p", { class: "zone-out", role: "status" });
    const give = el("button", { type: "button", class: "button", text: "Transfer ownership" });
    give.addEventListener("click", () => {
      if (!confirm(`Make @${who.value} the owner? You'll become an administrator.`)) return;
      act(give, out, async () => { await api(`/api/v1/communities/${slug}/transfer`, { method: "POST", body: { profile: who.value.trim().toLowerCase() } }); refresh(); });
    });
    const del = el("button", { type: "button", class: "button danger", text: "Delete community" });
    del.addEventListener("click", () => {
      if (prompt(`Type ${slug} to delete this community, its roles, announcements and reports.`) !== slug) return;
      act(del, out, async () => { await api(`/api/v1/communities/${slug}`, { method: "DELETE" }); location.hash = "communities"; loadMine(); $("zone-manage").replaceChildren(); });
    });
    return [el("div", { class: "zone-row" }, who, give), el("div", { class: "actions" }, del), out];
  }

  async function manage(slug, tab = "profile") {
    const box = $("zone-manage");
    let data;
    try { data = await api(`/api/v1/communities/${slug}`); } catch (e) { box.replaceChildren(el("p", { class: "zone-out", "data-kind": "error", text: e.message })); return; }
    const perms = new Set(data.your_permissions);
    const refresh = (t = tab) => manage(slug, t);
    const tabs = [
      ["profile", "Profile", perms.has("manage_profile")],
      ["chats", "Chats", perms.has("manage_links")],
      ["team", "Team", perms.has("manage_roles")],
      ["news", "Announcements", perms.has("manage_announcements")],
      ["moderation", "Reports & log", perms.has("moderate")],
      ["analytics", "Analytics", perms.has("view_analytics")],
      ["danger", "Ownership", perms.has("delete")],
    ].filter(([, , ok]) => ok);
    if (!tabs.length) { box.replaceChildren(el("p", { class: "muted", text: "Your role here has no management tools." })); return; }
    if (!tabs.some(([id]) => id === tab)) tab = tabs[0][0];
    const content = el("div", { class: "zone-tab-body" }, el("p", { class: "muted", text: "Loading…" }));
    box.replaceChildren(...[
      el("div", { class: "zone-manage-head" }, el("h3", { text: `Managing ${data.community.name}` }), el("a", { href: `/c/${slug}`, target: "_blank", rel: "noopener", text: "View page ↗" })),
      data.community.status === "hidden" ? el("p", { class: "zone-warning", text: "Hidden from the directory while reports are reviewed by MelloID." }) : null,
      el("nav", { class: "zone-cats zone-tabs", role: "tablist" }, ...tabs.map(([id, label]) => el("button", { type: "button", role: "tab", "aria-selected": String(id === tab), class: `zone-cat${id === tab ? " active" : ""}`, text: label, onclick: () => { shown = slug; location.hash = `community=${slug}`; manage(slug, id); } }))),
      content].filter(Boolean));
    const body = tab === "profile" ? [profileForm({ ...data.community, slug }, () => { loadMine(); })]
      : tab === "chats" ? chatsTab(slug, data, refresh)
        : tab === "team" ? teamTab(slug, data, refresh)
          : tab === "news" ? newsTab(slug, data, refresh)
            : tab === "moderation" ? await moderationTab(slug, refresh).catch((e) => [el("p", { text: e.message })])
              : tab === "analytics" ? await analyticsTab(slug).catch((e) => [el("p", { text: e.message })])
                : dangerTab(slug, refresh);
    content.replaceChildren(...body.filter(Boolean));
  }

  async function loadMine() {
    const box = $("zone-mine");
    let data;
    try { data = await api("/api/v1/me/communities"); } catch { box.replaceChildren(); $("communities").hidden = true; return; }
    $("communities").hidden = false;
    const create = el("details", { class: "zone-create" }, el("summary", { class: "button primary", text: "Create a community" }),
      profileForm(null, (slug) => { loadMine(); shown = slug; location.hash = `community=${slug}`; manage(slug, "chats"); }));
    box.replaceChildren(...[
      data.communities.length ? el("div", { class: "zone-grid" }, ...data.communities.map((c) => {
        const node = card(c);
        node.href = `#community=${c.slug}`;
        node.addEventListener("click", (e) => { e.preventDefault(); shown = c.slug; location.hash = `community=${c.slug}`; manage(c.slug); });
        node.querySelector(".zone-card-body").append(...[el("span", { class: "zone-pill", text: ROLE_NAMES[c.role] || c.role }), c.status === "hidden" ? el("span", { class: "zone-pill", text: "Hidden" }) : null].filter(Boolean));
        return node;
      })) : el("p", { class: "muted", text: "You're not part of any community yet." }),
      create].filter(Boolean));
  }

  async function start() {
    // Wait for the dashboard's own sign-in check to reveal the page.
    for (let i = 0; i < 100 && $("signed-in")?.hidden; i++) await new Promise((r) => setTimeout(r, 100));
    if ($("signed-in")?.hidden) return;
    await loadMine();
    followHash();
    window.addEventListener("hashchange", followHash);
  }
  let shown = null;
  function followHash() {
    const m = /^#community=([a-z0-9-]{3,32})$/.exec(location.hash);
    if (m && m[1] !== shown) { shown = m[1]; manage(m[1]); $("communities").scrollIntoView(); }
    else if (location.hash === "#communities") $("communities").scrollIntoView();
  }
  start();
})();
