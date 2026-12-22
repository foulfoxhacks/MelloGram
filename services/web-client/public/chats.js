import { renderEntities, reactionList, QUICK_REACTIONS, showMenu, showDialog } from "./message-tools.js";
// The shared formatting model (also the desktop composer's): ++underline++, quotes, custom emoji.
import { parseFormatting, toMarkup } from "./rich-format.js";
import { installFeatures } from "./web-features.js";
import { installActions } from "./web-actions.js";
import { installMoney } from "./web-money.js";
import { avatarColor, chatPreview, chatSubtitle, chatTime, dayLabel, initials, messageTime, unreadBadge } from "./chat-format.js";
import { aroundWindow, commentsOf, quoteOf, selectionActions, selectionText } from "./thread-tools.js";
import { messageLink, parseTmeLink } from "./link-parse.js";
import { MAX_IN_MEMORY, formatBytes, memorySink, progressLabel } from "./media-paging.js";
import { MODULES } from "./web-modules.js";

const byId = (id) => document.getElementById(id);
const panel = byId("chats-panel");
const chatsEl = byId("chat-list");
const status = byId("chat-status");
const messagesEl = byId("messages");
const heading = byId("chats-heading");
const reload = byId("reload-messages");
const older = byId("older-messages");
const reloadChats = byId("reload-chats");
const backToChats = byId("back-to-chats");
const composer = byId("compose");
const draft = byId("compose-text");
const send = byId("send-message");
const signOut = byId("signout");
const forget = byId("forget-session");
const search = byId("chat-search");
const count = byId("chat-count");
const subtitle = byId("chat-sub");
const convAvatar = byId("conv-avatar");
const convEmpty = byId("conv-empty");
const filtersEl = byId("chat-filters");
const FILTERS = {
  all: (chat) => !chat.archived,
  unread: (chat) => !chat.archived && (chat.unreadCount > 0 || chat.markedUnread),
  personal: (chat) => !chat.archived && chat.kind === "user" && !chat.bot,
  groups: (chat) => !chat.archived && chat.kind === "group",
  channels: (chat) => !chat.archived && chat.kind === "channel",
  archived: (chat) => chat.archived,
};
const PAGE_SIZE = 30;
const MAX_HISTORY = 120;

export function openChats(client, sdk, user, onExit, { db } = {}) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let conversations = new Map();
  let selectedId = "";
  let view;
  let offset;
  let history = [];
  let loading = false;
  let loadingChats = false;
  let sending = false;
  let leaving = false;
  let downloading = false;
  let refreshTimer;
  let typingAt = -Infinity;
  let filter = "all";
  // A custom list filter (a chat folder) set by the chat-list module.
  let listFilter = null;
  // Forum topic or channel comments being viewed: { kind, peer, topId, title }.
  let thread = null;
  // True after jumping to an old message: the window is not the latest page.
  let detached = false;
  // Multi-select: message ids picked in the open chat.
  const picked = new Set();
  let quote = null;
  // Feature modules (web-modules.js), installed once the context exists.
  const modules = [];
  // Profile photos: object URLs by chat id, at most three downloads at a time.
  const photoUrls = new Map();
  const photoQueue = [];
  let photoRunning = 0;
  function pumpPhotos() {
    while (photoRunning < 3 && photoQueue.length) {
      const { chat, resolve } = photoQueue.shift();
      photoRunning++;
      // A stale cached bundle may lack downloadAvatar; resolve null rather
      // than leaving this slot (and the queue) stuck.
      Promise.resolve()
        .then(() => (typeof sdk.downloadAvatar === "function" ? sdk.downloadAvatar(client, chat.photo, signal) : null))
        .then((blob) => (blob && !signal.aborted ? URL.createObjectURL(blob) : null))
        .catch(() => null)
        .then((url) => { photoRunning--; resolve(url); pumpPhotos(); });
    }
  }
  function photoFor(chat) {
    const key = String(chat.id);
    if (!chat.photo) return Promise.resolve(null);
    if (!photoUrls.has(key)) photoUrls.set(key, new Promise((resolve) => { photoQueue.push({ chat, resolve }); pumpPhotos(); }));
    return photoUrls.get(key);
  }
  function attachPhoto(avatar, chat) {
    if (!chat?.photo) return;
    photoFor(chat).then((url) => {
      if (!url || !avatar.isConnected) return;
      const img = document.createElement("img");
      img.alt = "";
      img.src = url;
      img.addEventListener("error", () => img.remove());
      avatar.append(img);
    });
  }

  // Inline media: photos, stickers, GIFs and video posters load as they
  // scroll into view, three at a time. Object URLs are cached per message so
  // a history refresh does not download again, and released on chat change.
  const previewUrls = new Map();
  const previewQueue = [];
  let previewRunning = 0;
  function pumpPreviews() {
    while (previewRunning < 3 && previewQueue.length) {
      const job = previewQueue.shift();
      if (job.signal.aborted) { job.resolve(null); continue; }
      previewRunning++;
      const timeout = AbortSignal.any([job.signal, AbortSignal.timeout(60000)]);
      Promise.resolve()
        .then(() => sdk.downloadPreview(client, job.message, job.part, timeout))
        .then((blob) => (blob && !job.signal.aborted ? URL.createObjectURL(blob) : null))
        .catch(() => null)
        .then((url) => { previewRunning--; job.resolve(url); pumpPreviews(); });
    }
  }
  function previewUrl(message, part) {
    const key = `${message.chat.id}:${message.id}:${part}`;
    if (!previewUrls.has(key)) {
      const signal = view.signal;
      previewUrls.set(key, new Promise((resolve) => { previewQueue.push({ message, part, signal, resolve }); pumpPreviews(); }));
    }
    return previewUrls.get(key);
  }
  function forgetPreviews() {
    for (const p of previewUrls.values()) p.then((u) => u && URL.revokeObjectURL(u));
    previewUrls.clear();
    previewQueue.length = 0;
  }
  const previewObserver = "IntersectionObserver" in window
    ? new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { previewObserver.unobserve(e.target); e.target._load?.(); }
    }, { rootMargin: "300px" })
    : null;

  function previewEl(message, info) {
    const box = document.createElement("div");
    box.className = `tg-preview tg-preview-${info.kind}${info.sticker ? " is-sticker" : ""}${info.round ? " is-round" : ""}`;
    const w = Math.max(1, info.width || 320);
    const h = Math.max(1, info.height || 240);
    const maxW = info.sticker ? 180 : 320;
    const scale = Math.min(1, maxW / w, 360 / h);
    box.style.width = `${Math.round(w * scale)}px`;
    box.style.aspectRatio = `${w} / ${h}`;
    const play = (url) => {
      const video = document.createElement("video");
      video.src = url;
      video.muted = info.loop;
      video.loop = Boolean(info.loop);
      video.autoplay = true;
      video.playsInline = true;
      video.controls = !info.loop;
      box.replaceChildren(video);
      video.play().catch(() => {});
    };
    box._load = async () => {
      if (info.kind === "video") {
        const url = await previewUrl(message, "motion");
        if (url && box.isConnected) play(url);
        else if (box.isConnected) box.classList.add("is-failed");
        return;
      }
      const url = await previewUrl(message, "still");
      if (!box.isConnected) return;
      if (!url) { box.classList.add("is-failed"); return; }
      const img = document.createElement("img");
      img.alt = info.sticker ? "Sticker" : "Photo";
      img.src = url;
      img.decoding = "async";
      img.addEventListener("error", () => box.classList.add("is-failed"));
      box.replaceChildren(img);
      if (info.kind === "poster") {
        const badge = document.createElement("button");
        badge.type = "button";
        badge.className = "tg-play";
        const big = !info.playable && (message.media?.fileSize || Infinity) <= MAX_IN_MEMORY;
        badge.textContent = info.playable || big ? "▶" : "⤓";
        badge.title = info.playable ? "Play" : big ? `Play (${formatBytes(message.media.fileSize)} download)` : "Too large to play here — use Download";
        badge.disabled = !info.playable && !big;
        badge.addEventListener("click", async () => {
          badge.disabled = true;
          badge.textContent = "…";
          if (big) {
            // Larger videos are paged in with progress, then played.
            try {
              const blob = await sdk.downloadVideo(client, message.media, view.signal, (done, total) => { badge.textContent = `${Math.floor((done / total) * 100)}%`; });
              if (box.isConnected) play(URL.createObjectURL(blob));
            } catch { badge.textContent = "✕"; }
            return;
          }
          const motion = await previewUrl(message, "motion");
          if (motion && box.isConnected) play(motion); else { badge.textContent = "✕"; }
        });
        box.append(badge);
      }
    };
    if (previewObserver) previewObserver.observe(box); else box._load();
    return box;
  }

  const selected = () => conversations.get(selectedId);

  panel.hidden = false;
  panel.classList.remove("has-selection");
  byId("account-name").textContent = user.displayName;
  byId("account-avatar").textContent = initials(user.displayName);
  // Move focus into the console without ringing the conversation heading.
  chatsEl.tabIndex = -1;
  chatsEl.focus();

  function buttons() {
    const busy = loadingChats || sending || leaving;
    for (const button of chatsEl.querySelectorAll("button")) button.disabled = busy;
    reloadChats.disabled = busy;
    reload.disabled = !selected() || loading || sending || leaving;
    older.disabled = reload.disabled || !offset || history.length >= MAX_HISTORY;
    send.disabled = !selected() || sending || leaving;
    latestBtn.hidden = !detached;
    signOut.disabled = leaving || sending;
    forget.disabled = leaving || sending;
    chatsEl.setAttribute("aria-busy", String(loadingChats));
  }

  function avatarFor(name, id, className = "tg-chat-avatar") {
    const avatar = document.createElement("span");
    avatar.className = className;
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = initials(name);
    avatar.style.background = avatarColor(id);
    return avatar;
  }

  function renderChats() {
    count.textContent = conversations.size ? `(${conversations.size})` : "";
    const query = search.value.trim().toLowerCase();
    const keep = listFilter || FILTERS[filter] || FILTERS.all;
    // Searching looks through every chat, archived ones included.
    const pool = query ? [...conversations.values()] : (listFilter?.order ? listFilter.order([...conversations.values()]) : [...conversations.values()]);
    const shown = pool.filter((chat) => query || keep(chat)).filter((chat) => !query
      || chat.displayName.toLowerCase().includes(query) || (chat.username || "").toLowerCase().includes(query));
    if (!shown.length) {
      const empty = document.createElement("li");
      empty.className = "tg-sidebar-empty";
      empty.textContent = !conversations.size ? "No supported chats found."
        : query ? "No chats match your search." : "Nothing here right now.";
      chatsEl.replaceChildren(empty);
      return;
    }
    const rows = shown.map((chat) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tg-chat";
      button.dataset.id = String(chat.id);
      if (String(chat.id) === selectedId) button.setAttribute("aria-current", "true");

      const meta = document.createElement("span");
      meta.className = "tg-chat-meta";
      const top = document.createElement("span");
      top.className = "tg-chat-top";
      const name = document.createElement("span");
      name.className = "tg-chat-name";
      name.textContent = chat.displayName;
      if (chat.pinned && !listFilter) name.classList.add("is-pinned");
      if (chat.muted) name.classList.add("is-muted");
      if (chat.forum) name.classList.add("is-forum");
      const time = document.createElement("span");
      time.className = "tg-chat-time";
      time.textContent = chatTime(chat.lastDate);
      top.append(name);
      if (chat.lastOutgoing) {
        const receipt = document.createElement("span");
        receipt.className = chat.lastRead ? "tg-receipt is-read" : "tg-receipt";
        receipt.textContent = chat.lastRead ? "✓✓" : "✓";
        receipt.title = chat.lastRead ? "Read" : "Sent";
        top.append(receipt);
      }
      top.append(time);
      const bottom = document.createElement("span");
      bottom.className = "tg-chat-bottom";
      const last = document.createElement("span");
      last.className = "tg-chat-last";
      last.textContent = chatPreview(chat);
      const badge = document.createElement("span");
      badge.className = chat.muted ? "tg-unread is-muted" : "tg-unread";
      badge.textContent = unreadBadge(chat) || (chat.markedUnread ? "•" : "");
      badge.hidden = !badge.textContent;
      badge.setAttribute("aria-label", badge.textContent ? `${badge.textContent} unread` : "");
      bottom.append(last, badge);
      meta.append(top, bottom);

      const avatar = avatarFor(chat.displayName, chat.id);
      attachPhoto(avatar, chat);
      button.append(avatar, meta);
      item.append(button);
      item.dataset.id = String(chat.id);
      return item;
    });
    chatsEl.replaceChildren(...rows);
    // Modules may group rows (Telegram Communities) after they are drawn.
    for (const m of modules) { try { m.chatList?.(chatsEl, shown, { query, folder: Boolean(listFilter) }); } catch { /* the plain list stays */ } }
  }

  // ---- message actions (desktop parity) ---------------------------------------------
  let replyTo = null;
  const replyBar = document.createElement("div");
  replyBar.className = "tg-reply-bar";
  replyBar.hidden = true;
  const replyText = document.createElement("span");
  const replyCancel = document.createElement("button");
  replyCancel.type = "button";
  replyCancel.className = "mw-icon-btn";
  replyCancel.textContent = "✕";
  replyCancel.setAttribute("aria-label", "Cancel reply");
  replyCancel.addEventListener("click", () => setReply(null));
  replyBar.append(replyText, replyCancel);
  composer.prepend(replyBar);

  /** Reply to a message, optionally quoting part of it ({ text, offset }). */
  function setReply(message, withQuote = null) {
    replyTo = message;
    quote = message ? withQuote : null;
    replyBar.hidden = !message;
    if (message) {
      const who = message.isOutgoing ? "yourself" : message.sender?.displayName || "message";
      replyText.textContent = withQuote
        ? `Quoting ${who}: “${withQuote.text.slice(0, 100)}”`
        : `Replying to ${who}: ${(message.text || "Media").slice(0, 100)}`;
      draft.focus();
    }
  }

  function flash(el) {
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("is-flash");
    setTimeout(() => el.classList.remove("is-flash"), 1200);
  }

  /** Scrolls to a message, loading the history around it when it is not on screen. */
  async function jumpTo(id) {
    const find = () => messagesEl.querySelector(`[data-id="${CSS.escape(String(id))}"]`);
    if (find()) return flash(find());
    const chat = selected();
    if (!chat || !Number.isInteger(Number(id)) || thread) { status.textContent = "That message is not loaded."; return; }
    const current = view;
    status.textContent = "Loading the message…";
    try {
      const page = await client.getHistory(chat.inputPeer, aroundWindow(Number(id), 40));
      if (current !== view || leaving) return;
      if (!page.some((m) => m.id === Number(id))) { status.textContent = "That message was deleted or is not available."; return; }
      history = [...page];
      offset = page.next;
      detached = true;
      renderHistory();
      buttons();
      status.textContent = "";
      const el = find();
      if (el) flash(el);
    } catch (error) {
      if (current === view) status.textContent = sdk.telegramError(error, "Could not load that message.");
    }
  }

  const latestBtn = document.createElement("button");
  latestBtn.type = "button";
  latestBtn.className = "mw-btn mw-ghost tg-latest";
  latestBtn.textContent = "Latest ↓";
  latestBtn.title = "Back to the newest messages";
  latestBtn.hidden = true;
  latestBtn.addEventListener("click", () => { detached = false; history = []; offset = undefined; void loadMessages(); }, { signal });
  reload.before(latestBtn);

  /** The part of a message the user selected with the mouse, as a quote. */
  function selectedQuote(message) {
    const sel = globalThis.getSelection?.();
    const text = sel && !sel.isCollapsed ? sel.toString().trim() : "";
    if (!text || !message.text) return null;
    const node = sel.anchorNode?.parentElement?.closest?.("[data-id]");
    if (node && node.dataset.id !== String(message.id)) return null;
    const at = message.text.indexOf(text);
    return at >= 0 ? { text: text.slice(0, 1024), offset: at } : null;
  }

  // ---- multi-select ------------------------------------------------------------------
  const selectBar = document.createElement("div");
  selectBar.className = "tg-select-bar";
  selectBar.hidden = true;
  composer.before(selectBar);
  const pickedMessages = () => history.filter((m) => picked.has(m.id));
  function canDeleteOthers(chat) {
    return Boolean(chat && (chat.kind === "user" || chat.creator || chat.adminRights?.deleteMessages));
  }
  function renderSelection() {
    const chat = selected();
    selectBar.hidden = !picked.size;
    composer.classList.toggle("is-selecting", picked.size > 0);
    messagesEl.classList.toggle("is-selecting", picked.size > 0);
    for (const item of messagesEl.querySelectorAll(".tg-msg[data-id]")) item.classList.toggle("is-picked", picked.has(Number(item.dataset.id)));
    if (!picked.size) return;
    const list = pickedMessages();
    const can = selectionActions(list, { canDeleteOthers: canDeleteOthers(chat) });
    const b = (label, run, cls = "mw-ghost", on = true) => {
      const x = document.createElement("button");
      x.type = "button"; x.className = `mw-btn ${cls}`; x.textContent = label; x.disabled = !on;
      x.addEventListener("click", run);
      return x;
    };
    const countEl = document.createElement("span");
    countEl.textContent = `${can.count} selected`;
    selectBar.replaceChildren(countEl,
      b("Forward", () => forwardDialog(list), "mw-ghost", can.forward),
      b("Copy", () => navigator.clipboard?.writeText(selectionText(list)).then(() => { status.textContent = "Copied."; }, () => {}), "mw-ghost", can.copy),
      b("Delete", () => deleteDialog(list), "mw-danger", can.delete),
      b("Cancel", () => clearSelection()));
  }
  function toggleSelect(message) {
    picked.has(message.id) ? picked.delete(message.id) : picked.add(message.id);
    renderSelection();
  }
  function clearSelection() { picked.clear(); renderSelection(); }

  async function act(label, fn) {
    try { await fn(); status.textContent = label; refreshSoon(); }
    catch (error) { status.textContent = sdk.telegramError(error, `${label.replace(/\.$/, "")} failed.`); }
  }

  const react = (message, emoji) => act(emoji ? "Reaction added." : "Reaction removed.", () => client.sendReaction({ chatId: selected().inputPeer, message: message.id, emoji }));

  function messageMenu(message, x, y) {
    const chat = selected();
    if (!chat) return;
    const fragment = selectedQuote(message);
    const items = [
      { label: "Reply", run: () => setReply(message) },
      fragment && { label: "Quote selection", run: () => setReply(message, fragment) },
      { label: "React…", run: () => showDialog("React", (body, close) => {
        const grid = document.createElement("div");
        grid.className = "tg-react-grid";
        for (const e of QUICK_REACTIONS) {
          const b = document.createElement("button");
          b.type = "button"; b.textContent = e; b.title = e;
          b.addEventListener("click", () => { close(); void react(message, e); });
          grid.append(b);
        }
        body.append(grid);
      }) },
    ];
    if (message.text) items.push({ label: "Copy text", run: () => navigator.clipboard?.writeText(message.text).then(() => { status.textContent = "Copied."; }, () => {}) });
    if (!message.raw?.noforwards && !chat.protected) items.push({ label: "Forward…", run: () => forwardDialog([message]) });
    items.push({ label: "Select", run: () => toggleSelect(message) });
    const link = messageLink(chat, message.id, thread?.kind === "topic" ? thread.topId : undefined);
    if (link) items.push({ label: "Copy link", run: () => navigator.clipboard?.writeText(link).then(() => { status.textContent = "Link copied."; }, () => {}) });
    for (const m of modules) for (const it of m.messageMenu?.(message, chat) || []) items.push(it);
    items.push({ label: message.isPinned ? "Unpin" : "Pin", run: () => act(message.isPinned ? "Unpinned." : "Pinned.", () => (message.isPinned
      ? client.unpinMessage({ chatId: chat.inputPeer, message: message.id })
      : client.pinMessage({ chatId: chat.inputPeer, message: message.id, notify: false }))) });
    if (message.isOutgoing && message.text) items.push({ label: "Edit", run: () => editDialog(message) });
    if (message.isOutgoing || canDeleteOthers(chat)) items.push({ label: "Delete", danger: true, run: () => deleteDialog([message]) });
    showMenu(x, y, items.filter(Boolean));
  }

  function editDialog(message) {
    showDialog("Edit message", (body, close) => {
      const area = document.createElement("textarea");
      area.rows = 4;
      area.value = toMarkup(message.text, message.raw?.entities);
      const save = document.createElement("button");
      save.type = "button"; save.className = "mw-btn mw-primary"; save.textContent = "Save";
      save.addEventListener("click", () => { close(); void act("Edited.", () => client.editMessage({ chatId: message.chat.inputPeer, message: message.id, text: parseFormatting(area.value) })); });
      body.append(area, save);
    });
  }

  function deleteDialog(messages) {
    const n = messages.length;
    showDialog(n > 1 ? `Delete ${n} messages?` : "Delete message?", (body, close) => {
      const p = document.createElement("p");
      p.textContent = `${n > 1 ? "They" : "It"} will be deleted for everyone in this chat. This can't be undone.`;
      const yes = document.createElement("button");
      yes.type = "button"; yes.className = "mw-btn mw-danger"; yes.textContent = "Delete";
      yes.addEventListener("click", () => { close(); clearSelection(); void act("Deleted.", () => client.deleteMessagesById(messages[0].chat.inputPeer, messages.map((m) => m.id), { revoke: true })); });
      const no = document.createElement("button");
      no.type = "button"; no.className = "mw-btn"; no.textContent = "Cancel";
      no.addEventListener("click", close);
      body.append(p, yes, no);
    });
  }

  function forwardDialog(messages) {
    showDialog(messages.length > 1 ? `Forward ${messages.length} messages` : "Forward message", (body, close) => {
      const picked = new Set();
      const filterBox = document.createElement("input");
      filterBox.type = "search"; filterBox.placeholder = "Search chats"; filterBox.className = "mw-search";
      const list = document.createElement("div");
      list.className = "tg-forward-list";
      const go = document.createElement("button");
      go.type = "button"; go.className = "mw-btn mw-primary"; go.textContent = "Forward"; go.disabled = true;
      const draw = () => {
        const q = filterBox.value.trim().toLowerCase();
        list.replaceChildren(...[...conversations.values()].filter((c) => !q || c.displayName.toLowerCase().includes(q)).slice(0, 60).map((c) => {
          const row = document.createElement("label");
          row.className = "tg-forward-row";
          const box = document.createElement("input");
          box.type = "checkbox"; box.checked = picked.has(c.id);
          box.addEventListener("change", () => { box.checked ? picked.add(c.id) : picked.delete(c.id); go.disabled = !picked.size; go.textContent = picked.size > 1 ? `Forward to ${picked.size} chats` : "Forward"; });
          row.append(box, document.createTextNode(` ${c.displayName}`));
          return row;
        }));
      };
      filterBox.addEventListener("input", draw);
      draw();
      go.addEventListener("click", () => {
        const from = messages[0].chat.inputPeer;
        const ids = messages.map((m) => m.id).sort((a, b) => a - b);
        const targets = [...picked].slice(0, 20).map((id) => conversations.get(String(id))).filter(Boolean);
        close();
        clearSelection();
        void act(`Forwarded to ${targets.length} chat${targets.length === 1 ? "" : "s"}.`, async () => {
          for (const t of targets) await client.forwardMessagesById({ fromChatId: from, messages: ids, toChatId: t.inputPeer });
        });
      });
      body.append(filterBox, list, go);
    });
  }

  // ---- search in this chat ----------------------------------------------------------
  const searchBtn = document.createElement("button");
  searchBtn.type = "button";
  searchBtn.className = "mw-btn mw-ghost";
  searchBtn.textContent = "Search";
  searchBtn.title = "Search messages in this chat";
  reload.before(searchBtn);
  searchBtn.addEventListener("click", () => {
    const chat = selected();
    if (!chat) return;
    showDialog(`Search in ${chat.displayName}`, (body, close) => {
      const q = document.createElement("input");
      q.type = "search"; q.placeholder = "Search messages"; q.className = "mw-search";
      const results = document.createElement("div");
      results.className = "tg-search-results";
      let timer;
      q.addEventListener("input", () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const query = q.value.trim();
          if (query.length < 2) { results.replaceChildren(); return; }
          results.textContent = "Searching…";
          try {
            const found = await client.searchMessages({ chatId: chat.inputPeer, query, limit: 50 });
            results.replaceChildren(...(found.length ? [...found].map((m) => {
              const b = document.createElement("button");
              b.type = "button"; b.className = "tg-search-hit";
              const meta = document.createElement("small");
              meta.textContent = `${m.isOutgoing ? "You" : m.sender?.displayName || ""} · ${m.date instanceof Date ? m.date.toLocaleString() : ""}`;
              const t = document.createElement("span");
              t.textContent = (m.text || "Media").slice(0, 200);
              b.append(meta, t);
              b.addEventListener("click", () => { close(); jumpTo(m.id); });
              return b;
            }) : [Object.assign(document.createElement("p"), { textContent: "No messages found." })]));
          } catch (error) { results.textContent = sdk.telegramError(error, "Search failed."); }
        }, 300);
      });
      body.append(q, results);
    });
  }, { signal });

  function renderHistory({ previous = false } = {}) {
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    const before = messagesEl.scrollHeight;
    const group = selected()?.kind === "group";
    let lastDay = "";
    const rows = history.slice().reverse().flatMap((message) => {
      // Service events need dedicated presentation (a module may draw them).
      // Self-destructing media is drawn by web-media.js (renderMedia).
      if (message.isService) {
        const line = modules.reduce((found, m) => found || m.service?.(message) || null, null);
        if (!line) return [];
        const li = document.createElement("li");
        li.className = "tg-service";
        li.append(line);
        return [li];
      }
      const out = [];
      const day = dayLabel(message.date);
      if (day && day !== lastDay) {
        const divider = document.createElement("li");
        divider.className = "tg-day";
        divider.textContent = day;
        out.push(divider);
        lastDay = day;
      }
      const item = document.createElement("li");
      item.className = message.isOutgoing ? "tg-msg is-out" : "tg-msg is-in";
      item.dataset.id = String(message.id);
      const bubble = document.createElement("div");
      bubble.className = "tg-bubble";
      const senderName = message.sender?.displayName || "Unknown";
      if (group && !message.isOutgoing) {
        const sender = document.createElement("span");
        sender.className = "tg-msg-meta";
        sender.textContent = senderName;
        bubble.append(sender);
        item.append(avatarFor(senderName, message.sender?.id, "tg-msg-avatar"));
      }
      const replyId = message.replyToMessage?.id;
      if (replyId) {
        const target = history.find((m) => m.id === replyId);
        const preview = document.createElement("button");
        preview.type = "button";
        preview.className = "tg-reply-preview";
        const quoted = quoteOf(message);
        const who = target ? (target.isOutgoing ? "You" : target.sender?.displayName || "") : "";
        if (quoted) {
          // The sender quoted part of the message: show that part, not the start.
          preview.classList.add("is-quote");
          const head = document.createElement("small");
          head.textContent = who || "Quote";
          const body = document.createElement("span");
          body.textContent = quoted.text.slice(0, 300);
          preview.append(head, body);
        } else {
          preview.textContent = target ? `${who}: ${(target.text || "Media").slice(0, 90)}` : "Reply to an earlier message";
        }
        // Replies to the topic's first message are just "in this topic".
        if (!(thread && replyId === thread.topId)) {
          preview.addEventListener("click", () => void jumpTo(replyId));
          bubble.append(preview);
        }
      }
      if (message.text) {
        const body = document.createElement("p");
        body.append(renderEntities(message.text, message.entities));
        bubble.append(body);
      }

      const special = features?.renderMedia(message) || modules.reduce((found, m) => found || m.renderMedia?.(message) || null, null);
      const media = special ? null : sdk.mediaFor(message);
      const preview = special || typeof sdk.previewFor !== "function" ? null : sdk.previewFor(message);
      if (preview) {
        bubble.append(previewEl(message, preview));
        if (preview.sticker) bubble.classList.add("has-sticker");
      }
      if (special) {
        bubble.append(special);
      } else if (media && preview && (preview.kind === "image")) {
        // The picture itself is shown; a small save link replaces the big button.
        const link = document.createElement("button");
        link.type = "button";
        link.className = "tg-save-link";
        link.textContent = "Save";
        link.addEventListener("click", () => void save(media, link));
        if (!preview.sticker) bubble.append(link);
      } else if (preview && !media) {
        // Protected chat: viewable, not downloadable.
      } else if (media) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "tg-download";
        button.textContent = `Download ${media.fileName || media.type || "attachment"}`;
        button.addEventListener("click", () => void save(media, button));
        bubble.append(button);
      } else if (message.media && !message.text) {
        const fallback = document.createElement("p");
        fallback.textContent = "Attachment unavailable in the web client.";
        bubble.append(fallback);
      }
      const time = document.createElement("time");
      time.className = "tg-msg-time";
      time.textContent = `${message.isPinned ? "📌 " : ""}${message.editDate ? "edited " : ""}${messageTime(message.date)}`;
      if (message.date instanceof Date) time.dateTime = message.date.toISOString();
      const reactions = reactionList(message);
      if (reactions.length) {
        const row = document.createElement("div");
        row.className = "tg-reactions";
        for (const r of reactions) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = r.chosen ? "tg-reaction is-chosen" : "tg-reaction";
          chip.textContent = `${r.label} ${r.count}`;
          chip.disabled = !r.emoji;
          chip.title = r.chosen ? "Your reaction — click to remove" : "React with this";
          chip.addEventListener("click", () => void react(message, r.chosen ? null : r.emoji));
          row.append(chip);
        }
        bubble.append(row);
      }
      const buttons = actions?.renderButtons(message);
      if (buttons) bubble.append(buttons);
      for (const m of modules) m.decorate?.(message, bubble, item);
      const comments = !thread ? commentsOf(message) : null;
      if (comments) {
        const open = document.createElement("button");
        open.type = "button";
        open.className = "tg-comments";
        open.textContent = comments.count ? `💬 ${comments.count.toLocaleString()} comment${comments.count === 1 ? "" : "s"}` : "💬 Leave a comment";
        open.addEventListener("click", () => void ctx.openComments(message));
        bubble.append(open);
      }
      const views = message.raw?.views;
      if (views) time.textContent = `👁 ${views.toLocaleString()} · ${time.textContent}`;
      bubble.append(time);
      item.setAttribute("aria-label", `${message.isOutgoing ? "You" : senderName}, ${time.textContent}`);
      if (picked.has(message.id)) item.classList.add("is-picked");
      item.addEventListener("click", (e) => {
        if (!picked.size || e.target.closest("a, .tg-reply-preview, video")) return;
        e.preventDefault();
        toggleSelect(message);
      });
      item.addEventListener("contextmenu", (e) => { e.preventDefault(); messageMenu(message, e.clientX, e.clientY); });
      let press;
      item.addEventListener("touchstart", (e) => { const t = e.touches[0]; press = setTimeout(() => messageMenu(message, t.clientX, t.clientY), 480); }, { passive: true });
      for (const ev of ["touchend", "touchmove", "touchcancel"]) item.addEventListener(ev, () => clearTimeout(press), { passive: true });
      item.append(bubble);
      out.push(item);
      return out;
    });
    if (!rows.length) {
      const empty = document.createElement("li");
      empty.className = "tg-empty";
      empty.textContent = "No messages here yet. Write the first one.";
      rows.push(empty);
    }
    messagesEl.replaceChildren(...rows);
    if (previous) messagesEl.scrollTop = messagesEl.scrollHeight - before;
    else if (nearBottom && !detached) messagesEl.scrollTop = messagesEl.scrollHeight;
    for (const m of modules) m.history?.(history, selected(), thread);
  }

  /**
   * Streams the file to disk where the browser can (File System Access), and
   * otherwise keeps it in memory up to MAX_IN_MEMORY. Large files are paged
   * through the media relay, so they are not limited to a few MiB.
   */
  async function fileSink(name, size) {
    if (typeof globalThis.showSaveFilePicker === "function" && size > 32 * 1024 * 1024) {
      const handle = await globalThis.showSaveFilePicker({ suggestedName: name });
      const stream = await handle.createWritable();
      return { disk: true, write: (bytes) => stream.write(bytes), close: () => stream.close(), abort: () => stream.abort() };
    }
    if (size > MAX_IN_MEMORY) throw Object.assign(new Error("too large"), { tooLarge: true });
    return memorySink("application/octet-stream");
  }

  async function save(media, button) {
    if (!view || downloading || leaving) return;
    const name = (media.fileName || "telegram-attachment").replace(/[\\/\x00-\x1f]/g, "_");
    const downloadSignal = view.signal;
    downloading = true;
    button.disabled = true;
    const label = button.textContent;
    const cancel = new AbortController();
    const both = AbortSignal.any([downloadSignal, cancel.signal]);
    status.textContent = `Downloading ${formatBytes(media.fileSize)} from Telegram…`;
    try {
      const sink = await fileSink(name, media.fileSize || 0);
      const result = await sdk.downloadPaged(client, media, {
        signal: both,
        sink,
        onProgress: (done, total) => { button.textContent = progressLabel(done, total); },
      });
      both.throwIfAborted();
      if (!sink.disk) {
        // Always opaque bytes, so a sender-defined MIME type cannot execute.
        const url = URL.createObjectURL(new Blob([result], { type: "application/octet-stream" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      status.textContent = sink.disk ? "Saved." : "Download ready.";
    } catch (error) {
      if (error?.name === "AbortError" && !downloadSignal.aborted) status.textContent = "Download canceled.";
      else if (error?.tooLarge) status.textContent = `This file is larger than ${formatBytes(MAX_IN_MEMORY)}. Use Chrome or Edge (they save straight to disk) or the MelloGram app.`;
      else if (!signal.aborted && !downloadSignal.aborted) status.textContent = sdk.telegramError(error, "Could not download this attachment. Try again.");
    } finally {
      downloading = false;
      button.disabled = false;
      button.textContent = label;
    }
  }

  // A topic or comment thread pages through messages.search with top_msg_id.
  const fetchPage = (chat, params) => (thread
    ? client.searchMessages({ chatId: thread.peer, query: "", threadId: thread.topId, limit: params.limit, offset: params.offset })
    : client.getHistory(chat.inputPeer, params));

  async function loadMessages({ previous = false, quiet = false } = {}) {
    const chat = selected();
    if (!chat || loading || leaving) return;
    // After a jump the window is an old page; a quiet refresh would replace it.
    if (detached && quiet) return;
    if (chat.forum && !thread) return;
    const current = view;
    loading = true;
    buttons();
    if (!quiet) status.textContent = "Loading messages…";
    try {
      // Refresh the loaded window so edits and deletions are reflected without
      // collapsing the older pages the user opened.
      const limit = previous ? Math.min(PAGE_SIZE, MAX_HISTORY - history.length)
        : Math.max(PAGE_SIZE, history.length);
      let page = await fetchPage(chat, { limit: Math.min(limit, 100), offset: previous ? offset : undefined });
      if (current.signal.aborted || leaving) return;
      const oldest = history.at(-1)?.id;
      while (!previous && page.next && page.length < MAX_HISTORY && (
        page.length < limit || (limit > PAGE_SIZE && page.at(-1)?.id > oldest)
      )) {
        const remaining = page.length < limit ? limit - page.length : PAGE_SIZE;
        const tail = await fetchPage(chat, {
          limit: Math.min(remaining, MAX_HISTORY - page.length), offset: page.next,
        });
        if (current.signal.aborted || leaving) return;
        const newRows = tail.filter((message) => message.id < page.at(-1)?.id);
        page = Object.assign([...page, ...newRows], { next: tail.next });
        if (!newRows.length) break;
      }
      if (current.signal.aborted || leaving) return;
      const merged = previous ? [...history, ...page] : page;
      history = [...new Map(merged.map((message) => [message.id, message])).values()];
      offset = page.next;
      renderHistory({ previous });
      if (!quiet) status.textContent = "";
      if (!previous && !detached && document.visibilityState === "visible" && page.length) {
        // Only acknowledge a conversation that the user actually opened.
        if (thread) void client.call({ _: "messages.readDiscussion", peer: thread.peer, msgId: thread.topId, readMaxId: page[0].id }).catch(() => {});
        else void client.readHistory(chat.inputPeer, { maxId: page[0].id }).catch(() => {});
      }
    } catch (error) {
      if (current.signal.aborted || leaving) return;
      if (sdk.sessionExpired(error)) return close("Your Telegram session ended. Sign in again.");
      if (!quiet) status.textContent = sdk.telegramError(error, "Could not load messages. Try refreshing.");
    } finally {
      if (current === view) {
        loading = false;
        buttons();
      }
    }
  }

  function choose(id = "", { keepThread = false } = {}) {
    setReply(null);
    if (!thread) actions.saveDraft(selected(), draft.value.trim() ? draft.value : "");
    if (!keepThread) thread = null;
    detached = false;
    picked.clear();
    renderSelection();
    view?.abort();
    forgetPreviews();
    view = new AbortController();
    selectedId = conversations.has(id) ? id : "";
    const chat = selected();
    panel.classList.toggle("has-selection", Boolean(chat));
    typingAt = -Infinity;
    loading = false;
    offset = undefined;
    history = [];
    messagesEl.replaceChildren();
    composer.reset();
    // Comments are written in the discussion group, so a read-only channel
    // still gets a composer there.
    composer.hidden = !chat || (chat.canPost === false && thread?.kind !== "comments");
    if (chat?.draft && !thread) draft.value = chat.draft;
    void actions.chosen(thread ? null : chat);
    heading.textContent = chat ? (thread ? thread.title : chat.displayName) : "Choose a chat";
    subtitle.textContent = thread ? (thread.kind === "topic" ? `Topic in ${chat.displayName}` : `Comments · ${chat.displayName}`) : chatSubtitle(chat);
    backToChats.setAttribute("aria-label", thread ? "Back" : "Back to conversations");
    panel.classList.toggle("in-thread", Boolean(thread));
    convAvatar.hidden = !chat;
    if (chat) {
      convAvatar.textContent = initials(chat.displayName);
      convAvatar.style.background = avatarColor(chat.id);
      attachPhoto(convAvatar, chat);
    }
    convEmpty.hidden = Boolean(chat);
    messagesEl.hidden = !chat;
    renderChats();
    buttons();
    for (const m of modules) m.chosen?.(chat, thread);
    // A forum opens on its topic list (web-threads.js), not its raw history.
    if (chat && !(chat.forum && !thread)) void loadMessages();
    else if (!chat) status.textContent = "";
  }

  async function loadChats({ quiet = false } = {}) {
    if (loadingChats || leaving) return;
    const wanted = selectedId;
    loadingChats = true;
    buttons();
    if (!quiet) status.textContent = "Loading chats…";
    try {
      const chats = await sdk.listChats(client);
      if (signal.aborted || leaving) return;
      conversations = new Map(chats.map((chat) => [String(chat.id), chat]));
      if (conversations.has(wanted)) {
        subtitle.textContent = chatSubtitle(selected());
        renderChats();
        if (!quiet && !history.length) status.textContent = "";
      } else {
        choose();
        if (!quiet) status.textContent = chats.length ? "" : "No supported chats found.";
      }
    } catch (error) {
      if (signal.aborted) return;
      if (sdk.sessionExpired(error)) return close("Your Telegram session ended. Sign in again.");
      if (!quiet) status.textContent = sdk.telegramError(error, "Could not load chats. Try refreshing.");
    } finally {
      loadingChats = false;
      if (!signal.aborted) buttons();
    }
  }

  function refreshSoon() {
    if (signal.aborted || !selected() || document.visibilityState !== "visible") return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (loading || sending) return refreshSoon();
      void loadMessages({ quiet: true });
    }, 600);
  }
  const onMessage = (message) => { if (String(message.chat.id) === selectedId) refreshSoon(); };
  client.onNewMessage.add(onMessage);
  client.onEditMessage.add(onMessage);
  client.onDeleteMessage.add(refreshSoon);

  // Unread counts change in chats the user is not looking at. Refresh the list
  // occasionally instead of on every message, and never while it is focused.
  let chatsTimer;
  const onAnyMessage = () => {
    if (signal.aborted || document.visibilityState !== "visible") return;
    clearTimeout(chatsTimer);
    chatsTimer = setTimeout(() => {
      if (signal.aborted || loadingChats || sending || chatsEl.contains(document.activeElement)) return;
      void loadChats({ quiet: true });
    }, 8000);
  };
  client.onNewMessage.add(onAnyMessage);

  function visibility() {
    if (document.visibilityState === "visible") refreshSoon();
    void client.setOnline(document.visibilityState === "visible").catch(() => {});
  }
  document.addEventListener("visibilitychange", visibility, { signal });
  visibility();
  chatsEl.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-id]");
    if (!button || button.disabled || button.dataset.id === selectedId) return;
    choose(button.dataset.id);
  }, { signal });
  backToChats.addEventListener("click", () => {
    if (thread) { const back = thread.back; thread = null; choose(selectedId); back?.(); return; }
    panel.classList.remove("has-selection");
    chatsEl.querySelector(`button[data-id="${CSS.escape(selectedId)}"]`)?.focus();
  }, { signal });
  reloadChats.addEventListener("click", () => void loadChats(), { signal });
  search.addEventListener("input", renderChats, { signal });
  filtersEl.addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    filter = button.dataset.filter;
    listFilter = null;
    for (const other of filtersEl.querySelectorAll("button")) other.classList.toggle("is-active", other === button);
    renderChats();
  }, { signal });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { search.value = ""; renderChats(); }
    if (event.key === "Enter") chatsEl.querySelector("button[data-id]")?.click();
  }, { signal });
  // Desktop parity: Ctrl+K (or /) jumps to chat search; Escape leaves a chat on phones.
  document.addEventListener("keydown", (event) => {
    const typing = event.target.closest?.("input, textarea");
    if ((event.key === "k" && (event.ctrlKey || event.metaKey)) || (event.key === "/" && !typing)) {
      event.preventDefault();
      search.focus();
      search.select();
    } else if (event.key === "Escape" && panel.classList.contains("has-selection") && !typing) {
      backToChats.click();
    }
  }, { signal });
  reload.addEventListener("click", () => void loadMessages(), { signal });
  older.addEventListener("click", () => void loadMessages({ previous: true }), { signal });
  draft.addEventListener("input", () => {
    if (!selected() || !draft.value || leaving || performance.now() - typingAt < 5000) return;
    typingAt = performance.now();
    void client.sendTyping(selected().inputPeer, "typing").catch(() => {});
  }, { signal });
  draft.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    composer.requestSubmit();
  }, { signal });
  composer.addEventListener("submit", async (event) => {
    event.preventDefault();
    const chat = selected();
    if (!chat || leaving || sending || !draft.value.trim()) return;
    const text = draft.value;
    sending = true;
    buttons();
    status.textContent = "Sending…";
    try {
      const formatted = parseFormatting(text);
      await client.sendText(thread ? thread.peer : chat.inputPeer, formatted.entities.length ? formatted : text, {
        disableWebPreview: true,
        ...sendTarget(),
        abortSignal: AbortSignal.timeout(30000),
      });
      if (draft.value === text) draft.value = "";
      chat.draft = ""; // Telegram clears it when a message is sent
      setReply(null);
      status.textContent = "Sent.";
      refreshSoon();
    } catch (error) {
      status.textContent = sdk.sessionExpired(error)
        ? "Your Telegram session ended. Sign in again."
        : sdk.telegramError(error, "Telegram did not confirm delivery. Refresh messages before trying again.");
    } finally {
      sending = false;
      buttons();
    }
  }, { signal });

  function close(message, detail = {}) {
    for (const m of modules) { try { m.dispose?.(); } catch { /* keep closing */ } }
    features.dispose();
    actions.dispose();
    money.dispose();
    lifetime.abort();
    view?.abort();
    clearTimeout(refreshTimer);
    clearTimeout(chatsTimer);
    client.onNewMessage.remove(onMessage);
    client.onEditMessage.remove(onMessage);
    client.onDeleteMessage.remove(refreshSoon);
    client.onNewMessage.remove(onAnyMessage);
    byId("account-name").textContent = "";
    byId("account-avatar").textContent = "M";
    status.textContent = "";
    chatsEl.replaceChildren();
    messagesEl.replaceChildren();
    composer.reset();
    heading.textContent = "Choose a chat";
    subtitle.textContent = "";
    convAvatar.hidden = true;
    convEmpty.hidden = false;
    messagesEl.hidden = true;
    search.value = "";
    count.textContent = "";
    for (const url of photoUrls.values()) url.then((u) => u && URL.revokeObjectURL(u));
    photoUrls.clear();
    photoQueue.length = 0;
    panel.hidden = true;
    onExit(message, detail);
  }

  signOut.addEventListener("click", async () => {
    if (leaving || sending) return;
    leaving = true;
    buttons();
    status.textContent = "Signing out of Telegram…";
    try {
      await client.logOut();
      // Revoking happens first, then the connection is closed, and only then is
      // the database deleted: an open client blocks the deletion and would leave
      // the authorization key on disk after a sign-out.
      await client.destroy().catch(() => {});
      await sdk.forgetDevice(db).catch(() => {});
      close("Signed out of Telegram.", { removed: true });
    } catch {
      leaving = false;
      buttons();
      status.textContent = "Telegram did not confirm sign-out. Retry, or use Forget this browser and end the session in Telegram Settings → Devices.";
    }
  }, { signal });
  forget.addEventListener("click", async () => {
    if (leaving || sending) return;
    leaving = true;
    buttons();
    status.textContent = "Clearing this browser…";
    // Close the connection before deleting the database, or the deletion is
    // blocked by the open client and the session survives the "clear".
    await client.destroy().catch(() => {});
    await sdk.forgetDevice(db).catch(() => {});
    close("This browser was cleared. If the session was not signed out, end it in Telegram Settings → Devices.", { removed: true });
  }, { signal });

  // Opens a chat that may not be in the list yet (contacts, search results,
  // a new group): resolves it and adds it to the conversations first.
  async function openPeer(info) {
    const key = String(info.id);
    if (!conversations.has(key)) {
      try {
        conversations.set(key, {
          id: info.id, displayName: info.name, inputPeer: info.inputPeer || await client.resolvePeer(info.id),
          unreadCount: 0, kind: ["user", "channel"].includes(info.kind) ? info.kind : "group", canPost: info.canPost ?? info.kind !== "channel", draft: "", pinned: false, username: info.username ?? null,
          members: null, status: null, lastSeen: null, bot: Boolean(info.bot), lastText: "", lastOutgoing: false, lastRead: false, photo: null, lastDate: null,
          supergroup: Boolean(info.supergroup), forum: Boolean(info.forum),
        });
      } catch (error) { status.textContent = sdk.telegramError(error, "That chat can't be opened here."); return; }
    }
    search.value = "";
    choose(key);
    if (info.jump) {
      for (let i = 0; i < 15 && loading; i++) await new Promise((r) => setTimeout(r, 200));
      await jumpTo(info.jump);
    }
  }

  /** mtcute send parameters for the open chat or thread, reply and quote included. */
  function sendTarget() {
    const out = {};
    // The General topic (id 1) takes plain messages, without a thread id.
    if (thread?.kind === "topic" && thread.topId !== 1) out.threadId = thread.topId;
    if (replyTo) out.replyTo = replyTo.id;
    else if (thread?.kind === "comments") out.replyTo = thread.topId;
    if (replyTo && thread?.kind === "comments") out.threadId = thread.topId;
    if (replyTo && quote?.text) {
      out.quote = { text: quote.text, entities: [] };
      if (Number.isInteger(quote.offset)) out.quoteOffset = quote.offset;
    }
    return out;
  }

  const features = installFeatures({ join: () => actions.join(), client, sdk, signal, selected, openPeer, refreshSoon, status, me: user });

  const actions = installActions({
    client, sdk, signal, selected, refreshSoon, reloadChats: loadChats, deselect: () => choose(), status, parseFormatting,
    target: () => (thread ? thread.peer : selected()?.inputPeer), sendTarget,
    moreItems: (chat) => modules.flatMap((m) => m.chatMenu?.(chat, thread) || []), me: user,
  });

  // The context the feature modules (web-modules.js) work with. A later
  // module (calls, secret chats, mini apps…) needs only this object.
  const ctx = {
    client, sdk, signal, me: user, status, parseFormatting,
    say: (text) => { status.textContent = text; },
    fail: (error, fallback) => { status.textContent = sdk.telegramError(error, fallback); },
    panel, chatList: chatsEl, messagesEl, composer, draft, filtersEl, search,
    composerTools: () => composer.querySelector(".mw-compose-tools") || composer,
    headerActions: byId("chats-heading").closest(".mw-conv-head").querySelector(".mw-conv-actions"),
    selected,
    chats: () => [...conversations.values()],
    chat: (id) => conversations.get(String(id)),
    history: () => history,
    thread: () => thread,
    openPeer, choose: (id) => choose(String(id)), jumpTo, setReply, refreshSoon, reloadChats: loadChats, renderChats, sendTarget,
    /** Shows only the chats `fn` keeps (a folder); null restores the built-in tabs. */
    setListFilter(fn, order) { listFilter = fn ? Object.assign((c) => fn(c), { order }) : null; renderChats(); },
    setBuiltinFilter(key) { listFilter = null; filter = FILTERS[key] ? key : "all"; renderChats(); },
    /** Opens a forum topic or a comment thread: { kind, peer, topId, title }. */
    openThread(next) {
      const chat = selected();
      if (!chat) return;
      thread = { ...next };
      choose(String(chat.id), { keepThread: true });
    },
    closeThread() { if (thread) { thread = null; choose(selectedId); } },
    async openComments(message) {
      try {
        const found = await client.call({ _: "messages.getDiscussionMessage", peer: message.chat.inputPeer, msgId: message.id });
        const top = (found.messages || []).find((m) => m._ === "message");
        const group = top && found.chats?.find((c) => String(c.id) === String(top.peerId?.channelId));
        if (!top || !group?.accessHash) throw new Error("no discussion");
        ctx.openThread({ kind: "comments", peer: { _: "inputPeerChannel", channelId: group.id, accessHash: group.accessHash }, topId: top.id, title: "Comments" });
      } catch (error) {
        status.textContent = sdk.telegramError(error, "Comments are not available for this post.");
      }
    },
    insertText(text) {
      draft.setRangeText(text, draft.selectionStart, draft.selectionEnd, "end");
      draft.dispatchEvent(new Event("input"));
      draft.focus();
    },
    /** Sends text to the open chat or thread (used by bot keyboards and commands). */
    async sendText(text) {
      const chat = selected();
      if (!chat) return;
      await client.sendText(thread ? thread.peer : chat.inputPeer, text, { ...sendTarget(), abortSignal: AbortSignal.timeout(30000) });
      setReply(null);
      refreshSoon();
    },
    /** True when a link was handled inside the app. */
    handleLink: () => false,
  };
  for (const install of MODULES) {
    try { modules.push(install(ctx) || {}); } catch (error) { console.warn("module failed", error?.message); }
  }

  // t.me links inside messages open here instead of in a new tab.
  messagesEl.addEventListener("click", (event) => {
    const a = event.target.closest?.("a[href]");
    if (!a || picked.size) return;
    const target = parseTmeLink(a.href);
    if (target && ctx.handleLink(target, a.href)) event.preventDefault();
  }, { signal });

  const money = installMoney({ client, sdk, status });
  ctx.payInvoice = (link) => money.payInvoice(link);

  choose();
  void loadChats();
}
