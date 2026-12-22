// Telegram actions in MelloGram's own UI:
//   • t.me links, invite links and joining
//   • scheduled messages, receipts, selecting several messages
//   • bot buttons, keyboards, commands and inline bots
//   • group settings, invite links, join requests, topics, comments
//   • contacts, leaving, clearing and deleting chats
//   • Settings → Telegram Account and Chat Folders
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const $ = (id) => document.getElementById(id);
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const button = (text, onclick, cls = "") => h("button", { class: `mg-btn ${cls}`.trim(), text, onclick });
  const when = (t) => new Date(t * 1000).toLocaleString();
  const copy = (text, what = "Copied") => navigator.clipboard.writeText(text).then(() => UI.toast(what, "success"), fail);

  /** Runs an action with its button disabled; errors become a toast. */
  const busy = (fn) => async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try { await fn(e); } catch (err) { fail(err); } finally { b.disabled = false; }
  };

  /** A small form. `fields`: [key, label, options]. `save` gets the values. */
  function form(title, fields, okLabel, save, extra = []) {
    const inputs = {};
    const status = h("p", { class: "mg-hint", role: "status" });
    const rows = fields.map(([key, label, o = {}]) => {
      const el = o.rows ? h("textarea", { rows: o.rows, maxLength: o.max || 4096, placeholder: o.placeholder }) : h("input", { type: o.type || "text", maxLength: o.max || 256, placeholder: o.placeholder });
      if (o.type === "checkbox") el.checked = !!o.value; else el.value = o.value ?? "";
      inputs[key] = el;
      return o.type === "checkbox" ? h("label", { class: "mg-check" }, el, " ", label) : h("label", {}, label, el);
    });
    const close = UI.modal(title, [...rows, ...extra, status, h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: okLabel, onclick: async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      status.textContent = "";
      try {
        const values = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.type === "checkbox" ? el.checked : el.value.trim()]));
        if ((await save(values)) !== false) close();
      } catch (err) { status.textContent = String(err); }
      b.disabled = false;
    } }))]);
    Object.values(inputs)[0]?.focus();
    return close;
  }

  // ---- photos -------------------------------------------------------------------

  const CHUNK = 384 * 1024;
  const base64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  /** Asks for a picture, converts it to JPEG and stages it. Null if cancelled. */
  function pickPhoto({ square = false, max = 1280 } = {}) {
    return new Promise((resolve, reject) => {
      const input = h("input", { type: "file", accept: "image/*" });
      input.addEventListener("cancel", () => resolve(null));
      input.addEventListener("change", async () => {
        try {
          if (!input.files[0]) return resolve(null);
          const img = await createImageBitmap(input.files[0]);
          const side = Math.min(img.width, img.height);
          const [sw, sh] = square ? [side, side] : [img.width, img.height];
          const scale = Math.min(1, max / Math.max(sw, sh));
          const canvas = h("canvas", { width: Math.round(sw * scale), height: Math.round(sh * scale) });
          canvas.getContext("2d").drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
          const blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", 0.9));
          const id = await call("begin_upload", { name: "photo.jpg", size: blob.size });
          for (let at = 0; at < blob.size; at += CHUNK) await call("upload_chunk", { id, data: base64(await blob.slice(at, at + CHUNK).arrayBuffer()) });
          resolve((await call("finish_upload", { id })).path);
        } catch (e) { reject(/decod|source image/i.test(String(e)) ? "That picture can't be opened." : e); }
      });
      input.click();
    });
  }

  // ---- links and joining -----------------------------------------------------------

  // Supergroups and channels; basic groups have smaller negative ids.
  const isChannel = (c) => Number(c.id) < -1e12;
  const isTelegramLink = (url) => /^(https?:\/\/(www\.)?(t\.me|telegram\.me|telegram\.dog)\/|tg:)/i.test(url);

  function joinResult(r, name) {
    if (r.status === "requested") return UI.toast(`Request sent. An admin of ${name} has to approve it.`, "info");
    if (r.status === "needs-official-app") return UI.toast("This chat needs a verification step that only Telegram's own apps can show.", "info");
    UI.toast(`Joined ${name}`, "success");
    App().refreshChats();
    return r.chat_id;
  }

  async function openPeer(id, name) {
    if (App().chats().some((c) => String(c.id) === String(id))) return App().openChatById(id);
    const info = await call("chat_info", { chatId: id });
    await App().openPeer({ id, title: info?.title || name || "Chat", username: info?.username, kind: info?.kind || (id > 0 ? "user" : "group"), bot: info?.bot, photo: info?.photo });
  }

  async function openInvite(hash) {
    const p = await call("check_invite", { hash });
    if (p.chat_id) return openPeer(p.chat_id, p.title);
    const label = p.request_needed ? "Request to join" : "Join";
    const close = UI.modal(p.title, [
      h("p", { class: "mg-hint", text: `${p.channel ? "Channel" : "Group"} · ${p.members.toLocaleString()} ${p.channel ? "subscribers" : "members"}` }),
      p.about ? h("p", { text: p.about }) : "",
      p.paid ? h("p", { class: "mg-hint", text: "This channel is paid. Subscribe in Telegram's own app." })
        : h("div", { class: "mg-toolbar" }, button(label, busy(async () => {
          const r = await call("join_invite", { hash });
          close();
          const id = joinResult(r, p.title);
          if (id) await openPeer(id, p.title);
        }), "mg-primary")),
    ]);
  }

  /** Opens a Telegram link inside the app. False when it is some other link. */
  async function openLink(url) {
    if (window.MelloGram.Connectivity?.isProxyLink(url)) { await window.MelloGram.Connectivity.openProxyLink(url); return true; }
    if (await window.MelloGram.Bots?.openLink(url)) return true; // mini app links (bots.js)
    const t = await call("open_link", { link: url });
    if (t.kind === "other") return false;
    if (t.kind === "invite") { await openInvite(t.hash); return true; }
    await openPeer(t.chat_id);
    if (t.message) await App().jumpFar(t.message);
    if (t.start != null && await UI.confirm("Start this bot?", "The link asks to start the bot with a parameter.", "Start")) await call("start_bot", { chatId: t.chat_id, param: t.start });
    return true;
  }

  document.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href]");
    if (!a || !isTelegramLink(a.href)) return;
    e.preventDefault();
    e.stopPropagation();
    openLink(a.href).then((ok) => { if (!ok) window.open(a.href, "_blank", "noopener"); }, fail);
  }, true);

  function askLink() {
    form("Open link or username", [["link", "Link or @username", { placeholder: "https://t.me/… or @name" }]], "Open", async (v) => {
      const link = /^[A-Za-z]\w{3,}$/.test(v.link) ? `@${v.link}` : v.link;
      if (!(await openLink(link))) throw "That is not a Telegram link.";
    });
  }

  // ---- text formatting back to markers -------------------------------------------------

  const MARKS = { bold: "**", italic: "__", strike: "~~", spoiler: "||", code: "`" };
  /** Text and entities as the markers the composer understands. */
  function toMarkup(text, entities) {
    // The lossless version (richtext-core.js) also keeps underline, quotes,
    // custom emoji and escapes characters that would read as markers.
    if (window.MelloGram.RichCore) return window.MelloGram.RichCore.toMarkup(text, entities);
    const at = [];
    for (const e of entities || []) {
      const end = e.offset + e.length;
      if (MARKS[e.kind]) at.push([e.offset, 1, e.length, MARKS[e.kind]], [end, 0, -e.length, MARKS[e.kind]]);
      else if (e.kind === "pre") at.push([e.offset, 1, e.length, `\`\`\`${e.extra || ""}\n`], [end, 0, -e.length, "```"]);
      else if (e.kind === "text-url") at.push([e.offset, 1, e.length, "["], [end, 0, -e.length, `](${e.extra})`]);
    }
    // At one place: close inner before outer, then open outer before inner.
    at.sort((a, b) => a[0] - b[0] || a[1] - b[1] || b[2] - a[2]);
    let out = "";
    let last = 0;
    for (const [pos, , , mark] of at) { out += text.slice(last, pos) + mark; last = pos; }
    return out + text.slice(last);
  }

  // ---- scheduled messages --------------------------------------------------------------

  const localInput = (t) => { const d = new Date(t * 1000); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

  async function scheduledDialog(chat) {
    const list = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading…" }));
    UI.modal(`Scheduled · ${chat.title}`, [list]);
    const load = async () => {
      const msgs = await call("list_scheduled", { chatId: chat.id });
      list.replaceChildren(...(msgs.length ? msgs.map((m) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("b", { text: when(m.date) }), h("div", { text: m.text || "📎 Media" })),
        h("div", { class: "mg-toolbar" },
          button("Send now", busy(async () => { await call("send_scheduled_now", { chatId: chat.id, ids: [m.id] }); await load(); }), "mg-small"),
          button("Edit", () => form("Edit scheduled message", [["text", "Message", { rows: 4, value: toMarkup(m.text, m.entities) }], ["at", "Send at", { type: "datetime-local", value: localInput(m.date) }]], "Save", async (v) => {
            await call("edit_scheduled", { chatId: chat.id, id: m.id, text: v.text, at: Math.floor(new Date(v.at).getTime() / 1000) });
            await load();
          }), "mg-small"),
          button("Delete", busy(async () => { if (await UI.confirm("Delete scheduled message?", "It will not be sent.", "Delete")) { await call("delete_scheduled", { chatId: chat.id, ids: [m.id] }); await load(); } }), "mg-small mg-danger"))))
        : [h("p", { class: "mg-hint", text: "Nothing is scheduled in this chat." })]));
    };
    load().catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
  }

  // ---- receipts ------------------------------------------------------------------------

  async function receipts(m) {
    const box = h("div", {}, h("p", { class: "mg-hint", text: "Loading…" }));
    UI.modal("Message info", [box]);
    const person = (p, detail) => h("div", { class: "mg-list-item" }, App().avatar(p?.name || "?", p?.id || 0, p?.photo), h("div", { class: "mg-list-main" }, h("b", { text: p?.name || "Someone" }), h("div", { class: "mg-hint", text: detail })));
    try {
      const r = await call("message_receipts", { chatId: m.chat_id, messageId: m.id });
      box.replaceChildren(...[
        h("p", { class: "mg-hint", text: `Sent ${when(m.date)}${m.edit_date ? ` · edited ${when(m.edit_date)}` : ""}` }),
        r.read_at ? h("p", { text: `Read ${when(r.read_at)}` }) : null,
        r.readers.length ? h("h4", { text: `Read by ${r.readers.length}` }) : null, ...r.readers.map((x) => person(x.person, x.date ? when(x.date) : "")),
        r.reactions.length ? h("h4", { text: "Reactions" }) : null, ...r.reactions.map((x) => person(x.person, `${x.emoji === "custom" ? "Custom emoji" : x.emoji === "paid" ? "⭐" : x.emoji} · ${when(x.date)}`)),
        !r.read_at && !r.readers.length && !r.reactions.length ? h("p", { class: "mg-hint", text: "Telegram shares no read or reaction details for this message. It only does so for recent messages, in private chats where both sides allow it and in small groups." }) : null,
      ].filter(Boolean));
    } catch (e) { box.replaceChildren(h("p", { class: "mg-error", text: String(e) })); }
  }

  // ---- selecting several messages ---------------------------------------------------------

  const picked = new Map(); // id -> message
  const bar = h("div", { class: "mg-select-bar", hidden: true, role: "toolbar", "aria-label": "Selected messages" });
  $("messages").before(bar);
  function paintSelection() {
    bar.hidden = !picked.size;
    document.body.classList.toggle("mg-selecting", picked.size > 0);
    for (const el of $("messages").querySelectorAll("[data-id]")) el.classList.toggle("mg-picked", picked.has(Number(el.dataset.id)));
    if (!picked.size) return;
    const list = [...picked.values()].sort((a, b) => a.id - b.id);
    bar.replaceChildren(h("b", { text: `${list.length} selected` }),
      button("Copy", () => { copy(list.map((m) => m.text).filter(Boolean).join("\n\n")); clearSelection(); }, "mg-small"),
      button("Forward", () => { window.MelloGram.Parity.forward(list); clearSelection(); }, "mg-small"),
      button("Delete", busy(async () => {
        if (!(await UI.confirm(`Delete ${list.length} message${list.length === 1 ? "" : "s"}?`, "This deletes them for everyone where Telegram allows it.", "Delete"))) return;
        await call("delete_messages", { chatId: list[0].chat_id, ids: list.map((m) => m.id) });
        clearSelection();
      }), "mg-small mg-danger"),
      button("Cancel", clearSelection, "mg-small"));
  }
  function clearSelection() { picked.clear(); paintSelection(); }
  function toggle(m) {
    if (picked.has(m.id)) picked.delete(m.id);
    else if (picked.size >= 100) return UI.toast("You can select up to 100 messages", "info");
    else picked.set(m.id, m);
    paintSelection();
  }
  $("messages").addEventListener("click", (e) => {
    if (!picked.size) return;
    const m = App().message(e.target.closest("[data-id]")?.dataset.id);
    if (!m) return;
    e.preventDefault();
    e.stopPropagation();
    toggle(m);
  }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && picked.size) clearSelection(); });
  Hooks.messageRender.add((m, el) => { if (picked.has(m.id)) el.classList.add("mg-picked"); });

  Hooks.messageActions.set("tg-select", { label: "Select", when: (m) => !m.deleted, onClick: (m) => toggle(m) });
  Hooks.messageActions.set("tg-receipts", { label: "Info", when: (m) => !m.deleted, onClick: receipts });
  Hooks.messageActions.set("tg-stickers", {
    label: "Sticker set…", when: (m) => m.media?.kind === "sticker",
    async onClick(m) {
      try {
        const s = await call("sticker_set_of", { chatId: m.chat_id, messageId: m.id });
        if (!(await UI.confirm(s.title, s.installed ? "This sticker set is in your collection." : "Add this sticker set to your collection?", s.installed ? "Remove set" : "Add set"))) return;
        await call("install_sticker_set", { shortName: s.short_name, install: !s.installed });
        UI.toast(s.installed ? "Sticker set removed" : "Sticker set added", "success");
      } catch (e) { fail(e); }
    },
  });

  // ---- bot buttons and comments under messages --------------------------------------------

  async function press(m, b, row, column) {
    // Mini apps, games, login and buy buttons, ephemeral messages (bots.js).
    if (await window.MelloGram.Bots?.press(m, b, row, column)) return;
    if (b.kind === "url") {
      if (isTelegramLink(b.value)) { if (await openLink(b.value)) return; }
      if (!/^https?:\/\//i.test(b.value)) return UI.toast("This button opens a link MelloGram doesn't support", "info");
      // The label can say anything, so show where it really goes.
      if (await UI.confirm("Open this link?", b.value, "Open")) window.open(b.value, "_blank", "noopener");
      return;
    }
    if (b.kind === "copy") return copy(b.value);
    if (b.kind === "user") return openPeer(Number(b.value));
    if (b.kind === "switch-inline") {
      const bot = App().currentChat()?.username;
      const el = $("composer");
      el.value = `${bot ? `@${bot} ` : ""}${b.value || ""}`;
      el.focus();
      return el.dispatchEvent(new Event("input"));
    }
    if (b.kind !== "callback") return UI.toast("This button only works in Telegram's own apps (payments, games, mini apps or password checks).", "info");
    const a = await call("press_button", { chatId: m.chat_id, messageId: m.id, row, column });
    if (a.message) { if (a.alert) UI.modal("Bot", [h("p", { text: a.message })]); else UI.toast(a.message, "info"); }
    if (a.url && await UI.confirm("Open this link?", a.url, "Open")) { if (!isTelegramLink(a.url) || !(await openLink(a.url))) window.open(a.url, "_blank", "noopener"); }
  }

  Hooks.messageRender.add((m, el) => {
    if (m.buttons?.length) {
      el.append(h("div", { class: "mg-bot-buttons" }, ...m.buttons.map((row, r) => h("div", {}, ...row.map((b, c) =>
        h("button", { class: "mg-btn", text: `${b.text}${b.kind === "url" ? " ↗" : ""}`, ondblclick: (e) => e.stopPropagation(), onclick: busy(() => press(m, b, r, c)) }))))));
    }
    if (m.comments != null) {
      el.append(h("button", { class: "mg-comments-btn", text: m.comments ? `💬 ${m.comments.toLocaleString()} comment${m.comments === 1 ? "" : "s"}` : "💬 Leave a comment", onclick: busy(async () => {
        const t = await call("comments_thread", { chatId: m.chat_id, messageId: m.id });
        window.MelloGram.Features.openTopic({ id: t.chat_id }, { id: t.topic_id, title: "Comments" });
      }) }));
    }
  });

  // ---- bot keyboard, commands and inline bots ---------------------------------------------

  const keyboard = h("div", { class: "mg-bot-keyboard", hidden: true });
  const inline = h("div", { class: "mg-inline-results", hidden: true });
  document.querySelector(".mg-composer").prepend(inline, keyboard);

  const sendText = (chatId, text) => call("send_message", { request: { chat_id: chatId, text, format: false } }).then((r) => { if (r?.status === "sent") App().addMessage(r.message); });
  const dismissed = new Map(); // chat id -> id of the message whose keyboard was put away

  function paintKeyboard(chat) {
    const last = App().loadedMessages().filter((m) => !m.outgoing && m.keyboard).pop();
    const rows = last && (dismissed.get(chat.id) || 0) < last.id ? last.keyboard.rows : [];
    keyboard.hidden = !rows.length;
    keyboard.replaceChildren(...rows.map((row, r) => h("div", {}, ...row.map((text, c) => button(text, busy(async () => {
      if (last.keyboard.single_use) dismissed.set(chat.id, last.id);
      const app = last.keyboard.web_app_urls?.[r]?.[c];
      if (app && window.MelloGram.Bots) return window.MelloGram.Bots.openKeyboard(chat, app, text);
      await sendText(chat.id, text);
      paintKeyboard(chat);
    }))))));
  }

  async function botBar(chat, info) {
    const commands = await call("bot_commands", { chatId: chat.id }).catch(() => []);
    return h("section", { class: "mg-info-section" }, h("h4", { text: "Bot" }),
      h("div", { class: "mg-toolbar" }, button(info.blocked ? "Restart bot" : "Start", busy(async () => {
        if (info.blocked) await call("set_blocked", { chatId: chat.id, blocked: false });
        await call("start_bot", { chatId: chat.id, param: "" });
      }))),
      h("div", { class: "mg-list" }, ...commands.map((c) => h("button", { class: "mg-list-item", onclick: busy(() => sendText(chat.id, `/${c.command}`)) },
        h("div", { class: "mg-list-main" }, h("b", { text: `/${c.command}` }), h("div", { class: "mg-hint", text: c.description }))))));
  }

  let inlineTimer;
  let inlineSeq = 0;
  Hooks.composerInput.add((text) => {
    clearTimeout(inlineTimer);
    const seq = ++inlineSeq;
    const match = /^@(\w{3,32}) (.*)$/s.exec(text || "");
    const chat = App().currentChat();
    if (!match || !chat || !/bot$|^(gif|pic|vid|bing|wiki|imdb|youtube|music|like)$/i.test(match[1])) { inline.hidden = true; return; }
    inlineTimer = setTimeout(async () => {
      let r;
      try { r = await call("inline_query", { bot: match[1], chatId: chat.id, query: match[2] }); } catch (e) { r = { results: [], error: String(e) }; }
      if (seq !== inlineSeq || App().currentChat()?.id !== chat.id) return;
      inline.hidden = false;
      inline.replaceChildren(...(r.results.length ? r.results.map((x) => h("button", { class: "mg-list-item", onclick: busy(async () => {
        await call("send_inline_result", { chatId: chat.id, queryId: r.query_id, id: x.id, replyTo: null, silent: !!Hooks.composerFlags.silent });
        $("composer").value = "";
        $("composer").dispatchEvent(new Event("input"));
      }) }, h("div", { class: "mg-list-main" }, h("b", { text: x.title }), h("div", { class: "mg-hint", text: x.description })))) : [h("p", { class: "mg-hint", text: r.error || "No results." })]));
    }, 450);
  });

  // ---- opening a chat: join bar, mentions, keyboard ------------------------------------------

  const joinBar = h("div", { class: "mg-join-bar", hidden: true });
  document.querySelector(".mg-composer").before(joinBar);
  const mentions = h("button", { class: "mg-mentions", hidden: true, title: "Go to the next message that mentions you", text: "@" });
  $("messages").after(mentions);
  let queue = [];

  Hooks.chatOpen.add(async (chat) => {
    clearSelection();
    inline.hidden = true;
    joinBar.hidden = true;
    mentions.hidden = true;
    paintKeyboard(chat);
    const here = () => App().currentChat()?.id === chat.id;
    if (chat.mentions) {
      queue = await call("unread_mentions", { chatId: chat.id }).catch(() => []);
      if (here() && queue.length) { mentions.hidden = false; mentions.textContent = `@ ${queue.length}`; }
    }
    if (isChannel(chat) && !App().chats().some((c) => c.id === chat.id)) {
      const info = await call("chat_info", { chatId: chat.id }).catch(() => null);
      if (!here() || !info?.left) return;
      joinBar.hidden = false;
      joinBar.replaceChildren(button(info.join_by_request ? "Request to join" : info.kind === "channel" ? "Join channel" : "Join group", busy(async () => {
        if (joinResult(await call("join_chat", { chatId: chat.id }), chat.title)) joinBar.hidden = true;
      }), "mg-primary"));
    }
  });
  mentions.onclick = async () => {
    const chat = App().currentChat();
    const next = queue.shift();
    if (!chat || next == null) return;
    mentions.hidden = !queue.length;
    mentions.textContent = `@ ${queue.length}`;
    await App().jumpFar(next);
    if (!queue.length) { call("read_mentions", { chatId: chat.id }).catch(() => {}); chat.mentions = 0; App().renderChats(); }
  };
  Bridge.listen("mg://event", (ev) => {
    const chat = App().currentChat();
    if (chat && ev.type === "new-message" ? true : ev.type === "edited") setTimeout(() => { const c = App().currentChat(); if (c) paintKeyboard(c); }, 60);
  });
  Hooks.chatRender.add((chat, el) => { if (chat.mentions) el.querySelector(".mg-unread")?.before(h("span", { class: "mg-unread mg-mention-count", title: "You were mentioned", text: "@" })); });

  // ---- leaving, clearing, deleting --------------------------------------------------------------

  const gone = (chat) => { App().refreshChats(); UI.toast(`${chat.title} removed from your chats`, "success"); };
  const isSelf = (chat) => String(chat.id) === String(App().me()?.id);

  async function leave(chat) {
    if (!(await UI.confirm(`Leave ${chat.title}?`, "You will stop getting its messages. A private chat needs a new invite to come back.", "Leave"))) return;
    try { await call("leave_chat", { chatId: chat.id }); gone(chat); } catch (e) { fail(e); }
  }

  function clearHistory(chat, remove) {
    const both = h("input", { type: "checkbox" });
    const canBoth = chat.kind === "user" && !isSelf(chat) && !chat.bot;
    const close = UI.modal(remove ? `Delete the chat with ${chat.title}?` : `Clear the history of ${chat.title}?`, [
      h("p", { text: "This deletes the messages from your Telegram account on every device. It can't be undone." }),
      canBoth ? h("label", { class: "mg-check" }, both, ` Also delete for ${chat.title}`) : "",
      h("div", { class: "mg-toolbar" }, button(remove ? "Delete chat" : "Clear history", busy(async () => {
        await call("clear_history", { chatId: chat.id, keepChat: !remove, both: canBoth && both.checked });
        close();
        if (remove) gone(chat); else { App().refreshChats(); UI.toast("History cleared", "success"); }
      }), "mg-danger"), button("Cancel", () => close())),
    ]);
  }

  async function deleteForEveryone(chat) {
    form(`Delete ${chat.title} for everyone?`, [["name", `This permanently deletes the ${chat.kind === "channel" ? "channel" : "group"} and all its messages for every member. Type its name to confirm.`, {}]], "Delete forever", async (v) => {
      if (v.name !== chat.title) throw "The name doesn't match.";
      await call("delete_channel", { chatId: chat.id });
      gone(chat);
    });
  }

  Hooks.chatActions.set("tg-unread", { label: "Mark as unread", when: (c) => !c.unread, onClick: (c) => call("mark_unread", { chatId: c.id, unread: true }).then(() => { c.unread = 1; App().renderChats(); }, fail) });
  Hooks.chatActions.set("tg-scheduled", { label: "Scheduled messages…", onClick: scheduledDialog });
  Hooks.chatActions.set("tg-clear", { label: "Clear history…", when: (c) => !isChannel(c), onClick: (c) => clearHistory(c, false) });
  Hooks.chatActions.set("tg-delete", { label: "Delete chat…", danger: true, when: (c) => c.kind === "user" && !isSelf(c), onClick: (c) => clearHistory(c, true) });
  Hooks.chatActions.set("tg-leave", { label: (c) => (c.kind === "channel" ? "Leave channel…" : "Leave group…"), danger: true, when: (c) => c.kind !== "user", onClick: leave });

  // ---- contacts ------------------------------------------------------------------------------------

  function newContact() {
    form("Add contact", [["phone", "Phone number", { type: "tel", placeholder: "+1 555 123 4567" }], ["first", "First name", { max: 64 }], ["last", "Last name (optional)", { max: 64 }]], "Add", async (v) => {
      const p = await call("add_contact_by_phone", v);
      if (!p) throw "Nobody with that number is on Telegram, or their privacy settings hide it.";
      UI.toast(`${p.name} added`, "success");
      await window.MelloGram.Features.openPerson(p);
    });
  }

  function editContact(chat, info) {
    const [first, ...last] = (info.title || chat.title).split(" ");
    form(info.contact ? "Edit contact" : "Add to contacts", [["first", "First name", { max: 64, value: first }], ["last", "Last name", { max: 64, value: last.join(" ") }], ["share", "Share my phone number with them", { type: "checkbox" }]], "Save", async (v) => {
      await call("add_contact", { chatId: chat.id, first: v.first, last: v.last, sharePhone: v.share });
      App().refreshChats();
      window.MelloGram.Info.show(chat);
    });
  }

  // ---- group and channel settings -----------------------------------------------------------------------

  const TIMERS = [[0, "Off"], [86400, "1 day"], [7 * 86400, "1 week"], [31 * 86400, "1 month"], [365 * 86400, "1 year"]];
  const timerSelect = (chat, info) => {
    const now = info.auto_delete_seconds || 0;
    const opts = TIMERS.some(([s]) => s === now) ? TIMERS : [...TIMERS, [now, `${Math.round(now / 3600)} hours`]];
    const sel = h("select", {}, ...opts.map(([s, t]) => h("option", { value: String(s), text: t, selected: s === now })));
    sel.onchange = () => call("set_auto_delete", { chatId: chat.id, seconds: Number(sel.value) }).then(() => UI.toast("Auto-delete timer saved", "success"), (e) => { sel.value = String(now); fail(e); });
    return h("label", {}, "Delete new messages after", sel);
  };

  function groupSettings(chat, info) {
    const title = h("input", { maxLength: 128, value: info.title });
    const about = h("textarea", { rows: 3, maxLength: 255 });
    about.value = info.about || "";
    const channel = info.kind === "channel";
    const big = info.kind !== "group";
    const name = h("input", { maxLength: 32, placeholder: "Private", value: info.username || "" });
    const sw = (key, label, on) => {
      const box = h("input", { type: "checkbox", checked: !!on });
      box.onchange = () => call("set_chat_switch", { chatId: chat.id, switch: key, on: box.checked }).catch((e) => { box.checked = !box.checked; fail(e); });
      return h("label", { class: "mg-check" }, box, ` ${label}`);
    };
    const done = () => { UI.toast("Saved", "success"); App().refreshChats(); };
    const close = UI.modal(`Edit ${channel ? "channel" : "group"}`, [
      h("div", { class: "mg-toolbar" },
        button("Change photo", busy(async () => { const path = await pickPhoto({ square: true }); if (path) { await call("set_chat_photo", { chatId: chat.id, path }); done(); } })),
        window.MelloGram.MediaParity?.videoPhotoButton({ chatId: chat.id, done }) || "",
        info.photo ? button("Remove photo", busy(async () => { await call("set_chat_photo", { chatId: chat.id, path: null }); done(); })) : ""),
      h("label", {}, "Name", title), h("label", {}, "Description", about),
      h("div", { class: "mg-toolbar" }, button("Save", busy(async () => {
        if (title.value.trim() !== info.title) await call("set_chat_title", { chatId: chat.id, title: title.value });
        if (about.value !== (info.about || "")) await call("set_chat_about", { chatId: chat.id, about: about.value });
        if (big && info.creator && name.value.trim().replace(/^@/, "") !== (info.username || "")) await call("set_chat_username", { chatId: chat.id, name: name.value });
        close(); done(); window.MelloGram.Info.show(chat);
      }), "mg-primary")),
      big && info.creator ? h("label", {}, "Public link: t.me/", name) : "",
      timerSelect(chat, info),
      sw("protect-content", "Restrict saving and forwarding", info.protected),
      channel ? sw("signatures", "Sign messages with the author's name", info.signatures) : "",
      info.kind === "supergroup" ? sw("topics", "Topics", info.forum) : "",
      info.kind === "supergroup" && !info.username ? sw("hide-history", "Hide older messages from new members", info.history_hidden) : "",
      info.kind === "supergroup" && info.username ? sw("join-requests", "Admins approve new members", info.join_by_request) : "",
      info.creator && big ? h("div", { class: "mg-toolbar" }, button(`Delete ${channel ? "channel" : "group"}…`, () => { close(); deleteForEveryone(chat); }, "mg-danger")) : "",
    ]);
  }

  async function inviteLinks(chat) {
    const list = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading…" }));
    const load = async () => {
      const links = await call("list_invites", { chatId: chat.id });
      list.replaceChildren(...(links.length ? links.map((l) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("b", { text: l.title || l.link }), h("div", { class: "mg-hint", text: [l.title && l.link, l.permanent && "permanent", `${l.usage}${l.usage_limit ? ` of ${l.usage_limit}` : ""} joined`, l.pending && `${l.pending} waiting`, l.request_needed && "needs approval", l.expires && `expires ${when(l.expires)}`].filter(Boolean).join(" · ") })),
        h("div", { class: "mg-toolbar" }, button("Copy", () => copy(l.link, "Link copied"), "mg-small"),
          button("Revoke", busy(async () => { if (await UI.confirm("Revoke this link?", "Nobody can join with it any more.", "Revoke")) { await call("revoke_invite", { chatId: chat.id, link: l.link }); await load(); } }), "mg-small mg-danger"))))
        : [h("p", { class: "mg-hint", text: "No invite links yet." })]));
    };
    UI.modal(`Invite links · ${chat.title}`, [button("New link", () => form("New invite link", [
      ["title", "Name (optional)", { max: 32 }], ["expires", "Expires (optional)", { type: "datetime-local" }], ["limit", "Member limit (optional)", { type: "number" }], ["approve", "Admins approve new members", { type: "checkbox" }],
    ], "Create", async (v) => {
      const l = await call("create_invite", { chatId: chat.id, invite: { title: v.title, expires: v.expires ? Math.floor(new Date(v.expires).getTime() / 1000) : null, usage_limit: Number(v.limit) || null, request_needed: v.approve } });
      copy(l.link, "Link created and copied");
      await load();
    }), "mg-primary"), list]);
    load().catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
  }

  async function joinRequests(chat) {
    const list = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading…" }));
    UI.modal(`Join requests · ${chat.title}`, [list]);
    const load = async () => {
      const all = await call("join_requests", { chatId: chat.id });
      const answer = (r, approve) => busy(async () => { await call("answer_join_request", { chatId: chat.id, userId: r.person.id, approve }); await load(); });
      list.replaceChildren(...(all.length ? all.map((r) => h("div", { class: "mg-list-item" }, App().avatar(r.person.name, r.person.id, r.person.photo),
        h("div", { class: "mg-list-main" }, h("b", { text: r.person.name }), h("div", { class: "mg-hint", text: [r.about, when(r.date)].filter(Boolean).join(" · ") })),
        h("div", { class: "mg-toolbar" }, button("Approve", answer(r, true), "mg-small mg-primary"), button("Decline", answer(r, false), "mg-small")))) : [h("p", { class: "mg-hint", text: "No one is waiting." })]));
    };
    load().catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
  }

  async function addMembers(chat) {
    const people = await call("list_contacts");
    const chosen = new Set();
    const close = UI.modal(`Add members · ${chat.title}`, [
      h("div", { class: "mg-list mg-contact-list" }, ...people.map((p) => h("label", { class: "mg-list-item mg-person" }, h("input", { type: "checkbox", onchange: (e) => (e.target.checked ? chosen.add(p.id) : chosen.delete(p.id)) }), App().avatar(p.name, p.id, p.photo), h("b", { text: p.name })))),
      people.length ? "" : h("p", { class: "mg-hint", text: "You have no contacts to add." }),
      h("div", { class: "mg-toolbar" }, button("Add", busy(async () => {
        if (!chosen.size) return;
        const missed = await call("add_members", { chatId: chat.id, members: [...chosen] });
        close();
        UI.toast(missed ? `${missed} could not be added because of their privacy settings. Send them an invite link instead.` : "Members added", missed ? "info" : "success");
      }), "mg-primary")),
    ]);
  }

  // ---- topics ----------------------------------------------------------------------------------------------

  const newTopic = (chat, done) => form("New topic", [["title", "Name", { max: 128 }]], "Create", async (v) => { await call("create_topic", { chatId: chat.id, title: v.title }); done(); });
  function topicMenu(e, chat, t, done) {
    const run = (cmd, args) => call(cmd, { chatId: chat.id, topicId: t.id, ...args }).then(done, fail);
    UI.contextMenu(e.clientX, e.clientY, [
      { label: "Rename…", onClick: () => form("Rename topic", [["title", "Name", { max: 128, value: t.title }]], "Save", async (v) => { await call("edit_topic", { chatId: chat.id, topicId: t.id, title: v.title, closed: null }); done(); }) },
      { label: t.closed ? "Reopen" : "Close", onClick: () => run("edit_topic", { title: null, closed: !t.closed }) },
      { label: t.pinned ? "Unpin" : "Pin", onClick: () => run("pin_topic", { pinned: !t.pinned }) },
      { label: "Delete…", danger: true, onClick: async () => { if (await UI.confirm(`Delete ${t.title}?`, "This deletes the topic and all its messages for everyone. It can't be undone.", "Delete")) run("delete_topic", {}); } },
    ]);
  }

  // ---- info panel ---------------------------------------------------------------------------------------------

  window.MelloGram.Info?.extras.add((chat, info, panel) => {
    const bar = h("div", { class: "mg-toolbar" });
    const add = (text, fn, cls) => bar.append(button(text, fn, cls));
    add("Scheduled", () => scheduledDialog(chat));
    const extra = [];
    if (info.kind === "user" && !isSelf(chat)) {
      if (!info.bot) {
        add(info.contact ? "Edit contact" : "Add to contacts", () => editContact(chat, info));
        if (info.contact) add("Remove contact", busy(async () => { if (await UI.confirm(`Remove ${info.title} from your contacts?`, "Your chat stays.", "Remove")) { await call("delete_contact", { chatId: chat.id }); window.MelloGram.Info.show(chat); } }));
      }
      extra.push(timerSelect(chat, info));
    }
    if (info.kind !== "user") {
      if (info.admin) {
        add("Edit", () => groupSettings(chat, info));
        add("Invite links", () => inviteLinks(chat));
        if (info.join_requests) add(`Join requests (${info.join_requests})`, () => joinRequests(chat));
        if (info.pinned_message_id) add("Unpin all", busy(async () => { if (await UI.confirm("Unpin all messages?", "They are unpinned for everyone.", "Unpin")) { await call("unpin_all", { chatId: chat.id }); window.MelloGram.Info.show(chat); } }));
      }
      if (info.kind !== "channel" && !info.left) add("Add members", busy(() => addMembers(chat)));
      if (!info.left) add(info.kind === "channel" ? "Leave channel" : "Leave group", () => leave(chat), "mg-danger");
    }
    const section = h("section", { class: "mg-info-section mg-tg-actions" }, h("h4", { text: "Actions" }), bar, ...extra);
    const members = panel.querySelector(".mg-info-members");
    if (members) members.before(section); else panel.append(section);
    if (info.bot) botBar(chat, info).then((el) => { if (section.isConnected) section.after(el); }).catch(() => {});
  });

  // ---- Settings → Telegram Account ------------------------------------------------------------------------------

  async function accountPage() {
    const page = h("div", { class: "mg-settings-section" }, h("h2", { text: "Telegram Account" }));
    let p;
    try { p = await call("own_profile"); } catch (e) { page.append(h("p", { class: "mg-error", text: String(e) })); return page; }
    const first = h("input", { maxLength: 64, value: p.first_name });
    const last = h("input", { maxLength: 64, value: p.last_name });
    const about = h("textarea", { rows: 3, maxLength: p.premium ? 140 : 70 });
    about.value = p.about;
    const user = h("input", { maxLength: 33, value: p.username, placeholder: "No username" });
    const ttl = h("select", {}, ...[[30, "1 month"], [90, "3 months"], [180, "6 months"], [365, "1 year"], [548, "18 months"], [730, "2 years"], [p.delete_after_days, `${p.delete_after_days} days`]]
      .filter(([d], i, all) => all.findIndex((x) => x[0] === d) === i).map(([d, t]) => h("option", { value: String(d), text: t, selected: d === p.delete_after_days })));
    ttl.onchange = () => call("set_account_ttl", { days: Number(ttl.value) }).then(() => UI.toast("Saved", "success"), (e) => { ttl.value = String(p.delete_after_days); fail(e); });
    const logins = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading…" }));
    const loadLogins = async () => {
      const list = await call("list_web_logins");
      logins.replaceChildren(...(list.length ? list.map((w) => h("div", { class: "mg-list-item" }, h("div", { class: "mg-list-main" }, h("b", { text: w.domain }), h("div", { class: "mg-hint", text: [w.browser, w.platform, w.region, `active ${when(w.active)}`].filter(Boolean).join(" · ") })),
        button("Sign out", busy(async () => { await call("end_web_login", { hash: w.hash }); await loadLogins(); }), "mg-small"))) : [h("p", { class: "mg-hint", text: "No websites are signed in with your Telegram account." })]));
    };
    loadLogins().catch((e) => logins.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
    const photo = App().avatar([p.first_name, p.last_name].join(" ").trim() || "?", p.id, p.photo);
    const reload = () => window.MelloGram.Settings?.open?.("tgaccount");
    page.append(
      h("p", { class: "mg-hint", text: "Changes here go to your Telegram account and show in every Telegram app." }),
      h("div", { class: "mg-toolbar" }, photo,
        button("Change photo", busy(async () => { const path = await pickPhoto({ square: true }); if (path) { await call("set_profile_photo", { path }); UI.toast("Photo updated", "success"); reload(); } })),
        window.MelloGram.MediaParity?.videoPhotoButton({ done: reload }) || "",
        p.photo ? button("Remove photo", busy(async () => { if (await UI.confirm("Remove your profile photo?", "Your previous photo, if you have one, becomes current.", "Remove")) { await call("delete_profile_photo"); reload(); } })) : ""),
      h("label", {}, "First name", first), h("label", {}, "Last name", last), h("label", {}, "Bio", about),
      h("div", { class: "mg-toolbar" }, button("Save profile", busy(async () => { await call("edit_profile", { profile: { first_name: first.value, last_name: last.value, about: about.value } }); UI.toast("Profile saved", "success"); }), "mg-primary")),
      h("label", {}, "Username", user),
      h("div", { class: "mg-toolbar" }, button("Save username", busy(async () => { await call("set_username", { name: user.value }); UI.toast(user.value.trim() ? "Username saved" : "Username removed", "success"); }))),
      p.phone ? h("p", { class: "mg-hint", text: `Phone: +${p.phone}. Change the number in Telegram's own app.` }) : "",
      h("h3", { text: "Drafts" }),
      h("label", { class: "mg-check" }, h("input", { type: "checkbox", checked: App().draftSync.get(), onchange: (e) => App().draftSync.set(e.target.checked) }), " Keep unsent messages in sync with my other devices"),
      h("p", { class: "mg-hint", text: "Drafts in chats that use the end-to-end overlay always stay on this device." }),
      h("h3", { text: "Stories" }),
      h("label", { class: "mg-check" }, h("input", { type: "checkbox", checked: window.MelloGram.Stories.get(), onchange: (e) => window.MelloGram.Stories.set(e.target.checked) }), " Show stories above the chat list"),
      h("div", { class: "mg-toolbar" }, button("Post a story", () => window.MelloGram.Stories.post())),
      h("h3", { text: "Delete my account if I'm away for" }), ttl,
      h("h3", { text: "Websites signed in with Telegram" }), logins);
    return page;
  }

  // ---- Settings → Chat Folders --------------------------------------------------------------------------------------

  const KINDS = [["contacts", "Contacts"], ["non_contacts", "Non-contacts"], ["groups", "Groups"], ["broadcasts", "Channels"], ["bots", "Bots"]];

  async function foldersPage() {
    const list = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading…" }));
    const page = h("div", { class: "mg-settings-section" }, h("h2", { text: "Chat Folders" }), h("p", { class: "mg-hint", text: "Folders are stored in your Telegram account and show in every Telegram app." }),
      h("div", { class: "mg-toolbar" }, button("New folder", () => editFolder(null, load), "mg-primary")), list);
    async function load() {
      const folders = (await call("chat_folders")).filter((f) => f.id);
      const move = (i, by) => busy(async () => {
        const ids = folders.map((f) => f.id);
        [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
        await call("order_folders", { ids });
        await load();
      });
      list.replaceChildren(...(folders.length ? folders.map((f, i) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("b", { text: `${f.emoticon || "📁"} ${f.title}` }), h("div", { class: "mg-hint", text: [...KINDS.filter(([k]) => f[k]).map(([, t]) => t), f.include.length + f.pinned.length ? `${f.include.length + f.pinned.length} chat${f.include.length + f.pinned.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ") })),
        h("div", { class: "mg-toolbar" }, i ? button("↑", move(i, -1), "mg-small") : "", i < folders.length - 1 ? button("↓", move(i, 1), "mg-small") : "",
          button("Edit", () => editFolder(f, load), "mg-small"),
          button("Delete", busy(async () => { if (await UI.confirm(`Delete the folder ${f.title}?`, "Your chats stay where they are.", "Delete")) { await call("delete_folder", { id: f.id }); await load(); } }), "mg-small mg-danger")))) : [h("p", { class: "mg-hint", text: "You have no folders yet." })]));
      App().refreshChats();
    }
    load().catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
    return page;
  }

  function editFolder(f, done) {
    const base = f || { id: 0, title: "", emoticon: null, include: [], exclude: [], pinned: [] };
    const chats = App().chats();
    // Chats that are not loaded keep their place in the folder.
    const pickList = (selected) => {
      const set = new Set(selected.map(String));
      const box = h("div", { class: "mg-list mg-contact-list" }, ...chats.map((c) => h("label", { class: "mg-list-item" }, h("input", { type: "checkbox", checked: set.has(String(c.id)), onchange: (e) => (e.target.checked ? set.add(String(c.id)) : set.delete(String(c.id))) }), h("span", { text: c.title }))));
      return { box, read: () => [...set].map(Number) };
    };
    const inc = pickList([...base.pinned, ...base.include]);
    const exc = pickList(base.exclude);
    form(f ? "Edit folder" : "New folder", [["title", "Name", { max: 12, value: base.title }],
      ...KINDS.map(([k, t]) => [k, t, { type: "checkbox", value: base[k] }]),
      ["exclude_muted", "Leave out muted chats", { type: "checkbox", value: base.exclude_muted }], ["exclude_read", "Leave out read chats", { type: "checkbox", value: base.exclude_read }]], "Save", async (v) => {
      const chosen = inc.read();
      const pinned = base.pinned.filter((id) => chosen.includes(Number(id)));
      const include = chosen.filter((id) => !pinned.map(Number).includes(id));
      await call("save_folder", { folder: { ...v, id: base.id, emoticon: base.emoticon, pinned, include, exclude: exc.read().filter((id) => !chosen.includes(id)) } });
      await done();
    }, [h("details", { open: !!(base.include.length + base.pinned.length) }, h("summary", { text: "Always include" }), inc.box), h("details", {}, h("summary", { text: "Never include" }), exc.box)]);
  }

  window.MelloGram.Actions = { accountPage, foldersPage, toMarkup, openLink, askLink, newContact, newTopic, topicMenu, pickPhoto, scheduledDialog, isTelegramLink, form, openPeer };
})();
