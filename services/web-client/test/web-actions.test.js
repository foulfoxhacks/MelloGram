import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFormatting, toMarkup } from "../public/message-tools.js";
import { buttonAction, inlineRows, MAX_UPLOAD, planUploads } from "../public/web-actions.js";

const file = (name, type, size = 10) => ({ name, type, size });

test("pictures and files are sent as separate albums of at most ten", () => {
  const photos = Array.from({ length: 12 }, (_, i) => file(`${i}.jpg`, "image/jpeg"));
  const { albums, tooLarge } = planUploads([...photos, file("a.pdf", "application/pdf"), file("big.zip", "", MAX_UPLOAD + 1), file("empty", "", 0)]);
  assert.deepEqual(albums.map((a) => [a.length, a[0].type]), [[10, "photo"], [2, "photo"], [1, "document"]]);
  assert.deepEqual(tooLarge.map((f) => f.name), ["big.zip"]);
  assert.equal(planUploads([photos[0]], true).albums[0][0].type, "document");
});

test("bot buttons only do what they can do here", () => {
  const b = (type, o) => ({ text: "x", type: { _: type, ...o } });
  assert.equal(buttonAction(b("inlineButtonTypeCallback", { data: new Uint8Array([1]) })).kind, "callback");
  assert.equal(buttonAction(b("inlineButtonTypeCallback", { requiresPassword: true })).kind, "unsupported");
  assert.equal(buttonAction(b("inlineButtonTypeUrl", { url: "https://x.io" })).url, "https://x.io");
  assert.equal(buttonAction(b("inlineButtonTypeUrl", { url: "javascript:alert(1)" })).kind, "unsupported");
  assert.equal(buttonAction(b("inlineButtonTypeBuy")).kind, "unsupported");
  assert.equal(buttonAction({ _: "keyboardButtonCallback", text: "x", data: new Uint8Array([1]) }).kind, "callback");
  assert.deepEqual(inlineRows({ raw: { replyMarkup: { _: "replyKeyboardMarkup", rows: [] } } }), []);
});

test("editing keeps formatting: markers survive a round trip", () => {
  for (const source of ["plain", "**bold** and __it__", "a **b __c__**", "[site](https://x.io) `code`", "||s|| ~~t~~"]) {
    const { text, entities } = parseFormatting(source);
    assert.equal(toMarkup(text, entities), source);
  }
});
