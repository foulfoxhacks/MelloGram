import assert from "node:assert/strict";
import { test } from "node:test";
import { blocksToTl, coreToRender, coreToTl, docFromTl, docProblem, parseFormatting, plainText, spanFromTl, spanToTl, tlToCore, toMarkup } from "../public/rich-format.js";

const long = (s) => BigInt(s);

test("composer markers become Telegram entities and back", () => {
  const f = parseFormatting("**b** ++u++ ~~s~~ ||p|| `c` [l](https://e.x) ![🙂](tg://emoji?id=77)\n> q", long);
  assert.equal(f.text, "b u s p c l 🙂\nq");
  assert.deepEqual(f.entities.map((x) => x._), ["messageEntityBold", "messageEntityUnderline", "messageEntityStrike", "messageEntitySpoiler", "messageEntityCode", "messageEntityTextUrl", "messageEntityCustomEmoji", "messageEntityBlockquote"]);
  assert.equal(f.entities.find((x) => x._ === "messageEntityCustomEmoji").documentId, 77n);
  assert.equal(toMarkup(f.text, f.entities), "**b** ++u++ ~~s~~ ||p|| `c` [l](https://e.x) ![🙂](tg://emoji?id=77)\n> q");
  // Without the client's Long, custom emoji are left out rather than sent wrong.
  assert.ok(!parseFormatting("![🙂](tg://emoji?id=77)", null).entities.length);
  assert.deepEqual(coreToTl([{ kind: "text-url", offset: 0, length: 1, extra: "javascript:x" }, { kind: "mention", offset: 0, length: 1 }]), []);
  assert.deepEqual(coreToTl([{ kind: "blockquote", offset: 0, length: 2, extra: "collapsed" }]), [{ _: "messageEntityBlockquote", offset: 0, length: 2, collapsed: true }]);
  assert.deepEqual(tlToCore([{ _: "messageEntityPre", offset: 0, length: 3, language: "js" }, { _: "messageEntityUnknown", offset: 0, length: 1 }, { _: "messageEntityBold", offset: 0, length: 0 }]), [{ kind: "pre", offset: 0, length: 3, extra: "js" }]);
  assert.deepEqual(coreToRender([{ kind: "strike", offset: 1, length: 2 }, { kind: "text-url", offset: 0, length: 1, extra: "https://x.y" }]), [{ kind: "strikethrough", offset: 1, length: 2, params: undefined }, { kind: "text_link", offset: 0, length: 1, params: { url: "https://x.y" } }]);
});

test("RichText flattens like the desktop backend", () => {
  const rt = { _: "textConcat", texts: [
    { _: "textBold", text: { _: "textPlain", text: "Hi " } },
    { _: "textUrl", text: { _: "textItalic", text: { _: "textPlain", text: "there" } }, url: "https://e.x" },
    { _: "textUrl", text: { _: "textPlain", text: "bad" }, url: "javascript:alert(1)" },
    { _: "textCustomEmoji", documentId: 5n, alt: "😀" },
    { _: "textMath", source: "x^2" },
    { _: "textSubscript", text: { _: "textPlain", text: "2" } },
  ] };
  const s = spanFromTl(rt);
  assert.equal(s.text, "Hi therebad😀x^22");
  assert.deepEqual(s.entities.map((x) => [x.kind, s.text.slice(x.offset, x.offset + x.length), x.extra ?? null]).sort(), [
    ["bold", "Hi ", null], ["code", "x^2", null], ["custom-emoji", "😀", "5"], ["italic", "there", null], ["text-url", "there", "https://e.x"],
  ]);
  let deep = { _: "textPlain", text: "x" };
  for (let i = 0; i < 40; i++) deep = { _: "textBold", text: deep };
  assert.equal(spanFromTl(deep).text, "", "nesting past the limit is dropped");
});

test("text with overlapping entities becomes nested RichText", () => {
  const rt = spanToTl({ text: "abcd", entities: [{ kind: "bold", offset: 0, length: 3 }, { kind: "italic", offset: 2, length: 2 }, { kind: "text-url", offset: 3, length: 1, extra: "javascript:x" }] });
  assert.deepEqual(rt, { _: "textConcat", texts: [
    { _: "textBold", text: { _: "textPlain", text: "ab" } },
    { _: "textBold", text: { _: "textItalic", text: { _: "textPlain", text: "c" } } },
    { _: "textItalic", text: { _: "textPlain", text: "d" } },
  ] });
  assert.deepEqual(spanToTl({ text: "", entities: [] }), { _: "textEmpty" });
  const round = spanFromTl(spanToTl({ text: "x y", entities: [{ kind: "text-url", offset: 0, length: 3, extra: "https://e.x" }, { kind: "bold", offset: 2, length: 1 }] }));
  assert.deepEqual(round.entities, [{ kind: "text-url", offset: 0, length: 3, extra: "https://e.x" }, { kind: "bold", offset: 2, length: 1 }]);
});

test("rich messages convert both ways", () => {
  const p = (t) => ({ _: "textPlain", text: t });
  const doc = docFromTl({ _: "richMessage", rtl: false, blocks: [
    { _: "pageBlockTitle", text: p("Plan") },
    { _: "pageBlockParagraph", text: { _: "textBold", text: p("Go") } },
    { _: "pageBlockList", items: [{ _: "pageListItemText", checkbox: true, checked: true, text: p("done") }, { _: "pageListItemBlocks", blocks: [{ _: "pageBlockParagraph", text: p("lead") }, { _: "pageBlockDivider" }] }] },
    { _: "pageBlockOrderedList", start: 3, items: [{ _: "pageListOrderedItemText", text: p("three") }] },
    { _: "pageBlockBlockquote", collapsed: true, text: p("q"), caption: { _: "textEmpty" } },
    { _: "pageBlockTable", bordered: true, title: { _: "textEmpty" }, rows: [{ _: "pageTableRow", cells: [{ _: "pageTableCell", header: true, alignCenter: true, text: p("H"), colspan: 2 }] }] },
    { _: "pageBlockDetails", open: false, title: p("More"), blocks: [{ _: "pageBlockPreformatted", text: p("code"), language: "js" }] },
    { _: "pageBlockButtonRow", alignCenter: true, buttons: [{ _: "pageButton", text: p("Site"), type: { _: "inlineButtonTypeUrl", url: "https://e.x" }, style: { _: "richButtonStyle", bgPrimary: true } }, { _: "pageButton", text: p("Copy"), type: { _: "inlineButtonTypeCopy", copyText: "c0de" } }] },
    { _: "pageBlockDocument", documentId: 9n, caption: { _: "pageCaption", text: p("spec"), credit: { _: "textEmpty" } } },
    { _: "pageBlockAnchor", name: "a" },
    { _: "pageBlockVideo", videoId: 1n, caption: { _: "pageCaption", text: { _: "textEmpty" }, credit: { _: "textEmpty" } } },
  ], documents: [{ _: "document", id: 9n, size: 2048, mimeType: "application/pdf", attributes: [{ _: "documentAttributeFilename", fileName: "spec.pdf" }] }] });
  assert.deepEqual(doc.blocks.map((b) => b.type), ["heading", "paragraph", "list", "list", "quote", "table", "details", "buttons", "file", "media"]);
  assert.equal(doc.blocks[2].items[1].text.text, "lead");
  assert.equal(doc.blocks[3].start, 3);
  assert.deepEqual(doc.blocks[5].rows[0][0], { text: { text: "H", entities: [] }, header: true, align: "center", colspan: 2, rowspan: 1 });
  assert.deepEqual(doc.blocks[7].buttons, [{ text: "Site", kind: "url", value: "https://e.x", style: "primary" }, { text: "Copy", kind: "copy", value: "c0de", style: "" }]);
  assert.deepEqual([doc.blocks[8].name, doc.blocks[8].size], ["spec.pdf", 2048]);
  assert.equal(plainText(doc).split("\n")[0], "Plan");
  assert.ok(plainText(doc).includes("☑ done"));
  assert.ok(plainText(doc).includes("3. three"));

  const back = blocksToTl(doc);
  assert.deepEqual(back.map((b) => b._), ["pageBlockHeading1", "pageBlockParagraph", "pageBlockList", "pageBlockOrderedList", "pageBlockBlockquote", "pageBlockTable", "pageBlockDetails", "pageBlockButtonRow"], "files and media are not re-sent");
  assert.deepEqual(back[2].items.map((i) => i._), ["pageListItemText", "pageListItemBlocks"]);
  assert.equal(back[3].start, 3);
  assert.deepEqual(back[7].buttons[0].style, { _: "richButtonStyle", bgPrimary: true, bgDanger: false, bgSuccess: false, link: false });
  assert.equal(back[7].alignCenter, true);
  assert.deepEqual(docFromTl({ _: "richMessage", blocks: back }).blocks.slice(0, 2), doc.blocks.slice(0, 2));
  assert.equal(docFromTl(null), null);
});

test("rich messages are checked before sending", () => {
  assert.match(docProblem({ blocks: [] }), /content/);
  assert.match(docProblem({ blocks: [{ type: "paragraph", text: { text: "  ", entities: [] } }] }), /empty/);
  assert.match(docProblem({ blocks: [{ type: "paragraph", text: { text: "x", entities: [] } }, { type: "buttons", buttons: [{ text: "x", kind: "url", value: "javascript:alert(1)" }] }] }), /https/);
  assert.equal(docProblem({ blocks: [{ type: "paragraph", text: { text: "x", entities: [] } }] }), null);
  assert.deepEqual(blocksToTl({ blocks: [{ type: "buttons", align: "", buttons: [{ text: "x", kind: "url", value: "javascript:1" }, { text: "", kind: "copy", value: "a" }] }] })[0].buttons, []);
});
