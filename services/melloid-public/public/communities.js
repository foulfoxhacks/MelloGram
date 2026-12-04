"use strict";
(() => {
  const { el, api, card, LABELS } = window.Zone;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let category = params.get("category") || "";
  let offset = 0;

  function syncUrl() {
    const p = new URLSearchParams();
    const q = $("q").value.trim();
    if (q) p.set("q", q);
    if (category) p.set("category", category);
    if ($("sort").value !== "featured") p.set("sort", $("sort").value);
    history.replaceState(null, "", p.toString() ? `?${p}` : location.pathname);
  }
  function paintCats(all) {
    $("cats").replaceChildren(...["", ...all].map((k) => el("button", {
      type: "button", class: `zone-cat${k === category ? " active" : ""}`, "aria-pressed": String(k === category), text: k ? LABELS[k] || k : "All",
      onclick: () => { category = k; load(true); },
    })));
  }
  async function load(reset) {
    if (reset) offset = 0;
    syncUrl();
    const raw = $("q").value.trim();
    const p = new URLSearchParams({ sort: $("sort").value, offset: String(offset), limit: "24" });
    // "#tag" searches the tag; anything else searches text.
    if (raw.startsWith("#")) p.set("tag", raw.slice(1)); else if (raw) p.set("q", raw);
    if (category) p.set("category", category);
    $("status").textContent = "Loading…";
    try {
      const data = await api(`/api/v1/communities?${p}`);
      paintCats(data.categories);
      if (reset) $("grid").replaceChildren();
      $("grid").append(...data.communities.map(card));
      offset += data.communities.length;
      $("more").hidden = !data.more;
      $("status").textContent = $("grid").childElementCount ? "" : (raw || category ? "No communities match that yet." : "No communities yet. Be the first — create one from your dashboard.");
    } catch (e) {
      $("status").textContent = e.message;
    }
  }
  async function recommended() {
    try {
      const data = await api("/api/v1/me/communities/recommended");
      if (!data.communities.length) return;
      $("recommended-grid").replaceChildren(...data.communities.slice(0, 6).map(card));
      $("recommended").hidden = false;
    } catch { /* signed out: nothing to suggest */ }
  }
  $("q").value = params.get("q") || (params.get("tag") ? `#${params.get("tag")}` : "");
  if (params.get("sort")) $("sort").value = params.get("sort");
  let timer = 0;
  $("q").addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => load(true), 250); });
  $("search").addEventListener("submit", (e) => { e.preventDefault(); load(true); });
  $("sort").addEventListener("change", () => load(true));
  $("more").addEventListener("click", () => load(false));
  load(true);
  recommended();
})();
