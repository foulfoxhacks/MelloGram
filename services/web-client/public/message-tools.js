// Message formatting and actions for the browser client, matching the desktop
// app: Telegram Desktop's composer markers in, Telegram entities out, and the
// same entity rendering. Pure helpers are DOM-free so `node --test` covers them.

/** Desktop-style markers. Single `*` and `_` stay literal. Offsets are UTF-16. */
const PAIRS = [
  ["**", "messageEntityBold"],
  ["__", "messageEntityItalic"],
  ["~~", "messageEntityStrike"],
  ["||", "messageEntitySpoiler"],
];
const SAFE_LINK = /^(https?:\/\/|tg:\/\/|mailto:)[^\s\u0000-\u001f]{1,2040}$/i;

/**
 * Parses `**bold**`, `__italic__`, `~~strike~~`, `||spoiler||`, `` `code` ``,
 * ```` ```lang\npre``` ```` and `[text](https://url)` into `{ text, entities }`
 * where entities are Telegram TL objects. Unclosed markers stay literal.
 */
export function parseFormatting(input) {
  let out = "";
  const entities = [];
  const open = [];
  let i = 0;
  while (i < input.length) {
    const rest = input.slice(i);
    if (rest.startsWith("```")) {
      const end = rest.indexOf("```", 3);
      if (end > 3) {
        const body = rest.slice(3, end);
        const nl = body.indexOf("\n");
        const lang = nl > 0 && /^[A-Za-z0-9+#._-]{1,32}$/.test(body.slice(0, nl)) ? body.slice(0, nl) : "";
        const code = lang ? body.slice(nl + 1) : body.replace(/^\n/, "");
        if (code) {
          entities.push({ _: "messageEntityPre", offset: out.length, length: code.length, language: lang });
          out += code;
          i += end + 3;
          continue;
        }
      }
    }
    if (rest[0] === "`") {
      const end = rest.indexOf("`", 1);
      const code = end > 1 ? rest.slice(1, end) : "";
      if (code && !code.includes("\n")) {
        entities.push({ _: "messageEntityCode", offset: out.length, length: code.length });
        out += code;
        i += end + 1;
        continue;
      }
    }
    if (rest[0] === "[") {
      const m = /^\[([^\[\]\n]+)\]\(([^)\s]+)\)/.exec(rest);
      if (m && SAFE_LINK.test(m[2])) {
        entities.push({ _: "messageEntityTextUrl", offset: out.length, length: m[1].length, url: m[2] });
        out += m[1];
        i += m[0].length;
        continue;
      }
    }
    const p = PAIRS.findIndex(([marker]) => rest.startsWith(marker));
    if (p >= 0) {
      const at = open.findLastIndex((o) => o.p === p);
      if (at >= 0) {
        const { start } = open.splice(at, 1)[0];
        if (out.length > start) entities.push({ _: PAIRS[p][1], offset: start, length: out.length - start });
        else out += PAIRS[p][0] + PAIRS[p][0];
      } else if (rest.slice(2).includes(PAIRS[p][0])) {
        open.push({ p, start: out.length });
      } else {
        out += PAIRS[p][0];
      }
      i += 2;
      continue;
    }
    out += input[i];
    i += 1;
  }
  entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
  return { text: out, entities };
}

/** mtcute entity kind → how the desktop app renders it. */
const TAG = {
  bold: "strong", italic: "em", underline: "u", strikethrough: "s", code: "code",
  spoiler: "spoiler", blockquote: "blockquote", pre: "pre", text_link: "link", url: "url",
  email: "email", mention: "mention", text_mention: "mention", hashtag: "tag", cashtag: "tag", bot_command: "tag",
};

function wrap(kind, params, child, segText) {
  const tag = TAG[kind];
  const el = (name, cls) => { const e = document.createElement(name); if (cls) e.className = cls; e.append(child); return e; };
  switch (tag) {
    case "strong": case "em": case "u": case "s": case "code": return el(tag);
    case "blockquote": return el("blockquote", "tg-quote");
    case "pre": { const pre = document.createElement("pre"); pre.className = "tg-pre"; pre.append(el("code")); return pre; }
    case "spoiler": {
      const s = el("span", "tg-spoiler");
      s.title = "Spoiler — click to reveal";
      s.addEventListener("click", (e) => { e.stopPropagation(); s.classList.add("is-revealed"); });
      return s;
    }
    case "link": case "url": case "email": case "mention": {
      let href = null;
      if (tag === "link" && SAFE_LINK.test(params?.url || "")) href = params.url;
      if (tag === "url") href = /^https?:\/\//i.test(segText) ? segText : `https://${segText}`;
      if (tag === "email") href = `mailto:${segText}`;
      if (tag === "mention" && kind === "mention") href = `https://t.me/${segText.replace(/^@/, "")}`;
      if (!href) return el("span", "tg-mention");
      const a = el("a", tag === "mention" ? "tg-mention" : "");
      a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer";
      return a;
    }
    case "tag": return el("span", "tg-mention");
    default: return child;
  }
}

/** Renders `text` with mtcute `MessageEntity` objects (offset/length/kind/params). */
export function renderEntities(text, entities = []) {
  const frag = document.createDocumentFragment();
  const n = text.length;
  const ents = [...entities].filter((e) => e.length > 0 && e.offset < n).map((e) => ({ kind: e.kind, params: e.params, offset: e.offset, end: Math.min(n, e.offset + e.length) }));
  if (!ents.length) { frag.append(text); return frag; }
  const cuts = [...new Set([0, n, ...ents.flatMap((e) => [e.offset, e.end])])].sort((a, b) => a - b);
  for (let i = 0; i < cuts.length - 1; i++) {
    const [a, b] = [cuts[i], cuts[i + 1]];
    let node = document.createTextNode(text.slice(a, b));
    const active = ents.filter((e) => e.offset <= a && e.end >= b).sort((x, y) => (x.end - x.offset) - (y.end - y.offset));
    for (const e of active) node = wrap(e.kind, e.params, node, text.slice(e.offset, e.end));
    frag.append(node);
  }
  return frag;
}

/** Reaction chips from mtcute's `message.reactions`. */
export function reactionList(message) {
  const list = message?.reactions?.reactions || [];
  return list.map((r) => ({
    emoji: typeof r.emoji === "string" ? r.emoji : null,
    label: typeof r.emoji === "string" ? r.emoji : r.isPaid ? "⭐" : "✨",
    count: r.count,
    chosen: r.order != null,
  }));
}

export const QUICK_REACTIONS = ["👍", "❤", "🔥", "😂", "😮", "😢", "🎉", "👏", "🤔", "👎", "🙏", "💯"];

// ---- small in-page UI (no alert/prompt/confirm) ------------------------------------

/** A context menu at (x, y) with `[{ label, run, danger }]`. */
export function showMenu(x, y, items) {
  document.querySelector(".tg-menu")?.remove();
  const menu = document.createElement("div");
  menu.className = "tg-menu";
  menu.setAttribute("role", "menu");
  for (const it of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.textContent = it.label;
    if (it.danger) b.classList.add("is-danger");
    b.addEventListener("click", () => { menu.remove(); it.run(); });
    menu.append(b);
  }
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
  const away = (e) => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener("pointerdown", away, true); } };
  setTimeout(() => document.addEventListener("pointerdown", away, true), 0);
  menu.querySelector("button")?.focus();
  menu.addEventListener("keydown", (e) => { if (e.key === "Escape") menu.remove(); });
  return menu;
}

/** A modal dialog. `build(body, close)` fills it; returns `close`. */
export function showDialog(title, build) {
  const back = document.createElement("div");
  back.className = "tg-dialog-back";
  const box = document.createElement("div");
  box.className = "tg-dialog";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-label", title);
  const head = document.createElement("div");
  head.className = "tg-dialog-head";
  const h = document.createElement("h3");
  h.textContent = title;
  const x = document.createElement("button");
  x.type = "button"; x.className = "tg-dialog-x"; x.textContent = "✕"; x.setAttribute("aria-label", "Close");
  head.append(h, x);
  const body = document.createElement("div");
  body.className = "tg-dialog-body";
  box.append(head, body);
  back.append(box);
  const close = () => { back.remove(); document.removeEventListener("keydown", esc); };
  const esc = (e) => { if (e.key === "Escape") close(); };
  x.addEventListener("click", close);
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  document.addEventListener("keydown", esc);
  document.body.append(back);
  build(body, close);
  body.querySelector("input, textarea, button")?.focus();
  return close;
}

const MARKS = Object.fromEntries(PAIRS.map(([marker, type]) => [type, marker]));

/** The reverse of parseFormatting: text with its raw entities as markers, so
 *  editing a message keeps its formatting. */
export function toMarkup(text, entities = []) {
  const marks = [];
  for (const e of entities) {
    const [open, close] = MARKS[e._] ? [MARKS[e._], MARKS[e._]]
      : e._ === "messageEntityCode" ? ["`", "`"]
        : e._ === "messageEntityPre" ? [`\`\`\`${e.language || ""}\n`, "```"]
          : e._ === "messageEntityTextUrl" ? ["[", `](${e.url})`] : [];
    if (open) marks.push([e.offset, 1, e.length, open], [e.offset + e.length, 0, -e.length, close]);
  }
  // At one place: close inner before outer, then open outer before inner.
  marks.sort((a, b) => a[0] - b[0] || a[1] - b[1] || b[2] - a[2]);
  let out = "";
  let last = 0;
  for (const [at, , , mark] of marks) { out += text.slice(last, at) + mark; last = at; }
  return out + text.slice(last);
}
