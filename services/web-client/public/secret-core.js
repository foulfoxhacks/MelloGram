// Telegram secret chats (core.telegram.org/api/end-to-end), ported from
// MelloGram's own crates/mellogram-secret (crypto.rs, dh.rs, seq.rs, chat.rs).
// Network-free: a SecretChat takes the bytes Telegram delivered and returns
// bytes to send. 64-bit values are BigInt. Every check fails closed.
// Experimental: needs an external security review before it is on by default.
// test/secret.test.js mirrors the crate's tests.
import { aesIge, bigFromBytes, bigToBytes, bytesEqual, concat, fromHex, modPow, randomBytes, sha1, sha256, toHex } from "./crypto-sync.js";
import { safePrime } from "./call-crypto.js";
import { LAYER_RANDOM_BYTES, readPayload, serviceMessage, writeLayer } from "./secret-tl.js";

export const MY_LAYER = 144;
export const MIN_LAYER = 73;
export const DEFAULT_PEER_LAYER = 46;
export const REKEY_AFTER_MESSAGES = 100;
export const REKEY_AFTER_SECS = 7 * 24 * 3600;
export const SENT_LOG = 1000;
export const SEEN_IDS = 5000;
export const MAX_PENDING = 1000;

export class SecretError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}
const dhErr = (m) => new SecretError("dh", m);
const cryptoErr = (m) => new SecretError("crypto", m);
const protocolErr = (m) => new SecretError("protocol", m);
const stateErr = (m) => new SecretError("state", m);

export function randomI64() {
  for (;;) {
    const v = new DataView(randomBytes(8).buffer).getBigInt64(0, true);
    if (v !== 0n) return v;
  }
}
export const randomI32 = () => new DataView(randomBytes(4).buffer).getInt32(0, true);

// ---- crypto.rs ---------------------------------------------------------------------------

/** Last 64 bits of SHA1(key), little endian (SHA1 even under MTProto 2.0). */
export const keyFingerprint = (key) => new DataView(sha1(key).buffer).getBigInt64(12, true);
export const xFor = (senderIsOriginator) => (senderIsOriginator ? 0 : 8);
export const msgKeyV2 = (key, x, plain) => sha256(key.subarray(88 + x, 120 + x), plain).slice(8, 24);

export function kdfV2(key, msgKey, x) {
  const a = sha256(msgKey, key.subarray(x, x + 36));
  const b = sha256(key.subarray(40 + x, 76 + x), msgKey);
  return { key: concat(a.subarray(0, 8), b.subarray(8, 24), a.subarray(24, 32)), iv: concat(b.subarray(0, 8), a.subarray(8, 24), b.subarray(24, 32)) };
}

function kdfV1(key, msgKey) {
  const a = sha1(msgKey, key.subarray(0, 32));
  const b = sha1(key.subarray(32, 48), msgKey, key.subarray(48, 64));
  const c = sha1(key.subarray(64, 96), msgKey);
  const d = sha1(msgKey, key.subarray(96, 128));
  return { key: concat(a.subarray(0, 8), b.subarray(8, 20), c.subarray(4, 16)), iv: concat(a.subarray(8, 20), b.subarray(0, 8), c.subarray(16, 20), d.subarray(0, 8)) };
}

/** 12..1024 bytes of padding, making 4 + len + pad a multiple of 16. */
export function paddingLen(payloadLen) {
  const base = 12 + ((16 - ((4 + payloadLen + 12) % 16)) % 16);
  const extraBlocks = Math.floor((1024 - base) / 16);
  return base + 16 * Math.min(randomBytes(1)[0] % 16, extraBlocks);
}

/** key_fingerprint ‖ msg_key ‖ AES-IGE(length ‖ payload ‖ padding). */
export function encrypt(key, senderIsOriginator, payload) {
  const pad = paddingLen(payload.length);
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, payload.length, true);
  const plain = concat(len, payload, randomBytes(pad));
  const x = xFor(senderIsOriginator);
  const msgKey = msgKeyV2(key, x, plain);
  const k = kdfV2(key, msgKey, x);
  const fp = new Uint8Array(8);
  new DataView(fp.buffer).setBigInt64(0, keyFingerprint(key), true);
  return concat(fp, msgKey, aesIge(k.key, k.iv, plain));
}

export const messageFingerprint = (data) => (data?.length >= 8 ? new DataView(data.buffer, data.byteOffset, 8).getBigInt64(0, true) : null);

/** Returns { plain, version }; throws a crypto error otherwise. */
export function decrypt(key, senderIsOriginator, data, allowV1) {
  if (data.length < 40 || (data.length - 24) % 16 !== 0) throw cryptoErr("encrypted message has an invalid length");
  if (messageFingerprint(data) !== keyFingerprint(key)) throw cryptoErr("message was encrypted with an unknown key");
  const msgKey = data.subarray(8, 24);
  const body = data.subarray(24);
  const x = xFor(senderIsOriginator);
  const k = kdfV2(key, msgKey, x);
  const plain = aesIge(k.key, k.iv, body, true);
  if (bytesEqual(msgKeyV2(key, x, plain), msgKey)) {
    const len = new DataView(plain.buffer, plain.byteOffset, 4).getUint32(0, true);
    const pad = plain.length - 4 - len;
    if (pad < 0) throw cryptoErr("length field exceeds the message");
    if (pad < 12 || pad > 1024 || len % 4 !== 0) throw cryptoErr("padding outside 12..1024 bytes");
    return { plain: plain.slice(4, 4 + len), version: 2 };
  }
  if (allowV1) {
    const k1 = kdfV1(key, msgKey);
    const p1 = aesIge(k1.key, k1.iv, body, true);
    const len = new DataView(p1.buffer, p1.byteOffset, 4).getUint32(0, true);
    if (len % 4 === 0 && 4 + len <= p1.length && p1.length - (4 + len) < 16 && bytesEqual(sha1(p1.subarray(0, 4 + len)).subarray(4, 20), msgKey)) return { plain: p1.slice(4, 4 + len), version: 1 };
  }
  throw cryptoErr("msg_key does not match: message rejected");
}

/** Legacy MTProto 1.0 encryption, only for tests of the receive path. */
export function encryptV1ForTests(key, payload) {
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, payload.length, true);
  let plain = concat(len, payload);
  const msgKey = sha1(plain).slice(4, 20);
  const pad = (16 - (plain.length % 16)) % 16;
  plain = concat(plain, new Uint8Array(pad).fill(0x11));
  const k = kdfV1(key, msgKey);
  const fp = new Uint8Array(8);
  new DataView(fp.buffer).setBigInt64(0, keyFingerprint(key), true);
  return concat(fp, msgKey, aesIge(k.key, k.iv, plain));
}

// ---- dh.rs -------------------------------------------------------------------------------

/** A messages.dhConfig whose prime and generator passed every check. */
export function validateDh(g, p, version) {
  if (p.length !== 256 || !(p[0] & 0x80)) throw dhErr("prime is not 2048 bits");
  if (!(g >= 2 && g <= 7) || !safePrime(bigFromBytes(p), g)) throw dhErr("Telegram's DH prime or generator failed validation");
  return { g, p: Uint8Array.from(p), version };
}

const BOUND = 1n << 1984n;
/** 1 < v < p-1 and 2^1984 <= v <= p - 2^1984. */
export function checkPublic(value, pBytes) {
  const p = bigFromBytes(pBytes);
  const v = bigFromBytes(value);
  if (v <= 1n || v >= p - 1n) throw dhErr("public value outside 1 < v < p-1");
  if (v < BOUND || v > p - BOUND) throw dhErr("public value outside the safe range");
}

/** Our half: a = local random XOR the server's random, retried until g^a is valid. */
export function generateKeyPair(cfg, serverRandom = new Uint8Array(0)) {
  const p = bigFromBytes(cfg.p);
  for (let i = 0; i < 8; i++) {
    const a = randomBytes(256);
    for (let k = 0; k < 256; k++) a[k] ^= serverRandom?.[k] ?? 0;
    const pub = bigToBytes(modPow(BigInt(cfg.g), bigFromBytes(a), p), 256);
    try { checkPublic(pub, cfg.p); return { secret: a, public: pub }; } catch { /* retry */ }
  }
  throw dhErr("could not generate a valid key");
}

export function keyPairFromSecret(secret, cfg) {
  return { secret: Uint8Array.from(secret), public: bigToBytes(modPow(BigInt(cfg.g), bigFromBytes(secret), bigFromBytes(cfg.p)), 256) };
}

export function computeKey(pair, other, cfg) {
  checkPublic(other, cfg.p);
  return bigToBytes(modPow(bigFromBytes(other), bigFromBytes(pair.secret), bigFromBytes(cfg.p)), 256);
}

/** SHA1(initial key)[..16] ‖ SHA256(layer-46 key)[..20]. */
export const visualization = (initial, layer46) => concat(sha1(initial).subarray(0, 16), sha256(layer46).subarray(0, 20));
/** 144 two-bit colour indices, most significant bits first. */
export function visualizationGrid(vis) {
  const out = [];
  for (const b of vis) for (const s of [6, 4, 2, 0]) out.push((b >> s) & 3);
  return out;
}
export const visualizationHex = (vis) => toHex(vis).match(/.{1,8}/g).join(" ");

// ---- seq.rs ------------------------------------------------------------------------------

export class SeqState {
  constructor(originator) {
    this.originator = originator;
    this.outRaw = 0;
    this.inRaw = 0;
    this.peerInSeqNo = 0;
    this.pending = new Map(); // outSeqNo -> payload
    this.resendRequested = null;
  }
  get outX() { return this.originator ? 1 : 0; }
  get inX() { return this.originator ? 0 : 1; }
  nextOutgoing() { const out = 2 * this.outRaw + this.outX; this.outRaw += 1; return [this.currentInSeqNo(), out]; }
  currentInSeqNo() { return 2 * this.inRaw + this.inX; }

  /** "duplicate" | "in-order" | { queued: true, resend } ; throws protocol errors. */
  classify(inSeqNo, outSeqNo, payload) {
    if (inSeqNo < 0 || outSeqNo < 0 || inSeqNo % 2 !== this.outX || outSeqNo % 2 !== this.inX) throw protocolErr("sequence number with the wrong parity");
    if (inSeqNo > 2 * this.outRaw + this.outX) throw protocolErr("peer acknowledged messages that were never sent");
    const raw = (outSeqNo - this.inX) / 2;
    if (raw < this.inRaw) return "duplicate";
    if (inSeqNo < this.peerInSeqNo) throw protocolErr("in_seq_no went backwards");
    if (raw === this.inRaw) { this.peerInSeqNo = inSeqNo; this.inRaw += 1; return "in-order"; }
    if (this.pending.size >= MAX_PENDING) throw protocolErr("too many messages missing");
    if (!this.pending.has(outSeqNo)) this.pending.set(outSeqNo, Uint8Array.from(payload));
    return { queued: true, resend: this.nextHole() };
  }

  nextHole() {
    if (this.resendRequested || !this.pending.size) return null;
    const first = Math.min(...this.pending.keys());
    this.resendRequested = [this.currentInSeqNo(), first - 2];
    return this.resendRequested;
  }

  takeReady() {
    const want = this.currentInSeqNo();
    const payload = this.pending.get(want);
    if (!payload) return null;
    this.pending.delete(want);
    this.inRaw += 1;
    if (!this.pending.size) this.resendRequested = null;
    else if (this.resendRequested && this.currentInSeqNo() > this.resendRequested[1]) this.resendRequested = null;
    return payload;
  }

  gapless() { return this.pending.size === 0; }

  checkResend(start, end) {
    const sentUpTo = 2 * (this.outRaw - 1) + this.outX;
    if (start % 2 !== this.outX || end % 2 !== this.outX || start > end || start < 0 || end > sentUpTo) throw protocolErr("resend request for messages that cannot be resent");
  }
}

// ---- chat.rs -----------------------------------------------------------------------------

const clampLayer = (l) => Math.min(MY_LAYER, Math.max(MIN_LAYER, l));

export class SecretChat {
  constructor(fields) { Object.assign(this, fields); }

  static blank(id, accessHash, peerUserId, originator, dh, now) {
    return new SecretChat({
      id, accessHash: BigInt(accessHash), peerUserId: String(peerUserId), originator, created: now, status: "waiting", closeReason: null, dh,
      pair: null, incomingGA: null, key: null, prevKey: null, dropPrevOnNewKey: false, visualization: null,
      peerLayer: DEFAULT_PEER_LAYER, myLayer: MY_LAYER, layerNotified: false, seq: new SeqState(originator), ttl: 0,
      keyUses: 0, keySince: now, rekey: null, seen: [], seenSet: new Set(), sent: [],
    });
  }

  /** We start a chat: keep a, send g_a with messages.requestEncryption. */
  static outgoing(id, accessHash, peerUserId, dh, pair, now) {
    const c = SecretChat.blank(id, accessHash, peerUserId, true, dh, now);
    c.pair = pair;
    return c;
  }

  /** Someone asked us (encryptedChatRequested). */
  static incoming(id, accessHash, peerUserId, gA, dh, now) {
    const c = SecretChat.blank(id, accessHash, peerUserId, false, dh, now);
    c.incomingGA = Uint8Array.from(gA);
    c.status = "incoming";
    return c;
  }

  isReady() { return this.status === "ready"; }
  keyFingerprint() { return this.key ? keyFingerprint(this.key) : null; }
  effectiveLayer() { return clampLayer(this.peerLayer); }
  hasPreviousKey() { return this.prevKey != null; }
  rekeyInProgress() { return this.rekey != null; }

  installFirstKey(key, now) {
    this.visualization = visualization(key, key);
    this.key = key;
    this.keySince = now;
    this.keyUses = 0;
    this.status = "ready";
    this.pair = null;
    this.incomingGA = null;
  }

  /** Accepts an incoming request: { gB, fingerprint, notes } for messages.acceptEncryption. */
  accept(serverRandom, now) {
    if (this.status !== "incoming") throw stateErr("this chat is not waiting to be accepted");
    const pair = generateKeyPair(this.dh, serverRandom);
    const key = computeKey(pair, this.incomingGA, this.dh);
    const fingerprint = keyFingerprint(key);
    this.installFirstKey(key, now);
    return { gB: pair.public, fingerprint, notes: this.notifyLayer() };
  }

  /** The other side accepted ours; Telegram's fingerprint must match the key we compute. */
  complete(gB, fingerprint, now) {
    if (this.status !== "waiting") return [];
    if (!this.pair) throw stateErr("missing our key");
    const key = computeKey(this.pair, gB, this.dh);
    if (keyFingerprint(key) !== BigInt.asIntN(64, BigInt(fingerprint))) throw dhErr("key fingerprint mismatch: the exchange was tampered with");
    this.installFirstKey(key, now);
    return this.notifyLayer();
  }

  notifyLayer() {
    if (this.layerNotified) return [];
    this.layerNotified = true;
    return [this.encrypt(serviceMessage(randomI64(), { type: "notifyLayer", layer: MY_LAYER }))];
  }

  close(reason = null) {
    Object.assign(this, { status: "closed", closeReason: reason, key: null, prevKey: null, dropPrevOnNewKey: false, pair: null, rekey: null, sent: [] });
    this.seq.pending.clear();
  }

  // ---- sending ----

  /** Wraps, remembers for resends and encrypts: { randomId, data, service }. */
  encrypt(message) {
    if (this.status !== "ready") throw stateErr("the secret chat is not ready");
    if (this.peerLayer < MIN_LAYER && this.peerLayer !== DEFAULT_PEER_LAYER) throw stateErr("the other person's app is too old for secret chats");
    const [inSeqNo, outSeqNo] = this.seq.nextOutgoing();
    const entry = { outSeqNo, inSeqNo, layer: this.effectiveLayer(), message };
    const out = this.seal(entry);
    this.sent.push(entry);
    while (this.sent.length > SENT_LOG) this.sent.shift();
    this.keyUses += 1;
    return out;
  }

  seal(entry) {
    if (!this.key) throw stateErr("no key");
    const payload = writeLayer({ layer: this.myLayer, inSeqNo: entry.inSeqNo, outSeqNo: entry.outSeqNo }, entry.layer, entry.message, randomBytes(LAYER_RANDOM_BYTES));
    return { randomId: entry.message.randomId, data: encrypt(this.key, this.originator, payload), service: entry.message.kind === "service" };
  }

  maybeRekey(now, serverRandom) {
    if (this.status !== "ready" || this.rekey || this.prevKey) return null;
    const due = this.keyUses > REKEY_AFTER_MESSAGES || (this.keyUses > 0 && now - this.keySince > REKEY_AFTER_SECS);
    return due ? this.startRekey(serverRandom) : null;
  }

  startRekey(serverRandom) {
    if (this.rekey) throw stateErr("a key change is already in progress");
    const pair = generateKeyPair(this.dh, serverRandom);
    const exchangeId = randomI64();
    this.rekey = { state: "requested", exchangeId, pair };
    return this.encrypt(serviceMessage(randomI64(), { type: "requestKey", exchangeId, gA: pair.public }));
  }

  // ---- receiving ----

  remember(randomId) {
    const k = String(randomId);
    if (this.seenSet.has(k)) return false;
    this.seenSet.add(k);
    this.seen.push(k);
    while (this.seen.length > SEEN_IDS) this.seenSet.delete(this.seen.shift());
    return true;
  }

  open(data, events) {
    const fp = messageFingerprint(data);
    if (fp == null) throw cryptoErr("message too short");
    const peerIsOriginator = !this.originator;
    if (this.key && keyFingerprint(this.key) === fp) {
      const { plain } = decrypt(this.key, peerIsOriginator, data, this.peerLayer < MIN_LAYER);
      if (this.dropPrevOnNewKey) { this.dropPrevOnNewKey = false; this.prevKey = null; }
      return plain;
    }
    if (this.prevKey && keyFingerprint(this.prevKey) === fp) return decrypt(this.prevKey, peerIsOriginator, data, false).plain;
    if (this.rekey?.state === "accepted" && keyFingerprint(this.rekey.key) === fp) {
      const { plain } = decrypt(this.rekey.key, peerIsOriginator, data, false);
      this.switchToAccepted(events);
      return plain;
    }
    throw cryptoErr("message was encrypted with an unknown key");
  }

  switchToAccepted(events) {
    if (this.rekey?.state !== "accepted") return;
    const { key } = this.rekey;
    this.rekey = null;
    this.prevKey = this.key;
    this.key = key;
    this.keyUses = 0;
    events.push({ type: "rekeyed" });
    if (this.seq.gapless()) this.prevKey = null;
  }

  /** Handles one encryptedMessage(Service). Returns { events, replies, aborted }.
   *  Decryption failures throw and change nothing; protocol violations close the chat. */
  receive(data, now) {
    if (this.status !== "ready") throw stateErr("the secret chat is not ready");
    const out = { events: [], replies: [], aborted: null };
    const plain = this.open(data, out.events);
    try {
      this.receivePlain(plain, now, out);
    } catch (e) {
      if (e instanceof SecretError && e.kind === "protocol") {
        this.close(e.message);
        out.aborted = e.message;
        out.replies = [];
      } else throw e;
    }
    return out;
  }

  receivePlain(plain, now, out) {
    const p = readPayload(plain);
    if (!p.layered) {
      if (p.message.kind === "service" && p.message.action.type === "notifyLayer") {
        if (this.remember(p.message.randomId)) this.setPeerLayer(p.message.action.layer, out);
        return;
      }
      throw protocolErr("message without sequence numbers");
    }
    const { header, message } = p;
    if (message?.kind === "service" && message.action.type === "resend" && header.outSeqNo > this.seq.currentInSeqNo()) this.answerResend(message.action.startSeqNo, message.action.endSeqNo, out);
    const verdict = this.seq.classify(header.inSeqNo, header.outSeqNo, plain);
    if (verdict === "duplicate") return;
    if (verdict !== "in-order") {
      if (verdict.resend) out.replies.push(this.encrypt(serviceMessage(randomI64(), { type: "resend", startSeqNo: verdict.resend[0], endSeqNo: verdict.resend[1] })));
      return;
    }
    this.process(p, now, out, true);
    for (let next = this.seq.takeReady(); next; next = this.seq.takeReady()) {
      const q = readPayload(next);
      if (q.layered) this.process(q, now, out, false);
    }
    const hole = this.seq.nextHole();
    if (hole) out.replies.push(this.encrypt(serviceMessage(randomI64(), { type: "resend", startSeqNo: hole[0], endSeqNo: hole[1] })));
    if (this.seq.gapless() && !this.rekey && !this.dropPrevOnNewKey) this.prevKey = null;
  }

  setPeerLayer(layer, out) {
    if (layer >= DEFAULT_PEER_LAYER && layer !== this.peerLayer) {
      this.peerLayer = layer;
      out.events.push({ type: "peerLayer", layer });
    }
  }

  answerResend(start, end, out) {
    this.seq.checkResend(start, end);
    const wanted = this.sent.filter((e) => e.outSeqNo >= start && e.outSeqNo <= end);
    if (wanted.length !== (end - start) / 2 + 1) throw protocolErr("asked to resend messages no longer kept");
    for (const e of wanted) out.replies.push(this.seal(e));
  }

  process({ header, message, error }, now, out, fresh) {
    this.setPeerLayer(header.layer, out);
    this.keyUses += 1;
    if (!message) { out.events.push({ type: "unsupported", reason: error }); return; }
    if (!this.remember(message.randomId)) return;
    if (message.kind === "message") { out.events.push({ type: "message", message }); return; }
    const a = message.action;
    switch (a.type) {
      case "setTtl": this.ttl = Math.min(365 * 24 * 3600, Math.max(0, a.seconds)); out.events.push({ type: "setTtl", seconds: this.ttl }); break;
      case "readMessages": out.events.push({ type: "read", randomIds: a.randomIds }); break;
      case "deleteMessages": out.events.push({ type: "delete", randomIds: a.randomIds }); break;
      case "screenshot": out.events.push({ type: "screenshot", randomIds: a.randomIds }); break;
      case "flushHistory": out.events.push({ type: "flush" }); break;
      case "typing": out.events.push({ type: "typing", action: a.action }); break;
      case "notifyLayer": this.setPeerLayer(a.layer, out); break;
      case "noop": break;
      case "resend": if (fresh) this.answerResend(a.startSeqNo, a.endSeqNo, out); break;
      case "requestKey": this.onRequestKey(a.exchangeId, a.gA, out); break;
      case "acceptKey": this.onAcceptKey(a.exchangeId, a.gB, a.keyFingerprint, now, out); break;
      case "commitKey": this.onCommitKey(a.exchangeId, a.keyFingerprint, now, out); break;
      case "abortKey": if (this.rekey?.state === "requested" && this.rekey.exchangeId === a.exchangeId) this.rekey = null; break;
      default: break;
    }
  }

  onRequestKey(exchangeId, gA, out) {
    if (this.rekey?.state === "requested") {
      const ours = this.rekey.exchangeId;
      if (ours > exchangeId) return; // ours wins; ignore theirs
      this.rekey = null; // theirs wins (or both abandoned when equal)
      if (ours === exchangeId) return;
    } else if (this.rekey?.state === "accepted") return;
    try { checkPublic(gA, this.dh.p); } catch (e) { throw protocolErr(`re-key: ${e.message}`); }
    const pair = generateKeyPair(this.dh);
    let key;
    try { key = computeKey(pair, gA, this.dh); } catch (e) { throw protocolErr(`re-key: ${e.message}`); }
    const reply = this.encrypt(serviceMessage(randomI64(), { type: "acceptKey", exchangeId, gB: pair.public, keyFingerprint: keyFingerprint(key) }));
    this.rekey = { state: "accepted", exchangeId, key };
    out.replies.push(reply);
  }

  onAcceptKey(exchangeId, gB, fingerprint, now, out) {
    if (this.rekey?.state !== "requested" || this.rekey.exchangeId !== exchangeId) return;
    let key;
    try { key = computeKey(this.rekey.pair, gB, this.dh); } catch (e) { throw protocolErr(`re-key: ${e.message}`); }
    if (keyFingerprint(key) !== fingerprint) {
      this.rekey = null;
      out.replies.push(this.encrypt(serviceMessage(randomI64(), { type: "abortKey", exchangeId })));
      return;
    }
    out.replies.push(this.encrypt(serviceMessage(randomI64(), { type: "commitKey", exchangeId, keyFingerprint: fingerprint })));
    this.rekey = null;
    this.prevKey = this.key;
    this.key = key;
    this.dropPrevOnNewKey = true;
    this.keyUses = 0;
    this.keySince = now;
    out.events.push({ type: "rekeyed" });
  }

  onCommitKey(exchangeId, fingerprint, now, out) {
    if (this.rekey?.state !== "accepted" || this.rekey.exchangeId !== exchangeId) return;
    if (keyFingerprint(this.rekey.key) !== fingerprint) throw protocolErr("re-key fingerprint mismatch after acceptKey");
    this.switchToAccepted(out.events);
    this.keySince = now;
    out.replies.push(this.encrypt(serviceMessage(randomI64(), { type: "noop" })));
  }

  // ---- storage ----

  /** A JSON-safe snapshot (bytes as hex, 64-bit values as strings). Seal it before storing. */
  toJSON() {
    const { seenSet, seq, ...rest } = this;
    return encodeState({ ...rest, seq: { ...seq, pending: [...seq.pending] } });
  }

  static fromJSON(json) {
    const v = decodeState(json);
    const seq = Object.assign(new SeqState(v.seq.originator), v.seq, { pending: new Map(v.seq.pending) });
    const chat = new SecretChat({ ...v, seq });
    chat.seenSet = new Set(chat.seen);
    return chat;
  }
}

function encodeState(v) {
  if (v instanceof Uint8Array) return { $b: toHex(v) };
  if (typeof v === "bigint") return { $n: v.toString() };
  if (Array.isArray(v)) return v.map(encodeState);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encodeState(x)]));
  return v;
}
function decodeState(v) {
  if (Array.isArray(v)) return v.map(decodeState);
  if (v && typeof v === "object") {
    if (typeof v.$b === "string") return fromHex(v.$b);
    if (typeof v.$n === "string") return BigInt(v.$n);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeState(x)]));
  }
  return v;
}
