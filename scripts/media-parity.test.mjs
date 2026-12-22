// Unit tests for the pure helpers of app/ui/media_parity.js:
//   node --test scripts/media-parity.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const P = require("../app/ui/media_parity.js");

test("timer labels", () => {
  assert.equal(P.ttlLabel(0), "Off");
  assert.equal(P.ttlLabel(P.VIEW_ONCE), "View once");
  assert.equal(P.ttlLabel(10), "10 s");
  assert.ok(P.TTL_CHOICES.every((t) => t === 0 || t === P.VIEW_ONCE || (t >= 1 && t <= 60)));
});

test("artist and title from a file name", () => {
  assert.deepEqual(P.splitFileName("Daft Punk - One More Time.mp3"), { performer: "Daft Punk", title: "One More Time" });
  assert.deepEqual(P.splitFileName("track_01.flac"), { performer: "", title: "track 01" });
});

function frame(id, text, enc = 3) {
  const body = enc === 3 ? [...new TextEncoder().encode(text)] : [...text].map((c) => c.charCodeAt(0));
  const data = [enc, ...body];
  const n = data.length;
  return [...id].map((c) => c.charCodeAt(0)).concat([(n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255, 0, 0], data);
}
function tag(ver, frames) {
  const body = frames.flat();
  const n = body.length;
  const size = [(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127];
  return new Uint8Array([0x49, 0x44, 0x33, ver, 0, 0, ...size, ...body]).buffer;
}

test("ID3v2.3 title and performer", () => {
  const t = P.parseId3(tag(3, [frame("TIT2", "Café", 3), frame("TPE1", "Band", 0), frame("TALB", "Album")]));
  assert.deepEqual(t, { title: "Café", performer: "Band" });
});

test("UTF-16 frames and garbage", () => {
  const utf16 = [1, 0xff, 0xfe, ...[..."Hi"].flatMap((c) => [c.charCodeAt(0), 0]), 0, 0];
  const n = utf16.length;
  const f = [..."TIT2"].map((c) => c.charCodeAt(0)).concat([0, 0, 0, n, 0, 0], utf16);
  assert.equal(P.parseId3(tag(3, [f])).title, "Hi");
  assert.deepEqual(P.parseId3(new Uint8Array([1, 2, 3]).buffer), {});
  assert.deepEqual(P.parseId3(new TextEncoder().encode("not a tag at all").buffer), {});
});

test("sizes and crops", () => {
  assert.deepEqual(P.fitSize(1920, 1080, 1280), { width: 1280, height: 720 });
  assert.deepEqual(P.fitSize(640, 360, 1280), { width: 640, height: 360 });
  assert.deepEqual(P.squareCrop(1280, 720), { sx: 280, sy: 0, side: 720 });
  assert.deepEqual(P.squareCrop(480, 640), { sx: 0, sy: 80, side: 480 });
});

test("recorder type prefers MP4", () => {
  assert.match(P.pickMime((t) => t.startsWith("video/mp4")), /^video\/mp4/);
  assert.equal(P.pickMime((t) => t === "video/webm"), "video/webm");
  assert.equal(P.pickMime(() => false), null);
  assert.equal(P.pickMime(() => { throw new Error("x"); }), null);
});

test("trim ranges", () => {
  assert.deepEqual(P.clampTrim(2, 30, 20), { start: 2, end: 20 });
  assert.deepEqual(P.clampTrim(5, 3, 20), { start: 5, end: 5 });
  assert.deepEqual(P.clampTrim(1, 20, 20, 10), { start: 1, end: 11 });
  assert.deepEqual(P.clampTrim(-4, "x", 8), { start: 0, end: 8 });
});

test("playlist neighbours", () => {
  assert.equal(P.neighbour([30, 10, 20], 20, 1), 30);
  assert.equal(P.neighbour([30, 10, 20], 20, -1), 10);
  assert.equal(P.neighbour([10, 20], 20, 1), null);
  assert.equal(P.neighbour([10, 20], 99, 1), null);
});
