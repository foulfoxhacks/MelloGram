// Channel and group tools: statistics (with charts), boosts, giveaways,
// welcome messages, channel stories and the news feed.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const Act = () => window.MelloGram.Actions;
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const $ = (id) => document.getElementById(id);

  // Supergroups and channels; basic groups have smaller negative ids.
  const isChannel = (c) => Number(c.id) < -1e12;
  const dark = () => document.documentElement.dataset.theme === "dark" || matchMedia("(prefers-color-scheme: dark)").matches;
  const num = (v) => {
    const a = Math.abs(v);
    if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
    if (a >= 1e4) return `${(v / 1e3).toFixed(a >= 1e5 ? 0 : 1)}K`;
    return Number.isInteger(v) ? v.toLocaleString() : v.toFixed(1);
  };
  const loading = () => h("p", { class: "mg-hint", text: "Loading…" });
  const errorText = (e) => h("p", { class: "mg-error", text: String(e?.message || e) });

  // ---- charts -------------------------------------------------------------------------

  const NS = "http://www.w3.org/2000/svg";
  const svg = (tag, attrs = {}) => { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };
  const PALETTE = ["#3497ed", "#f34c44", "#4bd964", "#f7a63b", "#9e6af8", "#3cc3d9", "#e05da0", "#8f9ba8"];
  const W = 600, H = 220, L = 44, R = 8, T = 10, B = 24;

  /** Draws a statistics chart. `onZoom(x)` loads one day in detail. */
  function renderChart(c, onZoom) {
    const box = h("div", { class: "mg-chart" });
    const canvas = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": c.title || "Chart" });
    const readout = h("div", { class: "mg-chart-readout mg-hint", "aria-live": "polite" });
    const legend = h("div", { class: "mg-chart-legend" });
    const hidden = new Set();
    let picked = null;
    const zoomBtn = h("button", { class: "mg-btn mg-small", hidden: true, onclick: () => picked != null && onZoom(c.x[picked]) });
    const n = Math.max(c.x.length, ...c.series.map((s) => s.values.length));
    const isTime = c.x.length > 0 && c.x[0] > 1e11;
    const span = isTime && c.x.length > 1 ? c.x[c.x.length - 1] - c.x[0] : 0;
    const xLabel = (i) => {
      const v = c.x[i];
      if (v == null) return String(i);
      if (!isTime) return String(v);
      const d = new Date(v);
      return span < 3 * 86400e3 ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    };
    const colorOf = (s, i) => s.color || PALETTE[i % PALETTE.length];
    const px = (i) => L + (n <= 1 ? 0 : (i / (n - 1)) * (W - L - R));

    function draw() {
      canvas.replaceChildren();
      const vis = c.series.map((s, i) => ({ s, i })).filter(({ s }) => !hidden.has(s.key));
      const bars = vis.some(({ s }) => s.kind === "bar");
      const stackedBars = bars && (c.stacked || vis.length > 1);
      const area = c.percentage || vis.some(({ s }) => s.kind === "area");
      let yMax = 1;
      if (c.percentage) yMax = 100;
      else if (stackedBars) for (let k = 0; k < n; k++) yMax = Math.max(yMax, vis.reduce((a, { s }) => a + (s.values[k] || 0), 0));
      else for (const { s } of vis) yMax = Math.max(yMax, ...s.values);
      // Line charts start at their lowest value, as in Telegram's apps; bars and areas at zero.
      const lines = !bars && !(c.percentage || (area && vis.length > 1));
      let yMin = 0;
      if (lines) yMin = Math.min(...vis.flatMap(({ s }) => s.values));
      if (lines && yMin === yMax) yMin = 0;
      const rangeOf = (s) => (c.y_scaled && lines ? [Math.min(...s.values), Math.max(1, ...s.values)] : [yMin, yMax]);
      const py = (v, [lo, hi] = [yMin, yMax]) => H - B - ((v - lo) / (hi - lo || 1)) * (H - B - T);
      const round = (v) => (Math.abs(v) >= 100 ? Math.round(v) : v);
      // Grid and labels.
      for (const f of [0, 0.5, 1]) {
        const v = yMin + f * (yMax - yMin);
        const y = py(v);
        canvas.append(svg("line", { x1: L, x2: W - R, y1: y, y2: y, class: "mg-chart-grid" }));
        const t = svg("text", { x: L - 4, y: y + 4, "text-anchor": "end", class: "mg-chart-axis" });
        t.textContent = c.percentage ? `${Math.round(f * 100)}%` : num(round(v));
        canvas.append(t);
      }
      for (const i of [0, Math.floor((n - 1) / 2), n - 1]) {
        if (i < 0) continue;
        const t = svg("text", { x: px(i), y: H - 6, "text-anchor": i === 0 ? "start" : i === n - 1 ? "end" : "middle", class: "mg-chart-axis" });
        t.textContent = xLabel(i);
        canvas.append(t);
      }
      if (c.percentage || (area && vis.length > 1)) {
        // Stacked areas, each index normalised to 100 % when asked.
        const base = new Array(n).fill(0);
        for (const { s, i } of vis) {
          const top = base.map((b, k) => {
            const total = c.percentage ? vis.reduce((a, x) => a + (x.s.values[k] || 0), 0) || 1 : 1;
            return b + ((s.values[k] || 0) / total) * (c.percentage ? 100 : 1);
          });
          const pts = top.map((v, k) => `${px(k)},${py(v)}`).concat(base.map((v, k) => `${px(k)},${py(v)}`).reverse());
          canvas.append(svg("polygon", { points: pts.join(" "), fill: colorOf(s, i), "fill-opacity": "0.8" }));
          top.forEach((v, k) => { base[k] = v; });
        }
      } else if (bars) {
        const bw = Math.max(1, (W - L - R) / Math.max(1, n) - 1);
        const base = new Array(n).fill(0);
        for (const { s, i } of vis) {
          for (let k = 0; k < n; k++) {
            const v = s.values[k] || 0;
            const y0 = stackedBars ? base[k] : 0;
            canvas.append(svg("rect", { x: px(k) - bw / 2, y: py(y0 + v), width: bw, height: Math.max(0, py(y0) - py(y0 + v)), fill: colorOf(s, i) }));
            if (stackedBars) base[k] += v;
          }
        }
      } else {
        for (const { s, i } of vis) {
          const range = rangeOf(s);
          let d = "";
          s.values.forEach((v, k) => {
            if (s.kind === "step" && k) d += `H${px(k)}V${py(v, range)}`;
            else d += `${k ? "L" : "M"}${px(k)},${py(v, range)}`;
          });
          canvas.append(svg("path", { d, fill: "none", stroke: colorOf(s, i), "stroke-width": 2, "stroke-linejoin": "round" }));
        }
      }
      const cursor = svg("line", { y1: T, y2: H - B, class: "mg-chart-cursor", visibility: "hidden" });
      const hit = svg("rect", { x: L, y: 0, width: W - L - R, height: H, fill: "transparent" });
      const at = (e) => {
        const r = canvas.getBoundingClientRect();
        const x = ((e.clientX - r.left) / r.width) * W;
        return Math.max(0, Math.min(n - 1, Math.round(((x - L) / (W - L - R)) * (n - 1))));
      };
      const point = (k) => {
        cursor.setAttribute("x1", px(k));
        cursor.setAttribute("x2", px(k));
        cursor.setAttribute("visibility", "visible");
        readout.textContent = `${xLabel(k)} — ${vis.map(({ s }) => `${s.name}: ${num(s.values[k] || 0)}`).join(" · ")}`;
        picked = k;
        zoomBtn.hidden = !(onZoom && isTime);
        zoomBtn.textContent = `Zoom into ${xLabel(k)}`;
      };
      hit.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") point(at(e)); });
      hit.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") cursor.setAttribute("visibility", "hidden"); });
      // A tap shows the values; zooming is then a button, since a touch has no hover.
      hit.addEventListener("pointerdown", (e) => { if (e.pointerType !== "mouse") point(at(e)); });
      if (onZoom && isTime) {
        hit.style.cursor = "zoom-in";
        hit.addEventListener("click", (e) => { if (!matchMedia("(hover: none)").matches) onZoom(c.x[at(e)]); });
      }
      canvas.append(cursor, hit);
    }

    legend.append(...c.series.map((s, i) => {
      const b = h("button", { class: "mg-chart-key", "aria-pressed": "true", title: "Show or hide" }, h("i", { class: "mg-chart-dot" }), s.name);
      b.firstChild.style.background = colorOf(s, i);
      b.addEventListener("click", () => {
        if (hidden.has(s.key)) hidden.delete(s.key);
        else if (hidden.size < c.series.length - 1) hidden.add(s.key);
        b.setAttribute("aria-pressed", String(!hidden.has(s.key)));
        draw();
      });
      return b;
    }));
    draw();
    const touch = matchMedia("(hover: none)").matches;
    readout.textContent = `${touch ? "Tap" : "Point at"} the chart for values${onZoom && isTime ? (touch ? ", then zoom into that day" : "; click a day to zoom in") : ""}.`;
    box.append(canvas, c.series.length > 1 ? legend : "", readout, onZoom && isTime && touch ? zoomBtn : "");
    return box;
  }

  /** A chart card that loads asynchronous graphs and handles zooming. */
  function graphCard(title, graph, dc) {
    const card = h("section", { class: "mg-chart-card" }, h("h4", { text: title }));
    const body = h("div");
    card.append(body);
    const show = (g, back) => {
      if (g.state === "ready") {
        const zoom = g.zoom_token ? async (x) => {
          body.replaceChildren(loading());
          try { show(await call("load_stats_graph", { token: g.zoom_token, x, dc }), () => show(graph)); } catch (e) { body.replaceChildren(errorText(e)); }
        } : null;
        body.replaceChildren(renderChart(g.chart, zoom), back ? h("button", { class: "mg-btn mg-small", text: "Zoom out", onclick: back }) : "");
      } else if (g.state === "async") {
        body.replaceChildren(loading());
        call("load_stats_graph", { token: g.token, x: null, dc }).then((loaded) => { graph = loaded; show(loaded); }, (e) => body.replaceChildren(errorText(e)));
      } else body.replaceChildren(h("p", { class: "mg-hint", text: g.error || "No data." }));
    };
    show(graph);
    return card;
  }

  // ---- statistics ----------------------------------------------------------------------

  function metricTile(m) {
    const delta = m.previous != null ? m.current - m.previous : null;
    const pctChange = delta != null && m.previous ? (delta / m.previous) * 100 : null;
    return h("div", { class: "mg-metric" },
      h("b", { text: m.percent ? `${m.current.toFixed(1)}%` : num(m.current) }),
      delta != null && delta !== 0 ? h("small", { class: delta > 0 ? "mg-up" : "mg-down", text: `${delta > 0 ? "+" : ""}${num(delta)}${pctChange != null ? ` (${pctChange.toFixed(1)}%)` : ""}` }) : "",
      h("div", { class: "mg-hint", text: m.label }));
  }

  async function statsDialog(chat) {
    const body = h("div", { class: "mg-stats" }, loading());
    UI.modal(`Statistics · ${chat.title}`, [body]);
    let s;
    try { s = await call("chat_stats", { chatId: chat.id, dark: dark() }); } catch (e) { return body.replaceChildren(errorText(e), h("p", { class: "mg-hint", text: "Telegram shows statistics to admins of channels and of groups with enough members." })); }
    const range = `${new Date(s.period[0] * 1000).toLocaleDateString()} – ${new Date(s.period[1] * 1000).toLocaleDateString()}`;
    const people = (title, list) => (list.length ? [h("h4", { text: title }), h("div", { class: "mg-list" }, ...list.map((t) => h("div", { class: "mg-list-item" }, App().avatar(t.person.name, t.person.id, t.person.photo), h("div", { class: "mg-list-main" }, h("b", { text: t.person.name }), h("div", { class: "mg-hint", text: t.detail })))))] : []);
    body.replaceChildren(
      h("p", { class: "mg-hint", text: range }),
      h("div", { class: "mg-metrics" }, ...s.metrics.filter((m) => m.current || m.previous).map(metricTile)),
      ...s.graphs.map((g) => graphCard(g.title, g.graph, s.dc)),
      ...(s.recent.length ? [h("h4", { text: "Recent posts" }), h("div", { class: "mg-list" }, ...s.recent.map((p) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("b", { text: p.kind === "story" ? `Story #${p.id}` : `Post #${p.id}` }), h("div", { class: "mg-hint", text: `👁 ${num(p.views)} · ↗ ${num(p.forwards)} · ❤ ${num(p.reactions)}` })),
        h("button", { class: "mg-btn mg-small", text: "Details", onclick: () => (p.kind === "story" ? storyStats(chat.id, p.id) : postStats(chat.id, p.id)) }),
        p.kind === "message" ? h("button", { class: "mg-btn mg-small", text: "Open", onclick: async () => { try { await App().openChatById(chat.id); await App().jumpFar(p.id); } catch (e) { fail(e); } } }) : "")))] : []),
      ...people("Top members", s.top_posters), ...people("Top admins", s.top_admins), ...people("Top inviters", s.top_inviters));
  }

  async function itemStats(title, load) {
    const body = h("div", { class: "mg-stats" }, loading());
    UI.modal(title, [body]);
    try {
      const s = await load();
      body.replaceChildren(h("p", { class: "mg-hint", text: `Shared publicly ${s.public_forwards.toLocaleString()} times` }), graphCard("Views", s.views, s.dc), graphCard("Reactions", s.reactions, s.dc));
    } catch (e) { body.replaceChildren(errorText(e)); }
  }
  const postStats = (chatId, messageId) => itemStats("Post statistics", () => call("message_stats", { chatId, messageId, dark: dark() }));
  const storyStats = (chatId, storyId) => itemStats("Story statistics", () => call("story_stats", { chatId, storyId, dark: dark() }));

  // ---- boosts --------------------------------------------------------------------------

  async function boostsDialog(chat) {
    const body = h("div", { class: "mg-boosts" }, loading());
    UI.modal(`Boosts · ${chat.title}`, [body]);
    const draw = async () => {
      const [st, mine] = await Promise.all([call("boost_status", { chatId: chat.id }), call("my_boosts").catch(() => [])]);
      const bar = h("div", { class: "mg-boost-bar" }, h("i"));
      bar.firstChild.style.width = `${Math.round(st.progress * 100)}%`;
      const free = mine.filter((b) => !b.chat || String(b.chat.id) !== String(chat.id));
      const now = Date.now() / 1000;
      const usable = free.filter((b) => !b.cooldown_until || b.cooldown_until <= now);
      const boosters = h("div", { class: "mg-list" });
      const gifts = h("input", { type: "checkbox" });
      const more = h("button", { class: "mg-btn mg-small", text: "Load more", hidden: true });
      let offset = "";
      const loadBoosters = async (reset) => {
        if (reset) { offset = ""; boosters.replaceChildren(loading()); }
        try {
          const r = await call("list_boosters", { chatId: chat.id, gifts: gifts.checked, offset });
          if (reset) boosters.replaceChildren(h("p", { class: "mg-hint", text: `${r.count.toLocaleString()} boosts` }));
          boosters.append(...r.boosters.map((b) => h("div", { class: "mg-list-item" },
            b.person ? App().avatar(b.person.name, b.person.id, b.person.photo) : h("span", { class: "mg-avatar", text: "🎁" }),
            h("div", { class: "mg-list-main" }, h("b", { text: b.person?.name || (b.unclaimed ? "Unclaimed prize" : "Gift") }),
              h("div", { class: "mg-hint", text: [b.multiplier > 1 ? `×${b.multiplier}` : "", b.giveaway ? "giveaway" : b.gift ? "gift" : "", `until ${new Date(b.expires * 1000).toLocaleDateString()}`].filter(Boolean).join(" · ") })))));
          offset = r.next_offset || "";
          more.hidden = !offset;
        } catch (e) { boosters.replaceChildren(h("p", { class: "mg-hint", text: `Only admins see who boosts. (${e})` })); }
      };
      gifts.addEventListener("change", () => loadBoosters(true));
      more.addEventListener("click", () => loadBoosters(false));
      body.replaceChildren(
        h("div", { class: "mg-metrics" },
          metricTile({ label: "Level", current: st.level }),
          metricTile({ label: "Boosts", current: st.boosts }),
          st.next_level_boosts != null ? metricTile({ label: "Needed for next level", current: Math.max(0, st.next_level_boosts - st.boosts) }) : "",
          st.premium_audience != null ? metricTile({ label: "Premium subscribers", current: st.premium_audience, percent: true }) : ""),
        bar,
        h("p", { class: "mg-hint", text: st.next_level_boosts != null ? `Level ${st.level} → ${st.level + 1}: ${st.boosts} of ${st.next_level_boosts} boosts.` : `Level ${st.level}. The highest level is reached.` }),
        h("div", { class: "mg-toolbar" },
          h("button", { class: "mg-btn", text: "Copy boost link", onclick: () => navigator.clipboard.writeText(st.url).then(() => UI.toast("Link copied", "success"), fail) }),
          h("button", { class: "mg-btn mg-primary", text: st.my_boost ? "Boost again" : "Boost", disabled: !usable.length, title: usable.length ? "" : "Boosting needs Telegram Premium and a free boost slot", onclick: async () => {
            const slot = usable[0];
            const moving = slot.chat ? `This moves your boost from ${slot.chat.name}. ` : "";
            if (!(await UI.confirm(`Boost ${chat.title}?`, `${moving}A boost lasts until ${new Date(slot.expires * 1000).toLocaleDateString()}.`, "Boost"))) return;
            try { await call("apply_boost", { chatId: chat.id, slots: [slot.slot] }); UI.toast("Boosted", "success"); draw().catch(fail); } catch (e) { fail(e); }
          } })),
        mine.length ? h("p", { class: "mg-hint", text: `Your boosts: ${mine.map((b) => (b.chat ? b.chat.name : "free")).join(", ")}${free.length > usable.length ? " (some are cooling down)" : ""}` }) : h("p", { class: "mg-hint", text: "Boosting needs Telegram Premium." }),
        st.prepaid_giveaways ? h("p", { class: "mg-hint", text: `${st.prepaid_giveaways} prepaid giveaway(s) waiting to be launched.` }) : "",
        h("h4", { text: "Boosters" }), h("label", { class: "mg-check" }, gifts, " Only gifted boosts"), boosters, more);
      loadBoosters(true);
    };
    draw().catch((e) => body.replaceChildren(errorText(e)));
  }

  // t.me/boost/… links open the boost page instead of a chat called "boost".
  const isBoostLink = (url) => /^(https?:\/\/)?(www\.)?(t\.me|telegram\.me)\/boost([/?]|$)|^tg:(\/\/)?boost\?/i.test(url);
  async function openBoostLink(url) {
    const chatId = await call("boost_link_chat", { link: url });
    const known = App().chats().find((c) => String(c.id) === String(chatId));
    const info = known || await call("chat_info", { chatId }).catch(() => ({}));
    boostsDialog({ id: chatId, title: info?.title || "Channel" });
  }
  window.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href]");
    if (!a || !isBoostLink(a.href)) return;
    e.preventDefault();
    e.stopPropagation();
    openBoostLink(a.href).catch(fail);
  }, true);

  // ---- giveaways -----------------------------------------------------------------------

  async function giveawayDialog(chatId, messageId) {
    const body = h("div", { class: "mg-giveaway" }, loading());
    UI.modal("Giveaway", [body]);
    let g;
    try { g = await call("giveaway_info", { chatId, messageId }); } catch (e) { return body.replaceChildren(errorText(e)); }
    if (!g) return body.replaceChildren(h("p", { class: "mg-hint", text: "This message isn't a giveaway." }));
    const prize = [g.stars ? `${g.stars.toLocaleString()} Stars` : "", g.months ? `Telegram Premium for ${g.months} month${g.months > 1 ? "s" : ""}` : "", g.prize || ""].filter(Boolean).join(" + ");
    const date = new Date(g.until * 1000).toLocaleString();
    const st = g.status;
    let statusText = "";
    if (st?.state === "active") {
      statusText = st.preparing_results ? "Winners are being chosen." :
        st.participating ? "You are taking part in this giveaway." :
        st.admin_of ? "You can't take part: you are an admin of a participating channel." :
        st.joined_too_early ? `You can't take part: you joined before ${new Date(st.joined_too_early * 1000).toLocaleDateString()}.` :
        st.disallowed_country ? `You can't take part from your country (${st.disallowed_country}).` :
        g.only_new_subscribers ? "Only people who join the channels after the giveaway started can take part." : "Join the channels below to take part.";
    } else if (st?.state === "finished") {
      statusText = st.refunded ? "This giveaway was cancelled and refunded." :
        st.winner ? `You won!${st.gift_code ? " Your gift code is in your chat with Telegram." : ""}${st.stars_prize ? ` ${st.stars_prize.toLocaleString()} Stars were added to your balance.` : ""}` :
        `You didn't win. ${st.winners_count} winner(s)${st.activated_count != null ? `, ${st.activated_count} used their prize` : ""}.`;
    }
    const person = (p) => h("button", { class: "mg-chip", text: p.name, onclick: () => Act().openPeer(p.id, p.name).catch(fail) });
    body.replaceChildren(
      h("h4", { text: g.kind === "results" ? "Winners selected" : "Giveaway prizes" }),
      h("p", { text: `${g.quantity} × ${prize || "prize"}` }),
      h("p", { class: "mg-hint", text: g.kind === "results" ? `Winners were chosen on ${date}.` : `Winners will be chosen on ${date}.` }),
      g.channels.length ? h("div", { class: "mg-toolbar" }, h("span", { class: "mg-hint", text: "Channels:" }), ...g.channels.map(person), g.additional_channels ? h("span", { class: "mg-hint", text: `and ${g.additional_channels} more` }) : "") : "",
      g.countries.length ? h("p", { class: "mg-hint", text: `Open to: ${g.countries.join(", ")}` }) : "",
      g.winners.length ? h("div", {}, h("h4", { text: "Winners" }), h("div", { class: "mg-toolbar" }, ...g.winners.map(person))) : (g.kind === "results" && !g.winners_visible ? h("p", { class: "mg-hint", text: "The winners' names are not public." }) : ""),
      g.unclaimed ? h("p", { class: "mg-hint", text: `${g.unclaimed} prize(s) went unclaimed.` }) : "",
      statusText ? h("p", { class: "mg-giveaway-status", text: statusText }) : "");
  }

  // ---- welcome messages ------------------------------------------------------------------

  async function welcomeDialog(chat) {
    // Like Telegram's apps: only admins (with the "welcome messages" right) manage them.
    const info = await call("chat_info", { chatId: chat.id }).catch(() => null);
    if (info && !info.admin && !info.creator) return UI.toast("Only admins can set welcome messages.", "info");
    const list = h("div", { class: "mg-list" }, loading());
    const draw = async () => {
      const msgs = await call("welcome_messages", { chatId: chat.id });
      list.replaceChildren(...msgs.map((m) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("div", { class: "mg-welcome-text", text: m.text || (m.has_media ? "[media]" : "") }), h("div", { class: "mg-hint", text: new Date(m.date * 1000).toLocaleString() })),
        h("button", { class: "mg-btn mg-small", text: "Edit", onclick: () => Act().form("Edit welcome message", [["text", "Message", { rows: 5, max: 4096, value: Act().toMarkup ? Act().toMarkup(m.text, m.entities) : m.text }]], "Save", async (v) => { await call("edit_welcome_message", { chatId: chat.id, id: m.id, text: v.text }); draw().catch(fail); }) }),
        h("button", { class: "mg-btn mg-small mg-danger", text: "Delete", onclick: async () => {
          if (!(await UI.confirm("Delete this welcome message?", "New members will no longer see it.", "Delete"))) return;
          try { await call("delete_welcome_message", { chatId: chat.id, id: m.id }); draw().catch(fail); } catch (e) { fail(e); }
        } }))));
      if (!msgs.length) list.append(h("p", { class: "mg-hint", text: "No welcome messages yet." }));
      clear.hidden = !msgs.length;
    };
    const clear = h("button", { class: "mg-btn mg-danger", text: "Delete all", hidden: true, onclick: async () => {
      if (!(await UI.confirm("Delete all welcome messages?", "New members will no longer see any of them. This can't be undone.", "Delete all"))) return;
      try { await call("delete_welcome_message", { chatId: chat.id, id: null }); draw().catch(fail); } catch (e) { fail(e); }
    } });
    UI.modal(`Welcome messages · ${chat.title}`, [
      h("p", { class: "mg-hint", text: `Shown privately to everyone who ${chat.kind === "channel" ? "subscribes to the channel" : "joins the group"}. Only they see it, and only once.` }),
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Add message", onclick: () => Act().form("New welcome message", [["text", "Message", { rows: 5, max: 4096 }]], "Add", async (v) => { await call("add_welcome_message", { chatId: chat.id, text: v.text }); draw().catch(fail); }) }), clear),
      list]);
    draw().catch((e) => list.replaceChildren(errorText(e)));
  }

  // ---- news feed ---------------------------------------------------------------------------

  const EXCLUDE_KEY = "mg-feed-exclude";
  const excluded = () => { try { return JSON.parse(localStorage.getItem(EXCLUDE_KEY) || "[]").map(Number).filter(Number.isFinite); } catch { return []; } };
  const setExcluded = (ids) => localStorage.setItem(EXCLUDE_KEY, JSON.stringify([...new Set(ids)].slice(0, 1000)));

  function postCard(p, recommended) {
    const m = p.message;
    const media = m.media?.kind && m.media.kind !== "web-page" ? `[${m.media.kind}] ` : "";
    const text = `${media}${m.text || ""}`;
    return h("article", { class: "mg-feed-post" },
      h("header", { class: "mg-feed-head" }, App().avatar(p.channel.name, p.channel.id, p.channel.photo),
        h("div", { class: "mg-list-main" }, h("b", { text: p.channel.name }), h("div", { class: "mg-hint", text: [new Date(m.date * 1000).toLocaleString(), m.views != null ? `👁 ${num(m.views)}` : "", recommended ? "recommended" : ""].filter(Boolean).join(" · ") })),
        recommended ? "" : h("button", { class: "mg-icon-btn", title: "Hide this channel from the feed", text: "⊘", onclick: (e) => { setExcluded([...excluded(), Number(p.channel.id)]); e.target.closest(".mg-feed-post").remove(); UI.toast(`${p.channel.name} is hidden from the feed`, "info"); } })),
      h("p", { class: "mg-feed-text", text: text.length > 700 ? `${text.slice(0, 700)}…` : text }),
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-small", text: "Open", onclick: async () => {
        try {
          if (App().chats().some((c) => String(c.id) === String(p.channel.id))) await App().openChatById(p.channel.id);
          else await Act().openPeer(p.channel.id, p.channel.name);
          await App().jumpFar(m.id);
          document.querySelector(".mg-feed")?.closest(".mg-overlay")?.remove();
        } catch (e) { fail(e); }
      } })));
  }

  async function feedDialog() {
    const body = h("div", { class: "mg-feed" }, loading());
    const reload = async () => {
      body.replaceChildren(loading());
      try {
        const f = await call("news_feed", { exclude: excluded(), maxChannels: 25, perChannel: 4 });
        const hiddenCount = excluded().length;
        body.replaceChildren(
          ...(f.posts.length ? f.posts.map((p) => postCard(p, false)) : [h("p", { class: "mg-hint", text: "No recent posts from your channels." })]),
          ...(f.recommended.length || f.recommended_channels.length ? [h("h4", { text: "Recommended channels" }),
            h("div", { class: "mg-toolbar mg-feed-recs" }, ...f.recommended_channels.map((c) => h("button", { class: "mg-chip", text: c.name, onclick: () => Act().openPeer(c.id, c.name).catch(fail) }))),
            ...f.recommended.map((p) => postCard(p, true))] : []),
          hiddenCount ? h("p", { class: "mg-hint" }, `${hiddenCount} channel(s) hidden from the feed. `, h("button", { class: "mg-btn mg-small", text: "Show all again", onclick: () => { setExcluded([]); reload(); } })) : "");
      } catch (e) { body.replaceChildren(errorText(e)); }
    };
    UI.modal("News feed", [h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-small", text: "Refresh", onclick: reload }), h("span", { class: "mg-hint", text: "Latest posts from your channels, newest first, plus channels Telegram recommends." })), body]);
    reload();
  }

  const feedButton = h("button", { class: "mg-icon-btn", id: "open-feed", title: "News feed", text: "📰", onclick: feedDialog });
  $("header-buttons")?.append(feedButton);

  // ---- channel stories ------------------------------------------------------------------------

  function storiesMenu(chat) {
    const S = window.MelloGram.Stories;
    const r = document.getElementById("chat-title")?.getBoundingClientRect() || { left: 40, bottom: 80 };
    // Opened from another menu's click: wait until that click has finished.
    setTimeout(() => UI.contextMenu(r.left, r.bottom, [
      { label: "View current stories", onClick: () => S.openPeer(chat.id).catch(fail) },
      { label: "Post a story as this chat…", onClick: () => S.post(chat.id) },
      { label: "Story archive and albums…", onClick: () => S.manage(chat.id, `Stories · ${chat.title}`) },
    ]), 0);
  }

  // ---- hooks ---------------------------------------------------------------------------------

  Hooks.chatActions.set("ch-stats", { label: "Statistics…", when: (c) => isChannel(c), onClick: (c) => statsDialog(c) });
  Hooks.chatActions.set("ch-boosts", { label: "Boosts…", when: (c) => isChannel(c), onClick: (c) => boostsDialog(c) });
  Hooks.chatActions.set("ch-welcome", { label: "Welcome messages…", when: (c) => c.kind !== "user", onClick: (c) => welcomeDialog(c) });
  Hooks.chatActions.set("ch-stories", { label: "Stories…", when: (c) => isChannel(c), onClick: (c) => storiesMenu(c) });
  Hooks.chatActions.set("ch-similar", { label: "Similar channels…", when: (c) => c.kind === "channel", onClick: async (c) => {
    try {
      const list = await call("channel_recommendations", { chatId: c.id });
      UI.modal(`Similar to ${c.title}`, [list.length ? h("div", { class: "mg-toolbar mg-feed-recs" }, ...list.map((p) => h("button", { class: "mg-chip", text: p.name, onclick: () => Act().openPeer(p.id, p.name).catch(fail) }))) : h("p", { class: "mg-hint", text: "Telegram has no recommendations for this channel." })]);
    } catch (e) { fail(e); }
  } });

  const inChannel = () => { const c = App().currentChat(); return c && c.kind === "channel" && isChannel(c); };
  Hooks.messageActions.set("ch-post-stats", { label: "Post statistics", when: (m) => !m.deleted && m.views != null && inChannel(), onClick: (m) => postStats(m.chat_id, m.id) });
  const GIVEAWAY = "telegram/giveaway"; // set by the backend on giveaway messages
  Hooks.messageActions.set("ch-giveaway", { label: "Giveaway details", when: (m) => !m.deleted && m.media?.mime === GIVEAWAY, onClick: (m) => giveawayDialog(m.chat_id, m.id) });
  // Giveaway messages get a card, as in Telegram's apps, instead of "not supported".
  Hooks.messageRender.add((m, el) => {
    if (m.media?.mime !== GIVEAWAY) return;
    const card = h("button", { class: "mg-giveaway-card", onclick: () => giveawayDialog(m.chat_id, m.id) },
      h("span", { class: "mg-giveaway-icon", text: "🎁" }), h("b", { text: m.media.title || "Giveaway" }), h("small", { class: "mg-hint", text: "Tap for details" }));
    const slot = el.querySelector(".mg-media");
    if (slot) slot.replaceWith(card); else el.querySelector(".mg-text")?.before(card);
  });

  window.MelloGram.Channels = { statsDialog, boostsDialog, welcomeDialog, giveawayDialog, feedDialog, postStats, storyStats, renderChart, openBoostLink };
})();
