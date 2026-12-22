// Chat list on the web, matching the desktop app:
//   • chat folders as tabs (Telegram's own folders, synced with every app),
//     with a folder editor: create, edit, reorder, delete
//   • the Archive, and archive / unarchive from a chat's menu
//   • mute for a while or forever, unmute
//   • pin, mark as read or unread
// Right-click (or long-press) a chat for its menu.
import { el } from "./web-actions.js";
import { showDialog, showMenu } from "./message-tools.js";
import { FOLDER_EXCLUDES, FOLDER_TYPES, chatInFolder, folderDraft, folderProblems, folderTL, folderTitle, folderUnread, isUserFolder, markedId, moveItem, nextFolderId, orderInFolder } from "./folder-rules.js";
import { MUTE_CHOICES, muteUntil } from "./account-tools.js";

export function installChatList(ctx) {
  const { client, sdk, me } = ctx;
  const selfId = me?.id;
  const btn = (text, run, cls = "mw-ghost", extra = {}) => el("button", { type: "button", class: `mw-btn ${cls}`, text, onclick: run, ...extra });
  let folders = [];
  let activeFolder = null; // folder id, "archived", or null for the built-in tabs

  // ---- folder tabs -----------------------------------------------------------------
  const tabs = el("span", { class: "mw-folder-tabs" });
  ctx.filtersEl.prepend(tabs);
  const builtinAll = ctx.filtersEl.querySelector('[data-filter="all"]');
  if (builtinAll) tabs.before(builtinAll);
  const archiveTab = el("button", { type: "button", "data-folder": "archived", text: "Archived" });
  ctx.filtersEl.append(archiveTab);

  function drawTabs() {
    const chats = ctx.chats();
    tabs.replaceChildren(...folders.map((f) => {
      const unread = folderUnread(chats, f, selfId);
      return el("button", { type: "button", "data-folder": String(f.id), class: activeFolder === f.id ? "is-active" : "", title: folderTitle(f) },
        `${f.emoticon ? `${f.emoticon} ` : ""}${folderTitle(f)}`, unread ? el("span", { class: "mw-tab-badge", text: String(unread) }) : null);
    }));
    const archived = chats.filter((c) => c.archived).length;
    archiveTab.hidden = !archived && activeFolder !== "archived";
    archiveTab.textContent = archived ? `Archived (${archived})` : "Archived";
    archiveTab.classList.toggle("is-active", activeFolder === "archived");
  }

  function select(id) {
    activeFolder = id;
    for (const b of ctx.filtersEl.querySelectorAll("button")) b.classList.remove("is-active");
    if (id === "archived") ctx.setBuiltinFilter("archived");
    else {
      const folder = folders.find((f) => f.id === id);
      if (folder) ctx.setListFilter((c) => chatInFolder(c, folder, selfId), (list) => orderInFolder(list, folder, selfId));
      else { activeFolder = null; ctx.setBuiltinFilter("all"); builtinAll?.classList.add("is-active"); }
    }
    drawTabs();
  }

  ctx.filtersEl.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.folder) { e.stopPropagation(); select(b.dataset.folder === "archived" ? "archived" : Number(b.dataset.folder)); }
    else if (b.dataset.filter) { activeFolder = null; drawTabs(); }
  }, { signal: ctx.signal, capture: true });
  ctx.filtersEl.addEventListener("contextmenu", (e) => {
    if (!e.target.closest("button")) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [{ label: "Edit folders…", run: manageFolders }]);
  }, { signal: ctx.signal });

  async function loadFolders() {
    try {
      const res = await client.call({ _: "messages.getDialogFilters" });
      folders = (res.filters || []).filter(isUserFolder);
      if (activeFolder != null && activeFolder !== "archived" && !folders.some((f) => f.id === activeFolder)) select(null);
      else if (typeof activeFolder === "number") select(activeFolder);
      drawTabs();
    } catch { /* folders are optional */ }
  }

  // ---- folder editor -----------------------------------------------------------------
  function manageFolders() {
    showDialog("Chat folders", (body) => {
      const draw = () => {
        body.replaceChildren(
          el("p", { class: "mw-muted", text: "Folders are saved to your Telegram account and appear in every app." }),
          ...folders.map((f, i) => el("div", { class: "mw-privacy-row" },
            el("span", { text: `${f.emoticon ? `${f.emoticon} ` : ""}${folderTitle(f)}` }),
            el("span", { class: "mw-row" },
              btn("↑", () => reorder(i, i - 1, draw), "mw-ghost", { disabled: i === 0, "aria-label": `Move ${folderTitle(f)} up` }),
              btn("↓", () => reorder(i, i + 1, draw), "mw-ghost", { disabled: i === folders.length - 1, "aria-label": `Move ${folderTitle(f)} down` }),
              btn("Edit", () => editFolder(f, draw)),
              btn("Delete", () => removeFolder(f, draw), "mw-ghost")))),
          btn("New folder", () => editFolder(null, draw), "mw-primary"));
      };
      draw();
    });
  }

  async function reorder(from, to, redraw) {
    const next = moveItem(folders, from, to);
    try {
      await client.call({ _: "messages.updateDialogFiltersOrder", order: next.map((f) => f.id) });
      folders = next;
      drawTabs();
      redraw();
    } catch (e) { ctx.fail(e, "Order not saved."); }
  }

  function removeFolder(folder, redraw) {
    showDialog(`Delete “${folderTitle(folder)}”?`, (body, close) => body.append(
      el("p", { text: "The folder is removed from every app. The chats in it stay." }),
      el("div", { class: "mw-row" }, btn("Delete folder", async () => {
        close();
        try {
          await client.call({ _: "messages.updateDialogFilter", id: folder.id });
          folders = folders.filter((f) => f.id !== folder.id);
          if (activeFolder === folder.id) select(null);
          drawTabs();
          redraw();
        } catch (e) { ctx.fail(e, "Folder not deleted."); }
      }, "mw-danger"), btn("Cancel", close))));
  }

  function chatPicker(chosen, label) {
    const box = el("div", { class: "mw-folder-chats" });
    const filter = el("input", { type: "search", class: "mw-search", placeholder: `Search chats to ${label}`, "aria-label": `Search chats to ${label}` });
    const list = el("div", { class: "tg-forward-list" });
    const draw = () => {
      const q = filter.value.trim().toLowerCase();
      list.replaceChildren(...ctx.chats().filter((c) => !q || c.displayName.toLowerCase().includes(q)).slice(0, 80).map((c) => {
        const box2 = el("input", { type: "checkbox" });
        box2.checked = chosen.has(String(c.id));
        box2.addEventListener("change", () => (box2.checked ? chosen.set(String(c.id), c.inputPeer) : chosen.delete(String(c.id))));
        return el("label", { class: "tg-forward-row" }, box2, ` ${c.displayName}`);
      }));
    };
    filter.addEventListener("input", draw);
    draw();
    box.append(filter, list);
    return box;
  }

  function editFolder(folder, redraw) {
    const draft = folder ? folderDraft(folder) : { id: nextFolderId(folders), title: "", emoticon: "", flags: {}, include: [], exclude: [], pinned: [] };
    const asMap = (peers) => new Map(peers.map((p) => [String(markedId(p, selfId)), p]));
    const include = asMap([...draft.pinned, ...draft.include]);
    const exclude = asMap(draft.exclude);
    showDialog(folder ? `Edit “${draft.title}”` : "New folder", (body, close) => {
      const title = el("input", { maxlength: "12", "aria-label": "Folder name", placeholder: "Folder name" });
      title.value = draft.title;
      const emoji = el("input", { maxlength: "4", "aria-label": "Folder emoji", placeholder: "Emoji (optional)", class: "mw-short" });
      emoji.value = draft.emoticon;
      const checks = (pairs) => pairs.map(([k, label]) => {
        const c = el("input", { type: "checkbox" });
        c.checked = Boolean(draft.flags[k]);
        c.addEventListener("change", () => { draft.flags[k] = c.checked; });
        return el("label", { class: "tg-check" }, c, ` ${label}`);
      });
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(
        el("div", { class: "mw-row" }, title, emoji),
        el("h4", { text: "Include chat types" }), ...checks(FOLDER_TYPES),
        el("h4", { text: "Hide chats that are" }), ...checks(FOLDER_EXCLUDES),
        el("details", {}, el("summary", { text: "Always include these chats" }), chatPicker(include, "include")),
        el("details", {}, el("summary", { text: "Never include these chats" }), chatPicker(exclude, "exclude")),
        note,
        btn("Save folder", async () => {
          // Pinned order is kept for chats that stay; new ones are plain includes.
          const keepPinned = draft.pinned.filter((p) => include.has(String(markedId(p, selfId))));
          const pinnedIds = new Set(keepPinned.map((p) => String(markedId(p, selfId))));
          const next = {
            ...draft, title: title.value, emoticon: emoji.value.trim(),
            pinned: keepPinned,
            include: [...include].filter(([id]) => !pinnedIds.has(id)).map(([, p]) => p),
            exclude: [...exclude.values()],
          };
          const problems = folderProblems(next);
          if (problems.length) { note.textContent = problems[0]; return; }
          try {
            const filter = folderTL(next);
            await client.call({ _: "messages.updateDialogFilter", id: next.id, filter });
            folders = folder ? folders.map((f) => (f.id === next.id ? filter : f)) : [...folders, filter];
            close();
            if (activeFolder === next.id) select(next.id);
            drawTabs();
            redraw?.();
            ctx.say("Folder saved.");
          } catch (e) { note.textContent = sdk.telegramError(e, "Folder not saved."); }
        }, "mw-primary"));
      title.focus();
    });
  }

  // ---- per-chat actions --------------------------------------------------------------
  async function change(chat, label, fn, patch) {
    try {
      await fn();
      Object.assign(chat, patch);
      ctx.renderChats();
      drawTabs();
      ctx.say(label);
    } catch (e) { ctx.fail(e, "That didn't work."); }
  }
  const setArchived = (chat, archived) => change(chat, archived ? "Archived." : "Moved back to chats.",
    () => client.call({ _: "folders.editPeerFolders", folderPeers: [{ _: "inputFolderPeer", peer: chat.inputPeer, folderId: archived ? 1 : 0 }] }), { archived });
  const setMuted = (chat, seconds) => change(chat, seconds ? "Muted." : "Unmuted.",
    () => client.call({ _: "account.updateNotifySettings", peer: { _: "inputNotifyPeer", peer: chat.inputPeer }, settings: { _: "inputPeerNotifySettings", muteUntil: muteUntil(seconds) } }), { muted: Boolean(seconds) });
  const setPinned = (chat, pinned) => change(chat, pinned ? "Pinned." : "Unpinned.",
    () => client.call({ _: "messages.toggleDialogPin", pinned, peer: { _: "inputDialogPeer", peer: chat.inputPeer } }), { pinned });

  function folderItems(chat) {
    return folders.filter((f) => f._ === "dialogFilter").map((f) => {
      const inside = chatInFolder(chat, f, selfId);
      return { label: `${inside ? "Remove from" : "Add to"} “${folderTitle(f)}”`, run: async () => {
        const draft = folderDraft(f);
        const id = String(chat.id);
        const without = (peers) => peers.filter((p) => String(markedId(p, selfId)) !== id);
        const next = inside
          ? { ...draft, include: without(draft.include), pinned: without(draft.pinned), exclude: [...without(draft.exclude), chat.inputPeer] }
          : { ...draft, include: [...without(draft.include), chat.inputPeer], exclude: without(draft.exclude) };
        try {
          const filter = folderTL(next);
          await client.call({ _: "messages.updateDialogFilter", id: f.id, filter });
          folders = folders.map((x) => (x.id === f.id ? filter : x));
          if (activeFolder === f.id) select(f.id);
          drawTabs();
          ctx.say("Folder updated.");
        } catch (e) { ctx.fail(e, "Folder not updated."); }
      } };
    });
  }

  function chatMenu(chat, x, y) {
    const unread = chat.unreadCount > 0 || chat.markedUnread;
    showMenu(x, y, [
      { label: chat.pinned ? "Unpin" : "Pin", run: () => setPinned(chat, !chat.pinned) },
      { label: unread ? "Mark as read" : "Mark as unread", run: () => (unread
        ? change(chat, "Marked as read.", () => client.readHistory(chat.inputPeer, { clearMentions: true }), { unreadCount: 0, markedUnread: false })
        : change(chat, "Marked as unread.", () => client.markChatUnread(chat.inputPeer), { markedUnread: true })) },
      ...(chat.muted ? [{ label: "Unmute", run: () => setMuted(chat, 0) }]
        : MUTE_CHOICES.map(([label, secs]) => ({ label: `Mute for ${label.toLowerCase()}`.replace("for forever", "forever"), run: () => setMuted(chat, secs) }))),
      chat.self ? null : { label: chat.archived ? "Unarchive" : "Archive", run: () => setArchived(chat, !chat.archived) },
      ...folderItems(chat),
      { label: "Edit folders…", run: manageFolders },
    ].filter(Boolean));
  }

  const rowChat = (target) => {
    const b = target.closest?.("button[data-id]");
    return b ? ctx.chat(b.dataset.id) : null;
  };
  ctx.chatList.addEventListener("contextmenu", (e) => {
    const chat = rowChat(e.target);
    if (!chat) return;
    e.preventDefault();
    chatMenu(chat, e.clientX, e.clientY);
  }, { signal: ctx.signal });
  let press;
  ctx.chatList.addEventListener("touchstart", (e) => {
    const chat = rowChat(e.target);
    if (!chat) return;
    const t = e.touches[0];
    press = setTimeout(() => chatMenu(chat, t.clientX, t.clientY), 500);
  }, { passive: true, signal: ctx.signal });
  for (const ev of ["touchend", "touchmove", "touchcancel"]) ctx.chatList.addEventListener(ev, () => clearTimeout(press), { passive: true, signal: ctx.signal });

  ctx.addSetting?.("🗂 Chat folders", manageFolders);
  void loadFolders();
  // Unread badges on tabs follow the list.
  const observer = new MutationObserver(() => drawTabs());
  observer.observe(ctx.chatList, { childList: true });

  return {
    chatMenu: (chat, thread) => (thread ? [] : [
      { label: chat.muted ? "Unmute" : "Mute forever", run: () => setMuted(chat, chat.muted ? 0 : Infinity) },
      !chat.self && { label: chat.archived ? "Unarchive" : "Archive", run: () => setArchived(chat, !chat.archived) },
    ].filter(Boolean)),
    dispose() {
      observer.disconnect();
      tabs.remove();
      archiveTab.remove();
    },
  };
}
