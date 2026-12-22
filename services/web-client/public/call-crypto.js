// The 1:1 call key exchange, emoji key and encrypted signalling channel,
// ported from MelloGram's own crates/mellogram-telegram/src/calls/{dh,emoji,
// signaling}.rs. test/call-crypto.test.js mirrors their tests and vectors.
// Synchronous (crypto-sync.js): the channel is a state machine like the Rust one.
import { bigFromBytes, bigToBytes, bitLength, bytesEqual, aesCtr, concat, modPow, probablyPrime, randomBytes, sha1, sha256 } from "./crypto-sync.js";

export const KEY_LEN = 256;

// ---- Diffie-Hellman ----------------------------------------------------------------------

/** Telegram's published 2048-bit prime (messages.getDhConfig usually returns it). */
export const TELEGRAM_PRIME = "c71caeb9c6b1c9048e6c522f70f13f73980d40238e3e21c14934d037563d930f48198a0aa7c14058229493d22530f4dbfa336f6e0ac925139543aed44cce7c3720fd51f69458705ac68cd4fe6b6b13abdc9746512969328454f18faf8c595f642477fe96bb2a941d5bcd1d4ac8cc49880708fa9b378e3c4f3a9060bee67cf9a4a4a695811051907e162753b56b0f6b410dba74d8a84b2a14b3144e0ef1284754fd17ed950d5965b4b9dd46582db1178d169c6bc465b0d6ff9ca3928fef5b9ae4e418fc15e83ebea0f87fa9ff5eed70050ded2849f47bf959d956850ce929851f0d8115f635b105ee2e4e15d04b2454bf6f4fadf034b10403119cd8e3b92fcc5b";

export class DhError extends Error {
  constructor(code) {
    super({
      BadPrime: "Telegram sent an unsafe Diffie-Hellman prime",
      BadGenerator: "Telegram sent an unsupported Diffie-Hellman generator",
      BadPublicValue: "the other side's key share failed the safety checks",
      HashMismatch: "the other side's key share does not match the hash it committed to",
      FingerprintMismatch: "the key fingerprints do not match",
    }[code] || code);
    this.code = code;
  }
}

const checkedPrimes = new Set([TELEGRAM_PRIME]);

/** g's quadratic-residue condition for a safe prime p (MTProto's rule). */
function generatorFits(p, g) {
  switch (g) {
    case 2: return p % 8n === 7n;
    case 3: return p % 3n === 2n;
    case 4: return true;
    case 5: return [1n, 4n].includes(p % 5n);
    case 6: return [19n, 23n].includes(p % 24n);
    case 7: return [3n, 5n, 6n].includes(p % 7n);
    default: return false;
  }
}

/** DH parameters from messages.getDhConfig. `safe` runs the safe-prime test
 *  (skipped for the published prime, and cached per prime). */
export function dhParams(g, pBytes, version, safe = true) {
  const p = bigFromBytes(pBytes);
  if (bitLength(p) !== 2048) throw new DhError("BadPrime");
  if (!(g >= 2 && g <= 7)) throw new DhError("BadGenerator");
  if (safe && !safePrime(p, g)) throw new DhError("BadPrime");
  return { g, p, version };
}

/** p is a safe prime ((p-1)/2 prime too) and g generates the right subgroup.
 *  Miller-Rabin results are cached per prime; the published prime is known. */
export function safePrime(p, g) {
  const hex = p.toString(16);
  if (!checkedPrimes.has(hex)) {
    if (!probablyPrime(p) || !probablyPrime((p - 1n) / 2n)) return false;
    checkedPrimes.add(hex);
  }
  return generatorFits(p, g);
}

const MARGIN = 1n << BigInt(2048 - 64);

export function validPublic(params, v) {
  if (!v || v.length > KEY_LEN || v.length === 0) return false;
  const n = bigFromBytes(v);
  return n > 1n && n < params.p - 1n && n > MARGIN && n < params.p - MARGIN;
}

export const publicValue = (params, secret) => bigToBytes(modPow(BigInt(params.g), bigFromBytes(secret), params.p), KEY_LEN);

/** A fresh secret mixed with the server's random, and its valid public value. */
export function newSecret(params, serverRandom = new Uint8Array(0)) {
  for (let i = 0; i < 16; i++) {
    const secret = randomBytes(KEY_LEN);
    if (serverRandom.length) for (let k = 0; k < KEY_LEN; k++) secret[k] ^= serverRandom[k % serverRandom.length];
    const pub = publicValue(params, secret);
    if (validPublic(params, pub)) return { secret, pub };
  }
  throw new DhError("BadPublicValue");
}

export function sharedKey(params, other, secret) {
  if (!validPublic(params, other)) throw new DhError("BadPublicValue");
  return bigToBytes(modPow(bigFromBytes(other), bigFromBytes(secret), params.p), KEY_LEN);
}

export const gaHash = (gA) => sha256(gA);

/** SHA1(key)[12..20] as a little-endian signed 64-bit BigInt. */
export function keyFingerprint(key) {
  const h = sha1(key).subarray(12, 20);
  let n = 0n;
  for (let i = 7; i >= 0; i--) n = (n << 8n) | BigInt(h[i]);
  return BigInt.asIntN(64, n);
}

/** The callee's last step: check the caller's commitment and fingerprint. */
export function finishCallee(params, gA, committedHash, secretB, fingerprint) {
  if (!bytesEqual(gaHash(gA), committedHash)) throw new DhError("HashMismatch");
  const key = sharedKey(params, gA, secretB);
  if (keyFingerprint(key) !== BigInt.asIntN(64, BigInt(fingerprint))) throw new DhError("FingerprintMismatch");
  return key;
}

// ---- emoji -------------------------------------------------------------------------------

export const EMOJI = [
  "\ud83d\ude09", "\ud83d\ude0d", "\ud83d\ude1b", "\ud83d\ude2d", "\ud83d\ude31", "\ud83d\ude21", "\ud83d\ude0e", "\ud83d\ude34", "\ud83d\ude35", "\ud83d\ude08", "\ud83d\ude2c", "\ud83d\ude07", "\ud83d\ude0f", "\ud83d\udc6e", "\ud83d\udc77", "\ud83d\udc82",
  "\ud83d\udc76", "\ud83d\udc68", "\ud83d\udc69", "\ud83d\udc74", "\ud83d\udc75", "\ud83d\ude3b", "\ud83d\ude3d", "\ud83d\ude40", "\ud83d\udc7a", "\ud83d\ude48", "\ud83d\ude49", "\ud83d\ude4a", "\ud83d\udc80", "\ud83d\udc7d", "\ud83d\udca9", "\ud83d\udd25",
  "\ud83d\udca5", "\ud83d\udca4", "\ud83d\udc42", "\ud83d\udc40", "\ud83d\udc43", "\ud83d\udc45", "\ud83d\udc44", "\ud83d\udc4d", "\ud83d\udc4e", "\ud83d\udc4c", "\ud83d\udc4a", "\u270c", "\u270b", "\ud83d\udc50", "\ud83d\udc46", "\ud83d\udc47",
  "\ud83d\udc49", "\ud83d\udc48", "\ud83d\ude4f", "\ud83d\udc4f", "\ud83d\udcaa", "\ud83d\udeb6", "\ud83c\udfc3", "\ud83d\udc83", "\ud83d\udc6b", "\ud83d\udc6a", "\ud83d\udc6c", "\ud83d\udc6d", "\ud83d\udc85", "\ud83c\udfa9", "\ud83d\udc51", "\ud83d\udc52",
  "\ud83d\udc5f", "\ud83d\udc5e", "\ud83d\udc60", "\ud83d\udc55", "\ud83d\udc57", "\ud83d\udc56", "\ud83d\udc59", "\ud83d\udc5c", "\ud83d\udc53", "\ud83c\udf80", "\ud83d\udc84", "\ud83d\udc9b", "\ud83d\udc99", "\ud83d\udc9c", "\ud83d\udc9a", "\ud83d\udc8d",
  "\ud83d\udc8e", "\ud83d\udc36", "\ud83d\udc3a", "\ud83d\udc31", "\ud83d\udc2d", "\ud83d\udc39", "\ud83d\udc30", "\ud83d\udc38", "\ud83d\udc2f", "\ud83d\udc28", "\ud83d\udc3b", "\ud83d\udc37", "\ud83d\udc2e", "\ud83d\udc17", "\ud83d\udc34", "\ud83d\udc11",
  "\ud83d\udc18", "\ud83d\udc3c", "\ud83d\udc27", "\ud83d\udc25", "\ud83d\udc14", "\ud83d\udc0d", "\ud83d\udc22", "\ud83d\udc1b", "\ud83d\udc1d", "\ud83d\udc1c", "\ud83d\udc1e", "\ud83d\udc0c", "\ud83d\udc19", "\ud83d\udc1a", "\ud83d\udc1f", "\ud83d\udc2c",
  "\ud83d\udc0b", "\ud83d\udc10", "\ud83d\udc0a", "\ud83d\udc2b", "\ud83c\udf40", "\ud83c\udf39", "\ud83c\udf3b", "\ud83c\udf41", "\ud83c\udf3e", "\ud83c\udf44", "\ud83c\udf35", "\ud83c\udf34", "\ud83c\udf33", "\ud83c\udf1e", "\ud83c\udf1a", "\ud83c\udf19",
  "\ud83c\udf0e", "\ud83c\udf0b", "\u26a1", "\u2614", "\u2744", "\u26c4", "\ud83c\udf00", "\ud83c\udf08", "\ud83c\udf0a", "\ud83c\udf93", "\ud83c\udf86", "\ud83c\udf83", "\ud83d\udc7b", "\ud83c\udf85", "\ud83c\udf84", "\ud83c\udf81",
  "\ud83c\udf88", "\ud83d\udd2e", "\ud83c\udfa5", "\ud83d\udcf7", "\ud83d\udcbf", "\ud83d\udcbb", "\u260e", "\ud83d\udce1", "\ud83d\udcfa", "\ud83d\udcfb", "\ud83d\udd09", "\ud83d\udd14", "\u23f3", "\u23f0", "\u231a", "\ud83d\udd12",
  "\ud83d\udd11", "\ud83d\udd0e", "\ud83d\udca1", "\ud83d\udd26", "\ud83d\udd0c", "\ud83d\udd0b", "\ud83d\udebf", "\ud83d\udebd", "\ud83d\udd27", "\ud83d\udd28", "\ud83d\udeaa", "\ud83d\udeac", "\ud83d\udca3", "\ud83d\udd2b", "\ud83d\udd2a", "\ud83d\udc8a",
  "\ud83d\udc89", "\ud83d\udcb0", "\ud83d\udcb5", "\ud83d\udcb3", "\u2709", "\ud83d\udceb", "\ud83d\udce6", "\ud83d\udcc5", "\ud83d\udcc1", "\u2702", "\ud83d\udccc", "\ud83d\udcce", "\u2712", "\u270f", "\ud83d\udcd0", "\ud83d\udcda",
  "\ud83d\udd2c", "\ud83d\udd2d", "\ud83c\udfa8", "\ud83c\udfac", "\ud83c\udfa4", "\ud83c\udfa7", "\ud83c\udfb5", "\ud83c\udfb9", "\ud83c\udfbb", "\ud83c\udfba", "\ud83c\udfb8", "\ud83d\udc7e", "\ud83c\udfae", "\ud83c\udccf", "\ud83c\udfb2", "\ud83c\udfaf",
  "\ud83c\udfc8", "\ud83c\udfc0", "\u26bd", "\u26be", "\ud83c\udfbe", "\ud83c\udfb1", "\ud83c\udfc9", "\ud83c\udfb3", "\ud83c\udfc1", "\ud83c\udfc7", "\ud83c\udfc6", "\ud83c\udfca", "\ud83c\udfc4", "\u2615", "\ud83c\udf7c", "\ud83c\udf7a",
  "\ud83c\udf77", "\ud83c\udf74", "\ud83c\udf55", "\ud83c\udf54", "\ud83c\udf5f", "\ud83c\udf57", "\ud83c\udf71", "\ud83c\udf5a", "\ud83c\udf5c", "\ud83c\udf61", "\ud83c\udf73", "\ud83c\udf5e", "\ud83c\udf69", "\ud83c\udf66", "\ud83c\udf82", "\ud83c\udf70",
  "\ud83c\udf6a", "\ud83c\udf6b", "\ud83c\udf6d", "\ud83c\udf6f", "\ud83c\udf4e", "\ud83c\udf4f", "\ud83c\udf4a", "\ud83c\udf4b", "\ud83c\udf52", "\ud83c\udf47", "\ud83c\udf49", "\ud83c\udf53", "\ud83c\udf51", "\ud83c\udf4c", "\ud83c\udf50", "\ud83c\udf4d",
  "\ud83c\udf46", "\ud83c\udf45", "\ud83c\udf3d", "\ud83c\udfe1", "\ud83c\udfe5", "\ud83c\udfe6", "\u26ea", "\ud83c\udff0", "\u26fa", "\ud83c\udfed", "\ud83d\uddfb", "\ud83d\uddfd", "\ud83c\udfa0", "\ud83c\udfa1", "\u26f2", "\ud83c\udfa2",
  "\ud83d\udea2", "\ud83d\udea4", "\u2693", "\ud83d\ude80", "\u2708", "\ud83d\ude81", "\ud83d\ude82", "\ud83d\ude8b", "\ud83d\ude8e", "\ud83d\ude8c", "\ud83d\ude99", "\ud83d\ude97", "\ud83d\ude95", "\ud83d\ude9b", "\ud83d\udea8", "\ud83d\ude94",
  "\ud83d\ude92", "\ud83d\ude91", "\ud83d\udeb2", "\ud83d\udea0", "\ud83d\ude9c", "\ud83d\udea6", "\u26a0", "\ud83d\udea7", "\u26fd", "\ud83c\udfb0", "\ud83d\uddff", "\ud83c\udfaa", "\ud83c\udfad", "\ud83c\uddef\ud83c\uddf5", "\ud83c\uddf0\ud83c\uddf7", "\ud83c\udde9\ud83c\uddea",
  "\ud83c\udde8\ud83c\uddf3", "\ud83c\uddfa\ud83c\uddf8", "\ud83c\uddeb\ud83c\uddf7", "\ud83c\uddea\ud83c\uddf8", "\ud83c\uddee\ud83c\uddf9", "\ud83c\uddf7\ud83c\uddfa", "\ud83c\uddec\ud83c\udde7", "1\u20e3", "2\u20e3", "3\u20e3", "4\u20e3", "5\u20e3", "6\u20e3", "7\u20e3", "8\u20e3", "9\u20e3",
  "0\u20e3", "\ud83d\udd1f", "\u2757", "\u2753", "\u2665", "\u2666", "\ud83d\udcaf", "\ud83d\udd17", "\ud83d\udd31", "\ud83d\udd34", "\ud83d\udd35", "\ud83d\udd36", "\ud83d\udd37",];

/** The four emoji both sides see for a call key (`gA` is always the caller's share). */
export function emojiFingerprint(key, gA) {
  const d = sha256(key, gA);
  const out = [];
  for (let i = 0; i < 4; i++) {
    let n = 0n;
    for (let k = 0; k < 8; k++) n = (n << 8n) | BigInt(d[i * 8 + k]);
    n &= 0x7fffffffffffffffn;
    out.push(EMOJI[Number(n % BigInt(EMOJI.length))]);
  }
  return out;
}

// ---- the signalling channel -------------------------------------------------------------
//
//   packet    = msg_key(16) || AES-256-CTR(plaintext)
//   msg_key   = SHA256(key[88+x .. 88+x+32] || plaintext)[8..24]
//   x         = (sent by the caller ? 0 : 8) + 128
//   aes key   = a[0..8] || b[8..24] || a[24..32];  aes iv = b[0..4] || a[8..16] || b[24..28]
//     a = SHA256(msg_key || key[x .. x+36]),  b = SHA256(key[40+x .. 40+x+36] || msg_key)
//   plaintext = message ( seq(4) message )*;  message = 0xFE | 0xFF (ack) | 0x7F len(4) bytes
//   seq       = counter | 1<<31 (single-message packet) | 1<<30 (needs an ack)

const SINGLE = 0x80000000;
const NEEDS_ACK = 0x40000000;
const MAX_COUNTER = 0x3fffffff;
export const MAX_PACKET = 16 * 1024;
const MAX_INCOMING = 128 * 1024;
export const KEEP_COUNTERS = 64;
const MAX_UNACKED = 64 * 1024;
const MAX_MESSAGE = 1024 * 1024;
const ACK = 0xff;
const EMPTY = 0xfe;
const CUSTOM = 0x7f;
export const RESEND_AFTER_MS = 3000;
export const ACK_AFTER_MS = 1000;

const counterOf = (seq) => seq & MAX_COUNTER;
const be32 = (n) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const readBe32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

function kdf(key, msgKey, x) {
  const a = sha256(msgKey, key.subarray(x, x + 36));
  const b = sha256(key.subarray(40 + x, 40 + x + 36), msgKey);
  return { k: concat(a.subarray(0, 8), b.subarray(8, 24), a.subarray(24, 32)), iv: concat(b.subarray(0, 4), a.subarray(8, 16), b.subarray(24, 28)) };
}
const msgKeyFor = (key, x, plain) => sha256(key.subarray(88 + x, 88 + x + 32), plain).slice(8, 24);

/** Encrypts a prepared plaintext. `outgoing`: we placed the call. */
export function encryptSignal(key, outgoing, plain) {
  const x = (outgoing ? 0 : 8) + 128;
  const msgKey = msgKeyFor(key, x, plain);
  const { k, iv } = kdf(key, msgKey, x);
  return concat(msgKey, aesCtr(k, iv, plain));
}

/** Decrypts and authenticates a packet from the other side, or null. */
export function decryptSignal(key, outgoing, packet) {
  if (!packet || packet.length < 21 || packet.length > MAX_INCOMING) return null;
  const x = (outgoing ? 8 : 0) + 128;
  const msgKey = packet.subarray(0, 16);
  const { k, iv } = kdf(key, msgKey, x);
  const plain = aesCtr(k, iv, packet.subarray(16));
  return bytesEqual(msgKeyFor(key, x, plain), msgKey) ? plain : null;
}

export class SignalingError extends Error {}

/** One call's signalling channel (see the format above). Times are in ms. */
export class SignalingChannel {
  constructor(key, outgoing) {
    this.key = Uint8Array.from(key);
    this.outgoing = outgoing;
    this.counter = 0;
    this.unacked = []; // { data, lastSent }
    this.acksToSend = [];
    this.acksOwedSince = null;
    this.incoming = [];
    this.ackedCounters = [];
  }

  nextSeq(needsAck, single) {
    if (needsAck && this.unacked.length >= MAX_UNACKED) throw new SignalingError("the other side stopped acknowledging signaling messages");
    if (this.counter >= MAX_COUNTER) throw new SignalingError("the signaling channel ran out of sequence numbers");
    this.counter += 1;
    return (this.counter | (single ? SINGLE : 0) | (needsAck ? NEEDS_ACK : 0)) >>> 0;
  }

  static fits(len, extra) { return extra < MAX_PACKET && 16 + len + extra <= MAX_PACKET; }

  appendAdditional(parts, now) {
    let len = parts.reduce((n, p) => n + p.length, 0);
    let sent = 0;
    for (const seq of this.acksToSend) {
      if (!SignalingChannel.fits(len, 5)) break;
      parts.push(be32(seq), Uint8Array.of(ACK));
      len += 5;
      sent++;
    }
    this.acksToSend.splice(0, sent);
    if (!this.acksToSend.length) this.acksOwedSince = null;
    for (const m of this.unacked) {
      if (m.lastSent !== 0 && m.lastSent + RESEND_AFTER_MS > now) break;
      if (!SignalingChannel.fits(len, m.data.length)) break;
      parts.push(m.data);
      len += m.data.length;
      m.lastSent = Math.max(now, 1);
    }
  }

  /** Wraps one signalling message (JSON bytes) for phone.sendSignalingData. */
  send(message, now) {
    if (message.length > MAX_MESSAGE) throw new SignalingError("the signaling message is too large");
    const queued = this.unacked.length > 0;
    const seq = this.nextSeq(true, false);
    const data = concat(be32(seq), Uint8Array.of(CUSTOM), be32(message.length), message);
    if (!SignalingChannel.fits(data.length, 0)) throw new SignalingError("the signaling message is too large");
    if (!queued) {
      const parts = [data];
      this.appendAdditional(parts, now);
      this.unacked.push({ data, lastSent: Math.max(now, 1) });
      return encryptSignal(this.key, this.outgoing, concat(...parts));
    }
    this.unacked.push({ data, lastSent: 0 });
    for (const m of this.unacked) m.lastSent = 0;
    const p = this.service(now);
    if (!p) throw new SignalingError("the signaling message is too large");
    return p;
  }

  serviceDue(now) {
    const acks = this.acksOwedSince != null && now >= this.acksOwedSince + ACK_AFTER_MS;
    const first = this.unacked[0];
    return acks || Boolean(first && (first.lastSent === 0 || now >= first.lastSent + RESEND_AFTER_MS));
  }

  /** An empty message carrying owed acks and due resends, or null. */
  service(now) {
    if (!this.unacked.length && !this.acksToSend.length) return null;
    let seq;
    try { seq = this.nextSeq(false, false); } catch { return null; }
    const parts = [be32(seq), Uint8Array.of(EMPTY)];
    this.appendAdditional(parts, now);
    return encryptSignal(this.key, this.outgoing, concat(...parts));
  }

  hasUnacked() { return this.unacked.length > 0; }

  registerIncoming(counter) {
    const list = this.incoming;
    const largest = list.length ? list[list.length - 1] : 0;
    let pos = 0;
    while (pos < list.length && list[pos] < counter) pos++;
    if (list[pos] === counter || counter + KEEP_COUNTERS <= largest) return false;
    list.splice(pos, 0, counter);
    let keepFrom = 0;
    while (keepFrom < list.length && list[keepFrom] + KEEP_COUNTERS <= counter) keepFrom++;
    list.splice(0, keepFrom);
    return true;
  }

  registerAcked(counter, firstInPacket) {
    const list = this.ackedCounters;
    let pos = 0;
    while (pos < list.length && list[pos] < counter) pos++;
    const already = list[pos] === counter;
    if (firstInPacket) {
      list.splice(0, pos);
      if (!already) list.unshift(counter);
    } else if (!already) list.splice(pos, 0, counter);
    return !already;
  }

  ackMine(seq) {
    const i = this.unacked.findIndex((m) => readBe32(m.data, 0) === seq);
    if (i >= 0) this.unacked.splice(i, 1);
  }

  /** Opens a packet from updatePhoneCallSignalingData: { messages, replyNow }. */
  receive(packet, now) {
    const none = { messages: [], replyNow: false };
    const plain = decryptSignal(this.key, this.outgoing, packet);
    if (!plain || plain.length < 5) return none;
    const packetSeq = readBe32(plain, 0);
    const packetCounter = counterOf(packetSeq);
    if (!this.registerIncoming(packetCounter)) return none;
    let seq = packetSeq;
    let at = 4;
    let additional = false;
    let firstNeedingAck = true;
    let newNeedingAck = false;
    const parsed = [];
    for (;;) {
      const single = (seq & SINGLE) !== 0;
      if (single && additional) return none;
      if (at >= plain.length) return none;
      const kind = plain[at++];
      if (kind === EMPTY && !additional) { /* nothing */ } else if (kind === ACK && additional) this.ackMine(seq);
      else if (kind === CUSTOM) {
        if (at + 4 > plain.length) return none;
        const len = readBe32(plain, at);
        at += 4;
        if (len > MAX_MESSAGE || at + len > plain.length) return none;
        const body = plain.slice(at, at + len);
        at += len;
        const counter = counterOf(seq);
        const needsAck = (seq & NEEDS_ACK) !== 0;
        const skip = needsAck ? !this.registerAcked(counter, firstNeedingAck) : additional && (counter > packetCounter || !this.registerIncoming(counter));
        if (needsAck) {
          firstNeedingAck = false;
          newNeedingAck ||= !skip;
          if (!this.acksToSend.includes(seq)) this.acksToSend.push(seq);
          this.acksOwedSince ??= now;
        }
        if (!skip) parsed.push(body);
      } else return none;
      if (at === plain.length) break;
      if (single || plain.length - at < 5) return none;
      seq = readBe32(plain, at);
      at += 4;
      additional = true;
    }
    return { messages: parsed, replyNow: newNeedingAck };
  }
}
