// MelloGram main window: login, chat list, messages and composer.
"use strict";

(() => {
  const { Bridge, UI, Hooks, PluginHost, h } = window.MelloGram;
  const $ = (id) => document.getElementById(id);

  const state = {
    chats: [],
    current: null,          // chat summary
    messages: new Map(),    // chatId -> Map(msgId -> message)
    replyTo: null,
    attachments: [],
    commands: [],
    commandIndex: 0,
    lastTyping: 0,
  };

  // Unsent text stays with its chat and, like in Telegram's own apps, is saved
  // to your account so other devices show it (Settings → Telegram Account turns
  // that off). Nothing here writes drafts to disk, and the backend never
  // uploads one from a chat that uses the encrypted overlay.
  const drafts = new Map();
  const cloudDrafts = new Map(); // chat id -> the text Telegram has
  const syncDrafts = () => { try { return localStorage.getItem("mg-cloud-drafts") !== "off"; } catch { return true; } };
  function pushDraft(chatId, text) {
    if (!syncDrafts() || (cloudDrafts.get(chatId) || "") === text) return;
    cloudDrafts.set(chatId, text);
    Bridge.invoke("save_draft", { chatId, text, replyTo: null }).catch(() => cloudDrafts.delete(chatId));
  }

  const App = {
    renderChats,
    refreshChats,
    rerenderMessages: () => renderMessages(false),
    currentChat: () => state.current,
    replyTarget: () => state.replyTo,
    loadedMessages: () => (state.current ? [...(state.messages.get(state.current.id)?.values() || [])].sort((a, b) => a.id - b.id) : []),
    jumpTo: (id) => jumpTo(id),
    reply: (m) => setReply(m),
    edit: (m) => editMessage(m),
    remove: (m, ask = true) => deleteMessage(m, ask),
    goToFirst: () => goToFirst(),
    message: (id) => (state.current ? state.messages.get(state.current.id)?.get(Number(id)) : null),
    async openChatById(id) {
      const chat = state.chats.find((c) => String(c.id) === String(id));
      if (!chat) throw new Error("That chat is not in your chat list");
      if (state.current?.id !== chat.id) await openChat(chat);
    },
    chats: () => state.chats,
    addMessage: (m) => upsert(m),
    /** Jumps to a message, fetching the part of the chat it is in if needed. */
    jumpFar: (id) => jumpFar(id),
    latest: () => backToLatest(),
    /** True while an older part of the chat is shown on its own. */
    detached: () => detached != null,
    /** Opens a chat that may not be in the chat list yet (from a link). */
    openPeer: async (c) => {
      const known = state.chats.find((x) => String(x.id) === String(c.id));
      await openChat(known || { unread: 0, title: c.name || "Chat", ...c });
    },
    draftSync: { get: syncDrafts, set: (on) => localStorage.setItem("mg-cloud-drafts", on ? "on" : "off") },
    me: () => state.me || null,
    avatar: (name, id, photo) => avatar(name, id, photo),
    openChat: (c) => openChat(c),
  };
  window.MelloGram.App = App;

  // ---- styles -------------------------------------------------------------

  async function applyStylesheet(css) {
    $("mg-user-css").textContent = css ?? (await Bridge.invoke("get_stylesheet"));
  }

  // ---- login ----------------------------------------------------------------

  // Telegram only accepts E.164 (+<country><subscriber>, digits and no
  // punctuation). Phone keyboards and people add spaces, dashes, brackets and
  // a leading 00, and the request then comes back as PHONE_NUMBER_INVALID with
  // no code sent. Clean the value up here so a number typed the way the
  // placeholder shows it still works.
  function normalizePhone(raw) {
    let text = String(raw ?? "").replace(/[\s().\-]/g, "");
    if (text.startsWith("00")) text = "+" + text.slice(2);
    if (!text.startsWith("+")) text = "+" + text;
    return text;
  }
  const PHONE = /^\+[1-9]\d{6,14}$/;

  // Telegram chooses how the code is delivered and, for third-party clients,
  // can refuse SMS entirely. The backend reports the channel, so point the
  // user at the right place instead of always claiming an SMS is coming.
  function methodName(via) {
    switch (via) {
      case "sms": return "SMS";
      case "call": return "a phone call";
      case "flash-call": return "a flash call";
      case "missed-call": return "a missed call";
      case "fragment": return "Fragment";
      case "email": return "email";
      default: return "another method";
    }
  }

  function deliveryHelp(s) {
    const d = s?.delivery || {};
    const phone = s?.phone || "your phone";
    const digits = d.length ? ` (${d.length} digits)` : "";
    switch (d.via) {
      case "app":
        return `Telegram sent the code${digits} as a message from “Telegram” to your other signed-in Telegram apps — not by SMS. Open Telegram on another device to read it, or switch to QR code login.${d.next ? ` If it does not arrive, Telegram may offer ${methodName(d.next)} after the wait.` : " If it does not arrive, tap “Didn't get it? Send by SMS”."}`;
      case "sms":
        return `Telegram sent the code${digits} by SMS to ${phone}. It can take a minute; the message comes from Telegram, not MelloGram.`;
      case "call":
        return `Telegram is calling ${phone} and will read the code${digits} aloud.`;
      case "flash-call":
        return `Telegram will call ${phone} and hang up. The number that calls contains the code${d.pattern ? ` (${d.pattern})` : ""}.`;
      case "missed-call":
        return `Telegram will call ${phone} and hang up. The last digits of the missed call are the code${d.prefix ? ` (starting ${d.prefix})` : ""}.`;
      case "email":
        return `Telegram sent the code${digits} to ${d.email || "your login email"}. Check that inbox, including spam.`;
      case "fragment":
        return `Telegram will only deliver this code through Fragment. Open ${d.url || "fragment.com"} and sign in with your wallet to see it.`;
      case "firebase":
        return `Telegram chose an SMS method this app cannot complete. Tap “Resend code” to ask for ${methodName(d.next)}.`;
      default:
        return `Telegram accepted the code request for ${phone}. If nothing arrives, tap “Resend code”${d.next ? ` to try ${methodName(d.next)}` : ""}.`;
    }
  }

  // A long-lived MTProto request (a blocked network, a dead proxy, Telegram
  // holding the connection open) would otherwise leave the button disabled and
  // the screen exactly as it was, which reads as "nothing happened".
  const LOGIN_DEADLINE_MS = 45000;
  function withDeadline(promise, message, ms = LOGIN_DEADLINE_MS) {
    let timer;
    return Promise.race([
      promise.finally(() => clearTimeout(timer)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  }

  // A TCP connect to Telegram that never completes would otherwise keep the
  // login panel from being drawn at all, which looks like a frozen app.
  const BOOT_CONNECT_MS = 15000;
  const BOOT_STALL = "MelloGram is still waiting for Telegram after 15 seconds. Check the connection, then try again.";
  const UNREACHABLE = "Telegram did not answer within 45 seconds. Check the connection (Settings → Network & Tunnels if you use a proxy) and try again — a login code can still arrive in the meantime.";

  const loginSteps = {
    credentials: {
      busy: "Connecting…",
      help: "MelloGram talks to Telegram with your own API credentials. Create them at my.telegram.org → API development tools.",
      fields: () => [
        field("API ID", h("input", { type: "number", name: "api_id", required: true, autocomplete: "off" })),
        field("API hash", h("input", { type: "password", name: "api_hash", required: true, autocomplete: "off", spellcheck: false })),
      ],
      submit: async (f) => {
        await Bridge.invoke("set_credentials", { apiId: Number(f.api_id.value), apiHash: f.api_hash.value });
        return Bridge.invoke("login_state");
      },
    },
    "need-phone": {
      busy: "Sending the code…",
      help: "Enter your phone number in international format, with the country code.",
      fields: () => [field("Phone number", h("input", { type: "tel", name: "phone", placeholder: "+1 555 123 4567", autocomplete: "tel", required: true }))],
      submit: (f) => {
        const phone = normalizePhone(f.phone.value);
        if (!PHONE.test(phone)) {
          throw new Error("That is not a complete international number. Include the country code, for example +1 555 123 4567 or +44 20 7946 0018.");
        }
        f.phone.value = phone;
        return withDeadline(Bridge.invoke("request_code", { phone }), UNREACHABLE);
      },
    },
    // QR login: the fallback when Telegram only delivers the phone code to
    // another signed-in Telegram app. Scanning that app's "Link Desktop
    // Device" camera at this code signs in without any code at all.
    "need-qr": {
      busy: "Waiting for the scan…",
      noSubmit: true,
      help: "On a phone where Telegram is signed in, open Settings → Devices → Link Desktop Device and scan this code. It refreshes automatically.",
      fields: (s) => [qrField(s.url)],
      submit: () => withDeadline(Bridge.invoke("qr_login"), UNREACHABLE),
    },
    "need-code": {
      busy: "Signing in…",
      help: deliveryHelp,
      fields: () => [field("Login code", h("input", { type: "text", name: "code", inputmode: "numeric", required: true, autocomplete: "one-time-code" }))],
      submit: (f) => withDeadline(Bridge.invoke("submit_code", { code: f.code.value }), UNREACHABLE),
    },
    // Shown instead of the credentials form when the app already has its
    // built-in API credentials but could not reach Telegram. Asking for an
    // API ID and hash here is a dead end: they are compiled in and nobody has
    // a copy to type.
    offline: {
      busy: "Reconnecting…",
      help: (s) => {
        // The backend's reason often already says "check the connection";
        // don't repeat the advice or end with a double full stop.
        const reason = String(s?.reason || "").trim().replace(/[.\s]+$/, "");
        const advice = "Check the connection (or Settings → Network & Tunnels if you use a proxy), then try again.";
        if (!reason) return `MelloGram has no Telegram connection yet. ${advice}`;
        return /check the connection/i.test(reason)
          ? `MelloGram has no Telegram connection yet: ${reason}. If you use a proxy, see Settings → Network & Tunnels.`
          : `MelloGram has no Telegram connection yet: ${reason}. ${advice}`;
      },
      fields: () => [],
      submit: () => withDeadline(Bridge.invoke("login_state"), BOOT_STALL, BOOT_CONNECT_MS),
    },
    "need-password": {
      busy: "Signing in…",
      help: (s) => `This account has two-step verification.${s.hint ? ` Hint: ${s.hint}` : ""}`,
      fields: (s) => [field("Password", h("input", { type: "password", name: "password", required: true })),
        // Recovery email or 7-day reset (account_security.js).
        window.MelloGram.AccountSecurity ? h("button", { type: "button", class: "mg-btn mg-btn-small mg-login-forgot", text: "Forgot password?", onclick: async () => {
          const next = await window.MelloGram.AccountSecurity.loginForgot(s);
          if (next) showLogin(next);
        } }) : null],
      submit: (f) => withDeadline(Bridge.invoke("submit_password", { password: f.password.value }), UNREACHABLE),
    },
  };

  function qrField(url) {
    const canvas = h("canvas", { class: "mg-login-qr", role: "img", "aria-label": "Telegram login QR code" });
    if (url && typeof qrcode === "function") {
      const code = qrcode(0, "M");
      code.addData(url);
      code.make();
      const n = code.getModuleCount(), scale = 6, pad = 4;
      canvas.width = canvas.height = (n + pad * 2) * scale;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#111";
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
        if (code.isDark(r, c)) ctx.fillRect((c + pad) * scale, (r + pad) * scale, scale, scale);
      }
    }
    return h("div", { class: "mg-login-qr-wrap" }, canvas);
  }

  // Poll while the QR is on screen: the backend keeps the same token until it
  // expires or is scanned, then answers ready / need-password.
  let qrTimer = null;
  let qrUrl = null;
  function stopQrPolling() { if (qrTimer) { clearTimeout(qrTimer); qrTimer = null; } }
  function pollQr() {
    stopQrPolling();
    qrTimer = setTimeout(async () => {
      qrTimer = null;
      if (loginStep?.key !== "need-qr") return;
      try {
        const next = await withDeadline(Bridge.invoke("qr_login"), UNREACHABLE);
        if (loginStep?.key !== "need-qr") return;
        if (next.state === "need-qr" && next.url === qrUrl) pollQr();
        else showLogin(next);
      } catch (err) {
        if (loginStep?.key !== "need-qr") return;
        // Stop here: retrying every 2 s turns a FLOOD_WAIT into a longer one
        // and repeats permanent errors forever. The QR tab starts it again.
        showLoginError(err);
        $("login-error").textContent += " Press “QR code” to try again.";
      }
    }, 2000);
  }

  async function chooseMethod(method) {
    $("login-error").hidden = true;
    try {
      if (method === "qr") showLogin(await withDeadline(Bridge.invoke("qr_login"), UNREACHABLE));
      else {
        await Bridge.invoke("cancel_qr").catch(() => {});
        showLogin({ state: "need-phone" });
      }
    } catch (err) {
      showLoginError(err);
    }
  }
  for (const b of document.querySelectorAll("#login-methods [data-method]")) {
    b.addEventListener("click", () => chooseMethod(b.dataset.method));
  }

  function field(label, input) {
    return h("label", {}, label, input);
  }

  let loginStep = null;
  // True once boot learned that the app has API credentials of its own.
  let hasSavedCredentials = false;

  let resendTimer = null;
  function stopResendCountdown() {
    if (resendTimer) { clearInterval(resendTimer); resendTimer = null; }
  }
  function startResendCountdown(delivery) {
    const btn = $("login-resend");
    // Telegram Desktop always offers "Didn't get the code?" for codes sent to
    // another Telegram app; Telegram answers SEND_CODE_UNAVAILABLE if not.
    btn.hidden = !delivery?.next && delivery?.via !== "app";
    const label = delivery?.next ? `Resend via ${methodName(delivery.next)}` : "Didn't get it? Send by SMS";
    let left = Number(delivery?.timeout) || 0;
    btn.textContent = label;
    btn.disabled = left > 0;
    if (left <= 0) return;
    btn.textContent = `${label} in ${left}s`;
    resendTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        stopResendCountdown();
        btn.disabled = false;
        btn.textContent = label;
      } else {
        btn.textContent = `${label} in ${left}s`;
      }
    }, 1000);
  }

  function showLoginError(err) {
    const line = $("login-error");
    const detail = String(err?.message || err);
    if (/SEND_CODE_UNAVAILABLE|did not offer another delivery method/i.test(detail)) {
      $("login-resend").hidden = true;
      line.textContent = "Telegram will not send this code another way. Read it in another signed-in Telegram app, or use QR code login instead.";
    } else {
      line.textContent = detail;
    }
    line.hidden = false;
    // On a phone the keyboard can push this below the fold; show it.
    line.scrollIntoView?.({ block: "nearest" });
  }

  function showLogin(s) {
    const key = s ? s.state : (hasSavedCredentials ? "offline" : "credentials");
    if (key === "ready") { $("login").hidden = true; onReady(s.me); return; }
    loginStep = { key, s: s || {} };
    const step = loginSteps[key];
    $("login-help").textContent = typeof step.help === "function" ? step.help(s) : step.help;
    $("login-fields").replaceChildren(...step.fields(s || {}).filter(Boolean));
    const picking = key === "need-phone" || key === "need-qr";
    $("login-methods").hidden = !picking;
    for (const b of document.querySelectorAll("#login-methods [data-method]")) {
      const on = (b.dataset.method === "qr") === (key === "need-qr");
      b.classList.toggle("mg-active", on);
      b.setAttribute("aria-selected", String(on));
    }
    $("login-submit").hidden = Boolean(step.noSubmit);
    stopQrPolling();
    qrUrl = key === "need-qr" ? s.url : null;
    if (key === "need-qr") pollQr();
    $("login-error").hidden = true;
    $("login").hidden = false;
    // Resending only makes sense while a code is pending.
    stopResendCountdown();
    $("login-actions").hidden = key !== "need-code";
    if (key === "need-code") startResendCountdown(s.delivery);
    $("login-fields").querySelector("input")?.focus();
  }

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("login-submit");
    const step = loginSteps[loginStep?.key];
    const label = btn.textContent;
    btn.disabled = true;
    // Say what is happening: a disabled button with an unchanged screen is
    // indistinguishable from a request that was never sent.
    btn.textContent = step?.busy || "Working…";
    $("login-error").hidden = true;
    try {
      showLogin(await step.submit(e.target.elements));
    } catch (err) {
      showLoginError(err);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  });

  $("login-resend").addEventListener("click", async () => {
    const btn = $("login-resend");
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Asking Telegram…";
    $("login-error").hidden = true;
    try {
      showLogin(await withDeadline(Bridge.invoke("resend_code"), UNREACHABLE));
    } catch (err) {
      btn.textContent = label;
      btn.disabled = Boolean(resendTimer);
      showLoginError(err);
    }
  });

  $("login-use-qr").addEventListener("click", async () => {
    await Bridge.invoke("cancel_code").catch(() => {});
    chooseMethod("qr");
  });

  $("login-change").addEventListener("click", async () => {
    const btn = $("login-change");
    btn.disabled = true;
    $("login-error").hidden = true;
    try {
      // The local state is cleared first, so an offline cancel still returns
      // to the phone field; invalidating the code on Telegram is best effort.
      await Bridge.invoke("cancel_code").catch(() => {});
      showLogin(await Bridge.invoke("login_state"));
    } catch (err) {
      showLoginError(err);
    } finally {
      btn.disabled = false;
    }
  });

  // Layout style (Settings → General). Switching is live: the arrangement is
  // CSS classes plus the Community layout's own rail and column.
  const LAYOUTS = ["classic", "compact", "wide", "community"];
  function applyLayout(layout) {
    for (const l of LAYOUTS) document.body.classList.toggle(`mg-layout-${l}`, l === layout);
    if (layout === "community") window.MelloGram.Community?.mount();
    else window.MelloGram.Community?.unmount?.();
    window.dispatchEvent(new Event("resize"));
  }
  window.MelloGram.applyLayout = applyLayout;
  Bridge.invoke("get_settings").then((s) => applyLayout(s?.general?.layout)).catch(() => {});

  async function onReady(me) {
    document.title = `MelloGram — ${me.name}`;
    state.me = me;
    for (const fn of Hooks.ready || []) { try { fn(me); } catch (e) { console.error(e); } }
    // "Check for updates on launch" (Settings → General): one request to
    // GitHub's public releases API, nothing about this install is sent.
    Bridge.invoke("get_settings").then((s) => s?.general?.auto_check_updates && Bridge.invoke("check_for_update"))
      .then((u) => { if (u?.update_available) UI.toast(`MelloGram ${u.name || u.tag} is available — Settings → About & Updates`, "info"); })
      .catch(() => {});
    await refreshChats();
    loadFolders();
  }

  // ---- chats ------------------------------------------------------------------

  const AVATAR_COLORS = ["#e17076", "#7bc862", "#e5ca77", "#65aadd", "#a695e7", "#ee7aae", "#6ec9cb", "#faa774"];
  function avatar(name, id, photo) {
    const initials = (name || "?").split(/\s+/).map((w) => [...w][0] || "").join("").slice(0, 2).toUpperCase();
    const el = h("div", { class: "mg-avatar", style: `background:${AVATAR_COLORS[Math.abs(Number(id)) % AVATAR_COLORS.length]}`, text: initials });
    if (photo) Photos.attach(el, id, photo);
    return el;
  }

  // Profile photos: downloaded by the backend (small 160px version), cached on
  // disk by photo id, loaded lazily as avatars scroll into view, at most four
  // downloads at a time. Initials stay visible until (and unless) a photo loads.
  const Photos = (() => {
    const urls = new Map();   // "chat:photo" -> Promise<url|null>
    const queue = [];
    let running = 0;
    const pump = () => {
      while (running < 4 && queue.length) {
        const job = queue.shift();
        running++;
        // The 640px photo, not the 160px one: it is the same file the info
        // panel shows, it is cached on disk by photo id, and the browser
        // downscales it for the 42px avatar. The small variant was the one
        // that came back unusable, leaving initials over every chat.
        Bridge.invoke("chat_photo", { chatId: job.id, photoId: job.photo, big: true })
          .catch(() => null)
          .then((u) => { running--; job.resolve(u); pump(); });
      }
    };
    const failedAt = new Map(); // key -> time of last failure
    let reported = 0;
    const get = (id, photo) => {
      const key = `${id}:${photo}`;
      // A failed download is retried when the avatar shows up again, but
      // not more than once a minute.
      if (urls.has(key) && failedAt.has(key) && Date.now() - failedAt.get(key) > 60000) {
        urls.delete(key);
        failedAt.delete(key);
      }
      if (!urls.has(key)) {
        urls.set(key, new Promise((resolve) => { queue.push({ id, photo, resolve }); pump(); })
          .then((u) => { if (!u) failedAt.set(key, Date.now()); return u; }));
      }
      return urls.get(key);
    };
    const load = async (el) => {
      const url = await get(el.dataset.photoChat, el.dataset.photo);
      if (!url || !el.isConnected) return;
      const img = h("img", { class: "mg-avatar-img", alt: "", src: url, draggable: false });
      img.addEventListener("load", () => el.classList.add("mg-has-photo"));
      img.addEventListener("error", () => {
        img.remove();
        const key = `${el.dataset.photoChat}:${el.dataset.photo}`;
        failedAt.set(key, Date.now());
        if (reported++ < 5) Bridge.invoke("media_report", { what: `avatar for chat ${el.dataset.photoChat} would not display (${url.split("/").slice(0, 3).join("/")}/…)` }).catch(() => {});
      });
      el.append(img);
    };
    const io = "IntersectionObserver" in window
      ? new IntersectionObserver((entries) => {
        for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); load(e.target); }
      }, { rootMargin: "200px" })
      : null;
    return {
      attach(el, id, photo) {
        el.dataset.photoChat = String(id);
        el.dataset.photo = String(photo);
        if (io) io.observe(el); else load(el);
      },
    };
  })();

  // One chat-list load at a time: callers during a load share it, and one
  // more load runs afterwards if any of them asked. Bursts of updates used to
  // start a load each, which Telegram answers with FLOOD_WAIT.
  let chatsLoading = null;
  let chatsAgain = false;
  function refreshChats() {
    if (chatsLoading) { chatsAgain = true; return chatsLoading; }
    chatsLoading = (async () => {
      try {
        do {
          chatsAgain = false;
          state.chats = await Bridge.invoke("list_chats", { limit: 300 });
          for (const c of state.chats) {
            if (!syncDrafts()) break;
            const before = cloudDrafts.get(c.id) || "";
            const now = c.draft || "";
            // Text typed here and not uploaded yet wins over the cloud copy.
            if (state.current?.id !== c.id && (drafts.get(c.id) || "") === before) { if (now) drafts.set(c.id, now); else drafts.delete(c.id); }
            cloudDrafts.set(c.id, now);
          }
          renderChats();
        } while (chatsAgain);
      } catch (e) {
        UI.toast(String(e), "error");
      } finally {
        chatsLoading = null;
      }
    })();
    return chatsLoading;
  }

  // For update-driven reloads: wait for the burst to settle first.
  let chatsTimer = null;
  function refreshChatsSoon(ms = 1500) {
    clearTimeout(chatsTimer);
    chatsTimer = setTimeout(() => { chatsTimer = null; refreshChats(); }, ms);
  }

  function shortTime(seconds) {
    if (!seconds) return "";
    const d = new Date(seconds * 1000);
    const now = new Date();
    return d.toDateString() === now.toDateString()
      ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : d.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  // Desktop chat filters, matching the phone layout's tabs (phone.js filters
  // its own rows, so these only apply when the phone layout is not mounted).
  const CHAT_FILTERS = {
    all: () => true,
    unread: (c) => c.unread > 0,
    personal: (c) => c.kind === "user" && !c.bot,
    // Every non-user, non-channel kind (group, supergroup, community) is a
    // group, matching Folders.match.
    groups: (c) => c.kind !== "user" && c.kind !== "channel",
    channels: (c) => c.kind === "channel",
  };
  let chatFilter = "all";
  $("chat-filters").addEventListener("click", (e) => {
    const b = e.target.closest("[data-filter]");
    if (!b) return;
    chatFilter = b.dataset.filter;
    for (const o of $("chat-filters").querySelectorAll("[data-filter]")) o.classList.toggle("mg-active", o === b);
    renderChats();
  });

  // ---- Telegram chat folders -------------------------------------------------------
  // Telegram's rules: listed and pinned chats are always in; excluded chats are
  // always out; otherwise the type flags decide, then muted/read exclusions.
  const Folders = {
    list: [],
    match(f, c) {
      if (!f || !c) return false;
      const id = Number(c.id);
      if (f.pinned.includes(id) || f.include.includes(id)) return true;
      if (f.exclude.includes(id)) return false;
      const typed = c.kind === "user"
        ? (c.bot ? f.bots : (c.contact ? f.contacts : f.non_contacts))
        : c.kind === "channel" ? f.broadcasts : f.groups;
      if (!typed) return false;
      if (f.exclude_muted && c.muted) return false;
      if (f.exclude_read && !c.unread) return false;
      return true;
    },
    // Pinned chats of a folder come first, in the folder's order.
    order(f, chats) {
      const rank = (c) => { const i = f.pinned.indexOf(Number(c.id)); return i < 0 ? Infinity : i; };
      return chats.map((c, i) => [c, i]).sort(([a, ia], [b, ib]) => (rank(a) - rank(b)) || (ia - ib)).map(([c]) => c);
    },
    label: (f) => (f.emoticon ? `${f.emoticon} ${f.title}` : f.title),
  };
  window.MelloGram.Folders = Folders;

  // ---- typing / recording indicators (ported from Telegram Desktop's
  // send-action handling: each action shows for 6 s, games 10 s; a cancel
  // action or a new message from that person clears it) ------------------------
  const Typing = (() => {
    const LABELS = {
      typing: "typing", "record-voice": "recording a voice message", "upload-voice": "sending a voice message",
      "record-video": "recording a video", "upload-video": "sending a video", "record-round": "recording a video message",
      "upload-round": "sending a video message", "upload-photo": "sending a photo", "upload-file": "sending a file",
      "choose-sticker": "choosing a sticker", "choose-location": "choosing a location", "choose-contact": "choosing a contact",
      "play-game": "playing a game", other: "typing",
    };
    const chats = new Map(); // chat id -> Map(user id -> { action, until })
    const timers = new Map();
    function nameOf(chatId, userId) {
      for (const m of state.messages.get(chatId)?.values() || []) {
        if (m.sender_id === userId) return (m.display_name || m.sender_name || "").split(" ")[0];
      }
      return "";
    }
    function text(chatId) {
      const users = chats.get(chatId);
      if (!users?.size) return "";
      const now = Date.now();
      for (const [u, t] of users) if (t.until <= now) users.delete(u);
      if (!users.size) return "";
      const [[userId, { action }]] = users;
      const label = LABELS[action] || "typing";
      const chat = state.chats.find((c) => c.id === chatId);
      if (!chat || chat.kind === "user") return `${label}…`;
      if (users.size > 1) return `${users.size} people are ${label === "typing" ? "typing" : label}…`;
      const who = nameOf(chatId, userId) || "Someone";
      return `${who} is ${label}…`;
    }
    function paint(chatId) {
      const t = text(chatId);
      const row = document.querySelector(`#chat-list [data-chat-id="${CSS.escape(String(chatId))}"] .mg-chat-last`);
      if (row) {
        let badge = row.parentElement.querySelector(".mg-typing");
        if (t) {
          if (!badge) { badge = h("div", { class: "mg-chat-last mg-typing" }); row.after(badge); }
          badge.textContent = t;
          row.hidden = true;
        } else {
          badge?.remove();
          row.hidden = false;
        }
      }
      if (state.current?.id === chatId) {
        $("chat-typing").textContent = t;
        $("chat-typing").hidden = !t;
        $("chat-sub").hidden = Boolean(t);
      }
    }
    function schedule(chatId) {
      clearTimeout(timers.get(chatId));
      const users = chats.get(chatId);
      if (!users?.size) { timers.delete(chatId); return; }
      const next = Math.min(...[...users.values()].map((t) => t.until)) - Date.now();
      timers.set(chatId, setTimeout(() => { paint(chatId); schedule(chatId); }, Math.max(next, 50)));
    }
    return {
      set(chatId, userId, action) {
        if (!chats.has(chatId)) chats.set(chatId, new Map());
        const users = chats.get(chatId);
        if (action === "cancel") users.delete(userId);
        else users.set(userId, { action, until: Date.now() + (action === "play-game" ? 10000 : 6000) });
        paint(chatId);
        schedule(chatId);
      },
      clear(chatId, userId) {
        if (chats.get(chatId)?.delete(userId)) { paint(chatId); schedule(chatId); }
      },
      // Re-apply after the chat list or header is redrawn.
      repaint() { for (const id of chats.keys()) paint(id); },
      text,
    };
  })();
  window.MelloGram.Typing = Typing;
  async function loadFolders() {
    try {
      const list = await Bridge.invoke("chat_folders");
      Folders.list = Array.isArray(list) ? list : [];
    } catch { Folders.list = []; }
    const nav = $("chat-filters");
    for (const old of nav.querySelectorAll("[data-folder]")) old.remove();
    for (const f of Folders.list) {
      nav.append(h("button", { type: "button", "data-filter": `folder:${f.id}`, "data-folder": f.id, text: Folders.label(f) }));
    }
    if (chatFilter.startsWith("folder:") && !Folders.list.some((f) => `folder:${f.id}` === chatFilter)) {
      chatFilter = "all";
      nav.querySelector('[data-filter="all"]')?.classList.add("mg-active");
    }
    document.dispatchEvent(new CustomEvent("mg:folders", { detail: Folders.list }));
    renderChats();
  }

  function renderChats() {
    const q = $("chat-search").value.trim().toLowerCase();
    const phone = document.body.classList.contains("mg-phone");
    const folder = !phone && chatFilter.startsWith("folder:") ? Folders.list.find((f) => `folder:${f.id}` === chatFilter) : null;
    const keep = phone ? CHAT_FILTERS.all : folder ? (c) => Folders.match(folder, c) : (CHAT_FILTERS[chatFilter] || CHAT_FILTERS.all);
    const extra = [...Hooks.chatFilters];
    let chats = state.chats.filter((c) => keep(c) && extra.every((f) => f(c)) && (!q || c.title.toLowerCase().includes(q) || (c.username || "").toLowerCase().includes(q)));
    if (folder) chats = Folders.order(folder, chats);
    const sorters = [...Hooks.chatSorters];
    if (sorters.length) {
      chats = chats.map((c, i) => [c, i]).sort(([a, ia], [b, ib]) => {
        for (const s of sorters) { const r = s(a, b); if (r) return r; }
        return ia - ib;
      }).map(([c]) => c);
    }
    const count = $("chat-count");
    if (count) count.textContent = state.chats.length ? `(${state.chats.length})` : "";
    $("chat-list").replaceChildren(...chats.map((c) => {
      const el = h("li", {
        class: `mg-chat-item${c.pinned ? " mg-pinned" : ""}${state.current?.id === c.id ? " mg-selected" : ""}`,
        "data-chat-id": c.id,
        onclick: () => openChat(c),
        oncontextmenu: (e) => { e.preventDefault(); chatMenu(e, c); },
      },
      avatar(c.title, c.id, c.photo),
      h("div", { class: "mg-chat-meta" },
        h("div", { class: "mg-chat-top" }, h("span", { class: "mg-chat-name", text: c.title }),
          c.last_out ? h("span", { class: `mg-receipt${c.last_read ? " mg-read" : ""}`, title: c.last_read ? "Read" : "Sent", text: c.last_read ? "✓✓" : "✓" }) : null,
          h("span", { class: "mg-chat-time", text: shortTime(c.last_date) })),
        drafts.get(c.id)
          ? h("div", { class: "mg-chat-last" }, h("span", { class: "mg-draft", text: "Draft: " }), drafts.get(c.id))
          : h("div", { class: "mg-chat-last" }, c.last_out && c.last_text ? h("span", { class: "mg-you", text: "You: " }) : null, c.last_text || "")),
      c.unread ? h("span", { class: "mg-unread", text: c.unread > 999 ? "999+" : c.unread }) : null);
      for (const fn of Hooks.chatRender) { try { fn(c, el); } catch (e) { console.error(e); } }
      return el;
    }));
    Typing.repaint();
    for (const fn of Hooks.chatsRendered) { try { fn(state.chats); } catch (e) { console.error(e); } }
  }
  $("chat-search").addEventListener("input", renderChats);

  function chatMenu(e, chat) {
    const items = [
      { label: "Mark as read", onClick: () => Bridge.invoke("mark_read", { chatId: chat.id }).then(() => { chat.unread = 0; renderChats(); }) },
      { label: "Copy ID", onClick: () => navigator.clipboard.writeText(String(chat.id)) },
    ];
    for (const a of Hooks.chatActions.values()) {
      if (a.when && !a.when(chat)) continue;
      items.push({ label: typeof a.label === "function" ? a.label(chat) : a.label, danger: a.danger, onClick: () => a.onClick(chat) });
    }
    UI.contextMenu(e.clientX, e.clientY, items);
  }

  async function openChat(chat) {
    const composer = $("composer");
    if (state.current && state.current.id !== chat.id) {
      const text = composer.value.trim() ? composer.value : "";
      if (text) drafts.set(state.current.id, text); else drafts.delete(state.current.id);
      pushDraft(state.current.id, text);
      composer.value = drafts.get(chat.id) || "";
      autosize(); // not an input event: that would send "typing" to a chat
    }
    else if (!state.current && drafts.get(chat.id)) { composer.value = drafts.get(chat.id); autosize(); }
    drafts.delete(chat.id);
    // A page from far back is not kept: it would leave a hole in the history.
    if (detached) state.messages.delete(detached);
    detached = null;
    state.current = chat;
    state.replyTo = null;
    $("reply-bar").hidden = true;
    $("empty-state").hidden = true;
    $("chat-view").hidden = false;
    $("chat-view").dataset.chatId = chat.id;
    $("app").classList.add("mg-show-chat");
    $("chat-title").textContent = chat.title;
    // Same header avatar as MelloGram Web: initials in the shared palette, photo when available.
    $("chat-avatar").replaceChildren(avatar(chat.title, chat.id, chat.photo));
    $("chat-typing").hidden = true;
    $("chat-sub").hidden = false;
    Typing.repaint();
    $("chat-sub").textContent = [chat.username && `@${chat.username}`, chat.kind].filter(Boolean).join(" · ");
    window.MelloGram.E2E?.sync(chat);
    renderChats();
    if (!state.messages.has(chat.id)) {
      state.messages.set(chat.id, new Map());
      await loadOlder(true);
    } else {
      renderMessages(true);
    }
    for (const fn of Hooks.chatOpen) { try { fn(chat); } catch (e) { console.error(e); } }
    if (chat.unread) {
      Bridge.invoke("mark_read", { chatId: chat.id }).catch(() => {});
      chat.unread = 0;
      renderChats();
    }
    if (!document.body.classList.contains("mg-mobile") && !document.body.classList.contains("mg-phone")) $("composer").focus();
  }

  $("chat-back").addEventListener("click", () => {
    $("app").classList.remove("mg-show-chat");
    // Back on a phone keeps the chat's unsent text, shown as a draft in the list.
    if (state.current) pushDraft(state.current.id, $("composer").value.trim() ? $("composer").value : "");
    if (state.current && $("composer").value.trim()) { drafts.set(state.current.id, $("composer").value); renderChats(); }
  });

  let loadingOlder = false;
  async function loadOlder(scrollToEnd = false) {
    const chat = state.current;
    if (!chat || loadingOlder) return 0;
    loadingOlder = true;
    const map = state.messages.get(chat.id);
    const oldest = map.size ? Math.min(...map.keys()) : undefined;
    try {
      const older = await Bridge.invoke("load_history", { chatId: chat.id, before: oldest });
      if (state.current?.id !== chat.id) return 0;
      const box = $("messages");
      const prevHeight = box.scrollHeight;
      const merged = new Map([...older.map((m) => [m.id, m]), ...map]);
      state.messages.set(chat.id, merged);
      renderMessages(scrollToEnd);
      if (!scrollToEnd) box.scrollTop += box.scrollHeight - prevHeight;
      return older.filter((m) => !map.has(m.id)).length;
    } catch (e) {
      UI.toast(String(e), "error");
      return 0;
    } finally {
      loadingOlder = false;
    }
  }

  /** Loads history back to the first message (Telegram's "jump to beginning"). */
  async function goToFirst() {
    const chat = state.current;
    if (!chat) return;
    const toast = UI.toast("Loading the start of the chat…", "info");
    for (let page = 0; page < 200 && state.current?.id === chat.id; page++) {
      while (loadingOlder) await new Promise((r) => setTimeout(r, 50));
      if (!(await loadOlder())) break;
    }
    toast?.remove?.();
    const first = $("messages").querySelector(".mg-message[data-id]");
    if (first) jumpTo(first.dataset.id);
  }
  $("messages").addEventListener("scroll", (e) => {
    const box = e.target;
    if (box.scrollTop < 80) loadOlder();
    if (detached && box.scrollHeight - box.scrollTop - box.clientHeight < 80) loadNewer();
  });

  // ---- jumping far back -----------------------------------------------------------
  //
  // Loaded history is one unbroken run of messages. A jump outside it swaps in
  // the page around the target; the chat is then "detached" from its newest
  // messages until you scroll down to them or press the button.
  let detached = null;

  async function jumpFar(id) {
    const chat = state.current;
    if (!chat) return;
    id = Number(id);
    if (state.messages.get(chat.id)?.has(id)) return jumpTo(id);
    let page;
    try { page = await Bridge.invoke("history_around", { chatId: chat.id, messageId: id }); } catch (e) { UI.toast(String(e), "error"); return; }
    if (state.current?.id !== chat.id) return;
    if (!page.some((m) => m.id === id)) { UI.toast("That message was deleted", "info"); return; }
    state.messages.set(chat.id, new Map(page.map((m) => [m.id, m])));
    detached = chat.id;
    renderMessages(false);
    jumpTo(id);
  }

  let loadingNewer = false;
  async function loadNewer() {
    const chat = state.current;
    if (loadingNewer || !chat || detached !== chat.id) return;
    loadingNewer = true;
    try {
      const map = state.messages.get(chat.id);
      const newest = Math.max(...map.keys());
      const page = await Bridge.invoke("history_around", { chatId: chat.id, messageId: newest });
      if (state.current?.id !== chat.id || detached !== chat.id) return;
      const fresh = page.filter((m) => m.id > newest);
      for (const m of fresh) map.set(m.id, m);
      if (!fresh.length) detached = null;
      const box = $("messages");
      const top = box.scrollTop;
      renderMessages(false);
      box.scrollTop = top;
    } catch (e) { UI.toast(String(e), "error"); }
    finally { loadingNewer = false; }
  }

  async function backToLatest() {
    const chat = state.current;
    if (!chat) return;
    if (detached === chat.id) {
      detached = null;
      state.messages.set(chat.id, new Map());
      await loadOlder(true);
    } else $("messages").scrollTop = $("messages").scrollHeight;
  }

  // ---- messages ------------------------------------------------------------------

  function formatTime(seconds) {
    if (Hooks.timeFormatter) { try { return Hooks.timeFormatter(seconds); } catch (e) { console.error(e); } }
    return new Date(seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  /** Minimal, safe formatting: ```code```, `inline`, and clickable links. */
  function renderText(text) {
    const frag = document.createDocumentFragment();
    const parts = text.split(/(```[\s\S]*?```)/g);
    for (const part of parts) {
      if (part.startsWith("```") && part.endsWith("```") && part.length >= 6) {
        const lang = (/^([\w+#-]+)\n/.exec(part.slice(3)) || [])[1] || "";
        const body = part.slice(3, -3).replace(/^[\w+#-]*\n/, "");
        const hl = window.MelloGram.highlightCode;
        frag.append(h("pre", { class: "mg-pre" }, hl ? hl(document.createTextNode(body), lang) : h("code", { text: body })));
        continue;
      }
      for (const seg of part.split(/(`[^`\n]+`)/g)) {
        if (/^`[^`\n]+`$/.test(seg)) { frag.append(h("code", { text: seg.slice(1, -1) })); continue; }
        for (const bit of seg.split(/(https?:\/\/[^\s<>"']+)/g)) {
          if (/^https?:\/\//.test(bit)) frag.append(h("a", { href: bit, target: "_blank", rel: "noopener noreferrer", text: bit }));
          else if (bit) frag.append(bit);
        }
      }
    }
    return frag;
  }

  function messageEl(m, map) {
    const reply = m.reply_to && map.get(m.reply_to);
    const classes = ["mg-message", m.outgoing && "mg-out", m.deleted && "mg-deleted", freshIds.has(m.id) && "mg-new",
      ...(m.classes || []).filter((c) => /^[a-z0-9-]+$/.test(c))].filter(Boolean).join(" ");
    const el = h("div", {
      class: classes,
      "data-id": m.id,
      "data-sender-id": m.sender_id ?? "",
      oncontextmenu: (e) => { e.preventDefault(); messageMenu(e, m); },
      ondblclick: () => setReply(m),
    },
    h("div", { class: "mg-sender" },
      !m.outgoing && m.sender_id != null && state.current?.kind !== "user"
        ? Object.assign(avatar(m.display_name || m.sender_name || "?", m.sender_id, m.sender_photo), { className: "mg-avatar mg-sender-avatar" })
        : null,
      m.display_name || m.sender_name || ""),
    m.forwarded_from ? h("div", { class: "mg-forwarded", text: `Forwarded from ${m.forwarded_from}` }) : null,
    m.reply_to ? h("div", { class: "mg-reply-preview", onclick: () => jumpFar(m.reply_to) },
      reply ? h("span", { class: "mg-reply-time", text: formatTime(reply.date) }) : null,
      m.quote ? `“${m.quote.slice(0, 120)}”` : reply ? (reply.text || "Media").slice(0, 90) : "Reply") : null,
    m.edit_history?.length ? h("div", { class: "mg-edit-history" }, ...m.edit_history.map((t) => h("div", { text: t }))) : null,
    m.__album ? window.MelloGram.Media.album(m.__album) : (m.media || m.has_media) && window.MelloGram.Media ? window.MelloGram.Media.render(m) : null,
    h("div", { class: "mg-text" }, renderText(m.text)),
    h("div", { class: "mg-meta" },
      ...m.badges.map((b) => h("span", { class: "mg-badge", title: b.tooltip || b.plugin, text: b.label })),
      m.deleted ? h("span", { class: "mg-badge", text: "deleted" }) : null,
      m.silent ? h("span", { title: "Sent silently", text: "🔕" }) : null,
      m.views != null ? h("span", { class: "mg-views", title: `${m.views.toLocaleString()} views`, text: `👁 ${compact(m.views)}` }) : null,
      m.edit_date ? h("span", { class: "mg-edited", title: `Edited ${new Date(m.edit_date * 1000).toLocaleString()}`, text: "edited" }) : null,
      h("span", { class: "mg-time", title: new Date(m.date * 1000).toLocaleString(), text: formatTime(m.date) }),
      m.outgoing && !m.deleted && state.current?.kind !== "channel" ? tick(m) : null));
    if (m.highlight && CSS.supports("color", m.highlight)) el.style.setProperty("--mg-hl", m.highlight);
    for (const fn of Hooks.messageRender) { try { fn(m, el); } catch (e) { console.error(e); } }
    return el;
  }

  const compact = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));

  /** ✓ sent, ✓✓ read by the other side. */
  function tick(m) {
    const read = m.id <= (state.current?.read_max || 0);
    return h("span", { class: `mg-tick${read ? " mg-read" : ""}`, title: read ? "Read" : "Sent", text: read ? "✓✓" : "✓" });
  }

  function renderMessages(scrollToEnd) {
    const chat = state.current;
    if (!chat) return;
    const box = $("messages");
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    const map = state.messages.get(chat.id) || new Map();
    const sorted = [...map.values()].sort((a, b) => a.id - b.id);
    const nodes = [];
    let lastDay = "";
    for (let i = 0; i < sorted.length; i++) {
      let m = sorted[i];
      const day = new Date(m.date * 1000).toDateString();
      if (day !== lastDay) { nodes.push(h("div", { class: "mg-day", text: dayLabel(m.date) })); lastDay = day; }
      // Albums: consecutive messages sharing a grouped_id render as one bubble.
      if (m.grouped_id) {
        const group = [m];
        while (i + 1 < sorted.length && sorted[i + 1].grouped_id === m.grouped_id) group.push(sorted[++i]);
        if (group.length > 1) {
          const caption = group.find((g) => g.text) || group[group.length - 1];
          m = { ...caption, __album: group, media: null, has_media: false };
        }
      }
      nodes.push(messageEl(m, map));
    }
    box.replaceChildren(...nodes);
    if (scrollToEnd || atBottom) box.scrollTop = box.scrollHeight;
  }

  /** "Today", "Yesterday", a weekday this week, otherwise the date (with the year when it differs). */
  function dayLabel(secs) {
    const d = new Date(secs * 1000);
    const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((start(new Date()) - start(d)) / 86400000);
    if (days === 0) return "Today";
    if (days === 1) return "Yesterday";
    if (days > 1 && days < 7) return d.toLocaleDateString([], { weekday: "long" });
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleDateString([], sameYear ? { month: "long", day: "numeric" } : { year: "numeric", month: "long", day: "numeric" });
  }

  function jumpTo(id) {
    const el = $("messages").querySelector(`[data-id="${id}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("mg-flash");
    setTimeout(() => el.classList.remove("mg-flash"), 1200);
  }

  function messageMenu(e, m) {
    const items = [
      { label: "Reply", onClick: () => setReply(m) },
      { label: "Copy text", onClick: () => navigator.clipboard.writeText(m.text) },
    ];
    if (m.outgoing && !m.deleted) items.push({ label: "Edit", onClick: () => editMessage(m) });
    for (const a of Hooks.messageActions.values()) {
      if (a.when && !a.when(m)) continue;
      items.push({ label: typeof a.label === "function" ? a.label(m) : a.label, onClick: () => a.onClick(structuredClone(m)) });
    }
    if (!m.deleted) items.push({ label: "Delete", danger: true, onClick: () => deleteMessage(m) });
    UI.contextMenu(e.clientX, e.clientY, items);
  }

  function setReply(m) {
    state.replyTo = m;
    const what = m.text || (m.poll ? `📊 ${m.poll.question || "Poll"}` : m.media?.kind ? `[${m.media.kind}]` : "Message");
    $("reply-text").textContent = `Replying to ${m.display_name || m.sender_name || "message"}: ${what.slice(0, 120)}`;
    $("reply-bar").hidden = false;
    $("composer").focus();
  }
  $("reply-cancel").addEventListener("click", () => { state.replyTo = null; $("reply-bar").hidden = true; });

  function editMessage(m) {
    if (m.rich && window.MelloGram.RichText) return window.MelloGram.RichText.editRich(m);
    const ta = h("textarea", { rows: 4 });
    // Show formatting as the markers the composer understands, so saving keeps it.
    ta.value = window.MelloGram.Actions?.toMarkup(m.text, m.entities) ?? m.text;
    const close = UI.modal("Edit message", [ta, h("div", { class: "mg-toolbar" }, h("button", {
      class: "mg-btn mg-primary", text: "Save",
      onclick: async () => {
        try { await Bridge.invoke("edit_message", { chatId: m.chat_id, id: m.id, text: ta.value }); close(); }
        catch (e) { UI.toast(String(e), "error"); }
      },
    }))]);
    window.MelloGram.RichText?.attach(ta, { forward: false });
    ta.focus();
  }

  async function deleteMessage(m, ask = true) {
    if (ask && !(await UI.confirm("Delete message?", "This deletes it for everyone where Telegram allows it.", "Delete"))) return;
    try { await Bridge.invoke("delete_messages", { chatId: m.chat_id, ids: [m.id] }); }
    catch (e) { UI.toast(String(e), "error"); }
  }

  // ---- composer --------------------------------------------------------------------

  const composer = $("composer");

  function autosize() {
    composer.style.height = "auto";
    composer.style.height = `${composer.scrollHeight + 2}px`;
  }

  composer.addEventListener("input", () => {
    autosize();
    for (const fn of Hooks.composerInput) { try { fn(composer.value); } catch (e) { console.error(e); } }
    updateCommandPopup();
    const now = Date.now();
    if (state.current && composer.value && now - state.lastTyping > 4000) {
      state.lastTyping = now;
      Bridge.invoke("typing", { chatId: state.current.id }).catch(() => {});
    }
  });

  function matchingCommands() {
    const m = /^\/([\w-]*)$/.exec(composer.value);
    if (!m) return [];
    return state.commands.filter((c) => c.name.startsWith(m[1]));
  }

  function updateCommandPopup() {
    const list = matchingCommands();
    const popup = $("command-popup");
    popup.hidden = !list.length;
    if (!list.length) return;
    state.commandIndex = Math.min(state.commandIndex, list.length - 1);
    popup.replaceChildren(...list.map((c, i) => h("div", {
      class: `mg-command${i === state.commandIndex ? " mg-active" : ""}`,
      onmousedown: (e) => { e.preventDefault(); pickCommand(c); },
    }, h("b", { text: `/${c.name}` }), h("span", { text: c.description }), h("small", { class: "mg-muted", text: c.plugin }))));
  }

  function pickCommand(c) {
    composer.value = `/${c.name} `;
    $("command-popup").hidden = true;
    composer.focus();
  }

  composer.addEventListener("keydown", (e) => {
    const list = $("command-popup").hidden ? [] : matchingCommands();
    if (list.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      state.commandIndex = (state.commandIndex + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length;
      updateCommandPopup();
      return;
    }
    if (list.length && (e.key === "Tab" || e.key === "Enter")) { e.preventDefault(); pickCommand(list[state.commandIndex]); return; }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    if (e.key === "Escape") {
      $("command-popup").hidden = true;
      if (state.replyTo) { state.replyTo = null; $("reply-bar").hidden = true; }
    }
    // Telegram Desktop: ↑ in an empty field edits your last message;
    // Ctrl+↑ / Ctrl+↓ walk the reply target through the chat.
    if (e.key === "ArrowUp" && !e.ctrlKey && !e.metaKey && !e.altKey && !composer.value && !state.attachments.length) {
      const mine = App.loadedMessages().filter((m) => m.outgoing && !m.deleted && !m.media).pop();
      if (mine) { e.preventDefault(); editMessage(mine); }
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const list = App.loadedMessages().filter((m) => !m.deleted);
      if (!list.length) return;
      const at = state.replyTo ? list.findIndex((m) => m.id === state.replyTo.id) : list.length;
      const next = at + (e.key === "ArrowUp" ? -1 : 1);
      if (next >= list.length || next < 0) { state.replyTo = null; $("reply-bar").hidden = true; return; }
      setReply(list[next]);
      jumpTo(list[next].id);
    }
  });
  $("send").addEventListener("click", send);

  async function send() {
    const chat = state.current;
    const text = composer.value;
    if (!chat || (!text.trim() && !state.attachments.length)) return;
    if (state.attachments.some((a) => !a.path)) { UI.toast("Wait for the attachments to finish uploading", "info"); return; }
    const request = {
      chat_id: chat.id,
      text,
      reply_to: state.replyTo?.id ?? null,
      silent: !!Hooks.composerFlags.silent,
      attachments: state.attachments.map((a) => a.path),
      schedule_at: Hooks.composerFlags.scheduleAt ?? null,
      as_files: asFiles,
    };
    composer.value = "";
    autosize();
    $("command-popup").hidden = true;
    let result;
    try {
      result = await Bridge.invoke("send_message", { request });
    } catch (e) {
      composer.value = text;
      UI.toast(String(e), "error");
      return;
    }
    // Telegram clears the cloud draft itself when a message is sent.
    cloudDrafts.set(chat.id, "");
    state.replyTo = null;
    $("reply-bar").hidden = true;
    state.attachments = [];
    renderAttachments();
    if (!result) {
      UI.toast("The message may not have been sent — check the chat before retrying.", "error");
    } else if (result.status === "cancelled") {
      if (result.reason) UI.toast(result.reason, "info");
    } else if (result.status === "scheduled") {
      UI.toast(`Scheduled for ${new Date(result.at * 1000).toLocaleString()}`, "success");
    } else {
      upsert(result.message);
      for (const m of result.more || []) upsert(m);
    }
    for (const fn of Hooks.composerSent) { try { fn(result); } catch (e) { console.error(e); } }
    for (const fn of Hooks.composerInput) { try { fn(""); } catch (e) { console.error(e); } }
  }

  // Drag & drop attachments. Tauri gives us real paths through its drop event.
  let asFiles = false;
  function renderAttachments() {
    const box = $("attachments");
    box.hidden = !state.attachments.length;
    if (!state.attachments.length) asFiles = false;
    const picture = state.attachments.some((a) => /\.(jpe?g|png)$/i.test(a.name));
    box.replaceChildren(picture ? h("label", { class: "mg-check mg-as-files", title: "Keeps full quality; Telegram compresses photos" },
      h("input", { type: "checkbox", checked: asFiles, onchange: (e) => { asFiles = e.target.checked; } }), " Send as files") : "", ...state.attachments.map((a, i) => h("span", { class: "mg-chip" }, `📎 ${a.name} `,
      a.progress != null ? h("span", { class: "mg-muted", text: `${a.progress}% ` }) : null,
      h("button", { class: "mg-icon-btn", text: "✕", title: "Remove", onclick: () => {
        state.attachments.splice(i, 1);
        if (a.uploadId) Bridge.invoke("cancel_upload", { id: a.uploadId }).catch(() => {});
        else if (a.staged) Bridge.invoke("discard_staged", { path: a.path }).catch(() => {});
        renderAttachments();
      } }))));
  }

  // ---- attach button (desktop and Android) ------------------------------------
  //
  // A file picker gives the page the file's contents, not a path, so each file
  // is streamed to the backend in 512 KB base64 chunks and staged in the app
  // cache; the send path then sends it like a dropped file.
  const CHUNK = 512 * 1024;
  const picker = h("input", { type: "file", multiple: true, hidden: true });
  const attachBtn = h("button", { class: "mg-icon-btn mg-attach", id: "attach", title: "Attach files or photos", "aria-label": "Attach files or photos", text: "📎", onclick: () => picker.click() });
  $("composer-buttons").prepend(attachBtn, picker);
  const toBase64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };
  async function stage(file) {
    const entry = { name: file.name, path: null, progress: 0, staged: true };
    state.attachments.push(entry);
    renderAttachments();
    try {
      entry.uploadId = await Bridge.invoke("begin_upload", { name: file.name, size: file.size });
      for (let at = 0; at < file.size; at += CHUNK) {
        if (!state.attachments.includes(entry)) return; // removed while uploading
        await Bridge.invoke("upload_chunk", { id: entry.uploadId, data: toBase64(await file.slice(at, at + CHUNK).arrayBuffer()) });
        entry.progress = Math.min(100, Math.round(((at + CHUNK) / file.size) * 100));
        renderAttachments();
      }
      const done = await Bridge.invoke("finish_upload", { id: entry.uploadId });
      Object.assign(entry, { path: done.path, name: done.name, progress: null, uploadId: null });
    } catch (e) {
      state.attachments.splice(state.attachments.indexOf(entry), 1);
      UI.toast(`${file.name}: ${e}`, "error");
    }
    renderAttachments();
  }
  picker.addEventListener("change", () => {
    if (!state.current) { UI.toast("Open a chat first", "info"); picker.value = ""; return; }
    for (const file of picker.files) stage(file);
    picker.value = "";
  });
  if (window.__TAURI__?.webview) {
    window.__TAURI__.webview.getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type !== "drop" || !state.current) return;
      for (const path of e.payload.paths) state.attachments.push({ path, name: path.split(/[\\/]/).pop() });
      renderAttachments();
    });
  }

  // ---- live events -------------------------------------------------------------------

  // Messages that arrived live get the entry animation once.
  const freshIds = new Set();
  function upsert(m) {
    if (!state.messages.has(m.chat_id)) return;
    if (detached === m.chat_id && !state.messages.get(m.chat_id).has(m.id)) {
      // Adding it to an older page would leave a hole in the history.
      if (m.outgoing) backToLatest();
      return;
    }
    if (!state.messages.get(m.chat_id).has(m.id)) {
      freshIds.add(m.id);
      setTimeout(() => freshIds.delete(m.id), 600);
    }
    state.messages.get(m.chat_id).set(m.id, m);
    if (state.current?.id === m.chat_id) renderMessages(m.outgoing);
  }

  function findById(id) {
    for (const [chatId, map] of state.messages) if (map.has(id)) return [chatId, map];
    return null;
  }

  Bridge.listen("mg://event", (ev) => {
    switch (ev.type) {
      case "new-message": {
        const m = ev;
        upsert(m);
        if (m.sender_id != null) Typing.clear(m.chat_id, m.sender_id);
        const chat = state.chats.find((c) => c.id === m.chat_id);
        if (chat) {
          chat.last_text = m.text || (m.has_media ? "📎 Media" : "");
          chat.last_date = m.date;
          chat.last_out = Boolean(m.outgoing);
          chat.last_read = false;
          if (!m.outgoing && state.current?.id !== m.chat_id) chat.unread += 1;
          state.chats = [chat, ...state.chats.filter((c) => c !== chat)];
          renderChats();
        } else {
          refreshChatsSoon();
        }
        break;
      }
      case "edited": upsert(ev); break;
      case "deleted":
        for (const id of ev.ids) {
          const found = ev.chat_id != null ? [ev.chat_id, state.messages.get(ev.chat_id)] : findById(id);
          const map = found?.[1];
          if (!map?.has(id)) continue;
          if (ev.keep) map.get(id).deleted = true; else map.delete(id);
        }
        renderMessages(false);
        break;
      case "typing": Typing.set(ev.chat_id, ev.user_id, ev.action); break;
      case "read-by-other": {
        const chat = state.chats.find((c) => c.id === ev.chat_id);
        if (!chat) break;
        chat.read_max = Math.max(chat.read_max || 0, ev.max_id);
        const ids = [...(state.messages.get(chat.id)?.values() || [])].filter((m) => m.outgoing).map((m) => m.id);
        if (chat.last_out && (!ids.length || Math.max(...ids) <= chat.read_max)) chat.last_read = true;
        renderChats();
        if (state.current?.id === chat.id) renderMessages(false);
        break;
      }
      case "read-by-you": {
        const chat = state.chats.find((c) => c.id === ev.chat_id);
        if (chat && chat.unread !== ev.unread) { chat.unread = ev.unread; renderChats(); }
        break;
      }
      case "draft": {
        if (!syncDrafts()) break;
        const before = cloudDrafts.get(ev.chat_id) || "";
        const now = ev.text || "";
        cloudDrafts.set(ev.chat_id, now);
        if (state.current?.id === ev.chat_id) {
          // Never replace what is being typed here.
          if (composer.value === before) { composer.value = now; autosize(); }
        } else if ((drafts.get(ev.chat_id) || "") === before) {
          if (now) drafts.set(ev.chat_id, now); else drafts.delete(ev.chat_id);
          renderChats();
        }
        break;
      }
      case "reactions": {
        const m = state.messages.get(ev.chat_id)?.get(ev.id);
        if (!m) break;
        const mine = new Set((m.reactions || []).filter((r) => r.chosen).map((r) => r.emoji));
        m.reactions = ev.reactions.map((r) => (ev.partial ? { ...r, chosen: mine.has(r.emoji) } : r));
        if (state.current?.id === ev.chat_id) renderMessages(false);
        break;
      }
      case "disconnected": UI.toast(`Disconnected: ${ev.reason}`, "warning"); break;
      case "logged-in": refreshChatsSoon(0); break;
    }
  });
  Bridge.listen("mg://toast", (t) => UI.toast(t.message, t.level, t.plugin));
  Bridge.listen("mg://stylesheet", (css) => applyStylesheet(css));
  Bridge.listen("mg://plugins-changed", async () => {
    state.commands = await Bridge.invoke("list_commands");
    await PluginHost.sync(App);
  });

  // ---- touch: long-press opens context menus ------------------------------------------

  let pressTimer = null;
  document.addEventListener("touchstart", (e) => {
    const target = e.target.closest(".mg-message, .mg-chat-item");
    if (!target) return;
    const t = e.touches[0];
    pressTimer = setTimeout(() => {
      target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: t.clientX, clientY: t.clientY }));
      navigator.vibrate?.(15);
    }, 480);
  }, { passive: true });
  for (const ev of ["touchend", "touchmove", "touchcancel"]) document.addEventListener(ev, () => clearTimeout(pressTimer), { passive: true });

  const mobileQuery = matchMedia("(max-width: 700px)");
  // One page at a time: narrow windows, and the phone shell (phone.js) on
  // any screen that is not wide enough for two panes.
  const applyMobile = () => {
    const b = document.body.classList;
    const single = mobileQuery.matches || (b.contains("mg-phone") && !b.contains("mg-ph-wide"));
    if (b.contains("mg-mobile") !== single) b.toggle("mg-mobile", single);
  };
  mobileQuery.addEventListener("change", applyMobile);
  document.addEventListener("mg:layout", applyMobile);
  applyMobile();

  // ---- keyboard shortcuts -----------------------------------------------------------

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === ",") { e.preventDefault(); window.MelloGram.Settings.open(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("chat-search").focus(); }
  });

  // ---- boot -------------------------------------------------------------------------

  // Startup timings for Diagnostics → Startup (milliseconds since navigation).
  const marks = (window.MelloGram.startupMarks = []);
  const mark = (name) => marks.push({ name, at: performance.now() });

  async function boot() {
    mark("Boot started");
    await applyStylesheet();
    const settings = await Bridge.invoke("get_settings");
    mark("Settings loaded");
    UI.toastTimeout = settings.notifications.timeout_ms;
    $("toasts").className = `mg-toasts ${settings.notifications.position}`;
    state.commands = await Bridge.invoke("list_commands");
    await PluginHost.sync(App);
    mark("Plugins started");
    // The backend connects in the background; give it a moment on cold start.
    // A failure here is worth showing: swallowing it turned a network error
    // into a form asking for credentials that are compiled into the app.
    hasSavedCredentials = Boolean(settings.telegram.has_hash);
    let login = null;
    let failure = null;
    for (let i = 0; i < 20 && hasSavedCredentials; i++) {
      try {
        login = await withDeadline(Bridge.invoke("login_state"), BOOT_STALL, BOOT_CONNECT_MS);
      } catch (e) {
        failure = String(e?.message || e);
      }
      if (login || failure) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const coarse = window.matchMedia?.("(pointer: coarse)").matches;
    if (login?.state === "need-phone" && !coarse) {
      try { login = await withDeadline(Bridge.invoke("qr_login"), UNREACHABLE); } catch { /* keep the phone form */ }
    }
    mark("Connected to Telegram");
    showLogin(login ?? (failure ? { state: "offline", reason: failure } : null));
    window.MelloGram.Extras?.afterBoot(await Bridge.invoke("startup_status"));
  }
  // Wait until every script (settings, studio, extras) has loaded before booting.
  const start = () => boot().catch((e) => UI.toast(`Startup failed: ${e}`, "error"));
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
