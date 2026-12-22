// Telegram Communities (Telegram Desktop 7.0, API layer 233): a community
// groups linked groups and channels under one name. Unrelated to
// community.js, which is MelloGram's Discord-style layout.
//
//  • Chat list: a community's row carries the unread count of its chats.
//    Its chats sit under it, indented, or fold into the row when the
//    community is collapsed (the ⌄ / › button, saved to your account like
//    in Telegram).
//  • Clicking the row opens the community: its about text, the linked chats
//    (open or join them), join/leave, notifications and pinning.
//  • Admins also get: edit title and about, link and unlink chats (shown to
//    members or hidden), pending link requests, banning a member from the
//    whole community and seeing which of its chats a member is in.
//  • Service messages for "added to a community" / "joined from a
//    community" read with the community's name when it is known.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const Actions = () => window.MelloGram.Actions;
  const $ = (id) => document.getElementById(id);
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const fail = (e) => UI.toast(String(e?.message || e), "error");

  /** id -> CommunitySummary (communities you are in). */
  const known = new Map();
  const isCommunity = (c) => c?.kind === "community";

  async function refresh() {
    try {
      const list = await call("list_communities");
      known.clear();
      for (const c of list || []) known.set(String(c.id), c);
      let changed = false;
      for (const c of App().chats()) {
        const k = isCommunity(c) && known.get(String(c.id));
        if (k && !!c.collapsed !== !!k.collapsed) { c.collapsed = k.collapsed; changed = true; }
      }
      if (changed) App().renderChats();
      relabelServiceMessages();
    } catch { /* not signed in yet, or an older server */ }
  }

  const title = (id) => known.get(String(id))?.title || App().chats().find((c) => String(c.id) === String(id))?.title || null;
  const chatsOf = (id) => App().chats().filter((c) => c.community_id != null && String(c.community_id) === String(id));
  const rowOf = (id) => App().chats().find((c) => isCommunity(c) && String(c.id) === String(id));

  // ---- chat list ---------------------------------------------------------------------

  // A community's chats follow its row (in their own order), when the row is listed.
  Hooks.chatSorters.add((a, b) => {
    const all = App().chats();
    const anchor = (c) => (c.community_id != null && rowOf(c.community_id) ? rowOf(c.community_id) : c);
    const ia = all.indexOf(anchor(a));
    const ib = all.indexOf(anchor(b));
    if (ia !== ib) return ia - ib;
    if (isCommunity(a) !== isCommunity(b)) return isCommunity(a) ? -1 : 1;
    return 0;
  });

  // A collapsed community folds its chats into its row (search still finds them).
  Hooks.chatFilters.add((c) => {
    if (c.community_id == null || $("chat-search")?.value.trim()) return true;
    const row = rowOf(c.community_id);
    return !row || !row.collapsed;
  });

  Hooks.chatRender.add((c, el) => {
    if (isCommunity(c)) {
      el.classList.add("mg-tgc-row");
      const kids = chatsOf(c.id);
      const unread = kids.reduce((n, k) => n + (k.unread || 0), c.unread || 0);
      const badge = el.querySelector(".mg-unread");
      if (unread && !badge) el.append(h("span", { class: "mg-unread", text: unread > 999 ? "999+" : unread }));
      else if (badge) badge.textContent = unread > 999 ? "999+" : unread;
      const last = el.querySelector(".mg-chat-last");
      if (last && c.collapsed && kids.length) last.textContent = kids.slice(0, 3).map((k) => k.title).join(", ") + (kids.length > 3 ? ` and ${kids.length - 3} more` : "");
      el.querySelector(".mg-chat-name")?.prepend(h("span", { class: "mg-tgc-icon", "aria-hidden": "true", text: "⬢ " }));
      if (kids.length) {
        el.append(h("button", {
          class: "mg-icon-btn mg-tgc-fold", type: "button",
          text: c.collapsed ? "›" : "⌄",
          title: c.collapsed ? `Show its ${kids.length} chats in the list` : "Fold its chats into this row",
          "aria-label": c.collapsed ? "Expand community" : "Collapse community",
          "aria-expanded": String(!c.collapsed),
          onclick: (e) => { e.stopPropagation(); setCollapsed(c, !c.collapsed); },
        }));
      }
      // The row opens the community, not a message history.
      el.addEventListener("click", (e) => {
        if (e.target.closest(".mg-tgc-fold")) return;
        e.stopImmediatePropagation();
        e.stopPropagation();
        openCommunity(c.id);
      }, true);
    } else if (c.community_id != null && rowOf(c.community_id) && !$("chat-search")?.value.trim()) {
      el.classList.add("mg-tgc-child");
      el.title = `In ${title(c.community_id) || "a community"}`;
    }
  });

  async function setCollapsed(c, collapsed) {
    const was = c.collapsed;
    c.collapsed = collapsed;
    App().renderChats();
    try {
      await call("collapse_community", { communityId: c.id, collapsed });
      const k = known.get(String(c.id));
      if (k) k.collapsed = collapsed;
    } catch (e) { c.collapsed = was; App().renderChats(); fail(e); }
  }

  // ---- the community page ------------------------------------------------------------

  const MUTE = [["For 1 hour", 60], ["For 8 hours", 480], ["For 2 days", 2880], ["Forever", 0]];
  const kindLabel = (k) => ({ channel: "Channel", supergroup: "Group", group: "Group", forum: "Forum", user: "Chat" }[k] || "Chat");

  async function openChat(p) {
    try {
      const listed = App().chats().find((c) => String(c.id) === String(p.chat_id));
      if (listed) { await App().openChat(listed); return true; }
      if (p.joined === false && !p.can_view_history) {
        if (!(await UI.confirm(`Join ${p.title}?`, p.kind === "channel" ? "You'll get its posts in your chat list." : "You'll become a member of this group.", "Join"))) return false;
        await call("join_chat", { chatId: p.chat_id });
        await App().refreshChats?.();
      }
      await App().openPeer({ id: p.chat_id, title: p.title, kind: p.kind, username: p.username, photo: p.photo });
      return true;
    } catch (e) { fail(e); return false; }
  }

  let closePage = null;

  async function openCommunity(id) {
    closePage?.();
    const body = h("div", { class: "mg-tgc-page" }, h("p", { class: "mg-hint", text: "Loading…" }));
    const close = UI.modal("Community", [body]);
    closePage = close;
    body.closest(".mg-modal")?.classList.add("mg-tgc-modal");
    const reload = async () => {
      try { paint(await call("community_info", { communityId: id })); }
      catch (e) { body.replaceChildren(h("p", { class: "mg-hint", text: String(e?.message || e) })); }
    };

    function paint(info) {
      known.set(String(info.id), { id: info.id, title: info.title, photo: info.photo, creator: info.creator, admin: info.admin, left: info.left, collapsed: info.collapsed });
      const row = rowOf(info.id);
      const muted = info.mute_until != null && (info.mute_until === 0 || info.mute_until > Date.now() / 1000);
      const head = h("div", { class: "mg-tgc-head" },
        App().avatar(info.title, info.id, info.photo),
        h("div", { class: "mg-tgc-title" },
          h("h3", { text: info.title }),
          h("small", { class: "mg-muted", text: [`${info.linked.length} ${info.linked.length === 1 ? "chat" : "chats"}`, info.creator ? "you own it" : info.admin ? "you're an admin" : null, info.left ? "not joined" : null].filter(Boolean).join(" · ") })));
      const about = info.about ? h("p", { class: "mg-tgc-about", text: info.about }) : null;

      const actions = h("div", { class: "mg-toolbar mg-tgc-actions" });
      if (info.left) actions.append(h("button", { class: "mg-btn mg-primary", text: "Join community", onclick: async () => {
        try { await call("join_community", { communityId: info.id }); UI.toast(`Joined ${info.title}`, "success"); await App().refreshChats?.(); await refresh(); reload(); } catch (e) { fail(e); }
      } }));
      if (!info.left) {
        actions.append(h("button", { class: "mg-btn", text: muted ? "🔔 Unmute" : "🔕 Mute", onclick: (e) => {
          if (muted) { call("mute_community", { communityId: info.id, minutes: null }).then(reload, fail); return; }
          const r = e.currentTarget.getBoundingClientRect();
          UI.contextMenu(r.left, r.bottom + 4, MUTE.map(([label, minutes]) => ({ label, onClick: () => call("mute_community", { communityId: info.id, minutes }).then(() => { UI.toast(`Muted ${label.toLowerCase()}`, "success"); reload(); }, fail) })));
          e.stopPropagation();
        } }));
        if (row) {
          actions.append(h("button", { class: "mg-btn", text: row.pinned ? "Unpin" : "📌 Pin", onclick: async () => {
            try { await call("pin_community", { communityId: info.id, pinned: !row.pinned }); row.pinned = !row.pinned; await App().refreshChats?.(); reload(); } catch (e) { fail(e); }
          } }));
          actions.append(h("button", { class: "mg-btn", text: row.collapsed ? "Show chats in list" : "Fold chats into row", onclick: async () => { await setCollapsed(row, !row.collapsed); reload(); } }));
        }
        if (!info.creator) actions.append(h("button", { class: "mg-btn mg-danger", text: "Leave", onclick: async () => {
          if (!(await UI.confirm(`Leave ${info.title}?`, "The community leaves your chat list. You stay in any of its chats you joined.", "Leave"))) return;
          try { await call("leave_community", { communityId: info.id }); close(); await App().refreshChats?.(); refresh(); } catch (e) { fail(e); }
        } }));
      }

      const linked = h("ul", { class: "mg-list mg-tgc-chats", "aria-label": "Chats in this community" }, ...info.linked.map((p) => h("li", { class: `mg-tgc-chat${p.visible === false ? " mg-tgc-hidden" : ""}` },
        App().avatar(p.title, p.chat_id, p.photo),
        h("button", { class: "mg-tgc-chat-open", type: "button", onclick: async () => { if (await openChat(p)) close(); } },
          h("b", { text: p.title }),
          h("small", { class: "mg-muted", text: [kindLabel(p.kind), p.username ? `@${p.username}` : null, p.joined ? "joined" : p.can_view_history ? "can read without joining" : "not joined", p.visible === false ? "hidden from members" : null].filter(Boolean).join(" · ") })),
        info.admin ? h("button", { class: "mg-icon-btn", type: "button", text: "⋯", title: "Chat options", "aria-label": `Options for ${p.title}`, onclick: (e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          UI.contextMenu(r.left, r.bottom + 4, [
            { label: p.visible === false ? "Show to members" : "Hide from members", onClick: () => call("community_link", { communityId: info.id, chatId: p.chat_id, visible: p.visible === false, remove: false }).then(reload, fail) },
            { label: "Remove from community", danger: true, onClick: async () => {
              if (!(await UI.confirm(`Remove ${p.title}?`, `It stops being part of ${info.title}. Its members and messages are not affected.`, "Remove"))) return;
              call("community_link", { communityId: info.id, chatId: p.chat_id, visible: null, remove: true }).then(reload, fail);
            } },
          ]);
        } }) : null)));
      if (!info.linked.length) linked.append(h("li", { class: "mg-hint", text: "No chats are linked yet." }));

      const admin = info.admin ? adminTools(info, reload, close) : null;
      body.replaceChildren(head, about, actions, h("h4", { text: "Chats" }), linked, admin);
    }

    reload();
  }

  function adminTools(info, reload, closePageModal) {
    const box = h("div", { class: "mg-tgc-admin" }, h("h4", { text: "Manage" }));
    const counts = [info.admins != null ? `${info.admins} admins` : null, info.banned != null ? `${info.banned} banned` : null].filter(Boolean).join(" · ");
    if (counts) box.append(h("p", { class: "mg-hint", text: counts }));
    box.append(h("div", { class: "mg-toolbar mg-tgc-actions" },
      h("button", { class: "mg-btn", text: "✎ Edit", onclick: () => Actions().form("Edit community", [["title", "Name", { value: info.title, max: 128 }], ["about", "Description", { value: info.about, rows: 3, max: 255 }]], "Save", async (v) => {
        if (!v.title) throw new Error("The community needs a name.");
        await call("edit_community", { communityId: info.id, title: v.title !== info.title ? v.title : null, about: v.about !== info.about ? v.about : null });
        await refresh();
        reload();
      }) }),
      h("button", { class: "mg-btn", text: "+ Link a chat", onclick: () => linkChat(info, reload) }),
      h("button", { class: "mg-btn", text: `Link requests${info.pending_requests ? ` (${info.pending_requests})` : ""}`, onclick: () => linkRequests(info, reload) }),
      h("button", { class: "mg-btn", text: "Members…", onclick: () => memberTools(info, closePageModal) })));
    return box;
  }

  /** Picks one of your groups or channels to link. */
  function linkChat(info, reload) {
    const linkedIds = new Set(info.linked.map((p) => String(p.chat_id)));
    const candidates = App().chats().filter((c) => !["user", "community"].includes(c.kind) && !linkedIds.has(String(c.id)));
    const search = h("input", { type: "search", placeholder: "Search your groups and channels", "aria-label": "Search chats" });
    const hidden = h("input", { type: "checkbox" });
    const list = h("ul", { class: "mg-list mg-tgc-chats" });
    const paint = () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren(...candidates.filter((c) => !q || c.title.toLowerCase().includes(q)).slice(0, 100).map((c) => h("li", { class: "mg-tgc-chat" },
        App().avatar(c.title, c.id, c.photo),
        h("button", { class: "mg-tgc-chat-open", type: "button", onclick: async () => {
          try {
            const direct = await call("community_link", { communityId: info.id, chatId: c.id, visible: !hidden.checked, remove: false });
            UI.toast(direct === false ? `Telegram made no change for ${c.title} (already linked, or waiting for approval).` : `${c.title} is now part of ${info.title}`, "success");
            close();
            await App().refreshChats?.();
            reload();
          } catch (e) { fail(e); }
        } }, h("b", { text: c.title }), h("small", { class: "mg-muted", text: kindLabel(c.kind) })))));
      if (!list.children.length) list.append(h("li", { class: "mg-hint", text: "No groups or channels to link. You need to be an admin of the chat." }));
    };
    search.addEventListener("input", paint);
    const close = UI.modal(`Link a chat to ${info.title}`, [search, h("label", { class: "mg-check" }, hidden, " Hide it from members (only admins see it)"), list]);
    paint();
    search.focus();
  }

  /** Pending requests from chats asking to join the community. */
  async function linkRequests(info, reload) {
    const list = h("ul", { class: "mg-list mg-tgc-chats" }, h("li", { class: "mg-hint", text: "Loading…" }));
    const more = h("button", { class: "mg-btn", text: "Load more", hidden: true });
    const all = h("div", { class: "mg-toolbar" },
      h("button", { class: "mg-btn mg-primary", text: "Approve all", onclick: async () => {
        if (!(await UI.confirm("Approve every request?", `All waiting chats become part of ${info.title}.`, "Approve all"))) return;
        try { await call("answer_link_request", { communityId: info.id, chatId: null, approve: true }); load(null, true); reload(); } catch (e) { fail(e); }
      } }),
      h("button", { class: "mg-btn mg-danger", text: "Decline all", onclick: async () => {
        if (!(await UI.confirm("Decline every request?", "The chats are not linked. They can ask again.", "Decline all"))) return;
        try { await call("answer_link_request", { communityId: info.id, chatId: null, approve: false }); load(null, true); reload(); } catch (e) { fail(e); }
      } }));
    UI.modal(`Link requests · ${info.title}`, [all, list, more]);
    const row = (r) => {
      const li = h("li", { class: "mg-tgc-chat" },
        App().avatar(r.title, r.chat_id, null),
        h("div", { class: "mg-tgc-chat-open" }, h("b", { text: r.title }),
          h("small", { class: "mg-muted", text: [kindLabel(r.kind), r.requested_by ? `asked by ${r.requested_by.name}` : null, r.date ? new Date(r.date * 1000).toLocaleString() : null, r.visible ? "wants to be shown" : "wants to be hidden"].filter(Boolean).join(" · ") })),
        h("button", { class: "mg-btn mg-primary mg-btn-small", text: "Approve", onclick: () => answer(r, true, li) }),
        h("button", { class: "mg-btn mg-btn-small", text: "Decline", onclick: () => answer(r, false, li) }));
      return li;
    };
    async function answer(r, approve, li) {
      try { await call("answer_link_request", { communityId: info.id, chatId: r.chat_id, approve }); li.remove(); reload(); }
      catch (e) { fail(e); }
    }
    async function load(offset, fresh) {
      try {
        const page = await call("community_link_requests", { communityId: info.id, offset });
        if (fresh || !offset) list.replaceChildren();
        list.append(...page.requests.map(row));
        if (!list.children.length) list.append(h("li", { class: "mg-hint", text: "No requests waiting." }));
        more.hidden = !page.next_offset;
        more.onclick = () => load(page.next_offset, false);
      } catch (e) { list.replaceChildren(h("li", { class: "mg-hint", text: String(e?.message || e) })); }
    }
    load(null, true);
  }

  /** Ban/unban a member community-wide and see which of its chats they are in. */
  function memberTools(info, closePageModal, preset) {
    const out = h("div", { class: "mg-tgc-member" });
    const show = (who, chats) => {
      const sect = (label, list) => (list.length ? [h("h5", { text: label }), h("ul", { class: "mg-list" }, ...list.map((p) => h("li", { text: `${p.title} · ${kindLabel(p.kind)}` })))] : []);
      out.replaceChildren(h("p", { class: "mg-hint", text: `${who} is in ${chats.created.length + chats.joined.length} of this community's chats.` }), ...sect("Created", chats.created), ...sect("Joined", chats.joined));
    };
    const close = Actions().form(`Members · ${info.title}`, [["user", "User ID", { value: preset?.id != null ? String(preset.id) : "", placeholder: "Numeric user ID (from a message's menu: Copy ID)", max: 20 }]], "Show their chats", async (v) => {
      const userId = Number(v.user);
      if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("Enter a numeric user ID.");
      show(preset?.name || `User ${userId}`, await call("community_member_chats", { communityId: info.id, userId }));
      return false;
    }, [out, h("div", { class: "mg-toolbar" },
      h("button", { class: "mg-btn mg-danger", text: "Ban from community", onclick: (e) => ban(e, true) }),
      h("button", { class: "mg-btn", text: "Unban", onclick: (e) => ban(e, false) }))]);
    async function ban(e, banned) {
      const input = e.target.closest(".mg-modal")?.querySelector("input");
      const userId = Number(input?.value.trim());
      if (!Number.isSafeInteger(userId) || userId <= 0) { UI.toast("Enter a numeric user ID.", "error"); return; }
      const who = preset?.name || `user ${userId}`;
      if (banned && !(await UI.confirm(`Ban ${who}?`, `They're removed from ${info.title} and can't join its chats through it.`, "Ban"))) return;
      try { await call("community_ban", { communityId: info.id, userId, banned }); UI.toast(banned ? `Banned ${who}` : `Unbanned ${who}`, "success"); close(); }
      catch (err) { fail(err); }
    }
    return close;
  }

  // ---- create / link from a chat -------------------------------------------------------

  function createCommunity(chat) {
    Actions().form("New community", [
      ["title", "Name", { max: 128, placeholder: "Community name" }],
      ["about", "Description (optional)", { rows: 3, max: 255 }],
      ["hidden", `Hide ${chat.title} from members`, { type: "checkbox" }],
    ], "Create", async (v) => {
      if (!v.title) throw new Error("The community needs a name.");
      const id = await call("create_community", { title: v.title, about: v.about || null, chatId: chat.id, hidden: !!v.hidden });
      UI.toast(`Created ${v.title}`, "success");
      await App().refreshChats?.();
      await refresh();
      openCommunity(id);
    }, [h("p", { class: "mg-hint", text: `A community groups your groups and channels under one name. ${chat.title} becomes its first chat; you can link more later.` })]);
  }

  function addToCommunity(chat) {
    const mine = [...known.values()].filter((c) => c.admin && !c.left);
    if (!mine.length) { createCommunity(chat); return; }
    const r = document.activeElement?.getBoundingClientRect?.() || { left: innerWidth / 2, bottom: innerHeight / 2 };
    UI.contextMenu(r.left, r.bottom, [
      ...mine.map((c) => ({ label: `Add to ${c.title}`, onClick: async () => {
        try {
          const direct = await call("community_link", { communityId: c.id, chatId: chat.id, visible: true, remove: false });
          UI.toast(direct === false ? `Telegram made no change for ${chat.title} (already linked, or waiting for approval).` : `${chat.title} is now part of ${c.title}`, "success");
          App().refreshChats?.();
        } catch (e) { fail(e); }
      } })),
      { label: "New community…", onClick: () => createCommunity(chat) },
    ]);
  }

  const groupish = (c) => c && !["user", "community"].includes(c.kind);
  Hooks.chatActions.set("tgc-open", { label: "Open community", when: (c) => c.community_id != null || isCommunity(c), onClick: (c) => openCommunity(isCommunity(c) ? c.id : c.community_id) });
  Hooks.chatActions.set("tgc-add", { label: "Add to a community…", when: (c) => groupish(c) && c.community_id == null, onClick: (c) => addToCommunity(c) });
  Hooks.chatActions.set("tgc-collapse", { label: (c) => (c.collapsed ? "Show community chats" : "Fold community chats"), when: isCommunity, onClick: (c) => setCollapsed(c, !c.collapsed) });
  Hooks.chatActions.set("tgc-leave", { label: "Leave community", danger: true, when: (c) => isCommunity(c) && !known.get(String(c.id))?.creator, onClick: async (c) => {
    if (!(await UI.confirm(`Leave ${c.title}?`, "The community leaves your chat list. You stay in any of its chats you joined.", "Leave"))) return;
    try { await call("leave_community", { communityId: c.id }); await App().refreshChats?.(); refresh(); } catch (e) { fail(e); }
  } });

  // Admin shortcuts on messages in a community's chats.
  const communityOfCurrent = () => { const c = App().currentChat(); return c?.community_id != null ? known.get(String(c.community_id)) : null; };
  Hooks.messageActions.set("tgc-member", { label: "Member's chats in this community", when: (m) => !m.outgoing && m.sender_id > 0 && communityOfCurrent()?.admin, onClick: (m) => {
    const k = communityOfCurrent();
    if (k) memberTools({ ...k }, null, { id: m.sender_id, name: m.sender_name || m.display_name });
  } });

  // ---- service messages -------------------------------------------------------------------

  function relabel(el, m) {
    const cls = (m?.classes || [...el.classList]).find((x) => /^mg-tgc-\d+$/.test(x));
    if (!cls) return;
    const name = title(`-${cls.slice(7)}`);
    const text = el.querySelector(".mg-service-text");
    if (name && text?.dataset.raw) text.textContent = text.dataset.raw.replace("a community", name);
  }
  function relabelServiceMessages() {
    for (const el of document.querySelectorAll("#messages .mg-service")) relabel(el);
  }

  Hooks.messageRender.add((m, el) => {
    if (!m.service) return;
    el.classList.add("mg-service");
    const text = h("span", { class: "mg-service-text", text: m.service, "data-raw": m.service });
    const body = el.querySelector(".mg-text");
    if (body) body.replaceChildren(text); else el.append(text);
    const community = (m.classes || []).find((x) => /^mg-tgc-\d+$/.test(x));
    if (community) {
      const id = `-${community.slice(7)}`;
      text.classList.add("mg-tgc-link");
      text.tabIndex = 0;
      text.setAttribute("role", "button");
      text.title = "Open the community";
      text.addEventListener("click", (e) => { e.stopPropagation(); openCommunity(Number(id)); });
      text.addEventListener("keydown", (e) => { if (e.key === "Enter") openCommunity(Number(id)); });
    }
    relabel(el, m);
  });

  // Keep the list of communities fresh along with the chat list.
  let lastCount = -1;
  Hooks.chatsRendered.add((chats) => {
    const n = chats.filter(isCommunity).length;
    if (n !== lastCount) { lastCount = n; refresh(); }
  });

  window.MelloGram.Communities = { open: openCommunity, refresh, create: createCommunity, known: () => [...known.values()] };
})();
