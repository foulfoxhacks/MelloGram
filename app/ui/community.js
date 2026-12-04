// Community layout (Settings → General → Layout style → Community).
//
// A Discord-style arrangement of MelloGram's own UI:
//   rail      — Home (direct messages), then every group and channel as a
//               round icon that squares off when selected, with unread badges
//               and the pill marker on the left edge;
//   column    — Home: "Find or start a conversation" and your direct
//               messages; a group: its name and shortcuts (members, pinned,
//               search, encryption); your account panel sits at the bottom;
//   main      — flat, left-aligned messages with avatars;
//   profile   — one-to-one chats dock the profile panel on the right.
// Nothing here changes data; it filters and arranges the existing views.
"use strict";

(() => {
  const { h, Hooks } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const $ = (id) => document.getElementById(id);

  const isDm = (c) => c.kind === "user";
  let view = "home"; // "home" or a chat id (string)
  let mounted = false;
  let rail, column, account;

  function select(next) {
    view = String(next);
    document.body.dataset.communityView = view === "home" ? "home" : "group";
    App().renderChats();
    paintColumn();
  }

  function railIcon(chat) {
    const selected = view === String(chat.id);
    const btn = h("button", {
      class: `mg-rail-item${selected ? " mg-selected" : ""}${chat.unread ? " mg-has-unread" : ""}`,
      title: chat.title,
      "aria-label": chat.unread ? `${chat.title}, ${chat.unread} unread` : chat.title,
      "aria-current": selected ? "true" : null,
      onclick: () => { select(chat.id); App().openChat(chat); },
      oncontextmenu: (e) => { e.preventDefault(); document.querySelector(`.mg-chat-item[data-chat-id="${chat.id}"]`)?.dispatchEvent(new MouseEvent("contextmenu", e)); },
    }, App().avatar(chat.title, chat.id, chat.photo),
    chat.unread ? h("span", { class: "mg-rail-badge", text: chat.unread > 99 ? "99+" : chat.unread }) : null);
    return btn;
  }

  function paintRail(chats) {
    const servers = chats.filter((c) => !isDm(c));
    const dmUnread = chats.filter(isDm).reduce((n, c) => n + (c.unread || 0), 0);
    rail.replaceChildren(
      h("button", {
        class: `mg-rail-item mg-rail-home${view === "home" ? " mg-selected" : ""}${dmUnread ? " mg-has-unread" : ""}`,
        title: "Direct messages", "aria-label": "Direct messages",
        onclick: () => select("home"),
      }, h("img", { src: "logo.png", alt: "" }), dmUnread ? h("span", { class: "mg-rail-badge", text: dmUnread > 99 ? "99+" : dmUnread }) : null),
      h("div", { class: "mg-rail-sep", role: "separator" }),
      ...servers.map(railIcon));
  }

  function shortcut(icon, label, run) {
    return h("button", { class: "mg-community-link", onclick: run }, h("span", { "aria-hidden": "true", text: icon }), label);
  }

  function paintColumn() {
    const head = document.querySelector(".mg-sidebar-head h2");
    const search = $("chat-search");
    if (view === "home") {
      column.replaceChildren();
      column.hidden = true;
      if (head) head.textContent = "Direct messages";
      if (search) search.placeholder = "Find or start a conversation";
      return;
    }
    const chat = App().chats().find((c) => String(c.id) === view);
    if (!chat) return select("home");
    if (head) head.textContent = chat.title;
    column.hidden = false;
    column.replaceChildren(
      h("div", { class: "mg-community-sub", text: chat.kind === "channel" ? "Channel" : "Group" }),
      shortcut("#", "Chat", () => App().openChat(chat)),
      shortcut("👥", chat.kind === "channel" ? "Info and subscribers" : "Members", () => { App().openChat(chat).then?.(() => window.MelloGram.Info?.show(chat)); window.MelloGram.Info?.show(chat); }),
      shortcut("📌", "Pinned message", () => document.querySelector(".mg-pinned-bar")?.click()),
      shortcut("🔍", "Search this chat", () => document.querySelector(".mg-search-btn")?.click()));
  }

  function paintAccount(me) {
    const name = me?.name || "You";
    account.replaceChildren(
      App().avatar(name, me?.id ?? 0, null),
      h("div", { class: "mg-account-text" },
        h("b", { text: name }),
        h("span", { class: "mg-hint", text: me?.username ? `@${me.username}` : "Online" })),
      h("button", { class: "mg-icon-btn", title: "Your MelloID profile", "aria-label": "Your MelloID profile", text: "🪪", onclick: () => window.MelloGram.MelloID?.open() }),
      h("button", { class: "mg-icon-btn", title: "Settings", "aria-label": "Settings", text: "⚙", onclick: () => $("open-settings")?.click() }));
  }

  const filter = (c) => (view === "home" ? isDm(c) : String(c.id) === view);
  function onOpen(chat) {
    if (isDm(chat)) {
      if (view !== "home") select("home");
      if (!chat.bot) window.MelloGram.Info?.show(chat);
    } else {
      if (view !== String(chat.id)) select(chat.id);
      window.MelloGram.Info?.hide();
    }
  }

  /** Undoes mount(), so another layout can take over without a restart. */
  function unmount() {
    if (!mounted) return;
    mounted = false;
    Hooks.chatFilters.delete(filter);
    Hooks.chatsRendered.delete(paintRail);
    Hooks.chatOpen.delete(onOpen);
    Hooks.ready.delete(paintAccount);
    rail?.remove(); column?.remove(); account?.remove();
    rail = column = account = null;
    view = "home";
    delete document.body.dataset.communityView;
    App().renderChats();
  }

  function mount() {
    if (mounted || document.body.classList.contains("mg-phone")) return;
    mounted = true;
    rail = h("nav", { class: "mg-rail", "aria-label": "Groups and channels" });
    column = h("div", { class: "mg-community-column", hidden: true });
    account = h("div", { class: "mg-account-panel" });
    $("app").prepend(rail);
    const sidebar = document.querySelector(".mg-sidebar");
    sidebar.querySelector(".mg-sidebar-head")?.after(column);
    sidebar.append(account);
    document.body.dataset.communityView = "home";

    // Home lists direct messages; a selected group shows only itself (its
    // shortcuts live in the column above the list).
    Hooks.chatFilters.add(filter);
    Hooks.chatsRendered.add(paintRail);
    Hooks.chatOpen.add(onOpen);
    Hooks.ready.add(paintAccount);
    paintAccount(App().me());
    paintColumn();
    App().renderChats();
  }

  window.MelloGram.Community = { mount, unmount, select };
  // app.js may have applied the layout before this script loaded.
  if (document.body.classList.contains("mg-layout-community")) mount();
})();
