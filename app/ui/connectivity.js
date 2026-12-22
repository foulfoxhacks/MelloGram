// Connectivity, matching Telegram's own apps:
//  • Settings → Proxy: a list of SOCKS5 (with user/password), HTTP, MTProto
//    (plain, dd and ee fake-TLS secrets) and WEB proxies; add by hand or from
//    tg://proxy, tg://socks, t.me/proxy, t.me/socks and t.me/webproxy links;
//    latency checks, auto-switch to the fastest working proxy, "Use proxy for
//    calls" and sharing (link or QR code).
//  • Clicking a proxy link anywhere in the app asks to add and connect it.
//  • The sponsored channel an MTProxy owner sets (help.getPromoData) is pinned
//    at the top of the chat list with a "Proxy sponsor" label while that proxy
//    is in use, as Telegram's terms for proxies require; it cannot be hidden.
//    A public service announcement from the same call can be hidden.
//  • Connection status ("Waiting for network…", "Connecting…", "Connecting to
//    proxy…", "Updating…") above the chat list and in the phone app bar.
//  • Settings → Data & Network: data saver and automatic download per
//    network type (Wi-Fi / mobile), following the system's Save-Data hint.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const App = () => window.MelloGram.App;
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const sw = (...a) => window.MelloGram.SettingsKit.sw(...a);
  const changed = () => window.dispatchEvent(new Event("mg:proxy-changed"));

  const KIND_LABEL = { socks5: "SOCKS5", http: "HTTP", mtproto: "MTProto", web: "WEB" };
  const MODE_LABEL = { plain: "", dd: "random padding (dd)", faketls: "fake TLS (ee)" };

  function describe(p) {
    const bits = [KIND_LABEL[p.kind] || p.kind];
    if (p.mode && MODE_LABEL[p.mode]) bits.push(MODE_LABEL[p.mode]);
    if (p.tls_domain) bits.push(`looks like ${p.tls_domain}`);
    if (p.username) bits.push(`user ${p.username}`);
    return bits.join(" · ");
  }

  /** Telegram's wording for a proxy's state. */
  function statusText(p, s) {
    if (!p.connectable) return "Not supported yet";
    if (p.active && s.enabled) return p.health?.ok === false ? "Connecting…" : "Connected";
    const hl = p.health;
    if (!hl) return "Not checked";
    if (hl.ok) return `Available (ping: ${hl.latency_ms} ms)`;
    return `Unavailable${hl.error ? ` — ${hl.error}` : ""}`;
  }

  // ---- applying a change ------------------------------------------------------------

  /** After a select/toggle: the relay applies it at once, except the very
   *  first switch from a direct connection, which needs one reconnect. */
  async function applied(result, quiet) {
    changed();
    refreshPromo(true);
    poll(0);
    if (!result?.reconnect_needed) return;
    if (!quiet && !(await UI.confirm("Reconnect now?", "MelloGram has to reconnect once to start using a proxy. The window reloads afterwards.", "Reconnect"))) return;
    UI.toast("Reconnecting…", "info");
    try { await call("proxy_reconnect"); location.reload(); } catch (e) { fail(e); }
  }

  // ---- add / edit form ----------------------------------------------------------------

  function editor(existing, onSaved) {
    const kind = h("select", {}, ...Object.entries(KIND_LABEL).map(([v, l]) => h("option", { value: v, text: l, selected: existing?.kind === v })));
    const host = h("input", { type: "text", value: existing?.host || "", placeholder: "proxy.example.com or 203.0.113.7", spellcheck: false, autocomplete: "off" });
    const port = h("input", { type: "number", min: 1, max: 65535, value: existing?.port || "", placeholder: "1080" });
    const user = h("input", { type: "text", value: existing?.username || "", placeholder: "optional", spellcheck: false, autocomplete: "off" });
    const secret = h("input", { type: "password", value: "", spellcheck: false, autocomplete: "new-password",
      placeholder: existing?.has_secret ? "unchanged (saved, sealed)" : "" });
    const link = h("input", { type: "text", value: "", placeholder: "tg://proxy?… · https://t.me/socks?… · socks5://user:pass@host:port", spellcheck: false, autocomplete: "off" });
    const err = h("p", { class: "mg-error", hidden: true });
    const note = h("p", { class: "mg-hint" });
    const userRow = h("div", { class: "mg-field" }, h("label", { text: "Username" }), user);
    const portRow = h("div", { class: "mg-field" }, h("label", { text: "Port" }), port);
    const secretLabel = h("label");
    const sync = () => {
      const k = kind.value;
      userRow.hidden = !(k === "socks5" || k === "http");
      portRow.hidden = k === "web";
      secretLabel.textContent = k === "mtproto" || k === "web" ? "Secret" : "Password";
      secret.placeholder = existing?.has_secret ? "unchanged (saved, sealed)" : (k === "mtproto" ? "hex (32 digits, dd…, ee…) or base64" : k === "web" ? "secret from the WEB proxy link" : "optional");
      note.textContent = {
        socks5: "SOCKS5, optionally with a username and password. Tor, SSH tunnels and most VPN apps offer a local SOCKS5 port.",
        http: "An HTTP proxy that supports CONNECT, optionally with a username and password.",
        mtproto: "Telegram's own proxy protocol. A secret starting with dd adds random padding; one starting with ee disguises the traffic as TLS to the website it names. The proxy's owner may show you a sponsored channel.",
        web: "WEB proxies (Telegram Desktop 7.1) carry Telegram through a website on HTTPS port 443. MelloGram can save and share them, but cannot connect through them yet: that needs a bridge webview MelloGram does not have. They are skipped when choosing a route.",
      }[k];
    };
    kind.addEventListener("change", sync);
    sync();
    const save = h("button", { class: "mg-btn mg-primary", text: existing ? "Save" : "Add proxy" });
    let close;
    save.addEventListener("click", async () => {
      err.hidden = true;
      save.disabled = true;
      const proxy = link.value.trim()
        ? { link: link.value.trim() }
        : { kind: kind.value, host: host.value.trim(), port: kind.value === "web" ? 443 : Number(port.value) || 0, username: user.value.trim() || null, secret: secret.value || null };
      try {
        const id = await call("proxy_save", { id: existing?.id || null, proxy });
        close();
        onSaved?.(id);
      } catch (e) { err.textContent = String(e); err.hidden = false; } finally { save.disabled = false; }
    });
    close = UI.modal(existing ? "Edit proxy" : "Add proxy", [
      existing ? null : h("div", { class: "mg-field" }, h("label", { text: "Paste a proxy link" }), link,
        h("div", { class: "mg-hint", text: "Or fill in the fields below." })),
      h("div", { class: "mg-field" }, h("label", { text: "Type" }), kind),
      h("div", { class: "mg-field" }, h("label", { text: "Server" }), host),
      portRow, userRow,
      h("div", { class: "mg-field" }, secretLabel, secret),
      note, err,
      h("div", { class: "mg-toolbar" }, save),
    ].filter(Boolean));
  }

  // ---- sharing ----------------------------------------------------------------------------

  function qrCanvas(text) {
    const canvas = h("canvas", { class: "mg-proxy-qr", role: "img", "aria-label": "Proxy link QR code" });
    if (typeof qrcode !== "function") return null;
    const code = qrcode(0, "M");
    code.addData(text);
    code.make();
    const n = code.getModuleCount(), scale = 5, pad = 4;
    canvas.width = canvas.height = (n + pad * 2) * scale;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#111";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (code.isDark(r, c)) ctx.fillRect((c + pad) * scale, (r + pad) * scale, scale, scale);
    return canvas;
  }

  async function share(p) {
    if (p.has_secret && !(await UI.confirm("Share this proxy?", "The link contains the proxy's secret or password. Anyone you give it to can use the proxy.", "Show link"))) return;
    let link;
    try { link = await call("proxy_share_link", { id: p.id }); } catch (e) { return fail(e); }
    UI.modal("Share proxy", [
      h("input", { type: "text", value: link, readonly: true, class: "mg-proxy-link", onfocus: (e) => e.target.select() }),
      qrCanvas(link),
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Copy link", onclick: () => navigator.clipboard.writeText(link).then(() => UI.toast("Link copied", "success"), fail) })),
    ].filter(Boolean));
  }

  // ---- Settings → Proxy -------------------------------------------------------------------

  async function proxyPage() {
    const root = h("div", { class: "mg-proxy-page" });
    const draw = async () => {
      let s;
      try { s = await call("proxy_settings"); } catch (e) { root.replaceChildren(h("p", { class: "mg-error", text: String(e) })); return; }
      const list = h("div", { class: "mg-list mg-proxy-list" }, ...(s.proxies.length ? s.proxies.map((p) => {
        const on = s.enabled && s.selected === p.id;
        const state = statusText({ ...p, active: p.active || (on && s.live && !p.health) }, s);
        return h("div", { class: `mg-list-item mg-proxy-item${on ? " mg-current" : ""}${p.connectable ? "" : " mg-proxy-unsupported"}`, "data-proxy-id": p.id },
          h("input", { type: "radio", name: "mg-proxy-pick", checked: on, disabled: !p.connectable, "aria-label": `Use ${p.address}`,
            onchange: async () => { try { await applied(await call("proxy_select", { id: p.id })); } catch (e) { fail(e); } draw(); } }),
          h("div", { class: "mg-list-main" },
            h("b", { text: p.address }),
            h("div", { class: "mg-hint", text: describe(p) }),
            h("div", { class: `mg-proxy-state ${p.health?.ok ? "mg-ok" : p.health ? "mg-bad" : ""}`, text: state })),
          h("div", { class: "mg-proxy-actions" },
            h("button", { class: "mg-icon-btn", title: "Check", "aria-label": "Check this proxy", text: "⟳", onclick: () => check(p.id) }),
            h("button", { class: "mg-icon-btn", title: "Share", "aria-label": "Share this proxy", text: "⤴", onclick: () => share(p) }),
            h("button", { class: "mg-icon-btn", title: "Edit", "aria-label": "Edit this proxy", text: "✎", onclick: () => editor(p, draw) }),
            h("button", { class: "mg-icon-btn mg-danger", title: "Delete", "aria-label": "Delete this proxy", text: "✕", onclick: async () => {
              if (!(await UI.confirm("Delete proxy?", `${p.address} and its saved secret are removed from this device.`, "Delete"))) return;
              try { await applied(await call("proxy_remove", { id: p.id }).then((r) => ({ reconnect_needed: r })), true); } catch (e) { fail(e); }
              draw();
            } })));
      }) : [h("p", { class: "mg-hint", text: "No proxies yet. Add one, or open a proxy link (t.me/proxy, t.me/socks) from any chat." })]));
      const check = async (id) => {
        root.querySelector(".mg-proxy-checking")?.removeAttribute("hidden");
        try { await call("proxy_check", { id: id || null }); } catch (e) { fail(e); }
        draw();
      };
      const row = (label, hint, checked, key, disabled) => h("div", { class: "mg-field-row" },
        h("div", {}, h("label", { text: label }), hint ? h("div", { class: "mg-hint", text: hint }) : null),
        sw(checked, async (v) => {
          try { await applied(await call("proxy_set_options", { options: { [key]: v } })); } catch (e) { fail(e); }
          draw();
        }, disabled));
      root.replaceChildren(...[
        h("h2", { text: "Proxy" }),
        row("Use proxy", s.enabled ? (s.live ? "Telegram traffic goes through the selected proxy." : "Saved — reconnect to start using it.") : "Off: MelloGram connects to Telegram directly.", s.enabled, "enabled", !s.proxies.length),
        h("div", { class: "mg-toolbar" },
          h("button", { class: "mg-btn mg-primary", text: "Add proxy", onclick: () => editor(null, async (id) => {
            if (await UI.confirm("Use this proxy now?", "Select it and connect through it.", "Use proxy")) { try { await applied(await call("proxy_select", { id })); } catch (e) { fail(e); } }
            draw();
          }) }),
          s.proxies.length ? h("button", { class: "mg-btn", text: "Check all", onclick: () => check(null) }) : null,
          h("span", { class: "mg-hint mg-proxy-checking", hidden: true, text: "Checking…" })),
        list,
        h("h3", { text: "Options" }),
        row("Auto-switch to the fastest proxy", "When the current proxy stops working, MelloGram moves to the working proxy with the lowest ping, and back once it recovers.", s.auto_switch, "auto_switch"),
        row("Use proxy for calls", "Calls go only through Telegram's relay servers, so the other side never sees your address. (Call audio and video cannot travel through a SOCKS5 or MTProto proxy; this is the closest a WebRTC call can get.)", s.use_for_calls, "use_for_calls"),
        h("p", { class: "mg-hint", text: "MTProto proxies may show a sponsored channel at the top of your chat list. The proxy's owner chooses it; the proxy does not see your messages, which stay encrypted between you and Telegram." }),
        s.legacy_proxy ? h("p", { class: "mg-hint", text: `The SOCKS5 proxy from Network & Tunnels (${s.legacy_proxy}) is used while “Use proxy” here is off.` }) : null,
        h("p", { class: "mg-hint", text: s.obfuscated_transport ? "The obfuscated transport (Network & Tunnels) also applies to SOCKS5 and HTTP proxies. MTProto proxies always obfuscate." : "Obfuscated transport is off (Network & Tunnels). MTProto proxies obfuscate anyway." }),
      ].filter(Boolean));
    };
    await draw();
    return [root];
  }

  // ---- proxy links (tg://proxy, t.me/proxy, t.me/socks, t.me/webproxy) ----------------------

  const PROXY_LINK = /^(?:tg:(?:\/\/)?(?:proxy|socks|webproxy)\?|(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/(?:proxy|socks|webproxy)\?)/i;
  const isProxyLink = (url) => PROXY_LINK.test(String(url || "").trim());

  /** Telegram's "Proxy server" confirmation, then add + connect. */
  async function openProxyLink(url) {
    let p;
    try { p = await call("proxy_parse_link", { link: url }); } catch (e) { return UI.toast(`This proxy link is not valid: ${e}`, "error"); }
    let close;
    const connect = h("button", { class: "mg-btn mg-primary", text: p.connectable ? "Connect proxy" : "Save proxy" });
    connect.addEventListener("click", async () => {
      connect.disabled = true;
      try {
        const id = await call("proxy_save", { id: null, proxy: { link: url } });
        close();
        if (p.connectable) await applied(await call("proxy_select", { id }));
        else UI.toast("Saved. MelloGram cannot connect through WEB proxies yet.", "info");
        UI.toast(p.connectable ? "Proxy enabled" : "Proxy saved", "success");
      } catch (e) { fail(e); connect.disabled = false; }
    });
    const rows = [["Server", p.host], ["Port", String(p.port)], ["Type", describe(p)]];
    if (p.kind === "mtproto" || p.kind === "web") rows.push(["Secret", p.has_secret ? "included (hidden)" : "—"]);
    else if (p.has_secret) rows.push(["Password", "included (hidden)"]);
    close = UI.modal("Proxy server", [
      h("div", { class: "mg-proxy-details" }, ...rows.map(([k, v]) => h("div", { class: "mg-info-row" }, h("span", { class: "mg-muted", text: k }), h("span", { text: v })))),
      h("p", { class: "mg-hint", text: p.connectable
        ? "Only connect to proxies you trust. The proxy sees your IP address and when you use Telegram, but not your messages. An MTProto proxy's owner may show you a sponsored channel."
        : "WEB proxies can be saved and shared, but MelloGram cannot connect through them yet." }),
      h("div", { class: "mg-toolbar" }, connect, h("button", { class: "mg-btn", text: "Cancel", onclick: () => close() })),
    ]);
  }

  // Capture on window: runs before the generic Telegram-link handler, which
  // would otherwise try to open a chat called "proxy".
  window.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href]");
    if (!a || !isProxyLink(a.href)) return;
    e.preventDefault();
    e.stopPropagation();
    openProxyLink(a.href);
  }, true);

  // ---- connection status ----------------------------------------------------------------

  const statusEl = h("div", { class: "mg-conn-status", role: "status", "aria-live": "polite", hidden: true });
  const shield = h("button", { class: "mg-icon-btn mg-proxy-shield", hidden: true, title: "Proxy settings", "aria-label": "Proxy settings", text: "🛡",
    onclick: () => window.MelloGram.Settings.open("proxy") });
  const head = document.querySelector(".mg-sidebar-head");
  head?.append(shield);
  head?.after(statusEl);

  let last = { state: "connected" };
  let updating = false;
  let connectingSince = 0;
  let lastAutoCheck = 0;
  let proxyOn = false;
  let timer = null;

  function network() {
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    // `type` (Android WebView) says wifi/cellular/ethernet; desktop webviews
    // only report effectiveType, where 2g/3g count as a slow mobile network.
    const type = c?.type && c.type !== "unknown" ? c.type : (/^(slow-2g|2g|3g)$/.test(c?.effectiveType || "") ? c.effectiveType : (c?.effectiveType ? "wifi" : "unknown"));
    return { type, effective: c?.effectiveType || null, saveData: !!c?.saveData, online: navigator.onLine !== false };
  }
  const NET_LABEL = { wifi: "Wi-Fi", ethernet: "Ethernet", cellular: "Mobile data", "slow-2g": "Mobile data (2G)", "2g": "Mobile data (2G)", "3g": "Mobile data (3G)", wimax: "WiMAX", bluetooth: "Bluetooth", none: "No network", unknown: "Unknown network" };

  function paint() {
    const net = network();
    let text = "";
    if (!net.online) text = "Waiting for network…";
    else if (last.state !== "connected") text = last.proxy ? "Connecting to proxy…" : "Connecting…";
    else if (updating) text = "Updating…";
    statusEl.textContent = text;
    statusEl.hidden = !text;
    statusEl.dataset.state = !net.online ? "offline" : last.state !== "connected" ? "connecting" : updating ? "updating" : "connected";
    shield.hidden = !proxyOn;
    shield.classList.toggle("mg-proxy-shield-off", last.state !== "connected");
    shield.title = proxyOn ? (last.proxy ? `Proxy: ${last.proxy.address} (${KIND_LABEL[last.proxy.kind]})` : "Proxy settings") : "Proxy settings";
    // Phone layout: Telegram puts the status in place of the app title.
    const title = document.querySelector(".mg-ph-title");
    if (title) {
      if (text) { if (!title.dataset.mgTitle) title.dataset.mgTitle = title.textContent; title.textContent = text; }
      else if (title.dataset.mgTitle) { title.textContent = title.dataset.mgTitle; delete title.dataset.mgTitle; }
    }
  }

  async function tick() {
    timer = null;
    let st;
    try { st = await call("connection_status"); } catch { st = null; }
    if (st) {
      const was = last.state;
      last = st;
      if (st.state === "connecting") {
        connectingSince ||= Date.now();
        // Auto-switch: fresh latency numbers let the relay pick the fastest
        // working proxy on its next attempt. At most once a minute.
        if (proxyOn && autoSwitch && Date.now() - connectingSince > 8000 && Date.now() - lastAutoCheck > 60000) {
          lastAutoCheck = Date.now();
          call("proxy_check", { id: null }).catch(() => {});
        }
      } else connectingSince = 0;
      // Back from a reconnect: Telegram shows "Updating…" while catching up.
      if (was !== "connected" && st.state === "connected" && App()?.me()) {
        updating = true;
        paint();
        Promise.resolve(App().refreshChats()).finally(() => { updating = false; paint(); });
      }
    }
    paint();
    downloadProfile(); // Media & Storage or the network may have changed
    poll(last.state === "connected" && navigator.onLine !== false ? 10000 : 2000);
  }
  function poll(ms) { clearTimeout(timer); timer = setTimeout(tick, ms); }
  window.addEventListener("online", () => poll(0));
  window.addEventListener("offline", () => { paint(); poll(2000); });
  navigator.connection?.addEventListener?.("change", () => { paint(); downloadProfile(); });

  let autoSwitch = false;
  async function loadProxyState() {
    try {
      const s = await call("proxy_settings");
      proxyOn = !!(s.enabled && s.proxies.length) || !!s.legacy_proxy;
      autoSwitch = !!s.auto_switch;
    } catch { proxyOn = false; }
    paint();
  }
  window.addEventListener("mg:proxy-changed", loadProxyState);

  // ---- sponsored channel / PSA (help.getPromoData) ------------------------------------------

  let promo = null;
  let promoTimer = null;
  async function refreshPromo(force) {
    clearTimeout(promoTimer);
    if (!App()?.me()) return;
    try {
      if (force) await new Promise((r) => setTimeout(r, 1500)); // let the relay switch first
      promo = await call("proxy_promo");
    } catch { promo = null; }
    App()?.renderChats();
    // Ask again when Telegram says the answer expires (at least a minute).
    const wait = promo?.expires ? Math.max(60, promo.expires - Math.floor(Date.now() / 1000)) : 3600;
    promoTimer = setTimeout(() => refreshPromo(false), Math.min(wait, 3600) * 1000);
  }

  const promoLabel = (p) => (p.proxy ? "Proxy sponsor" : p.psa_type ? `PSA · ${p.psa_type}` : "PSA");
  Hooks.chatsRendered.add(() => {
    const list = document.getElementById("chat-list");
    list?.querySelector(".mg-promo-item:not([data-chat-id])")?.remove();
    if (!list || !promo?.chat_id || (!promo.proxy && !promo.psa_type)) return;
    let el = list.querySelector(`.mg-chat-item[data-chat-id="${promo.chat_id}"]`);
    if (!el) {
      // Not subscribed (the usual case): a row of its own, like Telegram.
      const title = promo.title || (promo.username ? `@${promo.username}` : "Sponsored channel");
      el = h("li", { class: "mg-chat-item mg-promo-item", "data-promo": "1",
        onclick: () => App().openPeer({ id: promo.chat_id, title, username: promo.username, kind: "channel" }).catch(fail),
        oncontextmenu: (e) => { e.preventDefault(); promoMenu(e); } },
      App().avatar(title, promo.chat_id, null),
      h("div", { class: "mg-chat-meta" },
        h("div", { class: "mg-chat-top" }, h("span", { class: "mg-chat-name", text: title })),
        h("div", { class: "mg-chat-last", text: promo.psa_message || (promo.username ? `@${promo.username}` : "") })));
    } else {
      el.classList.add("mg-promo-item");
      el.addEventListener("contextmenu", (e) => { if (!promo.proxy) { e.preventDefault(); e.stopPropagation(); promoMenu(e); } }, { capture: true, once: true });
    }
    el.querySelector(".mg-promo-label")?.remove();
    el.querySelector(".mg-chat-top")?.append(h("span", { class: "mg-promo-label", text: promoLabel(promo), title: promo.proxy ? "Shown by the proxy you use. Turn the proxy off to remove it." : "A public service announcement from Telegram." }));
    list.prepend(el);
  });

  function promoMenu(e) {
    const items = [{ label: "Open", onClick: () => App().openPeer({ id: promo.chat_id, title: promo.title || "Channel", username: promo.username, kind: "channel" }).catch(fail) }];
    if (promo.proxy) items.push({ label: "Proxy settings", onClick: () => window.MelloGram.Settings.open("proxy") });
    else items.push({ label: "Hide this announcement", onClick: async () => { try { await call("proxy_hide_promo", { chatId: promo.chat_id }); promo = null; App().renderChats(); } catch (err) { fail(err); } } });
    UI.contextMenu(e.clientX, e.clientY, items);
  }

  // The chat header of the sponsored channel says why it is there.
  Hooks.chatOpen.add((chat) => {
    document.getElementById("mg-promo-banner")?.remove();
    if (!promo?.chat_id || String(chat.id) !== String(promo.chat_id) || !promo.proxy) return;
    document.getElementById("messages")?.before(h("div", { class: "mg-promo-banner", id: "mg-promo-banner" },
      "This channel is shown by your proxy's owner. ", h("button", { class: "mg-link-btn", text: "Proxy settings", onclick: () => window.MelloGram.Settings.open("proxy") })));
  });

  // ---- Settings → Data & Network ----------------------------------------------------------

  let limitMb = null; // auto-download limit for the current network, MB
  let prefs = null;
  async function downloadProfile() {
    const net = network();
    try {
      prefs = await call("get_data_prefs");
      limitMb = await call("auto_download_limit", { network: net.type, saveData: net.saveData });
    } catch { limitMb = null; }
  }

  async function dataPage() {
    const p = await call("get_data_prefs");
    const net = network();
    const save = async () => { try { await call("set_data_prefs", { prefs: p }); await downloadProfile(); await window.MelloGram.Media?.reloadSettings?.(); App()?.rerenderMessages(); } catch (e) { fail(e); } };
    const row = (label, hint, key) => h("div", { class: "mg-field-row" }, h("div", {}, h("label", { text: label }), hint ? h("div", { class: "mg-hint", text: hint }) : null), sw(!!p[key], (v) => { p[key] = v; save(); }));
    const mb = (key, label) => h("div", { class: "mg-field" }, h("label", { text: label }),
      h("input", { type: "number", min: 0, max: 200, value: p[key], onchange: (e) => { p[key] = Math.max(0, Math.min(200, Number(e.target.value) || 0)); save(); } }));
    let st = null;
    try { st = await call("connection_status"); } catch { /* offline */ }
    return [
      h("h2", { text: "Data & Network" }),
      h("div", { class: "mg-info-row" }, h("span", { class: "mg-muted", text: "Network" }), h("span", { text: `${NET_LABEL[net.type] || net.type}${net.effective && net.type !== net.effective ? ` (${net.effective.toUpperCase()})` : ""}${net.saveData ? " · system data saver on" : ""}` })),
      h("div", { class: "mg-info-row" }, h("span", { class: "mg-muted", text: "Telegram" }), h("span", { text: !net.online ? "Waiting for network" : st?.state === "connected" ? `Connected${st.proxy ? ` via ${KIND_LABEL[st.proxy.kind]} proxy ${st.proxy.address}` : ""}` : st?.state === "connecting" ? "Connecting…" : "Not connected" })),
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn", text: "Proxy settings", onclick: () => window.MelloGram.Settings.show("proxy") })),
      h("h3", { text: "Data saver" }),
      row("Data saver", "Nothing downloads or plays by itself on any network; tap media to load it.", "data_saver"),
      row("Follow the system data saver", "Also turns automatic downloads off while the system asks apps to reduce data use (Android Data Saver, metered connections).", "follow_system_saver"),
      h("h3", { text: "Automatic download" }),
      h("p", { class: "mg-hint", text: "Photos, stickers and GIFs up to this size load by themselves as you scroll. Videos and files always wait for a tap. 0 = never." }),
      mb("wifi_mb", "On Wi-Fi and Ethernet (MB)"),
      mb("cellular_mb", "On mobile data (MB)"),
      row("Autoplay GIFs and video stickers on mobile data", "Off: they wait for a tap on mobile data.", "autoplay_on_cellular"),
    ];
  }

  /** For media.js: the auto-download limit for the current network. */
  const autoDownloadMb = (fallback) => (limitMb == null ? fallback : limitMb);
  /** For media.js: may GIFs and video stickers autoplay on this network? */
  function autoplayOk() {
    if (!prefs) return true;
    const net = network();
    if (prefs.data_saver || (prefs.follow_system_saver && net.saveData)) return false;
    const mobile = /^(cellular|slow-2g|2g|3g)$/.test(net.type);
    return !mobile || !!prefs.autoplay_on_cellular;
  }

  // ---- settings pages, start-up --------------------------------------------------------------

  const S = window.MelloGram.Settings;
  S?.addPage?.("proxy", { group: "Security", label: "Proxy", render: proxyPage }, "network");
  S?.addPage?.("datanet", { group: "System", label: "Data & Network", render: dataPage }, "media");

  Hooks.ready.add(() => { loadProxyState(); refreshPromo(false); downloadProfile(); poll(1000); });
  downloadProfile();

  window.MelloGram.Connectivity = { isProxyLink, openProxyLink, autoDownloadMb, autoplayOk, network, status: () => ({ ...last, updating }), refreshPromo, promo: () => promo };
})();
