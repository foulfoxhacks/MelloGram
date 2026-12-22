// Bots beyond commands: mini apps (Telegram WebApps), games, login buttons,
// the bot menu button, attachment-menu bots, HTML widgets and "only you can
// see this" (ephemeral) bot messages. Backend: app/src-tauri/src/bots.rs.
//
// Mini app pages are untrusted. On desktop they run in their own window with
// no access to MelloGram (see bots.rs); their events arrive here as
// `mg://miniapp`. On Android (and in the browser preview) they run in a
// sandboxed <iframe> and speak the official iframe protocol over
// postMessage. Either way, everything that reaches outside the page is
// decided here, and anything sensitive asks the user first.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const Actions = () => window.MelloGram.Actions;
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const button = (text, onclick, cls = "") => h("button", { class: `mg-btn ${cls}`.trim(), text, onclick });
  const isTelegramLink = (url) => /^(https?:\/\/(www\.)?(t\.me|telegram\.me|telegram\.dog)\/|tg:)/i.test(url || "");
  const openExternal = (url) => { if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener"); };

  // ---- theme ----------------------------------------------------------------------

  const probe = document.createElement("span");
  /** Any CSS colour → #rrggbb (null when transparent or unreadable). */
  function hex(color) {
    if (!color) return null;
    probe.style.color = "";
    probe.style.color = color;
    if (!probe.style.color) return null;
    document.body.append(probe);
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(getComputedStyle(probe).color);
    probe.remove();
    if (!m || (m[4] != null && Number(m[4]) === 0)) return null;
    return `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
  }

  /** MelloGram's colours as Telegram theme parameters. */
  function themeParams() {
    const css = getComputedStyle(document.body);
    const v = (name) => hex(css.getPropertyValue(name).trim());
    const t = {
      bg_color: v("--mg-bg"),
      secondary_bg_color: v("--mg-bg-2"),
      section_bg_color: v("--mg-surface"),
      header_bg_color: v("--mg-bg-2"),
      bottom_bar_bg_color: v("--mg-bg-2"),
      text_color: v("--mg-text"),
      hint_color: v("--mg-muted"),
      subtitle_text_color: v("--mg-muted"),
      section_header_text_color: v("--mg-accent"),
      link_color: v("--mg-accent"),
      accent_text_color: v("--mg-accent"),
      button_color: v("--mg-accent"),
      button_text_color: v("--mg-accent-text"),
      section_separator_color: v("--mg-border"),
      destructive_text_color: v("--mg-danger"),
    };
    return Object.fromEntries(Object.entries(t).filter(([, c]) => c));
  }

  // ---- open mini apps -------------------------------------------------------------------

  const apps = new Map(); // session id -> app
  const knownBot = (id) => App()?.chats().find((c) => String(c.id) === String(id));
  const botName = (id, fallback = "Mini app") => knownBot(id)?.title || fallback;

  /** The first time a bot's mini app opens, say what it is (like the official apps). */
  async function firstLaunchOk(botId, name) {
    let ok = [];
    try { ok = JSON.parse(localStorage.getItem("mg-miniapps-ok") || "[]"); } catch { /* reset */ }
    if (ok.includes(String(botId))) return true;
    const yes = await UI.confirm(`Open ${name}?`, `${name} is a mini app made by the bot's owner, not by MelloGram or Telegram. It runs in its own sandboxed window and can see your name, username, language and profile photo.`, "Open");
    if (yes) localStorage.setItem("mg-miniapps-ok", JSON.stringify([...ok, String(botId)].slice(-200)));
    return yes;
  }

  async function open(request, title, extra = {}) {
    if (request.kind !== "game" && !(await firstLaunchOk(request.botId, title))) return null;
    const opened = await call("open_mini_app", { request, theme: JSON.stringify(themeParams()), title });
    const s = { ...opened, ...extra, title, confirmClose: false };
    apps.set(s.id, s);
    // requestWebView queries expire unless they are prolonged every minute.
    if (s.keep_alive) {
      s.timer = setInterval(async () => {
        try { if (!(await call("mini_app_prolong", { id: s.id }))) clearInterval(s.timer); } catch { clearInterval(s.timer); }
      }, 60_000);
    }
    if (s.mode === "frame") mountFrame(s);
    return s;
  }

  function forget(s) {
    clearInterval(s.timer);
    apps.delete(s.id);
    s.overlay?.remove();
    s.pill?.remove();
  }

  async function close(s, force = false) {
    if (!apps.has(s.id)) return;
    if (s.confirmClose && !force && !(await UI.confirm(`Close ${s.title}?`, "Changes that you made may not be saved.", "Close anyway"))) {
      if (s.mode === "window") call("mini_app_focus", { id: s.id }).catch(() => {});
      return;
    }
    forget(s);
    await call("mini_app_close", { id: s.id }).catch(() => {});
  }

  function deliver(s, eventType, eventData = null) {
    if (!apps.has(s.id)) return;
    if (s.mode === "frame") {
      try { s.frame.contentWindow.postMessage(JSON.stringify({ eventType, eventData }), "*"); } catch { /* gone */ }
    } else {
      call("mini_app_deliver", { id: s.id, event: eventType, data: eventData }).catch(() => {});
    }
  }

  const focusBack = (s) => { if (s.mode === "window") call("mini_app_focus", { id: s.id }).catch(() => {}); };

  // ---- the Android / preview frame ------------------------------------------------------

  function mountFrame(s) {
    const frame = h("iframe", {
      class: "mg-miniapp-frame",
      src: s.url,
      // Its own origin (storage, cookies) but no top navigation, no IPC.
      sandbox: "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox",
      allow: "clipboard-write",
      referrerpolicy: "no-referrer",
      title: s.title,
    });
    const back = h("button", { class: "mg-icon-btn", text: "‹", title: "Back", hidden: true, onclick: () => deliver(s, "back_button_pressed") });
    const settings = h("button", { class: "mg-icon-btn", text: "⋯", title: "Settings", hidden: true, onclick: () => deliver(s, "settings_button_pressed") });
    const minimize = h("button", { class: "mg-icon-btn", text: "▾", title: "Minimize", onclick: () => minimizeFrame(s) });
    const main = h("button", { class: "mg-btn mg-primary", hidden: true, onclick: () => deliver(s, "main_button_pressed") });
    const secondary = h("button", { class: "mg-btn", hidden: true, onclick: () => deliver(s, "secondary_button_pressed") });
    const bar = h("div", { class: "mg-miniapp-bar", hidden: true }, secondary, main);
    const head = h("div", { class: "mg-miniapp-head" },
      h("button", { class: "mg-icon-btn", text: "✕", title: "Close", onclick: () => close(s) }), back,
      h("b", { class: "mg-miniapp-title", text: s.title }), settings, minimize);
    s.overlay = h("div", { class: "mg-miniapp-overlay", role: "dialog", "aria-label": s.title }, head, frame, bar);
    Object.assign(s, { frame, ui: { back, settings, main, secondary, bar } });
    document.body.append(s.overlay);
  }

  function minimizeFrame(s) {
    s.overlay.hidden = true;
    s.pill = h("button", { class: "mg-miniapp-pill", text: `▴ ${s.title}`, onclick: () => { s.overlay.hidden = false; s.pill.remove(); s.pill = null; } });
    document.body.append(s.pill);
  }

  function paintButton(el, b) {
    const on = !!(b && b.is_visible && b.text);
    el.hidden = !on;
    if (!on) return;
    el.textContent = b.is_progress_visible ? "…" : String(b.text).slice(0, 64);
    el.disabled = b.is_active === false;
    el.style.background = /^#[0-9a-f]{6}$/i.test(b.color || "") ? b.color : "";
    el.style.color = /^#[0-9a-f]{6}$/i.test(b.text_color || "") ? b.text_color : "";
  }

  function viewport(s) {
    const r = s.frame.getBoundingClientRect();
    deliver(s, "viewport_changed", { height: Math.round(r.height), width: Math.round(r.width), is_expanded: true, is_state_stable: true });
    deliver(s, "safe_area_changed", { top: 0, bottom: 0, left: 0, right: 0 });
    deliver(s, "content_safe_area_changed", { top: 0, bottom: 0, left: 0, right: 0 });
  }
  addEventListener("resize", () => { for (const s of apps.values()) if (s.frame) viewport(s); });

  /** A bot popup, drawn by MelloGram (the page cannot fake or restyle it). */
  function popup(s, p) {
    if (s.popupOpen) return;
    s.popupOpen = true;
    const buttons = Array.isArray(p?.buttons) && p.buttons.length ? p.buttons.slice(0, 3) : [{ id: "", type: "close" }];
    const labels = { ok: "OK", close: "Close", cancel: "Cancel" };
    let closeModal;
    const done = (id) => { if (!s.popupOpen) return; s.popupOpen = false; closeModal(); deliver(s, "popup_closed", id == null ? {} : { button_id: String(id).slice(0, 64) }); };
    closeModal = UI.modal(String(p?.title || s.title).slice(0, 64), [
      h("p", { class: "mg-hint", text: `${s.title} says:` }),
      h("p", { class: "mg-miniapp-popup-text", text: String(p?.message || "").slice(0, 256) }),
      h("div", { class: "mg-toolbar" }, ...buttons.map((b) => button(labels[b.type] || String(b.text || "").slice(0, 64), () => done(b.id ?? ""), b.type === "destructive" ? "mg-danger" : (b.type === "ok" || b.type === "default" ? "mg-primary" : "")))),
    ]);
    // Closed with ✕ or Escape: no button.
    const overlay = document.querySelector(".mg-overlay:last-of-type");
    new MutationObserver((_, o) => { if (!overlay?.isConnected) { o.disconnect(); if (s.popupOpen) { s.popupOpen = false; deliver(s, "popup_closed", {}); } } }).observe(document.body, { childList: true });
  }

  // Replies for features MelloGram does not offer, so apps never wait forever.
  const UNSUPPORTED = {
    web_app_biometry_get_info: ["biometry_info_received", { available: false }],
    web_app_biometry_request_access: ["biometry_info_received", { available: false }],
    web_app_biometry_request_auth: ["biometry_auth_requested", { status: "failed" }],
    web_app_check_home_screen: ["home_screen_checked", { status: "unsupported" }],
    web_app_request_emoji_status_access: ["emoji_status_access_requested", { status: "cancelled" }],
    web_app_set_emoji_status: ["emoji_status_failed", { error: "UNSUPPORTED" }],
    web_app_start_accelerometer: ["accelerometer_failed", { error: "UNSUPPORTED" }],
    web_app_start_gyroscope: ["gyroscope_failed", { error: "UNSUPPORTED" }],
    web_app_start_device_orientation: ["device_orientation_failed", { error: "UNSUPPORTED" }],
    web_app_check_location: ["location_checked", { available: false }],
    web_app_request_location: ["location_requested", { available: false }],
    web_app_request_file_download: ["file_download_requested", { status: "cancelled" }],
    web_app_send_prepared_message: ["prepared_message_failed", { error: "UNSUPPORTED" }],
    web_app_open_scan_qr_popup: ["scan_qr_popup_closed", {}],
  };

  /** Events only the frame sends (in a window, the bridge draws these itself). */
  function frameEvent(s, type, data) {
    const ui = s.ui;
    switch (type) {
      case "iframe_ready": return deliver(s, "theme_changed", { theme_params: themeParams() });
      case "web_app_request_theme": return deliver(s, "theme_changed", { theme_params: themeParams() });
      case "web_app_request_viewport": case "web_app_request_safe_area": case "web_app_request_content_safe_area": return viewport(s);
      case "web_app_setup_main_button": paintButton(ui.main, data); break;
      case "web_app_setup_secondary_button": paintButton(ui.secondary, data); break;
      case "web_app_setup_back_button": ui.back.hidden = !data?.is_visible; return;
      case "web_app_setup_settings_button": ui.settings.hidden = !data?.is_visible; return;
      case "web_app_open_popup": return popup(s, data);
      default:
        if (UNSUPPORTED[type]) { const [ev, payload] = UNSUPPORTED[type]; deliver(s, ev, { req_id: data?.req_id, ...payload }); }
        return; // haptics, colours, swipe and orientation settings: nothing to do
    }
    ui.bar.hidden = ui.main.hidden && ui.secondary.hidden;
    viewport(s);
  }

  /** What the page asks of MelloGram. `gesture`: right after a tap in the app. */
  async function hostEvent(s, type, data, gesture) {
    data = data && typeof data === "object" ? data : {};
    switch (type) {
      case "web_app_ready": case "web_app_expand": case "game_loaded": case "game_over": return;
      case "web_app_close": return close(s, true);
      case "web_app_setup_closing_behavior":
        s.confirmClose = !!data.need_confirmation;
        if (s.mode === "window") call("mini_app_confirm_close", { id: s.id, on: s.confirmClose }).catch(() => {});
        return;
      case "web_app_data_send": {
        if (!s.can_send_data) return;
        await call("mini_app_send_data", { id: s.id, data: String(data.data ?? "") }).catch(fail);
        return forget(s);
      }
      case "web_app_open_link":
        if (gesture) openExternal(String(data.url || ""));
        return;
      case "web_app_open_tg_link": {
        const path = String(data.path_full || "");
        if (!path.startsWith("/")) return;
        if (s.mode === "frame") minimizeFrame(s);
        return Actions()?.openLink(`https://t.me${path}`).catch(fail);
      }
      case "web_app_open_invoice": return invoice(s, String(data.slug || ""));
      case "web_app_request_phone": {
        const ok = await UI.confirm("Share your phone number?", `${s.title} wants your phone number. MelloGram will send your contact card to the bot in its chat.`, "Share my number");
        focusBack(s);
        if (!ok) return deliver(s, "phone_requested", { status: "cancelled" });
        try { await call("mini_app_share_phone", { id: s.id }); deliver(s, "phone_requested", { status: "sent" }); } catch (e) { fail(e); deliver(s, "phone_requested", { status: "cancelled" }); }
        return;
      }
      case "web_app_request_write_access": {
        let allowed = await call("mini_app_can_write", { id: s.id }).catch(() => false);
        if (!allowed && await UI.confirm("Allow messages?", `${s.title} would like to send you messages in its chat.`, "Allow")) {
          allowed = await call("mini_app_allow_write", { id: s.id }).then(() => true, (e) => { fail(e); return false; });
        }
        focusBack(s);
        return deliver(s, "write_access_requested", { status: allowed ? "allowed" : "cancelled" });
      }
      case "web_app_read_text_from_clipboard": {
        const reqId = data.req_id;
        let text = null;
        if (gesture) text = await navigator.clipboard?.readText?.().catch(() => null) ?? null;
        return deliver(s, "clipboard_text_received", text == null ? { req_id: reqId } : { req_id: reqId, data: text });
      }
      case "web_app_invoke_custom_method": {
        const reqId = data.req_id;
        try {
          const result = await call("mini_app_custom_method", { id: s.id, method: String(data.method || ""), params: data.params ?? {} });
          deliver(s, "custom_method_invoked", { req_id: reqId, result });
        } catch (e) { deliver(s, "custom_method_invoked", { req_id: reqId, error: String(e?.message || e) }); }
        return;
      }
      case "web_app_switch_inline_query": {
        const username = knownBot(s.bot_id)?.username || (await call("bot_apps", { botId: s.bot_id }).catch(() => ({}))).username;
        if (!username) return;
        const types = Array.isArray(data.chat_types) ? data.chat_types : [];
        const target = types.length ? null : (knownBot(s.chat_id) || { id: s.chat_id });
        await close(s, true);
        if (target) await App().openPeer(target).catch(() => {});
        else UI.toast("Pick a chat, then send the inline query from its message box", "info");
        const el = document.getElementById("composer");
        el.value = `@${username} ${String(data.query || "").slice(0, 256)}`;
        el.focus();
        return el.dispatchEvent(new Event("input"));
      }
      case "web_app_request_fullscreen": case "web_app_exit_fullscreen": {
        const on = type === "web_app_request_fullscreen";
        if (s.mode === "frame") return on ? deliver(s, "fullscreen_changed", { is_fullscreen: true }) : deliver(s, "fullscreen_failed", { error: "UNSUPPORTED" });
        try { deliver(s, "fullscreen_changed", { is_fullscreen: await call("mini_app_fullscreen", { id: s.id, on }) }); } catch { deliver(s, "fullscreen_failed", { error: "UNSUPPORTED" }); }
        return;
      }
      case "share_score": case "share_game": {
        const forward = Hooks.messageActions.get("parity-forward");
        if (s.message && forward) { if (s.mode === "window") await close(s, true); return forward.onClick(s.message); }
        return UI.toast("Use Forward on the game message to share it", "info");
      }
      default: return undefined;
    }
  }

  /** Invoices are handled by the payments module when it is present. */
  async function invoice(s, slug) {
    const money = window.MelloMoney;
    if (!slug && s) return;
    if (money?.openInvoice) {
      try {
        // openInvoice(slugOrInvoice) resolves to the outcome ("paid",
        // "cancelled", "failed", "pending") or an object carrying it.
        const r = await money.openInvoice(slug);
        const status = typeof r === "string" ? r : (r?.status || "cancelled");
        if (s) deliver(s, "invoice_closed", { slug, status });
      } catch (e) { fail(e); if (s) deliver(s, "invoice_closed", { slug, status: "failed" }); }
      return;
    }
    UI.toast("Payments aren't available in this version of MelloGram yet. Pay in an official Telegram app.", "info");
    if (s) deliver(s, "invoice_closed", { slug, status: "failed" });
  }

  // Desktop windows: events relayed by bots.rs.
  Bridge.listen("mg://miniapp", async (ev) => {
    const s = apps.get(ev?.id);
    if (!s) return;
    if (ev.event === "closed") return forget(s);
    if (ev.event === "close_requested") return close(s);
    // The bridge only forwards links and clipboard reads made right after a tap.
    await hostEvent(s, ev.event, ev.data, true);
  });

  // Frames: the official iframe protocol.
  addEventListener("message", (e) => {
    const s = [...apps.values()].find((a) => a.frame && e.source === a.frame.contentWindow);
    if (!s || typeof e.data !== "string" || e.data.length > 65536) return;
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (!msg || typeof msg.eventType !== "string") return;
    let data = msg.eventData;
    if (typeof data === "string") { try { data = JSON.parse(data); } catch { data = {}; } }
    const gesture = navigator.userActivation ? navigator.userActivation.isActive : true;
    if (HOST.has(msg.eventType)) hostEvent(s, msg.eventType, data, gesture).catch(fail);
    else frameEvent(s, msg.eventType, data);
  });
  const HOST = new Set(["web_app_close", "web_app_data_send", "web_app_open_link", "web_app_open_tg_link", "web_app_open_invoice", "web_app_request_phone", "web_app_request_write_access", "web_app_read_text_from_clipboard", "web_app_invoke_custom_method", "web_app_switch_inline_query", "web_app_setup_closing_behavior", "web_app_request_fullscreen", "web_app_exit_fullscreen", "web_app_ready", "web_app_expand", "share_score", "share_game", "game_over", "game_loaded"]);

  // ---- buttons under messages -----------------------------------------------------------

  const botOf = (m) => (m.chat_id > 0 ? m.chat_id : m.sender_id);

  /** Login buttons: Telegram either asks, logs in, or says to open the link. */
  async function urlAuth(m, b, row, column) {
    const at = { chatId: m.chat_id, messageId: m.id, row, column };
    const r = await call("request_url_auth", at);
    if (r.status === "accepted") return r.url && openExternal(r.url);
    if (r.status === "default") {
      if (await UI.confirm("Open this link?", r.url, "Open")) openExternal(r.url);
      return;
    }
    const write = h("input", { type: "checkbox", checked: true });
    const phone = h("input", { type: "checkbox" });
    let code = null;
    const codes = r.match_codes?.length ? h("div", { class: "mg-urlauth-codes" }, ...r.match_codes.map((c) => h("button", { class: "mg-btn", text: c, onclick: (e) => {
      code = c;
      for (const x of e.currentTarget.parentNode.children) x.classList.toggle("mg-primary", x === e.currentTarget);
    } }))) : null;
    const where = [r.browser, r.platform, r.ip, r.region].filter(Boolean).join(" · ");
    const name = r.verified_app_name || r.domain;
    await new Promise((resolve) => {
      let closeModal;
      const finish = async (yes) => {
        closeModal();
        resolve();
        if (!yes) { call("decline_url_auth", at).catch(() => {}); return; }
        if (codes && !code) return UI.toast("Pick the code the website shows", "info");
        try {
          const a = await call("accept_url_auth", { ...at, writeAllowed: !!(r.request_write_access && write.checked), sharePhone: !!(r.request_phone_number && phone.checked), matchCode: code });
          if (a.status === "accepted" && a.url) openExternal(a.url);
          else if (a.status === "default") openExternal(a.url);
          else UI.toast(`Logged in to ${r.domain}`, "success");
        } catch (e) { fail(e); }
      };
      closeModal = UI.modal(`Log in to ${name}`, [
        h("p", { text: `${r.domain} wants to log you in with your Telegram account, using ${r.bot_name}${r.bot_username ? ` (@${r.bot_username})` : ""}. The site will receive your name, username and profile photo.` }),
        where ? h("p", { class: "mg-hint", text: `Request from ${where}` }) : "",
        codes ? h("p", { class: "mg-hint", text: "Tap the code the website shows:" }) : "", codes || "",
        r.request_write_access ? h("label", { class: "mg-check" }, write, ` Allow ${r.bot_name} to send me messages`) : "",
        r.request_phone_number ? h("label", { class: "mg-check" }, phone, " Share my phone number with the site") : "",
        h("div", { class: "mg-toolbar" }, button("Log in", () => finish(true), "mg-primary"), button("Cancel", () => finish(false))),
      ]);
    });
  }

  /** Returns true when the button was handled here (actions.js does the rest). */
  async function press(m, b, row, column) {
    if (m.bot_extra?.ephemeral) { await pressEphemeral(m, b, row, column); return true; }
    switch (b.kind) {
      case "web-app":
        await open({ kind: "button", chatId: m.chat_id, messageId: m.id, row, column, botId: botOf(m) }, m.sender_name || botName(botOf(m)));
        return true;
      case "game":
        await open({ kind: "game", chatId: m.chat_id, messageId: m.id, row, column, botId: botOf(m) }, m.bot_extra?.game?.title || "Game", { message: m });
        return true;
      case "url-auth": await urlAuth(m, b, row, column); return true;
      case "buy": {
        const money = window.MelloMoney;
        if (money?.openInvoice) await money.openInvoice({ chat_id: m.chat_id, message_id: m.id });
        else UI.toast("Payments aren't available in this version of MelloGram yet. Pay in an official Telegram app.", "info");
        return true;
      }
      default: return false;
    }
  }

  /** Keyboard `web_app` buttons open a simple web view that may send data back. */
  async function openKeyboard(chat, url, text) {
    await open({ kind: "keyboard", botId: chat.id, url, buttonText: text }, chat.title).catch(fail);
  }

  // ---- links -----------------------------------------------------------------------------

  /** Mini app links. True when handled. */
  async function openLink(url) {
    if (!isTelegramLink(url) || !/startapp|startattach|appname|t\.me\/\w+\/\w+/i.test(url)) return false;
    const t = await call("resolve_app_link", { link: url });
    if (!t) return false;
    const l = t.link;
    const here = App().currentChat();
    const name = botName(t.bot_id, `@${l.bot}`);
    if (l.kind === "named") {
      const info = await call("bot_app_info", { botId: t.bot_id, shortName: l.app });
      let write = false;
      if (info.inactive || info.request_write_access) {
        const box = h("input", { type: "checkbox", checked: true });
        const yes = await new Promise((resolve) => {
          let closeModal;
          const done = (v) => { closeModal(); resolve(v); };
          closeModal = UI.modal(info.title, [
            h("p", { text: info.description || `${info.title} is a mini app by @${l.bot}.` }),
            info.request_write_access ? h("label", { class: "mg-check" }, box, ` Allow @${l.bot} to send me messages`) : "",
            h("div", { class: "mg-toolbar" }, button("Open", () => done(true), "mg-primary"), button("Cancel", () => done(false))),
          ]);
        });
        if (!yes) return true;
        write = info.request_write_access && box.checked;
        remember(t.bot_id);
      }
      await open({ kind: "named", chatId: here?.id ?? t.bot_id, botId: t.bot_id, shortName: l.app, start: l.start, writeAllowed: write }, info.title);
    } else if (l.kind === "main") {
      await open({ kind: "main", chatId: t.bot_id, botId: t.bot_id, start: l.start }, name);
    } else {
      const bots = await attachBots(true);
      let bot = bots.find((x) => x.bot_id === t.bot_id);
      if (!bot) {
        const apps_ = await call("bot_apps", { botId: t.bot_id }).catch(() => null);
        if (!apps_?.attach_menu) { UI.toast(`@${l.bot} can't be added to the attachment menu`, "info"); return true; }
        if (!(await UI.confirm(`Add ${name} to the attachment menu?`, `${name} will appear in the attachment menu of your chats and may send you messages.`, "Add"))) return true;
        await call("toggle_attach_menu", { botId: t.bot_id, enabled: true, writeAllowed: true });
        remember(t.bot_id);
        bot = (await attachBots(true)).find((x) => x.bot_id === t.bot_id);
      }
      const chatId = here && bot && allowedIn(bot, here) ? here.id : t.bot_id;
      await open({ kind: "attach", chatId, botId: t.bot_id, start: l.start }, bot?.name || name);
    }
    return true;
  }

  function remember(botId) {
    let ok = [];
    try { ok = JSON.parse(localStorage.getItem("mg-miniapps-ok") || "[]"); } catch { /* reset */ }
    if (!ok.includes(String(botId))) localStorage.setItem("mg-miniapps-ok", JSON.stringify([...ok, String(botId)].slice(-200)));
  }

  // ---- menu button, main app, attachment menu ---------------------------------------------------

  let attachCache = null;
  async function attachBots(refresh = false) {
    if (!attachCache || refresh) attachCache = await call("attach_menu_bots").catch(() => []);
    return attachCache;
  }
  function allowedIn(bot, chat) {
    const types = bot.peer_types || [];
    if (!types.length) return true;
    if (String(chat.id) === String(bot.bot_id)) return types.includes("same-bot");
    if (chat.kind === "user") return types.includes(chat.bot ? "bots" : "users");
    if (chat.kind === "channel") return types.includes("channels");
    return types.includes("groups");
  }

  const menuBtn = h("button", { class: "mg-btn mg-bot-menu", hidden: true });
  const attachBtn = h("button", { class: "mg-icon-btn mg-attach-bots", title: "Attachment-menu bots", "aria-label": "Attachment-menu bots", text: "🧩", hidden: true });
  document.getElementById("composer-buttons")?.append(menuBtn, attachBtn);
  const botInfo = new Map(); // bot id -> bot_apps result

  attachBtn.onclick = async (e) => {
    const chat = App().currentChat();
    if (!chat) return;
    const list = (await attachBots()).filter((b) => b.in_attach_menu && !b.inactive && allowedIn(b, chat));
    const r = e.currentTarget.getBoundingClientRect();
    UI.contextMenu(r.left, r.top - 8 - 36 * Math.max(1, list.length), list.length ? list.map((b) => ({ label: b.name, onClick: () => open({ kind: "attach", chatId: chat.id, botId: b.bot_id, start: null }, b.name).catch(fail) })) : [{ label: "No bots here", onClick: () => {} }]);
    e.stopPropagation();
  };

  async function paintComposer(chat) {
    menuBtn.hidden = true;
    const bots = await attachBots();
    if (App().currentChat()?.id !== chat.id) return;
    attachBtn.hidden = !bots.some((b) => b.in_attach_menu && !b.inactive && allowedIn(b, chat));
    if (!chat.bot) return;
    const info = await call("bot_apps", { botId: chat.id }).catch(() => null);
    if (!info || App().currentChat()?.id !== chat.id) return;
    botInfo.set(chat.id, info);
    if (info.menu_button) {
      menuBtn.hidden = false;
      menuBtn.textContent = info.menu_button.text.slice(0, 24) || "Menu";
      menuBtn.onclick = () => open({ kind: "menu", botId: chat.id }, chat.title).catch(fail);
    }
  }

  Hooks.chatActions.set("bots-open-app", {
    label: "Open app",
    when: (c) => c.bot && botInfo.get(c.id)?.has_main_app,
    onClick: (c) => open({ kind: "main", chatId: c.id, botId: c.id, start: null }, c.title).catch(fail),
  });
  Hooks.chatActions.set("bots-attach", {
    label: (c) => (botInfo.get(c.id)?.attach_menu_enabled ? "Remove from attachment menu" : "Add to attachment menu"),
    when: (c) => c.bot && botInfo.get(c.id)?.attach_menu,
    onClick: async (c) => {
      const info = botInfo.get(c.id);
      const on = !info.attach_menu_enabled;
      if (on && !(await UI.confirm(`Add ${c.title} to the attachment menu?`, `${c.title} will appear in the attachment menu of your chats and may send you messages.`, "Add"))) return;
      try {
        await call("toggle_attach_menu", { botId: c.id, enabled: on, writeAllowed: on });
        info.attach_menu_enabled = on;
        await attachBots(true);
        paintComposer(c);
        UI.toast(on ? `${c.title} added to the attachment menu` : `${c.title} removed from the attachment menu`, "success");
      } catch (e) { fail(e); }
    },
  });
  Hooks.chatActions.set("bots-privacy", {
    label: "Bot privacy policy",
    when: (c) => c.bot && botInfo.get(c.id)?.privacy_policy_url,
    onClick: async (c) => { const u = botInfo.get(c.id).privacy_policy_url; if (await UI.confirm("Open privacy policy?", u, "Open")) openExternal(u); },
  });

  // ---- games and widgets in messages ----------------------------------------------------------

  async function highScores(m) {
    const rows = await call("game_high_scores", { chatId: m.chat_id, messageId: m.id });
    UI.modal(`${m.bot_extra?.game?.title || "Game"}: high scores`, rows.length
      ? [h("ol", { class: "mg-highscores" }, ...rows.map((r) => h("li", { value: r.position }, h("span", { text: r.name || `User ${r.user_id}` }), h("b", { text: r.score.toLocaleString() }))))]
      : [h("p", { class: "mg-hint", text: "Nobody has scored yet." })]);
  }

  /** Widget HTML is untrusted: no scripts, no network, its own opaque origin. */
  const WIDGET_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
  function widgetFrame(w) {
    const width = Math.max(120, Math.min(w.width || 320, 480));
    const height = Math.max(40, Math.min(w.height || 160, 640));
    return h("iframe", {
      class: "mg-bot-widget",
      sandbox: "",
      referrerpolicy: "no-referrer",
      title: "Bot widget",
      width: String(width),
      height: String(height),
      srcdoc: `<!doctype html><meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}"><meta name="referrer" content="no-referrer">${w.html}`,
    });
  }

  Hooks.messageRender.add((m, el) => {
    const x = m.bot_extra;
    if (!x) return;
    if (x.game) {
      el.append(h("div", { class: "mg-game-card" },
        h("b", { text: `🎮 ${x.game.title}` }),
        x.game.description ? h("div", { class: "mg-hint", text: x.game.description }) : "",
        h("button", { class: "mg-btn", text: "🏆 High scores", ondblclick: (e) => e.stopPropagation(), onclick: () => highScores(m).catch(fail) })));
    }
    if (x.widget) el.append(x.widget.html ? widgetFrame(x.widget) : h("p", { class: "mg-hint", text: "This bot widget could not be shown." }));
  });
  Hooks.messageActions.set("bots-highscores", { label: "High scores", when: (m) => !!m.bot_extra?.game, onClick: (m) => highScores(m).catch(fail) });

  // ---- ephemeral ("only you can see this") messages ----------------------------------------------

  const ephemeral = new Map(); // chat id -> Map(id -> message)
  const strip = h("div", { class: "mg-ephemeral-list", hidden: true, "aria-live": "polite" });
  document.getElementById("messages")?.after(strip);

  function paintEphemeral() {
    const chat = App()?.currentChat();
    const list = chat ? [...(ephemeral.get(String(chat.id))?.values() || [])].sort((a, b) => a.date - b.date) : [];
    strip.hidden = !list.length;
    strip.replaceChildren(...list.map((m) => h("div", { class: "mg-ephemeral" },
      h("div", { class: "mg-ephemeral-head" }, h("span", { class: "mg-hint", text: "👁 Only you can see this message" }),
        h("button", { class: "mg-icon-btn", text: "✕", title: "Hide", onclick: () => { ephemeral.get(String(m.chat_id))?.delete(m.id); paintEphemeral(); } })),
      h("div", { class: "mg-ephemeral-text", text: m.text || (m.has_media ? "📎 Media" : "") }),
      m.bot_extra?.widget?.html ? widgetFrame(m.bot_extra.widget) : "",
      m.buttons?.length ? h("div", { class: "mg-bot-buttons" }, ...m.buttons.map((row, r) => h("div", {}, ...row.map((b, c) => h("button", { class: "mg-btn", text: b.text, onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try { await pressEphemeral(m, b, r, c); } catch (err) { fail(err); } finally { btn.disabled = false; }
      } }))))) : "")));
  }

  async function pressEphemeral(m, b, row, column) {
    if (b.kind === "url") { if (await UI.confirm("Open this link?", b.value, "Open")) { if (!isTelegramLink(b.value) || !(await Actions()?.openLink(b.value))) openExternal(b.value); } return; }
    if (b.kind === "copy") return navigator.clipboard.writeText(b.value || "").then(() => UI.toast("Copied", "success"));
    if (b.kind !== "callback") return UI.toast("This button isn't supported on messages only you can see", "info");
    const a = await call("press_ephemeral_button", { chatId: m.chat_id, messageId: m.id, row, column });
    if (a.message) { if (a.alert) UI.modal("Bot", [h("p", { text: a.message })]); else UI.toast(a.message, "info"); }
    if (a.url && await UI.confirm("Open this link?", a.url, "Open")) { if (!isTelegramLink(a.url) || !(await Actions()?.openLink(a.url))) openExternal(a.url); }
  }

  function addEphemeral(m) {
    const key = String(m.chat_id);
    if (!ephemeral.has(key)) ephemeral.set(key, new Map());
    const box = ephemeral.get(key);
    box.set(m.id, m);
    while (box.size > 30) box.delete(box.keys().next().value);
  }

  Bridge.listen("mg://event", (ev) => {
    if (ev.type !== "bot" || !ev.event) return;
    const e = ev.event;
    if (e.kind === "ephemeral") { addEphemeral(e.message); paintEphemeral(); }
    else if (e.kind === "ephemeral-deleted") { for (const id of e.ids) ephemeral.get(String(e.chat_id))?.delete(id); paintEphemeral(); }
    else if (e.kind === "web-view-result-sent") { for (const s of apps.values()) if (s.query_id === e.query_id) close(s, true); }
    else if (e.kind === "attach-menu-changed") { attachCache = null; const c = App().currentChat(); if (c) paintComposer(c); }
    else if (e.kind === "menu-button-changed") { const c = App().currentChat(); if (c && String(c.id) === String(e.bot_id)) paintComposer(c); }
  });

  Hooks.chatOpen.add(async (chat) => {
    paintEphemeral();
    paintComposer(chat).catch(() => {});
    if (!chat.bot) return;
    const welcome = await call("bot_welcome_messages", { chatId: chat.id }).catch(() => []);
    for (const m of welcome) addEphemeral(m);
    if (App().currentChat()?.id === chat.id) paintEphemeral();
  });

  window.MelloGram.Bots = { press, openKeyboard, openLink, open, themeParams, invoice: (slug) => invoice(null, slug) };
})();
