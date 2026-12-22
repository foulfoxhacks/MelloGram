// Restore windows and chats on relaunch (Telegram Desktop 7.1) and chats in
// their own windows ("Open in new window", desktop).
//
// With the setting on (Settings → Windows & Restore, on by default as in
// Telegram Desktop), each account comes back to the chat it had open, at the
// same scroll position, with the info panel open if it was, and every chat
// window that was open reopens where it was. The main window's own size and
// position are handled by the backend (restore.rs). Turning it off deletes
// what was remembered.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const App = () => window.MelloGram.App;
  const Info = () => window.MelloGram.Info;
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const $ = (id) => document.getElementById(id);

  const params = new URLSearchParams(location.search);
  const windowChat = params.get("chat");
  const isChatWindow = windowChat != null && /^-?\d+$/.test(windowChat);
  const isDesktop = () => !document.body.classList.contains("mg-mobile-app");
  if (isChatWindow) document.body.classList.add("mg-chat-window");

  const me = () => App()?.me()?.id;
  let enabled = true;
  let restoring = false;

  // ---- what is on screen now ------------------------------------------------------------

  /** The message at the top of the list and its distance from the top; none
   *  when the list is at the latest messages (it opens there anyway). */
  function scrollAnchor() {
    const list = $("messages");
    if (!list) return { anchor_id: null, anchor_offset: 0 };
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 48) return { anchor_id: null, anchor_offset: 0 };
    const top = list.getBoundingClientRect().top;
    for (const el of list.querySelectorAll("[data-id]")) {
      const r = el.getBoundingClientRect();
      if (r.bottom > top + 1) return { anchor_id: Number(el.dataset.id), anchor_offset: Math.round(r.top - top) };
    }
    return { anchor_id: null, anchor_offset: 0 };
  }

  function currentView() {
    const chat = App()?.currentChat();
    const shown = chat && $("app")?.classList.contains("mg-show-chat") !== false && !$("chat-view")?.hidden;
    if (!shown) return { chat_id: null, anchor_id: null, anchor_offset: 0, info_open: false };
    return { chat_id: Number(chat.id), ...scrollAnchor(), info_open: !!Info()?.isOpen() };
  }

  let saveTimer = null;
  function saveSoon(ms = 800) {
    if (isChatWindow || restoring || !enabled || me() == null) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => call("restore_save", { account: me(), view: currentView() }).catch(() => {}), ms);
  }

  Hooks.chatOpen.add(() => saveSoon(300));
  $("messages")?.addEventListener("scroll", () => saveSoon(), { passive: true });
  $("chat-back")?.addEventListener("click", () => saveSoon(0));
  // The info panel opens and closes by toggling `hidden`.
  const watchPanel = () => {
    const panel = document.querySelector(".mg-info-panel");
    if (panel) new MutationObserver(() => saveSoon(200)).observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  };
  watchPanel();
  window.addEventListener("beforeunload", () => {
    if (!isChatWindow && enabled && !restoring && me() != null) call("restore_save", { account: me(), view: currentView() }).catch(() => {});
  });

  // ---- putting it back ------------------------------------------------------------------

  async function scrollTo(anchorId, offset) {
    const list = $("messages");
    let el = list.querySelector(`[data-id="${anchorId}"]`);
    if (!el) {
      await App().jumpFar(anchorId);
      el = list.querySelector(`[data-id="${anchorId}"]`);
    }
    if (!el) return;
    el.classList.remove("mg-flash");
    const delta = el.getBoundingClientRect().top - list.getBoundingClientRect().top - offset;
    list.scrollTo({ top: list.scrollTop + delta, behavior: "instant" });
  }

  async function restoreView(view, chats) {
    if (!view?.chat_id) return;
    // Within one run of the app the account switcher (accounts.js) already
    // brings each account back to its chat.
    let sessionChat = null;
    try { sessionChat = sessionStorage.getItem(`mg-open-chat:${me()}`); } catch { /* none */ }
    if (sessionChat && sessionChat !== String(view.chat_id)) return;
    if (!chats.some((c) => String(c.id) === String(view.chat_id))) return;
    restoring = true;
    try {
      if (String(App().currentChat()?.id) !== String(view.chat_id)) await App().openChatById(view.chat_id);
      // Let the first page lay out before scrolling. (Not requestAnimationFrame:
      // it never fires while the window starts hidden in the tray.)
      await new Promise((r) => setTimeout(r, 80));
      if (view.anchor_id) await scrollTo(view.anchor_id, view.anchor_offset || 0);
      if (view.info_open && App().currentChat()) Info()?.show(App().currentChat());
    } catch (e) { console.warn("restore", e); } finally { restoring = false; }
  }

  async function reopenWindows(list) {
    if (!isDesktop() || !list?.length) return;
    // Once per launch, not on every reload of the main window.
    try { if (sessionStorage.getItem("mg-windows-restored")) return; sessionStorage.setItem("mg-windows-restored", "1"); } catch { /* fine */ }
    for (const d of list) await call("open_chat_window", { account: me(), chatId: d.chat_id, title: d.title || "" }).catch(() => {});
  }

  let started = false;
  Hooks.chatsRendered.add((chats) => {
    if (started || !chats?.length || me() == null) return;
    started = true;
    if (isChatWindow) {
      openWindowChat(chats).catch(fail);
      return;
    }
    call("restore_get", { account: me() }).then(async (r) => {
      enabled = !!r?.enabled;
      if (!enabled) return;
      await restoreView(r.view, chats);
      await reopenWindows(r.detached);
    }).catch(() => {});
  });

  // ---- chat windows ---------------------------------------------------------------------

  async function openWindowChat(chats) {
    const known = chats.find((c) => String(c.id) === windowChat);
    if (known) await App().openChatById(known.id);
    else {
      const info = await call("chat_info", { chatId: Number(windowChat) }).catch(() => null);
      await App().openPeer({ id: Number(windowChat), title: info?.title || "Chat", username: info?.username, kind: info?.kind || "channel", photo: info?.photo });
    }
    document.title = `${App().currentChat()?.title || "Chat"} — MelloGram`;
  }
  // The window title follows the chat shown (a link may open another one).
  if (isChatWindow) Hooks.chatOpen.add((chat) => { document.title = `${chat.title} — MelloGram`; });

  async function openInWindow(chat) {
    try { await call("open_chat_window", { account: me(), chatId: Number(chat.id), title: chat.title || "" }); } catch (e) { fail(e); }
  }

  Hooks.chatActions.set("mg-open-window", {
    label: "Open in new window",
    when: () => isDesktop() && !isChatWindow,
    onClick: (chat) => openInWindow(chat),
  });

  // ---- Settings → Windows & Restore -------------------------------------------------------

  async function page() {
    const r = me() != null ? await call("restore_get", { account: me() }).catch(() => null) : null;
    const on = r ? !!r.enabled : enabled;
    const sw = window.MelloGram.SettingsKit.sw;
    return [
      h("h2", { text: "Windows & Restore" }),
      h("div", { class: "mg-field-row" },
        h("div", {}, h("label", { text: "Restore windows and chats on relaunch" }),
          h("div", { class: "mg-hint", text: "Each account reopens the chat it had open, at the same place, with the info panel if it was open. On desktop the main window keeps its size and position, and chats open in their own windows come back too. Off: nothing about open chats is kept on this device." })),
        sw(on, async (v) => {
          try { await call("restore_set_enabled", { enabled: v }); enabled = v; if (v) saveSoon(0); UI.toast(v ? "Windows and chats will be restored" : "Nothing will be restored; what was remembered is deleted", "success"); } catch (e) { fail(e); }
        })),
      isDesktop() ? h("p", { class: "mg-hint", text: "Right-click a chat and choose “Open in new window” to keep it in a window of its own." }) : null,
    ];
  }
  if (!isChatWindow) window.MelloGram.Settings?.addPage?.("restore", { group: "System", label: "Windows & Restore", render: page }, "general");

  window.MelloGram.Restore = { isChatWindow, openInWindow, currentView, apply: (view) => restoreView(view, App().chats()), saveNow: () => saveSoon(0) };
})();
