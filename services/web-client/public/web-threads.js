// Forum topics on the web: a forum opens on its topic list (pinned first,
// unread counts, closed marks); a topic opens as its own conversation where
// messages are read and sent. Admins and members allowed to can create a
// topic, rename it, close or reopen it, pin it and delete it (right-click or
// long-press a topic, or use the ⋯ menu inside it). Channel comments use the same
// thread view (chats.js ctx.openComments).
import { el } from "./web-actions.js";
import { showDialog, showMenu } from "./message-tools.js";
import { TOPIC_COLORS, sortTopics, topicColor } from "./thread-tools.js";

export function installThreads(ctx) {
  const { client, sdk } = ctx;
  // CSP allows no style attributes, so colours go through the CSSOM.
  const tint = (node, color) => { node.style.background = color; return node; };
  const btn = (text, run, cls = "mw-ghost", extra = {}) => el("button", { type: "button", class: `mw-btn ${cls}`, text, onclick: run, ...extra });
  const panel = el("div", { class: "mw-topics", hidden: true, role: "region", "aria-label": "Topics" });
  ctx.messagesEl.before(panel);
  let showing = null; // chat id whose topics are shown
  let topics = [];

  const canManage = (chat) => chat.creator || Boolean(chat.adminRights?.manageTopics);

  async function showTopics(chat) {
    showing = String(chat.id);
    panel.hidden = false;
    ctx.messagesEl.hidden = true;
    ctx.composer.hidden = true;
    panel.replaceChildren(el("p", { class: "mw-muted", text: "Loading topics…" }));
    try {
      const res = await client.call({ _: "messages.getForumTopics", peer: chat.inputPeer, offsetDate: 0, offsetId: 0, offsetTopic: 0, limit: 100 });
      if (showing !== String(chat.id)) return;
      topics = sortTopics(res.topics);
      draw(chat);
    } catch (e) {
      if (showing === String(chat.id)) panel.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Topics are not available.") }));
    }
  }

  function draw(chat) {
    panel.replaceChildren(
      el("div", { class: "mw-row mw-topics-head" }, el("b", { text: `${topics.length} topic${topics.length === 1 ? "" : "s"}` }), btn("New topic", () => createTopic(chat), "mw-primary")),
      el("ul", { class: "mw-topic-list" }, topics.map((t) => el("li", {},
        el("button", { type: "button", class: "tg-chat mw-topic", "data-topic": String(t.id), onclick: () => open(chat, t) },
          tint(el("span", { class: "mw-topic-icon", "aria-hidden": "true", text: t.id === 1 ? "#" : [...t.title][0] || "#" }), topicColor(t.iconColor)),
          el("span", { class: "tg-chat-meta" },
            el("span", { class: "tg-chat-top" }, el("span", { class: "tg-chat-name", text: `${t.pinned ? "📌 " : ""}${t.title}${t.closed ? " 🔒" : ""}` })),
            el("span", { class: "tg-chat-bottom" }, el("span", { class: "tg-chat-last", text: t.closed ? "Closed" : "" }),
              t.unreadCount ? el("span", { class: "tg-unread", text: String(t.unreadCount) }) : null)))))));
  }

  // Right-click or long-press a topic for its actions.
  const topicAt = (target) => {
    const id = Number(target.closest?.("[data-topic]")?.dataset.topic);
    const chat = ctx.selected();
    const topic = topics.find((t) => t.id === id);
    return chat && topic ? { chat, topic } : null;
  };
  const menuAt = (hit, x, y) => {
    const items = topicActions(hit.chat, hit.topic, () => showTopics(hit.chat));
    if (items.length) showMenu(x, y, items);
  };
  panel.addEventListener("contextmenu", (e) => {
    const hit = topicAt(e.target);
    if (!hit) return;
    e.preventDefault();
    menuAt(hit, e.clientX, e.clientY);
  }, { signal: ctx.signal });
  let press;
  panel.addEventListener("touchstart", (e) => {
    const hit = topicAt(e.target);
    if (!hit) return;
    const t = e.touches[0];
    press = setTimeout(() => menuAt(hit, t.clientX, t.clientY), 500);
  }, { passive: true, signal: ctx.signal });
  for (const ev of ["touchend", "touchmove", "touchcancel"]) panel.addEventListener(ev, () => clearTimeout(press), { passive: true, signal: ctx.signal });

  /** Rename, close or reopen, pin or unpin, delete: for admins who manage topics and a topic's creator. */
  function topicActions(chat, topic, after = () => {}) {
    const manage = canManage(chat);
    if (!manage && !topic.my) return [];
    const run = (label, fn, patch) => async () => {
      try { await fn(); Object.assign(topic, patch); ctx.say(label); await after(); } catch (e) { ctx.fail(e, "Not changed."); }
    };
    return [
      { label: "Rename topic…", run: () => topicForm("Rename topic", topic, async (title) => {
        await client.editForumTopic({ chatId: chat.inputPeer, topicId: topic.id, title });
        topic.title = title;
        ctx.say("Topic renamed.");
        await after();
      }) },
      topic.id !== 1 && { label: topic.closed ? "Reopen topic" : "Close topic",
        run: run(topic.closed ? "Topic reopened." : "Topic closed.", () => client.toggleForumTopicClosed({ chatId: chat.inputPeer, topicId: topic.id, closed: !topic.closed }), { closed: !topic.closed }) },
      manage && { label: topic.pinned ? "Unpin topic" : "Pin topic",
        run: run(topic.pinned ? "Topic unpinned." : "Topic pinned.", () => client.toggleForumTopicPinned({ chatId: chat.inputPeer, topicId: topic.id, pinned: !topic.pinned }), { pinned: !topic.pinned }) },
      manage && topic.id !== 1 && { label: "Delete topic…", danger: true, run: () => showDialog(`Delete “${topic.title}”?`, (body, close) => body.append(
        el("p", { text: "This deletes the topic and all its messages for everyone. It can't be undone." }),
        el("div", { class: "mw-row" }, btn("Delete topic", async () => {
          close();
          try {
            await client.deleteForumTopicHistory(chat.inputPeer, topic.id);
            ctx.say("Topic deleted.");
            if (ctx.thread()?.topId === topic.id) ctx.closeThread();
            else await after();
          } catch (e) { ctx.fail(e, "Topic not deleted."); }
        }, "mw-danger"), btn("Cancel", close)))) },
    ].filter(Boolean);
  }

  function open(chat, topic) {
    hide();
    ctx.openThread({ kind: "topic", peer: chat.inputPeer, topId: topic.id, title: topic.title, topic, back: () => showTopics(chat) });
  }

  function hide() {
    showing = null;
    panel.hidden = true;
    panel.replaceChildren();
  }

  function topicForm(title, initial, submit) {
    showDialog(title, (body, close) => {
      const name = el("input", { maxlength: "128", "aria-label": "Topic name", placeholder: "Topic name" });
      name.value = initial?.title || "";
      let color = initial?.iconColor || TOPIC_COLORS[0];
      const colors = el("div", { class: "mw-row", role: "radiogroup", "aria-label": "Icon colour" }, TOPIC_COLORS.map((c) => tint(el("button", {
        type: "button", class: "mw-swatch", "aria-label": topicColor(c), "aria-pressed": String(c === color),
        onclick: (e) => { color = c; for (const b of colors.children) b.setAttribute("aria-pressed", String(b === e.currentTarget)); },
      }), topicColor(c))));
      if (initial) colors.hidden = true; // Telegram keeps the colour a topic was created with.
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(name, colors, note, btn("Save", async () => {
        if (!name.value.trim()) { note.textContent = "Give the topic a name."; return; }
        try { await submit(name.value.trim(), color); close(); } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
      }, "mw-primary"));
      name.focus();
    });
  }

  function createTopic(chat) {
    topicForm("New topic", null, async (title, icon) => {
      const msg = await client.createForumTopic({ chatId: chat.inputPeer, title, icon });
      ctx.say("Topic created.");
      await showTopics(chat);
      const created = topics.find((t) => t.id === msg?.id) || topics.find((t) => t.title === title);
      if (created) open(chat, created);
    });
  }

  return {
    chosen(chat, thread) {
      if (chat?.forum && !thread) void showTopics(chat);
      else hide();
    },
    chatMenu(chat, thread) {
      if (!chat?.forum) return [];
      if (!thread) return [{ label: "New topic…", run: () => createTopic(chat) }];
      const topic = thread.topic;
      if (thread.kind !== "topic" || !topic) return [];
      return topicActions(chat, topic);
    },
    dispose() { panel.remove(); },
  };
}
