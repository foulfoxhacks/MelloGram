// Telegram secret chats in the browser (experimental, off by default), as in
// MelloGram's desktop app (app/ui/secret.js): Telegram's own end-to-end
// one-to-one chats, which exist only on this device.
//  • Off until turned on in Settings → "🔐 Secret chats (experimental)…",
//    behind the same warning as the desktop app.
//  • Keys and messages are sealed with a non-extractable AES-GCM key kept in
//    IndexedDB (the overlay store's scheme, in its own database), locked until
//    "Unlock" is pressed on this page; a rolled-back store is refused.
//  • The protocol (DH checks, MTProto 2.0, seq_no, layers, re-keying) is the
//    desktop app's crate ported to JS: secret-core.js / secret-tl.js.
//  • Web limits: text with formatting, timers, typing, read receipts,
//    delete/clear, key picture and re-keying; attachments are listed but not
//    downloaded or sent.
import { el } from "./web-actions.js";
import { renderEntities, showDialog } from "./message-tools.js";
import { inputUserOf } from "./tl-peers.js";
import { coreToRender, tlToCore } from "./rich-format.js";
import { createOverlayStore, indexedDbBackend } from "./overlay-store.js";
import { SecretChat, generateKeyPair, randomI32, randomI64, validateDh, visualizationGrid, visualizationHex } from "./secret-core.js";
import { serviceMessage, textMessage } from "./secret-tl.js";
import { TTLS, VIS_COLORS, describeMedia, expiresAt, fromTlEntities, toTlEntities, ttlShort, typingLabel } from "./secret-tools.js";

export const WARNING = "Experimental. This is an independent implementation of Telegram's secret chat protocol and has not had an external security review. Do not rely on it for anything sensitive yet.";
const ENABLED = "mw-secret-enabled";
const VERSION = "mw-secret-version";
const MAX_KEPT = 500;
const MAX_QUEUED = 500;

export function installSecret(ctx, { store = createOverlayStore({ backend: indexedDbBackend(globalThis.indexedDB, "mellogram.secret.v1") }) } = {}) {
  const { client, sdk } = ctx;
  const enabled = () => localStorage.getItem(ENABLED) === "1";
  let unlocked = false;
  let chats = new Map(); // id -> { chat: SecretChat, title, messages: [], unread, typing }
  let queued = []; // updates that arrived while locked
  let dh = null;
  let saving = Promise.resolve();
  let openId = null;
  let repaint = () => {};

  // ---- storage --------------------------------------------------------------------------

  function save() {
    const snapshot = JSON.stringify([...chats.values()].map((c) => ({ state: c.chat.toJSON(), title: c.title, messages: c.messages, unread: c.unread })), (_, v) => (typeof v === "bigint" ? { $n: v.toString() } : v));
    const version = Number(localStorage.getItem(VERSION) || 0) + 1;
    saving = saving.then(async () => {
      await store.saveState("chats", new TextEncoder().encode(snapshot), version);
      localStorage.setItem(VERSION, String(version));
    }).catch((e) => ctx.fail(e, "Secret chats could not be saved on this device."));
    return saving;
  }

  async function unlock() {
    await store.unlock();
    const loaded = await store.loadState("chats", Number(localStorage.getItem(VERSION) || 0));
    chats = new Map();
    if (loaded) {
      const list = JSON.parse(new TextDecoder().decode(loaded.bytes), (_, v) => (v && typeof v.$n === "string" && Object.keys(v).length === 1 ? BigInt(v.$n) : v));
      for (const c of list) chats.set(String(c.state.id), { chat: SecretChat.fromJSON(c.state), title: c.title, messages: c.messages || [], unread: c.unread || 0 });
    }
    unlocked = true;
    paintButton();
    const pending = queued.splice(0);
    for (const [u] of pending) await onUpdate(u);
  }

  async function dhConfig() {
    const r = await client.call({ _: "messages.getDhConfig", version: dh?.version ?? 0, randomLength: 256 });
    if (r._ === "messages.dhConfig") dh = validateDh(r.g, r.p, r.version);
    if (!dh) throw new Error("Telegram sent no key exchange parameters.");
    return { cfg: dh, random: r.random };
  }

  const inputChat = (c) => ({ _: "inputEncryptedChat", chatId: c.chat.id, accessHash: sdk.longFrom(c.chat.accessHash.toString()) });

  async function send(c, out) {
    const req = out.service
      ? { _: "messages.sendEncryptedService", peer: inputChat(c), randomId: sdk.longFrom(out.randomId.toString()), data: out.data }
      : { _: "messages.sendEncrypted", peer: inputChat(c), randomId: sdk.longFrom(out.randomId.toString()), data: out.data };
    await client.call(req);
  }

  async function sendAll(c, list) { for (const o of list) await send(c, o); }

  async function discard(c, deleteHistory) {
    try { await client.call({ _: "messages.discardEncryption", chatId: c.chat.id, ...(deleteHistory ? { deleteHistory: true } : {}) }); } catch { /* already closed */ }
  }

  // ---- updates --------------------------------------------------------------------------

  function addMessage(c, m) {
    c.messages.push(m);
    if (c.messages.length > MAX_KEPT) c.messages.splice(0, c.messages.length - MAX_KEPT);
  }

  async function onUpdate(u) {
    if (u._ === "updateEncryption") await onChat(u.chat);
    else if (u._ === "updateNewEncryptedMessage") {
      await onMessage(u.message);
      if (u.qts) client.call({ _: "messages.receivedQueue", maxQts: u.qts }).catch(() => {});
    } else if (u._ === "updateEncryptedChatTyping") {
      const c = chats.get(String(u.chatId));
      if (c) { c.typing = Date.now() + 6000; repaint(); }
    } else if (u._ === "updateEncryptedMessagesRead") {
      const c = chats.get(String(u.chatId));
      if (c) { for (const m of c.messages) if (m.out && m.date <= u.maxDate && !m.read) { m.read = true; if (m.ttl) m.expires = expiresAt(Date.now(), m.ttl); } await save(); repaint(); }
    }
  }

  async function onChat(e) {
    const id = String(e.id);
    const c = chats.get(id);
    if (e._ === "encryptedChatRequested") {
      if (c) return;
      const { cfg } = await dhConfig();
      const known = ctx.chat?.(String(e.adminId));
      const entry = { chat: SecretChat.incoming(e.id, BigInt(String(e.accessHash)), String(e.adminId), e.gA, cfg, Math.floor(Date.now() / 1000)), title: known?.displayName || `User ${e.adminId}`, messages: [], unread: 1 };
      chats.set(id, entry);
      ctx.say(`${entry.title} wants to start a secret chat. Open 🔐 to accept or decline.`);
    } else if (e._ === "encryptedChat" && c?.chat.status === "waiting") {
      try {
        const notes = c.chat.complete(e.gAOrB, BigInt(String(e.keyFingerprint)), Math.floor(Date.now() / 1000));
        await sendAll(c, notes);
      } catch (err) {
        c.chat.close(err.message);
        await discard(c, false);
        ctx.say(`The secret chat with ${c.title} was closed: ${err.message}`);
      }
    } else if (e._ === "encryptedChatDiscarded" && c) {
      c.chat.close("closed by the other side");
      if (e.historyDeleted) c.messages = [];
    } else return;
    await save();
    paintButton();
    repaint();
  }

  async function onMessage(msg) {
    const c = chats.get(String(msg.chatId));
    if (!c || !c.chat.isReady()) return;
    let r;
    try { r = c.chat.receive(msg.bytes, Math.floor(Date.now() / 1000)); } catch { return; } // fail closed: nothing changes
    for (const ev of r.events) {
      if (ev.type === "message") {
        const m = ev.message;
        addMessage(c, { id: String(m.randomId), out: false, text: m.message, entities: m.entities, media: m.media ? describeMedia(m.media) : "", date: msg.date, ttl: m.ttl || 0, reply: m.replyToRandomId != null ? String(m.replyToRandomId) : null });
        if (String(openId) !== String(c.chat.id)) c.unread += 1;
        c.typing = 0;
      } else if (ev.type === "delete") { const ids = new Set(ev.randomIds.map(String)); c.messages = c.messages.filter((m) => !ids.has(m.id)); }
      else if (ev.type === "flush") c.messages = [];
      else if (ev.type === "setTtl") addMessage(c, { id: `svc${Date.now()}`, service: true, text: ev.seconds ? `Self-destruct timer set to ${TTLS.find(([s]) => s === ev.seconds)?.[1] || `${ev.seconds} s`}` : "Self-destruct timer turned off", date: msg.date });
      else if (ev.type === "screenshot") addMessage(c, { id: `svc${Date.now()}`, service: true, text: `${c.title} took a screenshot`, date: msg.date });
      else if (ev.type === "typing") c.typing = typingLabel(ev.action) ? Date.now() + 6000 : 0;
      else if (ev.type === "read") { const ids = new Set(ev.randomIds.map(String)); for (const m of c.messages) if (ids.has(m.id)) m.read = true; }
      else if (ev.type === "unsupported") addMessage(c, { id: `svc${Date.now()}`, service: true, text: "A message this version can't show (sent from a newer app).", date: msg.date });
    }
    try { await sendAll(c, r.replies); } catch { /* the next message retries via resend */ }
    if (r.aborted) { await discard(c, false); ctx.say(`The secret chat with ${c.title} was ended for safety: ${r.aborted}`); }
    try { const k = c.chat.maybeRekey(Math.floor(Date.now() / 1000), null); if (k) await send(c, k); } catch { /* later */ }
    await save();
    paintButton();
    repaint();
  }

  const onRaw = (u) => {
    if (!["updateEncryption", "updateNewEncryptedMessage", "updateEncryptedChatTyping", "updateEncryptedMessagesRead"].includes(u?._)) return;
    if (!enabled()) return;
    if (!unlocked) { if (queued.length < MAX_QUEUED) queued.push([u]); paintButton(); return; }
    void onUpdate(u).catch((e) => console.warn("secret update", e));
  };
  client.onRawUpdate?.add(onRaw);

  // ---- actions --------------------------------------------------------------------------

  async function start(peer) {
    if (!(await ensureUnlocked())) return;
    try {
      const { cfg, random } = await dhConfig();
      const pair = generateKeyPair(cfg, random);
      const r = await client.call({ _: "messages.requestEncryption", userId: inputUserOf(peer.inputPeer), randomId: randomI32(), gA: pair.public });
      const entry = { chat: SecretChat.outgoing(r.id, BigInt(String(r.accessHash)), String(peer.id), cfg, pair, Math.floor(Date.now() / 1000)), title: peer.displayName, messages: [], unread: 0 };
      chats.set(String(r.id), entry);
      await save();
      paintButton();
      openChat(String(r.id));
    } catch (e) { ctx.fail(e, "The secret chat could not be started."); }
  }

  async function accept(c) {
    try {
      const { random } = await dhConfig();
      const { gB, fingerprint, notes } = c.chat.accept(random, Math.floor(Date.now() / 1000));
      await client.call({ _: "messages.acceptEncryption", peer: inputChat(c), gB, keyFingerprint: sdk.longFrom(fingerprint.toString()) });
      await sendAll(c, notes);
      c.unread = 0;
      await save();
      openChat(String(c.chat.id));
    } catch (e) { ctx.fail(e, "The secret chat could not be accepted."); }
  }

  async function sendText(c, raw) {
    const { text, entities } = ctx.parseFormatting ? ctx.parseFormatting(raw) : { text: raw, entities: [] };
    if (!text.trim()) return;
    const message = textMessage(randomI64(), text, { ttl: c.chat.ttl, entities: fromTlEntities(entities) });
    try {
      const out = c.chat.encrypt(message);
      addMessage(c, { id: String(message.randomId), out: true, text, entities: message.entities, media: "", date: Math.floor(Date.now() / 1000), ttl: c.chat.ttl });
      await save();
      repaint();
      await send(c, out);
      const k = c.chat.maybeRekey(Math.floor(Date.now() / 1000), null);
      if (k) { await send(c, k); await save(); }
    } catch (e) { ctx.fail(e, "The message was not sent."); }
  }

  async function service(c, action, note) {
    try {
      const out = c.chat.encrypt(serviceMessage(randomI64(), action));
      if (note) addMessage(c, { id: `svc${Date.now()}`, service: true, text: note, date: Math.floor(Date.now() / 1000) });
      await save();
      await send(c, out);
      repaint();
    } catch (e) { ctx.fail(e, "Not sent."); }
  }

  async function ensureUnlocked() {
    if (!enabled()) { ctx.say("Turn on secret chats in Settings first (experimental)."); return false; }
    if (unlocked) return true;
    const status = await store.status();
    if (!status.available) { ctx.say(status.reason); return false; }
    try { await unlock(); return true; } catch (e) { ctx.fail(e, "Secret chats could not be unlocked on this device."); return false; }
  }

  // ---- UI -------------------------------------------------------------------------------

  const button = el("button", { type: "button", class: "mw-icon-btn mw-secret-btn", title: "Secret chats (Telegram end-to-end, experimental)", "aria-label": "Secret chats", text: "🔐", hidden: true, onclick: () => openList() });
  document.getElementById("reload-chats")?.before(button);
  function paintButton() {
    button.hidden = !enabled();
    const unread = [...chats.values()].reduce((n, c) => n + (c.unread || 0), 0) + (unlocked ? 0 : queued.length);
    button.dataset.unread = unread ? String(unread) : "";
  }
  paintButton();

  function openList() {
    showDialog("Secret chats", (body, close) => {
      const paint = async () => {
        body.replaceChildren(el("p", { class: "mw-secret-banner", text: "Telegram end-to-end · experimental · kept only in this browser" }));
        if (!unlocked) {
          const status = await store.status();
          body.append(
            el("p", { class: "mw-muted", text: status.available ? "Secret chats are locked on this page. Unlocking opens the keys this browser keeps for them." : status.reason }),
            status.available ? el("button", { type: "button", class: "mw-btn mw-primary", text: "🔓 Unlock secret chats", onclick: async () => { if (await ensureUnlocked()) paint(); } }) : null,
            queued.length ? el("p", { class: "mw-muted", text: `${queued.length} update(s) are waiting until you unlock.` }) : null);
          return;
        }
        const list = [...chats.values()].sort((a, b) => (b.messages.at(-1)?.date || b.chat.created) - (a.messages.at(-1)?.date || a.chat.created));
        if (!list.length) body.append(el("p", { class: "mw-muted", text: "No secret chats yet. Start one from a private chat's ⋯ menu." }));
        for (const c of list) {
          const last = c.messages.at(-1);
          const state = c.chat.status === "incoming" ? "wants to start a secret chat" : c.chat.status === "waiting" ? "waiting for them to come online…" : c.chat.status === "closed" ? `closed${c.chat.closeReason ? ` · ${c.chat.closeReason}` : ""}` : last ? (last.media || last.text).slice(0, 60) : "No messages yet";
          body.append(el("div", { class: "mw-secret-row" },
            el("button", { type: "button", class: "tg-chat mw-person", onclick: () => { close(); openChat(String(c.chat.id)); } },
              el("span", { class: "tg-chat-meta" }, el("b", { text: `🔒 ${c.title}` }), el("span", { class: "mw-muted", text: state }))),
            c.unread ? el("span", { class: "tg-badge", text: String(c.unread) }) : null,
            c.chat.status === "incoming" ? el("span", { class: "mw-row-actions" },
              el("button", { type: "button", class: "mw-btn mw-primary", text: "Accept", onclick: () => { close(); accept(c); } }),
              el("button", { type: "button", class: "mw-btn", text: "Decline", onclick: async () => { await discard(c, true); chats.delete(String(c.chat.id)); await save(); paintButton(); paint(); } })) : null));
        }
      };
      paint();
    });
  }

  function keyPicture(vis) {
    const cells = visualizationGrid(vis);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 12 12");
    svg.setAttribute("class", "mw-secret-key");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Encryption key picture");
    cells.forEach((v, i) => {
      const r = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      r.setAttribute("x", String(i % 12)); r.setAttribute("y", String(Math.floor(i / 12))); r.setAttribute("width", "1"); r.setAttribute("height", "1"); r.setAttribute("fill", VIS_COLORS[v]);
      svg.append(r);
    });
    return svg;
  }

  function openChat(id) {
    const c = chats.get(id);
    if (!c) return;
    openId = id;
    c.unread = 0;
    paintButton();
    showDialog(`🔒 ${c.title}`, (body, close) => {
      const status = el("p", { class: "mw-muted mw-secret-status" });
      const list = el("ol", { class: "mw-secret-messages", "aria-live": "polite" });
      const input = el("textarea", { class: "mw-secret-input", rows: 2, placeholder: "Secret message", "aria-label": "Secret message" });
      const form = el("form", { class: "mw-secret-compose", onsubmit: (e) => { e.preventDefault(); const t = input.value; input.value = ""; void sendText(c, t); } }, input, el("button", { type: "submit", class: "mw-btn mw-primary", text: "Send" }));
      input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
      let lastTyping = 0;
      input.addEventListener("input", () => { if (c.chat.isReady() && Date.now() - lastTyping > 5000) { lastTyping = Date.now(); client.call({ _: "messages.setEncryptedTyping", peer: inputChat(c), typing: true }).catch(() => {}); } });
      const ttl = el("select", { "aria-label": "Self-destruct timer", onchange: () => { const s = Number(ttl.value); c.chat.ttl = s; void service(c, { type: "setTtl", seconds: s }, s ? `You set the self-destruct timer to ${TTLS.find(([v]) => v === s)[1]}` : "You turned off the self-destruct timer"); } },
        ...TTLS.map(([s, label]) => el("option", { value: String(s), text: `⏱ ${label}`, selected: s === c.chat.ttl })));
      const tools = el("div", { class: "mw-row-actions" }, ttl,
        el("button", { type: "button", class: "mw-btn", text: "🔑 Encryption key", onclick: () => showDialog("Encryption key", (b) => {
          if (!c.chat.visualization) { b.append(el("p", { class: "mw-muted", text: "The key is not ready yet." })); return; }
          b.append(keyPicture(c.chat.visualization), el("p", { class: "mw-mono", text: visualizationHex(c.chat.visualization) }),
            el("p", { class: "mw-muted", text: `If this picture and text look the same on ${c.title}'s device, your messages are end-to-end encrypted. Key changes (every 100 messages or a week) keep the same picture.` }),
            el("button", { type: "button", class: "mw-btn", text: "Change the key now", onclick: async () => { try { await send(c, c.chat.startRekey(null)); await save(); ctx.say("A new key is being agreed."); } catch (e) { ctx.fail(e, "Not now."); } } }));
        }) }),
        el("button", { type: "button", class: "mw-btn", text: "🧹 Clear history", onclick: () => showDialog("Clear history?", (b, done) => b.append(el("p", { text: `All messages in this secret chat are removed here and on ${c.title}'s device. This cannot be undone.` }),
          el("button", { type: "button", class: "mw-btn mw-danger", text: "Clear for both", onclick: () => { done(); c.messages = []; void service(c, { type: "flushHistory" }); paint(); } }))) }),
        el("button", { type: "button", class: "mw-btn mw-danger", text: "Delete chat", onclick: () => showDialog("Delete this secret chat?", (b, done) => b.append(el("p", { text: "The chat is closed for both of you and its messages are deleted. This cannot be undone." }),
          el("button", { type: "button", class: "mw-btn mw-danger", text: "Delete chat", onclick: async () => { done(); close(); await discard(c, true); chats.delete(id); await save(); paintButton(); } }))) }));

      const paint = () => {
        const now = Date.now();
        const before = c.messages.length;
        c.messages = c.messages.filter((m) => !(m.expires && m.expires <= now));
        if (c.messages.length !== before) void save();
        const typing = c.typing && c.typing > now;
        status.textContent = c.chat.status === "waiting" ? `Waiting for ${c.title} to come online…` : c.chat.status === "incoming" ? "Not accepted yet." : c.chat.status === "closed" ? `This secret chat is closed${c.chat.closeReason ? `: ${c.chat.closeReason}` : "."}` : typing ? `${c.title} is typing…` : `End-to-end encrypted${c.chat.ttl ? ` · ⏱ ${ttlShort(c.chat.ttl)}` : ""} · layer ${c.chat.effectiveLayer()}`;
        const wasHidden = form.hidden;
        form.hidden = !c.chat.isReady();
        if (wasHidden && !form.hidden) input.focus();
        tools.hidden = !c.chat.isReady();
        list.replaceChildren(...c.messages.map((m) => {
          if (m.service) return el("li", { class: "mw-secret-service", text: m.text });
          const p = el("p");
          p.append(renderEntities(m.text, coreToRender(tlToCore(toTlEntities(m.entities)))));
          const li = el("li", { class: `mw-secret-msg${m.out ? " is-out" : ""}` },
            m.media ? el("p", { class: "mw-muted", text: `${m.media} — open it in a Telegram app; the web client doesn't download secret chat files.` }) : null,
            m.text ? p : null,
            el("small", { class: "mw-muted", text: `${new Date(m.date * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}${m.ttl ? ` · ⏱ ${ttlShort(m.ttl)}` : ""}${m.out ? (m.read ? " · ✓✓" : " · ✓") : ""}` }));
          li.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            showDialog("Delete message?", (b, done) => b.append(el("p", { text: "It is deleted here and on the other device." }),
              el("button", { type: "button", class: "mw-btn mw-danger", text: "Delete for both", onclick: () => { done(); c.messages = c.messages.filter((x) => x !== m); void service(c, { type: "deleteMessages", randomIds: [BigInt(m.id)] }); paint(); } })));
          });
          return li;
        }));
        list.lastElementChild?.scrollIntoView({ block: "end" });
        // Opening the chat reads what arrived and starts incoming timers.
        const unreadIn = c.messages.filter((m) => !m.out && !m.service && !m.seen);
        if (unreadIn.length && c.chat.isReady()) {
          for (const m of unreadIn) { m.seen = true; if (m.ttl) m.expires = expiresAt(Date.now(), m.ttl); }
          client.call({ _: "messages.readEncryptedHistory", peer: inputChat(c), maxDate: Math.max(...unreadIn.map((m) => m.date)) }).catch(() => {});
          void save();
        }
      };
      body.classList.add("mw-secret-chat");
      body.append(el("p", { class: "mw-secret-banner", text: "Telegram end-to-end · experimental · kept only in this browser" }), status, tools, list, form);
      repaint = paint;
      paint();
      const tick = setInterval(() => { if (!body.isConnected) { clearInterval(tick); openId = null; repaint = () => {}; return; } if (c.messages.some((m) => m.expires) || c.typing) paint(); }, 1000);
      input.focus();
    });
  }

  ctx.addSetting?.("🔐 Secret chats (experimental)…", () => showDialog("Secret chats (experimental)", (body, close) => {
    const box = el("input", { type: "checkbox", checked: enabled() });
    box.onchange = () => {
      if (!box.checked) { localStorage.removeItem(ENABLED); paintButton(); return; }
      box.checked = false;
      showDialog("Turn on secret chats?", (b, done) => b.append(el("p", { class: "mw-secret-warning", text: `⚠ ${WARNING}` }),
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Turn on", onclick: () => { localStorage.setItem(ENABLED, "1"); box.checked = true; paintButton(); done(); } })));
    };
    body.append(
      el("p", { class: "mw-secret-warning", text: `⚠ ${WARNING}` }),
      el("p", { class: "mw-muted", text: "Telegram's own end-to-end chats: one-to-one, between this browser and one device of the other person. They are separate from the MelloGram overlay, which works inside ordinary chats." }),
      el("label", { class: "tg-check" }, box, " Enable secret chats in this browser"),
      el("h4", { text: "Where they live" }),
      el("p", { class: "mw-muted", text: "Keys and messages are sealed with a key this browser cannot export, and stay locked until you unlock them on this page. They are never synced; clearing site data, or signing out, loses them for good." }),
      el("h4", { text: "Limits of the web version" }),
      el("p", { class: "mw-muted", text: "Text with formatting, timers, typing, read receipts and key checks work. Attachments are listed but not downloaded or sent, and messages that arrive while this page is closed depend on Telegram delivering them again when it reopens." }),
      el("button", { type: "button", class: "mw-btn mw-danger", text: "Delete all secret chats in this browser", onclick: () => showDialog("Delete every secret chat?", (b, done) => b.append(
        el("p", { text: "All secret chats are closed and their keys and messages are removed from this browser. This cannot be undone." }),
        el("button", { type: "button", class: "mw-btn mw-danger", text: "Delete all", onclick: async () => {
          done(); close();
          for (const c of chats.values()) if (c.chat.status !== "closed") await discard(c, true);
          chats = new Map(); queued = []; unlocked = false;
          await store.forget();
          localStorage.removeItem(VERSION);
          paintButton();
          ctx.say("Secret chats were deleted from this browser.");
        } }))) }));
  }));

  return {
    chatMenu(chat, thread) {
      if (thread || !enabled() || chat.kind !== "user" || chat.self || chat.bot) return [];
      return [{ label: "🔒 Start secret chat", run: () => start(chat) }];
    },
    dispose() {
      client.onRawUpdate?.remove(onRaw);
      button.remove();
      store.lock();
    },
  };
}
