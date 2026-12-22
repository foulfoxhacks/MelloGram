// Mini apps, games and login buttons.
//  • Mini apps open from inline and keyboard buttons, a bot's menu button and
//    its main app, in a frame with sandbox="allow-scripts allow-forms" plus
//    allow-same-origin only when the app's origin differs from this page's,
//    no camera/microphone/clipboard permissions, HTTPS only (CSP frame-src).
//  • The Telegram WebApp bridge: the frame posts { eventType, eventData };
//    a message is accepted only from that frame's window and its exact origin.
//    Links, invoices, popups and write access always go through our own UI;
//    phone number and clipboard requests are refused.
//  • Games open the same way from game buttons (getBotCallbackAnswer game).
//  • Login buttons (keyboardButtonUrlAuth) ask before signing in to a site,
//    naming the site and the bot, with message permission as a separate choice.
import { el } from "./web-actions.js";
import { buttonHandlers } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { inputUserOf } from "./tl-peers.js";
import { appLink, expectedOrigin, invoiceSlugOf, launchUrl, loginDomain, mainButton, parseWebEvent, popupParams, safeAppUrl, sandboxFor, themeParams, webEvent } from "./webapp-tools.js";

const PROLONG_MS = 60_000;

export function installMiniApps(ctx) {
  const { client, sdk } = ctx;
  let current = null;

  const theme = () => {
    const s = getComputedStyle(document.body);
    return themeParams({ bg: s.backgroundColor, text: s.color, hint: "#8e8ea0", link: "#8ab4ff", button: "#8b5cf6", buttonText: "#ffffff", secondaryBg: "#1e1b2e" });
  };
  const themeData = () => ({ _: "dataJSON", data: JSON.stringify(theme()) });
  const botInput = (chat) => inputUserOf(chat.inputPeer);
  const confirm = (title, text, yes) => new Promise((resolve) => {
    let answered = false;
    showDialog(title, (body, close) => body.append(el("p", { text }),
      el("div", { class: "mw-row-actions" },
        el("button", { type: "button", class: "mw-btn mw-primary", text: yes, onclick: () => { answered = true; close(); resolve(true); } }),
        el("button", { type: "button", class: "mw-btn", text: "Cancel", onclick: () => { answered = true; close(); resolve(false); } }))));
    // A dialog closed with ✕ or Escape counts as "no".
    const watch = setInterval(() => { if (!document.querySelector(".tg-dialog")) { clearInterval(watch); if (!answered) resolve(false); } }, 300);
  });

  function openLinkSafely(url) {
    const link = appLink(url);
    if (!link) return ctx.say("The app asked to open a link that isn't a web address.");
    showDialog("Open this link?", (body, close) => body.append(el("p", { class: "mw-break", text: link.url }),
      el("a", { class: "mw-btn mw-primary", href: link.url, target: "_blank", rel: "noopener noreferrer", text: "Open", onclick: close })));
  }

  // ---- the frame ------------------------------------------------------------------------

  /** Shows a mini app. `info`: { url, title, bot (InputUser), peer, queryId, keyboard, buttonText, game }. */
  function show(info) {
    current?.close();
    const page = location.href;
    const safe = safeAppUrl(info.url, page);
    if (!safe) { ctx.say("This mini app's address isn't HTTPS, so it can't be opened here."); return; }
    const sandbox = sandboxFor(safe.toString(), location.origin);
    const origin = expectedOrigin(safe.toString(), sandbox);
    const frame = el("iframe", { class: "mw-miniapp-frame", title: info.title, src: launchUrl(safe.toString(), theme()) });
    frame.setAttribute("sandbox", sandbox);
    frame.setAttribute("allow", "");
    frame.setAttribute("referrerpolicy", "no-referrer");
    const back = el("button", { type: "button", class: "mw-icon-btn", text: "‹", title: "Back", "aria-label": "Back", hidden: true, onclick: () => post("back_button_pressed") });
    const settingsBtn = el("button", { type: "button", class: "mw-icon-btn", text: "⚙", title: "Settings", "aria-label": "App settings", hidden: true, onclick: () => post("settings_button_pressed") });
    const main = el("button", { type: "button", class: "mw-btn mw-primary mw-miniapp-main", hidden: true, onclick: () => post("main_button_pressed") });
    const header = el("header", { class: "mw-miniapp-head" }, back,
      el("b", { text: info.title }),
      el("small", { class: "mw-muted", text: info.game ? "game" : "mini app", title: `Runs on ${safe.hostname}` }),
      settingsBtn,
      el("button", { type: "button", class: "mw-icon-btn", text: "↻", title: "Reload", "aria-label": "Reload", onclick: () => { frame.src = frame.src; } }),
      el("button", { type: "button", class: "mw-icon-btn", text: "✕", title: "Close", "aria-label": "Close", onclick: () => close(false) }));
    const root = el("section", { class: "mw-miniapp", role: "dialog", "aria-label": info.title }, header, frame, main);
    document.body.append(root);

    const app = { info, root, needConfirm: false, popupOpen: false };
    function post(type, data = {}) {
      try { frame.contentWindow?.postMessage(webEvent(type, data), origin === "null" ? "*" : origin); } catch { /* closed */ }
    }
    async function close(fromApp) {
      if (!fromApp && app.needConfirm && !(await confirm("Close the app?", "Changes you made in it may be lost.", "Close"))) return;
      clearInterval(app.prolong);
      removeEventListener("message", onMessage);
      removeEventListener("keydown", onKey);
      root.remove();
      if (current === app) current = null;
    }
    app.close = () => close(true);
    const onKey = (e) => { if (e.key === "Escape" && !document.querySelector(".tg-dialog")) void close(false); };
    addEventListener("keydown", onKey);

    if (info.queryId && info.peer) {
      app.prolong = setInterval(() => {
        client.call({ _: "messages.prolongWebView", peer: info.peer, bot: info.bot, queryId: info.queryId }).catch(() => clearInterval(app.prolong));
      }, PROLONG_MS);
    }

    async function onMessage(e) {
      // Only this frame, from its own origin.
      if (e.source !== frame.contentWindow || e.origin !== origin) return;
      const ev = parseWebEvent(e.data);
      if (!ev) return;
      const d = ev.data;
      switch (ev.type) {
        case "web_app_ready": case "web_app_expand": case "web_app_trigger_haptic_feedback": case "iframe_ready": break;
        case "web_app_request_theme": post("theme_changed", { theme_params: theme() }); break;
        case "web_app_request_viewport": post("viewport_changed", { height: frame.clientHeight, width: frame.clientWidth, is_expanded: true, is_state_stable: true }); break;
        case "web_app_close": void close(true); break;
        case "web_app_setup_closing_behavior": app.needConfirm = Boolean(d.need_confirmation); break;
        case "web_app_setup_back_button": back.hidden = !d.is_visible; break;
        case "web_app_setup_settings_button": settingsBtn.hidden = !d.is_visible; break;
        case "web_app_setup_main_button": {
          const b = mainButton(d);
          main.hidden = !b.visible || !b.text;
          main.disabled = !b.active || b.progress;
          main.textContent = b.progress ? `${b.text} …` : b.text;
          main.style.background = b.color || "";
          main.style.color = b.textColor || "";
          break;
        }
        case "web_app_set_header_color": case "web_app_set_background_color": break;
        case "web_app_data_send": {
          // Only apps opened from a keyboard button may send data, once, as the button's message.
          if (!info.keyboard || typeof d.data !== "string" || d.data.length > 4096) break;
          try { await client.call({ _: "messages.sendWebViewData", bot: info.bot, randomId: sdk.randomLong(), buttonText: info.buttonText || "", data: d.data }); } catch (x) { ctx.fail(x, "The app's data was not sent."); }
          void close(true);
          break;
        }
        case "web_app_open_link": openLinkSafely(d.url); break;
        case "web_app_open_tg_link": {
          const path = typeof d.path_full === "string" && d.path_full.startsWith("/") ? d.path_full : null;
          if (path) openLinkSafely(`https://t.me${path}`);
          break;
        }
        case "web_app_open_invoice": {
          const slug = invoiceSlugOf(d);
          if (!slug) break;
          const paid = ctx.payInvoice ? await ctx.payInvoice(`https://t.me/$${slug}`) : false;
          post("invoice_closed", { slug, status: paid ? "paid" : "cancelled" });
          break;
        }
        case "web_app_open_popup": {
          const p = popupParams(d);
          if (!p || app.popupOpen) break;
          app.popupOpen = true;
          let chosen = "";
          showDialog(p.title || info.title, (body, closeDlg) => body.append(el("p", { text: p.message }),
            el("div", { class: "mw-row-actions" }, ...p.buttons.map((b) => el("button", { type: "button", class: `mw-btn${b.type === "destructive" ? " mw-danger" : b.type === "ok" || b.type === "default" ? " mw-primary" : ""}`, text: b.text, onclick: () => { chosen = b.id; closeDlg(); } })))));
          const watch = setInterval(() => { if (!document.querySelector(".tg-dialog")) { clearInterval(watch); app.popupOpen = false; post("popup_closed", chosen ? { button_id: chosen } : {}); } }, 200);
          break;
        }
        case "web_app_request_write_access": {
          let status = "cancelled";
          try {
            if (await client.call({ _: "bots.canSendMessage", bot: info.bot })) status = "allowed";
            else if (await confirm("Allow messages?", `${info.title} asks to send you messages.`, "Allow")) { await client.call({ _: "bots.allowSendMessage", bot: info.bot }); status = "allowed"; }
          } catch { /* refused */ }
          post("write_access_requested", { status });
          break;
        }
        case "web_app_request_phone": post("phone_requested", { status: "cancelled" }); break;
        case "web_app_read_text_from_clipboard": post("clipboard_text_received", { req_id: String(d.req_id ?? ""), data: null }); break;
        case "web_app_invoke_custom_method": {
          const reqId = String(d.req_id ?? "");
          if (typeof d.method !== "string" || !/^[\w.]{1,64}$/.test(d.method)) break;
          try {
            const r = await client.call({ _: "bots.invokeWebViewCustomMethod", bot: info.bot, customMethod: d.method, params: { _: "dataJSON", data: JSON.stringify(d.params ?? {}) } });
            post("custom_method_invoked", { req_id: reqId, result: JSON.parse(r.data) });
          } catch (x) { post("custom_method_invoked", { req_id: reqId, error: String(x?.message || "failed") }); }
          break;
        }
        case "web_app_switch_inline_query": ctx.say("Choosing a chat for the app's inline query isn't available on the web."); break;
        case "share_score": case "share_game": ctx.say("Use the message's forward button to share the game."); break;
        default: break; // events the web client doesn't implement are ignored
      }
    }
    addEventListener("message", onMessage);
    current = app;
    frame.focus();
  }

  // ---- opening apps ---------------------------------------------------------------------

  async function openFromButton(message, action) {
    const chat = message.chat;
    const botId = message.raw?.viaBotId ?? (chat.bot ? chat.id : message.sender?.id);
    const bot = message.raw?.viaBotId ? null : chat.bot ? botInput(chat) : null;
    try {
      if (action.kind === "webView") {
        if (!bot && !botId) throw new Error("Unknown bot");
        const botUser = bot || { _: "inputUser", userId: Number(botId), accessHash: sdk.longZero };
        const r = action.simple
          ? await client.call({ _: "messages.requestSimpleWebView", bot: botUser, url: action.url, themeParams: themeData(), platform: "web" })
          : await client.call({ _: "messages.requestWebView", peer: chat.inputPeer, bot: botUser, url: action.url, themeParams: themeData(), platform: "web" });
        show({ url: r.url, title: chat.displayName || "Mini app", bot: botUser, peer: action.simple ? null : chat.inputPeer, queryId: r.queryId });
      } else if (action.kind === "game") {
        const a = await client.call({ _: "messages.getBotCallbackAnswer", game: true, peer: chat.inputPeer, msgId: message.id });
        if (!a.url) { if (a.message) ctx.say(a.message); return; }
        show({ url: a.url, title: message.media?.game?.title || message.raw?.media?.game?.title || "Game", bot: bot || { _: "inputUser", userId: Number(botId), accessHash: sdk.longZero }, game: true });
      }
    } catch (e) { ctx.fail(e, "The app could not be opened."); }
  }

  async function login(message, action) {
    const chat = message.chat;
    const base = { peer: chat.inputPeer, msgId: message.id, buttonId: action.buttonId, url: action.url };
    let r;
    try { r = await client.call({ _: "messages.requestUrlAuth", ...base }); } catch (e) { ctx.fail(e, "The login link could not be checked."); return; }
    if (r._ === "urlAuthResultAccepted") { openLinkSafely(r.url || action.url); return; }
    if (r._ !== "urlAuthResultRequest") { openLinkSafely(action.url); return; }
    const domain = r.domain || loginDomain(action.url);
    const botName = r.bot ? [r.bot.firstName, r.bot.lastName].filter(Boolean).join(" ") || `@${r.bot.username}` : "the bot";
    const me = ctx.me ? [ctx.me.firstName, ctx.me.lastName].filter(Boolean).join(" ") || ctx.me.displayName : "you";
    showDialog(`Log in to ${domain}?`, (body, close) => {
      const signIn = el("input", { type: "checkbox", checked: true });
      const write = el("input", { type: "checkbox", checked: false });
      body.append(
        el("p", { text: `${domain} wants to sign you in with your Telegram account. It is run by ${botName}, not by Telegram or MelloGram.` }),
        el("label", { class: "tg-check" }, signIn, ` Log in to ${domain} as ${me}`),
        r.requestWriteAccess ? el("label", { class: "tg-check" }, write, ` Allow ${botName} to send me messages`) : "",
        r.requestPhoneNumber ? el("p", { class: "mw-muted", text: "It also asks for your phone number; the web client never shares it." }) : "",
        el("div", { class: "mw-row-actions" },
          el("button", { type: "button", class: "mw-btn mw-primary", text: "Open", onclick: async () => {
            close();
            if (!signIn.checked) { openLinkSafely(action.url); return; }
            try {
              const a = await client.call({ _: "messages.acceptUrlAuth", ...base, ...(write.checked ? { writeAllowed: true } : {}) });
              openLinkSafely(a._ === "urlAuthResultAccepted" && a.url ? a.url : action.url);
            } catch (e) { ctx.fail(e, "You were not logged in."); }
          } }),
          el("button", { type: "button", class: "mw-btn", text: "Cancel", onclick: close })));
    });
  }

  const handler = async (message, action) => {
    if (action.kind === "webView" || action.kind === "game") { await openFromButton(message, action); return true; }
    if (action.kind === "urlAuth") { await login(message, action); return true; }
    return false;
  };
  buttonHandlers.add(handler);

  // Keyboard buttons (web-bots.js asks through ctx.openWebApp).
  ctx.openWebApp = async ({ chat, url, buttonText }) => {
    try {
      const bot = botInput(chat);
      const r = await client.call({ _: "messages.requestSimpleWebView", bot, url, themeParams: themeData(), platform: "web" });
      show({ url: r.url, title: chat.displayName, bot, keyboard: true, buttonText });
    } catch (e) { ctx.fail(e, "The app could not be opened."); }
  };

  // A bot's menu button and main app.
  const menuBtn = el("button", { type: "button", class: "mw-btn mw-ghost mw-miniapp-menu", hidden: true });
  ctx.composerTools().prepend(menuBtn);
  let menuFor = null;
  async function chosen(chat) {
    menuBtn.hidden = true;
    menuFor = chat && chat.bot ? String(chat.id) : null;
    if (!menuFor) return;
    try {
      const full = await client.call({ _: "users.getFullUser", id: botInput(chat) });
      if (menuFor !== String(chat.id)) return;
      const m = full.fullUser?.botInfo?.menuButton;
      if (m?._ === "botMenuButton" && safeAppUrl(m.url, location.href)) {
        menuBtn.textContent = `☰ ${m.text}`;
        menuBtn.title = `Open ${chat.displayName}'s app`;
        menuBtn.onclick = async () => {
          try {
            const r = await client.call({ _: "messages.requestWebView", fromBotMenu: true, peer: chat.inputPeer, bot: botInput(chat), url: m.url, themeParams: themeData(), platform: "web" });
            show({ url: r.url, title: chat.displayName, bot: botInput(chat), peer: chat.inputPeer, queryId: r.queryId });
          } catch (e) { ctx.fail(e, "The app could not be opened."); }
        };
        menuBtn.hidden = false;
      }
    } catch { /* no menu */ }
  }

  return {
    chosen,
    chatMenu(chat, thread) {
      if (thread || !chat.bot) return [];
      return [{ label: "🧩 Open app", run: async () => {
        try {
          const r = await client.call({ _: "messages.requestMainWebView", peer: chat.inputPeer, bot: botInput(chat), themeParams: themeData(), platform: "web" });
          show({ url: r.url, title: chat.displayName, bot: botInput(chat), peer: chat.inputPeer, queryId: r.queryId });
        } catch (e) { ctx.fail(e, "This bot has no app to open."); }
      } }];
    },
    dispose() {
      buttonHandlers.delete(handler);
      current?.close();
      menuBtn.remove();
      delete ctx.openWebApp;
    },
  };
}
