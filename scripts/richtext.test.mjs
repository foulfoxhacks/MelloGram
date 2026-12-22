// Tests for app/ui/richtext-core.js (the composer's formatting model):
//   node --test scripts/richtext.test.mjs
// The cases mirror mellogram-core's format.rs tests, so the two parsers agree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parse, toMarkup, fromMarkdown, looksLikeMarkdown, splice } = require("../app/ui/richtext-core.js");

const e = (kind, offset, length, extra) => (extra == null ? { kind, offset, length } : { kind, offset, length, extra });
const sorted = (l) => [...l].sort((a, b) => a.offset - b.offset || b.length - a.length || a.kind.localeCompare(b.kind));

test("markers parse like the backend", () => {
  assert.deepEqual(parse("say **hi** now"), { text: "say hi now", entities: [e("bold", 4, 2)] });
  assert.deepEqual(parse("snake_case a*b C++ and C++"), { text: "snake_case a*b C++ and C++", entities: [] });
  assert.deepEqual(parse("a ++b c++ d").entities, [e("underline", 2, 3)]);
  assert.deepEqual(parse("hi\n> one **b**\n> two\nafter"), { text: "hi\none b\ntwo\nafter", entities: [e("blockquote", 3, 9), e("bold", 7, 1)] });
  assert.deepEqual(parse(">^ long\n> more").entities, [e("blockquote", 0, 9, "collapsed")]);
  assert.deepEqual(parse("ok ![👍](tg://emoji?id=5368324170671202286)").entities, [e("custom-emoji", 3, 2, "5368324170671202286")]);
  assert.deepEqual(parse("\\*\\*not bold\\*\\* \\`x\\` \\\\ C:\\Users"), { text: "**not bold** `x` \\ C:\\Users", entities: [] });
  assert.deepEqual(parse("[**big** link](https://x.io)").entities, [e("text-url", 0, 8, "https://x.io"), e("bold", 0, 3)]);
  assert.deepEqual(parse("```rust\nfn main() {}\n```"), { text: "fn main() {}\n", entities: [e("pre", 0, 13, "rust")] });
  assert.deepEqual(parse("[x](javascript:alert(1))").entities, []);
});

test("markup round-trips by hand", () => {
  const cases = [
    ["plain snake_case a*b", []],
    ["2 ** 3 `x` [y] > z", []],
    ["> not a quote\nC++", []],
    ["bold and under", [e("bold", 0, 4), e("underline", 9, 5)]],
    ["*x* and ~~", [e("bold", 0, 3), e("italic", 8, 2)]],
    ["a\\ b", [e("bold", 3, 1)]],
    ["quote\nline two\nout", [e("blockquote", 0, 14, "collapsed"), e("italic", 2, 6)]],
    ["fn x() {}\n", [e("pre", 0, 10, "rust")]],
    ["see 🦀 here", [e("custom-emoji", 4, 2, "42"), e("text-url", 0, 3, "https://e.x/a")]],
    ["spoil\n> q", [e("spoiler", 0, 5)]],
  ];
  for (const [text, ents] of cases) {
    const markup = toMarkup(text, ents);
    const got = parse(markup);
    assert.deepEqual({ text: got.text, entities: sorted(got.entities) }, { text, entities: sorted(ents) }, `markup was ${JSON.stringify(markup)}`);
  }
});

test("markup round-trips fuzzed", () => {
  const PIECES = ["a", "b", " ", "*", "**", "_", "~", "|", "+", "`", "[", "]", "(", ")", "!", ">", "> ", "\\", "\n", "🦀", "é", "中", "^", "tg://", "x"];
  const kinds = ["bold", "italic", "strike", "spoiler", "code", "text-url", "blockquote"];
  let seed = 0x2545f4914f6cdd1dn;
  const rnd = (n) => { seed ^= (seed << 13n) & 0xffffffffffffffffn; seed ^= seed >> 7n; seed ^= (seed << 17n) & 0xffffffffffffffffn; return Number(seed % BigInt(Math.max(1, n))); };
  for (let round = 0; round < 5000; round++) {
    let text = "";
    for (let k = rnd(16) + 1; k > 0; k--) text += PIECES[rnd(PIECES.length)];
    const bounds = [0];
    for (let i = 0; i < text.length;) { i += String.fromCodePoint(text.codePointAt(i)).length; bounds.push(i); }
    const ents = [];
    for (let k = rnd(4); k > 0; k--) {
      const kind = kinds[rnd(kinds.length)];
      let a = bounds[rnd(bounds.length)], b = bounds[rnd(bounds.length)];
      if (a > b) [a, b] = [b, a];
      if (a === b) continue;
      const x = e(kind, a, b - a, kind === "text-url" ? "https://e.x/p" : null);
      const body = text.slice(a, b);
      const lineOk = (a === 0 || text[a - 1] === "\n") && (b === text.length || text[b] === "\n") && text[b - 1] !== "\n";
      const ok = kind === "code" ? !/[`\n]/.test(body) : kind === "text-url" ? !/[[\]\n]/.test(body) : kind === "blockquote" ? lineOk : true;
      const over = (p, q) => p.offset < q.offset + q.length && q.offset < p.offset + p.length;
      const nests = (p, q) => (p.offset >= q.offset && p.offset + p.length <= q.offset + q.length) || (q.offset >= p.offset && q.offset + q.length <= p.offset + p.length);
      const inside = (p, q) => p.offset >= q.offset && p.offset + p.length <= q.offset + q.length;
      const touch = (p, q) => p.offset <= q.offset + q.length && q.offset <= p.offset + p.length;
      const clash = ents.some((o) => (o.kind === x.kind && touch(o, x))
        || (over(o, x) && (o.kind === "code" || x.kind === "code"))
        || (over(o, x) && (o.kind === "text-url" || x.kind === "text-url") && !nests(o, x))
        || (o.kind === "blockquote" && over(o, x) && !inside(x, o))
        || (x.kind === "blockquote" && over(o, x) && !inside(o, x))
        || (o.kind === "blockquote" && x.kind === "blockquote")
        || (o.kind === "blockquote" && x.offset + x.length === o.offset)
        || (x.kind === "blockquote" && o.offset + o.length === x.offset)
        || (o.kind === "text-url" && x.kind === "blockquote" && over(o, x))
        || (x.kind === "text-url" && o.kind === "blockquote" && over(o, x)));
      if (ok && !clash) ents.push(x);
    }
    const markup = toMarkup(text, ents);
    const got = parse(markup);
    assert.deepEqual({ text: got.text, entities: sorted(got.entities) }, { text, entities: sorted(ents) }, `markup was ${JSON.stringify(markup)}`);
  }
});

test("markdown paste becomes entities", () => {
  assert.ok(looksLikeMarkdown("some **bold** text"));
  assert.ok(looksLikeMarkdown("# Title\nbody"));
  assert.ok(!looksLikeMarkdown("snake_case_name and 2*3*4"));
  const r = fromMarkdown("# Title\nSome **bold**, *it*, _also_, `code` and [a link](https://e.x).\n> quoted\n> more\n- item\n- [x] done\n```js\nlet a;\n```");
  assert.equal(r.text, "Title\nSome bold, it, also, code and a link.\nquoted\nmore\n• item\n☑ done\nlet a;");
  const kinds = r.entities.map((x) => `${x.kind}:${r.text.slice(x.offset, x.offset + x.length)}`);
  for (const want of ["bold:Title", "bold:bold", "italic:it", "italic:also", "code:code", "text-url:a link", "blockquote:quoted\nmore", "pre:let a;"]) assert.ok(kinds.includes(want), `${want} in ${kinds}`);
  assert.equal(fromMarkdown("snake_case_name").entities.length, 0);
  assert.equal(fromMarkdown("[x](javascript:alert(1))").entities.length, 0);
});

test("splicing keeps surrounding formatting", () => {
  const base = { text: "hello world", entities: [e("bold", 0, 11)] };
  const r = splice(base, 6, 5, { text: "there", entities: [e("italic", 0, 5)] });
  assert.equal(r.text, "hello there");
  assert.deepEqual(sorted(r.entities), sorted([e("bold", 0, 11), e("italic", 6, 5)]));
});
