// Formatting text model shared by the rich text editor: the composer's
// markers <-> text + Telegram entities, and Markdown paste -> entities.
//
// `parse` and `toMarkup` mirror mellogram-core's format.rs exactly (the
// backend parses what the composer stores), so formatting survives the
// plain-text paths (drafts, scheduled edits, plugins) unchanged:
//   **bold**  __italic__  ++underline++  ~~strike~~  ||spoiler||  `code`
//   ```lang\npre```  [text](https://url)  ![👍](tg://emoji?id=…)
//   "> " quote lines (">^ " starts an expandable quote)  \* escapes
// Offsets are UTF-16 code units, which is how JavaScript indexes strings.
// No DOM here, so node can test it (scripts/richtext.test.mjs).
"use strict";

(() => {
  const PAIRS = [["**", "bold"], ["__", "italic"], ["~~", "strike"], ["||", "spoiler"]];
  const ESCAPABLE = "*_~|+`[]>!\\";
  const isAlnum = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  const isSpace = (c) => c !== undefined && /\s/u.test(c);
  const canOpen = (before, after) => !(isAlnum(before) || before === "+") && after !== undefined && !isSpace(after) && after !== "+";
  const canClose = (before, after) => before !== undefined && !isSpace(before) && !(isAlnum(after) || after === "+");

  function charBefore(s, i) {
    if (i <= 0) return undefined;
    const lo = s.charCodeAt(i - 1);
    if (i >= 2 && lo >= 0xdc00 && lo <= 0xdfff) return s.slice(i - 2, i);
    return s[i - 1];
  }
  const charAt = (s, i) => (i >= s.length ? undefined : String.fromCodePoint(s.codePointAt(i)));

  function safeLink(url) {
    return /^(https?:\/\/|tg:\/\/|mailto:)/i.test(url) && !/[\s\p{Cc}]/u.test(url) && new TextEncoder().encode(url).length <= 2048;
  }
  const emojiId = (url) => (/^tg:\/\/emoji\?id=(\d{1,20})$/.exec(url) || [])[1] || null;
  const LANG = /^[A-Za-z0-9+#\-_.]{1,32}$/;

  function quoteMarker(s, i) {
    if (s.startsWith(">^", i)) {
      const c = s[i + 2];
      return c === " " ? [3, true] : c === undefined || c === "\n" ? [2, true] : null;
    }
    if (s[i] !== ">") return null;
    const c = s[i + 1];
    return c === " " ? [2, false] : c === undefined || c === "\n" ? [1, false] : null;
  }

  const sortEntities = (list) => list.sort((a, b) => a.offset - b.offset || b.length - a.length);
  const shifted = (base, list) => list.map((e) => ({ ...e, offset: e.offset + base }));
  const ent = (kind, offset, length, extra) => (extra == null ? { kind, offset, length } : { kind, offset, length, extra });

  function parseInner(input, allowQuote) {
    let out = "";
    const entities = [];
    const open = []; // [kind index (-1 = underline), start]
    let i = 0;
    while (i < input.length) {
      const lineStart = i === 0 || input[i - 1] === "\n";
      if (allowQuote && lineStart && quoteMarker(input, i)) {
        const collapsed = quoteMarker(input, i)[1];
        let body = "";
        let j = i;
        let first = true;
        while (j < input.length) {
          const nl = input.indexOf("\n", j);
          const lineEnd = nl < 0 ? input.length : nl;
          const m = quoteMarker(input, j);
          if (!m) break;
          if (m[1] && !first) break;
          if (!first) body += "\n";
          body += input.slice(Math.min(j + m[0], lineEnd), lineEnd);
          first = false;
          j = lineEnd;
          const next = j < input.length ? quoteMarker(input, j + 1) : null;
          if (next && !next[1]) j += 1;
          else break;
        }
        const [text, inner] = parseInner(body, false);
        if (text) {
          const start = out.length;
          out += text;
          entities.push(ent("blockquote", start, text.length, collapsed ? "collapsed" : null), ...shifted(start, inner));
          i = j;
          continue;
        }
      }
      if (input[i] === "\\" && i + 1 < input.length && ESCAPABLE.includes(input[i + 1])) {
        out += input[i + 1];
        i += 2;
        continue;
      }
      const rest = input.slice(i);
      if (rest.startsWith("```")) {
        const end = rest.indexOf("```", 3);
        if (end >= 0) {
          const body = rest.slice(3, end);
          const nl = body.indexOf("\n");
          let lang = null;
          let code;
          if (nl > 0 && LANG.test(body.slice(0, nl))) { lang = body.slice(0, nl); code = body.slice(nl + 1); }
          else code = body.startsWith("\n") ? body.slice(1) : body;
          if (code) {
            entities.push(ent("pre", out.length, code.length, lang));
            out += code;
            i += end + 3;
            continue;
          }
        }
      }
      if (input[i] === "`") {
        const end = rest.indexOf("`", 1);
        if (end > 1) {
          const code = rest.slice(1, end);
          if (!code.includes("\n")) {
            entities.push(ent("code", out.length, code.length));
            out += code;
            i += end + 1;
            continue;
          }
        }
      }
      if (rest.startsWith("![")) {
        const close = rest.indexOf("](");
        if (close >= 0) {
          const alt = rest.slice(2, close);
          const end = rest.indexOf(")", close + 2);
          if (end >= 0) {
            const id = emojiId(rest.slice(close + 2, end));
            if (id && alt && [...alt].length <= 8 && !/[[\]\n]/.test(alt)) {
              entities.push(ent("custom-emoji", out.length, alt.length, id));
              out += alt;
              i += end + 1;
              continue;
            }
          }
        }
      }
      if (input[i] === "[") {
        const close = rest.indexOf("](");
        if (close >= 0) {
          const label = rest.slice(1, close);
          const end = rest.indexOf(")", close + 2);
          if (end >= 0) {
            const url = rest.slice(close + 2, end);
            if (label && !/[[\]\n]/.test(label) && safeLink(url)) {
              const [text, inner] = parseInner(label, false);
              if (text) {
                const start = out.length;
                out += text;
                entities.push(ent("text-url", start, text.length, url), ...shifted(start, inner));
                i += end + 1;
                continue;
              }
            }
          }
        }
      }
      if (rest.startsWith("++")) {
        const before = charBefore(input, i);
        const after = charAt(input, i + 2);
        let opened = -1;
        for (let k = open.length - 1; k >= 0; k--) if (open[k][0] === -1) { opened = k; break; }
        if (opened >= 0 && canClose(before, after)) {
          const [, start] = open.splice(opened, 1)[0];
          entities.push(ent("underline", start, out.length - start));
          i += 2;
          continue;
        }
        if (canOpen(before, after) && rest.slice(2).includes("++")) {
          open.push([-1, out.length]);
          i += 2;
          continue;
        }
        out += "++";
        i += 2;
        continue;
      }
      const p = PAIRS.findIndex(([m]) => rest.startsWith(m));
      if (p >= 0) {
        let pos = -1;
        for (let k = open.length - 1; k >= 0; k--) if (open[k][0] === p) { pos = k; break; }
        if (pos >= 0) {
          const [, start] = open.splice(pos, 1)[0];
          if (out.length > start) entities.push(ent(PAIRS[p][1], start, out.length - start));
          else out += PAIRS[p][0] + PAIRS[p][0];
        } else if (rest.slice(2).includes(PAIRS[p][0])) open.push([p, out.length]);
        else out += PAIRS[p][0];
        i += 2;
        continue;
      }
      const ch = charAt(input, i);
      out += ch;
      i += ch.length;
    }
    return [out, entities];
  }

  /** Markers -> { text, entities } (what the backend sends). */
  function parse(input) {
    const [text, entities] = parseInner(String(input ?? ""), true);
    return { text, entities: sortEntities(entities) };
  }

  const PAIR_MARK = { bold: "**", italic: "__", strike: "~~", spoiler: "||", underline: "++" };

  /** { text, entities } -> markers that `parse` reads back unchanged. */
  function toMarkup(text, entities) {
    text = String(text ?? "");
    const at = []; // [pos, rank, key, marker]
    const literal = [];
    const n = text.length;
    const list = (entities || []).filter((e) => e && e.length > 0 && e.offset < n);
    const quotes = list.filter((e) => e.kind === "blockquote").map((e) => {
      const a = e.offset;
      let b = Math.min(n, e.offset + e.length);
      if (b > a && text[b - 1] === "\n") b -= 1;
      const ok = a < b && (a === 0 || text[a - 1] === "\n") && (b === n || text[b] === "\n");
      return ok ? [a, b] : null;
    }).filter(Boolean);
    for (const e of list) {
      let a = e.offset;
      let b = Math.min(n, e.offset + e.length);
      if (a >= b) continue;
      const span = b - a;
      const body = text.slice(a, b);
      const mark = PAIR_MARK[e.kind];
      if (mark) {
        if (e.kind === "underline") {
          a += body.length - body.trimStart().length;
          b -= body.length - body.trimEnd().length;
          if (a >= b || !canOpen(charBefore(text, a), charAt(text, a)) || !canClose(charBefore(text, b), charAt(text, b))) continue;
        }
        if (b > a + 1 && quotes.some(([qa]) => qa === b) && text[b - 1] === "\n") b -= 1;
        const cuts = [...new Set(quotes.flatMap(([qa, qb]) => [qa, qb]).filter((c) => c > a && c < b))].sort((x, y) => x - y);
        let from = a;
        for (const to of [...cuts, b]) {
          if (quotes.some(([, qb]) => qb === from) && text[from] === "\n") from += 1;
          if (to > from) {
            const s = to - from;
            at.push([from, 2, -(s * 2 + 1), mark], [to, 0, s * 2 + 1, mark]);
          }
          from = to;
        }
        continue;
      }
      const crosses = quotes.some(([qa, qb]) => (a < qa && b > qa) || (a < qb && b > qb));
      if (crosses && e.kind !== "blockquote") continue;
      if (e.kind === "code" && !/[`\n]/.test(body)) {
        at.push([a, 2, -(span * 2), "`"], [b, 0, span * 2, "`"]);
        literal.push([a, b]);
      } else if ((e.kind === "pre" || e.kind === "code") && !body.includes("```")) {
        const lang = e.kind === "pre" && e.extra && LANG.test(e.extra) ? e.extra : "";
        at.push([a, 2, -(span * 2), `\`\`\`${lang}\n`], [b, 0, span * 2, "```"]);
        literal.push([a, b]);
      } else if (e.kind === "text-url" && e.extra && safeLink(e.extra) && !e.extra.includes(")") && !/[[\]\n]/.test(body)) {
        at.push([a, 2, -(span * 2), "["], [b, 0, span * 2, `](${e.extra})`]);
      } else if (e.kind === "custom-emoji" && /^\d{1,20}$/.test(e.extra || "") && [...body].length <= 8 && !/[[\]\n]/.test(body)) {
        at.push([a, 2, -(span * 2), "!["], [b, 0, span * 2, `](tg://emoji?id=${e.extra})`]);
        literal.push([a, b]);
      } else if (e.kind === "blockquote") {
        if (b > a && text[b - 1] === "\n") b -= 1;
        const startsLine = a === 0 || text[a - 1] === "\n";
        const endsLine = b === n || text[b] === "\n";
        if (!startsLine || !endsLine || a >= b) continue;
        at.push([a, 1, 0, e.extra === "collapsed" ? ">^ " : "> "]);
        for (let k = text.indexOf("\n", a); k >= 0 && k < b; k = text.indexOf("\n", k + 1)) at.push([k + 1, 0, -Infinity, "> "]);
      }
    }
    at.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
    const inLiteral = (i) => literal.some(([a, b]) => i >= a && i < b);
    let out = "";
    let next = 0;
    const chars = [];
    for (let i = 0; i < n;) { const c = charAt(text, i); chars.push([i, c]); i += c.length; }
    chars.forEach(([i, c], k) => {
      while (next < at.length && at[next][0] <= i) out += at[next++][3];
      const cursor = i + c.length;
      if (inLiteral(i)) { out += c; return; }
      const prev = k > 0 ? chars[k - 1][1] : undefined;
      const following = chars[k + 1]?.[1];
      const lineStart = i === 0 || text[i - 1] === "\n";
      const touches = (ch) => at.some((m) => (m[0] === i && m[3].endsWith(ch)) || (m[0] === cursor && m[3].startsWith(ch)));
      let escape = false;
      if ("`[]".includes(c)) escape = true;
      else if ("*_~|+".includes(c)) escape = prev === c || following === c || touches(c);
      else if (c === ">") escape = lineStart && !!quoteMarker(text, i);
      else if (c === "!") escape = following === "[";
      else if (c === "\\") escape = (following !== undefined && ESCAPABLE.includes(following)) || at.some((m) => m[0] === cursor);
      out += (escape ? "\\" : "") + c;
    });
    while (next < at.length) out += at[next++][3];
    return out;
  }

  // ---- Markdown paste ---------------------------------------------------------------
  //
  // Text copied from a Markdown source (a README, a chat bot, a notes app)
  // becomes formatting instead of asterisks: CommonMark's **bold** /
  // __bold__, *italic* / _italic_, `code`, fenced code, [links](…), ~~strike~~,
  // ||spoiler||, "> " quotes, "# " headings (bold, Telegram has no headings
  // in messages) and list bullets.

  const MD_SIGNS = /(\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\|\|[^|\n]+\|\||`[^`\n]+`|^```|^#{1,6} \S|^> \S|\[[^\]\n]+\]\((https?|tg|mailto):[^)\s]+\)|(^|[\s(])\*[^\s*][^*\n]*\*(?=[\s).,!?:;]|$)|(^|[\s(])_[^\s_][^_\n]*_(?=[\s).,!?:;]|$))/m;

  function looksLikeMarkdown(text) {
    return typeof text === "string" && text.length < 200000 && MD_SIGNS.test(text);
  }

  function mdInline(src) {
    let out = "";
    const ents = [];
    let i = 0;
    const tryPair = (mark, kind, intraword) => {
      if (!src.startsWith(mark, i)) return false;
      const before = charBefore(src, i);
      const after = charAt(src, i + mark.length);
      if (after === undefined || isSpace(after)) return false;
      if (!intraword && isAlnum(before)) return false;
      let j = i + mark.length;
      while (true) {
        j = src.indexOf(mark, j);
        if (j < 0) return false;
        const b2 = charBefore(src, j);
        const a2 = charAt(src, j + mark.length);
        if (j > i + mark.length && !isSpace(b2) && (intraword || !isAlnum(a2)) && !(mark.length === 1 && src[j + 1] === mark)) break;
        j += mark.length;
      }
      const inner = mdInline(src.slice(i + mark.length, j));
      const start = out.length;
      out += inner.text;
      ents.push(ent(kind, start, inner.text.length), ...shifted(start, inner.entities));
      i = j + mark.length;
      return true;
    };
    while (i < src.length) {
      if (src[i] === "\\" && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!|~>]/.test(src[i + 1])) { out += src[i + 1]; i += 2; continue; }
      if (src[i] === "`") {
        const end = src.indexOf("`", i + 1);
        if (end > i + 1) { const code = src.slice(i + 1, end); ents.push(ent("code", out.length, code.length)); out += code; i = end + 1; continue; }
      }
      const link = /^!?\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(src.slice(i));
      if (link) {
        const inner = mdInline(link[1]);
        const start = out.length;
        out += inner.text;
        if (safeLink(link[2])) ents.push(ent("text-url", start, inner.text.length, link[2]));
        ents.push(...shifted(start, inner.entities));
        i += link[0].length;
        continue;
      }
      const auto = /^<((?:https?|mailto):[^>\s]+)>/.exec(src.slice(i));
      if (auto) { out += auto[1]; i += auto[0].length; continue; }
      if (tryPair("**", "bold", true) || tryPair("__", "bold", false) || tryPair("~~", "strike", true) || tryPair("||", "spoiler", true)
        || tryPair("*", "italic", true) || tryPair("_", "italic", false)) continue;
      const ch = charAt(src, i);
      out += ch;
      i += ch.length;
    }
    return { text: out, entities: ents };
  }

  /** Markdown -> { text, entities }. */
  function fromMarkdown(md) {
    const lines = String(md ?? "").replace(/\r\n?/g, "\n").split("\n");
    let out = "";
    const ents = [];
    let quote = null; // [start]
    const closeQuote = () => {
      if (quote == null) return;
      let end = out.length;
      if (out.endsWith("\n")) end -= 1;
      if (end > quote) ents.push(ent("blockquote", quote, end - quote));
      quote = null;
    };
    for (let k = 0; k < lines.length; k++) {
      let line = lines[k];
      const fence = /^\s*(```|~~~)\s*([A-Za-z0-9+#\-_.]*)\s*$/.exec(line);
      if (fence) {
        closeQuote();
        const body = [];
        let j = k + 1;
        while (j < lines.length && !lines[j].trim().startsWith(fence[1])) body.push(lines[j++]);
        const code = body.join("\n");
        if (code) { ents.push(ent("pre", out.length, code.length, fence[2] || null)); out += code; }
        k = j;
        if (k < lines.length - 1) out += "\n";
        continue;
      }
      const q = /^\s{0,3}>\s?(.*)$/.exec(line);
      if (q) { if (quote == null) quote = out.length; line = q[1]; } else closeQuote();
      let bullet = "";
      let heading = false;
      const hm = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
      if (hm) { line = hm[1]; heading = true; }
      const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
      const li = /^(\s*)[-*+]\s+(.*)$/.exec(line);
      const ol = /^(\s*)(\d{1,9})[.)]\s+(.*)$/.exec(line);
      if (task) { bullet = `${task[1]}${task[2] === " " ? "☐" : "☑"} `; line = task[3]; }
      else if (li && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { bullet = `${li[1]}• `; line = li[2]; }
      else if (ol) { bullet = `${ol[1]}${ol[2]}. `; line = ol[3]; }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) line = "———";
      out += bullet;
      const inner = mdInline(line);
      const start = out.length;
      out += inner.text;
      if (heading && inner.text) ents.push(ent("bold", start, inner.text.length));
      ents.push(...shifted(start, inner.entities));
      if (k < lines.length - 1) out += "\n";
    }
    closeQuote();
    return { text: out, entities: sortEntities(ents.filter((e) => e.length > 0)) };
  }

  /** Inserts `piece` (text + entities) into `base` at `at`, replacing `len` units. */
  function splice(base, at, len, piece) {
    const d = piece.text.length - len;
    const end = at + len;
    const kept = [];
    for (const e of base.entities) {
      const eEnd = e.offset + e.length;
      if (eEnd <= at) kept.push({ ...e });
      else if (e.offset >= end) kept.push({ ...e, offset: e.offset + d });
      else if (e.offset <= at && eEnd >= end) kept.push({ ...e, length: e.length + d });
      else if (e.offset < at) kept.push({ ...e, length: at - e.offset });
      else if (eEnd > end) kept.push({ ...e, offset: at + piece.text.length, length: eEnd - end });
    }
    return {
      text: base.text.slice(0, at) + piece.text + base.text.slice(end),
      entities: sortEntities([...kept, ...shifted(at, piece.entities)].filter((e) => e.length > 0)),
    };
  }

  const api = { parse, toMarkup, fromMarkdown, looksLikeMarkdown, safeLink, splice, sortEntities };
  if (typeof window !== "undefined") { window.MelloGram = window.MelloGram || {}; window.MelloGram.RichCore = api; }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
