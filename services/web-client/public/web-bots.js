// Bots on the web, matching the desktop app:
//   • the commands menu ("/" next to the composer) for bot chats and for
//     groups with bots
//   • reply keyboards: the newest keyboard a bot sent is shown above the
//     composer; text buttons send their label
//   • inline bots: type "@bot query" and pick a result to send
// Buttons that would share your phone number or location, and mini apps, are
// not offered here (they say so when pressed).
import { el } from "./web-actions.js";
import { showMenu } from "./message-tools.js";
import { activeReplyKeyboard, commandList, commandText, replyParams } from "./thread-tools.js";
import { parseInlineQuery } from "./link-parse.js";
import { inputChannelOf, inputUserOf } from "./tl-peers.js";

export function installBots(ctx) {
  const { client, sdk } = ctx;
  let commands = [];
  let commandsFor = "";
  let hiddenKeyboard = ""; // "chatId:messageId" the user closed

  // ---- commands menu -------------------------------------------------------------------
  const menuBtn = el("button", { type: "button", class: "mw-icon-btn", title: "Bot commands", "aria-label": "Bot commands", text: "/", hidden: true, onclick: (e) => {
    const chat = ctx.selected();
    if (!chat || !commands.length) return;
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(r.left, r.top - Math.min(360, commands.length * 36 + 12), commands.slice(0, 60).map((c) => ({
      label: `${commandText(c, chat.kind !== "user")}${c.description ? ` — ${c.description}` : ""}`,
      run: () => ctx.sendText(commandText(c, chat.kind !== "user")).catch((x) => ctx.fail(x, "Not sent.")),
    })));
  } });
  ctx.composerTools().append(menuBtn);

  async function loadCommands(chat) {
    const key = String(chat?.id ?? "");
    commandsFor = key;
    commands = [];
    menuBtn.hidden = true;
    if (!chat || chat.kind === "channel" || (chat.kind === "user" && !chat.bot)) return;
    try {
      let infos = [];
      let users = [];
      if (chat.kind === "user") {
        const full = await client.call({ _: "users.getFullUser", id: inputUserOf(chat.inputPeer) });
        infos = full.fullUser?.botInfo ? [{ ...full.fullUser.botInfo, userId: full.fullUser.botInfo.userId ?? chat.id }] : [];
        users = full.users || [];
      } else if (chat.supergroup) {
        const full = await client.call({ _: "channels.getFullChannel", channel: inputChannelOf(chat.inputPeer) });
        infos = full.fullChat?.botInfo || [];
        users = full.users || [];
      } else {
        const full = await client.call({ _: "messages.getFullChat", chatId: Math.abs(Number(chat.id)) });
        infos = full.fullChat?.botInfo || [];
        users = full.users || [];
      }
      if (commandsFor !== key) return;
      commands = commandList(infos, new Map(users.map((u) => [String(u.id), u])));
      menuBtn.hidden = !commands.length;
    } catch { /* no commands */ }
  }

  // ---- reply keyboards ----------------------------------------------------------------
  const keyboard = el("div", { class: "tg-reply-keyboard", hidden: true, role: "group", "aria-label": "Bot keyboard" });
  ctx.composer.before(keyboard);
  const kbToggle = el("button", { type: "button", class: "mw-icon-btn", title: "Show bot keyboard", "aria-label": "Show bot keyboard", text: "⌨", hidden: true, onclick: () => {
    hiddenKeyboard = "";
    drawKeyboard(ctx.history(), ctx.selected(), ctx.thread());
  } });
  ctx.composerTools().append(kbToggle);

  function drawKeyboard(history, chat, thread) {
    const kb = chat && !thread ? activeReplyKeyboard(history) : null;
    const id = kb ? `${chat.id}:${kb.messageId}` : "";
    kbToggle.hidden = !kb || hiddenKeyboard !== id;
    if (!kb || hiddenKeyboard === id) { keyboard.hidden = true; keyboard.replaceChildren(); return; }
    if (kb.placeholder) ctx.draft.placeholder = kb.placeholder;
    keyboard.classList.toggle("is-compact", kb.resize);
    keyboard.replaceChildren(
      ...kb.rows.map((row) => el("div", { class: "tg-kb-row" }, row.map((b) => el("button", { type: "button", class: "mw-btn", text: b.text, onclick: async () => {
        if (b.action.kind === "unsupported") return ctx.say(b.action.why);
        if (b.action.kind === "poll") return ctx.say("Use the 📊 button to create the poll this bot asks for.");
        if (b.action.kind === "webView") return ctx.openWebApp ? ctx.openWebApp({ chat, url: b.action.url, buttonText: b.text, keyboard: true }) : ctx.say("Mini apps are not available here.");
        try {
          await ctx.sendText(b.text);
          if (kb.singleUse) { hiddenKeyboard = id; drawKeyboard(history, chat, thread); }
        } catch (e) { ctx.fail(e, "Not sent."); }
      } })))),
      el("button", { type: "button", class: "mw-btn mw-ghost tg-kb-close", text: "Hide keyboard", onclick: () => { hiddenKeyboard = id; drawKeyboard(history, chat, thread); } }));
    keyboard.hidden = false;
  }

  // ---- inline bots --------------------------------------------------------------------
  const results = el("div", { class: "tg-inline-results", hidden: true, role: "listbox", "aria-label": "Inline results" });
  ctx.composer.append(results);
  const bots = new Map(); // username -> InputUser | null
  let seq = 0;
  let timer;

  async function botFor(name) {
    const k = name.toLowerCase();
    if (!bots.has(k)) {
      bots.set(k, client.resolvePeer(name).then((p) => (p._ === "inputPeerUser" ? inputUserOf(p) : null)).catch(() => null));
    }
    return bots.get(k);
  }

  function closeResults() { results.hidden = true; results.replaceChildren(); }

  async function query(parsed, offset = "") {
    const chat = ctx.selected();
    if (!chat) return;
    const mine = ++seq;
    const bot = await botFor(parsed.bot);
    if (!bot || mine !== seq) return closeResults();
    const peer = ctx.thread()?.peer || chat.inputPeer;
    try {
      const res = await client.call({ _: "messages.getInlineBotResults", bot, peer, query: parsed.query, offset });
      if (mine !== seq) return;
      const list = (res.results || []).slice(0, 50);
      if (!list.length && !offset) {
        results.replaceChildren(el("p", { class: "mw-muted", text: "No results." }));
        results.hidden = false;
        return;
      }
      const rows = list.map((r) => el("button", { type: "button", role: "option", class: "tg-inline-row", onclick: () => pick(res.queryId, r, peer) },
        el("b", { text: r.title || (r.type ? r.type[0].toUpperCase() + r.type.slice(1) : "Result") }),
        el("small", { class: "mw-muted", text: r.description || (r.photo ? "Photo" : r.document ? "File" : r.url || "") })));
      if (offset) results.querySelector(".tg-inline-more")?.remove(); else results.replaceChildren();
      results.append(...rows);
      if (res.nextOffset) results.append(el("button", { type: "button", class: "mw-btn mw-ghost tg-inline-more", text: "More results", onclick: () => query(parsed, res.nextOffset) }));
      results.hidden = false;
    } catch (e) {
      if (mine === seq) {
        // BOT_INLINE_DISABLED and friends: it's just text, not an inline query.
        if (/INLINE|BOT_/.test(String(e?.text || ""))) closeResults();
        else { results.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "The bot did not answer.") })); results.hidden = false; }
      }
    }
  }

  async function pick(queryId, result, peer) {
    closeResults();
    const thread = ctx.thread();
    const target = ctx.sendTarget();
    try {
      await client.call({
        _: "messages.sendInlineBotResult", peer, queryId, id: result.id, randomId: sdk.randomLong(), clearDraft: true,
        replyTo: replyParams({ replyTo: target.replyTo, thread: thread && !(thread.kind === "topic" && thread.topId === 1) ? { topId: thread.topId, replyTo: thread.topId } : null }),
      });
      ctx.draft.value = "";
      ctx.draft.dispatchEvent(new Event("input"));
      ctx.setReply(null);
      ctx.refreshSoon();
    } catch (e) { ctx.fail(e, "Not sent."); }
  }

  ctx.draft.addEventListener("input", () => {
    clearTimeout(timer);
    const parsed = parseInlineQuery(ctx.draft.value);
    if (!parsed) { seq++; closeResults(); return; }
    timer = setTimeout(() => void query(parsed), 450);
  }, { signal: ctx.signal });
  ctx.draft.addEventListener("keydown", (e) => { if (e.key === "Escape" && !results.hidden) { e.stopPropagation(); closeResults(); } }, { signal: ctx.signal });

  return {
    chosen(chat, thread) {
      closeResults();
      ctx.draft.placeholder = "Your message";
      keyboard.hidden = true;
      kbToggle.hidden = true;
      if (!thread) void loadCommands(chat); else { commands = []; menuBtn.hidden = true; }
    },
    history(list, chat, thread) { drawKeyboard(list, chat, thread); },
    dispose() { for (const n of [menuBtn, keyboard, kbToggle, results]) n.remove(); },
  };
}
