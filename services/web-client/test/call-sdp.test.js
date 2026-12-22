// Mirrors crates/mellogram-telegram/src/calls/sdp.rs tests (same fixtures).
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAnswer, joinPayload, localParams, mungeOffer, serverParams, videoConstraints } from "../public/call-sdp.js";
import { OFFER, SERVER, VIDEO_OFFER } from "./fixtures/sdp.js";

test("local params come from the offer", () => {
  const p = localParams(OFFER);
  assert.equal(p.ufrag, "AbCd");
  assert.equal(p.pwd, "0123456789abcdefghijklmn");
  assert.deepEqual(p.fingerprints, [{ hash: "sha-256", fingerprint: "7A:6B:1C:2D", setup: "passive" }]);
  assert.equal(p.audioSsrc, 2843690421);
  assert.deepEqual(p.videoSsrcs, []);
});

test("the join payload uses signed SSRCs", () => {
  const v = JSON.parse(joinPayload(localParams(OFFER)));
  assert.equal(v.ssrc, 2843690421 | 0);
  assert.equal(v.ufrag, "AbCd");
  assert.equal(v.fingerprints[0].setup, "passive");
  assert.equal(v["ssrc-groups"], undefined);
  const video = JSON.parse(joinPayload(localParams(VIDEO_OFFER)));
  assert.equal(video.ssrc, 111, "a presentation without sound uses its video source");
  assert.deepEqual(video["ssrc-groups"][0], { semantics: "FID", sources: [111, 222] });
});

test("server params parse strings and numbers", () => {
  const s = serverParams(SERVER);
  assert.equal(s.ufrag, "srv");
  assert.equal(s.candidates.length, 2);
  assert.equal(s.candidates[1].relAddr, "10.0.0.1");
  assert.equal(s.video.payloadTypes.length, 4);
  assert.deepEqual(s.video.payloadTypes[0].feedback, ["goog-remb", "nack", "nack pli"]);
  assert.deepEqual(s.video.payloadTypes[1].parameters, [["apt", "100"]]);
  assert.deepEqual(s.video.serverSources, [0xffffffff]);
  assert.equal(s.stream, false);
  assert.equal(serverParams('{"stream":true}').stream, true);
  assert.throws(() => serverParams("nope"));
  assert.throws(() => serverParams('{"transport":{"ufrag":"a","pwd":"b","fingerprints":[]}}'));
});

test("hostile server values cannot inject SDP lines", () => {
  assert.throws(() => serverParams('{"transport":{"ufrag":"a\\r\\na=evil","pwd":"p","fingerprints":[{"hash":"sha-256","fingerprint":"1"}],"candidates":[]}}'));
  const s = serverParams('{"transport":{"ufrag":"a","pwd":"p","fingerprints":[{"hash":"sha-256","fingerprint":"1"}],"candidates":[{"ip":"1.2.3.4\\r\\na=x","port":"1"}]}}');
  assert.deepEqual(s.candidates, []);
});

test("audio is munged to Opus and the server's extension ids", () => {
  const m = mungeOffer(OFFER, null);
  assert.ok(m.includes("m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"));
  assert.ok(!m.includes("red/48000"));
  assert.ok(!m.includes("sdes:mid"));
  assert.ok(m.includes("a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level"));
  assert.ok(m.includes("a=fmtp:111 minptime=10;useinbandfec=1"));
  assert.ok(m.includes("m=application 9 UDP/DTLS/SCTP webrtc-datachannel"));
  assert.deepEqual(localParams(m), localParams(OFFER));
});

test("video is renumbered to the server's payload types", () => {
  const s = serverParams(SERVER);
  const m = mungeOffer(VIDEO_OFFER, s.video);
  assert.ok(m.includes("m=video 9 UDP/TLS/RTP/SAVPF 100 101 104 105\r\n"), m);
  assert.ok(m.includes("a=rtpmap:100 VP8/90000"));
  assert.ok(m.includes("a=fmtp:101 apt=100"));
  assert.ok(m.includes("a=fmtp:105 apt=104"));
  assert.ok(m.includes("a=rtcp-fb:100 nack"));
  assert.ok(!m.includes("AV1"));
  assert.ok(m.includes("a=extmap:13 urn:3gpp:video-orientation"));
  assert.ok(m.includes("a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01"));
  assert.ok(m.includes("a=ssrc-group:FID 111 222"));
});

test("the answer mirrors the offer with the server's transport", () => {
  const s = serverParams(SERVER);
  const a = buildAnswer(mungeOffer(OFFER, null), s, [{ mid: "2", ssrcs: [555], groups: [], stream: "peer-42" }]);
  assert.ok(a.startsWith("v=0\r\n"));
  assert.ok(a.includes("a=group:BUNDLE 0 1 2"));
  assert.equal(a.split("a=setup:active").length - 1, 3);
  assert.ok(a.includes("a=ice-ufrag:srv"));
  assert.ok(a.includes("a=fingerprint:sha-256 11:22:33"));
  assert.ok(a.includes("a=candidate:1 1 udp 2130706431 149.154.167.1 32000 typ host generation 0"));
  assert.ok(a.includes("typ srflx raddr 10.0.0.1 rport 5 generation 0"));
  const first = a.slice(a.indexOf("a=mid:0"), a.indexOf("m=application"));
  assert.ok(first.includes("a=recvonly"));
  assert.ok(first.includes("a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level"));
  assert.ok(first.includes("a=rtpmap:111 opus/48000/2"));
  assert.ok(a.includes("m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"));
  assert.ok(a.includes("a=sctp-port:5000"));
  const third = a.slice(a.indexOf("a=mid:2"));
  assert.ok(third.includes("a=sendonly"));
  assert.ok(third.includes("a=ssrc:555 cname:peer-42"));
  assert.ok(third.includes("a=ssrc:555 msid:peer-42 audio555"));
});

test("unmapped receive sections are inactive and rejected ones stay rejected", () => {
  const s = serverParams(SERVER);
  const offer = mungeOffer(OFFER, null);
  assert.ok(buildAnswer(offer, s, []).slice(buildAnswer(offer, s, []).indexOf("a=mid:2")).includes("a=inactive"));
  const rejected = offer.replace("m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:2", "m=audio 0 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:2");
  const a = buildAnswer(rejected, s, []);
  assert.ok(a.includes("a=group:BUNDLE 0 1\r\n"));
  assert.ok(a.includes("m=audio 0 "));
});

test("video answers use the server's codecs and groups; broadcasts are not answered", () => {
  const s = serverParams(SERVER);
  const offer = mungeOffer(VIDEO_OFFER.replace("a=sendonly", "a=recvonly"), s.video);
  const a = buildAnswer(offer, s, [{ mid: "0", ssrcs: [10, 11], groups: [{ semantics: "FID", sources: [10, 11] }], stream: "p1" }]);
  assert.ok(a.includes("m=video 9 UDP/TLS/RTP/SAVPF 100 101 104 105"));
  assert.ok(a.includes("a=fmtp:101 apt=100"));
  assert.ok(a.includes("a=rtcp-fb:100 nack pli"));
  assert.ok(a.includes("a=ssrc-group:FID 10 11"));
  assert.ok(a.includes("a=sendonly"));
  assert.ok(a.includes("a=extmap:13 urn:3gpp:video-orientation"));
  assert.throws(() => buildAnswer(OFFER, serverParams('{"stream":true}'), []));
});

test("the constraints message; garbage is refused", () => {
  const v = JSON.parse(videoConstraints([["ep1", 720], ["ep2", 180]]));
  assert.equal(v.colibriClass, "ReceiverVideoConstraints");
  assert.deepEqual(v.onStageEndpoints, ["ep1"]);
  assert.equal(v.constraints.ep2.maxHeight, 180);
  assert.equal(v.defaultConstraints.maxHeight, 0);
  assert.throws(() => localParams("hello"));
  assert.throws(() => mungeOffer("", null));
  assert.throws(() => localParams("v=0\r\nm=audio 9 RTP/AVP 0\r\n"));
});
