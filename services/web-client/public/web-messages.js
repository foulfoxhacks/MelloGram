// Message details on the web, matching the desktop app:
//   • who reacted, and with what
//   • who read a message in a group, and when your message was read in a
//     private chat (Telegram shows read times only where both sides allow it)
//   • translation of a message into your language, shown under the original
//   • go to date: jump to the first message of a day
import { el } from "./web-actions.js";
import { showDialog, renderEntities } from "./message-tools.js";
import { reactionRows, readLabel, sortReaders } from "./thread-tools.js";

/** The language messages are translated into: the browser's, as Telegram expects (ISO 639-1). */
export function translationTarget(languages = globalThis.navigator?.languages || []) {
  for (const tag of languages) {
    const code = String(tag || "").toLowerCase().split("-")[0];
    if (/^[a-z]{2}$/.test(code)) return code;
  }
  return "en";
}

/** Unix time of local midnight for a yyyy-mm-dd date input value, or null. */
export function dayStart(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) || d.getMonth() !== Number(m[2]) - 1 ? null : Math.floor(d.getTime() / 1000);
}

const READ_ERRORS = {
  YOUR_PRIVACY_RESTRICTED: "You hide your read times, so you can't see theirs either.",
  USER_PRIVACY_RESTRICTED: "They hide their read times.",
  MESSAGE_NOT_READ_YET: "Not read yet.",
  MESSAGE_TOO_OLD: "Read times are kept for a week only.",
  MSG_TOO_OLD: "Read receipts are kept for a week only.",
  CHAT_TOO_BIG: "Read receipts are only kept in smaller groups.",
};

export function installMessages(ctx) {
  const { client, sdk } = ctx;
  const translations = new Map(); // "chatId:msgId" -> { text, entities, shown }
  const key = (m) => `${m.chat.id}:${m.id}`;
  const errText = (e, fallback) => {
    for (const [code, text] of Object.entries(READ_ERRORS)) if (String(e?.text || e?.message || "").includes(code)) return text;
    return sdk.telegramError(e, fallback);
  };

  function reactions(message) {
    showDialog("Reactions", async (body) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const rows = reactionRows(await client.call({ _: "messages.getMessageReactionsList", peer: message.chat.inputPeer, id: message.id, limit: 100 }));
        body.replaceChildren(...(rows.length ? rows.map((r) => el("div", { class: "mw-privacy-row" },
          el("span", { text: r.name }), el("span", { text: `${r.emoji}${r.date ? ` · ${new Date(r.date * 1000).toLocaleString()}` : ""}` }))) : [el("p", { class: "mw-muted", text: "No one's reactions are visible here." })]));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Reactions are not visible here.") })); }
    });
  }

  function readers(message) {
    showDialog("Seen by", async (body) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const list = sortReaders(await client.call({ _: "messages.getMessageReadParticipants", peer: message.chat.inputPeer, msgId: message.id }));
        const users = list.length ? await client.getUsers(list.map((r) => r.userId)).catch(() => []) : [];
        const names = new Map(users.filter(Boolean).map((u) => [String(u.id), u.displayName]));
        body.replaceChildren(...(list.length ? list.map((r) => el("div", { class: "mw-privacy-row" },
          el("span", { text: names.get(String(r.userId)) || `User ${r.userId}` }), el("small", { class: "mw-muted", text: readLabel(r.date) }))) : [el("p", { class: "mw-muted", text: "No one has read it yet." })]));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: errText(e, "Readers are not available.") })); }
    });
  }

  async function readDate(message) {
    try {
      const r = await client.call({ _: "messages.getOutboxReadDate", peer: message.chat.inputPeer, msgId: message.id });
      ctx.say(readLabel(r.date));
    } catch (e) { ctx.say(errText(e, "The read time is not available.")); }
  }

  async function translate(message) {
    const k = key(message);
    const known = translations.get(k);
    if (known) { known.shown = !known.shown; redraw(message); return; }
    ctx.say("Translating…");
    try {
      const r = await client.call({ _: "messages.translateText", peer: message.chat.inputPeer, id: [message.id], toLang: translationTarget() });
      const t = r.result?.[0];
      if (!t?.text) throw new Error("empty");
      translations.set(k, { text: t.text, entities: t.entities || [], shown: true });
      ctx.say("");
      redraw(message);
    } catch (e) { ctx.fail(e, "Translation is not available for this message."); }
  }

  // Shows or hides a translation without waiting for the next history render.
  function redraw(message) {
    const item = ctx.messagesEl.querySelector(`.tg-msg[data-id="${CSS.escape(String(message.id))}"]`);
    const bubble = item?.querySelector(".tg-bubble");
    if (!bubble) return;
    bubble.querySelector(".tg-translation")?.remove();
    decorate(message, bubble);
  }

  // mtcute-style entities for renderEntities from raw TL entities.
  const kindOf = (t) => ({ messageEntityBold: "bold", messageEntityItalic: "italic", messageEntityUnderline: "underline", messageEntityStrike: "strikethrough",
    messageEntityCode: "code", messageEntityPre: "pre", messageEntityTextUrl: "text_link", messageEntityUrl: "url", messageEntitySpoiler: "spoiler", messageEntityBlockquote: "blockquote" })[t._];

  function decorate(message, bubble) {
    const t = translations.get(key(message));
    if (!t?.shown) return;
    const p = el("p", { class: "tg-translation" });
    p.append(renderEntities(t.text, t.entities.map((e) => ({ kind: kindOf(e), offset: e.offset, length: e.length, params: e.url ? { url: e.url } : undefined })).filter((e) => e.kind)));
    const time = bubble.querySelector(".tg-msg-time");
    const label = el("small", { class: "mw-muted", text: `Translated · ` }, el("button", { type: "button", class: "tg-save-link", text: "Show original", onclick: () => translate(message) }));
    const box = el("div", { class: "tg-translation" }, label, p);
    if (time) time.before(box); else bubble.append(box);
  }

  function goToDate(chat) {
    showDialog("Go to date", (body, close) => {
      const day = el("input", { type: "date", "aria-label": "Date" });
      const today = new Date();
      day.max = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
      day.value = day.max;
      const note = el("p", { class: "mw-muted", role: "status" });
      const go = async () => {
        const at = dayStart(day.value);
        if (at == null) { note.textContent = "Pick a date."; return; }
        note.textContent = "Looking…";
        try {
          // add_offset -1 with limit 1 asks for the first message at or after the date.
          const res = await client.call({ _: "messages.getHistory", peer: chat.inputPeer, offsetId: 0, offsetDate: at, addOffset: -1, limit: 1, maxId: 0, minId: 0, hash: sdk.longZero });
          const first = (res.messages || []).find((m) => m._ !== "messageEmpty");
          if (!first) { note.textContent = "No messages from that day on."; return; }
          close();
          await ctx.jumpTo(first.id);
        } catch (e) { note.textContent = sdk.telegramError(e, "That date could not be opened."); }
      };
      day.addEventListener("keydown", (e) => { if (e.key === "Enter") void go(); });
      body.append(day, note, el("button", { type: "button", class: "mw-btn mw-primary", text: "Go", onclick: go }));
      day.focus();
    });
  }

  return {
    chatMenu(chat, thread) { return thread ? [] : [{ label: "Go to date…", run: () => goToDate(chat) }]; },
    messageMenu(message, chat) {
      const items = [];
      if (message.text && !message.isOutgoing) items.push({ label: translations.get(key(message))?.shown ? "Hide translation" : "Translate", run: () => translate(message) });
      if (message.reactions?.reactions?.length && chat.kind !== "channel") items.push({ label: "Who reacted…", run: () => reactions(message) });
      if (message.isOutgoing && chat.kind === "group") items.push({ label: "Seen by…", run: () => readers(message) });
      if (message.isOutgoing && chat.kind === "user" && !chat.bot && !chat.self) items.push({ label: "When was it read?", run: () => readDate(message) });
      return items;
    },
    decorate,
    chosen() { translations.clear(); },
  };
}
