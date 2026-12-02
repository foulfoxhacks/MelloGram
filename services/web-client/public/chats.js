import { avatarColor, chatPreview, chatSubtitle, chatTime, dayLabel, initials, messageTime, unreadBadge } from "./chat-format.js";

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
  all: () => true,
  unread: (chat) => chat.unreadCount > 0,
  personal: (chat) => chat.kind === "user" && !chat.bot,
  groups: (chat) => chat.kind === "group",
};
const PAGE_SIZE = 30;
const MAX_HISTORY = 120;

export function openChats(client, sdk, user, onExit) {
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
    const keep = FILTERS[filter] || FILTERS.all;
    const shown = [...conversations.values()].filter((chat) => keep(chat)).filter((chat) => !query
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
      if (chat.pinned) name.classList.add("is-pinned");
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
      badge.className = "tg-unread";
      badge.textContent = unreadBadge(chat);
      badge.hidden = !badge.textContent;
      badge.setAttribute("aria-label", badge.textContent ? `${badge.textContent} unread` : "");
      bottom.append(last, badge);
      meta.append(top, bottom);

      const avatar = avatarFor(chat.displayName, chat.id);
      attachPhoto(avatar, chat);
      button.append(avatar, meta);
      item.append(button);
      return item;
    });
    chatsEl.replaceChildren(...rows);
  }

  function renderHistory({ previous = false } = {}) {
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    const before = messagesEl.scrollHeight;
    const group = selected()?.kind === "group";
    let lastDay = "";
    const rows = history.slice().reverse().flatMap((message) => {
      // Ephemeral content and service events need dedicated presentation.
      if (message.isService || message.ttlPeriod || message.raw.media?.ttlSeconds) return [];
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
      if (message.text) {
        const body = document.createElement("p");
        body.textContent = message.text;
        bubble.append(body);
      }

      const media = sdk.mediaFor(message);
      if (media) {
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
      time.textContent = messageTime(message.date);
      if (message.date instanceof Date) time.dateTime = message.date.toISOString();
      bubble.append(time);
      item.setAttribute("aria-label", `${message.isOutgoing ? "You" : senderName}, ${time.textContent}`);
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
    else if (nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  async function save(media, button) {
    if (!view || downloading || leaving) return;
    const downloadSignal = AbortSignal.any([view.signal, AbortSignal.timeout(30000)]);
    downloading = true;
    button.disabled = true;
    status.textContent = "Downloading from Telegram…";
    try {
      const file = await sdk.downloadMedia(client, media, downloadSignal);
      downloadSignal.throwIfAborted();
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = (media.fileName || "telegram-attachment").replace(/[\\/\x00-\x1f]/g, "_");
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = "Download ready.";
    } catch {
      if (!signal.aborted && !view?.signal.aborted && !downloadSignal.aborted) {
        status.textContent = "Could not download this attachment. The limit is 4 MiB.";
      } else if (downloadSignal.reason?.name === "TimeoutError") {
        status.textContent = "The download timed out.";
      }
    } finally {
      downloading = false;
      button.disabled = false;
    }
  }

  async function loadMessages({ previous = false, quiet = false } = {}) {
    const chat = selected();
    if (!chat || loading || leaving) return;
    const current = view;
    loading = true;
    buttons();
    if (!quiet) status.textContent = "Loading messages…";
    try {
      // Refresh the loaded window so edits and deletions are reflected without
      // collapsing the older pages the user opened.
      const limit = previous ? Math.min(PAGE_SIZE, MAX_HISTORY - history.length)
        : Math.max(PAGE_SIZE, history.length);
      let page = await client.getHistory(chat.inputPeer, { limit: Math.min(limit, 100), offset: previous ? offset : undefined });
      if (current.signal.aborted || leaving) return;
      const oldest = history.at(-1)?.id;
      while (!previous && page.next && page.length < MAX_HISTORY && (
        page.length < limit || (limit > PAGE_SIZE && page.at(-1)?.id > oldest)
      )) {
        const remaining = page.length < limit ? limit - page.length : PAGE_SIZE;
        const tail = await client.getHistory(chat.inputPeer, {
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
      if (!previous && document.visibilityState === "visible" && page.length) {
        // Only acknowledge a conversation that the user actually opened.
        void client.readHistory(chat.inputPeer, { maxId: page[0].id }).catch(() => {});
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

  function choose(id = "") {
    view?.abort();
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
    composer.hidden = !chat;
    heading.textContent = chat ? chat.displayName : "Choose a chat";
    subtitle.textContent = chatSubtitle(chat);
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
    if (chat) void loadMessages();
    else status.textContent = "";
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
    panel.classList.remove("has-selection");
    chatsEl.querySelector(`button[data-id="${CSS.escape(selectedId)}"]`)?.focus();
  }, { signal });
  reloadChats.addEventListener("click", () => void loadChats(), { signal });
  search.addEventListener("input", renderChats, { signal });
  filtersEl.addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    filter = button.dataset.filter;
    for (const other of filtersEl.querySelectorAll("[data-filter]")) other.classList.toggle("is-active", other === button);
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
      await client.sendText(chat.inputPeer, text, { disableWebPreview: true, abortSignal: AbortSignal.timeout(30000) });
      if (draft.value === text) draft.value = "";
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

  function close(message) {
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
    onExit(message);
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
      await sdk.forgetDevice().catch(() => {});
      close("Signed out of Telegram.");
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
    await sdk.forgetDevice().catch(() => {});
    close("This browser was cleared. If the session was not signed out, end it in Telegram Settings → Devices.");
  }, { signal });

  choose();
  void loadChats();
}
