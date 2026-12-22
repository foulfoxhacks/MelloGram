// Telegram-parity features, modelled on what Telegram Desktop and Android
// offer (formatted text, reactions, forwarding, pinned messages, in-chat
// search, mute, archive). Behaviour was studied from the official clients;
// this is MelloGram's own implementation on top of the app's hooks.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const $ = (id) => document.getElementById(id);

  // ---- formatted text (Telegram message entities) ---------------------------------
  //
  // Entity offsets are UTF-16 code units, which is exactly how JavaScript
  // indexes strings, so they map straight onto `text`.

  const SAFE_LINK = /^(https?:\/\/|tg:\/\/|mailto:)/i;

  function wrap(kind, extra, child, segText) {
    switch (kind) {
      case "bold": return h("strong", {}, child);
      case "italic": return h("em", {}, child);
      case "underline": return h("u", {}, child);
      case "strike": return h("s", {}, child);
      case "code": return h("code", {}, child);
      case "pre": return h("pre", { class: "mg-pre", "data-lang": extra || "" }, highlightCode(child, extra));
      case "blockquote": return h("blockquote", { class: extra === "collapsed" ? "mg-quote mg-quote-collapsed" : "mg-quote" }, child);
      case "custom-emoji": return h("span", { class: "mg-custom-emoji", "data-emoji-id": extra || "", title: "Custom emoji" }, child);
      case "spoiler": return h("span", { class: "mg-spoiler", title: "Spoiler — click to reveal (Ctrl+click reveals all)", onclick: (e) => {
        e.stopPropagation();
        if (e.ctrlKey || e.metaKey) for (const s of document.querySelectorAll("#messages .mg-spoiler")) s.classList.add("mg-revealed");
        e.currentTarget.classList.add("mg-revealed");
      } }, child);
      case "text-url": return SAFE_LINK.test(extra || "") ? h("a", { href: extra, target: "_blank", rel: "noopener noreferrer", title: extra }, child) : child;
      case "url": {
        const href = /^https?:\/\//i.test(segText) ? segText : `https://${segText}`;
        return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, child);
      }
      case "email": return h("a", { href: `mailto:${segText}` }, child);
      case "mention": return h("a", { href: `https://t.me/${segText.replace(/^@/, "")}`, target: "_blank", rel: "noopener noreferrer", class: "mg-mention" }, child);
      case "mention-name": return h("span", { class: "mg-mention", title: `User ${extra || ""}` }, child);
      case "hashtag": case "cashtag": case "bot-command": return h("span", { class: "mg-hashtag" }, child);
      default: return child;
    }
  }

  /** Syntax highlighting for code blocks (Prism grammars, the same ones
   *  Telegram Desktop's libprisma uses). Prism escapes the code it emits. */
  function highlightCode(child, lang) {
    const code = h("code", {}, child);
    const key = String(lang || "").toLowerCase();
    const P = window.Prism;
    const grammar = P?.languages?.[key] || P?.languages?.[{ js: "javascript", ts: "typescript", py: "python", rs: "rust", sh: "bash", shell: "bash", yml: "yaml", "c++": "cpp", "c#": "csharp", cs: "csharp", md: "markdown", kt: "kotlin" }[key]];
    if (grammar && child.nodeType === Node.TEXT_NODE && child.textContent.length < 20000) {
      code.innerHTML = P.highlight(child.textContent, grammar, key);
      code.className = `language-${key}`;
    }
    return code;
  }
  window.MelloGram.highlightCode = highlightCode;

  function renderEntities(text, entities) {
    const n = text.length;
    const ents = entities.filter((e) => e.offset < n && e.length > 0).map((e) => ({ ...e, end: Math.min(n, e.offset + e.length) }));
    const cuts = new Set([0, n]);
    for (const e of ents) { cuts.add(e.offset); cuts.add(e.end); }
    const points = [...cuts].sort((a, b) => a - b);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < points.length - 1; i++) {
      const [a, b] = [points[i], points[i + 1]];
      if (a === b) continue;
      let segText = text.slice(a, b);
      // The line break after a quote or code block is the block's own edge.
      const before = frag.lastChild;
      if (before?.dataset?.ent != null && segText.startsWith("\n") && !ents.some((e) => e.offset <= a && e.end >= b)) segText = segText.slice(1);
      if (!segText) continue;
      let node = document.createTextNode(segText);
      // Outermost entity first (longest / earliest), so nesting reads naturally.
      const active = ents.filter((e) => e.offset <= a && e.end >= b).sort((x, y) => (y.end - y.offset) - (x.end - x.offset));
      for (const e of active.reverse()) {
        node = wrap(e.kind, e.extra, node, text.slice(e.offset, e.end));
        if ((e.kind === "blockquote" || e.kind === "pre") && node.nodeType === 1) node.dataset.ent = ents.indexOf(e);
      }
      // A quote or code block cut into pieces by formatting inside it is one block.
      const prev = frag.lastChild;
      if (prev?.dataset?.ent != null && prev.dataset.ent === node.dataset?.ent) prev.append(...node.childNodes);
      else frag.append(node);
    }
    return frag;
  }

  // ---- reactions --------------------------------------------------------------------

  const QUICK = ["👍", "❤", "🔥", "😂", "😮", "😢", "🎉", "👏", "🤔", "👎", "🙏", "💯"];

  async function react(m, emoji) {
    try {
      await Bridge.invoke("react_message", { chatId: m.chat_id, messageId: m.id, emoji });
      // Optimistic local update: drop your old reaction, add the new one.
      const list = (m.reactions || []).map((r) => ({ ...r }));
      for (const r of list) if (r.chosen) { r.chosen = false; r.count -= 1; }
      if (emoji) {
        const hit = list.find((r) => r.emoji === emoji);
        if (hit) { hit.count += 1; hit.chosen = true; } else list.push({ emoji, count: 1, chosen: true });
      }
      const live = App().loadedMessages().find((x) => x.id === m.id && x.chat_id === m.chat_id);
      if (live) { live.reactions = list.filter((r) => r.count > 0); App().rerenderMessages(); }
    } catch (e) { UI.toast(String(e), "error"); }
  }

  function reactionPicker(m) {
    const close = UI.modal("React", [h("div", { class: "mg-react-grid" }, ...QUICK.map((e) => h("button", { class: "mg-react-pick", text: e, title: e, onclick: () => { close(); react(m, e); } }))),
      (m.reactions || []).some((r) => r.chosen) ? h("button", { class: "mg-btn", text: "Remove my reaction", onclick: () => { close(); react(m, null); } }) : null]);
  }

  Hooks.messageRender.add((m, el) => {
    if (m.entities?.length && !m.classes?.includes("mg-e2e")) {
      const t = el.querySelector(".mg-text");
      if (t) t.replaceChildren(renderEntities(m.text, m.entities));
    }
    if (m.pinned) el.classList.add("mg-pinned-msg");
    if (m.reactions?.length) {
      el.querySelector(".mg-meta")?.before(h("div", { class: "mg-reactions" }, ...m.reactions.map((r) => h("button", {
        class: `mg-reaction${r.chosen ? " mg-chosen" : ""}`,
        title: r.chosen ? "Your reaction — click to remove" : "React with this",
        disabled: r.emoji === "custom" || r.emoji === "paid",
        onclick: (e) => { e.stopPropagation(); react(m, r.chosen ? null : r.emoji); },
      }, `${r.emoji === "custom" ? "✨" : r.emoji === "paid" ? "⭐" : r.emoji} ${r.count}`))));
    }
  });

  // ---- message actions: react, forward, pin -------------------------------------------

  Hooks.messageActions.set("parity-react", { label: "React…", onClick: (m) => reactionPicker(m) });
  // Translate (Telegram's translator, like Desktop's lib_translate). The result
  // shows under the original; nothing is sent to anyone.
  const translations = new Map(); // "chat:id" -> { lang, text, entities }
  const userLang = () => (navigator.language || "en").toLowerCase().split("-")[0].replace(/[^a-z]/g, "").slice(0, 2) || "en";
  Hooks.messageActions.set("parity-translate", {
    label: "Translate",
    onClick: async (m) => {
      if (!m.text) return UI.toast("Nothing to translate in this message", "info");
      const key = `${m.chat_id}:${m.id}`;
      try {
        const lang = userLang();
        const t = await Bridge.invoke("translate_message", { chatId: m.chat_id, messageId: m.id, toLang: lang });
        if (!t) return;
        translations.set(key, { lang, ...t });
        App().rerenderMessages();
      } catch (e) { UI.toast(`Translation failed: ${e}`, "error"); }
    },
  });
  Hooks.messageRender.add((m, el) => {
    const t = translations.get(`${m.chat_id}:${m.id}`);
    if (!t) return;
    const box = h("div", { class: "mg-translation" },
      h("small", { text: `Translated to ${t.lang.toUpperCase()} ` }, h("button", { class: "mg-link-btn", text: "Hide", onclick: (e) => { e.stopPropagation(); translations.delete(`${m.chat_id}:${m.id}`); App().rerenderMessages(); } })),
      h("div", {}, t.entities?.length ? renderEntities(t.text, t.entities) : t.text));
    el.querySelector(".mg-meta")?.before(box);
  });

  Hooks.messageActions.set("parity-forward", { label: "Forward…", onClick: (m) => forward(m) });
  Hooks.messageActions.set("parity-pin", {
    label: "Pin / unpin",
    onClick: async (m) => {
      try {
        await Bridge.invoke("pin_message", { chatId: m.chat_id, messageId: m.id, pinned: !m.pinned, silent: true });
        UI.toast(m.pinned ? "Unpinned" : "Pinned", "success");
        const live = App().loadedMessages().find((x) => x.id === m.id);
        if (live) { live.pinned = !m.pinned; App().rerenderMessages(); }
        loadPinned(App().currentChat());
      } catch (e) { UI.toast(String(e), "error"); }
    },
  });

  /** Forwards one message, or several from the same chat. */
  function forward(m) {
    const list0 = Array.isArray(m) ? m : [m];
    if (list0.some((x) => x.protected)) return UI.toast("This chat doesn't allow forwarding", "info");
    m = list0[0];
    const ids = list0.map((x) => x.id).sort((a, b) => a - b);
    const picked = new Set();
    const search = h("input", { type: "search", placeholder: "Search chats", autocomplete: "off" });
    const list = h("div", { class: "mg-forward-list" });
    const hide = h("input", { type: "checkbox", id: "mg-fwd-hide" });
    const go = h("button", { class: "mg-btn mg-primary", text: "Forward", disabled: true });
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren(...App().chats().filter((c) => !q || c.title.toLowerCase().includes(q)).slice(0, 80).map((c) => h("label", { class: "mg-forward-row" },
        h("input", { type: "checkbox", checked: picked.has(c.id), onchange: (e) => { e.target.checked ? picked.add(c.id) : picked.delete(c.id); go.disabled = !picked.size; go.textContent = picked.size > 1 ? `Forward to ${picked.size} chats` : "Forward"; } }),
        h("span", { text: c.title }))));
    };
    search.addEventListener("input", draw);
    draw();
    const close = UI.modal(ids.length > 1 ? `Forward ${ids.length} messages` : "Forward message", [search, list,
      h("label", { class: "mg-forward-opt" }, hide, " Hide sender's name"), h("div", { class: "mg-toolbar" }, go)]);
    go.onclick = async () => {
      go.disabled = true;
      try {
        const n = await Bridge.invoke("forward_messages", { request: { from_chat: m.chat_id, ids, to_chats: [...picked].slice(0, 20), hide_sender: hide.checked } });
        close();
        UI.toast(`Forwarded to ${n} chat${n === 1 ? "" : "s"}`, "success");
      } catch (e) { go.disabled = false; UI.toast(String(e), "error"); }
    };
    search.focus();
  }

  // ---- chat actions: mute, archive ----------------------------------------------------

  Hooks.chatActions.set("parity-mute", {
    label: (c) => (c.muted ? "Unmute on all devices" : "Mute on all devices…"),
    onClick: async (c) => {
      if (c.muted) return mute(c, null);
      const close = UI.modal(`Mute ${c.title}`, [h("div", { class: "mg-toolbar mg-wrap" },
        ...[["For 1 hour", 60], ["For 8 hours", 480], ["For 2 days", 2880], ["Forever", 0]].map(([label, min]) =>
          h("button", { class: "mg-btn", text: label, onclick: () => { close(); mute(c, min); } })))]);
    },
  });
  async function mute(c, minutes) {
    try {
      await Bridge.invoke("mute_chat", { chatId: c.id, minutes });
      c.muted = minutes !== null;
      App().renderChats();
      UI.toast(c.muted ? "Muted" : "Unmuted", "success");
    } catch (e) { UI.toast(String(e), "error"); }
  }

  Hooks.chatActions.set("parity-archive", {
    label: (c) => (c.archived ? "Unarchive" : "Archive"),
    onClick: async (c) => {
      try {
        await Bridge.invoke("archive_chat", { chatId: c.id, archived: !c.archived });
        c.archived = !c.archived;
        App().renderChats();
        UI.toast(c.archived ? "Moved to Archived chats" : "Moved back to your chats", "success");
      } catch (e) { UI.toast(String(e), "error"); }
    },
  });

  // Archived chats sit behind one row at the top of the list, like Telegram.
  const archiveRow = h("button", { class: "mg-archive-row", hidden: true, onclick: () => {
    document.body.classList.toggle("mg-show-archived");
    updateArchiveRow();
  } });
  $("chat-list")?.before(archiveRow);
  let archivedCount = 0;
  let countTimer = null;
  function updateArchiveRow() {
    archiveRow.hidden = archivedCount === 0;
    archiveRow.textContent = document.body.classList.contains("mg-show-archived")
      ? `▾ Hide archived chats (${archivedCount})`
      : `🗄 Archived chats (${archivedCount})`;
  }
  Hooks.chatRender.add((c, el) => {
    if (c.archived) el.classList.add("mg-archived");
    if (c.muted) el.classList.add("mg-muted-chat");
    clearTimeout(countTimer);
    countTimer = setTimeout(() => { archivedCount = App().chats().filter((x) => x.archived).length; updateArchiveRow(); }, 0);
  });

  // ---- pinned message bar and in-chat search ------------------------------------------

  const pinnedBar = h("button", { class: "mg-pinned-bar", hidden: true });
  const header = document.querySelector(".mg-chat-header");
  header?.after(pinnedBar);
  const searchBtn = h("button", { class: "mg-icon-btn mg-search-btn", title: "Search in this chat", text: "🔍", onclick: () => openSearch() });
  header?.append(searchBtn);

  async function loadPinned(chat) {
    pinnedBar.hidden = true;
    if (!chat) return;
    try {
      const info = await Bridge.invoke("chat_info", { chatId: chat.id });
      if (App().currentChat()?.id !== chat.id || !info?.pinned_message_id) return;
      const id = info.pinned_message_id;
      let m = App().loadedMessages().find((x) => x.id === id);
      if (!m) m = await Bridge.invoke("get_message", { chatId: chat.id, messageId: id }).catch(() => null);
      if (App().currentChat()?.id !== chat.id) return;
      const what = m ? (m.text || (m.media?.kind ? `[${m.media.kind}]` : "Media")) : "Tap to jump to it";
      pinnedBar.replaceChildren(h("b", { text: "📌 Pinned message" }), h("span", { text: what.replace(/\s+/g, " ").slice(0, 120) }));
      pinnedBar.onclick = () => App().jumpFar(id);
      pinnedBar.hidden = false;
    } catch { /* no rights / offline */ }
  }
  Hooks.chatOpen.add((chat) => loadPinned(chat));

  function openSearch() {
    const chat = App().currentChat();
    if (!chat) return;
    const input = h("input", { type: "search", placeholder: `Search in ${chat.title}`, autocomplete: "off" });
    const results = h("div", { class: "mg-search-results" });
    let timer;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const q = input.value.trim();
        if (q.length < 2) { results.replaceChildren(); return; }
        results.replaceChildren(h("p", { class: "mg-hint", text: "Searching…" }));
        try {
          const found = (await Bridge.invoke("search_chat", { chatId: chat.id, query: q, limit: 50 })) || [];
          results.replaceChildren(...(found.length ? found.map((m) => h("button", {
            class: "mg-search-hit",
            onclick: () => {
              close();
              App().jumpFar(m.id);
            },
          }, h("small", { text: `${m.sender_name || (m.outgoing ? "You" : "")} · ${new Date(m.date * 1000).toLocaleString()}` }), h("span", { text: (m.text || "Media").slice(0, 200) })))
            : [h("p", { class: "mg-hint", text: "No messages found." })]));
        } catch (e) { results.replaceChildren(h("p", { class: "mg-error", text: String(e) })); }
      }, 300);
    });
    const close = UI.modal("Search messages", [input, results]);
    input.focus();
  }

  // ---- composer hint ------------------------------------------------------------------
  const composer = $("composer");
  if (composer && !composer.title) composer.title = "Formatting: **bold**  __italic__  ~~strike~~  ||spoiler||  `code`  ```block```  [text](https://link)";

  window.MelloGram.Parity = { renderEntities, react, forward };
})();
