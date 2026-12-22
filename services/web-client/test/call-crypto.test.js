// Mirrors crates/mellogram-telegram/src/calls/{dh,emoji,signaling}.rs tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DhError, EMOJI, KEEP_COUNTERS, MAX_PACKET, RESEND_AFTER_MS, SignalingChannel, TELEGRAM_PRIME, decryptSignal, dhParams, emojiFingerprint, encryptSignal, finishCallee, gaHash, keyFingerprint, newSecret, publicValue, sharedKey, validPublic } from "../public/call-crypto.js";
import { fromHex, toHex } from "../public/crypto-sync.js";

const params = () => dhParams(3, fromHex(TELEGRAM_PRIME), 1, false);
const code = (fn) => { try { fn(); return null; } catch (e) { return e instanceof DhError ? e.code : e.message; } };

test("both sides derive the same key and fingerprint", () => {
  const p = params();
  const { secret: a, pub: gA } = newSecret(p, new Uint8Array(256).fill(7));
  const { secret: b, pub: gB } = newSecret(p);
  const callerKey = sharedKey(p, gB, a);
  const fp = keyFingerprint(callerKey);
  const calleeKey = finishCallee(p, gA, gaHash(gA), b, fp);
  assert.deepEqual(callerKey, calleeKey);
  assert.notDeepEqual(a, b);
});

test("the callee rejects a changed g_a or fingerprint", () => {
  const p = params();
  const { secret: a, pub: gA } = newSecret(p);
  const { secret: b, pub: gB } = newSecret(p);
  const fp = keyFingerprint(sharedKey(p, gB, a));
  const { pub: other } = newSecret(p);
  assert.equal(code(() => finishCallee(p, other, gaHash(gA), b, fp)), "HashMismatch");
  assert.equal(code(() => finishCallee(p, gA, gaHash(gA), b, fp ^ 1n)), "FingerprintMismatch");
});

test("small and large public values are refused", () => {
  const p = params();
  assert.ok(!validPublic(p, new Uint8Array(0)));
  assert.ok(!validPublic(p, Uint8Array.of(1)));
  assert.ok(!validPublic(p, Uint8Array.of(2)));
  const nearP = fromHex(TELEGRAM_PRIME);
  nearP[255] -= 1;
  assert.ok(!validPublic(p, nearP));
  assert.ok(!validPublic(p, new Uint8Array(257).fill(0xff)));
  assert.throws(() => sharedKey(p, Uint8Array.of(2), new Uint8Array(256).fill(1)));
  const mid = new Uint8Array(256);
  mid[0] = 0x40;
  assert.ok(validPublic(p, mid));
});

test("wrong-sized primes and generators are refused; the published prime is safe", () => {
  assert.equal(code(() => dhParams(3, new Uint8Array(128).fill(0xff), 1, false)), "BadPrime");
  assert.equal(code(() => dhParams(9, fromHex(TELEGRAM_PRIME), 1, false)), "BadGenerator");
  assert.ok(dhParams(3, fromHex(TELEGRAM_PRIME), 1, true));
  // A 2048-bit odd composite fails the safe-prime test.
  const composite = fromHex(TELEGRAM_PRIME);
  composite[255] ^= 2;
  assert.equal(code(() => dhParams(3, composite, 1, true)), "BadPrime");
});

test("the fingerprint is the low 64 bits of SHA-1, little endian; keys are left padded", () => {
  // SHA1 of 256 zero bytes is b376885ac8452b6cbf9ced81b1080bfd570d9b91.
  const le = [0xb1, 0x08, 0x0b, 0xfd, 0x57, 0x0d, 0x9b, 0x91];
  const want = BigInt.asIntN(64, le.reduceRight((n, b) => (n << 8n) | BigInt(b), 0n));
  assert.equal(keyFingerprint(new Uint8Array(256)), want);
  const k = publicValue(params(), Uint8Array.of(0, 0, 1));
  assert.equal(k[255], 3);
  assert.ok(k.subarray(0, 255).every((b) => b === 0));
});

test("emoji: 333 distinct entries, picked from the digest", () => {
  assert.equal(new Set(EMOJI).size, 333);
  assert.equal(EMOJI[0], "\u{1F609}");
  assert.equal(EMOJI[332], "\u{1F537}");
  const key = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.deepEqual(emojiFingerprint(key, new Uint8Array(256).fill(1)), [EMOJI[188], EMOJI[101], EMOJI[235], EMOJI[306]]);
  assert.notDeepEqual(emojiFingerprint(new Uint8Array(256).fill(1), new Uint8Array(256).fill(2)), emojiFingerprint(new Uint8Array(256).fill(1), new Uint8Array(256).fill(3)));
});

const key = () => Uint8Array.from({ length: 256 }, (_, i) => i);
const pair = () => [new SignalingChannel(key(), true), new SignalingChannel(key(), false)];
const b = (s) => new TextEncoder().encode(s);
const s = (list) => list.map((x) => new TextDecoder().decode(x));

test("signalling matches an independent implementation", () => {
  const plain = Uint8Array.of(0, 0, 0, 1, 0x7f, 0, 0, 0, 2, 0x68, 0x69);
  const packet = encryptSignal(key(), true, plain);
  assert.equal(toHex(packet), "3f6b636e384ab3e5c229a51ef42dc73f6c0744a4c3633a38845537");
  assert.deepEqual(decryptSignal(key(), false, packet), plain);
  assert.equal(decryptSignal(key(), true, packet), null, "directions use different keys");
});

test("tampered packets are dropped", () => {
  const packet = encryptSignal(key(), true, Uint8Array.of(0, 0, 0, 1, 0xfe));
  packet[packet.length - 1] ^= 1;
  assert.equal(decryptSignal(key(), false, packet), null);
  assert.equal(decryptSignal(key(), false, packet.subarray(0, 10)), null);
});

test("messages arrive once and get acked", () => {
  const [a, bb] = pair();
  const p = a.send(b('{"@type":"offer"}'), 1000);
  const got = bb.receive(p, 1000);
  assert.deepEqual(s(got.messages), ['{"@type":"offer"}']);
  assert.ok(got.replyNow);
  assert.equal(bb.receive(p, 1001).messages.length, 0, "a repeat is ignored");
  assert.ok(a.hasUnacked());
  const ack = bb.service(1002);
  assert.equal(a.receive(ack, 1002).messages.length, 0);
  assert.ok(!a.hasUnacked());
  assert.equal(bb.service(1003), null);
});

test("unacked messages are resent and deduplicated", () => {
  const [a, bb] = pair();
  a.send(b("one"), 0); // lost on the way
  assert.ok(!a.serviceDue(1000));
  assert.ok(a.serviceDue(RESEND_AFTER_MS + 1));
  const resend = a.service(RESEND_AFTER_MS + 1);
  assert.deepEqual(s(bb.receive(resend, 0).messages), ["one"]);
  const again = a.service(2 * RESEND_AFTER_MS + 2);
  assert.equal(bb.receive(again, 0).messages.length, 0);
});

test("queued messages go out in order, both directions work at once", () => {
  let [a, bb] = pair();
  a.send(b("1"), 0);
  const p = a.send(b("2"), 10);
  assert.deepEqual(s(bb.receive(p, 10).messages), ["1", "2"]);
  [a, bb] = pair();
  const pa = a.send(b("from caller"), 0);
  const pb = bb.send(b("from callee"), 0);
  assert.deepEqual(s(bb.receive(pa, 0).messages), ["from caller"]);
  assert.deepEqual(s(a.receive(pb, 0).messages), ["from callee"]);
  const pb2 = bb.send(b("two"), 5);
  assert.deepEqual(s(a.receive(pb2, 5).messages), ["two"]);
  a.service(6);
  assert.ok(a.unacked.length <= 1);
});

test("oversized and malformed input is refused; old counters are forgotten but rejected", () => {
  const [a, bb] = pair();
  assert.throws(() => a.send(new Uint8Array(MAX_PACKET).fill(0x78), 0), /too large/);
  assert.equal(bb.receive(encryptSignal(key(), true, Uint8Array.of(0, 0, 0, 9, 0xff)), 0).messages.length, 0);
  assert.equal(bb.receive(encryptSignal(key(), true, Uint8Array.of(0, 0, 0, 10, 0x7f, 0, 0, 0, 50, 1)), 0).messages.length, 0);
  const [, c] = pair();
  assert.ok(c.registerIncoming(100));
  assert.ok(!c.registerIncoming(100));
  assert.ok(!c.registerIncoming(100 - KEEP_COUNTERS));
  assert.ok(c.registerIncoming(99));
  assert.ok(c.registerIncoming(500));
  assert.ok(c.incoming.every((x) => x + KEEP_COUNTERS > 500));
});
