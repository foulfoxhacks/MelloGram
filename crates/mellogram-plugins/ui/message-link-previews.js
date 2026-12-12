// Telegram message links (t.me/name/123, t.me/c/123/456) get a small preview
// of the message they point at. Clicking it opens the chat at that message.
const RESERVED = new Set(["joinchat", "addstickers", "addemoji", "addlist", "share", "proxy", "socks", "boost", "setlanguage", "bg", "addtheme", "invoice", "login", "confirmphone", "iv", "s"]);
const cache = new Map();
function parse(href) {
  let u;
  try { u = new URL(href); } catch { return null; }
  if (!/^(www\.)?(t\.me|telegram\.me|telegram\.dog)$/i.test(u.hostname)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts[0] === "s") parts.shift();
  const last = Number(parts.at(-1));
  if (!Number.isInteger(last) || last <= 0 || parts.length < 2) return null;
  if (parts[0] === "c") {
    const channel = Number(parts[1]);
    return Number.isInteger(channel) && channel > 0 && parts.length >= 3 ? { key: `c/${channel}/${last}`, args: { channel, messageId: last } } : null;
  }
  const username = parts[0].toLowerCase();
  if (RESERVED.has(username) || username.startsWith("+") || !/^[a-z0-9_]{4,32}$/.test(username)) return null;
  return { key: `${username}/${last}`, args: { username, messageId: last }, username };
}
function lookup(link) {
  if (!cache.has(link.key)) {
    cache.set(link.key, MG.invoke("message_link", link.args).catch(() => null));
    if (cache.size > 300) cache.delete(cache.keys().next().value);
  }
  return cache.get(link.key);
}
const App = () => window.MelloGram.App;
function describe(m) {
  if (m.text) return m.text.replace(/\s+/g, " ").slice(0, 200);
  if (m.poll) return `📊 ${m.poll.question || "Poll"}`;
  if (m.media?.kind) return `[${m.media.kind}]`;
  return "Message";
}
async function open(found) {
  try {
    await App().openChatById(found.chat_id);
    for (let i = 0; i < 20 && !App().loadedMessages().length; i++) await new Promise((r) => setTimeout(r, 100));
    if (App().loadedMessages().some((x) => x.id === found.message.id)) App().jumpTo(found.message.id);
    else MG.toast("Opened the chat. That message is further back.", "info");
  } catch {
    MG.toast("That chat isn't in your chat list. Open the link to view it in Telegram.", "info");
  }
}
const off = MG.messages.onRender((m, el) => {
  if (m.deleted) return;
  const seen = new Set();
  const links = [...el.querySelectorAll(".mg-text a[href]")].map((a) => parse(a.href)).filter((l) => l && !seen.has(l.key) && seen.add(l.key)).slice(0, 2);
  if (!links.length) return;
  // Right under the text, above the time.
  const holder = MG.h("div", { class: "mg-link-embeds" });
  const text = el.querySelector(".mg-text");
  if (text) text.after(holder); else el.append(holder);
  for (const link of links) {
    const box = MG.h("div", { class: "mg-link-embed mg-loading", text: "Loading linked message…" });
    holder.append(box);
    lookup(link).then((found) => {
      if (!found?.message) return box.remove();
      const msg = found.message;
      const chat = App().chats().find((c) => c.id === found.chat_id);
      const where = chat?.title || (link.username ? `@${link.username}` : "Private chat");
      const who = msg.sender_name && msg.sender_name !== where ? ` · ${msg.sender_name}` : "";
      box.classList.remove("mg-loading");
      box.replaceChildren(
        MG.h("div", { class: "mg-link-embed-head", text: `${where}${who}` }),
        MG.h("div", { class: "mg-link-embed-text", text: describe(msg) }),
        msg.date ? MG.h("div", { class: "mg-link-embed-time", text: new Date(msg.date * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) }) : null,
      );
      box.tabIndex = 0;
      box.setAttribute("role", "button");
      box.title = chat ? "Open this message" : "Open the link to see this chat";
      box.onclick = (e) => { e.stopPropagation(); open(found); };
      box.onkeydown = (e) => { if (e.key === "Enter") open(found); };
    });
  }
});
return () => { off(); MG.messages.rerender(); };
