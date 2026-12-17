// Telegram features beyond messaging basics, in MelloGram's own UI:
//   • emoji, sticker and GIF picker (😊 in the composer)
//   • polls and quizzes: vote, see results, create (📊)
//   • global search under the chat list (people, chats, messages)
//   • New ▾ menu: new group, new channel, contacts, Saved Messages
//   • info panel: shared media tabs, invite link, forum topics, block/unblock
//   • Settings → Telegram Privacy: who can see what, blocked users
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  };
  const fail = (e) => UI.toast(String(e?.message || e), "error");

  function insertText(text) {
    const el = $("composer");
    el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
    el.focus();
    el.dispatchEvent(new Event("input"));
  }

  // ---- emoji, sticker and GIF picker -------------------------------------------------

  const EMOJI = {
    "Smileys": "😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😙 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 💩 🤡 👻 👽 🤖",
    "Gestures": "👋 🤚 🖐 ✋ 🖖 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 👐 🤲 🤝 🙏 ✍️ 💪 🦾 🫶 👀 🧠 🫡",
    "Hearts": "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💯 💢 💥 💫 💦 💨 🔥 ✨ ⭐ 🌟 ⚡",
    "Animals": "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🦆 🦅 🦉 🦇 🐺 🐗 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🦖 🐙 🦑 🐬 🐳 🦈",
    "Food": "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🍆 🥕 🌽 🌶 🥐 🍞 🧀 🍳 🥓 🍔 🍟 🍕 🌭 🥪 🌮 🌯 🍜 🍣 🍩 🍪 🎂 🍰 🍫 🍿 ☕ 🍵 🍺 🍷 🥤",
    "Activity": "⚽ 🏀 🏈 ⚾ 🎾 🏐 🎱 🏓 🎮 🕹 🎲 🎯 🎳 🎸 🎹 🎧 🎤 🎬 🎨 🏆 🥇 🎉 🎊 🎁 🎈",
    "Objects": "📱 💻 ⌨️ 🖥 🖱 💾 📷 📹 🎥 📞 ☎️ 📺 📻 ⏰ ⌛ 💡 🔦 💸 💰 💳 💎 🔧 🔨 🛠 🔒 🔓 🔑 📌 📎 ✂️ 📝 📚 📦 ✉️ 📅 🚀 ✈️ 🚗 🏠 🌍 🌙 ☀️ 🌈 ☔ ❄️",
    "Symbols": "✅ ❌ ❓ ❗ ⚠️ 🚫 ⛔ ♻️ ➕ ➖ ✖️ ➗ 💲 ©️ ®️ ™️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🆗 🆕 🆒 🔝 🔜 ▶️ ⏸ ⏹ 🔁 🔀",
  };

  let pickerEl = null;
  let pickerTab = store.get("mg-picker-tab", "emoji");
  let catalog = null; // { recent, sets }
  let gifs = null;

  function closePicker() {
    pickerEl?.remove();
    pickerEl = null;
    document.removeEventListener("mousedown", outside, true);
  }
  function outside(e) {
    if (pickerEl && !pickerEl.contains(e.target) && e.target !== pickerBtn) closePicker();
  }

  const thumbs = new Map(); // id -> Promise<{url,lottie}>
  function pickerFile(item, part) {
    const key = `${item.id}:${part}`;
    if (!thumbs.has(key)) thumbs.set(key, Bridge.invoke("picker_file", { id: item.id, part, mime: item.mime }).catch(() => null));
    return thumbs.get(key);
  }

  /** A lazily loaded tile: thumbnail first; GIFs and video stickers play on hover. */
  function tile(item) {
    const btn = h("button", { class: `mg-pick-tile mg-pick-${item.kind}`, title: item.emoji || (item.kind === "gif" ? "GIF" : "Sticker"), "aria-label": item.emoji ? `Sticker ${item.emoji}` : item.kind === "gif" ? "GIF" : "Sticker" },
      h("span", { class: "mg-pick-fallback", text: item.emoji || (item.kind === "gif" ? "GIF" : "🖼") }));
    btn.onclick = () => sendItem(item);
    const io = new IntersectionObserver(async (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      const t = await pickerFile(item, "thumb");
      if (t?.url) btn.replaceChildren(h("img", { src: t.url, alt: "", draggable: false, loading: "lazy" }));
      if (item.kind === "gif" || item.kind === "video-sticker") {
        btn.addEventListener("mouseenter", async () => {
          const f = await pickerFile(item, "full");
          if (!f?.url || btn.querySelector("video")) return;
          btn.replaceChildren(h("video", { src: f.url, autoplay: true, loop: true, muted: true, playsInline: true }));
        }, { once: true });
      }
    }, { root: pickerEl?.querySelector(".mg-pick-body") || null });
    io.observe(btn);
    return btn;
  }

  async function sendItem(item) {
    const chat = App().currentChat();
    if (!chat) return UI.toast("Open a chat first", "info");
    closePicker();
    try {
      await Bridge.invoke("send_picker_item", { chatId: chat.id, id: item.id, replyTo: null, silent: false });
    } catch (e) { fail(e); }
  }

  function emojiBody() {
    const recent = store.get("mg-recent-emoji", []);
    const pick = (e) => {
      insertText(e);
      store.set("mg-recent-emoji", [e, ...recent.filter((x) => x !== e)].slice(0, 32));
    };
    const filter = h("input", { class: "mg-search", type: "search", placeholder: "Search emoji by group", "aria-label": "Filter emoji groups" });
    const groups = h("div");
    const paint = () => {
      const q = filter.value.trim().toLowerCase();
      const entries = [["Recent", recent.join(" ")], ...Object.entries(EMOJI)].filter(([g, list]) => list && (!q || g.toLowerCase().includes(q)));
      groups.replaceChildren(...entries.map(([g, list]) => h("section", {}, h("h5", { text: g }),
        h("div", { class: "mg-emoji-grid" }, ...list.split(" ").filter(Boolean).map((e) => h("button", { class: "mg-emoji", text: e, title: e, onclick: () => pick(e) }))))));
    };
    filter.oninput = paint;
    paint();
    return [filter, groups];
  }

  async function stickersBody(body) {
    if (!catalog) {
      body.replaceChildren(h("p", { class: "mg-hint", text: "Loading your stickers…" }));
      try { catalog = await Bridge.invoke("picker_stickers"); } catch (e) { return [h("p", { class: "mg-error", text: String(e) })]; }
    }
    const sets = [...(catalog.recent.length ? [{ id: "recent", title: "Recently used", items: catalog.recent }] : []), ...catalog.sets];
    if (!sets.length) return [h("p", { class: "mg-hint", text: "You have no sticker sets yet. Add some in any Telegram app and they show up here." })];
    return sets.map((s) => h("section", {}, h("h5", { text: s.title }), h("div", { class: "mg-pick-grid" }, ...s.items.map(tile))));
  }

  async function gifsBody(body) {
    if (!gifs) {
      body.replaceChildren(h("p", { class: "mg-hint", text: "Loading your GIFs…" }));
      try { gifs = await Bridge.invoke("picker_gifs"); } catch (e) { return [h("p", { class: "mg-error", text: String(e) })]; }
    }
    if (!gifs.length) return [h("p", { class: "mg-hint", text: "No saved GIFs. Save GIFs in any Telegram app to use them here." })];
    return [h("div", { class: "mg-pick-grid mg-pick-gifs" }, ...gifs.map(tile))];
  }

  async function showTab(tab) {
    pickerTab = tab;
    store.set("mg-picker-tab", tab);
    for (const b of pickerEl.querySelectorAll(".mg-pick-tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
    const body = pickerEl.querySelector(".mg-pick-body");
    const content = tab === "emoji" ? emojiBody() : tab === "stickers" ? await stickersBody(body) : await gifsBody(body);
    if (pickerEl && pickerTab === tab) body.replaceChildren(...content);
  }

  function openPicker() {
    if (pickerEl) return closePicker();
    const tabs = [["emoji", "Emoji"], ["stickers", "Stickers"], ["gifs", "GIFs"]];
    pickerEl = h("div", { class: "mg-picker mg-card", role: "dialog", "aria-label": "Emoji, stickers and GIFs" },
      h("div", { class: "mg-pick-tabs", role: "tablist" }, ...tabs.map(([k, label]) => h("button", { role: "tab", "data-tab": k, text: label, onclick: () => showTab(k) })),
        h("button", { class: "mg-icon-btn", title: "Reload stickers and GIFs", text: "↻", onclick: () => { catalog = null; gifs = null; thumbs.clear(); showTab(pickerTab); } })),
      h("div", { class: "mg-pick-body" }));
    ($("composer")?.closest(".mg-composer") || document.body).append(pickerEl);
    document.addEventListener("mousedown", outside, true);
    showTab(pickerTab);
  }

  const pickerBtn = h("button", { class: "mg-icon-btn", id: "open-picker", title: "Emoji, stickers and GIFs", "aria-label": "Emoji, stickers and GIFs", text: "😊", onclick: openPicker });
  const pollBtn = h("button", { class: "mg-icon-btn", id: "new-poll", title: "Create a poll", "aria-label": "Create a poll", text: "📊", onclick: () => createPoll() });
  $("composer-buttons")?.append(pickerBtn, pollBtn);
  addEventListener("keydown", (e) => { if (e.key === "Escape" && pickerEl) closePicker(); });

  // ---- polls --------------------------------------------------------------------------

  function renderPoll(m) {
    const p = m.media?.poll;
    if (!p) return null;
    const voted = (p.chosen || []).length > 0;
    const showResults = voted || p.closed;
    const total = (p.results || []).reduce((a, b) => a + b, 0) || p.voters || 0;
    const picked = new Set();
    const box = h("div", { class: `mg-poll${showResults ? " mg-poll-results" : ""}` });
    const submit = h("button", { class: "mg-btn mg-btn-small mg-primary", text: "Vote", hidden: true });
    const vote = async (options) => {
      try {
        await Bridge.invoke("vote_poll", { chatId: m.chat_id, messageId: m.id, options });
        p.chosen = options;
        p.results = (p.results?.length ? p.results : p.options.map(() => 0)).map((n, i) => n + (options.includes(i) ? 1 : 0));
        p.voters = (p.voters || 0) + (options.length ? 1 : 0);
        box.replaceWith(renderPoll(m));
      } catch (e) { fail(e); }
    };
    submit.onclick = () => vote([...picked]);
    const options = p.options.map((text, i) => {
      const n = p.results?.[i] ?? 0;
      const pct = total ? Math.round((n * 100) / total) : 0;
      const mine = p.chosen?.includes(i);
      const right = p.correct === i;
      if (showResults) {
        return h("div", { class: `mg-poll-option${mine ? " mg-mine" : ""}${p.quiz && right ? " mg-right" : ""}${p.quiz && mine && !right ? " mg-wrong" : ""}` },
          h("div", { class: "mg-poll-line" }, h("b", { text: `${pct}%` }), h("span", { text: text }), mine ? h("span", { class: "mg-muted", text: "✓" }) : null),
          h("div", { class: "mg-poll-bar" }, h("i", { style: `width:${pct}%` })));
      }
      return h("button", { class: "mg-poll-option mg-poll-choice", type: "button", onclick: (e) => {
        if (!p.multiple) return vote([i]);
        picked.has(i) ? picked.delete(i) : picked.add(i);
        e.currentTarget.classList.toggle("mg-picked", picked.has(i));
        submit.hidden = picked.size === 0;
      } }, h("span", { class: "mg-poll-radio", "aria-hidden": "true" }), h("span", { text: text }));
    });
    box.append(
      h("small", { class: "mg-muted", text: `${p.quiz ? "Quiz" : "Poll"}${p.multiple ? " · multiple answers" : ""}${p.closed ? " · closed" : ""}` }),
      h("b", { class: "mg-poll-q", text: p.question }),
      ...options,
      h("div", { class: "mg-poll-foot" },
        h("small", { class: "mg-muted", text: `${(p.voters ?? total).toLocaleString()} vote${(p.voters ?? total) === 1 ? "" : "s"}` }),
        submit,
        voted && !p.closed && !p.quiz ? h("button", { class: "mg-btn mg-btn-small", text: "Retract vote", onclick: () => vote([]) }) : null));
    return box;
  }

  function createPoll() {
    const chat = App().currentChat();
    if (!chat) return UI.toast("Open a chat first", "info");
    if (chat.kind === "user" && !chat.bot) { /* Telegram allows polls in private chats only with bots */ }
    const question = h("input", { type: "text", maxLength: 255, placeholder: "Ask a question", "aria-label": "Question" });
    const list = h("div", { class: "mg-poll-edit" });
    const addOption = (value = "") => {
      if (list.children.length >= 10) return;
      const input = h("input", { type: "text", maxLength: 100, value, placeholder: `Option ${list.children.length + 1}` });
      const radio = h("input", { type: "radio", name: "mg-quiz-right", title: "Right answer (quiz)", "aria-label": "Right answer" });
      list.append(h("div", { class: "mg-poll-edit-row" }, radio, input,
        h("button", { class: "mg-icon-btn", text: "✕", title: "Remove option", onclick: (e) => { if (list.children.length > 2) e.target.closest(".mg-poll-edit-row").remove(); } })));
      input.focus();
    };
    addOption(); addOption();
    const multiple = h("input", { type: "checkbox" });
    const quiz = h("input", { type: "checkbox" });
    const anonymous = h("input", { type: "checkbox", checked: true });
    const sync = () => { list.classList.toggle("mg-quiz", quiz.checked); if (quiz.checked) multiple.checked = false; multiple.disabled = quiz.checked; };
    quiz.onchange = sync;
    const status = h("p", { class: "mg-hint", role: "status" });
    const close = UI.modal("New poll", [
      h("label", {}, "Question", question),
      h("h4", { text: "Options" }), list,
      h("button", { class: "mg-btn mg-btn-small", text: "+ Add option", onclick: () => addOption() }),
      h("label", { class: "mg-check" }, anonymous, " Anonymous voting"),
      h("label", { class: "mg-check" }, multiple, " Multiple answers"),
      h("label", { class: "mg-check" }, quiz, " Quiz mode (pick the right answer with the circle)"),
      status,
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Send poll", onclick: async () => {
        const rows = [...list.children];
        const options = rows.map((r) => r.querySelector("input[type=text]").value.trim()).filter(Boolean);
        const correct = quiz.checked ? rows.findIndex((r) => r.querySelector("input[type=radio]").checked) : null;
        if (!question.value.trim()) return (status.textContent = "Write a question.");
        if (options.length < 2) return (status.textContent = "Add at least two options.");
        if (quiz.checked && correct < 0) return (status.textContent = "Pick the right answer.");
        try {
          await Bridge.invoke("send_poll", { chatId: chat.id, poll: { question: question.value, options, multiple: multiple.checked, anonymous: anonymous.checked, correct } });
          close();
        } catch (e) { status.textContent = String(e); }
      } })),
    ]);
    question.focus();
  }

  // ---- global search -------------------------------------------------------------------

  const results = h("div", { class: "mg-global-results", hidden: true, "aria-live": "polite" });
  $("chat-list")?.after(results);
  let searchTimer = 0;
  let searchSeq = 0;
  const personRow = (p) => h("button", { class: "mg-list-item mg-person", onclick: () => openPerson(p) },
    App().avatar(p.name, p.id, p.photo),
    h("div", { class: "mg-list-main" }, h("b", { text: p.name }),
      h("div", { class: "mg-hint", text: [p.username && `@${p.username}`, p.kind !== "user" ? p.kind : p.bot ? "bot" : window.MelloGram.Presence?.format(p.presence)].filter(Boolean).join(" · ") })));

  async function openPerson(p) {
    const known = App().chats().find((c) => String(c.id) === String(p.id));
    await App().openChat(known || { id: p.id, title: p.name, username: p.username, kind: p.kind, photo: p.photo, bot: p.bot, presence: p.presence, unread: 0 });
  }

  async function globalSearch(q) {
    const seq = ++searchSeq;
    if (q.length < 2) { results.hidden = true; return; }
    results.hidden = false;
    results.replaceChildren(h("p", { class: "mg-hint", text: "Searching Telegram…" }));
    let found;
    try { found = await Bridge.invoke("search_global", { query: q }); } catch (e) { if (seq === searchSeq) results.replaceChildren(h("p", { class: "mg-hint", text: String(e) })); return; }
    if (seq !== searchSeq) return;
    const known = new Set(App().chats().map((c) => String(c.id)));
    const people = found.chats.filter((p) => !known.has(String(p.id)));
    const titleOf = (id) => App().chats().find((c) => String(c.id) === String(id))?.title;
    results.replaceChildren(...[
      people.length ? h("h5", { text: "People and chats" }) : null,
      ...people.map(personRow),
      found.messages.length ? h("h5", { text: "Messages" }) : null,
      ...found.messages.map((m) => h("button", { class: "mg-list-item mg-found-msg", onclick: async () => {
        await openPerson({ id: m.chat_id, name: titleOf(m.chat_id) || m.display_name || m.sender_name || "Chat", kind: m.chat_id > 0 ? "user" : "group" });
        App().jumpFar(m.id);
      } }, h("div", { class: "mg-list-main" },
        h("b", { text: titleOf(m.chat_id) || m.display_name || m.sender_name || "Chat" }),
        h("div", { class: "mg-hint", text: `${m.sender_name ? `${m.sender_name}: ` : ""}${(m.text || "📎").slice(0, 120)}` }),
        h("small", { class: "mg-muted", text: new Date(m.date * 1000).toLocaleString() })))),
      !people.length && !found.messages.length ? h("p", { class: "mg-hint", text: "Nothing else found on Telegram." }) : null,
    ].filter(Boolean));
  }
  $("chat-search")?.addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(() => globalSearch(q), 450);
  });

  // ---- New ▾ menu: groups, channels, contacts, Saved Messages ----------------------------

  async function showContacts(pickMode) {
    const list = h("div", { class: "mg-list mg-contact-list" }, h("p", { class: "mg-hint", text: "Loading contacts…" }));
    const filter = h("input", { class: "mg-search", type: "search", placeholder: "Search contacts" });
    const chosen = new Set();
    let people = [];
    const paint = () => {
      const q = filter.value.trim().toLowerCase();
      list.replaceChildren(...people.filter((p) => !q || p.name.toLowerCase().includes(q) || p.username?.toLowerCase().includes(q)).map((p) => {
        if (!pickMode) return personRow(p);
        const box = h("input", { type: "checkbox", checked: chosen.has(p.id), onchange: (e) => (e.target.checked ? chosen.add(p.id) : chosen.delete(p.id)) });
        return h("label", { class: "mg-list-item mg-person" }, box, App().avatar(p.name, p.id, p.photo), h("div", { class: "mg-list-main" }, h("b", { text: p.name }), h("div", { class: "mg-hint", text: p.username ? `@${p.username}` : "" })));
      }));
      if (!people.length) list.replaceChildren(h("p", { class: "mg-hint", text: "No contacts yet." }));
    };
    filter.oninput = paint;
    Bridge.invoke("list_contacts").then((p) => { people = p; paint(); }).catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
    if (pickMode) return { nodes: [filter, list], chosen };
    const close = UI.modal("Contacts", [filter, list]);
    list.addEventListener("click", (e) => { if (e.target.closest(".mg-person")) close(); });
    return null;
  }

  async function newChat(channel) {
    const title = h("input", { type: "text", maxLength: 128, placeholder: channel ? "Channel name" : "Group name" });
    const about = h("textarea", { rows: 2, maxLength: 255, placeholder: "Description (optional)" });
    const status = h("p", { class: "mg-hint", role: "status" });
    const picker = channel ? null : await showContacts(true);
    const close = UI.modal(channel ? "New channel" : "New group", [
      h("label", {}, "Name", title), h("label", {}, "Description", about),
      picker ? h("h4", { text: "Add members" }) : h("p", { class: "mg-hint", text: "You can add subscribers and admins after creating the channel." }),
      ...(picker?.nodes || []), status,
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Create", onclick: async (e) => {
        if (!title.value.trim()) return (status.textContent = "Give it a name.");
        e.target.disabled = true;
        status.textContent = "Creating…";
        try {
          const id = await Bridge.invoke("create_chat", { request: { title: title.value, about: about.value, channel, members: [...(picker?.chosen || [])] } });
          close();
          await App().refreshChats?.();
          await openPerson({ id, name: title.value.trim(), kind: channel ? "channel" : "group" });
          UI.toast(channel ? "Channel created" : "Group created", "success");
        } catch (err) { status.textContent = String(err); e.target.disabled = false; }
      } })),
    ]);
    title.focus();
  }

  function openSaved() {
    const me = App().me();
    if (!me?.id) return UI.toast("Still signing in…", "info");
    openPerson({ id: me.id, name: "Saved Messages", kind: "user" });
  }

  const newBtn = h("button", { class: "mg-icon-btn mg-new-btn", title: "New chat, contacts, Saved Messages", "aria-label": "New chat, contacts, Saved Messages", text: "✏️", onclick: (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    UI.contextMenu(r.left, r.bottom + 4, [
      { label: "👥 New group", onClick: () => newChat(false) },
      { label: "📢 New channel", onClick: () => newChat(true) },
      { label: "📇 Contacts", onClick: () => showContacts(false) },
      { label: "➕ Add contact", onClick: () => window.MelloGram.Actions.newContact() },
      { label: "🔗 Open link or username", onClick: () => window.MelloGram.Actions.askLink() },
      { label: "🔖 Saved Messages", onClick: openSaved },
    ]);
    e.stopPropagation();
  } });
  document.querySelector(".mg-sidebar-head")?.append(newBtn);

  // ---- info panel: shared media, invite link, topics, block ---------------------------------

  const SHARED = [["media", "Media"], ["files", "Files"], ["links", "Links"], ["voice", "Voice"], ["music", "Music"], ["gifs", "GIFs"]];

  function sharedMedia(chat) {
    const body = h("div", { class: "mg-shared-body" });
    let kind = "media";
    let oldest = null;
    const more = h("button", { class: "mg-btn mg-btn-small", text: "Load more", hidden: true });
    const tabs = h("div", { class: "mg-shared-tabs", role: "tablist" }, ...SHARED.map(([k, label]) => h("button", { role: "tab", "data-kind": k, "aria-selected": String(k === kind), text: label, onclick: () => { kind = k; oldest = null; load(true); } })));
    const item = (m) => {
      const md = m.media;
      if (kind === "media" || kind === "gifs") {
        const cell = h("button", { class: "mg-shared-cell", title: new Date(m.date * 1000).toLocaleString(), onclick: () => App().jumpFar(m.id) },
          h("span", { text: md?.kind === "video" ? "▶" : "🖼" }));
        Bridge.invoke("media_file", { chatId: m.chat_id, messageId: m.id, variant: "thumb", mime: null }).then((f) => { if (f?.url) cell.replaceChildren(h("img", { src: f.url, alt: "", loading: "lazy" })); }).catch(() => {});
        return cell;
      }
      if (kind === "links") {
        const url = md?.web?.url || (m.text.match(/https?:\/\/\S+/) || [])[0];
        return h("div", { class: "mg-shared-row" }, h("b", { text: md?.web?.title || url || "Link" }),
          url ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer", text: url }) : null,
          h("button", { class: "mg-btn mg-btn-small", text: "Show in chat", onclick: () => App().jumpFar(m.id) }));
      }
      return h("button", { class: "mg-shared-row", onclick: () => App().jumpFar(m.id) },
        h("b", { text: md?.file_name || md?.title || (md?.kind === "voice" ? "Voice message" : md?.kind === "round-video" ? "Video message" : "File") }),
        h("small", { class: "mg-muted", text: [md?.performer, md?.duration ? `${Math.round(md.duration)} s` : null, md?.size ? `${(md.size / 1048576).toFixed(1)} MB` : null, new Date(m.date * 1000).toLocaleDateString()].filter(Boolean).join(" · ") }));
    };
    async function load(fresh) {
      for (const b of tabs.children) b.setAttribute("aria-selected", String(b.dataset.kind === kind));
      if (fresh) body.replaceChildren(h("p", { class: "mg-hint", text: "Loading…" }));
      let list;
      try { list = await Bridge.invoke("shared_media", { chatId: chat.id, kind, before: oldest, limit: 30 }); } catch (e) { body.replaceChildren(h("p", { class: "mg-hint", text: String(e) })); return; }
      if (fresh) body.replaceChildren();
      body.classList.toggle("mg-shared-grid", kind === "media" || kind === "gifs");
      body.append(...list.map(item));
      if (fresh && !list.length) body.append(h("p", { class: "mg-hint", text: "Nothing shared here yet." }));
      oldest = list.length ? list[list.length - 1].id : oldest;
      more.hidden = list.length < 30;
    }
    more.onclick = () => load(false);
    load(true);
    return h("section", { class: "mg-info-section mg-shared" }, h("h4", { text: "Shared" }), tabs, body, more);
  }

  async function openTopic(chat, topic) {
    const list = h("div", { class: "mg-topic-messages" }, h("p", { class: "mg-hint", text: "Loading…" }));
    const input = h("textarea", { rows: 2, placeholder: `Message ${topic.title}`, maxLength: 4096 });
    const load = async () => {
      try {
        const msgs = await Bridge.invoke("topic_history", { chatId: chat.id, topicId: topic.id, before: null });
        list.replaceChildren(...msgs.map((m) => h("div", { class: "mg-topic-msg" },
          h("b", { text: m.outgoing ? "You" : m.sender_name || "Someone" }), " ",
          h("small", { class: "mg-muted", text: new Date(m.date * 1000).toLocaleString() }),
          window.MelloGram.Media?.render(m) || null,
          h("div", { text: m.text }))));
        list.scrollTop = list.scrollHeight;
      } catch (e) { list.replaceChildren(h("p", { class: "mg-error", text: String(e) })); }
    };
    UI.modal(`# ${topic.title}`, [list, input, h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Send", onclick: async () => {
      if (!input.value.trim()) return;
      try { await Bridge.invoke("send_to_topic", { chatId: chat.id, topicId: topic.id, text: input.value }); input.value = ""; setTimeout(load, 600); } catch (e) { fail(e); }
    } }))]);
    load();
  }

  function topicsSection(chat) {
    const box = h("div", { class: "mg-topics" });
    const btn = h("button", { class: "mg-btn", text: "Topics", onclick: async () => {
      try {
        const topics = await Bridge.invoke("forum_topics", { chatId: chat.id });
        box.replaceChildren(...(topics.length ? topics.map((t) => h("button", { class: "mg-list-item mg-topic", onclick: () => openTopic(chat, t) },
          h("span", { class: "mg-topic-dot", style: `background:#${(t.color >>> 0).toString(16).padStart(6, "0").slice(-6)}` }),
          h("div", { class: "mg-list-main" }, h("b", { text: `${t.pinned ? "📌 " : ""}${t.closed ? "🔒 " : ""}${t.title}` })),
          t.unread ? h("span", { class: "mg-unread", text: t.unread }) : null,
          h("span", { class: "mg-icon-btn", role: "button", title: "Topic options", text: "⋯", onclick: (e) => { e.stopPropagation(); window.MelloGram.Actions.topicMenu(e, chat, t, () => btn.click()); } }))) : [h("p", { class: "mg-hint", text: "This group has no topics." })]));
      } catch (e) {
        box.replaceChildren(h("p", { class: "mg-hint", text: /FORUM|CHANNEL_INVALID|not a forum/i.test(String(e)) ? "Topics are off in this group." : String(e) }));
      }
    } });
    return h("section", { class: "mg-info-section" }, h("h4", { text: "Forum" }), h("div", { class: "mg-toolbar" }, btn,
      h("button", { class: "mg-btn", text: "New topic", onclick: () => window.MelloGram.Actions.newTopic(chat, () => btn.click()) })), box);
  }

  window.MelloGram.Info?.extras.add((chat, info, panel) => {
    const actions = h("div", { class: "mg-toolbar" });
    if (info.kind === "user" && String(chat.id) !== String(App().me()?.id)) {
      actions.append(h("button", { class: `mg-btn${info.blocked ? "" : " mg-danger"}`, text: info.blocked ? "Unblock" : "Block", onclick: async () => {
        if (!info.blocked && !(await UI.confirm(`Block ${info.title || chat.title}?`, "They won't be able to message or call you, or see your last seen and photo updates.", "Block"))) return;
        try { await Bridge.invoke("set_blocked", { chatId: chat.id, blocked: !info.blocked }); UI.toast(info.blocked ? "Unblocked" : "Blocked", "success"); window.MelloGram.Info.show(chat); } catch (e) { fail(e); }
      } }));
    }
    if (info.kind !== "user") {
      actions.append(h("button", { class: "mg-btn", text: "Invite link", onclick: async () => {
        try {
          const l = await Bridge.invoke("invite_link", { chatId: chat.id });
          await navigator.clipboard.writeText(l.link).catch(() => {});
          UI.modal("Invite link", [h("p", { class: "mg-qr-link", text: l.link }), h("p", { class: "mg-hint", text: `Copied.${l.usage != null ? ` Joined with it: ${l.usage}.` : ""}` }),
            h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn", text: "QR code", onclick: () => window.MelloGram.showQr(l.link, chat.title) }))]);
        } catch (e) { UI.toast(/ADMIN|RIGHT/i.test(String(e)) ? "Only admins can create invite links." : String(e), "info"); }
      } }));
    }
    const members = panel.querySelector(".mg-info-members");
    const add = [actions.children.length ? actions : null, sharedMedia(chat), info.forum ? topicsSection(chat) : null].filter(Boolean);
    if (members) members.before(...add); else panel.append(...add);
  });

  // ---- MelloZone: the community a public group or channel belongs to -------------------
  // Looked up only when asked, so opening a chat's info never contacts MelloID.

  const ZONE = "https://id.mellogram.foulfoxhacks.dev";
  window.MelloGram.Info?.extras.add((chat, info, panel) => {
    if (info.kind === "user" || !info.username) return;
    const box = h("div");
    const btn = h("button", { class: "mg-btn", text: "Find on MelloZone", onclick: async () => {
      btn.disabled = true;
      try {
        const found = await Bridge.invoke("zone_for_chat", { username: info.username });
        box.replaceChildren(...(found.length ? found.map((c) => h("div", { class: "mg-info-row" },
          h("span", { text: c.name }),
          /^https:\/\/id\.mellogram\.foulfoxhacks\.dev\/c\/[a-z0-9-]+$/.test(c.url || "") ? h("a", { href: c.url, target: "_blank", rel: "noopener noreferrer", text: "Open ↗" }) : null))
          : [h("p", { class: "mg-hint", text: "This chat isn't listed in a MelloZone community." }),
             h("a", { href: `${ZONE}/dashboard#communities`, target: "_blank", rel: "noopener noreferrer", text: "Create a community ↗" })]));
        btn.remove();
      } catch (e) { box.replaceChildren(h("p", { class: "mg-hint", text: `MelloZone couldn't be reached: ${e}` })); btn.disabled = false; }
    } });
    const section = h("section", { class: "mg-info-section" }, h("h4", { text: "MelloZone" }), btn, box,
      h("p", { class: "mg-hint" }, h("a", { href: `${ZONE}/communities`, target: "_blank", rel: "noopener noreferrer", text: "Browse communities ↗" })));
    const members = panel.querySelector(".mg-info-members");
    if (members) members.before(section); else panel.append(section);
  });

  // ---- Settings → Telegram Privacy ----------------------------------------------------

  const PRIVACY = {
    "last-seen": ["Last seen and online", "Who can see when you were last online."],
    "profile-photo": ["Profile photos", "Who can see your profile photos."],
    "phone-number": ["Phone number", "Who can see your phone number."],
    forwards: ["Forwarded messages", "Who can link to your account when forwarding your messages."],
    calls: ["Calls", "Who can call you."],
    "group-invites": ["Groups and channels", "Who can add you to groups and channels."],
    "voice-messages": ["Voice messages", "Who can send you voice and video messages (Telegram Premium sets this)."],
    bio: ["Bio", "Who can see your bio."],
    birthday: ["Birthday", "Who can see your birthday."],
  };

  async function privacyPage() {
    const list = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading your Telegram privacy settings…" }));
    const blocked = h("div", { class: "mg-list" });
    Bridge.invoke("get_privacy").then((rows) => {
      list.replaceChildren(...rows.map((r) => {
        const [label, hint] = PRIVACY[r.key] || [r.key, ""];
        const select = h("select", { "aria-label": label }, ...[["everybody", "Everybody"], ["contacts", "My contacts"], ["nobody", "Nobody"]].map(([v, t]) => h("option", { value: v, text: t, selected: v === r.level })));
        const note = h("div", { class: "mg-hint" });
        const exc = (x) => [x.allowed ? `${x.allowed} always allowed` : "", x.disallowed ? `${x.disallowed} never allowed` : ""].filter(Boolean).join(" · ");
        note.textContent = [hint, exc(r)].filter(Boolean).join(" ");
        select.onchange = async () => {
          select.disabled = true;
          try { const now = await Bridge.invoke("set_privacy", { key: r.key, level: select.value }); note.textContent = [hint, exc(now)].filter(Boolean).join(" "); UI.toast(`${label}: saved`, "success"); }
          catch (e) { fail(e); select.value = r.level; }
          select.disabled = false;
        };
        return h("div", { class: "mg-list-item" }, h("div", { class: "mg-list-main" }, h("b", { text: label }), note), select);
      }));
    }).catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
    const loadBlocked = () => Bridge.invoke("list_blocked").then((people) => {
      blocked.replaceChildren(...(people.length ? people.map((p) => h("div", { class: "mg-list-item" }, App().avatar(p.name, p.id, p.photo),
        h("div", { class: "mg-list-main" }, h("b", { text: p.name }), h("div", { class: "mg-hint", text: p.username ? `@${p.username}` : p.phone ? `+${p.phone}` : "" })),
        h("button", { class: "mg-btn", text: "Unblock", onclick: async () => { try { await Bridge.invoke("set_blocked", { chatId: p.id, blocked: false }); loadBlocked(); } catch (e) { fail(e); } } }))) : [h("p", { class: "mg-hint", text: "You haven't blocked anyone." })]));
    }).catch((e) => blocked.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
    loadBlocked();
    return [
      h("h2", { text: "Telegram Privacy" }),
      h("p", { class: "mg-hint", text: "These are your Telegram account's settings and apply in every Telegram app. Exceptions you set for specific people elsewhere are kept." }),
      list,
      h("h3", { text: "Blocked users" }),
      blocked,
    ];
  }

  window.MelloGram.Polls = { render: renderPoll, create: createPoll };
  window.MelloGram.Features = { openTopic, openPerson, privacyPage, openPicker, showContacts, newChat, openSaved, globalSearch };
})();
