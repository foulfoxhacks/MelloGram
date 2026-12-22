// Mirrors crates/mellogram-secret tests (crypto.rs, dh.rs, seq.rs, tl.rs, chat.rs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { aesIge, bigFromBytes, bigToBytes, fromHex, sha1, sha256 } from "../public/crypto-sync.js";
import { DEFAULT_PEER_LAYER, MAX_PENDING, MY_LAYER, REKEY_AFTER_MESSAGES, REKEY_AFTER_SECS, SecretChat, SeqState, checkPublic, computeKey, decrypt, encrypt, encryptV1ForTests, generateKeyPair, kdfV2, keyFingerprint, keyPairFromSecret, msgKeyV2, paddingLen, randomI64, validateDh, visualization, visualizationGrid, visualizationHex, xFor } from "../public/secret-core.js";
import { Reader, Writer, id, readMessage, serviceMessage, textMessage, writeMessage } from "../public/secret-tl.js";

const RFC3526_2048 = "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF".toLowerCase();
const cfg = () => ({ g: 2, p: fromHex(RFC3526_2048), version: 1 });
const key = (seed) => Uint8Array.from({ length: 256 }, (_, i) => (i * 31 + seed) & 255);

// ---- crypto.rs ----

test("AES-IGE chains forward and round trips", () => {
  const k = fromHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
  const iv = new Uint8Array(32).fill(0x5a);
  const plain = Uint8Array.from({ length: 48 }, (_, i) => i);
  const c1 = aesIge(k, iv, plain);
  const changed = plain.slice();
  changed[20] ^= 1;
  const c2 = aesIge(k, iv, changed);
  assert.deepEqual(c1.subarray(0, 16), c2.subarray(0, 16));
  assert.notDeepEqual(c1.subarray(16, 32), c2.subarray(16, 32));
  assert.notDeepEqual(c1.subarray(32), c2.subarray(32));
  assert.deepEqual(aesIge(k, iv, c1, true), plain);
});

test("the KDF follows the spec layout", () => {
  const k = key(3);
  const msgKey = new Uint8Array(16).fill(0x42);
  for (const x of [0, 8]) {
    const a = sha256(msgKey, k.subarray(x, x + 36));
    const b = sha256(k.subarray(40 + x, 76 + x), msgKey);
    const got = kdfV2(k, msgKey, x);
    assert.deepEqual(got.key, Uint8Array.from([...a.subarray(0, 8), ...b.subarray(8, 24), ...a.subarray(24, 32)]));
    assert.deepEqual(got.iv, Uint8Array.from([...b.subarray(0, 8), ...a.subarray(8, 24), ...b.subarray(24, 32)]));
  }
});

test("round trip in both directions, and x matters", () => {
  const k = key(1);
  const payload = new TextEncoder().encode("0123456789abcdef0123");
  for (const originator of [true, false]) {
    const ct = encrypt(k, originator, payload);
    assert.equal((ct.length - 24) % 16, 0);
    const { plain, version } = decrypt(k, originator, ct, false);
    assert.deepEqual(plain, payload);
    assert.equal(version, 2);
    assert.throws(() => decrypt(k, !originator, ct, false));
  }
});

test("padding is always in range", () => {
  for (let len = 0; len < 200; len += 4) for (let i = 0; i < 8; i++) {
    const p = paddingLen(len);
    assert.ok(p >= 12 && p <= 1024);
    assert.equal((4 + len + p) % 16, 0);
  }
});

test("tampering fails closed", () => {
  const k = key(2);
  const ct = encrypt(k, true, Uint8Array.of(1, 2, 3, 4));
  for (let i = 8; i < ct.length; i++) {
    const bad = ct.slice();
    bad[i] ^= 1;
    assert.throws(() => decrypt(k, true, bad, false), undefined, `byte ${i}`);
  }
  assert.throws(() => decrypt(key(9), true, ct, false));
  assert.throws(() => decrypt(k, true, ct.subarray(0, ct.length - 1), false));
  assert.throws(() => decrypt(k, true, ct.subarray(0, 30), false));
});

test("a crafted length field is rejected even with a valid msg_key", () => {
  const k = key(4);
  const x = xFor(true);
  const craft = (len) => {
    const plain = new Uint8Array(32);
    new DataView(plain.buffer).setUint32(0, len, true);
    const mk = msgKeyV2(k, x, plain);
    const kk = kdfV2(k, mk, x);
    const fp = new Uint8Array(8);
    new DataView(fp.buffer).setBigInt64(0, keyFingerprint(k), true);
    return Uint8Array.from([...fp, ...mk, ...aesIge(kk.key, kk.iv, plain)]);
  };
  assert.throws(() => decrypt(k, true, craft(100), false));
  assert.throws(() => decrypt(k, true, craft(24), false), /padding/);
});

test("legacy MTProto 1.0 only when allowed", () => {
  const k = key(5);
  const ct = encryptV1ForTests(k, Uint8Array.of(9, 9, 9, 9, 8, 8, 8, 8));
  assert.throws(() => decrypt(k, false, ct, false));
  const { plain, version } = decrypt(k, false, ct, true);
  assert.deepEqual(plain, Uint8Array.of(9, 9, 9, 9, 8, 8, 8, 8));
  assert.equal(version, 1);
});

test("the fingerprint is the low 64 bits of SHA-1", () => {
  const k = key(6);
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, keyFingerprint(k), true);
  assert.deepEqual(b, sha1(k).subarray(12, 20));
});

// ---- dh.rs ----

test("a known safe prime validates and bad ones do not", () => {
  const p = cfg().p;
  assert.ok(validateDh(2, p, 1));
  assert.throws(() => validateDh(9, p, 1));
  const bad = p.slice();
  bad[255] ^= 2;
  assert.throws(() => validateDh(2, bad, 1));
  assert.throws(() => validateDh(2, p.subarray(1), 1));
});

test("public value range checks", () => {
  const c = cfg();
  const p = bigFromBytes(c.p);
  const enc = (v) => bigToBytes(v, 256);
  const low = 1n << 1984n;
  assert.throws(() => checkPublic(enc(1n), c.p));
  assert.throws(() => checkPublic(enc(2n), c.p));
  assert.throws(() => checkPublic(enc(p - 1n), c.p));
  assert.throws(() => checkPublic(enc(p), c.p));
  checkPublic(enc(low), c.p);
  assert.throws(() => checkPublic(enc(low - 1n), c.p));
  checkPublic(enc(p - low), c.p);
  assert.throws(() => checkPublic(enc(p - low + 1n), c.p));
});

test("both sides derive the same key; a small exponent is refused", () => {
  const c = cfg();
  const a = generateKeyPair(c, new Uint8Array(256).fill(0x55));
  const b = generateKeyPair(c, new Uint8Array(256).fill(0x66));
  const ka = computeKey(a, b.public, c);
  assert.deepEqual(ka, computeKey(b, a.public, c));
  assert.throws(() => computeKey(a, new Uint8Array(256), c));
  const s = new Uint8Array(256);
  s[255] = 3;
  const small = keyPairFromSecret(s, c);
  assert.equal(small.public[255], 8);
  const other = new Uint8Array(256);
  other[255] = 32;
  assert.throws(() => computeKey(small, other, c));
});

test("visualisation layout", () => {
  const raw = new Uint8Array(256);
  raw[0] = 1;
  const v = visualization(raw, raw);
  assert.deepEqual(v.subarray(0, 16), sha1(raw).subarray(0, 16));
  assert.deepEqual(v.subarray(16), sha256(raw).subarray(0, 20));
  const grid = visualizationGrid(v);
  assert.equal(grid.length, 144);
  assert.ok(grid.every((c) => c < 4));
  assert.equal(grid[0], v[0] >> 6);
  assert.equal(visualizationHex(v).split(" ").length, 9);
});

// ---- seq.rs ----

test("seq parity per role", () => {
  const creator = new SeqState(true);
  const other = new SeqState(false);
  assert.deepEqual(creator.nextOutgoing(), [0, 1]);
  assert.deepEqual(creator.nextOutgoing(), [0, 3]);
  assert.deepEqual(other.nextOutgoing(), [1, 0]);
  assert.equal(other.classify(0, 1, []), "in-order");
  assert.equal(other.classify(0, 3, []), "in-order");
  assert.deepEqual(other.nextOutgoing(), [5, 2]);
  assert.equal(creator.classify(1, 0, []), "in-order");
  assert.equal(creator.classify(5, 2, []), "in-order");
  assert.equal(creator.currentInSeqNo(), 4);
});

test("wrong parity and impossible acks abort; duplicates and backwards acks", () => {
  const s = new SeqState(true);
  s.nextOutgoing();
  assert.throws(() => s.classify(0, 1, []));
  assert.throws(() => s.classify(0, 0, []));
  assert.throws(() => s.classify(5, 0, []));
  assert.throws(() => s.classify(-1, 0, []));
  assert.equal(s.classify(3, 0, []), "in-order");
  const d = new SeqState(false);
  assert.equal(d.classify(0, 1, []), "in-order");
  assert.equal(d.classify(0, 1, []), "duplicate");
  assert.equal(d.classify(0, 3, []), "in-order");
  assert.equal(d.classify(0, 1, []), "duplicate");
  const b = new SeqState(false);
  b.nextOutgoing(); b.nextOutgoing();
  assert.equal(b.classify(2, 1, []), "in-order");
  assert.throws(() => b.classify(0, 3, []));
});

test("a gap queues one request and drains in order; a second hole gets its own", () => {
  const s = new SeqState(false);
  const p = (t) => new TextEncoder().encode(t);
  assert.equal(s.classify(0, 1, p("1")), "in-order");
  assert.deepEqual(s.classify(0, 7, p("7")), { queued: true, resend: [3, 5] });
  assert.deepEqual(s.classify(0, 9, p("9")), { queued: true, resend: null });
  assert.equal(s.takeReady(), null);
  assert.equal(s.classify(0, 3, p("3")), "in-order");
  assert.equal(s.takeReady(), null);
  assert.equal(s.classify(0, 5, p("5")), "in-order");
  assert.deepEqual(s.takeReady(), p("7"));
  assert.deepEqual(s.takeReady(), p("9"));
  assert.equal(s.takeReady(), null);
  assert.ok(s.gapless());
  assert.equal(s.resendRequested, null);
  assert.equal(s.currentInSeqNo(), 11);
  assert.equal(s.classify(0, 7, p("7")), "duplicate");
  const t = new SeqState(false);
  assert.deepEqual(t.classify(0, 5, p("5")), { queued: true, resend: [1, 3] });
  assert.deepEqual(t.classify(0, 11, p("11")), { queued: true, resend: null });
  t.classify(0, 1, p("1"));
  t.classify(0, 3, p("3"));
  assert.deepEqual(t.takeReady(), p("5"));
  assert.equal(t.takeReady(), null);
  assert.equal(t.resendRequested, null);
  assert.deepEqual(t.nextHole(), [7, 9]);
  assert.deepEqual(t.classify(0, 13, p("13")), { queued: true, resend: null });
});

test("resend requests are validated; pending is bounded", () => {
  const s = new SeqState(true);
  for (let i = 0; i < 4; i++) s.nextOutgoing();
  s.checkResend(3, 5);
  s.checkResend(1, 7);
  assert.throws(() => s.checkResend(1, 9));
  assert.throws(() => s.checkResend(2, 4));
  assert.throws(() => s.checkResend(5, 3));
  const b = new SeqState(false);
  for (let i = 0; i < MAX_PENDING; i++) b.classify(0, 3 + 2 * i, []);
  assert.throws(() => b.classify(0, 3 + 2 * MAX_PENDING, []));
});

// ---- tl.rs ----

test("TL strings pad to four and use the long form", () => {
  let w = new Writer(); w.string("abc");
  assert.deepEqual(w.buf, Uint8Array.of(3, 97, 98, 99));
  w = new Writer(); w.bytes(Uint8Array.of(1, 2, 3, 4));
  assert.equal(w.buf.length, 8);
  const long = new Uint8Array(300).fill(0x5a);
  w = new Writer(); w.bytes(long);
  assert.deepEqual(w.buf.subarray(0, 4), Uint8Array.of(254, 0x2c, 1, 0));
  assert.equal(w.buf.length % 4, 0);
  assert.deepEqual(new Reader(w.buf).bytes(), long);
});

test("constructor ids match the published schema bytes; messages round trip", () => {
  let w = new Writer();
  writeMessage(w, serviceMessage(1n, { type: "noop" }), 144);
  assert.deepEqual(w.buf.subarray(0, 4), Uint8Array.of(0x60, 0x41, 0x16, 0x73));
  assert.deepEqual(w.buf.subarray(12, 16), Uint8Array.of(0x63, 0xdd, 0x2f, 0xa8));
  w = new Writer();
  writeMessage(w, textMessage(2n, "hi"), 144);
  assert.deepEqual(w.buf.subarray(0, 4), Uint8Array.of(0x74, 0x46, 0xcc, 0x91));
  const full = textMessage(-5n, "hello **world**", {
    ttl: 30, replyToRandomId: 77n, viaBotName: "bot", groupedId: 9n, silent: true, noWebpage: true,
    entities: [{ type: "bold", offset: 6, length: 9 }, { type: "textUrl", offset: 0, length: 5, url: "https://x.test" }, { type: "customEmoji", offset: 1, length: 1, documentId: 123n }, { type: "pre", offset: 0, length: 1, language: "js" }],
    media: { type: "document", thumb: new Uint8Array(0), thumbW: 0, thumbH: 0, mime: "application/pdf", size: 5000000000n, file: { key: new Uint8Array(32).fill(7), iv: new Uint8Array(32).fill(9) }, attributes: [{ type: "filename", name: "a.pdf" }, { type: "audio", voice: true, duration: 3, title: null, performer: null, waveform: Uint8Array.of(1, 2) }], caption: "" },
  });
  w = new Writer();
  writeMessage(w, full, 144);
  const r = new Reader(w.buf);
  assert.deepEqual(readMessage(r), full);
  assert.equal(r.remaining, 0);
  // Old peers lose newer entities; documents over 2 GB can't go to them.
  w = new Writer();
  assert.throws(() => writeMessage(w, full, 101));
  const actions = [{ type: "setTtl", seconds: 5 }, { type: "readMessages", randomIds: [1n, -2n] }, { type: "typing", action: "recordRound" }, { type: "acceptKey", exchangeId: 3n, gB: new Uint8Array(256).fill(4), keyFingerprint: -7n }, { type: "resend", startSeqNo: 1, endSeqNo: 3 }];
  for (const action of actions) {
    w = new Writer();
    writeMessage(w, serviceMessage(4n, action), 144);
    assert.deepEqual(readMessage(new Reader(w.buf)), serviceMessage(4n, action));
  }
  assert.throws(() => readMessage(new Reader(Uint8Array.of(1, 2, 3, 4))));
  w = new Writer(); w.u32(id.MESSAGE_73); w.u32(1 << 7); w.i64(1n); w.i32(0); w.string(""); w.u32(id.VECTOR); w.i32(100000);
  assert.throws(() => readMessage(new Reader(w.buf)), /vector/);
});

// ---- chat.rs ----

function pair() {
  const c = cfg();
  const aPair = generateKeyPair(c, new Uint8Array(256).fill(1));
  const a = SecretChat.outgoing(7, 70n, 2, c, aPair, 1000);
  const b = SecretChat.incoming(7, 70n, 1, aPair.public, c, 1000);
  const { gB, fingerprint, notes } = b.accept(new Uint8Array(256).fill(2), 1000);
  const aNotes = a.complete(gB, fingerprint, 1000);
  assert.ok(a.isReady() && b.isReady());
  assert.deepEqual(a.visualization, b.visualization);
  for (const n of notes) assert.ok(a.receive(n.data, 1001).events.some((e) => e.type === "peerLayer" && e.layer === MY_LAYER));
  for (const n of aNotes) b.receive(n.data, 1001);
  assert.equal(a.peerLayer, MY_LAYER);
  assert.equal(b.peerLayer, MY_LAYER);
  return [a, b];
}
const text = (s) => textMessage(randomI64(), s);
const texts = (r) => r.events.filter((e) => e.type === "message").map((e) => e.message.message);

test("key exchange and messages both ways", () => {
  const [a, b] = pair();
  assert.deepEqual(texts(b.receive(a.encrypt(text("hi b")).data, 2000)), ["hi b"]);
  assert.deepEqual(texts(a.receive(b.encrypt(text("hi a")).data, 2000)), ["hi a"]);
});

test("a fingerprint mismatch on completion is refused", () => {
  const c = cfg();
  const aPair = generateKeyPair(c, new Uint8Array(256).fill(1));
  const a = SecretChat.outgoing(1, 1n, 2, c, aPair, 0);
  const b = SecretChat.incoming(1, 1n, 1, aPair.public, c, 0);
  const { gB, fingerprint } = b.accept(new Uint8Array(0), 0);
  assert.throws(() => a.complete(gB, fingerprint ^ 1n, 0));
  assert.ok(!a.isReady());
});

test("replays are dropped; tampering changes nothing", () => {
  const [a, b] = pair();
  const m = a.encrypt(text("once"));
  assert.deepEqual(texts(b.receive(m.data, 0)), ["once"]);
  const again = b.receive(m.data, 0);
  assert.equal(again.events.length, 0);
  assert.equal(again.aborted, null);
  const m2 = a.encrypt(text("secret"));
  const before = JSON.stringify(b.toJSON().seq);
  const bad = m2.data.slice();
  bad[bad.length - 1] ^= 0x80;
  assert.throws(() => b.receive(bad, 0));
  assert.equal(JSON.stringify(b.toJSON().seq), before);
  assert.deepEqual(texts(b.receive(m2.data, 0)), ["secret"]);
});

test("lost messages trigger one resend and are recovered", () => {
  const [a, b] = pair();
  const m1 = a.encrypt(text("1"));
  a.encrypt(text("2"));
  a.encrypt(text("3"));
  const m4 = a.encrypt(text("4"));
  const m5 = a.encrypt(text("5"));
  assert.deepEqual(texts(b.receive(m1.data, 0)), ["1"]);
  const r = b.receive(m4.data, 0);
  assert.equal(texts(r).length, 0);
  assert.equal(r.replies.length, 1);
  assert.equal(b.receive(m5.data, 0).replies.length, 0);
  const answer = a.receive(r.replies[0].data, 0);
  assert.equal(answer.replies.length, 2);
  assert.deepEqual(texts(b.receive(answer.replies[0].data, 0)), ["2"]);
  assert.deepEqual(texts(b.receive(answer.replies[1].data, 0)), ["3", "4", "5"]);
  assert.ok(b.seq.gapless());
});

test("an unsatisfiable resend aborts and wipes the key", () => {
  const [a, b] = pair();
  const req = b.encrypt(serviceMessage(1n, { type: "resend", startSeqNo: 101, endSeqNo: 201 }));
  const r = a.receive(req.data, 0);
  assert.ok(r.aborted);
  assert.equal(a.status, "closed");
  assert.equal(a.keyFingerprint(), null);
});

test("ttl, typing, delete, screenshot, read and flush events", () => {
  const [a, b] = pair();
  for (const [action, want] of [
    [{ type: "setTtl", seconds: 30 }, { type: "setTtl", seconds: 30 }],
    [{ type: "typing", action: "typing" }, { type: "typing", action: "typing" }],
    [{ type: "deleteMessages", randomIds: [5n] }, { type: "delete", randomIds: [5n] }],
    [{ type: "screenshot", randomIds: [] }, { type: "screenshot", randomIds: [] }],
    [{ type: "readMessages", randomIds: [9n] }, { type: "read", randomIds: [9n] }],
    [{ type: "flushHistory" }, { type: "flush" }],
  ]) {
    const m = a.encrypt(serviceMessage(randomI64(), action));
    assert.ok(m.service);
    assert.deepEqual(b.receive(m.data, 0).events, [want]);
  }
  assert.equal(b.ttl, 30);
});

test("layer negotiation uses the lower layer", () => {
  const [a, b] = pair();
  b.myLayer = 101;
  const [inSeqNo, outSeqNo] = b.seq.nextOutgoing();
  const entry = { outSeqNo, inSeqNo, layer: 101, message: serviceMessage(77n, { type: "notifyLayer", layer: 101 }) };
  const note = b.seal(entry);
  b.sent.push(entry);
  assert.ok(a.receive(note.data, 0).events.some((e) => e.type === "peerLayer" && e.layer === 101));
  assert.equal(a.effectiveLayer(), 101);
  const m = a.encrypt(textMessage(1234n, "ab", { entities: [{ type: "spoiler", offset: 0, length: 1 }, { type: "bold", offset: 1, length: 1 }] }));
  const got = b.receive(m.data, 0).events[0].message;
  assert.equal(got.entities.length, 1);
});

test("an unknown body from a newer layer still advances seq", () => {
  const [a, b] = pair();
  const [inSeqNo, outSeqNo] = a.seq.nextOutgoing();
  const w = new Writer();
  w.u32(id.LAYER); w.bytes(new Uint8Array(15)); w.i32(200); w.i32(inSeqNo); w.i32(outSeqNo); w.u32(0x12345678);
  const r = b.receive(encrypt(a.key, true, w.buf), 0);
  assert.equal(r.events.at(-1).type, "unsupported");
  assert.deepEqual(texts(b.receive(a.encrypt(text("after")).data, 0)), ["after"]);
});

test("re-keying switches both sides; the visualisation stays", () => {
  const [a, b] = pair();
  const oldFp = a.keyFingerprint();
  const vis = a.visualization;
  let r = b.receive(a.startRekey().data, 0);
  assert.equal(r.replies.length, 1);
  assert.ok(b.rekeyInProgress());
  r = a.receive(r.replies[0].data, 0);
  assert.equal(r.replies.length, 1);
  assert.ok(r.events.some((e) => e.type === "rekeyed"));
  assert.notEqual(a.keyFingerprint(), oldFp);
  assert.ok(a.hasPreviousKey());
  r = b.receive(r.replies[0].data, 0);
  assert.ok(r.events.some((e) => e.type === "rekeyed"));
  assert.equal(a.keyFingerprint(), b.keyFingerprint());
  assert.equal(r.replies.length, 1);
  r = a.receive(r.replies[0].data, 0);
  assert.equal(r.events.length, 0);
  assert.ok(!a.hasPreviousKey());
  assert.deepEqual(a.visualization, vis);
  assert.deepEqual(texts(a.receive(b.encrypt(text("new key")).data, 0)), ["new key"]);
});

test("a lost commit is recovered by a message under the new key", () => {
  const [a, b] = pair();
  const accept = b.receive(a.startRekey().data, 0).replies[0];
  a.receive(accept.data, 0);
  const r = b.receive(a.encrypt(text("under new key")).data, 0);
  assert.ok(r.events.some((e) => e.type === "rekeyed"));
  assert.equal(a.keyFingerprint(), b.keyFingerprint());
});

test("simultaneous re-keying: the smaller exchange id loses", () => {
  const [a, b] = pair();
  const ra = a.startRekey();
  const rb = b.startRekey();
  const ida = a.rekey.exchangeId;
  const idb = b.rekey.exchangeId;
  const toB = b.receive(ra.data, 0);
  const toA = a.receive(rb.data, 0);
  if (ida > idb) { assert.equal(toB.replies.length, 1); assert.equal(toA.replies.length, 0); } else { assert.equal(toA.replies.length, 1); assert.equal(toB.replies.length, 0); }
});

test("a bad g_a in re-keying aborts the chat", () => {
  const [a, b] = pair();
  const gA = new Uint8Array(256);
  gA[255] = 2;
  const r = b.receive(a.encrypt(serviceMessage(5n, { type: "requestKey", exchangeId: 1n, gA })).data, 0);
  assert.ok(r.aborted);
  assert.equal(b.status, "closed");
});

test("re-keying is due after 100 messages or a week, never twice at once", () => {
  let [a] = pair();
  assert.equal(a.maybeRekey(2000), null);
  a.keyUses = REKEY_AFTER_MESSAGES + 1;
  assert.ok(a.maybeRekey(2000));
  [a] = pair();
  a.keyUses = 1;
  assert.equal(a.maybeRekey(1000 + REKEY_AFTER_SECS - 10), null);
  assert.ok(a.maybeRekey(1001 + REKEY_AFTER_SECS + 10));
  assert.throws(() => a.startRekey());
});

test("state survives serialisation; closed chats refuse everything", () => {
  const [a, b] = pair();
  const m = a.encrypt(text("before"));
  b.receive(m.data, 0);
  const b2 = SecretChat.fromJSON(JSON.parse(JSON.stringify(b.toJSON())));
  assert.equal(b2.receive(m.data, 0).events.length, 0);
  assert.deepEqual(texts(b2.receive(a.encrypt(text("after")).data, 0)), ["after"]);
  const x = a.encrypt(text("x"));
  b2.close();
  assert.throws(() => b2.receive(x.data, 0));
  assert.throws(() => b2.encrypt(text("y")));
  assert.equal(DEFAULT_PEER_LAYER, 46);
});
