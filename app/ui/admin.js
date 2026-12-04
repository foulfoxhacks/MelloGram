// Group and channel moderation, opened from the info panel ("Manage"):
//   • Members: search, filter (admins, restricted, banned, bots), and per member
//     promote / edit admin rights, restrict, ban, remove, lift restrictions
//   • Permissions: what every member may do, and slow mode
//   • Recent actions: the admin log
"use strict";

(() => {
  const { Bridge, UI, h } = window.MelloGram;
  const fail = (e) => UI.toast(String(e?.message || e), "error");

  const PERMS = [
    ["send_messages", "Send messages"], ["send_media", "Send media"], ["send_stickers", "Send stickers and GIFs"],
    ["embed_links", "Add link previews"], ["send_polls", "Send polls"], ["invite_users", "Add members"],
    ["pin_messages", "Pin messages"], ["change_info", "Change chat info"], ["manage_topics", "Manage topics"],
  ];
  const RIGHTS = [
    ["change_info", "Change chat info"], ["post_messages", "Post messages (channels)"], ["edit_messages", "Edit others' messages (channels)"],
    ["delete_messages", "Delete messages"], ["ban_users", "Ban users"], ["invite_users", "Invite users"],
    ["pin_messages", "Pin messages"], ["manage_topics", "Manage topics"], ["manage_call", "Manage voice chats"],
    ["anonymous", "Remain anonymous"], ["add_admins", "Add new admins"],
  ];
  const SLOW = [[0, "Off"], [10, "10 s"], [30, "30 s"], [60, "1 min"], [300, "5 min"], [900, "15 min"], [3600, "1 h"]];
  const DURATIONS = [[0, "Forever"], [3600, "1 hour"], [86400, "1 day"], [7 * 86400, "1 week"], [30 * 86400, "30 days"]];

  const checks = (list, value, enabled = () => true) => {
    const inputs = {};
    const box = h("div", { class: "mg-admin-checks" }, ...list.map(([k, label]) => {
      inputs[k] = h("input", { type: "checkbox", checked: !!value[k], disabled: !enabled(k) });
      return h("label", { class: "mg-check" }, inputs[k], " ", label);
    }));
    return { box, read: () => Object.fromEntries(list.map(([k]) => [k, inputs[k].checked])) };
  };
  const durationSelect = () => h("select", { "aria-label": "Duration" }, ...DURATIONS.map(([v, t]) => h("option", { value: String(v), text: t })));
  const untilFrom = (sel) => (Number(sel.value) ? Math.floor(Date.now() / 1000) + Number(sel.value) : 0);
  const when = (unix) => (unix ? new Date(unix * 1000).toLocaleString() : "forever");

  async function open(chat) {
    let me;
    try { me = await Bridge.invoke("chat_admin", { chatId: chat.id }); } catch (e) { return fail(e); }
    const body = h("div", { class: "mg-admin" });
    const tabs = h("div", { class: "mg-shared-tabs", role: "tablist" });
    const pages = { members: () => membersPage(chat, me), permissions: () => permissionsPage(chat, me), log: () => logPage(chat) };
    const labels = { members: "Members", permissions: "Permissions", log: "Recent actions" };
    if (me.kind === "channel") delete pages.permissions;
    if (me.kind === "group") delete pages.log;
    const show = (k) => {
      for (const b of tabs.children) b.setAttribute("aria-selected", String(b.dataset.kind === k));
      body.replaceChildren(pages[k]());
    };
    tabs.append(...Object.keys(pages).map((k) => h("button", { role: "tab", "data-kind": k, text: labels[k], onclick: () => show(k) })));
    UI.modal(`Manage · ${chat.title}`, [tabs, body]);
    show("members");
  }

  function membersPage(chat, me) {
    const can = me.rights || {};
    const filter = h("select", { "aria-label": "Show" }, ...[["recent", "Everyone"], ["admins", "Admins"], ["restricted", "Restricted"], ["banned", "Banned"], ["bots", "Bots"]]
      .filter(([v]) => me.kind !== "group" || !["restricted", "banned"].includes(v)).map(([v, t]) => h("option", { value: v, text: t })));
    const search = h("input", { type: "search", placeholder: "Search members", maxlength: "64" });
    const list = h("div", { class: "mg-list" });
    const more = h("button", { class: "mg-btn", text: "Load more", hidden: true });
    let offset = 0;
    const load = async (reset) => {
      if (reset) { offset = 0; list.replaceChildren(h("p", { class: "mg-hint", text: "Loading…" })); }
      try {
        const rows = await Bridge.invoke("manage_members", { chatId: chat.id, filter: filter.value, query: search.value.trim() || null, offset });
        if (reset) list.replaceChildren();
        offset += rows.length;
        list.append(...rows.map((m) => memberRow(chat, me, m, () => load(true))));
        if (!list.children.length) list.append(h("p", { class: "mg-hint", text: "Nobody here." }));
        more.hidden = rows.length < 100 || me.kind === "group";
      } catch (e) { list.replaceChildren(h("p", { class: "mg-hint", text: String(e) })); }
    };
    let t;
    search.oninput = () => { clearTimeout(t); t = setTimeout(() => load(true), 350); };
    filter.onchange = () => load(true);
    more.onclick = () => load(false);
    load(true);
    const hint = can.ban_users || can.add_admins ? null : h("p", { class: "mg-hint", text: "You can see members here; only admins with the right permissions can change them." });
    return h("div", {}, h("div", { class: "mg-toolbar" }, filter, search), hint, list, more);
  }

  function memberRow(chat, me, m, reload) {
    const can = me.rights || {};
    const p = m.person;
    const role = m.role === "creator" ? "owner" : m.role;
    const detail = [p.username && `@${p.username}`, m.rank, (m.role === "restricted" || m.role === "banned") && `until ${when(m.until)}`].filter(Boolean).join(" · ");
    const actions = h("div", { class: "mg-toolbar" });
    const act = (label, fn, danger) => actions.append(h("button", { class: `mg-btn mg-small${danger ? " mg-danger" : ""}`, text: label, onclick: async (e) => {
      e.target.disabled = true;
      try { if ((await fn()) !== false) reload(); } catch (err) { fail(err); }
      e.target.disabled = false;
    } }));
    if (m.can_edit && m.role !== "creator") {
      if (can.add_admins && ["member", "admin"].includes(m.role)) act(m.role === "admin" ? "Admin rights" : "Make admin", () => adminDialog(chat, me, m, reload));
      if (can.ban_users && m.role !== "admin") {
        if (m.role === "restricted" || m.role === "banned") act(m.role === "banned" ? "Unban" : "Lift restrictions", () => Bridge.invoke("unrestrict_member", { chatId: chat.id, userId: p.id }));
        else {
          if (me.kind !== "group") act("Restrict", () => restrictDialog(chat, me, m, reload));
          act("Remove", async () => (await UI.confirm(`Remove ${p.name}?`, "They can join again with an invite link.", "Remove")) ? Bridge.invoke("kick_member", { chatId: chat.id, userId: p.id }) : false, true);
          if (me.kind !== "group") act("Ban", () => banDialog(chat, m, reload), true);
        }
      }
    }
    return h("div", { class: "mg-list-item mg-member" },
      h("div", { class: "mg-list-main" }, h("b", { text: p.name }), detail ? h("div", { class: "mg-hint", text: detail }) : null),
      role !== "member" ? h("span", { class: `mg-tag mg-role-${role}`, text: role }) : null, actions);
  }

  function adminDialog(chat, me, m, reload) {
    const mine = me.rights || {};
    const current = m.admin || (m.role === "admin" ? {} : { delete_messages: true, ban_users: true, invite_users: true, pin_messages: true, manage_call: true });
    const basic = me.kind === "group";
    const set = checks(RIGHTS.filter(([k]) => me.kind === "channel" || !["post_messages", "edit_messages"].includes(k)), current, (k) => me.creator || mine[k]);
    const rank = h("input", { maxlength: "16", placeholder: "Custom title (optional)", value: m.rank || "" });
    let close;
    const save = async (rights) => {
      try {
        await Bridge.invoke("set_admin", { chatId: chat.id, userId: m.person.id, rights, rank: basic ? null : rank.value.trim() || null });
        UI.toast("Saved", "success"); close(); reload();
      } catch (e) { fail(e); }
    };
    close = UI.modal(`${m.role === "admin" ? "Admin rights" : "Make admin"} · ${m.person.name}`, [
      basic ? h("p", { class: "mg-hint", text: "Basic groups have one admin level; Telegram gives admins every right." }) : set.box,
      basic ? null : rank,
      h("div", { class: "mg-toolbar" },
        h("button", { class: "mg-btn mg-primary", text: "Save", onclick: () => save(basic ? { ban_users: true, delete_messages: true, invite_users: true, pin_messages: true, change_info: true } : set.read()) }),
        m.role === "admin" ? h("button", { class: "mg-btn mg-danger", text: "Dismiss admin", onclick: () => save({}) }) : null),
    ].filter(Boolean));
    return false;
  }

  function restrictDialog(chat, me, m, reload) {
    const set = checks(PERMS, m.permissions || me.defaults, (k) => me.defaults[k]);
    const dur = durationSelect();
    let close;
    close = UI.modal(`Restrict · ${m.person.name}`, [
      h("p", { class: "mg-hint", text: "Untick what this member may no longer do. Things every member is denied stay off." }),
      set.box, h("label", {}, "For ", dur),
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Restrict", onclick: async () => {
        try { await Bridge.invoke("restrict_member", { chatId: chat.id, userId: m.person.id, permissions: set.read(), until: untilFrom(dur) }); UI.toast("Restricted", "success"); close(); reload(); } catch (e) { fail(e); }
      } })),
    ]);
    return false;
  }

  function banDialog(chat, m, reload) {
    const dur = durationSelect();
    let close;
    close = UI.modal(`Ban · ${m.person.name}`, [
      h("p", { text: "They'll be removed and can't come back with an invite link until the ban ends." }), h("label", {}, "For ", dur),
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-danger", text: "Ban", onclick: async () => {
        try { await Bridge.invoke("restrict_member", { chatId: chat.id, userId: m.person.id, permissions: null, until: untilFrom(dur) }); UI.toast("Banned", "success"); close(); reload(); } catch (e) { fail(e); }
      } })),
    ]);
    return false;
  }

  function permissionsPage(chat, me) {
    const can = me.rights || {};
    const editable = me.creator || can.ban_users;
    const set = checks(PERMS, me.defaults, () => editable);
    const slow = h("select", { "aria-label": "Slow mode", disabled: !editable || !me.slow_mode_supported },
      ...SLOW.map(([v, t]) => h("option", { value: String(v), text: t, selected: v === me.slow_mode })));
    const save = h("button", { class: "mg-btn mg-primary", text: "Save", disabled: !editable, onclick: async () => {
      save.disabled = true;
      try {
        const permissions = set.read();
        await Bridge.invoke("set_default_permissions", { chatId: chat.id, permissions });
        me.defaults = permissions;
        if (me.slow_mode_supported && Number(slow.value) !== me.slow_mode) {
          await Bridge.invoke("set_slow_mode", { chatId: chat.id, seconds: Number(slow.value) });
          me.slow_mode = Number(slow.value);
        }
        UI.toast("Permissions saved", "success");
      } catch (e) { fail(e); }
      save.disabled = false;
    } });
    return h("div", {},
      h("h4", { text: "What every member can do" }), set.box,
      h("h4", { text: "Slow mode" }),
      h("p", { class: "mg-hint", text: me.slow_mode_supported ? "How long members wait between messages." : "Slow mode needs a supergroup." }), slow,
      editable ? null : h("p", { class: "mg-hint", text: "Only admins who can ban users can change these." }),
      h("div", { class: "mg-toolbar" }, save));
  }

  function logPage(chat) {
    const search = h("input", { type: "search", placeholder: "Search actions", maxlength: "64" });
    const list = h("div", { class: "mg-list" });
    const more = h("button", { class: "mg-btn", text: "Older", hidden: true });
    let oldest = null;
    const load = async (reset) => {
      if (reset) { oldest = null; list.replaceChildren(h("p", { class: "mg-hint", text: "Loading…" })); }
      try {
        const rows = await Bridge.invoke("admin_log", { chatId: chat.id, query: search.value.trim() || null, before: oldest });
        if (reset) list.replaceChildren();
        list.append(...rows.map((r) => h("div", { class: "mg-list-item" }, h("div", { class: "mg-list-main" },
          h("div", {}, h("b", { text: r.by }), " ", r.text), h("div", { class: "mg-hint", text: new Date(r.date * 1000).toLocaleString() })))));
        if (rows.length) oldest = rows[rows.length - 1].id;
        if (!list.children.length) list.append(h("p", { class: "mg-hint", text: "No admin actions in the last 48 hours." }));
        more.hidden = rows.length < 50;
      } catch (e) { list.replaceChildren(h("p", { class: "mg-hint", text: /ADMIN|RIGHT/i.test(String(e)) ? "Only admins can see recent actions." : String(e) })); }
    };
    let t;
    search.oninput = () => { clearTimeout(t); t = setTimeout(() => load(true), 350); };
    more.onclick = () => load(false);
    load(true);
    return h("div", {}, search, list, more);
  }

  window.MelloGram.Info?.extras.add((chat, info, panel) => {
    if (info.kind === "user") return;
    const btn = h("button", { class: "mg-btn", text: "Manage", onclick: () => open(chat) });
    const bar = panel.querySelector(".mg-info-section .mg-toolbar") || panel.querySelector(".mg-toolbar");
    if (bar) bar.append(btn); else panel.append(h("section", { class: "mg-info-section" }, btn));
  });

  window.MelloGram.Admin = { open };
})();
