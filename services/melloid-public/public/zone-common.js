"use strict";
// Shared by the MelloZone pages: element builder, API calls, card rendering.
window.Zone = (() => {
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    node.append(...children.flat().filter((c) => c != null && c !== false));
    return node;
  }
  async function api(url, options = {}) {
    const init = { credentials: "same-origin", ...options };
    if (init.body && typeof init.body !== "string") { init.body = JSON.stringify(init.body); init.headers = { "content-type": "application/json", ...(init.headers || {}) }; }
    const res = await fetch(url, init);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const err = new Error(body.error || `Request failed (${res.status})`); err.status = res.status; throw err; }
    return body;
  }
  const LABELS = { gaming: "Gaming", technology: "Technology", development: "Development", art: "Art", music: "Music", education: "Education", science: "Science", news: "News", sports: "Sports", anime: "Anime", languages: "Languages", business: "Business", lifestyle: "Lifestyle", support: "Support", other: "Other" };
  const initials = (name) => (name || "?").split(/\s+/).map((w) => [...w][0] || "").join("").slice(0, 2).toUpperCase();
  function icon(c, size = 56) {
    if (c.icon_url) return el("img", { class: "zone-icon", src: c.icon_url, alt: "", width: size, height: size, loading: "lazy", referrerpolicy: "no-referrer" });
    return el("span", { class: "zone-icon zone-initials", text: initials(c.name), "aria-hidden": "true" });
  }
  function card(c) {
    return el("a", { class: "zone-card", href: `/c/${c.slug}` },
      icon(c),
      el("div", { class: "zone-card-body" },
        el("strong", { text: c.name }),
        c.featured ? el("span", { class: "zone-pill", text: "Featured" }) : null,
        el("p", { text: c.description || "No description yet." }),
        el("div", { class: "zone-tags" }, ...c.categories.map((k) => el("span", { class: "zone-tag", text: LABELS[k] || k })), ...c.tags.slice(0, 4).map((t) => el("span", { class: "zone-tag zone-hash", text: `#${t}` })))));
  }
  return { el, api, card, icon, LABELS };
})();
