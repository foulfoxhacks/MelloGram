import assert from "node:assert/strict";
import { test } from "node:test";
import { describeMedia, expiresAt, fromTlEntities, toTlEntities, ttlShort, typingLabel } from "../public/secret-tools.js";

test("entities convert both ways; unsafe links and unknown kinds are dropped", () => {
  const secret = [{ type: "bold", offset: 0, length: 2 }, { type: "textUrl", offset: 2, length: 3, url: "https://a.test" }, { type: "pre", offset: 0, length: 1, language: "js" }, { type: "customEmoji", offset: 1, length: 1, documentId: 5n }];
  const tl = toTlEntities(secret);
  assert.equal(tl[0]._, "messageEntityBold");
  assert.equal(tl[1].url, "https://a.test");
  assert.deepEqual(fromTlEntities(tl), secret);
  assert.deepEqual(fromTlEntities([{ _: "messageEntityMentionName", offset: 0, length: 1 }, { _: "messageEntityTextUrl", offset: 0, length: 1, url: "javascript:x" }, { _: "messageEntityItalic", offset: 0, length: 0 }]), []);
});

test("media descriptions", () => {
  assert.equal(describeMedia({ type: "photo", w: 10, h: 20 }), "📷 Photo (10×20)");
  assert.equal(describeMedia({ type: "document", size: 2048n, attributes: [{ type: "filename", name: "a.pdf" }] }), "📄 a.pdf (2 KB)");
  assert.equal(describeMedia({ type: "document", size: 1n, attributes: [{ type: "audio", voice: true, duration: 4 }] }), "🎤 Voice message, 4s");
  assert.equal(describeMedia({ type: "externalDocument", attributes: [{ type: "sticker", alt: "😀" }] }), "😀 Sticker");
  assert.equal(describeMedia({ type: "geo", lat: 1, long: 2 }), "📍 Location 1.00000, 2.00000");
  assert.equal(describeMedia(null), "");
});

test("timers and typing", () => {
  assert.equal(ttlShort(0), "");
  assert.equal(ttlShort(30), "30s");
  assert.equal(ttlShort(3600), "1h");
  assert.equal(ttlShort(604800), "7d");
  assert.equal(expiresAt(1000, 0), null);
  assert.equal(expiresAt(1000, 5), 6000);
  assert.equal(typingLabel("typing"), "typing…");
  assert.equal(typingLabel("cancel"), "");
});
