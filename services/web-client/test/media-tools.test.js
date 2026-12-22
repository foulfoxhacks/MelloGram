import assert from "node:assert/strict";
import { test } from "node:test";
import {
  VIEW_ONCE, clampTrim, clock, fitSize, musicMeta, neighbour, parseId3, pickMime, playlistOf, roundProblem, sendKind, splitFileName,
  squareCrop, ttlCardText, ttlLabel, ttlProblem, ttlState, videoMedia,
} from "../public/media-tools.js";

const id3v23 = (frames) => {
  const body = [];
  for (const [id, text] of frames) {
    const data = [0, ...Buffer.from(text, "latin1")];
    body.push(...Buffer.from(id), 0, 0, 0, data.length, 0, 0, ...data);
  }
  const n = body.length;
  return new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, (n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f, ...body]);
};

test("ID3 tags give title and performer (v2.3 Latin-1, v2.4 UTF-8, UTF-16 BOM)", () => {
  assert.deepEqual(parseId3(id3v23([["TIT2", "Song"], ["TPE1", "Band"]])), { title: "Song", performer: "Band" });
  const utf8 = [3, ...Buffer.from("Ünïcode")];
  const v24 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 10 + utf8.length, ...Buffer.from("TIT2"), 0, 0, 0, utf8.length, 0, 0, ...utf8]);
  assert.equal(parseId3(v24).title, "Ünïcode");
  const u16 = [1, 0xff, 0xfe, ...Buffer.from("Hi", "utf16le")];
  const v23u = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 10 + u16.length, ...Buffer.from("TPE1"), 0, 0, 0, u16.length, 0, 0, ...u16]);
  assert.equal(parseId3(v23u).performer, "Hi");
  assert.deepEqual(parseId3(new Uint8Array([1, 2, 3])), {});
  assert.deepEqual(parseId3(new Uint8Array(20).fill(0x49)), {});
});

test("file names fill in missing tags", () => {
  assert.deepEqual(splitFileName("Artist - Title.mp3"), { performer: "Artist", title: "Title" });
  assert.deepEqual(splitFileName("just_a_track.flac"), { performer: "", title: "just a track" });
  assert.deepEqual(musicMeta("A - B.mp3", id3v23([["TIT2", "Tagged"]])), { title: "Tagged", performer: "A" });
  assert.equal(musicMeta("", null).title, "Unknown track");
});

test("timers follow Telegram's rules", () => {
  assert.equal(ttlLabel(0), "Off");
  assert.equal(ttlLabel(VIEW_ONCE), "View once");
  assert.equal(ttlLabel(10), "10 s");
  assert.equal(ttlProblem(0, { chatKind: "group" }), null);
  assert.match(ttlProblem(10, { chatKind: "group" }), /private chats/);
  assert.match(ttlProblem(10, { self: true }), /private chats/);
  assert.match(ttlProblem(10, { scheduled: true }), /scheduled/);
  assert.match(ttlProblem(10, { kind: "round" }), /view-once/);
  assert.equal(ttlProblem(VIEW_ONCE, { kind: "round" }), null);
  assert.match(ttlProblem(7), /listed/);
  assert.match(ttlProblem(10, { kind: "document" }), /photos and videos/);
});

test("size, crop, trim and recorder format", () => {
  assert.deepEqual(fitSize(1920, 1080, 320), { width: 320, height: 180 });
  assert.deepEqual(fitSize(100, 50, 320), { width: 100, height: 50 });
  assert.deepEqual(fitSize(0, 50, 320), { width: 0, height: 0 });
  assert.deepEqual(squareCrop(640, 480), { sx: 80, sy: 0, side: 480 });
  assert.deepEqual(clampTrim(2, 30, 20, 10), { start: 2, end: 12 });
  assert.deepEqual(clampTrim(-5, 0, 8), { start: 0, end: 8 });
  assert.equal(pickMime((t) => t === "video/webm"), "video/webm");
  assert.equal(pickMime((t) => t.startsWith("video/mp4")), "video/mp4;codecs=avc1.42E01E,mp4a.40.2");
  assert.equal(pickMime(() => { throw new Error("x"); }), null);
});

test("what a picked file is sent as", () => {
  assert.equal(sendKind({ type: "image/jpeg" }), "photo");
  assert.equal(sendKind({ type: "image/gif" }), "document");
  assert.equal(sendKind({ type: "video/mp4" }), "video");
  assert.equal(sendKind({ type: "video/mp4" }, { asFile: true }), "document");
  assert.equal(sendKind({ type: "audio/mpeg" }), "audio");
  assert.equal(sendKind({ type: "" }), "document");
});

test("video media carries measured attributes, streaming for MP4, round and timer", () => {
  const v = videoMedia({ file: new Uint8Array(1), fileMime: "video/mp4;codecs=avc1", duration: 3.6, width: 1280, height: 720.4, thumb: new Uint8Array(2), ttl: 10, spoiler: true, caption: "hi" });
  assert.equal(v.type, "video");
  assert.equal(v.fileMime, "video/mp4");
  assert.deepEqual([v.duration, v.width, v.height, v.supportsStreaming, v.ttlSeconds, v.spoiler, v.caption], [4, 1280, 720, true, 10, true, "hi"]);
  const r = videoMedia({ file: new Uint8Array(1), fileMime: "video/webm", duration: 5, width: 384, height: 384, round: true, spoiler: true, caption: "x" });
  assert.equal(r.isRound, true);
  assert.equal(r.supportsStreaming, false);
  assert.equal(r.spoiler, undefined);
  assert.equal(r.caption, undefined);
  assert.equal(r.fileName, "round.mp4");
});

test("round videos must be square, small and short", () => {
  assert.equal(roundProblem({ width: 384, height: 384, duration: 5 }), null);
  assert.match(roundProblem({ width: 384, height: 380, duration: 5 }), /square/);
  assert.match(roundProblem({ width: 800, height: 800, duration: 5 }), /640/);
  assert.match(roundProblem({ width: 384, height: 384, duration: 0 }), /empty/);
  assert.match(roundProblem({ width: 384, height: 384, duration: 61 }), /60/);
});

test("received self-destructing media states", () => {
  const msg = (media, o = {}) => ({ id: 5, chat: { id: 1 }, isOutgoing: false, raw: { mediaUnread: true, media }, ...o });
  assert.equal(ttlState(msg({ _: "messageMediaPhoto" })), null);
  const photo = msg({ _: "messageMediaPhoto", ttlSeconds: 10, photo: {} });
  assert.equal(ttlState(photo).state, "unopened");
  assert.equal(ttlState(photo, new Set(["1:5"])).state, "expired");
  assert.equal(ttlState(msg({ _: "messageMediaPhoto", ttlSeconds: 10 })).state, "expired");
  assert.equal(ttlState({ ...photo, raw: { ...photo.raw, mediaUnread: false } }).state, "opened");
  assert.equal(ttlState({ ...photo, isOutgoing: true }).state, "sent");
  const round = ttlState(msg({ _: "messageMediaDocument", ttlSeconds: VIEW_ONCE, round: true, document: {} }));
  assert.deepEqual([round.kind, round.viewOnce], ["round", true]);
  assert.match(ttlCardText(round), /video message · view once · Tap/);
  assert.equal(ttlCardText({ ...round, state: "expired" }), "Video message opened");
  assert.equal(ttlCardText({ kind: "photo", ttl: 5, state: "expired" }), "Photo expired");
});

test("playlist and neighbours", () => {
  const audio = (id, title) => ({ id, media: { type: "audio", title, duration: 3 }, raw: {} });
  const list = playlistOf([audio(9, "b"), { id: 7, media: { type: "photo" }, raw: {} }, audio(3, "a"), { id: 4, media: { type: "audio" }, raw: { media: { ttlSeconds: 5 } } }]);
  assert.deepEqual(list.map((t) => t.id), [3, 9]);
  assert.equal(neighbour([3, 9], 3, 1), 9);
  assert.equal(neighbour([3, 9], 9, 1), null);
  assert.equal(neighbour([3, 9], 5, 1), null);
  assert.equal(clock(65), "1:05");
  assert.equal(clock(3725), "1:02:05");
});
