// Rich text on the web, ported from MelloGram's own app/ui/richtext.js:
//
//  • The message field shows formatting as you type it. Select text for the
//    formatting bar, or use the desktop shortcuts: Ctrl+B bold, Ctrl+I
//    italic, Ctrl+U underline, Ctrl+Shift+X strikethrough, Ctrl+Shift+M
//    monospace (a code block across lines), Ctrl+Shift+P spoiler,
//    Ctrl+Shift+. quote (again: expandable), Ctrl+K link, Ctrl+Shift+N plain.
//    Pasting Markdown or formatted HTML keeps the formatting (parsed, never
//    inserted as HTML); Ctrl+Shift+V pastes plain text.
//  • Underneath, the <textarea> stays the source of truth with the lossless
//    markers richtext-core.js writes, so drafts, replies, edits and the send
//    path keep working unchanged. Settings → "Show formatting while typing"
//    switches back to markers.
//  • ¶ in the composer opens the rich message editor: headings, paragraphs,
//    bulleted / numbered / check lists, quotes, code blocks, tables,
//    collapsible sections, link and copy buttons, dividers. Received rich
//    messages render in the bubble; your own can be edited the same way.
import { el as h } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { parse, toMarkup, fromMarkdown, looksLikeMarkdown, safeLink, splice, sortEntities } from "./richtext-core.js";
import { blocksToTl, docFromTl, docProblem, plainText, useLong } from "./rich-format.js";

const SENTINEL = "\ue000";
const ENABLED_KEY = "mw-rich-editor";
const BLOCK = new Set(["pre", "blockquote"]);
const PRIORITY = { blockquote: 0, pre: 1, "text-url": 2, spoiler: 3, bold: 4, italic: 5, underline: 6, strike: 7, code: 8, "custom-emoji": 9 };
const store = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

// ---- entities <-> editable DOM ----------------------------------------------------

/** Entities as a properly nested tree (overlaps are split). */
function nest(text, entities) {
  const n = text.length;
  const queue = entities.filter((e) => PRIORITY[e.kind] != null && e.length > 0 && e.offset < n).map((e) => ({ ...e, end: Math.min(n, e.offset + e.length) }));
  const order = (a, b) => a.offset - b.offset || (b.end - b.offset) - (a.end - a.offset) || PRIORITY[a.kind] - PRIORITY[b.kind];
  queue.sort(order);
  const root = { kind: "root", offset: 0, end: n, children: [] };
  const stack = [root];
  while (queue.length) {
    const e = queue.shift();
    while (stack.length > 1 && stack[stack.length - 1].end <= e.offset) stack.pop();
    const top = stack[stack.length - 1];
    if (e.end > top.end) { queue.push({ ...e, offset: top.end }); queue.sort(order); e.end = top.end; }
    if (e.end <= e.offset) continue;
    const node = { ...e, children: [] };
    top.children.push(node);
    stack.push(node);
  }
  return root;
}

function textNodes(s) {
  const out = [];
  s.split("\n").forEach((part, i) => { if (i) out.push(h("br")); if (part) out.push(document.createTextNode(part)); });
  return out;
}

function element(node, view) {
  switch (node.kind) {
    case "bold": return h("strong");
    case "italic": return h("em");
    case "underline": return h("u");
    case "strike": return h("s");
    case "code": return h("code");
    case "pre": return h("pre", { "data-lang": node.extra || "" });
    case "blockquote": return h("blockquote", { "data-collapsed": node.extra === "collapsed" ? "1" : null });
    case "spoiler": return h("span", { class: view ? "tg-spoiler" : "mw-rt-spoiler", "data-k": "spoiler" });
    case "text-url": return h("a", view ? { href: node.extra, target: "_blank", rel: "noopener noreferrer" } : { href: node.extra, "data-k": "link", title: node.extra });
    case "custom-emoji": return h("span", { class: "mw-rt-emoji", "data-emoji-id": node.extra, contenteditable: view ? null : "false", title: "Custom emoji" });
    default: return document.createDocumentFragment();
  }
}

/** text + entities -> DOM. `view` makes links open and spoilers reveal. */
export function render(text, entities, view = false) {
  const build = (node) => {
    const out = node.kind === "root" ? document.createDocumentFragment() : element(node, view);
    let at = node.offset;
    for (const c of node.children) {
      if (c.offset > at) out.append(...textNodes(text.slice(at, c.offset)));
      out.append(build(c));
      at = c.end;
    }
    if (node.end > at) out.append(...textNodes(text.slice(at, node.end)));
    if (view && node.kind === "spoiler") out.addEventListener("click", (e) => { e.stopPropagation(); out.classList.add("is-revealed"); });
    return out;
  };
  return build(nest(text || "", entities || []));
}

function kindOf(node) {
  const tag = node.tagName;
  if (tag === "STRONG" || tag === "B") return ["bold"];
  if (tag === "EM" || tag === "I") return ["italic"];
  if (tag === "U" || tag === "INS") return ["underline"];
  if (tag === "S" || tag === "STRIKE" || tag === "DEL") return ["strike"];
  if (tag === "CODE" || tag === "KBD" || tag === "SAMP" || tag === "TT") return node.closest("pre") ? null : ["code"];
  if (tag === "PRE") return ["pre", node.dataset.lang || (/language-([\w+#-]+)/.exec(node.querySelector("code")?.className || "") || [])[1] || null];
  if (tag === "BLOCKQUOTE") return ["blockquote", node.dataset.collapsed ? "collapsed" : null];
  if (tag === "A") { const href = node.getAttribute("href") || ""; return safeLink(href) ? ["text-url", href] : null; }
  if (node.dataset?.k === "spoiler" || node.classList?.contains("tg-spoiler") || tag === "TG-SPOILER") return ["spoiler"];
  if (node.dataset?.emojiId) return ["custom-emoji", node.dataset.emojiId];
  const st = node.style;
  if (st) {
    const out = [];
    if (st.fontWeight === "bold" || Number(st.fontWeight) >= 600) out.push("bold");
    if (st.fontStyle === "italic") out.push("italic");
    if (/underline/.test(st.textDecoration)) out.push("underline");
    if (/line-through/.test(st.textDecoration)) out.push("strike");
    if (out.length) return ["multi", out];
  }
  return null;
}

const BLOCK_TAGS = new Set(["DIV", "P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "TR", "UL", "OL", "TABLE", "PRE", "BLOCKQUOTE", "SECTION", "ARTICLE", "HEADER", "FOOTER"]);

/** Editable DOM -> { text, entities, map } (map: where each text node and <br> starts). */
function serialize(rootEl, isEditorRoot = true) {
  let text = "";
  const entities = [];
  const map = [];
  const newline = () => { if (text && !text.endsWith("\n")) text += "\n"; };
  let afterBlock = false;
  const content = () => { if (afterBlock) { afterBlock = false; newline(); } };
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.data) return;
      content();
      map.push([node, text.length]);
      text += node.data.replace(/\u00a0/g, " ").replace(/\u200b/g, "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = node.tagName;
      if (tag === "BR") {
        if (isEditorRoot && node.parentNode === rootEl && !node.nextSibling && (text.endsWith("\n") || !node.previousSibling)) return;
        if (afterBlock) afterBlock = false;
        map.push([node, text.length]);
        text += "\n";
        return;
      }
      if (["SCRIPT", "STYLE", "TEMPLATE", "HEAD", "TITLE", "META"].includes(tag)) return;
      if (tag === "IMG") { const alt = node.getAttribute("alt"); if (alt) { content(); text += alt; } return; }
      const block = BLOCK_TAGS.has(tag) && node !== rootEl;
      if (block) { afterBlock = false; newline(); }
      if (tag === "LI") text += node.parentElement?.tagName === "OL" ? `${[...node.parentElement.children].indexOf(node) + (Number(node.parentElement.getAttribute("start")) || 1)}. ` : "• ";
      const kind = kindOf(node);
      const heading = /^H[1-6]$/.test(tag);
      const start = text.length;
      if (node.dataset?.emojiId) { content(); text += node.textContent || "🙂"; } else {
        for (const c of node.childNodes) walk(c);
        if (tag === "TD" || tag === "TH") text += "\t";
      }
      const end = text.length;
      const add = (k, extra) => { if (end > start) entities.push(extra == null ? { kind: k, offset: start, length: end - start } : { kind: k, offset: start, length: end - start, extra }); };
      if (kind?.[0] === "multi") kind[1].forEach((k) => add(k));
      else if (kind) add(kind[0], kind[1]);
      if (heading) add("bold");
      if (block) afterBlock = true;
    } else {
      for (const c of node.childNodes) walk(c);
    }
  };
  walk(rootEl);
  if (!isEditorRoot) text = text.replace(/\n+$/, "");
  const ents = entities.filter((e) => e.offset < text.length).map((e) => ({ ...e, length: Math.min(e.length, text.length - e.offset) }));
  return { text, entities: sortEntities(ents), map };
}

// ---- caret and selection --------------------------------------------------------------

function caretOffset(editor) {
  const sel = getSelection();
  if (!sel.rangeCount || !editor.contains(sel.focusNode)) return null;
  const pos = (node, off) => {
    const r = document.createRange();
    r.setStart(editor, 0);
    try { r.setEnd(node, off); } catch { return 0; }
    const d = h("div");
    d.append(r.cloneContents());
    let depth = 0;
    for (let n = node.nodeType === Node.TEXT_NODE ? node.parentNode : node; n && n !== editor; n = n.parentNode) depth++;
    let target = d;
    for (let k = 0; k < depth && target.lastChild?.nodeType === Node.ELEMENT_NODE; k++) target = target.lastChild;
    target.append(document.createTextNode(SENTINEL));
    const t = serialize(d).text;
    const i = t.indexOf(SENTINEL);
    return i < 0 ? t.length : i;
  };
  const a = pos(sel.anchorNode, sel.anchorOffset);
  const f = pos(sel.focusNode, sel.focusOffset);
  return [Math.min(a, f), Math.max(a, f)];
}

function placeCaret(editor, start, end = start) {
  const { map, text } = serialize(editor);
  const point = (off) => {
    off = Math.max(0, Math.min(off, text.length));
    for (let k = map.length - 1; k >= 0; k--) {
      const [node, at] = map[k];
      if (at > off) continue;
      if (node.nodeType === Node.TEXT_NODE) return [node, Math.min(off - at, node.data.length)];
      const parent = node.parentNode;
      const idx = [...parent.childNodes].indexOf(node);
      return [parent, off > at ? idx + 1 : idx];
    }
    return [editor, 0];
  };
  const [sn, so] = point(start);
  const [en, eo] = point(end);
  const r = document.createRange();
  try { r.setStart(sn, so); r.setEnd(en, eo); } catch { r.selectNodeContents(editor); r.collapse(false); }
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

function rangeIn(editor) {
  const sel = getSelection();
  if (!sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  return editor.contains(r.commonAncestorContainer) ? r : null;
}

// ---- one editor ------------------------------------------------------------------------

let plainPaste = false;
const editors = new Set();

/** A WYSIWYG editor: { placeholder, singleLine, value, onInput(), onKeyDown(e) -> handled }. */
export function createEditor(opts = {}) {
  const node = h("div", {
    class: `mw-rich-editor${opts.singleLine ? " mw-rich-single" : ""}`, contenteditable: "true", role: "textbox",
    "aria-multiline": opts.singleLine ? "false" : "true", spellcheck: "true", "data-placeholder": opts.placeholder || "", "aria-label": opts.label || opts.placeholder || "Text",
  });
  const refreshEmpty = () => node.classList.toggle("mw-empty", !node.textContent && !node.querySelector("[data-emoji-id]"));
  const ed = {
    el: node,
    get() { const { text, entities } = serialize(node); return { text, entities }; },
    set(v) { node.replaceChildren(render(v?.text || "", v?.entities || [])); refreshEmpty(); },
    focus() { node.focus(); },
  };
  const changed = () => { refreshEmpty(); opts.onInput?.(); };
  node.addEventListener("input", changed);
  node.addEventListener("keydown", (e) => {
    if (handleShortcut(ed, e)) { e.preventDefault(); e.stopPropagation(); changed(); return; }
    if (opts.onKeyDown?.(e)) return;
    if (e.key === "Enter" && !e.defaultPrevented) {
      e.preventDefault();
      if (opts.singleLine) return;
      insertLineBreak(node);
      changed();
    }
  });
  node.addEventListener("paste", (e) => {
    const data = e.clipboardData;
    if (data?.files?.length && !data.getData("text/plain")) return; // files: the composer's own paste handler takes them
    e.preventDefault();
    pasteInto(ed, data, plainPaste);
    plainPaste = false;
    changed();
  });
  node.addEventListener("drop", (e) => {
    if (!e.dataTransfer?.getData("text/plain") && !e.dataTransfer?.getData("text/html")) return;
    e.preventDefault();
    const pos = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (pos) { const s = getSelection(); s.removeAllRanges(); s.addRange(pos); }
    pasteInto(ed, e.dataTransfer, false);
    changed();
  });
  node.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[data-k=link]");
    if (!a) return;
    e.preventDefault();
    if ((e.ctrlKey || e.metaKey) && safeLink(a.getAttribute("href") || "")) window.open(a.href, "_blank", "noopener,noreferrer");
  });
  if (opts.value) ed.set(opts.value); else refreshEmpty();
  editors.add(ed);
  return ed;
}

function insertLineBreak(node) {
  const r = rangeIn(node);
  if (!r) return;
  r.deleteContents();
  const br = h("br");
  r.insertNode(br);
  if (!br.nextSibling || (br.nextSibling.nodeType === Node.TEXT_NODE && !br.nextSibling.data && !br.nextSibling.nextSibling)) br.after(h("br"));
  const after = document.createRange();
  after.setStartAfter(br);
  after.collapse(true);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(after);
}

function insertFormatted(ed, piece) {
  if (!rangeIn(ed.el)) { ed.el.focus(); placeCaret(ed.el, Infinity); }
  const sel = caretOffset(ed.el) || [0, 0];
  ed.set(splice(ed.get(), sel[0], sel[1] - sel[0], piece));
  placeCaret(ed.el, sel[0] + piece.text.length);
}

/** Clipboard -> formatted text: HTML is parsed (never inserted), Markdown converted. */
function pasteInto(ed, data, plainOnly) {
  if (!data) return;
  const text = data.getData("text/plain") || "";
  const html = data.getData("text/html") || "";
  let piece;
  if (!plainOnly && html && /<(b|strong|i|em|u|s|del|strike|code|pre|a|blockquote|h[1-6])\b|<span[^>]+(font-weight|font-style|text-decoration|tg-spoiler|data-k|data-emoji-id)/i.test(html)) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const s = serialize(doc.body, false);
    piece = { text: s.text, entities: s.entities };
  } else if (!plainOnly && looksLikeMarkdown(text)) {
    piece = fromMarkdown(text);
  } else {
    piece = { text: text.replace(/\r\n?/g, "\n"), entities: [] };
  }
  if (piece.text) insertFormatted(ed, piece);
}

// ---- formatting commands ------------------------------------------------------------

function selectLines(ed) {
  const sel = caretOffset(ed.el);
  if (!sel) return null;
  const { text } = ed.get();
  const a = text.lastIndexOf("\n", sel[0] - 1) + 1;
  let b = text.indexOf("\n", sel[1] > sel[0] && text[sel[1] - 1] === "\n" ? sel[1] - 1 : sel[1]);
  if (b < 0) b = text.length;
  return [a, b];
}

function toggleKind(ed, kind, range, extra, force) {
  const cur = ed.get();
  const [a, b] = range;
  if (a >= b) return false;
  const covering = cur.entities.some((e) => e.kind === kind && e.offset <= a && e.offset + e.length >= b);
  let entities = cur.entities;
  if (covering && force !== true) {
    entities = [];
    for (const e of cur.entities) {
      if (e.kind !== kind || e.offset + e.length <= a || e.offset >= b) { entities.push(e); continue; }
      if (BLOCK.has(kind) || kind === "text-url") continue;
      if (e.offset < a) entities.push({ ...e, length: a - e.offset });
      if (e.offset + e.length > b) entities.push({ ...e, offset: b, length: e.offset + e.length - b });
    }
  } else {
    if (kind === "code" || kind === "pre") entities = entities.filter((e) => e.offset >= b || e.offset + e.length <= a || (BLOCK.has(e.kind) && e.kind !== kind));
    if (BLOCK.has(kind) || kind === "text-url") entities = entities.filter((e) => e.kind !== kind || e.offset >= b || e.offset + e.length <= a);
    entities = [...entities, extra == null ? { kind, offset: a, length: b - a } : { kind, offset: a, length: b - a, extra }];
  }
  ed.set({ text: cur.text, entities: sortEntities(entities) });
  placeCaret(ed.el, a, b);
  return true;
}

/** A small form dialog: fields [[key, label, {value, placeholder, max}]]. */
function form(title, fields, saveLabel, onSave, extra = []) {
  return showDialog(title, (body, close) => {
    const inputs = fields.map(([key, label, o = {}]) => [key, h("input", { type: "text", value: o.value || "", placeholder: o.placeholder || "", maxlength: String(o.max || 4096), "aria-label": label })]);
    const note = h("p", { class: "mw-muted", role: "status" });
    body.append(...inputs.flatMap(([, i]) => [h("label", { class: "mw-privacy-row" }, h("span", { text: i.getAttribute("aria-label") }), i)]), note,
      h("div", { class: "mw-row" }, h("button", { type: "button", class: "mw-btn mw-primary", text: saveLabel, onclick: () => {
        try { onSave(Object.fromEntries(inputs.map(([k, i]) => [k, i.value]))); close(); } catch (e) { note.textContent = e.message; }
      } }), ...extra.map((x) => (typeof x === "function" ? x(close) : x))));
  });
}

function apply(ed, what) {
  ed.el.focus();
  const sel = caretOffset(ed.el) || [0, 0];
  const hasSel = sel[1] > sel[0];
  switch (what) {
    case "bold": case "italic": case "underline": case "strike": case "spoiler":
      if (hasSel) toggleKind(ed, what, sel);
      return;
    case "code":
      if (!hasSel) return;
      if (ed.get().text.slice(sel[0], sel[1]).includes("\n")) { const lines = selectLines(ed); if (lines) toggleKind(ed, "pre", lines, null); } else toggleKind(ed, "code", sel);
      return;
    case "pre": {
      const lines = selectLines(ed);
      if (!lines || lines[0] >= lines[1]) return;
      const existing = ed.get().entities.find((e) => e.kind === "pre" && e.offset <= lines[0] && e.offset + e.length >= lines[1]);
      form("Code block", [["lang", "Language (optional)", { value: existing?.extra || "", placeholder: "e.g. python", max: 32 }]], existing ? "Save" : "Format", (v) => {
        toggleKind(ed, "pre", lines, v.lang.replace(/[^A-Za-z0-9+#\-_.]/g, "").slice(0, 32) || null, true);
        ed.onChange?.();
      }, existing ? [(close) => h("button", { type: "button", class: "mw-btn mw-ghost", text: "Remove code block", onclick: () => { close(); toggleKind(ed, "pre", lines); ed.onChange?.(); } })] : []);
      return;
    }
    case "quote": {
      const lines = selectLines(ed);
      if (!lines || lines[0] >= lines[1]) return;
      const q = ed.get().entities.find((e) => e.kind === "blockquote" && e.offset <= lines[0] && e.offset + e.length >= lines[1]);
      if (!q) toggleKind(ed, "blockquote", lines, null);
      else if (q.extra !== "collapsed") toggleKind(ed, "blockquote", [q.offset, q.offset + q.length], "collapsed", true);
      else toggleKind(ed, "blockquote", [q.offset, q.offset + q.length]);
      return;
    }
    case "link": {
      const cur = ed.get();
      const at = sel[0];
      const existing = cur.entities.find((e) => e.kind === "text-url" && e.offset <= at && e.offset + e.length >= (hasSel ? sel[1] : at) && (hasSel || e.offset < at));
      const range = existing ? [existing.offset, existing.offset + existing.length] : sel;
      form(existing ? "Edit link" : "Add link", [["text", "Text", { value: cur.text.slice(range[0], range[1]), max: 4096 }], ["url", "Address", { value: existing?.extra || "", placeholder: "https://…", max: 2048 }]], "Save", (v) => {
        let url = v.url.trim();
        if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
        if (!safeLink(url)) throw new Error("Links must start with https://, http://, tg:// or mailto:");
        const text = v.text || url;
        const next = splice(ed.get(), range[0], range[1] - range[0], { text, entities: [] });
        next.entities = next.entities.filter((e) => !(e.kind === "text-url" && e.offset === range[0]));
        next.entities.push({ kind: "text-url", offset: range[0], length: text.length, extra: url });
        ed.set({ text: next.text, entities: sortEntities(next.entities) });
        placeCaret(ed.el, range[0] + text.length);
        ed.onChange?.();
      }, existing ? [(close) => h("button", { type: "button", class: "mw-btn mw-ghost", text: "Remove link", onclick: () => { close(); toggleKind(ed, "text-url", range); ed.onChange?.(); } })] : []);
      return;
    }
    case "plain": {
      if (!hasSel) return;
      const cur = ed.get();
      const [a, b] = sel;
      const entities = [];
      for (const e of cur.entities) {
        const end = e.offset + e.length;
        if (end <= a || e.offset >= b) { entities.push(e); continue; }
        if (e.offset < a) entities.push({ ...e, length: a - e.offset });
        if (end > b) entities.push({ ...e, offset: b, length: end - b });
      }
      ed.set({ text: cur.text, entities: sortEntities(entities) });
      placeCaret(ed.el, a, b);
      return;
    }
    default:
  }
}

/** The desktop formatting shortcuts. True when handled. */
function handleShortcut(ed, e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
  const k = e.key.toLowerCase();
  if (e.shiftKey && k === "v") { plainPaste = true; return false; }
  const map = e.shiftKey ? { x: "strike", m: "code", p: "spoiler", n: "plain", ".": "quote", ">": "quote" } : { b: "bold", i: "italic", u: "underline", k: "link" };
  const what = map[k] || (e.shiftKey && e.code === "Period" ? "quote" : null);
  if (!what) return false;
  apply(ed, what);
  return true;
}

// ---- the floating formatting bar -------------------------------------------------------

let bar = null;
let barEditor = null;
const BAR = [
  ["bold", "B", "Bold (Ctrl+B)"], ["italic", "I", "Italic (Ctrl+I)"], ["underline", "U", "Underline (Ctrl+U)"],
  ["strike", "S", "Strikethrough (Ctrl+Shift+X)"], ["code", "</>", "Monospace (Ctrl+Shift+M)"], ["spoiler", "▒", "Spoiler (Ctrl+Shift+P)"],
  ["link", "🔗", "Link (Ctrl+K)"], ["quote", "❝", "Quote; again for an expandable quote (Ctrl+Shift+.)"], ["pre", "{ }", "Code block with language"],
  ["plain", "✕", "Plain text (Ctrl+Shift+N)"],
];
function showBar(ed, r) {
  if (!bar) {
    bar = h("div", { class: "mw-rt-bar", role: "toolbar", "aria-label": "Formatting" }, ...BAR.map(([what, label, title]) => h("button", {
      class: `mw-rt-btn mw-rt-${what}`, text: label, title, "aria-label": title, type: "button",
      onmousedown: (e) => e.preventDefault(),
      onclick: () => { if (barEditor) { apply(barEditor, what); barEditor.onChange?.(); requestAnimationFrame(updateBar); } },
    })));
    document.body.append(bar);
  }
  barEditor = ed;
  const rect = r.getBoundingClientRect();
  if (!rect.width && !rect.height) { bar.hidden = true; return; }
  bar.hidden = false;
  const bw = bar.offsetWidth || 320;
  bar.style.left = `${Math.max(6, Math.min(innerWidth - bw - 6, rect.left + rect.width / 2 - bw / 2))}px`;
  bar.style.top = `${rect.top - bar.offsetHeight - 8 > 4 ? rect.top - bar.offsetHeight - 8 : rect.bottom + 8}px`;
}
function updateBar() {
  for (const ed of editors) {
    if (!ed.el.isConnected) { editors.delete(ed); continue; }
    const r = rangeIn(ed.el);
    if (r && !r.collapsed) { showBar(ed, r); return; }
  }
  if (bar) bar.hidden = true;
}

// ---- the composer: an editor mirrored into the textarea ------------------------------

const valueDesc = typeof HTMLTextAreaElement !== "undefined" ? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value") : null;

function markupOffset(v, off) {
  const moved = v.entities.map((e) => (e.offset >= off ? { ...e, offset: e.offset + 1 } : e.offset + e.length > off ? { ...e, length: e.length + 1 } : e));
  const m = toMarkup(v.text.slice(0, off) + SENTINEL + v.text.slice(off), moved);
  const i = m.indexOf(SENTINEL);
  return i < 0 ? toMarkup(v.text, v.entities).length : i;
}
function plainOffset(markup, off) {
  const p = parse(markup.slice(0, off) + SENTINEL + markup.slice(off)).text;
  const i = p.indexOf(SENTINEL);
  return i < 0 ? parse(markup).text.length : i;
}

/** Makes a textarea WYSIWYG; the hidden textarea keeps the markers. */
function attach(ta) {
  if (ta.mwRich) return ta.mwRich;
  let syncing = false;
  const ed = createEditor({
    placeholder: ta.placeholder,
    label: ta.getAttribute("aria-label") || "Message",
    onInput: () => push(),
    onKeyDown: (e) => {
      if (!["Enter", "ArrowUp", "ArrowDown", "Escape", "Tab"].includes(e.key)) return false;
      if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.ctrlKey && !e.metaKey && (e.key === "ArrowDown" || ed.get().text)) return false;
      if (e.key === "Tab") return false;
      // Send, ↑ to edit the last message, Esc… are handled on the textarea.
      const copy = new KeyboardEvent("keydown", { key: e.key, code: e.code, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, bubbles: true, cancelable: true });
      ta.dispatchEvent(copy);
      if (copy.defaultPrevented) { e.preventDefault(); return true; }
      return false;
    },
  });
  ed.onChange = () => push();
  ed.el.id = `${ta.id || "composer"}-rich`;
  ta.after(ed.el);
  ta.classList.add("mw-rich-source");
  function push() {
    const v = ed.get();
    syncing = true;
    try {
      valueDesc.set.call(ta, toMarkup(v.text, v.entities));
      const sel = caretOffset(ed.el);
      if (sel) ta.selectionStart = ta.selectionEnd = markupOffset(v, sel[1]);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    } finally { syncing = false; }
  }
  function pull() {
    const markup = valueDesc.get.call(ta);
    const caret = ta.selectionEnd ?? markup.length;
    ed.set(parse(markup));
    if (document.activeElement === ed.el) placeCaret(ed.el, plainOffset(markup, caret));
  }
  Object.defineProperty(ta, "value", {
    configurable: true,
    get() { return valueDesc.get.call(this); },
    set(v) { valueDesc.set.call(this, v); if (!syncing) pull(); },
  });
  const onTaInput = () => { if (!syncing) pull(); };
  ta.addEventListener("input", onTaInput);
  const nativeFocus = ta.focus;
  ta.focus = () => { ed.el.focus(); if (!rangeIn(ed.el)) placeCaret(ed.el, Infinity); };
  const obs = new MutationObserver(() => {
    ed.el.dataset.placeholder = ta.placeholder;
    ed.el.hidden = ta.hidden;
    ed.el.contentEditable = ta.disabled ? "false" : "true";
  });
  obs.observe(ta, { attributes: true, attributeFilter: ["placeholder", "hidden", "disabled"] });
  function detach() {
    delete ta.value;
    ta.focus = nativeFocus;
    ta.removeEventListener("input", onTaInput);
    obs.disconnect();
    ta.classList.remove("mw-rich-source");
    ed.el.remove();
    editors.delete(ed);
    delete ta.mwRich;
  }
  ta.mwRich = { ed, detach, push };
  pull();
  return ta.mwRich;
}

/** Shortcuts while the field shows markers: wrap the selection. */
function textareaShortcut(ta, e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || ta.mwRich) return;
  const m = (e.shiftKey ? { x: "~~", m: "`", p: "||" } : { b: "**", i: "__", u: "++" })[e.key.toLowerCase()];
  if (!m || ta.selectionStart === ta.selectionEnd) return;
  e.preventDefault();
  e.stopPropagation();
  const [a, b] = [ta.selectionStart, ta.selectionEnd];
  ta.setRangeText(m + ta.value.slice(a, b) + m, a, b, "select");
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}

// ---- rich messages: viewing -------------------------------------------------------------

const fmtSize = (n) => (n == null ? "" : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const spanEl = (tag, span, attrs = {}) => { const node = h(tag, attrs); node.append(render(span?.text || "", span?.entities || [], true)); return node; };

/** A rich document -> DOM, read-only. */
export function renderRich(doc, { copy } = {}) {
  const root = h("div", { class: "mw-rich", dir: doc.rtl ? "rtl" : null });
  const blocks = (list, depth = 0) => list.map((b) => block(b, depth)).filter(Boolean);
  const block = (b, depth) => {
    if (depth > 16) return null;
    switch (b.type) {
      case "paragraph": return spanEl("p", b.text);
      case "heading": return spanEl(`h${Math.min(6, Math.max(1, b.level))}`, b.text);
      case "pre": return h("pre", { class: "tg-pre", "data-lang": b.language || null }, h("code", { text: b.text }));
      case "math": return h("pre", { class: "tg-pre mw-math", title: "Formula (TeX source)" }, h("code", { text: b.source }));
      case "divider": return h("hr");
      case "quote": {
        const q = spanEl("blockquote", b.text, { class: `tg-quote${b.collapsed ? " is-collapsed" : ""}` });
        if (b.collapsed) { q.tabIndex = 0; q.title = "Show all"; q.addEventListener("click", () => q.classList.toggle("is-collapsed")); }
        if (b.caption) q.append(spanEl("cite", b.caption));
        return q;
      }
      case "list": {
        const list = h(b.ordered ? "ol" : "ul", { start: b.ordered && b.start != null ? String(b.start) : null, class: b.items.some((i) => i.checkbox) ? "mw-checklist" : null });
        for (const it of b.items) {
          const li = h("li", {});
          if (it.checkbox) li.append(h("input", { type: "checkbox", disabled: true, checked: !!it.checked, "aria-label": it.checked ? "Done" : "Not done" }), " ");
          li.append(render(it.text.text, it.text.entities, true), ...blocks(it.blocks, depth + 1));
          list.append(li);
        }
        return list;
      }
      case "table": {
        const t = h("table", { class: `mw-rich-table${b.bordered ? " is-bordered" : ""}${b.striped ? " is-striped" : ""}` });
        if (b.title) t.append(spanEl("caption", b.title));
        for (const r of b.rows) t.append(h("tr", {}, r.map((c) => spanEl(c.header ? "th" : "td", c.text, { colspan: c.colspan > 1 ? String(c.colspan) : null, rowspan: c.rowspan > 1 ? String(c.rowspan) : null, style: c.align ? `text-align:${c.align}` : null }))));
        return h("div", { class: "mw-table-wrap" }, t);
      }
      case "details": { const d = h("details", { open: !!b.open }); d.append(spanEl("summary", b.title), ...blocks(b.blocks, depth + 1)); return d; }
      case "buttons": return h("div", { class: `mw-rich-buttons${b.align ? ` is-${b.align}` : ""}` }, b.buttons.map((x) => {
        if (x.kind === "url" && safeLink(x.value || "")) return h("a", { class: `mw-btn mw-ghost${x.style ? ` is-${x.style}` : ""}`, href: x.value, target: "_blank", rel: "noopener noreferrer", text: x.text, title: x.value });
        if (x.kind === "copy") return h("button", { type: "button", class: "mw-btn mw-ghost", text: `📋 ${x.text}`, onclick: () => (copy ? copy(x.value || "") : navigator.clipboard?.writeText(x.value || "")) });
        return h("button", { type: "button", class: "mw-btn mw-ghost", text: x.text, disabled: true, title: "Open in the Telegram app" });
      }));
      case "file": return h("p", { class: "mw-rich-file" }, `📎 ${b.name || "File"}${b.size != null ? ` · ${fmtSize(b.size)}` : ""}`, b.caption ? spanEl("small", b.caption) : null);
      case "photo": return h("p", { class: "mw-muted" }, "🖼 Photo", b.caption ? spanEl("small", b.caption) : null);
      case "media": return h("p", { class: "mw-muted" }, `▦ ${b.kind[0].toUpperCase()}${b.kind.slice(1)} (open in the Telegram app)`, b.caption ? spanEl("small", b.caption) : null);
      default: return h("p", { class: "mw-muted", text: "Part of this message needs a newer app." });
    }
  };
  root.append(...blocks(doc.blocks || []));
  return root;
}

// ---- rich messages: the editor ----------------------------------------------------------

const TYPES = [["paragraph", "Paragraph"], ["heading", "Heading"], ["list", "Bulleted list"], ["olist", "Numbered list"], ["checklist", "Check list"], ["quote", "Quote"], ["pre", "Code block"], ["table", "Table"], ["details", "Collapsible section"], ["buttons", "Buttons"], ["divider", "Divider"]];
const empty = () => ({ text: "", entities: [] });
const newBlock = (t) => ({
  paragraph: { type: "paragraph", text: empty() },
  heading: { type: "heading", level: 2, text: empty() },
  list: { type: "list", ordered: false, start: null, items: [{ text: empty(), checkbox: false, checked: false, blocks: [] }] },
  olist: { type: "list", ordered: true, start: null, items: [{ text: empty(), checkbox: false, checked: false, blocks: [] }] },
  checklist: { type: "list", ordered: false, start: null, items: [{ text: empty(), checkbox: true, checked: false, blocks: [] }] },
  quote: { type: "quote", text: empty(), collapsed: false, caption: null },
  pre: { type: "pre", language: "", text: "" },
  table: { type: "table", title: null, bordered: true, striped: false, rows: [[cell(true), cell(true)], [cell(false), cell(false)]] },
  details: { type: "details", title: { text: "Details", entities: [] }, open: false, blocks: [{ type: "paragraph", text: empty() }] },
  buttons: { type: "buttons", align: "", buttons: [{ text: "", kind: "url", value: "", style: "" }] },
  divider: { type: "divider" },
})[t];
function cell(header) { return { text: empty(), header, align: "", colspan: 1, rowspan: 1 }; }

/** The block editor. `doc` to start from; `onSend(doc)` resolves when sent. */
export function openRichEditor({ title = "Rich message", doc, sendLabel = "Send", onSend }) {
  const state = structuredClone(doc || { blocks: [newBlock("heading"), newBlock("paragraph")], rtl: false });
  showDialog(title, (body, close) => {
    body.classList.add("mw-rich-dialog");
    const list = h("div", { class: "mw-rich-blocks" });
    const note = h("p", { class: "mw-muted", role: "status" });
    const spanField = (get, set, opts = {}) => { const ed = createEditor({ value: get(), placeholder: opts.placeholder, label: opts.placeholder, singleLine: opts.single, onInput: () => set(ed.get()) }); ed.onChange = () => set(ed.get()); return ed.el; };
    const tools = (blocks, i) => h("div", { class: "mw-rich-tools" },
      h("button", { type: "button", class: "mw-icon-btn", text: "↑", title: "Move up", "aria-label": "Move up", disabled: i === 0, onclick: () => { [blocks[i - 1], blocks[i]] = [blocks[i], blocks[i - 1]]; draw(); } }),
      h("button", { type: "button", class: "mw-icon-btn", text: "↓", title: "Move down", "aria-label": "Move down", disabled: i === blocks.length - 1, onclick: () => { [blocks[i + 1], blocks[i]] = [blocks[i], blocks[i + 1]]; draw(); } }),
      h("button", { type: "button", class: "mw-icon-btn", text: "✕", title: "Remove block", "aria-label": "Remove block", onclick: () => { blocks.splice(i, 1); draw(); } }));
    const adder = (blocks) => {
      const pick = h("select", { "aria-label": "Add a block" }, h("option", { value: "", text: "＋ Add a block…" }), TYPES.map(([v, t]) => h("option", { value: v, text: t })));
      pick.addEventListener("change", () => { if (pick.value) { blocks.push(newBlock(pick.value)); draw(); } });
      return pick;
    };
    const editBlock = (b, blocks, i, depth) => {
      const box = h("section", { class: "mw-rich-block" }, h("small", { class: "mw-muted", text: b.type === "list" ? (b.items[0]?.checkbox ? "Check list" : b.ordered ? "Numbered list" : "Bulleted list") : TYPES.find(([t]) => t === b.type)?.[1] || b.type }), tools(blocks, i));
      switch (b.type) {
        case "paragraph": box.append(spanField(() => b.text, (v) => { b.text = v; }, { placeholder: "Text" })); break;
        case "heading": {
          const lvl = h("select", { "aria-label": "Heading level" }, [1, 2, 3, 4].map((n) => h("option", { value: String(n), text: `H${n}` })));
          lvl.value = String(b.level);
          lvl.addEventListener("change", () => { b.level = Number(lvl.value); });
          box.append(lvl, spanField(() => b.text, (v) => { b.text = v; }, { placeholder: "Heading", single: true }));
          break;
        }
        case "quote": {
          const c = h("input", { type: "checkbox", checked: b.collapsed, onchange: (e) => { b.collapsed = e.target.checked; } });
          box.append(spanField(() => b.text, (v) => { b.text = v; }, { placeholder: "Quote" }), h("label", { class: "tg-check" }, c, " Expandable"));
          break;
        }
        case "pre": {
          const lang = h("input", { type: "text", value: b.language, placeholder: "Language (optional)", maxlength: "32", "aria-label": "Language", oninput: (e) => { b.language = e.target.value.replace(/[^A-Za-z0-9+#\-_.]/g, ""); } });
          const code = h("textarea", { rows: "4", class: "mw-code", spellcheck: "false", "aria-label": "Code", oninput: (e) => { b.text = e.target.value; } });
          code.value = b.text;
          box.append(lang, code);
          break;
        }
        case "list": {
          const items = h("div", { class: "mw-rich-items" });
          const drawItems = () => items.replaceChildren(...b.items.map((it, k) => h("div", { class: "mw-rich-item" },
            it.checkbox ? h("input", { type: "checkbox", checked: it.checked, "aria-label": "Done", onchange: (e) => { it.checked = e.target.checked; } }) : h("span", { class: "mw-muted", text: b.ordered ? `${k + 1}.` : "•" }),
            spanField(() => it.text, (v) => { it.text = v; }, { placeholder: "Item", single: true }),
            h("button", { type: "button", class: "mw-icon-btn", text: "✕", "aria-label": "Remove item", onclick: () => { b.items.splice(k, 1); drawItems(); } }))));
          drawItems();
          box.append(items, h("button", { type: "button", class: "mw-btn mw-ghost", text: "＋ Item", onclick: () => { b.items.push({ text: empty(), checkbox: b.items[0]?.checkbox || false, checked: false, blocks: [] }); drawItems(); } }));
          break;
        }
        case "table": {
          const grid = h("div", { class: "mw-rich-grid" });
          const drawGrid = () => {
            grid.style.gridTemplateColumns = `repeat(${Math.max(1, ...b.rows.map((r) => r.length))}, minmax(80px, 1fr))`;
            grid.replaceChildren(...b.rows.flatMap((r) => r.map((c) => spanField(() => c.text, (v) => { c.text = v; }, { placeholder: c.header ? "Header" : "Cell", single: true }))));
          };
          drawGrid();
          const cols = () => Math.max(1, ...b.rows.map((r) => r.length));
          box.append(grid, h("div", { class: "mw-row" },
            h("button", { type: "button", class: "mw-btn mw-ghost", text: "＋ Row", onclick: () => { if (b.rows.length < 100) { b.rows.push(Array.from({ length: cols() }, () => cell(false))); drawGrid(); } } }),
            h("button", { type: "button", class: "mw-btn mw-ghost", text: "＋ Column", onclick: () => { if (cols() < 20) { b.rows.forEach((r, k) => r.push(cell(k === 0 && r[0]?.header))); drawGrid(); } } }),
            h("button", { type: "button", class: "mw-btn mw-ghost", text: "− Row", onclick: () => { if (b.rows.length > 1) { b.rows.pop(); drawGrid(); } } }),
            h("label", { class: "tg-check" }, h("input", { type: "checkbox", checked: b.bordered, onchange: (e) => { b.bordered = e.target.checked; } }), " Borders")));
          break;
        }
        case "details": {
          const inner = h("div", { class: "mw-rich-nested" });
          const drawInner = () => { inner.replaceChildren(...b.blocks.map((x, k) => editBlock(x, b.blocks, k, depth + 1)), depth < 2 ? adder(b.blocks) : null); };
          box.append(spanField(() => b.title, (v) => { b.title = v; }, { placeholder: "Title", single: true }), inner);
          drawInner();
          box.drawInner = drawInner;
          break;
        }
        case "buttons": {
          const rows = h("div", { class: "mw-rich-items" });
          const drawButtons = () => rows.replaceChildren(...b.buttons.map((x, k) => h("div", { class: "mw-rich-item" },
            h("input", { type: "text", value: x.text, placeholder: "Label", maxlength: "64", "aria-label": "Button label", oninput: (e) => { x.text = e.target.value; } }),
            (() => { const s = h("select", { "aria-label": "Button action" }, h("option", { value: "url", text: "Opens link" }), h("option", { value: "copy", text: "Copies text" })); s.value = x.kind; s.addEventListener("change", () => { x.kind = s.value; }); return s; })(),
            h("input", { type: "text", value: x.value || "", placeholder: "https://… or text to copy", maxlength: "2048", "aria-label": "Link or text", oninput: (e) => { x.value = e.target.value.trim(); } }),
            h("button", { type: "button", class: "mw-icon-btn", text: "✕", "aria-label": "Remove button", onclick: () => { b.buttons.splice(k, 1); drawButtons(); } }))));
          drawButtons();
          box.append(rows, h("button", { type: "button", class: "mw-btn mw-ghost", text: "＋ Button", onclick: () => { if (b.buttons.length < 8) { b.buttons.push({ text: "", kind: "url", value: "", style: "" }); drawButtons(); } } }));
          break;
        }
        case "divider": box.append(h("hr")); break;
        default: box.append(h("p", { class: "mw-muted", text: "This part can't be edited on the web and is kept as it is." }));
      }
      return box;
    };
    const draw = () => list.replaceChildren(...state.blocks.map((b, i) => editBlock(b, state.blocks, i, 0)), adder(state.blocks));
    const preview = h("button", { type: "button", class: "mw-btn mw-ghost", text: "Preview", onclick: () => showDialog("Preview", (b) => b.append(renderRich(state))) });
    const send = h("button", { type: "button", class: "mw-btn mw-primary", text: sendLabel, onclick: async () => {
      const problem = docProblem(state);
      if (problem) { note.textContent = problem; return; }
      send.disabled = true;
      note.textContent = "Sending…";
      try { await onSend(state); close(); } catch (e) { note.textContent = e?.message || "Not sent."; send.disabled = false; }
    } });
    draw();
    body.append(list, note, h("div", { class: "mw-row" }, preview, send));
  });
}

// ---- wiring ------------------------------------------------------------------------------

export function installRichText(ctx) {
  const { client, sdk } = ctx;
  if (typeof sdk.longFrom === "function") useLong(sdk.longFrom, sdk.longZero);
  const ta = ctx.draft;
  const onKey = (e) => textareaShortcut(ta, e);
  ta?.addEventListener("keydown", onKey);
  const enabled = () => store.get(ENABLED_KEY, "on") !== "off";
  const setEnabled = (on) => {
    store.set(ENABLED_KEY, on ? "on" : "off");
    if (!ta) return;
    if (on && !ta.mwRich) attach(ta);
    if (!on && ta.mwRich) ta.mwRich.detach();
    document.body.classList.toggle("mw-rich-on", on);
  };
  if (ta && enabled()) setEnabled(true);
  const onSel = () => requestAnimationFrame(updateBar);
  document.addEventListener("selectionchange", onSel);
  ctx.addSetting?.("✍ Show formatting while typing…", () => showDialog("Formatting while typing", (body, close) => {
    const on = h("input", { type: "checkbox", checked: enabled() });
    body.append(h("p", { class: "mw-muted", text: "On: the message field shows bold, italics, links and quotes as you type them. Off: it shows the markers (**bold**, __italic__, ++underline++, ~~strike~~, ||spoiler||, `code`, [text](link), > quote)." }),
      h("label", { class: "tg-check" }, on, " Show formatting while typing"),
      h("button", { type: "button", class: "mw-btn mw-primary", text: "Save", onclick: () => { setEnabled(on.checked); close(); } }));
  }));

  const sendRich = async (doc, chat) => {
    // The open chat or thread, and the message being replied to, as for text.
    const target = ctx.sendTarget?.() || {};
    const peer = ctx.thread?.()?.peer || chat.inputPeer;
    const replyId = Number.isInteger(target.replyTo) ? target.replyTo : null;
    const top = Number.isInteger(target.threadId) ? target.threadId : null;
    const replyTo = replyId || top ? { _: "inputReplyToMessage", replyToMsgId: replyId || top, ...(top && replyId ? { topMsgId: top } : {}) } : null;
    await client.call({
      _: "messages.sendMessage", peer, message: plainText(doc), randomId: sdk.randomLong(),
      richMessage: { _: "inputRichMessage", blocks: blocksToTl(doc), ...(doc.rtl ? { rtl: true } : {}) },
      ...(replyTo ? { replyTo } : {}),
    });
    ctx.setReply?.(null);
    ctx.refreshSoon?.();
  };
  const tool = h("button", { type: "button", class: "mw-icon-btn", text: "¶", title: "Rich message: headings, lists, tables…", "aria-label": "Write a rich message", onclick: () => {
    const chat = ctx.selected();
    if (!chat) { ctx.say("Choose a chat first."); return; }
    openRichEditor({ title: `Rich message · ${chat.displayName}`, onSend: (doc) => sendRich(doc, chat) });
  } });
  ctx.composerTools?.()?.append(tool);

  const docOf = (message) => (message.raw?.richMessage ? docFromTl(message.raw.richMessage) : null);
  return {
    decorate(message, bubble) {
      const doc = docOf(message);
      if (!doc) return;
      // The plain text Telegram sends along is replaced by the document.
      const p = bubble.querySelector(":scope > p:not(.tg-forward):not(.mw-muted)");
      const view = renderRich(doc, { copy: (v) => navigator.clipboard?.writeText(v).then(() => ctx.say("Copied."), () => {}) });
      if (p) p.replaceWith(view); else bubble.insertBefore(view, bubble.querySelector(".tg-msg-time"));
      bubble.classList.add("has-rich");
    },
    messageMenu(message, chat) {
      const doc = docOf(message);
      if (!doc) return [];
      const items = [{ label: "📋 Copy rich text", run: () => navigator.clipboard?.writeText(plainText(doc)).then(() => ctx.say("Copied."), () => {}) }];
      if (message.isOutgoing && chat?.canPost !== false) items.push({ label: "✏ Edit rich message", run: () => openRichEditor({ title: "Edit rich message", doc, sendLabel: "Save", onSend: async (next) => {
        await client.call({ _: "messages.editMessage", peer: message.chat.inputPeer, id: message.id, message: plainText(next), richMessage: { _: "inputRichMessage", blocks: blocksToTl(next) } });
        ctx.refreshSoon?.();
      } }) });
      return items;
    },
    dispose() {
      tool.remove();
      ta?.removeEventListener("keydown", onKey);
      document.removeEventListener("selectionchange", onSel);
      if (ta?.mwRich) ta.mwRich.detach();
      if (bar) bar.hidden = true;
    },
  };
}
