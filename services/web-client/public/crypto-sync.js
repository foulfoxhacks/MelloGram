// Small synchronous crypto for the call signalling channel and secret chats:
// SHA-1, SHA-256, AES-256 (CTR and IGE) and BigInt helpers. WebCrypto is
// asynchronous and has no IGE mode, and these protocols' state machines are
// synchronous (as in the Rust code they are ported from), so the primitives
// are here. test/crypto-sync.test.js checks every one against node:crypto.
// Randomness always comes from crypto.getRandomValues.

// ---- bytes ---------------------------------------------------------------------------

export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const toHex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));
/** Constant-time equality of two byte arrays of the same length. */
export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---- SHA-1 / SHA-256 ------------------------------------------------------------------

function pad64(data, bitsBigEndian = true) {
  const len = data.length;
  const total = Math.ceil((len + 9) / 64) * 64;
  const m = new Uint8Array(total);
  m.set(data);
  m[len] = 0x80;
  const bits = BigInt(len) * 8n;
  for (let i = 0; i < 8; i++) m[total - 1 - i] = Number((bits >> BigInt(8 * i)) & 0xffn);
  return bitsBigEndian ? m : m;
}

export function sha1(...parts) {
  const m = pad64(concat(...parts));
  let [h0, h1, h2, h3, h4] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Int32Array(80);
  const dv = new DataView(m.buffer);
  for (let off = 0; off < m.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4);
    for (let i = 16; i < 80; i++) { const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (x << 1) | (x >>> 31); }
    let [a, b, c, d, e] = [h0, h1, h2, h3, h4];
    for (let i = 0; i < 80; i++) {
      const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5a827999] : i < 40 ? [b ^ c ^ d, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc] : [b ^ c ^ d, 0xca62c1d6];
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  const out = new Uint8Array(20);
  const o = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((h, i) => o.setInt32(i * 4, h));
  return out;
}

const K256 = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(...parts) {
  const m = pad64(concat(...parts));
  const h = new Int32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Int32Array(64);
  const dv = new DataView(m.buffer);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < m.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  const out = new Uint8Array(32);
  const o = new DataView(out.buffer);
  h.forEach((x, i) => o.setInt32(i * 4, x));
  return out;
}

// ---- AES-256 -----------------------------------------------------------------------------

const SBOX = new Uint8Array(256);
const INV = new Uint8Array(256);
const T = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
const TD = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
(() => {
  const d = new Uint8Array(256);
  for (let i = 0; i < 256; i++) d[i] = (i << 1) ^ ((i >> 7) * 0x11b);
  let x = 0;
  let xi = 0;
  for (let n = 0; n < 256; n++) {
    let s = xi ^ (xi << 1) ^ (xi << 2) ^ (xi << 3) ^ (xi << 4);
    s = (s >> 8) ^ (s & 0xff) ^ 0x63;
    SBOX[x] = s;
    INV[s] = x;
    const x2 = d[x];
    const x4 = d[x2];
    const x8 = d[x4];
    let t = (d[s] * 0x101) ^ (s * 0x1010100);
    T[0][x] = (t << 24) | (t >>> 8); T[1][x] = (t << 16) | (t >>> 16); T[2][x] = (t << 8) | (t >>> 24); T[3][x] = t;
    t = (x8 * 0x1010101) ^ (x4 * 0x10001) ^ (x2 * 0x101) ^ (x * 0x1010100);
    TD[0][s] = (t << 24) | (t >>> 8); TD[1][s] = (t << 16) | (t >>> 16); TD[2][s] = (t << 8) | (t >>> 24); TD[3][s] = t;
    if (x === 0) { x = 1; xi = 1; } else { x = x2 ^ d[d[d[x8 ^ x2]]]; xi ^= d[d[xi]]; }
  }
})();

/** An AES-256 key schedule: { encrypt(block16) -> block16, decrypt(block16) -> block16 }. */
export function aes256(key) {
  if (key.length !== 32) throw new Error("AES-256 needs a 32-byte key");
  const nk = 8;
  const rounds = 14;
  const ek = new Uint32Array(4 * (rounds + 1));
  for (let i = 0; i < nk; i++) ek[i] = (key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3];
  let rcon = 1;
  for (let i = nk; i < ek.length; i++) {
    let t = ek[i - 1];
    if (i % nk === 0) {
      t = ((SBOX[(t >>> 16) & 255] << 24) | (SBOX[(t >>> 8) & 255] << 16) | (SBOX[t & 255] << 8) | SBOX[t >>> 24]) ^ (rcon << 24);
      rcon = (rcon << 1) ^ ((rcon >> 7) * 0x11b);
    } else if (i % nk === 4) {
      t = (SBOX[t >>> 24] << 24) | (SBOX[(t >>> 16) & 255] << 16) | (SBOX[(t >>> 8) & 255] << 8) | SBOX[t & 255];
    }
    ek[i] = ek[i - nk] ^ t;
  }
  const dk = new Uint32Array(ek.length);
  for (let r = 0; r <= rounds; r++) {
    for (let c = 0; c < 4; c++) {
      const t = ek[4 * (rounds - r) + c];
      dk[4 * r + c] = r === 0 || r === rounds ? t : TD[0][SBOX[t >>> 24]] ^ TD[1][SBOX[(t >>> 16) & 255]] ^ TD[2][SBOX[(t >>> 8) & 255]] ^ TD[3][SBOX[t & 255]];
    }
  }
  const run = (input, k, tab, box, inverse) => {
    let s0 = ((input[0] << 24) | (input[1] << 16) | (input[2] << 8) | input[3]) ^ k[0];
    let s1 = ((input[4] << 24) | (input[5] << 16) | (input[6] << 8) | input[7]) ^ k[1];
    let s2 = ((input[8] << 24) | (input[9] << 16) | (input[10] << 8) | input[11]) ^ k[2];
    let s3 = ((input[12] << 24) | (input[13] << 16) | (input[14] << 8) | input[15]) ^ k[3];
    let ki = 4;
    for (let r = 1; r < rounds; r++) {
      const [a, b, c, d] = inverse ? [s0, s3, s2, s1] : [s0, s1, s2, s3];
      const n0 = tab[0][a >>> 24] ^ tab[1][(b >>> 16) & 255] ^ tab[2][(c >>> 8) & 255] ^ tab[3][d & 255] ^ k[ki];
      const n1 = inverse ? tab[0][s1 >>> 24] ^ tab[1][(s0 >>> 16) & 255] ^ tab[2][(s3 >>> 8) & 255] ^ tab[3][s2 & 255] ^ k[ki + 1] : tab[0][s1 >>> 24] ^ tab[1][(s2 >>> 16) & 255] ^ tab[2][(s3 >>> 8) & 255] ^ tab[3][s0 & 255] ^ k[ki + 1];
      const n2 = inverse ? tab[0][s2 >>> 24] ^ tab[1][(s1 >>> 16) & 255] ^ tab[2][(s0 >>> 8) & 255] ^ tab[3][s3 & 255] ^ k[ki + 2] : tab[0][s2 >>> 24] ^ tab[1][(s3 >>> 16) & 255] ^ tab[2][(s0 >>> 8) & 255] ^ tab[3][s1 & 255] ^ k[ki + 2];
      const n3 = inverse ? tab[0][s3 >>> 24] ^ tab[1][(s2 >>> 16) & 255] ^ tab[2][(s1 >>> 8) & 255] ^ tab[3][s0 & 255] ^ k[ki + 3] : tab[0][s3 >>> 24] ^ tab[1][(s0 >>> 16) & 255] ^ tab[2][(s1 >>> 8) & 255] ^ tab[3][s2 & 255] ^ k[ki + 3];
      s0 = n0; s1 = n1; s2 = n2; s3 = n3;
      ki += 4;
    }
    const out = new Uint8Array(16);
    const order = inverse ? [[s0, s3, s2, s1], [s1, s0, s3, s2], [s2, s1, s0, s3], [s3, s2, s1, s0]] : [[s0, s1, s2, s3], [s1, s2, s3, s0], [s2, s3, s0, s1], [s3, s0, s1, s2]];
    for (let c = 0; c < 4; c++) {
      const [a, b, cc, d] = order[c];
      const w = ((box[a >>> 24] << 24) | (box[(b >>> 16) & 255] << 16) | (box[(cc >>> 8) & 255] << 8) | box[d & 255]) ^ k[ki + c];
      out[4 * c] = w >>> 24; out[4 * c + 1] = (w >>> 16) & 255; out[4 * c + 2] = (w >>> 8) & 255; out[4 * c + 3] = w & 255;
    }
    return out;
  };
  return { encrypt: (b) => run(b, ek, T, SBOX, false), decrypt: (b) => run(b, dk, TD, INV, true) };
}

/** AES-256-CTR with a 128-bit big-endian counter (encrypts and decrypts). */
export function aesCtr(key, iv, data) {
  const cipher = aes256(key);
  const counter = Uint8Array.from(iv);
  const out = new Uint8Array(data.length);
  for (let off = 0; off < data.length; off += 16) {
    const ks = cipher.encrypt(counter);
    for (let i = 0; i < 16 && off + i < data.length; i++) out[off + i] = data[off + i] ^ ks[i];
    for (let i = 15; i >= 0; i--) { counter[i] = (counter[i] + 1) & 255; if (counter[i]) break; }
  }
  return out;
}

/** AES-256-IGE (MTProto). `iv` is 32 bytes; data a multiple of 16. */
export function aesIge(key, iv, data, decrypt = false) {
  if (data.length % 16) throw new Error("IGE data must be a multiple of 16 bytes");
  const cipher = aes256(key);
  let x = iv.slice(decrypt ? 16 : 0, decrypt ? 32 : 16); // previous ciphertext (enc) / plaintext (dec)
  let y = iv.slice(decrypt ? 0 : 16, decrypt ? 16 : 32); // previous plaintext (enc) / ciphertext (dec)
  const out = new Uint8Array(data.length);
  const block = new Uint8Array(16);
  for (let off = 0; off < data.length; off += 16) {
    const input = data.subarray(off, off + 16);
    for (let i = 0; i < 16; i++) block[i] = input[i] ^ x[i];
    const r = decrypt ? cipher.decrypt(block) : cipher.encrypt(block);
    for (let i = 0; i < 16; i++) r[i] ^= y[i];
    out.set(r, off);
    x = r;
    y = input.slice();
  }
  return out;
}

// ---- BigInt --------------------------------------------------------------------------

export function bigFromBytes(b) {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}
/** Big-endian bytes, left-padded (or cut) to `len`. */
export function bigToBytes(n, len) {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0 && n > 0n; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}
export function modPow(base, exp, mod) {
  let r = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return r;
}
export const bitLength = (n) => (n === 0n ? 0 : n.toString(2).length);

/** Miller–Rabin with `rounds` random bases. */
export function probablyPrime(n, rounds = 24) {
  if (n < 2n) return false;
  for (const p of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n]) { if (n === p) return true; if (n % p === 0n) return false; }
  let d = n - 1n;
  let s = 0;
  while (!(d & 1n)) { d >>= 1n; s++; }
  const bytes = Math.ceil(bitLength(n) / 8);
  for (let i = 0; i < rounds; i++) {
    const a = 2n + (bigFromBytes(randomBytes(bytes)) % (n - 3n));
    let x = modPow(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    let ok = false;
    for (let r = 1; r < s; r++) { x = (x * x) % n; if (x === n - 1n) { ok = true; break; } }
    if (!ok) return false;
  }
  return true;
}
