// Mirrors crates/mellogram-telegram/src/calls.rs helper tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { audioSources, fmtDuration, iceServers, mediaState, mediaStateText, parseSignal, protocol, reasonName } from "../public/call-tools.js";

test("the protocol offers the WebRTC library", () => {
  const p = protocol();
  assert.ok(p.udpP2p && p.udpReflector);
  assert.deepEqual(p.libraryVersions, ["10.0.0"]);
  assert.deepEqual([p.minLayer, p.maxLayer], [65, 92]);
});

test("ICE servers skip reflectors and bad hosts", () => {
  const s = iceServers([
    { _: "phoneConnection", ip: "1.2.3.4", ipv6: "", port: 500, peerTag: new Uint8Array(16) },
    { _: "phoneConnectionWebrtc", turn: true, stun: false, ip: "5.6.7.8", ipv6: "2001:db8::1", port: 3478, username: "u", password: "p" },
    { _: "phoneConnectionWebrtc", turn: false, stun: true, ip: "9.9.9.9", ipv6: "", port: 3478, username: "", password: "" },
    { _: "phoneConnectionWebrtc", turn: true, stun: false, ip: "bad host?", ipv6: "", port: 1, username: "u", password: "p" },
    { _: "phoneConnectionWebrtc", turn: true, stun: false, ip: "1.1.1.1", ipv6: "", port: 70000, username: "u", password: "p" },
  ]);
  assert.equal(s.length, 2);
  assert.deepEqual(s[0].urls, ["turn:5.6.7.8:3478", "turn:[2001:db8::1]:3478"]);
  assert.equal(s[0].credential, "p");
  assert.deepEqual(s[1].urls, ["stun:9.9.9.9:3478"]);
  assert.equal(s[1].username, undefined);
});

test("reasons, durations and media state", () => {
  assert.equal(reasonName({ _: "phoneCallDiscardReasonMissed" }), "missed");
  assert.equal(reasonName({ _: "phoneCallDiscardReasonBusy" }), "busy");
  assert.equal(reasonName(null), "ended");
  assert.equal(fmtDuration(75), "1:15");
  assert.equal(fmtDuration(3725), "1:02:05");
  assert.equal(fmtDuration(-3), "0:00");
  assert.deepEqual(mediaState({ muted: true, camera: true }), { "@type": "MediaState", muted: true, lowBattery: false, videoState: "active", videoRotation: 0, screencastState: "inactive" });
  assert.equal(mediaStateText({ muted: true, lowBattery: true }, "Ada"), "Ada is muted · Ada's battery is low");
});

test("signalling JSON is checked", () => {
  const e = (o) => new TextEncoder().encode(typeof o === "string" ? o : JSON.stringify(o));
  assert.deepEqual(parseSignal(e({ "@type": "offer", sdp: "v=0" })), { type: "offer", sdp: "v=0" });
  assert.deepEqual(parseSignal(e({ "@type": "candidate", sdp: "candidate:1", mid: 0, mline: 0 })), { type: "candidate", candidate: "candidate:1", mid: "0", mline: 0 });
  assert.equal(parseSignal(e("{")), null);
  assert.equal(parseSignal(e({ "@type": "offer", sdp: 5 })), null);
  assert.equal(parseSignal(e({ "@type": "evil" })), null);
  assert.equal(parseSignal(e({ "@type": "offer", sdp: "x".repeat(70000) })), null);
});

test("voice chat audio sources leave out me and those who left", () => {
  const list = [
    { peer: { userId: 1 }, source: -5 },
    { peer: { userId: 2 }, source: 7, muted: true },
    { peer: { userId: 3 }, source: 8, left: true },
    { peer: { channelId: 4 } },
  ];
  assert.deepEqual(audioSources(list, 2), [{ ssrc: 4294967291, peer: "1", muted: false }]);
});
