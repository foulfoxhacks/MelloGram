// Forum topics on the web: a forum opens on its topic list (pinned first,
// unread counts, closed marks); a topic opens as its own conversation where
// messages are read and sent. Admins and members allowed to can create a
// topic, rename it, and close or reopen it. Channel comments use the same
// thread view (chats.js ctx.openComments).
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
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
        el("button", { type: "button", class: "tg-chat mw-topic", onclick: () => open(chat, t) },
          tint(el("span", { class: "mw-topic-icon", "aria-hidden": "true", text: t.id === 1 ? "#" : [...t.title][0] || "#" }), topicColor(t.iconColor)),
          el("span", { class: "tg-chat-meta" },
            el("span", { class: "tg-chat-top" }, el("span", { class: "tg-chat-name", text: `${t.pinned ? "📌 " : ""}${t.title}${t.closed ? " 🔒" : ""}` })),
            el("span", { class: "tg-chat-bottom" }, el("span", { class: "tg-chat-last", text: t.closed ? "Closed" : "" }),
              t.unreadCount ? el("span", { class: "tg-unread", text: String(t.unreadCount) }) : null)))))));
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
      if (thread.kind !== "topic" || !topic || !(canManage(chat) || topic.my)) return [];
      return [
        { label: "Rename topic…", run: () => topicForm("Rename topic", topic, async (title) => {
          await client.editForumTopic({ chatId: chat.inputPeer, topicId: topic.id, title });
          topic.title = title;
          ctx.say("Topic renamed.");
        }) },
        topic.id !== 1 && { label: topic.closed ? "Reopen topic" : "Close topic", run: async () => {
          try {
            await client.toggleForumTopicClosed({ chatId: chat.inputPeer, topicId: topic.id, closed: !topic.closed });
            topic.closed = !topic.closed;
            ctx.say(topic.closed ? "Topic closed." : "Topic reopened.");
          } catch (e) { ctx.fail(e, "Not changed."); }
        } },
      ].filter(Boolean);
    },
    dispose() { panel.remove(); },
  };
}
