// The web's richtext-core.js is an ES module copy of the desktop app's
// app/ui/richtext-core.js. These tests hold the two to the same results (and
// the desktop file's own tests, scripts/richtext.test.mjs, hold it to the Rust
// parser), plus the key cases directly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import * as web from "../public/richtext-core.js";

const nativePath = new URL("../../../app/ui/richtext-core.js", import.meta.url);
const native = existsSync(nativePath) ? createRequire(import.meta.url)(nativePath.pathname.replace(/^\/([A-Za-z]:)/, "$1")) : null;
const e = (kind, offset, length, extra) => (extra == null ? { kind, offset, length } : { kind, offset, length, extra });

test("markers parse like the desktop composer", () => {
  assert.deepEqual(web.parse("say **hi** now"), { text: "say hi now", entities: [e("bold", 4, 2)] });
  assert.deepEqual(web.parse("snake_case a*b C++ and C++"), { text: "snake_case a*b C++ and C++", entities: [] });
  assert.deepEqual(web.parse("a ++b c++ d").entities, [e("underline", 2, 3)]);
  assert.deepEqual(web.parse("hi\n> one **b**\n> two\nafter"), { text: "hi\none b\ntwo\nafter", entities: [e("blockquote", 3, 9), e("bold", 7, 1)] });
  assert.deepEqual(web.parse(">^ long\n> more").entities, [e("blockquote", 0, 9, "collapsed")]);
  assert.deepEqual(web.parse("ok ![👍](tg://emoji?id=5368324170671202286)").entities, [e("custom-emoji", 3, 2, "5368324170671202286")]);
  assert.deepEqual(web.parse("```rust\nfn main() {}\n```"), { text: "fn main() {}\n", entities: [e("pre", 0, 13, "rust")] });
  assert.deepEqual(web.parse("[x](javascript:alert(1))").entities, []);
  const md = web.fromMarkdown("# Title\nSome **bold** and [a link](https://e.x).");
  assert.equal(md.text, "Title\nSome bold and a link.");
  assert.equal(web.splice({ text: "hello world", entities: [e("bold", 0, 11)] }, 6, 5, { text: "there", entities: [] }).text, "hello there");
});

test("the web copy and the desktop file agree (fuzzed)", { skip: !native && "app/ui/richtext-core.js is not in this checkout" }, () => {
  const PIECES = ["a", " ", "*", "**", "__", "~~", "||", "++", "`", "```", "[", "](https://e.x)", "](tg://emoji?id=42)", "!", ">", "> ", ">^ ", "\\", "\n", "🦀", "é", "x"];
  let seed = 0x9e3779b97f4a7c15n;
  const rnd = (n) => { seed ^= (seed << 13n) & 0xffffffffffffffffn; seed ^= seed >> 7n; seed ^= (seed << 17n) & 0xffffffffffffffffn; return Number(seed % BigInt(n)); };
  for (let round = 0; round < 3000; round++) {
    let s = "";
    for (let k = rnd(14) + 1; k > 0; k--) s += PIECES[rnd(PIECES.length)];
    const a = web.parse(s);
    assert.deepEqual(a, native.parse(s), JSON.stringify(s));
    assert.equal(web.toMarkup(a.text, a.entities), native.toMarkup(a.text, a.entities), JSON.stringify(s));
    assert.equal(web.looksLikeMarkdown(s), native.looksLikeMarkdown(s));
    assert.deepEqual(web.fromMarkdown(s), native.fromMarkdown(s));
  }
});
