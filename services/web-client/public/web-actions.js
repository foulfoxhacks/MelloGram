// MelloGram Web: chat actions on mtcute:
//   • send photos and files (📎), as an album when there are several
//   • scheduled messages: send later, send now, delete
//   • bot buttons under messages
//   • join by link, leave, clear, mark as unread
//   • sponsored messages in channels, which Telegram's API terms require
import { showDialog, showMenu } from "./message-tools.js";
import { MAX_FILE, fileLimit, formatBytes, planUpload, progressLabel } from "./media-paging.js";

/**
 * Telegram's own limit (2000 MiB). Uploads go through the media relay in
 * parts (saveBigFilePart above 10 MiB), so the relay's per-connection budget
 * no longer caps file size.
 */
export const MAX_UPLOAD = MAX_FILE;
const ALBUM = 10;

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (typeof v === "boolean") node[k] = v;
    else if (v != null) node.setAttribute(k, v);
  }
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
}

/** Splits chosen files into messages: pictures and other files cannot share an album. */
export function planUploads(files, asFiles = false, { premium = false } = {}) {
  // planUpload applies Telegram's part rules (size and part count); a file it
  // refuses is reported instead of failing half-way through the upload.
  const fits = (f) => { try { return Boolean(f.size) && Boolean(planUpload(f.size, { premium })); } catch { return false; } };
  const tooLarge = files.filter((f) => f.size > fileLimit(premium) || (f.size && !fits(f)));
  const groups = [[], []];
  for (const file of files) if (fits(file)) groups[!asFiles && /^image\/(jpeg|png)$/.test(file.type) ? 0 : 1].push(file);
  const albums = groups.flatMap((list, i) => Array.from({ length: Math.ceil(list.length / ALBUM) }, (_, n) =>
    list.slice(n * ALBUM, (n + 1) * ALBUM).map((file) => ({ type: i ? "document" : "photo", file, fileName: file.name, fileMime: file.type || "application/octet-stream" }))));
  return { albums, tooLarge };
}

/** What an inline button does here: callback data stays out of the page's DOM. */
export function buttonAction(button) {
  const type = button?.type?._ ?? button?._ ?? "";
  const b = button?.type?._ ? { ...button.type, text: button.text } : button;
  if (/callback$/i.test(type)) return b.requiresPassword ? { kind: "unsupported" } : { kind: "callback", data: b.data };
  if (/webView$/i.test(type)) return /^https:\/\//i.test(b.url || "") ? { kind: "webView", url: b.url, simple: /simple/i.test(type) } : { kind: "unsupported" };
  if (/game$/i.test(type)) return { kind: "game" };
  if (/urlAuth$/i.test(type) && /^https?:\/\//i.test(b.url || "")) return { kind: "urlAuth", url: b.url, buttonId: b.buttonId };
  if (/url$/i.test(type) && /^https?:\/\//i.test(b.url || "")) return { kind: "url", url: b.url };
  if (/copy$/i.test(type)) return { kind: "copy", text: b.copyText };
  return { kind: "unsupported" };
}

/** A unix time as the value of a datetime-local input, in local time. */
export function scheduleInput(unix) {
  const d = new Date(unix * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Modules that open mini apps, games and login buttons: (message, action) => handled. */
export const buttonHandlers = new Set();

export function inlineRows(message) {
  const markup = message.raw?.replyMarkup;
  return markup?._ === "replyInlineMarkup" ? markup.rows.map((r) => r.buttons) : [];
}

export function installActions({ client, sdk, signal, selected, refreshSoon, reloadChats, deselect, status, parseFormatting, target = () => selected()?.inputPeer, sendTarget = () => ({}), moreItems = () => [], me = null }) {
  const say = (text) => { status.textContent = text; };
  const fail = (e, fallback) => say(sdk.telegramError(e, fallback));
  const composer = document.getElementById("compose");
  const draft = document.getElementById("compose-text");
  const button = (text, onclick, cls = "") => el("button", { type: "button", class: `mw-btn ${cls}`.trim(), text, onclick });

  // ---- files ---------------------------------------------------------------------

  let uploading = false;
  async function sendFiles(files, { scheduleDate } = {}) {
    const chat = selected();
    if (!chat || uploading || !files.length) return;
    const { albums, tooLarge } = planUploads(files, false, { premium: Boolean(me?.isPremium) });
    const limit = formatBytes(fileLimit(Boolean(me?.isPremium)));
    if (tooLarge.length) say(`${tooLarge[0].name} is over Telegram's ${limit} limit.`);
    if (!albums.length) return;
    uploading = true;
    const caption = draft.value.trim() ? parseFormatting(draft.value) : undefined;
    try {
      for (const [i, items] of albums.entries()) {
        const withCaption = items.map((item, n) => (i === 0 && n === 0 && caption ? { ...item, caption } : item));
        const progressCallback = items.length === 1 ? (sent, total) => say(`Uploading… ${progressLabel(sent, total)}`) : (n) => say(`Uploading ${n + 1} of ${items.length}…`);
        const params = { ...sendTarget(), progressCallback, schedule: scheduleDate, abortSignal: signal };
        if (items.length === 1) await client.sendMedia(target(), withCaption[0], params);
        else await client.sendMediaGroup(target(), withCaption, params);
      }
      if (caption) draft.value = "";
      say(tooLarge.length ? `Sent, except ${tooLarge.length} file${tooLarge.length === 1 ? "" : "s"} over ${limit}.` : "Sent.");
      refreshSoon();
    } catch (e) { fail(e, "The upload was not confirmed. Refresh messages before trying again."); }
    finally { uploading = false; }
  }
  const picker = el("input", { type: "file", multiple: true, hidden: true, onchange: () => { const files = [...picker.files]; picker.value = ""; void sendFiles(files); } });
  const attach = el("button", { type: "button", class: "mw-icon-btn", title: "Send photos or files (up to 2 GB each)", "aria-label": "Send photos or files", text: "📎", onclick: () => picker.click() });
  (composer.querySelector(".mw-compose-tools") || composer).prepend(attach, picker);
  composer.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    void sendFiles(files);
  }, { signal });

  // ---- scheduled messages -------------------------------------------------------------

  function sendLater() {
    const chat = selected();
    if (!chat) return;
    if (!draft.value.trim()) return say("Write the message first, then choose when to send it.");
    showDialog("Send later", (body, close) => {
      const at = el("input", { type: "datetime-local", "aria-label": "Send at" });
      body.append(at, button("Schedule", async () => {
        const date = new Date(at.value);
        if (!(date.getTime() > Date.now() + 10e3)) return say("Pick a time in the future.");
        close();
        try {
          await client.sendText(target(), parseFormatting(draft.value), { ...sendTarget(), schedule: date });
          draft.value = "";
          say(`Scheduled for ${date.toLocaleString()}.`);
        } catch (e) { fail(e, "Not scheduled."); }
      }, "mw-primary"));
    });
  }

  function scheduled() {
    const chat = selected();
    showDialog(`Scheduled in ${chat.displayName}`, async (body) => {
      const load = async () => {
        try {
          const r = await client.call({ _: "messages.getScheduledHistory", peer: chat.inputPeer, hash: sdk.longZero });
          const list = (r.messages || []).filter((m) => m._ === "message").sort((a, b) => a.date - b.date);
          const act = (fn) => async () => { try { await fn(); await load(); } catch (e) { fail(e, "That didn't work."); } };
          body.replaceChildren(...(list.length ? list.map((m) => el("div", { class: "mw-privacy-row" },
            el("span", { text: `${new Date(m.date * 1000).toLocaleString()} · ${(m.message || "Attachment").slice(0, 120)}` }),
            button("Edit", () => editScheduled(chat, m, load), "mw-ghost"),
            button("Send now", act(() => client.sendScheduled(chat.inputPeer, [m.id])), "mw-ghost"),
            button("Delete", act(() => client.deleteScheduledMessages(chat.inputPeer, [m.id])), "mw-ghost"))) : [el("p", { class: "mw-muted", text: "Nothing is scheduled in this chat." })]));
        } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Scheduled messages are unavailable.") })); }
      };
      await load();
    });
  }

  /** Changes a scheduled message's text and/or time (messages.editMessage with schedule_date). */
  function editScheduled(chat, m, reload) {
    showDialog("Edit scheduled message", (body, close) => {
      const area = el("textarea", { rows: "4", "aria-label": "Message" });
      area.value = m.message || "";
      area.disabled = !m.message && Boolean(m.media);
      const at = el("input", { type: "datetime-local", "aria-label": "Send at" });
      at.value = scheduleInput(m.date);
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(area, at, note, button("Save", async () => {
        const date = new Date(at.value);
        if (!(date.getTime() > Date.now() + 10e3)) { note.textContent = "Pick a time in the future."; return; }
        const formatted = area.disabled ? null : parseFormatting(area.value);
        if (formatted && !formatted.text.trim()) { note.textContent = "The message can't be empty."; return; }
        try {
          await client.call({ _: "messages.editMessage", peer: chat.inputPeer, id: m.id, scheduleDate: Math.floor(date.getTime() / 1000),
            ...(formatted ? { message: formatted.text, entities: formatted.entities } : {}) });
          close();
          say(`Rescheduled for ${date.toLocaleString()}.`);
          await reload();
        } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
      }, "mw-primary"));
    });
  }

  // ---- joining, leaving, clearing ---------------------------------------------------------

  function confirm(title, text, label, run) {
    showDialog(title, (body, close) => body.append(el("p", { text }),
      button(label, async () => { close(); try { await run(); } catch (e) { fail(e, "That didn't work."); } }, "mw-danger"), button("Cancel", close)));
  }

  function join() {
    showDialog("Join by link", (body, close) => {
      const link = el("input", { type: "text", class: "mw-search", placeholder: "https://t.me/… or @name", "aria-label": "Link" });
      const info = el("p", { class: "mw-muted" });
      const go = button("Continue", async () => {
        const raw = link.value.trim();
        const invite = /^(https?:\/\/)?(t\.me|telegram\.me)\/(\+|joinchat\/)[\w-]+$/i.test(raw);
        const name = /^(?:(?:https?:\/\/)?(?:t\.me|telegram\.me)\/|@)([A-Za-z]\w{3,31})\/?$/i.exec(raw)?.[1];
        if (!invite && !name) { info.textContent = "That is not a group or channel link."; return; }
        go.disabled = true;
        try {
          if (go.textContent === "Continue") {
            // Show what it is first; joining is a second, separate click.
            const p = invite ? await client.getChatPreview(raw) : await client.getChat(name);
            const n = p.memberCount ?? p.membersCount;
            info.textContent = `${p.title || p.displayName}${n ? ` · ${Number(n).toLocaleString()} members` : ""}`;
            go.textContent = "Join";
            link.readOnly = true;
          } else {
            await client.joinChat(invite ? raw : name);
            close();
            say("Joined.");
            await reloadChats();
          }
        } catch (e) { info.textContent = /INVITE_REQUEST_SENT/.test(String(e?.text || e)) ? "Request sent. An admin has to approve it." : sdk.telegramError(e, "Could not join with that link."); }
        go.disabled = false;
      }, "mw-primary");
      body.append(link, info, go);
    });
  }

  const gone = async (text) => { deselect(); say(text); await reloadChats(); };
  const menuBtn = el("button", { type: "button", class: "mw-btn mw-ghost", title: "Chat actions", "aria-label": "Chat actions", text: "⋯", onclick: (e) => {
    const chat = selected();
    if (!chat) return;
    const r = e.currentTarget.getBoundingClientRect();
    const posting = chat.canPost !== false;
    showMenu(r.left, r.bottom + 4, [
      posting && { label: "Send later…", run: sendLater },
      posting && { label: "Scheduled messages", run: scheduled },
      { label: "Mark as unread", run: async () => { try { await client.markChatUnread(chat.inputPeer); deselect(); await reloadChats(); } catch (x) { fail(x, "Not marked."); } } },
      ...moreItems(chat),
      chat.kind === "user" && { label: "Clear history…", danger: true, run: () => confirm("Clear history?", `This deletes the messages with ${chat.displayName} from your account on every device. They keep their copy. It can't be undone.`, "Clear", async () => { await client.deleteHistory(chat.inputPeer, { mode: "clear" }); say("History cleared."); refreshSoon(); }) },
      chat.kind !== "user" && { label: chat.kind === "channel" ? "Leave channel…" : "Leave group…", danger: true, run: () => confirm(`Leave ${chat.displayName}?`, "You will stop getting its messages. A private chat needs a new invite to come back.", "Leave", async () => { await client.leaveChat(chat.inputPeer); await gone("You left the chat."); }) },
    ].filter(Boolean));
  } });
  document.getElementById("reload-messages").before(menuBtn);

  // ---- bot buttons -------------------------------------------------------------------------------

  async function press(message, action) {
    if (action.kind === "copy") return navigator.clipboard.writeText(action.text).then(() => say("Copied."));
    if (action.kind === "url") {
      // The label can say anything, so show where it really goes.
      return showDialog("Open this link?", (body, close) => body.append(el("p", { text: action.url }), el("a", { class: "mw-btn mw-primary", href: action.url, target: "_blank", rel: "noopener noreferrer", text: "Open", onclick: close }), button("Cancel", close)));
    }
    for (const handle of buttonHandlers) if (await handle(message, action)) return;
    if (action.kind !== "callback") return say("This button only works in Telegram's own apps.");
    const a = await client.getCallbackAnswer({ chatId: message.chat.inputPeer, message: message.id, data: action.data });
    if (a?.message) say(a.message);
    if (/^https?:\/\//i.test(a?.url || "")) return press(message, { kind: "url", url: a.url });
  }

  function renderButtons(message) {
    const rows = inlineRows(message);
    if (!rows.length) return null;
    return el("div", { class: "tg-bot-buttons" }, rows.map((row) => el("div", {}, row.map((b) => {
      const action = buttonAction(b);
      return button(`${b.text}${action.kind === "url" || action.kind === "urlAuth" ? " ↗" : action.kind === "webView" || action.kind === "game" ? " ⧉" : ""}`, async (e) => {
        const target = e.currentTarget;
        target.disabled = true;
        try { await press(message, action); } catch (x) { fail(x, "The bot did not answer."); }
        target.disabled = false;
      }, "mw-ghost");
    }))));
  }

  // ---- sponsored messages ----------------------------------------------------------------------------

  const slot = el("aside", { class: "tg-sponsored", hidden: true, "aria-label": "Sponsored message" });
  composer.before(slot);
  const asked = new Map(); // chat id -> { at, list }: a result is reused for 5 minutes
  const viewed = new Set();
  const key = (ad) => [...ad.randomId].join();
  const observer = "IntersectionObserver" in globalThis ? new IntersectionObserver((entries) => {
    const ad = slot._ad;
    if (!ad || document.hidden || !entries.some((e) => e.isIntersecting) || viewed.has(key(ad))) return;
    viewed.add(key(ad));
    client.call({ _: "messages.viewSponsoredMessage", randomId: ad.randomId }).catch(() => viewed.delete(key(ad)));
  }, { threshold: 0.9 }) : null;

  async function sponsored(chat) {
    slot.hidden = true;
    slot._ad = null;
    observer?.disconnect();
    if (!chat || (chat.kind !== "channel" && !chat.bot)) return;
    const id = String(chat.id);
    let hit = asked.get(id);
    if (!hit || Date.now() - hit.at > 300e3) {
      const r = await client.call({ _: "messages.getSponsoredMessages", peer: chat.inputPeer }).catch(() => null);
      hit = { at: Date.now(), list: r?.messages || [] };
      asked.set(id, hit);
    }
    const ad = hit.list[0];
    if (!ad || String(selected()?.id) !== id) return;
    slot._ad = ad;
    slot.replaceChildren(el("small", { text: ad.recommended ? "Recommended" : "Sponsored" }), el("b", { text: ad.title }), el("p", { text: ad.message }),
      ad.sponsorInfo ? el("small", { text: ad.sponsorInfo }) : "",
      /^https?:\/\//i.test(ad.url) ? el("a", { class: "mw-btn mw-ghost", href: ad.url, target: "_blank", rel: "noopener noreferrer", text: ad.buttonText || "Open", onclick: () => { client.call({ _: "messages.clickSponsoredMessage", randomId: ad.randomId }).catch(() => {}); } }) : "");
    slot.hidden = false;
    observer?.observe(slot);
  }

  return {
    join,
    renderButtons,
    chosen: sponsored,
    /** Saves unsent text to the account, as Telegram's own apps do. */
    saveDraft(chat, text) {
      if (!chat || (chat.draft || "") === text) return;
      chat.draft = text;
      client.call({ _: "messages.saveDraft", peer: chat.inputPeer, message: text }).catch(() => {});
    },
    dispose() {
      observer?.disconnect();
      for (const node of [attach, picker, menuBtn, slot]) node.remove();
    },
  };
}
