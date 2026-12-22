// Rich text: the WYSIWYG composer and the rich message editor and viewer,
// modelled on what Telegram Desktop 7.x offers (studied as a user; no client
// code was copied).
//
//  • The message field shows formatting as you type it. Select text for the
//    formatting bar, or use Telegram Desktop's shortcuts: Ctrl+B bold, Ctrl+I
//    italic, Ctrl+U underline, Ctrl+Shift+X strikethrough, Ctrl+Shift+M
//    monospace (a code block when it spans lines), Ctrl+Shift+P spoiler,
//    Ctrl+Shift+. quote (again: expandable quote), Ctrl+K link,
//    Ctrl+Shift+N plain text. Pasting Markdown or formatted HTML keeps the
//    formatting; Ctrl+Shift+V pastes plain text.
//  • Underneath, the original <textarea id="composer"> stays the source of
//    truth: it holds the lossless markers richtext-core.js writes and the
//    backend parses, so drafts, plugins, inline bots and the send path keep
//    working unchanged.
//  • ¶ opens the rich message editor: headings, paragraphs, bulleted,
//    numbered and check lists (with nesting), tables, quotes, code blocks,
//    dividers, collapsible sections, link/copy button rows and file blocks
//    (Telegram API layer 233 rich messages). Received rich messages render
//    here too, and your own can be edited in the same editor.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const Core = window.MelloGram.RichCore;
  const App = () => window.MelloGram.App;
  const Actions = () => window.MelloGram.Actions;
  const $ = (id) => document.getElementById(id);
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const store = {
    get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  };

  // ---- entities <-> editable DOM ----------------------------------------------------

  const BLOCK = new Set(["pre", "blockquote"]);
  const PRIORITY = { blockquote: 0, pre: 1, "text-url": 2, spoiler: 3, bold: 4, italic: 5, underline: 6, strike: 7, code: 8, "custom-emoji": 9 };

  /** Entities as a properly nested tree (overlaps are split). */
  function nest(text, entities) {
    const n = text.length;
    const queue = entities
      .filter((e) => PRIORITY[e.kind] != null && e.length > 0 && e.offset < n)
      .map((e) => ({ ...e, end: Math.min(n, e.offset + e.length) }));
    const order = (a, b) => a.offset - b.offset || (b.end - b.offset) - (a.end - a.offset) || PRIORITY[a.kind] - PRIORITY[b.kind];
    queue.sort(order);
    const root = { kind: "root", offset: 0, end: n, children: [] };
    const stack = [root];
    while (queue.length) {
      const e = queue.shift();
      while (stack.length > 1 && stack[stack.length - 1].end <= e.offset) stack.pop();
      const top = stack[stack.length - 1];
      if (e.end > top.end) {
        queue.push({ ...e, offset: top.end });
        queue.sort(order);
        e.end = top.end;
      }
      if (e.end <= e.offset) continue;
      const node = { ...e, children: [] };
      top.children.push(node);
      stack.push(node);
    }
    return root;
  }

  function textNodes(s) {
    const out = [];
    s.split("\n").forEach((part, i) => {
      if (i) out.push(h("br"));
      if (part) out.push(document.createTextNode(part));
    });
    return out;
  }

  function element(node) {
    switch (node.kind) {
      case "bold": return h("strong");
      case "italic": return h("em");
      case "underline": return h("u");
      case "strike": return h("s");
      case "code": return h("code");
      case "pre": return h("pre", { "data-lang": node.extra || "" });
      case "blockquote": return h("blockquote", { "data-collapsed": node.extra === "collapsed" ? "1" : null });
      case "spoiler": return h("span", { class: "mg-rt-spoiler", "data-k": "spoiler" });
      case "text-url": return h("a", { href: node.extra, "data-k": "link", title: node.extra });
      case "custom-emoji": return h("span", { class: "mg-rt-emoji", "data-emoji-id": node.extra, contenteditable: "false", title: "Custom emoji" });
      default: return document.createDocumentFragment();
    }
  }

  /** text + entities -> editable DOM fragment. */
  function render(text, entities) {
    const build = (node) => {
      const el = node.kind === "root" ? document.createDocumentFragment() : element(node);
      let at = node.offset;
      for (const c of node.children) {
        if (c.offset > at) el.append(...textNodes(text.slice(at, c.offset)));
        el.append(build(c));
        at = c.end;
      }
      if (node.end > at) el.append(...textNodes(text.slice(at, node.end)));
      return el;
    };
    return build(nest(text, entities || []));
  }

  function kindOf(el) {
    const tag = el.tagName;
    if (tag === "STRONG" || tag === "B") return ["bold"];
    if (tag === "EM" || tag === "I") return ["italic"];
    if (tag === "U" || tag === "INS") return ["underline"];
    if (tag === "S" || tag === "STRIKE" || tag === "DEL") return ["strike"];
    if (tag === "CODE" || tag === "KBD" || tag === "SAMP" || tag === "TT") return el.closest("pre") ? null : ["code"];
    if (tag === "PRE") return ["pre", el.dataset.lang || (/language-([\w+#-]+)/.exec(el.querySelector("code")?.className || "") || [])[1] || null];
    if (tag === "BLOCKQUOTE") return ["blockquote", el.dataset.collapsed ? "collapsed" : null];
    if (tag === "A") { const href = el.getAttribute("href") || ""; return Core.safeLink(href) ? ["text-url", href] : null; }
    if (el.dataset?.k === "spoiler" || el.classList?.contains("tg-spoiler") || tag === "TG-SPOILER") return ["spoiler"];
    if (el.dataset?.emojiId) return ["custom-emoji", el.dataset.emojiId];
    const st = el.style;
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

  /**
   * Editable DOM -> { text, entities, map }. `map` records where each text
   * node and <br> starts in the text, for caret positions.
   */
  function serialize(rootEl, isEditorRoot = true) {
    let text = "";
    const entities = [];
    const map = [];
    const newline = () => { if (text && !text.endsWith("\n")) text += "\n"; };
    // A block's closing line break is added only when something follows it,
    // and a <br> right after the block is that same line break.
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
          // Chrome keeps a trailing <br> so an empty last line stays visible.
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
        if (node.dataset?.emojiId) { content(); text += node.textContent || "🙂"; }
        else {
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
    return { text, entities: Core.sortEntities(ents), map };
  }

  // ---- caret and selection --------------------------------------------------------------

  /** [start, end] of the selection in plain-text units, or null. */
  function caretOffset(editor) {
    const sel = getSelection();
    if (!sel.rangeCount || !editor.contains(sel.focusNode)) return null;
    const pos = (node, off) => {
      const r = document.createRange();
      r.setStart(editor, 0);
      try { r.setEnd(node, off); } catch { return 0; }
      const d = h("div");
      d.append(r.cloneContents());
      // Mark the caret inside the innermost cloned element that holds it, so
      // line breaks around blocks count exactly as in the whole text.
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

  /** Puts the selection at plain-text offsets. */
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

  /**
   * A WYSIWYG editor element. `opts`: { placeholder, singleLine,
   * value: {text, entities}, onInput(), onKeyDown(e) -> handled }.
   */
  function createEditor(opts = {}) {
    const el = h("div", {
      class: `mg-rich-editor${opts.singleLine ? " mg-rich-single" : ""}`,
      contenteditable: "true",
      role: "textbox",
      "aria-multiline": opts.singleLine ? "false" : "true",
      spellcheck: "true",
      "data-placeholder": opts.placeholder || "",
    });
    const refreshEmpty = () => el.classList.toggle("mg-empty", !el.textContent && !el.querySelector("[data-emoji-id]"));
    const ed = {
      el,
      get() { const { text, entities } = serialize(el); return { text, entities }; },
      set(v) { el.replaceChildren(render(v?.text || "", v?.entities || [])); refreshEmpty(); },
      focus() { el.focus(); },
    };
    const changed = () => { refreshEmpty(); opts.onInput?.(); };
    el.addEventListener("input", changed);
    el.addEventListener("keydown", (e) => {
      if (handleShortcut(ed, e)) { e.preventDefault(); e.stopPropagation(); changed(); return; }
      if (opts.onKeyDown?.(e)) return;
      if (e.key === "Enter" && !e.defaultPrevented) {
        e.preventDefault();
        if (opts.singleLine) return;
        insertLineBreak(el);
        changed();
      }
    });
    el.addEventListener("paste", (e) => { e.preventDefault(); paste(ed, e.clipboardData, plainPaste); plainPaste = false; changed(); });
    el.addEventListener("drop", (e) => {
      if (!e.dataTransfer?.getData("text/plain") && !e.dataTransfer?.getData("text/html")) return; // files: the app takes drops
      e.preventDefault();
      const pos = document.caretRangeFromPoint?.(e.clientX, e.clientY);
      if (pos) { const s = getSelection(); s.removeAllRanges(); s.addRange(pos); }
      paste(ed, e.dataTransfer, false);
      changed();
    });
    el.addEventListener("click", (e) => {
      const a = e.target.closest?.("a[data-k=link]");
      if (!a) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) window.open(a.href, "_blank", "noopener");
    });
    if (opts.value) ed.set(opts.value); else refreshEmpty();
    return ed;
  }

  function insertLineBreak(el) {
    const r = rangeIn(el);
    if (!r) return;
    r.deleteContents();
    const br = h("br");
    r.insertNode(br);
    // At the very end a second <br> is needed for the new line to show.
    if (!br.nextSibling || (br.nextSibling.nodeType === Node.TEXT_NODE && !br.nextSibling.data && !br.nextSibling.nextSibling)) br.after(h("br"));
    const after = document.createRange();
    after.setStartAfter(br);
    after.collapse(true);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(after);
  }

  /** Inserts formatted text at the selection. */
  function insertFormatted(ed, piece) {
    const el = ed.el;
    if (!rangeIn(el)) { el.focus(); placeCaret(el, Infinity); }
    const sel = caretOffset(el) || [0, 0];
    const next = Core.splice(ed.get(), sel[0], sel[1] - sel[0], piece);
    ed.set(next);
    placeCaret(el, sel[0] + piece.text.length);
  }

  function paste(ed, data, plainOnly) {
    if (!data) return;
    const text = data.getData("text/plain") || "";
    const html = data.getData("text/html") || "";
    let piece;
    if (!plainOnly && html && /<(b|strong|i|em|u|s|del|strike|code|pre|a|blockquote|h[1-6])\b|<span[^>]+(font-weight|font-style|text-decoration|tg-spoiler|data-k|data-emoji-id)/i.test(html)) {
      // Parsed, never inserted as HTML: only text and known formatting survive.
      const doc = new DOMParser().parseFromString(html, "text/html");
      const s = serialize(doc.body, false);
      piece = { text: s.text, entities: s.entities };
    } else if (!plainOnly && Core.looksLikeMarkdown(text)) {
      piece = Core.fromMarkdown(text);
    } else {
      piece = { text: text.replace(/\r\n?/g, "\n"), entities: [] };
    }
    if (piece.text) insertFormatted(ed, piece);
  }

  // ---- formatting commands ------------------------------------------------------------

  /** Whole lines around the selection (quotes and code blocks are whole lines). */
  function selectLines(ed) {
    const sel = caretOffset(ed.el);
    if (!sel) return null;
    const { text } = ed.get();
    const a = text.lastIndexOf("\n", sel[0] - 1) + 1;
    let b = text.indexOf("\n", sel[1] > sel[0] && text[sel[1] - 1] === "\n" ? sel[1] - 1 : sel[1]);
    if (b < 0) b = text.length;
    return [a, b];
  }

  /** Toggles an entity kind over a text range (or forces it on with `force`). */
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
      // Code holds no other formatting.
      if (kind === "code" || kind === "pre") entities = entities.filter((e) => e.offset >= b || e.offset + e.length <= a || (BLOCK.has(e.kind) && e.kind !== kind));
      if (BLOCK.has(kind) || kind === "text-url") entities = entities.filter((e) => e.kind !== kind || e.offset >= b || e.offset + e.length <= a);
      entities = [...entities, extra == null ? { kind, offset: a, length: b - a } : { kind, offset: a, length: b - a, extra }];
    }
    ed.set({ text: cur.text, entities: Core.sortEntities(entities) });
    placeCaret(ed.el, a, b);
    return true;
  }

  function apply(ed, what) {
    ed.el.focus();
    const sel = caretOffset(ed.el) || [0, 0];
    const hasSel = sel[1] > sel[0];
    switch (what) {
      case "bold": case "italic": case "underline": case "strike": case "spoiler":
        if (hasSel) toggleKind(ed, what, sel);
        return;
      case "code": {
        if (!hasSel) return;
        if (ed.get().text.slice(sel[0], sel[1]).includes("\n")) { const lines = selectLines(ed); if (lines) toggleKind(ed, "pre", lines, null); }
        else toggleKind(ed, "code", sel);
        return;
      }
      case "pre": {
        const lines = selectLines(ed);
        if (!lines || lines[0] >= lines[1]) return;
        const existing = ed.get().entities.find((e) => e.kind === "pre" && e.offset <= lines[0] && e.offset + e.length >= lines[1]);
        const close = Actions().form("Code block", [["lang", "Language (optional)", { value: existing?.extra || "", placeholder: "e.g. python", max: 32 }]], existing ? "Save" : "Format", (v) => {
          toggleKind(ed, "pre", lines, v.lang.replace(/[^A-Za-z0-9+#\-_.]/g, "").slice(0, 32) || null, true);
          ed.onChange?.();
        }, existing ? [h("button", { class: "mg-btn", text: "Remove code block", onclick: () => { close(); toggleKind(ed, "pre", lines); ed.onChange?.(); } })] : []);
        return;
      }
      case "quote": {
        const lines = selectLines(ed);
        if (!lines || lines[0] >= lines[1]) return;
        const q = ed.get().entities.find((e) => e.kind === "blockquote" && e.offset <= lines[0] && e.offset + e.length >= lines[1]);
        // Like Telegram Desktop: quote -> expandable quote -> plain.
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
        const close = Actions().form(existing ? "Edit link" : "Add link", [["text", "Text", { value: cur.text.slice(range[0], range[1]), max: 4096 }], ["url", "Address", { value: existing?.extra || "", placeholder: "https://…", max: 2048 }]], "Save", (v) => {
          let url = v.url.trim();
          if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
          if (!Core.safeLink(url)) throw new Error("Links must start with https://, http://, tg:// or mailto:");
          const text = v.text || url;
          const next = Core.splice(ed.get(), range[0], range[1] - range[0], { text, entities: [] });
          next.entities = next.entities.filter((e) => !(e.kind === "text-url" && e.offset === range[0]));
          next.entities.push({ kind: "text-url", offset: range[0], length: text.length, extra: url });
          ed.set({ text: next.text, entities: Core.sortEntities(next.entities) });
          placeCaret(ed.el, range[0] + text.length);
          ed.onChange?.();
        }, existing ? [h("button", { class: "mg-btn", text: "Remove link", onclick: () => { close(); toggleKind(ed, "text-url", range); ed.onChange?.(); } })] : []);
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
        ed.set({ text: cur.text, entities: Core.sortEntities(entities) });
        placeCaret(ed.el, a, b);
        return;
      }
      default:
    }
  }

  /** Telegram Desktop's formatting shortcuts. Returns true when handled. */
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

  const editors = new Set();
  const track = (ed) => { editors.add(ed); return ed; };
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
      bar = h("div", { class: "mg-rt-bar", role: "toolbar", "aria-label": "Formatting" }, ...BAR.map(([what, label, title]) => h("button", {
        class: `mg-rt-btn mg-rt-${what}`, text: label, title, "aria-label": title, type: "button",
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
  document.addEventListener("selectionchange", () => requestAnimationFrame(updateBar));
  addEventListener("scroll", () => { if (bar && !bar.hidden) updateBar(); }, true);

  // ---- the composer: an editor mirrored into the textarea ------------------------------

  const ENABLED_KEY = "mg-rich-editor";
  const enabled = () => store.get(ENABLED_KEY, "on") !== "off";
  const valueDesc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  const SENTINEL = "\ue000";

  /** Plain-text offset -> marker offset (approximate next to escapes). */
  function markupOffset(v, off) {
    const moved = v.entities.map((e) => (e.offset >= off ? { ...e, offset: e.offset + 1 } : e.offset + e.length > off ? { ...e, length: e.length + 1 } : e));
    const m = Core.toMarkup(v.text.slice(0, off) + SENTINEL + v.text.slice(off), moved);
    const i = m.indexOf(SENTINEL);
    return i < 0 ? Core.toMarkup(v.text, v.entities).length : i;
  }
  function plainOffset(markup, off) {
    const p = Core.parse(markup.slice(0, off) + SENTINEL + markup.slice(off)).text;
    const i = p.indexOf(SENTINEL);
    return i < 0 ? Core.parse(markup).text.length : i;
  }

  /**
   * Makes a textarea WYSIWYG. The textarea is hidden but keeps the markers,
   * so every existing reader and writer of `.value` keeps working.
   */
  function attach(ta, { forward = true } = {}) {
    if (!ta) return null;
    if (ta.mgRich) return ta.mgRich;
    let syncing = false;
    const ed = track(createEditor({
      placeholder: ta.placeholder,
      onInput: () => push(),
      onKeyDown: (e) => {
        if (!forward || !["Enter", "ArrowUp", "ArrowDown", "Escape", "Tab"].includes(e.key)) return false;
        const popup = $("command-popup");
        const popupOpen = popup && !popup.hidden;
        if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.ctrlKey && !e.metaKey && !popupOpen && (e.key === "ArrowDown" || ed.get().text)) return false;
        if (e.key === "Tab" && !popupOpen) return false;
        // Keys the app handles on the textarea (send, command popup, ↑ to
        // edit your last message, Ctrl+↑/↓ to reply, Esc) go to it first.
        const copy = new KeyboardEvent("keydown", { key: e.key, code: e.code, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, bubbles: true, cancelable: true });
        ta.dispatchEvent(copy);
        if (copy.defaultPrevented) { e.preventDefault(); return true; }
        return false;
      },
    }));
    ed.onChange = () => push();
    if (ta.id) ed.el.id = `${ta.id}-rich`;
    ed.el.setAttribute("aria-label", ta.getAttribute("aria-label") || ta.placeholder || "Message");
    ta.after(ed.el);
    ta.classList.add("mg-rich-source");

    function push() {
      const v = ed.get();
      syncing = true;
      try {
        valueDesc.set.call(ta, Core.toMarkup(v.text, v.entities));
        const sel = caretOffset(ed.el);
        if (sel) ta.selectionStart = ta.selectionEnd = markupOffset(v, sel[1]);
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      } finally { syncing = false; }
    }
    function pull() {
      const markup = valueDesc.get.call(ta);
      const caret = ta.selectionEnd ?? markup.length;
      ed.set(Core.parse(markup));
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
    const obs = new MutationObserver(() => { ed.el.dataset.placeholder = ta.placeholder; ed.el.hidden = ta.hidden; });
    obs.observe(ta, { attributes: true, attributeFilter: ["placeholder", "hidden"] });
    function detach() {
      delete ta.value;
      ta.focus = nativeFocus;
      ta.removeEventListener("input", onTaInput);
      obs.disconnect();
      ta.classList.remove("mg-rich-source");
      ed.el.remove();
      editors.delete(ed);
      delete ta.mgRich;
    }
    ta.mgRich = { ed, detach, push };
    pull();
    return ta.mgRich;
  }

  /** Formatting shortcuts while the field shows markers: wrap the selection. */
  function textareaShortcut(ta, e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || ta.mgRich) return;
    const k = e.key.toLowerCase();
    const m = (e.shiftKey ? { x: "~~", m: "`", p: "||" } : { b: "**", i: "__", u: "++" })[k];
    if (!m || ta.selectionStart === ta.selectionEnd) return;
    e.preventDefault();
    e.stopPropagation();
    const [a, b] = [ta.selectionStart, ta.selectionEnd];
    ta.setRangeText(m + ta.value.slice(a, b) + m, a, b, "select");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function look() {
    const ta = $("composer");
    const ed = ta?.mgRich?.ed.el;
    if (!ed) return;
    // Themes style #composer; the editor takes the same look.
    const cs = getComputedStyle(ta);
    for (const p of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle", "borderColor", "borderRadius", "backgroundColor", "color", "fontFamily", "fontSize", "lineHeight", "maxHeight"]) ed.style[p] = cs[p];
    if (!cs.maxHeight || cs.maxHeight === "none") ed.style.maxHeight = "40vh";
  }

  /** Switches the message field between showing formatting and showing markers. */
  function setEnabled(on) {
    store.set(ENABLED_KEY, on ? "on" : "off");
    const ta = $("composer");
    if (!ta) return;
    if (on && !ta.mgRich) { attach(ta); look(); }
    if (!on && ta.mgRich) ta.mgRich.detach();
    document.body.classList.toggle("mg-rich-on", on);
  }

  function setupComposer() {
    const ta = $("composer");
    if (!ta) return;
    ta.addEventListener("keydown", (e) => textareaShortcut(ta, e));
    if (enabled()) attach(ta);
    document.body.classList.toggle("mg-rich-on", enabled());
    // Keep the phone keyboard up when tapping send (mobile.js does this for the textarea).
    $("send")?.addEventListener("pointerdown", (e) => { if (ta.mgRich && document.activeElement === ta.mgRich.ed.el) e.preventDefault(); });
    look();
    new MutationObserver(look).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    new MutationObserver(look).observe($("mg-user-css") || document.head, { childList: true, characterData: true, subtree: true });
    addEventListener("resize", () => requestAnimationFrame(look));
  }

  // ---- rich messages: viewing -------------------------------------------------------------

  const renderSpan = (span) => {
    const P = window.MelloGram.Parity;
    if (!span) return document.createTextNode("");
    return span.entities?.length && P ? P.renderEntities(span.text, span.entities) : document.createTextNode(span.text || "");
  };
  const fmtSize = (n) => (n == null ? "" : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

  async function pressButton(m, b, row, column) {
    try {
      if (b.kind === "url" && b.value) {
        const ok = Actions()?.isTelegramLink?.(b.value) ? await Actions().openLink(b.value) : false;
        if (!ok && (await UI.confirm("Open this link?", b.value, "Open"))) window.open(b.value, "_blank", "noopener");
      } else if (b.kind === "copy" && b.value) {
        await navigator.clipboard.writeText(b.value);
        UI.toast("Copied to clipboard", "success");
      } else if (b.kind === "user" && b.value) {
        await Actions().openPeer(Number(b.value));
      } else if (b.kind === "callback") {
        const answer = await Bridge.invoke("press_rich_button", { chatId: m.chat_id, messageId: m.id, row, column });
        if (answer && /^https?:\/\//.test(answer)) { if (await UI.confirm("Open this link?", answer, "Open")) window.open(answer, "_blank", "noopener"); }
        else if (answer) UI.toast(answer, "info");
      } else UI.toast("This button only works in Telegram's own apps (mini apps, payments or games).", "info");
    } catch (e) { fail(e); }
  }

  /** An expandable quote, collapsed until clicked (as in Telegram). */
  function bindQuote(q) {
    if (q.dataset.bound) return q;
    q.dataset.bound = "1";
    q.title = "Show more";
    q.addEventListener("click", (e) => {
      if (e.target.closest("a, button, .mg-spoiler:not(.mg-revealed)")) return;
      e.stopPropagation();
      q.classList.toggle("mg-quote-open");
      q.title = q.classList.contains("mg-quote-open") ? "Show less" : "Show more";
    });
    return q;
  }

  /** A rich message body as DOM. `m` (the message) enables buttons and files. */
  function renderRich(doc, m) {
    let buttonRow = 0;
    const blocks = (list) => (list || []).map(block);
    const caption = (c) => (c?.text ? h("div", { class: "mg-rich-caption" }, renderSpan(c)) : null);
    const item = (it) => h("li", { class: it.checkbox ? "mg-rich-task" : "" },
      it.checkbox ? h("span", { class: `mg-rich-check${it.checked ? " mg-checked" : ""}`, role: "img", "aria-label": it.checked ? "done" : "not done", text: it.checked ? "☑" : "☐" }) : null,
      renderSpan(it.text), ...blocks(it.blocks));
    function block(b) {
      switch (b.type) {
        case "paragraph": return h("p", { class: "mg-rich-p" }, renderSpan(b.text));
        case "heading": return h(`h${Math.min(6, Math.max(1, b.level || 1))}`, { class: "mg-rich-h" }, renderSpan(b.text));
        case "pre": {
          const hl = window.MelloGram.highlightCode;
          return h("pre", { class: "mg-pre mg-rich-pre", "data-lang": b.language || "" }, hl ? hl(document.createTextNode(b.text), b.language) : h("code", { text: b.text }));
        }
        case "quote": {
          const q = h("blockquote", { class: `mg-quote${b.collapsed ? " mg-quote-collapsed" : ""}` }, renderSpan(b.text), caption(b.caption));
          return b.collapsed ? bindQuote(q) : q;
        }
        case "list": {
          const items = b.items || [];
          const el = h(b.ordered ? "ol" : "ul", { class: `mg-rich-list${items.length && items.every((i) => i.checkbox) ? " mg-rich-checklist" : ""}` }, ...items.map(item));
          if (b.ordered && b.start != null && b.start !== 1) el.start = b.start;
          return el;
        }
        case "table": return h("div", { class: "mg-rich-table-wrap" }, h("table", { class: `mg-rich-table${b.bordered ? " mg-bordered" : ""}${b.striped ? " mg-striped" : ""}` },
          b.title?.text ? h("caption", {}, renderSpan(b.title)) : null,
          h("tbody", {}, ...(b.rows || []).map((r) => h("tr", {}, ...r.map((c) => {
            const cell = h(c.header ? "th" : "td", { class: c.align ? `mg-align-${c.align}` : "" }, renderSpan(c.text));
            if (c.colspan > 1) cell.colSpan = c.colspan;
            if (c.rowspan > 1) cell.rowSpan = c.rowspan;
            return cell;
          }))))));
        case "buttons": {
          const row = buttonRow++;
          return h("div", { class: `mg-rich-buttons${b.align ? ` mg-align-${b.align}` : ""}` }, ...(b.buttons || []).map((btn, col) => h("button", {
            type: "button",
            class: `mg-btn mg-rich-button${btn.style ? ` mg-style-${btn.style}` : ""}`,
            title: btn.kind === "url" ? btn.value : btn.kind === "copy" ? "Copy" : "",
            onclick: (e) => { e.stopPropagation(); if (m) pressButton(m, btn, row, col); },
          }, btn.kind === "url" ? `${btn.text} ↗` : btn.kind === "copy" ? `${btn.text} ⧉` : btn.text)));
        }
        case "file": return h("div", { class: "mg-rich-file" },
          h("span", { class: "mg-rich-file-icon", text: "📄" }),
          h("div", { class: "mg-rich-file-meta" }, h("b", { text: b.name || "File" }), h("small", { class: "mg-muted", text: [fmtSize(b.size), b.mime].filter(Boolean).join(" · ") }), caption(b.caption)),
          m && b.document_id ? h("button", { type: "button", class: "mg-btn mg-btn-small", text: "Save", onclick: async (e) => {
            e.stopPropagation();
            const btn = e.currentTarget;
            btn.disabled = true; btn.textContent = "Saving…";
            try {
              const r = await Bridge.invoke("save_rich_file", { chatId: m.chat_id, messageId: m.id, documentId: b.document_id, name: b.name || null });
              UI.toast(`Saved to ${r.path}${r.risky ? " — this file type can run code; only open it if you trust the sender." : ""}`, r.risky ? "warning" : "success");
              btn.textContent = "Saved";
            } catch (err) { fail(err); btn.disabled = false; btn.textContent = "Save"; }
          } }) : null);
        case "photo": return h("figure", { class: "mg-rich-photo" }, h("div", { class: "mg-rich-placeholder", text: "🖼 Photo — open in Telegram to view" }), caption(b.caption));
        case "divider": return h("hr", { class: "mg-rich-hr" });
        case "details": {
          const d = h("details", { class: "mg-rich-details" }, h("summary", {}, renderSpan(b.title)), ...blocks(b.blocks));
          d.open = !!b.open;
          return d;
        }
        case "math": return h("code", { class: "mg-rich-math", text: b.source });
        case "media": return h("figure", { class: "mg-rich-photo" }, h("div", { class: "mg-rich-placeholder", text: `▶ ${b.kind || "Media"} — open in Telegram to view` }), caption(b.caption));
        default: return h("p", { class: "mg-muted mg-rich-unsupported", text: "This part of the message isn't supported in MelloGram yet." });
      }
    }
    return h("div", { class: `mg-rich${doc.rtl ? " mg-rtl" : ""}`, dir: doc.rtl ? "rtl" : null }, ...blocks(doc.blocks));
  }

  Hooks.messageRender.add((m, el) => {
    if (m.rich && !m.classes?.includes("mg-e2e")) {
      el.querySelector(".mg-text")?.replaceChildren(renderRich(m.rich, m));
      el.classList.add("mg-rich-message");
    }
    for (const q of el.querySelectorAll(".mg-text blockquote.mg-quote-collapsed")) bindQuote(q);
  });

  // ---- rich messages: the editor ----------------------------------------------------------

  const TYPES = [
    ["paragraph", "Paragraph"], ["heading", "Heading"], ["list", "List"], ["table", "Table"], ["quote", "Quote"],
    ["pre", "Code block"], ["buttons", "Buttons"], ["file", "File"], ["details", "Collapsible section"], ["divider", "Divider"],
  ];
  const typeName = (t) => TYPES.find(([x]) => x === t)?.[1] || t;
  const emptySpan = () => ({ text: "", entities: [] });
  const cell = (header) => ({ text: emptySpan(), header, align: "", colspan: 1, rowspan: 1 });
  const newBlock = (type) => ({
    paragraph: () => ({ type, text: emptySpan() }),
    heading: () => ({ type, level: 2, text: emptySpan() }),
    list: () => ({ type, ordered: false, items: [{ text: emptySpan(), checkbox: false, checked: false, blocks: [] }] }),
    table: () => ({ type, bordered: true, striped: false, rows: [[cell(true), cell(true)], [cell(false), cell(false)]] }),
    quote: () => ({ type, text: emptySpan(), collapsed: false }),
    pre: () => ({ type, language: "", text: "" }),
    buttons: () => ({ type, align: "", buttons: [{ text: "", kind: "url", value: "", style: "" }] }),
    file: () => ({ type, document_id: "", name: null, size: null, caption: null, upload: null }),
    details: () => ({ type, title: emptySpan(), open: false, blocks: [{ type: "paragraph", text: emptySpan() }] }),
    divider: () => ({ type }),
  }[type])();

  /** Nested list items <-> a flat list with indent levels, for editing. */
  function flattenItems(items, level = 0, out = []) {
    for (const it of items || []) {
      out.push({ text: it.text, checkbox: it.checkbox, checked: it.checked, level, extra: (it.blocks || []).filter((b) => b.type !== "list") });
      for (const sub of (it.blocks || []).filter((b) => b.type === "list")) flattenItems(sub.items, level + 1, out);
    }
    return out;
  }
  function nestItems(flat, ordered) {
    const top = [];
    const stack = []; // [{ level, item }]
    for (const f of flat) {
      const maxLevel = stack.length ? stack[stack.length - 1].level + 1 : 0;
      const level = Math.max(0, Math.min(f.level, maxLevel, 3));
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      const item = { text: f.text, checkbox: !!f.checkbox, checked: !!f.checked, blocks: [...(f.extra || [])] };
      if (!stack.length) top.push(item);
      else {
        const parent = stack[stack.length - 1].item;
        let sub = parent.blocks.find((b) => b.type === "list");
        if (!sub) { sub = { type: "list", ordered, items: [] }; parent.blocks.push(sub); }
        sub.items.push(item);
      }
      stack.push({ level, item });
    }
    return top;
  }

  const CHUNK = 512 * 1024;
  const b64 = (buf) => { const bytes = new Uint8Array(buf); let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
  async function stageFile(file, progress) {
    const id = await Bridge.invoke("begin_upload", { name: file.name, size: file.size });
    try {
      for (let at = 0; at < file.size; at += CHUNK) {
        await Bridge.invoke("upload_chunk", { id, data: b64(await file.slice(at, at + CHUNK).arrayBuffer()) });
        progress?.(Math.min(100, Math.round(((at + CHUNK) / file.size) * 100)));
      }
      return await Bridge.invoke("finish_upload", { id });
    } catch (e) {
      Bridge.invoke("cancel_upload", { id }).catch(() => {});
      throw e;
    }
  }

  /** The rich message editor. `opts`: { chat, doc, editing: message, replyTo, onSent }. */
  function openEditor(opts = {}) {
    const chat = opts.chat || App().currentChat();
    if (!chat) { UI.toast("Open a chat first", "info"); return; }
    const doc = structuredClone(opts.doc || { blocks: [{ type: "paragraph", text: emptySpan() }] });
    const list = h("div", { class: "mg-rich-blocks" });
    const preview = h("div", { class: "mg-rich-preview", hidden: true });
    const status = h("p", { class: "mg-hint", role: "status" });
    const staged = new Set();
    const discard = (p) => { staged.delete(p); Bridge.invoke("discard_staged", { path: p }).catch(() => {}); };

    const spanEditor = (get, set, o = {}) => {
      const ed = track(createEditor({ placeholder: o.placeholder || "Text", singleLine: o.singleLine, value: get(), onInput: () => set(ed.get()) }));
      ed.onChange = () => set(ed.get());
      return ed.el;
    };
    const field = (label, el) => h("label", { class: "mg-rich-field" }, h("span", { text: label }), el);
    const iconBtn = (text, title, onclick) => h("button", { type: "button", class: "mg-icon-btn", text, title, "aria-label": title, onclick });
    const smallBtn = (text, onclick) => h("button", { type: "button", class: "mg-btn mg-btn-small", text, onclick });
    const check = (label, value, onchange) => h("label", { class: "mg-check" }, h("input", { type: "checkbox", checked: !!value, onchange: (e) => onchange(e.target.checked) }), ` ${label}`);

    function blockBody(b) {
      switch (b.type) {
        case "paragraph": return spanEditor(() => b.text, (v) => { b.text = v; }, { placeholder: "Paragraph" });
        case "heading": return h("div", { class: "mg-rich-row" },
          h("select", { "aria-label": "Heading level", onchange: (e) => { b.level = Number(e.target.value); } }, ...[1, 2, 3, 4].map((n) => h("option", { value: n, text: `H${n}`, selected: b.level === n }))),
          spanEditor(() => b.text, (v) => { b.text = v; }, { placeholder: "Heading", singleLine: true }));
        case "list": {
          const flat = flattenItems(b.items);
          const style = () => (flat.length && flat.every((x) => x.checkbox) ? "check" : b.ordered ? "numbered" : "bulleted");
          const box = h("div", { class: "mg-rich-items" });
          const commit = () => { b.items = nestItems(flat, b.ordered); };
          const paint = () => box.replaceChildren(...flat.map((f, k) => {
            const row = h("div", { class: "mg-rich-item" },
              f.checkbox ? h("input", { type: "checkbox", checked: !!f.checked, "aria-label": "Done", onchange: (e) => { f.checked = e.target.checked; commit(); } }) : h("span", { class: "mg-rich-bullet", text: b.ordered ? `${k + 1}.` : "•" }),
              spanEditor(() => f.text, (v) => { f.text = v; commit(); }, { placeholder: "List item", singleLine: true }),
              iconBtn("⇤", "Outdent", () => { f.level = Math.max(0, f.level - 1); commit(); paint(); }),
              iconBtn("⇥", "Indent", () => { f.level = Math.min(3, f.level + 1, k ? flat[k - 1].level + 1 : 0); commit(); paint(); }),
              iconBtn("✕", "Remove item", () => { flat.splice(k, 1); if (!flat.length) flat.push({ text: emptySpan(), checkbox: false, checked: false, level: 0, extra: [] }); commit(); paint(); }));
            row.style.setProperty("--level", f.level);
            return row;
          }));
          const kind = h("select", { "aria-label": "List style", onchange: (e) => {
            b.ordered = e.target.value === "numbered";
            flat.forEach((f) => { f.checkbox = e.target.value === "check"; if (!f.checkbox) f.checked = false; });
            commit(); paint();
          } }, ...[["bulleted", "• Bulleted"], ["numbered", "1. Numbered"], ["check", "☑ Checklist"]].map(([v, t]) => h("option", { value: v, text: t, selected: style() === v })));
          paint();
          return h("div", {}, kind, box, smallBtn("+ Item", () => {
            const last = flat[flat.length - 1];
            flat.push({ text: emptySpan(), checkbox: !!last?.checkbox, checked: false, level: last?.level || 0, extra: [] });
            commit(); paint();
            box.lastElementChild?.querySelector(".mg-rich-editor")?.focus();
          }));
        }
        case "table": {
          const grid = h("div", { class: "mg-rich-grid" });
          const paint = () => {
            grid.style.setProperty("--cols", Math.max(...b.rows.map((r) => r.length)));
            grid.replaceChildren(...b.rows.flatMap((r, ri) => r.map((c, ci) => h("div", { class: `mg-rich-cell${c.header ? " mg-header" : ""}` },
              spanEditor(() => c.text, (v) => { c.text = v; }, { placeholder: c.header ? "Header" : "Cell", singleLine: true }),
              h("select", { class: "mg-rich-align", "aria-label": `Alignment of row ${ri + 1}, column ${ci + 1}`, onchange: (e) => { c.align = e.target.value; } },
                ...[["", "⇤"], ["center", "↔"], ["right", "⇥"]].map(([v, t]) => h("option", { value: v, text: t, selected: c.align === v })))))));
          };
          paint();
          return h("div", {}, grid, h("div", { class: "mg-toolbar mg-rich-table-tools" },
            smallBtn("+ Row", () => { if (b.rows.length < 100) { b.rows.push(b.rows[0].map(() => cell(false))); paint(); } }),
            smallBtn("+ Column", () => { if (b.rows[0].length < 20) { b.rows.forEach((r) => r.push(cell(!!r[0]?.header))); paint(); } }),
            smallBtn("− Row", () => { if (b.rows.length > 1) { b.rows.pop(); paint(); } }),
            smallBtn("− Column", () => { if (b.rows[0].length > 1) { b.rows.forEach((r) => r.pop()); paint(); } }),
            check("Header row", b.rows[0]?.[0]?.header, (v) => { b.rows[0].forEach((c) => { c.header = v; }); paint(); }),
            check("Borders", b.bordered, (v) => { b.bordered = v; }),
            check("Stripes", b.striped, (v) => { b.striped = v; })));
        }
        case "quote": return h("div", {}, spanEditor(() => b.text, (v) => { b.text = v; }, { placeholder: "Quote" }),
          check("Expandable (shows the first lines until tapped)", b.collapsed, (v) => { b.collapsed = v; }));
        case "pre": return h("div", {},
          field("Language", h("input", { value: b.language || "", maxLength: 32, placeholder: "e.g. python", oninput: (e) => { b.language = e.target.value.replace(/[^A-Za-z0-9+#\-_.]/g, ""); } })),
          h("textarea", { class: "mg-rich-code", rows: 5, spellcheck: false, value: b.text, placeholder: "Code", oninput: (e) => { b.text = e.target.value; } }));
        case "buttons": {
          const box = h("div", { class: "mg-rich-btn-list" });
          const paint = () => box.replaceChildren(...b.buttons.map((btn, k) => h("div", { class: "mg-rich-row mg-rich-btn-row" },
            h("input", { value: btn.text, maxLength: 64, placeholder: "Label", "aria-label": "Button label", oninput: (e) => { btn.text = e.target.value; } }),
            h("select", { "aria-label": "Button action", onchange: (e) => { btn.kind = e.target.value; paint(); } }, h("option", { value: "url", text: "Opens link", selected: btn.kind === "url" }), h("option", { value: "copy", text: "Copies text", selected: btn.kind === "copy" })),
            h("input", { value: btn.value || "", maxLength: btn.kind === "url" ? 2048 : 256, placeholder: btn.kind === "url" ? "https://…" : "Text to copy", "aria-label": "Button value", oninput: (e) => { btn.value = e.target.value; } }),
            h("select", { "aria-label": "Button style", onchange: (e) => { btn.style = e.target.value; } }, ...[["", "Default"], ["primary", "Primary"], ["success", "Green"], ["danger", "Red"], ["link", "Link"]].map(([v, t]) => h("option", { value: v, text: t, selected: btn.style === v }))),
            iconBtn("✕", "Remove button", () => { b.buttons.splice(k, 1); if (!b.buttons.length) b.buttons.push({ text: "", kind: "url", value: "", style: "" }); paint(); }))));
          paint();
          return h("div", {}, box, h("div", { class: "mg-toolbar" },
            smallBtn("+ Button", () => { if (b.buttons.length < 12) { b.buttons.push({ text: "", kind: "url", value: "", style: "" }); paint(); } }),
            field("Align", h("select", { onchange: (e) => { b.align = e.target.value; } }, ...[["", "Stretch"], ["left", "Left"], ["center", "Center"], ["right", "Right"]].map(([v, t]) => h("option", { value: v, text: t, selected: b.align === v }))))));
        }
        case "file": {
          const info = h("span", { class: "mg-muted", text: b.name ? `${b.name}${b.size ? ` · ${fmtSize(b.size)}` : ""}` : "No file chosen" });
          const input = h("input", { type: "file", hidden: true, onchange: async () => {
            const f = input.files[0];
            input.value = "";
            if (!f) return;
            try {
              info.textContent = `${f.name} · uploading 0%`;
              const done = await stageFile(f, (p) => { info.textContent = `${f.name} · uploading ${p}%`; });
              if (b.upload) discard(b.upload);
              Object.assign(b, { upload: done.path, name: done.name, size: done.bytes, document_id: "" });
              staged.add(done.path);
              info.textContent = `${done.name} · ${fmtSize(done.bytes)}`;
            } catch (e) { info.textContent = "No file chosen"; fail(e); }
          } });
          return h("div", {}, h("div", { class: "mg-rich-row" }, smallBtn("Choose file…", () => input.click()), info, input),
            spanEditor(() => b.caption || emptySpan(), (v) => { b.caption = v.text ? v : null; }, { placeholder: "Caption (optional)", singleLine: true }));
        }
        case "details": {
          if (!b.blocks?.length || b.blocks[0].type !== "paragraph") b.blocks = [{ type: "paragraph", text: emptySpan() }, ...(b.blocks || [])];
          return h("div", {}, spanEditor(() => b.title, (v) => { b.title = v; }, { placeholder: "Section title", singleLine: true }),
            spanEditor(() => b.blocks[0].text, (v) => { b.blocks[0].text = v; }, { placeholder: "Hidden until opened" }),
            check("Open by default", b.open, (v) => { b.open = v; }));
        }
        case "divider": return h("hr", { class: "mg-rich-hr" });
        case "photo": return h("p", { class: "mg-muted", text: "Photo (kept as it is)" });
        default: return h("p", { class: "mg-muted", text: "This block can't be edited in MelloGram and is left out when you save." });
      }
    }

    function paint() {
      list.replaceChildren(...doc.blocks.map((b, i) => h("section", { class: `mg-rich-block mg-rich-block-${b.type}`, "aria-label": typeName(b.type) },
        h("div", { class: "mg-rich-block-head" },
          h("span", { class: "mg-rich-block-type", text: typeName(b.type) }),
          iconBtn("↑", "Move up", () => { if (i) { [doc.blocks[i - 1], doc.blocks[i]] = [doc.blocks[i], doc.blocks[i - 1]]; paint(); } }),
          iconBtn("↓", "Move down", () => { if (i < doc.blocks.length - 1) { [doc.blocks[i + 1], doc.blocks[i]] = [doc.blocks[i], doc.blocks[i + 1]]; paint(); } }),
          iconBtn("✕", "Remove block", () => { const [gone] = doc.blocks.splice(i, 1); if (gone?.upload) discard(gone.upload); paint(); })),
        blockBody(b))));
    }

    const adder = h("div", { class: "mg-rich-adder" }, h("span", { class: "mg-muted", text: "Add:" }), ...TYPES.map(([t, label]) => smallBtn(label, () => {
      if (doc.blocks.length >= 300) return;
      doc.blocks.push(newBlock(t));
      paint();
      list.lastElementChild?.scrollIntoView({ block: "nearest" });
      list.lastElementChild?.querySelector(".mg-rich-editor, input, textarea")?.focus();
    })));

    /** The document as it will be sent: empty blocks and items dropped. */
    function finished() {
      const clean = (blocks) => blocks.map((b) => {
        const c = structuredClone(b);
        if (c.type === "list") c.items = c.items.filter((it) => it.text.text.trim() || it.blocks?.length).map((it) => ({ ...it, blocks: clean(it.blocks || []) }));
        if (c.type === "details") c.blocks = clean(c.blocks || []);
        if (c.type === "buttons") c.buttons = c.buttons.filter((x) => x.text.trim() || (x.value || "").trim()).map((x) => {
          const v = (x.value || "").trim();
          return { ...x, text: x.text.trim(), value: x.kind === "url" && v && !/^[a-z][a-z0-9+.-]*:/i.test(v) ? `https://${v}` : v };
        });
        return c;
      }).filter((c) => {
        if (["paragraph", "heading", "quote"].includes(c.type)) return c.text.text.trim();
        if (c.type === "pre") return c.text.trim();
        if (c.type === "list") return c.items.length;
        if (c.type === "buttons") return c.buttons.length;
        if (c.type === "file") return c.upload || c.document_id;
        if (c.type === "table") return c.rows.some((r) => r.some((x) => x.text.text.trim()));
        if (c.type === "details") return c.title.text.trim() || c.blocks.length;
        return !["media", "unsupported"].includes(c.type);
      });
      return { blocks: clean(doc.blocks), rtl: !!doc.rtl };
    }

    function problem(d) {
      if (!d.blocks.length) return "Write something first.";
      for (const b of d.blocks) {
        if (b.type !== "buttons") continue;
        for (const x of b.buttons) {
          if (!x.text) return "Every button needs a label.";
          if (x.kind === "url" && !/^(https?|tg):\/\//i.test(x.value)) return `“${x.text}” needs an https:// or tg:// address.`;
          if (x.kind === "copy" && !x.value) return `“${x.text}” needs text to copy.`;
        }
      }
      return null;
    }

    const previewBtn = h("button", { type: "button", class: "mg-btn", text: "Preview", onclick: () => {
      const showing = !preview.hidden;
      preview.hidden = showing;
      list.hidden = !showing;
      adder.hidden = !showing;
      previewBtn.textContent = showing ? "Preview" : "Edit";
      if (!showing) preview.replaceChildren(h("div", { class: "mg-message mg-out" }, h("div", { class: "mg-text" }, renderRich(finished(), null))));
    } });
    const sendBtn = h("button", { type: "button", class: "mg-btn mg-primary", text: opts.editing ? "Save" : "Send", onclick: async () => {
      const d = finished();
      const p = problem(d);
      if (p) { status.textContent = p; return; }
      sendBtn.disabled = true;
      status.textContent = opts.editing ? "Saving…" : staged.size ? "Uploading and sending…" : "Sending…";
      try {
        if (opts.editing) await Bridge.invoke("edit_rich_message", { chatId: chat.id, id: opts.editing.id, doc: d });
        else {
          const m = await Bridge.invoke("send_rich_message", { chatId: chat.id, doc: d, replyTo: opts.replyTo ?? null, silent: !!Hooks.composerFlags.silent });
          if (m) App().addMessage(m);
          opts.onSent?.();
        }
        staged.clear(); // the backend removed the staged files
        closeModal();
      } catch (e) { status.textContent = String(e?.message || e); }
      sendBtn.disabled = false;
    } });
    const closeModal = UI.modal(opts.editing ? "Edit rich message" : "Rich message", [
      h("p", { class: "mg-hint", text: "Headings, lists, tables, buttons and files. Select text in any field to format it." }),
      list, preview, adder, status,
      h("div", { class: "mg-toolbar mg-rich-actions" }, check("Right-to-left", doc.rtl, (v) => { doc.rtl = v; }), h("span", { class: "mg-spacer" }), previewBtn, sendBtn),
    ]);
    const card = list.closest(".mg-modal");
    card?.classList.add("mg-rich-modal");
    // However it closes (✕, Esc, backdrop), unsent uploads are thrown away.
    const watch = new MutationObserver(() => { if (!card?.isConnected) { watch.disconnect(); [...staged].forEach(discard); } });
    watch.observe(document.body, { childList: true });
    paint();
    list.querySelector(".mg-rich-editor")?.focus();
  }

  function editRich(m) {
    const chat = App().currentChat();
    if (chat && m.rich) openEditor({ chat, doc: m.rich, editing: m });
  }

  /** ¶: start a rich message from what is in the message field. */
  function composeFromField() {
    const ta = $("composer");
    const v = Core.parse(ta?.value || "");
    let at = 0;
    const blocks = v.text ? v.text.split(/\n{2,}/).map((para) => {
      const start = v.text.indexOf(para, at);
      at = start + para.length;
      const entities = v.entities.filter((e) => e.offset >= start && e.offset + e.length <= start + para.length && e.kind !== "blockquote" && e.kind !== "pre").map((e) => ({ ...e, offset: e.offset - start }));
      return { type: "paragraph", text: { text: para, entities } };
    }) : [{ type: "paragraph", text: emptySpan() }];
    const replyTo = App().replyTarget?.()?.id ?? null;
    openEditor({ doc: { blocks }, replyTo, onSent: () => { if (ta) { ta.value = ""; ta.dispatchEvent(new Event("input")); } if (replyTo != null) $("reply-cancel")?.click(); } });
  }

  // ---- wiring ------------------------------------------------------------------------------

  setupComposer();
  $("composer-buttons")?.append(h("button", {
    class: "mg-icon-btn mg-rich-open", id: "rich-message", type: "button", text: "¶",
    title: "Rich message: headings, lists, tables, buttons, files (right-click: formatting display)", "aria-label": "Rich message",
    onclick: composeFromField,
    oncontextmenu: (e) => {
      e.preventDefault();
      UI.contextMenu(e.clientX, e.clientY, [
        { label: enabled() ? "Show formatting markers instead" : "Show formatting as you type", onClick: () => setEnabled(!enabled()) },
        { label: "New rich message", onClick: composeFromField },
      ]);
    },
  }));
  Hooks.messageActions.set("rich-edit", { label: "Edit rich message", when: (m) => m.rich && m.outgoing && !m.deleted, onClick: (m) => editRich(m) });
  Hooks.messageActions.set("rich-copy-formatted", { label: "Copy with formatting", when: (m) => m.entities?.length && !m.rich, onClick: (m) => navigator.clipboard.writeText(Core.toMarkup(m.text, m.entities)).then(() => UI.toast("Copied with formatting markers", "success"), fail) });

  window.MelloGram.RichText = { attach, createEditor, render, serialize, renderRich, openEditor, editRich, setEnabled, enabled, apply };
})();
