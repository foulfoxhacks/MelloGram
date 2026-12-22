// MelloGram mini app bridge. Injected into the (untrusted) mini app page,
// before its own scripts where the platform allows it.
//
// It implements the Telegram WebApp "postEvent" protocol as a page sees it:
//   page -> client : window.TelegramWebviewProxy.postEvent(type, json)
//   client -> page : window.Telegram.WebView.receiveEvent(type, data)
// Purely cosmetic events (buttons, popups, colours, viewport) are handled
// here, inside the page: the page can only ever fool itself with them.
// Everything that reaches outside the page (closing, sending data, links,
// phone number, write access, clipboard, cloud storage, invoices) goes to
// MelloGram, which decides, and asks the user in its own window.
//
// The page never gets MelloGram's IPC: this window has no Tauri capability,
// the app rejects every command that does not come from its main window, and
// the only channel out is the bridge endpoint below, which accepts a fixed
// list of events tagged with this window's secret token.
(() => {
  "use strict";
  if (window.top !== window) return; // main frame only
  if (window.TelegramWebviewProxy) return;

  const ENDPOINT = __MG_ENDPOINT__;
  const TOKEN = __MG_TOKEN__;
  const THEME = __MG_THEME__;
  const BOT = __MG_BOT__;

  // Captured before the page runs, so it cannot swap them out later.
  const fetch_ = window.fetch.bind(window);
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const apply = Reflect.apply;
  const setTimeout_ = window.setTimeout.bind(window);
  const UA = window.UserActivation && Object.getOwnPropertyDescriptor(window.UserActivation.prototype, "isActive");
  const uaGet = UA && UA.get;
  const ua = navigator.userActivation;
  const gesture = () => { try { return uaGet ? !!apply(uaGet, ua, []) : true; } catch (e) { return false; } };

  const send = (type, data) => {
    try {
      fetch_(ENDPOINT, { method: "POST", mode: "no-cors", credentials: "omit", cache: "no-store", body: stringify({ t: TOKEN, e: type, d: data == null ? null : data }) }).catch(() => {});
    } catch (e) { /* ignore */ }
  };

  const deliver = (type, data) => {
    try {
      const W = window.Telegram && window.Telegram.WebView;
      if (W && typeof W.receiveEvent === "function") W.receiveEvent(type, data);
      const G = window.TelegramGameProxy;
      if (G && typeof G.receiveEvent === "function") G.receiveEvent(type, data);
    } catch (e) { /* the page's own handler failed */ }
  };

  // ---- in-page chrome: header, main/secondary buttons, popups ----------------------
  let ui = null;
  const state = { main: null, secondary: null, back: false, settings: false, popup: false };
  function chrome() {
    if (ui) return ui;
    const host = document.createElement("mg-miniapp-chrome");
    host.style.cssText = "all:initial;position:fixed;inset:auto 0 0 0;z-index:2147483647;";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      :host{all:initial}
      .bar{display:flex;gap:8px;padding:8px;background:var(--bg,#1e1d29);font:600 15px system-ui,sans-serif}
      .bar[hidden],.top[hidden]{display:none}
      button{flex:1;border:0;border-radius:10px;padding:12px;font:inherit;cursor:pointer;background:var(--btn,#7c5cff);color:var(--btntext,#fff)}
      button:disabled{opacity:.55;cursor:default}
      .top{position:fixed;top:8px;left:8px;right:8px;display:flex;justify-content:space-between;pointer-events:none}
      .top button{flex:0 0 auto;pointer-events:auto;padding:6px 12px;border-radius:16px;background:rgba(0,0,0,.55);color:#fff}
      .top button[hidden]{visibility:hidden}
      .scrim{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center}
      .scrim[hidden]{display:none}
      .card{background:var(--bg,#1e1d29);color:var(--text,#fff);border-radius:14px;padding:16px;max-width:320px;width:86%;font:400 14px system-ui,sans-serif}
      .card h3{margin:0 0 8px;font-size:16px}.card p{margin:0 0 12px;white-space:pre-wrap;word-break:break-word}
      .card .row{display:flex;flex-direction:column;gap:6px}
      .card small{display:block;opacity:.6;margin-bottom:8px}
      .destructive{background:#d64545}.plain{background:transparent;color:var(--link,#9d8bff)}
    </style>
    <div class="top" hidden><button class="back" hidden>‹ Back</button><button class="settings" hidden>⋯</button></div>
    <div class="scrim" hidden><div class="card"><small></small><h3></h3><p></p><div class="row"></div></div></div>
    <div class="bar" hidden><button class="secondary" hidden></button><button class="main" hidden></button></div>`;
    const q = (s) => root.querySelector(s);
    ui = { host, root, bar: q(".bar"), main: q(".main"), secondary: q(".secondary"), top: q(".top"), back: q(".back"), settings: q(".settings"), scrim: q(".scrim"), card: q(".card") };
    ui.main.addEventListener("click", () => deliver("main_button_pressed", null));
    ui.secondary.addEventListener("click", () => deliver("secondary_button_pressed", null));
    ui.back.addEventListener("click", () => deliver("back_button_pressed", null));
    ui.settings.addEventListener("click", () => deliver("settings_button_pressed", null));
    const t = THEME || {};
    host.style.setProperty("--bg", t.secondary_bg_color || t.bg_color || "#1e1d29");
    host.style.setProperty("--btn", t.button_color || "#7c5cff");
    host.style.setProperty("--btntext", t.button_text_color || "#ffffff");
    host.style.setProperty("--text", t.text_color || "#ffffff");
    host.style.setProperty("--link", t.link_color || "#9d8bff");
    const mount = () => (document.documentElement || document).appendChild(host);
    if (document.documentElement) mount(); else document.addEventListener("DOMContentLoaded", mount, { once: true });
    return ui;
  }

  function paintButton(el, b) {
    const on = !!(b && b.is_visible && b.text);
    el.hidden = !on;
    if (!on) return;
    el.textContent = b.is_progress_visible ? "…" : String(b.text).slice(0, 64);
    el.disabled = b.is_active === false;
    if (/^#[0-9a-f]{6}$/i.test(b.color || "")) el.style.background = b.color;
    if (/^#[0-9a-f]{6}$/i.test(b.text_color || "")) el.style.color = b.text_color;
  }

  function paintBars() {
    const c = chrome();
    paintButton(c.main, state.main);
    paintButton(c.secondary, state.secondary);
    c.bar.hidden = c.main.hidden && c.secondary.hidden;
    c.back.hidden = !state.back;
    c.settings.hidden = !state.settings;
    c.top.hidden = !state.back && !state.settings;
    viewport();
  }

  function viewport() {
    const bar = ui && !ui.bar.hidden ? ui.bar.getBoundingClientRect().height : 0;
    const height = Math.max(0, window.innerHeight - bar);
    deliver("viewport_changed", { height, width: window.innerWidth, is_expanded: true, is_state_stable: true });
    deliver("safe_area_changed", { top: 0, bottom: 0, left: 0, right: 0 });
    deliver("content_safe_area_changed", { top: 0, bottom: 0, left: 0, right: 0 });
  }
  window.addEventListener("resize", () => viewport());

  function popup(p) {
    const c = chrome();
    if (state.popup) return;
    const buttons = Array.isArray(p.buttons) && p.buttons.length ? p.buttons.slice(0, 3) : [{ id: "", type: "close" }];
    state.popup = true;
    c.card.querySelector("small").textContent = `${BOT} says`;
    c.card.querySelector("h3").textContent = String(p.title || "").slice(0, 64);
    c.card.querySelector("p").textContent = String(p.message || "").slice(0, 256);
    const row = c.card.querySelector(".row");
    row.replaceChildren(...buttons.map((b) => {
      const el = document.createElement("button");
      const labels = { ok: "OK", close: "Close", cancel: "Cancel" };
      el.textContent = labels[b.type] || String(b.text || "").slice(0, 64);
      if (b.type === "destructive") el.className = "destructive";
      if (b.type === "cancel" || b.type === "close") el.className = "plain";
      el.addEventListener("click", () => { c.scrim.hidden = true; state.popup = false; deliver("popup_closed", { button_id: String(b.id || "").slice(0, 64) }); });
      return el;
    }));
    c.scrim.hidden = false;
  }

  // ---- events --------------------------------------------------------------------
  const unsupported = {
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
  // Events MelloGram itself handles (it may ask the user first).
  const host = {
    web_app_close: 1, web_app_data_send: 1, web_app_open_link: 1, web_app_open_tg_link: 1,
    web_app_open_invoice: 1, web_app_request_phone: 1, web_app_request_write_access: 1,
    web_app_read_text_from_clipboard: 1, web_app_invoke_custom_method: 1,
    web_app_switch_inline_query: 1, web_app_setup_closing_behavior: 1,
    web_app_request_fullscreen: 1, web_app_exit_fullscreen: 1, web_app_ready: 1, web_app_expand: 1,
    share_score: 1, share_game: 1, game_over: 1, game_loaded: 1,
  };

  function postEvent(type, raw) {
    type = String(type || "");
    let data = null;
    if (typeof raw === "string" && raw) { try { data = parse(raw); } catch (e) { data = null; } }
    else if (raw && typeof raw === "object") data = raw;
    switch (type) {
      case "web_app_request_theme": return deliver("theme_changed", { theme_params: THEME || {} });
      case "web_app_request_viewport":
      case "web_app_request_safe_area":
      case "web_app_request_content_safe_area": return viewport();
      case "web_app_setup_main_button": state.main = data; return paintBars();
      case "web_app_setup_secondary_button": state.secondary = data; return paintBars();
      case "web_app_setup_back_button": state.back = !!(data && data.is_visible); return paintBars();
      case "web_app_setup_settings_button": state.settings = !!(data && data.is_visible); return paintBars();
      case "web_app_open_popup": return popup(data || {});
      case "web_app_trigger_haptic_feedback":
      case "web_app_set_header_color":
      case "web_app_set_background_color":
      case "web_app_set_bottom_bar_color":
      case "web_app_setup_swipe_behavior":
      case "web_app_toggle_orientation_lock":
      case "web_app_hide_keyboard":
      case "web_app_add_to_home_screen":
      case "iframe_ready":
      case "iframe_will_reload":
        return;
    }
    if (unsupported[type]) {
      const [ev, payload] = unsupported[type];
      return deliver(ev, Object.assign({ req_id: data && data.req_id }, payload));
    }
    if (!host[type]) return;
    if (type === "web_app_read_text_from_clipboard" || type === "web_app_open_link") {
      // Only right after the user tapped something in the app.
      if (!gesture()) {
        if (type === "web_app_read_text_from_clipboard") deliver("clipboard_text_received", { req_id: data && data.req_id });
        return;
      }
    }
    send(type, data);
  }

  const proxy = Object.freeze({ postEvent: (type, data) => postEvent(type, data) });
  Object.defineProperty(window, "TelegramWebviewProxy", { value: proxy, writable: false, configurable: false });
  // HTML5 games call this one.
  if (!window.TelegramGameProxy) {
    window.TelegramGameProxy = {
      initParams: {},
      receiveEvent() {},
      postEvent: (type, data) => postEvent(type, data),
      shareScore: () => postEvent("share_score", null),
      shareGame: () => postEvent("share_game", null),
      paymentFormSubmit() {},
    };
  }
  setTimeout_(() => { try { viewport(); } catch (e) { /* ignore */ } }, 0);
})();
