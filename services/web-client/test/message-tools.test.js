import test from "node:test";
import assert from "node:assert/strict";

import { parseFormatting, reactionList } from "../public/message-tools.js";

const kinds = (s) => { const { text, entities } = parseFormatting(s); return [text, entities.map((e) => [e._, e.offset, e.length])]; };

test("plain text is untouched; single * and _ stay literal", () => {
  assert.deepEqual(parseFormatting("snake_case a*b file_name_v2.txt"), { text: "snake_case a*b file_name_v2.txt", entities: [] });
});

test("markers become Telegram entities with UTF-16 offsets", () => {
  assert.deepEqual(kinds("say **hi** now"), ["say hi now", [["messageEntityBold", 4, 2]]]);
  assert.deepEqual(kinds("🦀 __it__"), ["🦀 it", [["messageEntityItalic", 3, 2]]]);
  assert.deepEqual(kinds("**bold __both__**"), ["bold both", [["messageEntityBold", 0, 9], ["messageEntityItalic", 5, 4]]]);
  const pre = parseFormatting("```js\nlet a = 1;\n```");
  assert.equal(pre.text, "let a = 1;\n");
  assert.equal(pre.entities[0].language, "js");
});

test("links are limited to safe schemes; unclosed markers stay literal", () => {
  const ok = parseFormatting("see [docs](https://example.com/a)");
  assert.equal(ok.text, "see docs");
  assert.equal(ok.entities[0].url, "https://example.com/a");
  assert.deepEqual(parseFormatting("[x](javascript:alert(1))").entities, []);
  assert.deepEqual(parseFormatting("2 ** 3 and ||open"), { text: "2 ** 3 and ||open", entities: [] });
});

test("matches the desktop parser on mixed input", () => {
  // Same cases the Rust parser (crates/mellogram-core/src/format.rs) tests.
  assert.deepEqual(kinds("__it__ ~~st~~ ||sp||"), ["it st sp", [["messageEntityItalic", 0, 2], ["messageEntityStrike", 3, 2], ["messageEntitySpoiler", 6, 2]]]);
  assert.deepEqual(kinds("🦀 `**x**`"), ["🦀 **x**", [["messageEntityCode", 3, 5]]]);
});

test("reaction chips mark your own reaction", () => {
  const list = reactionList({ reactions: { reactions: [{ emoji: "👍", count: 3, order: 0 }, { emoji: 123n, count: 1, order: null, isPaid: false }] } });
  assert.deepEqual(list, [{ emoji: "👍", label: "👍", count: 3, chosen: true }, { emoji: null, label: "✨", count: 1, chosen: false }]);
});
