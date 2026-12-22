// The shared formatting model (richtext-core.js) on Telegram's wire types,
// for the web client. DOM-free; test/rich-format.test.js covers it.
//
//   • composer markers <-> TL MessageEntity (parseFormatting / toMarkup), so the
//     web composer reads the same markers as the desktop app: **bold**
//     __italic__ ++underline++ ~~strike~~ ||spoiler|| `code` ```pre``` [link](url)
//     "> " quotes (">^ " expandable) and custom emoji
//   • rich messages (layer 233+): RichText <-> text + entities, and PageBlock
//     <-> the editor's block model, ported from MelloGram's own
//     crates/mellogram-telegram/src/richtext.rs (same rules and limits)
import { parse, toMarkup as coreMarkup, safeLink, sortEntities } from "./richtext-core.js";

const MAX_NEST = 16;
const utf16 = (s) => s.length;

// ---- core entities <-> TL MessageEntity -----------------------------------------------------

/** Core entities -> TL entities for sending. `long(id)` turns a decimal id into
 *  the client's Long (custom emoji); without it custom emoji are dropped. */
export function coreToTl(entities, long = LONG) {
  const out = [];
  for (const e of entities || []) {
    const base = { offset: e.offset, length: e.length };
    switch (e.kind) {
      case "bold": out.push({ _: "messageEntityBold", ...base }); break;
      case "italic": out.push({ _: "messageEntityItalic", ...base }); break;
      case "underline": out.push({ _: "messageEntityUnderline", ...base }); break;
      case "strike": out.push({ _: "messageEntityStrike", ...base }); break;
      case "spoiler": out.push({ _: "messageEntitySpoiler", ...base }); break;
      case "code": out.push({ _: "messageEntityCode", ...base }); break;
      case "pre": out.push({ _: "messageEntityPre", ...base, language: e.extra || "" }); break;
      case "text-url": if (safeLink(e.extra || "")) out.push({ _: "messageEntityTextUrl", ...base, url: e.extra }); break;
      case "blockquote": out.push({ _: "messageEntityBlockquote", ...base, ...(e.extra === "collapsed" ? { collapsed: true } : {}) }); break;
      case "custom-emoji": if (long && /^\d{1,20}$/.test(e.extra || "")) out.push({ _: "messageEntityCustomEmoji", ...base, documentId: long(e.extra) }); break;
      default: break; // auto entities (urls, mentions…) are found by Telegram itself
    }
  }
  return out;
}

const TL_KIND = {
  messageEntityBold: "bold", messageEntityItalic: "italic", messageEntityUnderline: "underline", messageEntityStrike: "strike",
  messageEntitySpoiler: "spoiler", messageEntityCode: "code", messageEntityPre: "pre", messageEntityTextUrl: "text-url",
  messageEntityUrl: "url", messageEntityMention: "mention", messageEntityMentionName: "mention-name", messageEntityHashtag: "hashtag",
  messageEntityCashtag: "cashtag", messageEntityBotCommand: "bot-command", messageEntityEmail: "email", messageEntityPhone: "phone",
  messageEntityBlockquote: "blockquote", messageEntityCustomEmoji: "custom-emoji",
};

/** Raw TL entities -> core entities. */
export function tlToCore(entities) {
  const out = [];
  for (const e of entities || []) {
    const kind = TL_KIND[e?._];
    if (!kind || !(e.length > 0)) continue;
    const extra = kind === "pre" ? (e.language || null)
      : kind === "text-url" ? e.url
        : kind === "blockquote" ? (e.collapsed ? "collapsed" : null)
          : kind === "custom-emoji" ? String(e.documentId)
            : kind === "mention-name" ? String(e.userId) : null;
    out.push(extra == null ? { kind, offset: e.offset, length: e.length } : { kind, offset: e.offset, length: e.length, extra });
  }
  return sortEntities(out);
}

const RENDER_KIND = { strike: "strikethrough", "text-url": "text_link", "mention-name": "text_mention", "bot-command": "bot_command", "custom-emoji": "emoji" };

/** Core entities in the shape message-tools' renderEntities draws (mtcute's). */
export function coreToRender(entities) {
  return (entities || []).map((e) => ({
    kind: RENDER_KIND[e.kind] || e.kind,
    offset: e.offset,
    length: e.length,
    params: e.kind === "text-url" ? { url: e.extra } : e.kind === "pre" ? { language: e.extra || "" } : undefined,
  }));
}

/** Composer markers -> { text, entities: TL }, the same markers as the desktop app. */
export function parseFormatting(input, long = LONG) {
  const { text, entities } = parse(String(input ?? ""));
  return { text, entities: coreToTl(entities, long) };
}

/** Text + raw TL entities -> composer markers that parse back unchanged. */
export function toMarkup(text, entities) {
  return coreMarkup(text, tlToCore(entities));
}

// ---- RichText -> text + entities -------------------------------------------------------

/** Telegram RichText -> { text, entities } (core kinds). */
export function spanFromTl(rt) {
  const st = { text: "", entities: [] };
  flatten(rt, st, 0);
  return { text: st.text, entities: mergeTouching(st.entities) };
}

/** Joins same-kind entities that touch (RichText cuts them at every edge). */
function mergeTouching(list) {
  const out = [];
  for (const e of [...list].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || String(a.extra ?? "").localeCompare(String(b.extra ?? "")) || a.offset - b.offset)) {
    const prev = out[out.length - 1];
    if (prev && prev.kind === e.kind && prev.extra === e.extra && e.kind !== "custom-emoji" && prev.offset + prev.length >= e.offset) prev.length = Math.max(prev.length, e.offset + e.length - prev.offset);
    else out.push({ ...e });
  }
  return sortEntities(out);
}

function flatten(rt, st, depth) {
  if (!rt || depth > MAX_NEST) return;
  const wrap = (inner, kind, extra) => {
    const start = utf16(st.text);
    flatten(inner, st, depth + 1);
    const end = utf16(st.text);
    if (kind && end > start) st.entities.push(extra == null ? { kind, offset: start, length: end - start } : { kind, offset: start, length: end - start, extra });
  };
  switch (rt._) {
    case "textEmpty": return;
    case "textPlain": st.text += rt.text || ""; return;
    case "textBold": return wrap(rt.text, "bold");
    case "textItalic": return wrap(rt.text, "italic");
    case "textUnderline": return wrap(rt.text, "underline");
    case "textStrike": return wrap(rt.text, "strike");
    case "textSpoiler": return wrap(rt.text, "spoiler");
    case "textFixed": return wrap(rt.text, "code");
    case "textUrl": { const ok = safeLink(rt.url || ""); return wrap(rt.text, ok ? "text-url" : null, ok ? rt.url : null); }
    case "textEmail": return wrap(rt.text, "text-url", `mailto:${rt.email}`);
    case "textPhone": return wrap(rt.text, "phone");
    case "textConcat": for (const part of (rt.texts || []).slice(0, 5000)) flatten(part, st, depth + 1); return;
    case "textImage": st.text += "🖼"; return;
    case "textMath": {
      const start = utf16(st.text);
      st.text += rt.source || "";
      if (utf16(st.text) > start) st.entities.push({ kind: "code", offset: start, length: utf16(st.text) - start });
      return;
    }
    case "textCustomEmoji": {
      const start = utf16(st.text);
      st.text += rt.alt || "🙂";
      st.entities.push({ kind: "custom-emoji", offset: start, length: utf16(st.text) - start, extra: String(rt.documentId) });
      return;
    }
    case "textMention": return wrap(rt.text, "mention");
    case "textHashtag": return wrap(rt.text, "hashtag");
    case "textBotCommand": return wrap(rt.text, "bot-command");
    case "textCashtag": return wrap(rt.text, "cashtag");
    case "textAutoUrl": return wrap(rt.text, "url");
    case "textAutoEmail": return wrap(rt.text, "email");
    case "textAutoPhone": return wrap(rt.text, "phone");
    case "textMentionName": return wrap(rt.text, "mention-name", String(rt.userId));
    case "textButton": {
      const url = rt.type?._ === "inlineButtonTypeUrl" && safeLink(rt.type.url || "") ? rt.type.url : null;
      return wrap(rt.text, url ? "text-url" : null, url);
    }
    default:
      // subscript, superscript, marked, anchor, bank card, date, diff, TON address…: their text only
      if (rt.text) wrap(rt.text, null);
  }
}

// ---- text + entities -> RichText -------------------------------------------------------

const plain = (s) => (s ? { _: "textPlain", text: s } : { _: "textEmpty" });

/** { text, entities } (core kinds) -> Telegram RichText. Cut at every entity
 *  edge; each piece is wrapped in the entities covering it, outermost last. */
export function spanToTl(span, long = LONG) {
  const text = span?.text || "";
  const n = utf16(text);
  const ents = (span?.entities || []).filter((e) => e.length > 0 && e.offset < n);
  if (!ents.length) return plain(text);
  const cuts = [...new Set([0, n, ...ents.flatMap((e) => [e.offset, Math.min(n, e.offset + e.length)])])].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const [a, b] = [cuts[i], cuts[i + 1]];
    const piece = text.slice(a, b);
    if (!piece) continue;
    const active = ents.filter((e) => e.offset <= a && e.offset + e.length >= b).sort((x, y) => x.length - y.length);
    const emoji = active.find((e) => e.kind === "custom-emoji" && /^\d{1,20}$/.test(e.extra || ""));
    let node = emoji && long ? { _: "textCustomEmoji", documentId: long(emoji.extra), alt: piece } : plain(piece);
    for (const e of active) {
      switch (e.kind) {
        case "bold": node = { _: "textBold", text: node }; break;
        case "italic": node = { _: "textItalic", text: node }; break;
        case "underline": node = { _: "textUnderline", text: node }; break;
        case "strike": node = { _: "textStrike", text: node }; break;
        case "spoiler": node = { _: "textSpoiler", text: node }; break;
        case "code": case "pre": node = { _: "textFixed", text: node }; break;
        case "text-url": if (safeLink(e.extra || "")) node = { _: "textUrl", text: node, url: e.extra, webpageId: ZERO }; break;
        case "url": node = { _: "textAutoUrl", text: node }; break;
        case "email": node = { _: "textAutoEmail", text: node }; break;
        case "phone": node = { _: "textAutoPhone", text: node }; break;
        case "mention": node = { _: "textMention", text: node }; break;
        case "hashtag": node = { _: "textHashtag", text: node }; break;
        case "cashtag": node = { _: "textCashtag", text: node }; break;
        case "bot-command": node = { _: "textBotCommand", text: node }; break;
        default: break;
      }
    }
    parts.push(node);
  }
  return parts.length === 0 ? { _: "textEmpty" } : parts.length === 1 ? parts[0] : { _: "textConcat", texts: parts };
}

// The client's 64-bit integers: webpage_id zero for textUrl, and custom emoji
// ids. Set once by the client (mtcute's Long); plain numbers in tests.
let ZERO = 0;
let LONG = null;
export function useLong(fromString, zero) { LONG = fromString || null; ZERO = zero ?? 0; }

// ---- PageBlock -> editor blocks -------------------------------------------------------

const span = (rt) => spanFromTl(rt);
const optSpan = (rt) => { const s = rt ? spanFromTl(rt) : null; return s && s.text.trim() ? s : null; };
const captionOf = (c) => {
  if (!c) return null;
  const t = spanFromTl(c.text);
  const credit = c.credit ? spanFromTl(c.credit).text : "";
  if (credit.trim()) t.text = t.text ? `${t.text} — ${credit}` : credit;
  return t.text.trim() ? t : null;
};

function buttonFromTl(b) {
  const t = b.type || {};
  const [kind, value] = t._ === "inlineButtonTypeUrl" || t._ === "inlineButtonTypeUrlAuth" ? ["url", t.url]
    : t._ === "inlineButtonTypeWebView" ? ["web-app", t.url]
      : t._ === "inlineButtonTypeCallback" ? ["callback", null]
        : t._ === "inlineButtonTypeUserProfile" ? ["user", String(t.userId)]
          : t._ === "inlineButtonTypeCopy" ? ["copy", t.copyText] : ["unsupported", null];
  const s = b.style || {};
  const style = s.bgPrimary ? "primary" : s.bgDanger ? "danger" : s.bgSuccess ? "success" : s.link ? "link" : "";
  return { text: spanFromTl(b.text).text, kind, value, style };
}

function itemWithBlocks(checkbox, checked, blocks) {
  if (blocks[0]?.type === "paragraph") return { text: blocks[0].text, checkbox, checked, blocks: blocks.slice(1) };
  return { text: { text: "", entities: [] }, checkbox, checked, blocks };
}

/** One PageBlock -> an editor block, or null to leave it out. */
export function blockFromTl(b, files, depth = 0) {
  if (!b || depth > MAX_NEST) return null;
  const nested = (list) => blocksFromTl(list, files, depth + 1);
  const heading = (level, t) => ({ type: "heading", level, text: span(t) });
  const media = (kind, caption) => ({ type: "media", kind, caption: captionOf(caption) });
  switch (b._) {
    case "pageBlockUnsupported": return { type: "unsupported", kind: "unsupported" };
    case "pageBlockTitle": case "pageBlockHeading1": return heading(1, b.text);
    case "pageBlockHeader": case "pageBlockHeading2": return heading(2, b.text);
    case "pageBlockSubtitle": case "pageBlockSubheader": case "pageBlockHeading3": return heading(3, b.text);
    case "pageBlockHeading4": return heading(4, b.text);
    case "pageBlockHeading5": return heading(5, b.text);
    case "pageBlockHeading6": return heading(6, b.text);
    case "pageBlockKicker": case "pageBlockParagraph": case "pageBlockFooter": return { type: "paragraph", text: span(b.text) };
    case "pageBlockAuthorDate": return { type: "paragraph", text: span(b.author) };
    case "pageBlockPreformatted": return { type: "pre", language: b.language || "", text: spanFromTl(b.text).text };
    case "pageBlockDivider": return { type: "divider" };
    case "pageBlockAnchor": return null;
    case "pageBlockList": return { type: "list", ordered: false, start: null, items: (b.items || []).map((i) => (i._ === "pageListItemText" ? { text: span(i.text), checkbox: !!i.checkbox, checked: !!i.checked, blocks: [] } : itemWithBlocks(!!i.checkbox, !!i.checked, nested(i.blocks)))) };
    case "pageBlockOrderedList": return { type: "list", ordered: true, start: b.start ?? null, items: (b.items || []).map((i) => (i._ === "pageListOrderedItemText" ? { text: span(i.text), checkbox: !!i.checkbox, checked: !!i.checked, blocks: [] } : itemWithBlocks(!!i.checkbox, !!i.checked, nested(i.blocks)))) };
    case "pageBlockBlockquote": return { type: "quote", text: span(b.text), collapsed: !!b.collapsed, caption: optSpan(b.caption) };
    case "pageBlockPullquote": return { type: "quote", text: span(b.text), collapsed: false, caption: optSpan(b.caption) };
    case "pageBlockBlockquoteBlocks": return { type: "quote", text: { text: plainText({ blocks: nested(b.blocks) }), entities: [] }, collapsed: !!b.collapsed, caption: optSpan(b.caption) };
    case "pageBlockPhoto": return { type: "photo", photoId: String(b.photoId), caption: captionOf(b.caption) };
    case "pageBlockDocument": {
      const known = files?.get(String(b.documentId));
      return { type: "file", documentId: String(b.documentId), name: known?.name || null, size: known?.size ?? null, mime: known?.mime || null, caption: captionOf(b.caption) };
    }
    case "pageBlockVideo": return media("video", b.caption);
    case "pageBlockAudio": return media("audio", b.caption);
    case "pageBlockEmbed": return media("embed", b.caption);
    case "pageBlockEmbedPost": return media("post", b.caption);
    case "pageBlockCollage": return media("collage", b.caption);
    case "pageBlockSlideshow": return media("slideshow", b.caption);
    case "pageBlockMap": case "inputPageBlockMap": return media("map", b.caption);
    case "pageBlockChannel": return { type: "media", kind: "channel", caption: null };
    case "pageBlockRelatedArticles": return { type: "media", kind: "related articles", caption: optSpan(b.title) };
    case "pageBlockCover": return blockFromTl(b.cover, files, depth + 1);
    case "pageBlockTable": return {
      type: "table", title: optSpan(b.title), bordered: !!b.bordered, striped: !!b.striped,
      rows: (b.rows || []).slice(0, 500).map((r) => (r.cells || []).slice(0, 50).map((c) => ({
        text: c.text ? span(c.text) : { text: "", entities: [] }, header: !!c.header,
        align: c.alignCenter ? "center" : c.alignRight ? "right" : "",
        colspan: c.colspan > 0 ? c.colspan : 1, rowspan: c.rowspan > 0 ? c.rowspan : 1,
      }))),
    };
    case "pageBlockDetails": return { type: "details", title: span(b.title), open: !!b.open, blocks: nested(b.blocks) };
    case "pageBlockMath": return { type: "math", source: b.source || "" };
    case "pageBlockThinking": return { type: "details", title: { text: "Thinking", entities: [] }, open: false, blocks: [{ type: "paragraph", text: span(b.text) }] };
    case "pageBlockButtonRow": return { type: "buttons", align: b.alignCenter ? "center" : b.alignRight ? "right" : b.alignLeft ? "left" : "", buttons: (b.buttons || []).slice(0, 24).map(buttonFromTl) };
    default: return { type: "unsupported", kind: String(b._ || "unknown") };
  }
}

export function blocksFromTl(list, files, depth = 0) {
  return (list || []).slice(0, 1000).map((b) => blockFromTl(b, files, depth)).filter(Boolean);
}

/** A message's richMessage -> { blocks, rtl }. */
export function docFromTl(rich) {
  if (rich?._ !== "richMessage") return null;
  const files = new Map();
  for (const d of rich.documents || []) {
    if (d?._ !== "document") continue;
    const name = (d.attributes || []).find((a) => a._ === "documentAttributeFilename")?.fileName || null;
    files.set(String(d.id), { name, size: d.size != null ? Number(d.size) : null, mime: d.mimeType || null });
  }
  return { blocks: blocksFromTl(rich.blocks, files), rtl: !!rich.rtl };
}

/** All of a document's text, blocks separated by newlines (for previews and copy). */
export function plainText(doc) {
  const out = [];
  const walk = (blocks, indent = "") => {
    for (const b of blocks || []) {
      switch (b.type) {
        case "paragraph": case "heading": out.push(indent + b.text.text); break;
        case "quote": out.push(indent + b.text.text); break;
        case "pre": out.push(b.text); break;
        case "math": out.push(b.source); break;
        case "list": (b.items || []).forEach((it, i) => { out.push(`${indent}${it.checkbox ? (it.checked ? "☑ " : "☐ ") : b.ordered ? `${(b.start ?? 1) + i}. ` : "• "}${it.text.text}`); walk(it.blocks, `${indent}  `); }); break;
        case "table": for (const r of b.rows) out.push(r.map((c) => c.text.text).join("\t")); break;
        case "details": out.push(indent + b.title.text); walk(b.blocks, indent); break;
        case "buttons": out.push(b.buttons.map((x) => `[${x.text}]`).join(" ")); break;
        case "file": out.push(`📎 ${b.name || "File"}`); break;
        case "photo": out.push("🖼 Photo"); break;
        default: break;
      }
    }
  };
  walk(doc?.blocks);
  return out.join("\n").trim();
}

// ---- editor blocks -> PageBlock -----------------------------------------------------

function buttonToTl(b) {
  const type = b.kind === "url" && safeLink(b.value || "") ? { _: "inlineButtonTypeUrl", url: b.value }
    : b.kind === "copy" && b.value ? { _: "inlineButtonTypeCopy", copyText: b.value } : null;
  if (!type || !b.text?.trim()) return null;
  const style = ["primary", "danger", "success", "link"].includes(b.style)
    ? { _: "richButtonStyle", bgPrimary: b.style === "primary", bgDanger: b.style === "danger", bgSuccess: b.style === "success", link: b.style === "link" } : undefined;
  return { _: "pageButton", text: plain(b.text), type, ...(style ? { style } : {}) };
}

/** The editor's blocks -> PageBlock[] for inputRichMessage. Photo and file
 *  blocks are left out (the web editor does not upload files into rich messages). */
export function blocksToTl(doc, long = LONG) {
  const one = (b) => {
    const st = (s) => spanToTl(s, long);
    switch (b.type) {
      case "paragraph": return { _: "pageBlockParagraph", text: st(b.text) };
      case "heading": return { _: `pageBlockHeading${Math.min(6, Math.max(1, b.level | 0))}`, text: st(b.text) };
      case "pre": return { _: "pageBlockPreformatted", text: plain(b.text), language: b.language || "" };
      case "quote": return { _: "pageBlockBlockquote", collapsed: !!b.collapsed || undefined, text: st(b.text), caption: b.caption ? st(b.caption) : { _: "textEmpty" } };
      case "list": {
        const items = b.items.map((i) => {
          const nested = i.blocks?.length ? [{ _: "pageBlockParagraph", text: st(i.text) }, ...i.blocks.map(one).filter(Boolean)] : null;
          const flags = { ...(i.checkbox ? { checkbox: true } : {}), ...(i.checked ? { checked: true } : {}) };
          if (b.ordered) return nested ? { _: "pageListOrderedItemBlocks", ...flags, blocks: nested } : { _: "pageListOrderedItemText", ...flags, text: st(i.text) };
          return nested ? { _: "pageListItemBlocks", ...flags, blocks: nested } : { _: "pageListItemText", ...flags, text: st(i.text) };
        });
        return b.ordered ? { _: "pageBlockOrderedList", items, ...(b.start != null && b.start !== 1 ? { start: b.start } : {}) } : { _: "pageBlockList", items };
      }
      case "table": return {
        _: "pageBlockTable", bordered: !!b.bordered || undefined, striped: !!b.striped || undefined, title: b.title ? st(b.title) : { _: "textEmpty" },
        rows: b.rows.map((r) => ({ _: "pageTableRow", cells: r.map((c) => ({
          _: "pageTableCell", ...(c.header ? { header: true } : {}), ...(c.align === "center" ? { alignCenter: true } : {}), ...(c.align === "right" ? { alignRight: true } : {}),
          ...(c.text?.text ? { text: st(c.text) } : {}), ...(c.colspan > 1 ? { colspan: c.colspan } : {}), ...(c.rowspan > 1 ? { rowspan: c.rowspan } : {}),
        })) })),
      };
      case "buttons": return { _: "pageBlockButtonRow", ...(b.align === "left" ? { alignLeft: true } : b.align === "center" ? { alignCenter: true } : b.align === "right" ? { alignRight: true } : {}), buttons: b.buttons.map(buttonToTl).filter(Boolean) };
      case "divider": return { _: "pageBlockDivider" };
      case "details": return { _: "pageBlockDetails", ...(b.open ? { open: true } : {}), blocks: (b.blocks || []).map(one).filter(Boolean), title: st(b.title) };
      case "math": return { _: "pageBlockMath", source: b.source };
      default: return null;
    }
  };
  return (doc?.blocks || []).map(one).filter(Boolean);
}

/** Why a document can't be sent yet, or null. */
export function docProblem(doc) {
  if (!doc?.blocks?.length) return "Add some content first.";
  if (!plainText(doc)) return "The message is empty.";
  if (plainText(doc).length > 32768) return "That is too long for one message.";
  for (const b of doc.blocks) {
    if (b.type === "buttons" && b.buttons.some((x) => x.kind === "url" && !safeLink(x.value || ""))) return "Button links must start with https://, http://, tg:// or mailto:.";
    if (b.type === "table" && !b.rows.length) return "A table needs at least one row.";
  }
  return null;
}
