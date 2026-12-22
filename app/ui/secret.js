// Telegram secret chats (experimental, off by default): Telegram's own
// end-to-end chats, which exist only on this device. Not the MelloGram
// overlay (e2e.js), which encrypts inside ordinary cloud chats.
// Backend commands: app/src-tauri/src/secret_chats.rs.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const invoke = (cmd, args) => Bridge.invoke(cmd, args);
  const fail = (e) => UI.toast(String(e), "error");

  let status = { enabled: false, chats: [], warning: "" };
  let pane = null;
  let current = null; // chat id
  let messages = [];
  let replyTo = null;
  const typingUntil = new Map();

  const TTLS = [[0, "Off"], [1, "1 second"], [2, "2 seconds"], [5, "5 seconds"], [10, "10 seconds"], [30, "30 seconds"], [60, "1 minute"], [3600, "1 hour"], [86400, "1 day"], [604800, "1 week"]];
  const ttlShort = (s) => (!s ? "" : s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);
  const time = (d) => new Date(d * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  async function refresh() {
    try { status = await invoke("secret_status"); } catch (e) { console.error(e); }
    paintButton();
    if (pane) paintList();
  }

  // ---- header button --------------------------------------------------------------

  const button = h("button", { class: "mg-icon-btn mg-secret-btn", id: "open-secret", title: "Secret chats (Telegram end-to-end, experimental)", "aria-label": "Secret chats", text: "🔐", hidden: true, onclick: () => open() });
  document.getElementById("header-buttons")?.append(button);

  function paintButton() {
    button.hidden = !status.enabled;
    const unread = status.chats.reduce((n, c) => n + (c.unread || 0), 0);
    button.dataset.unread = unread ? String(unread) : "";
  }

  // ---- entity rendering (offsets are UTF-16, like JS strings) ---------------------------

  function rich(text, entities) {
    if (!entities?.length) return [text];
    const out = [];
    let pos = 0;
    for (const e of [...entities].sort((a, b) => a.offset - b.offset)) {
      if (e.offset < pos) continue; // nested/overlapping: keep it plain
      out.push(text.slice(pos, e.offset));
      const part = text.slice(e.offset, e.offset + e.length);
      const tag = { bold: "b", italic: "i", underline: "u", strike: "s", code: "code", pre: "pre", blockquote: "blockquote", spoiler: "span" }[e.kind];
      if (e.kind === "text_url" || e.kind === "url") {
        const href = e.kind === "url" ? part : e.extra;
        out.push(/^https?:\/\//i.test(href || "") ? h("a", { href, target: "_blank", rel: "noopener noreferrer", text: part }) : part);
      } else if (tag) {
        out.push(h(tag, { class: e.kind === "spoiler" ? "mg-spoiler" : null, text: part, onclick: e.kind === "spoiler" ? (ev) => ev.currentTarget.classList.add("mg-revealed") : null }));
      } else out.push(part);
      pos = e.offset + e.length;
    }
    out.push(text.slice(pos));
    return out;
  }

  // ---- the pane -------------------------------------------------------------------------

  function open(chatId) {
    if (!status.enabled) {
      UI.toast("Turn on secret chats in Settings → Secret Chats (experimental).", "info");
      window.MelloGram.Settings?.open?.("secret");
      return;
    }
    if (!pane) {
      pane = h("div", { class: "mg-secret", role: "dialog", "aria-label": "Secret chats" },
        h("aside", { class: "mg-secret-side" },
          h("div", { class: "mg-secret-head" },
            h("h3", {}, "🔐 Secret chats"),
            h("button", { class: "mg-icon-btn", title: "New secret chat", text: "＋", onclick: newChat }),
            h("button", { class: "mg-icon-btn", title: "Close", text: "✕", onclick: close })),
          h("p", { class: "mg-secret-banner", text: "Telegram end-to-end · experimental · stored only on this device" }),
          h("ul", { class: "mg-secret-list" })),
        h("section", { class: "mg-secret-main" }, h("p", { class: "mg-hint mg-secret-empty", text: "Choose a secret chat, or start one with ＋." })));
      document.body.append(pane);
      document.addEventListener("keydown", onKey);
    }
    paintList();
    if (chatId != null) select(chatId);
  }

  function onKey(e) { if (e.key === "Escape" && pane && !document.querySelector(".mg-overlay")) close(); }

  function close() {
    pane?.remove();
    pane = null;
    current = null;
    document.removeEventListener("keydown", onKey);
  }

  function statusText(c) {
    switch (c.status) {
      case "waiting": return `Waiting for ${c.peer_name} to come online…`;
      case "incoming": return "Wants to start a secret chat";
      case "closed": return c.close_reason ? `Closed (${c.close_reason})` : "Closed";
      default: return c.last_text || "End-to-end encrypted";
    }
  }

  function paintList() {
    const list = pane.querySelector(".mg-secret-list");
    if (!status.chats.length) {
      list.replaceChildren(h("li", { class: "mg-hint", text: "No secret chats yet." }));
      return;
    }
    list.replaceChildren(...status.chats.map((c) => h("li", {
      class: `mg-secret-item${c.id === current ? " mg-selected" : ""}${c.status === "closed" ? " mg-closed" : ""}`,
      "data-id": c.id, onclick: () => select(c.id),
    },
    h("span", { class: "mg-secret-lock", "aria-hidden": "true", text: "🔒" }),
    h("div", { class: "mg-secret-item-body" },
      h("div", { class: "mg-secret-name", text: c.peer_name }),
      h("div", { class: "mg-secret-last", text: statusText(c) })),
    c.unread ? h("span", { class: "mg-badge", text: String(c.unread) }) : null)));
  }

  const chatOf = (id) => status.chats.find((c) => c.id === id);

  async function select(id) {
    current = id;
    replyTo = null;
    pane?.classList.add("mg-secret-chat-open");
    paintList();
    try { messages = await invoke("secret_history", { chatId: id }); } catch (e) { fail(e); messages = []; }
    paintChat();
    const c = chatOf(id);
    if (c?.unread) invoke("secret_mark_read", { chatId: id }).then(refresh).catch(() => {});
  }

  function paintChat() {
    const main = pane?.querySelector(".mg-secret-main");
    const c = chatOf(current);
    if (!main || !c) return;
    const ready = c.status === "ready";
    const head = h("div", { class: "mg-secret-chat-head" },
      h("button", { class: "mg-icon-btn mg-secret-back", title: "Back", text: "←", onclick: () => { pane.classList.remove("mg-secret-chat-open"); current = null; paintList(); } }),
      h("div", { class: "mg-secret-title" },
        h("div", {}, h("span", { class: "mg-secret-lock", text: "🔒" }), " ", c.peer_name),
        h("div", { class: "mg-chat-sub mg-secret-sub", text: typingUntil.get(c.id) > Date.now() ? "typing…" : ready ? `Secret chat · only on this device${c.ttl ? ` · ⏱ ${ttlShort(c.ttl)}` : ""}` : statusText(c) })),
      ready ? h("button", { class: "mg-icon-btn", title: "Self-destruct timer", text: c.ttl ? `⏱${ttlShort(c.ttl)}` : "⏱", onclick: () => ttlPicker(c) }) : null,
      ready ? h("button", { class: "mg-icon-btn", title: "Encryption key", text: "🔑", onclick: () => keyView(c) }) : null,
      h("button", { class: "mg-icon-btn", title: "More", text: "⋯", onclick: (e) => chatMenu(e, c) }));
    const list = h("div", { class: "mg-secret-messages" }, ...messages.map(bubble));
    const parts = [head, list];
    if (c.status === "incoming") {
      parts.push(h("div", { class: "mg-secret-request" },
        h("p", { text: `${c.peer_name} wants to start a secret chat. Messages will be end-to-end encrypted and kept only on this device.` }),
        h("p", { class: "mg-hint", text: status.warning }),
        h("div", { class: "mg-toolbar" },
          h("button", { class: "mg-btn mg-primary", text: "Accept", onclick: () => run(() => invoke("secret_accept", { chatId: c.id }), "Secret chat started") }),
          h("button", { class: "mg-btn", text: "Decline", onclick: () => run(() => invoke("secret_close", { chatId: c.id, deleteHistory: true, forget: true })) }))));
    } else if (ready) {
      parts.push(composer(c));
    }
    main.replaceChildren(...parts);
    list.scrollTop = list.scrollHeight;
  }

  async function run(fn, ok) {
    try { await fn(); if (ok) UI.toast(ok, "success"); } catch (e) { fail(e); }
    await refresh();
    if (current != null && chatOf(current)) await select(current); else if (pane) { current = null; pane.querySelector(".mg-secret-main").replaceChildren(h("p", { class: "mg-hint mg-secret-empty", text: "Choose a secret chat." })); }
  }

  function bubble(m) {
    if (m.service) return h("div", { class: "mg-secret-notice", text: m.service });
    const quoted = m.reply_to ? messages.find((x) => x.random_id === m.reply_to) : null;
    const meta = h("span", { class: "mg-secret-meta" },
      m.ttl ? h("span", { class: "mg-secret-ttl", title: "Self-destructing", text: `⏱${m.expires_at ? Math.max(0, m.expires_at - Math.floor(Date.now() / 1000)) + "s" : ttlShort(m.ttl)}` }) : null,
      time(m.date), m.out ? (m.read ? " ✓✓" : " ✓") : "");
    const el = h("div", { class: `mg-secret-bubble ${m.out ? "mg-out" : "mg-in"}`, "data-id": m.random_id },
      quoted ? h("div", { class: "mg-secret-quote", text: quoted.text || quoted.service || "Attachment" }) : null,
      m.media ? mediaBlock(m) : null,
      m.text ? h("div", { class: "mg-secret-text" }, ...rich(m.text, m.entities)) : null,
      meta);
    el.addEventListener("contextmenu", (e) => { e.preventDefault(); messageMenu(e, m); });
    return el;
  }

  function mediaBlock(m) {
    const md = m.media;
    const box = h("div", { class: `mg-secret-media mg-secret-${md.kind}` });
    if (md.kind === "sticker") {
      box.append(md.thumb ? h("img", { src: md.thumb, alt: md.label || "Sticker" }) : h("span", { class: "mg-secret-sticker", text: md.label || "Sticker" }));
      return box;
    }
    if (md.kind === "geo" || md.kind === "venue") {
      const url = `https://www.openstreetmap.org/?mlat=${md.lat}&mlon=${md.long}#map=16/${md.lat}/${md.long}`;
      box.append(h("a", { href: url, target: "_blank", rel: "noopener noreferrer", text: `📍 ${md.label || `${md.lat?.toFixed(5)}, ${md.long?.toFixed(5)}`}` }));
      return box;
    }
    if (md.kind === "contact" || md.kind === "webpage") { box.append(h("span", { text: `${md.kind === "contact" ? "👤" : "🔗"} ${md.label || ""}` })); return box; }
    if (md.thumb) box.append(h("img", { class: "mg-secret-thumb", src: md.thumb, alt: "" }));
    const label = { photo: "Photo", video: "Video", round: "Video message", voice: "Voice message", audio: md.name || "Audio", gif: "GIF", file: md.name || "File" }[md.kind] || "Attachment";
    const size = md.size ? ` · ${(md.size / 1024 / 1024).toFixed(md.size > 1048576 ? 1 : 2)} MB` : "";
    const dur = md.duration ? ` · ${Math.floor(md.duration / 60)}:${String(md.duration % 60).padStart(2, "0")}` : "";
    if (md.downloadable) {
      box.append(h("button", { class: "mg-btn mg-secret-open", text: `▶ ${label}${dur}${size}`, onclick: (e) => openMedia(m, box, e.currentTarget) }));
    } else box.append(h("span", { class: "mg-hint", text: `${label}${dur}${size}` }));
    if (md.caption) box.append(h("div", { class: "mg-secret-caption", text: md.caption }));
    return box;
  }

  async function openMedia(m, box, btn) {
    btn.disabled = true;
    btn.textContent = "Decrypting…";
    try {
      const f = await invoke("secret_open_media", { chatId: current, randomId: m.random_id });
      const bytes = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: f.mime }));
      const kind = m.media.kind;
      let el;
      if (kind === "photo" || f.mime.startsWith("image/")) el = h("img", { class: "mg-secret-full", src: url, alt: "" });
      else if (kind === "voice" || kind === "audio" || f.mime.startsWith("audio/")) el = h("audio", { controls: true, src: url });
      else if (f.mime.startsWith("video/")) el = h("video", { class: "mg-secret-full", controls: true, src: url, playsinline: true });
      else el = h("a", { href: url, download: f.name, text: `⬇ Save ${f.name}` });
      box.querySelector(".mg-secret-thumb")?.remove();
      btn.replaceWith(el);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "Retry";
      fail(e);
    }
  }

  function messageMenu(e, m) {
    const items = [
      { label: "Reply", onClick: () => { replyTo = m; paintChat(); } },
      m.text ? { label: "Copy text", onClick: () => navigator.clipboard.writeText(m.text) } : null,
      { label: "Delete for both", danger: true, onClick: async () => {
        if (!(await UI.confirm("Delete this message?", "It is deleted on both sides. This cannot be undone.", "Delete"))) return;
        run(() => invoke("secret_delete", { chatId: current, randomIds: [m.random_id] }));
      } },
    ].filter(Boolean);
    UI.contextMenu(e.clientX, e.clientY, items);
  }

  function chatMenu(e, c) {
    const items = [];
    if (c.status === "ready") {
      items.push({ label: "Change encryption key now", onClick: () => run(() => invoke("secret_rekey", { chatId: c.id }), "Key change started") });
      items.push({ label: "Clear history for both", danger: true, onClick: async () => {
        if (!(await UI.confirm("Clear history?", "Every message is deleted on both sides. This cannot be undone.", "Clear"))) return;
        run(() => invoke("secret_clear", { chatId: c.id }));
      } });
    }
    if (c.status !== "closed") {
      items.push({ label: "Close secret chat", danger: true, onClick: async () => {
        if (!(await UI.confirm("Close this secret chat?", "Neither of you can send more messages in it. The history stays on this device until you delete it.", "Close chat"))) return;
        run(() => invoke("secret_close", { chatId: c.id, deleteHistory: false, forget: false }));
      } });
    }
    items.push({ label: "Delete from this device", danger: true, onClick: async () => {
      if (!(await UI.confirm("Delete this secret chat?", "It is closed and its messages are removed from this device and, where possible, the other person's. This cannot be undone.", "Delete"))) return;
      run(() => invoke("secret_close", { chatId: c.id, deleteHistory: true, forget: true }));
    } });
    UI.contextMenu(e.clientX, e.clientY, items);
  }

  function ttlPicker(c) {
    const close = UI.modal("Self-destruct timer", [
      h("p", { class: "mg-hint", text: "New messages disappear this long after they are read, on both devices. Nothing stops the other person from photographing their screen." }),
      h("div", { class: "mg-toolbar mg-wrap" }, ...TTLS.map(([s, label]) => h("button", {
        class: `mg-btn${c.ttl === s ? " mg-primary" : ""}`, text: label,
        onclick: () => { close(); run(() => invoke("secret_set_ttl", { chatId: c.id, seconds: s })); },
      })))]);
  }

  async function keyView(c) {
    let k;
    try { k = await invoke("secret_key", { chatId: c.id }); } catch (e) { return fail(e); }
    const colors = ["#ffffff", "#d5e6f3", "#2d5775", "#2f99c9"]; // the palette official apps use for key images
    const grid = h("div", { class: "mg-secret-keygrid", role: "img", "aria-label": "Encryption key image" },
      ...k.grid.map((v) => h("span", { style: `background:${colors[v]}` })));
    UI.modal("Encryption key", [
      grid,
      h("pre", { class: "mg-raw mg-secret-keyhex", text: k.hex }),
      h("p", { text: `If this image and text look the same on ${c.peer_name}'s device, your chat is end-to-end encrypted with no one in between.` }),
      h("p", { class: "mg-hint", text: `Protocol layer ${Math.min(k.my_layer, k.peer_layer)} (theirs ${k.peer_layer}, ours ${k.my_layer}). Keys change automatically every 100 messages or week${k.rekeying ? "; a key change is in progress" : ""}.` }),
      h("p", { class: "mg-hint", text: status.warning }),
    ]);
  }

  // ---- composer -------------------------------------------------------------------------

  let lastTyping = 0;

  function composer(c) {
    const ta = h("textarea", { class: "mg-secret-input", rows: 1, placeholder: "Secret message", "aria-label": "Secret message" });
    const send = async () => {
      const text = ta.value;
      if (!text.trim()) return;
      ta.value = "";
      const reply = replyTo?.random_id || null;
      replyTo = null;
      try {
        const m = await invoke("secret_send_text", { chatId: c.id, text, replyTo: reply });
        messages.push(m);
        paintChat();
      } catch (e) { ta.value = text; fail(e); }
    };
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !document.body.classList.contains("mg-mobile")) { e.preventDefault(); send(); } });
    ta.addEventListener("input", () => {
      if (Date.now() - lastTyping > 5000) { lastTyping = Date.now(); invoke("secret_typing", { chatId: c.id }).catch(() => {}); }
    });
    const file = h("input", { type: "file", hidden: true, onchange: () => { if (file.files[0]) sendFile(c, file.files[0]); file.value = ""; } });
    return h("div", { class: "mg-secret-composer" },
      replyTo ? h("div", { class: "mg-reply-bar" }, h("span", { text: `Reply: ${replyTo.text || "attachment"}` }), h("button", { class: "mg-icon-btn", text: "✕", onclick: () => { replyTo = null; paintChat(); } })) : null,
      h("div", { class: "mg-composer-row" },
        file,
        h("button", { class: "mg-icon-btn", title: "Attach a file", text: "📎", onclick: () => file.click() }),
        h("button", { class: "mg-icon-btn", title: "Sticker", text: "😊", onclick: () => stickerPicker(c) }),
        voiceButton(c),
        ta,
        h("button", { class: "mg-btn mg-primary", text: "Send", onclick: send })));
  }

  function toB64(buf) {
    let s = "";
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  /** A ≤90px JPEG thumbnail of an image or video element, as base64. */
  function thumbOf(source, w, hgt) {
    const scale = Math.min(1, 90 / Math.max(w, hgt));
    const canvas = h("canvas", { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(hgt * scale)) });
    canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/jpeg", 0.6).split(",")[1];
    return { thumb: data, thumbW: canvas.width, thumbH: canvas.height };
  }

  async function describe(f) {
    const url = URL.createObjectURL(f);
    try {
      if (/^image\/(jpeg|png|webp)$/.test(f.type)) {
        const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = url; });
        return { kind: "photo", w: img.naturalWidth, h: img.naturalHeight, ...thumbOf(img, img.naturalWidth, img.naturalHeight) };
      }
      if (f.type.startsWith("video/")) {
        const v = await new Promise((ok, no) => { const el = h("video", { muted: true, preload: "auto", src: url }); el.onloadeddata = () => ok(el); el.onerror = no; });
        return { kind: "video", w: v.videoWidth, h: v.videoHeight, duration: Math.round(v.duration || 0), ...thumbOf(v, v.videoWidth || 1, v.videoHeight || 1) };
      }
      if (f.type.startsWith("audio/")) return { kind: "audio" };
    } catch { /* fall through: send as a file */ } finally { URL.revokeObjectURL(url); }
    return { kind: "file" };
  }

  async function sendFile(c, f, extra = {}) {
    if (f.size > 20 * 1024 * 1024) return UI.toast("Secret chats in MelloGram send files up to 20 MB for now.", "warning");
    const t = UI.toast(`Encrypting ${f.name || "file"}…`, "info");
    try {
      const info = { ...(await describe(f)), ...extra };
      const data = toB64(await f.arrayBuffer());
      const m = await invoke("secret_send_file", { chatId: c.id, file: { name: f.name || "file", mime: f.type || "application/octet-stream", data, caption: "", ...info } });
      if (current === c.id) { messages.push(m); paintChat(); }
    } catch (e) { fail(e); } finally { t?.remove?.(); }
  }

  function voiceButton(c) {
    const mime = ["audio/ogg;codecs=opus", "audio/ogg"].find((m) => window.MediaRecorder?.isTypeSupported?.(m));
    // Official apps play Ogg/Opus voice notes; without it a recording would not play there.
    if (!mime) return null;
    let rec = null;
    let started = 0;
    const btn = h("button", { class: "mg-icon-btn", title: "Record a voice message", text: "🎤" });
    btn.onclick = async () => {
      if (rec) { rec.stop(); return; }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const chunks = [];
        rec = new MediaRecorder(stream, { mimeType: mime });
        rec.ondataavailable = (e) => chunks.push(e.data);
        rec.onstop = () => {
          stream.getTracks().forEach((t) => t.stop());
          const duration = Math.round((Date.now() - started) / 1000);
          rec = null;
          btn.textContent = "🎤";
          const blob = new File(chunks, "voice.ogg", { type: "audio/ogg" });
          if (duration >= 1) sendFile(c, blob, { kind: "voice", duration });
        };
        started = Date.now();
        rec.start();
        btn.textContent = "⏹";
      } catch (e) { fail(e); }
    };
    return btn;
  }

  async function stickerPicker(c) {
    let catalog;
    try { catalog = await invoke("picker_stickers"); } catch (e) { return fail(e); }
    const items = [...(catalog.recent || []), ...(catalog.sets || []).flatMap((s) => s.items)].filter((i) => i.kind === "sticker").slice(0, 120);
    if (!items.length) return UI.toast("No still stickers to send. Animated and video stickers are not supported in secret chats yet.", "info");
    const close = UI.modal("Send a sticker", [h("div", { class: "mg-pick-grid" }, ...items.map((i) => h("button", {
      class: "mg-pick-tile", text: i.emoji || "🖼", title: i.emoji || "Sticker",
      onclick: async () => {
        close();
        try { const m = await invoke("secret_send_sticker", { chatId: c.id, docId: i.id }); messages.push(m); paintChat(); } catch (e) { fail(e); }
      },
    })))]);
  }

  // ---- starting chats -------------------------------------------------------------------

  async function start(userId, name) {
    if (!status.enabled) return open();
    try {
      const id = await invoke("secret_start", { userId: Number(userId), name });
      await refresh();
      open(id);
    } catch (e) { fail(e); }
  }

  async function newChat() {
    let people;
    try { people = await invoke("list_contacts"); } catch (e) { return fail(e); }
    const close = UI.modal("New secret chat", [
      h("p", { class: "mg-hint", text: "Choose a contact. They must accept on a Telegram app that supports secret chats (Telegram Desktop does not)." }),
      h("div", { class: "mg-secret-people" }, ...people.filter((p) => !p.bot).map((p) => h("button", { class: "mg-btn", text: p.name, onclick: () => { close(); start(p.id, p.name); } })))]);
  }

  Hooks.chatActions.set("secret-start", {
    label: "Start secret chat",
    when: (chat) => status.enabled && chat.kind === "user" && !chat.bot && Number(chat.id) > 0,
    onClick: (chat) => start(chat.id, chat.title),
  });

  window.MelloGram.Info?.extras.add((chat, info, panel) => {
    if (!status.enabled || info.kind !== "user" || info.bot || String(chat.id) === String(window.MelloGram.App?.me?.()?.id)) return;
    panel.append(h("section", { class: "mg-info-section" }, h("h4", { text: "Secret chat" }),
      h("p", { class: "mg-hint", text: "Telegram end-to-end chat, kept only on this device (experimental)." }),
      h("button", { class: "mg-btn", text: "🔒 Start secret chat", onclick: () => start(chat.id, info.title || chat.title) })));
  });

  // ---- settings page --------------------------------------------------------------------

  async function page() {
    await refresh();
    const box = h("input", { type: "checkbox", checked: status.enabled });
    box.onchange = async () => {
      if (box.checked && !(await UI.confirm("Turn on secret chats?", status.warning, "Turn on"))) { box.checked = false; return; }
      try { await invoke("secret_set_enabled", { enabled: box.checked }); } catch (e) { fail(e); }
      await refresh();
      window.MelloGram.Settings?.show?.("secret");
    };
    return [
      h("h2", { text: "Secret Chats (experimental)" }),
      h("p", { class: "mg-secret-warning", text: `⚠ ${status.warning}` }),
      h("p", { class: "mg-muted", text: "Telegram's own end-to-end chats: one-to-one, between this device and one device of the other person, interoperable with Telegram apps that support them. They are separate from the MelloGram End-to-End Overlay, which works inside ordinary chats between MelloGram users." }),
      h("label", { class: "mg-field-row" }, h("span", { text: "Enable secret chats on this device" }), box),
      h("h3", { text: "Where they live" }),
      h("p", { class: "mg-hint", text: "Keys and messages are sealed with a key unique to this install and are never included in backups, exports or other devices. Signing out or wiping this device loses them for good." }),
      status.enabled ? h("div", { class: "mg-toolbar" },
        h("button", { class: "mg-btn", text: "Open secret chats", onclick: () => { window.MelloGram.Settings?.close?.(); open(); } }),
        h("button", { class: "mg-btn mg-danger", text: `Delete all secret chats (${status.chats.length})`, onclick: async () => {
          if (!(await UI.confirm("Delete every secret chat?", "All secret chats of this account are closed and removed from this device. This cannot be undone.", "Delete all"))) return;
          try { const n = await invoke("secret_wipe"); UI.toast(`Deleted ${n} secret chat${n === 1 ? "" : "s"}.`, "success"); } catch (e) { fail(e); }
          await refresh();
          window.MelloGram.Settings?.show?.("secret");
        } })) : null,
      h("h3", { text: "Limits of this version" }),
      h("p", { class: "mg-hint", text: "Files up to 20 MB; still stickers only; screenshot notices are shown when the other side reports them but are not sent from here. Secret chats do not sync and cannot be opened in the web client." }),
    ];
  }

  window.MelloGram.Pages = window.MelloGram.Pages || {};
  window.MelloGram.Pages.secret = page;

  // ---- live events ----------------------------------------------------------------------

  Bridge.listen("mg://secret", async (ev) => {
    if (ev.type === "typing") {
      typingUntil.set(ev.chat_id, Date.now() + 6000);
      if (ev.chat_id === current) { paintChat(); setTimeout(() => current === ev.chat_id && paintChat(), 6200); }
      return;
    }
    await refresh();
    if (ev.chat_id === current && pane) {
      try { messages = await invoke("secret_history", { chatId: current }); } catch { /* chat gone */ }
      paintChat();
      if (chatOf(current)?.unread) invoke("secret_mark_read", { chatId: current }).catch(() => {});
    }
  });
  Hooks.ready.add(() => refresh());
  // Self-destruct countdowns.
  setInterval(() => { if (pane && current != null && messages.some((m) => m.expires_at)) for (const el of pane.querySelectorAll(".mg-secret-ttl")) {
    const m = messages.find((x) => x.random_id === el.closest(".mg-secret-bubble")?.dataset.id);
    if (m?.expires_at) el.textContent = `⏱${Math.max(0, m.expires_at - Math.floor(Date.now() / 1000))}s`;
  } }, 1000);
  refresh();

  window.MelloGram.Secret = { open, start, refresh, page };
})();
