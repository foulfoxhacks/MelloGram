import assert from "node:assert/strict";
import { test } from "node:test";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { aes256, aesCtr, aesIge, bigFromBytes, bigToBytes, bytesEqual, modPow, probablyPrime, sha1, sha256 } from "../public/crypto-sync.js";

const eq = (a, b, msg) => assert.ok(Buffer.from(a).equals(Buffer.from(b)), msg);

test("SHA-1 and SHA-256 match node:crypto at every padding boundary", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 4097]) {
    const d = randomBytes(n);
    eq(sha256(d), createHash("sha256").update(d).digest(), `sha256 ${n}`);
    eq(sha1(d), createHash("sha1").update(d).digest(), `sha1 ${n}`);
  }
  eq(sha256(Uint8Array.of(1, 2), Uint8Array.of(3)), createHash("sha256").update(Uint8Array.of(1, 2, 3)).digest());
});

test("AES-256 blocks, CTR and IGE match node:crypto", () => {
  for (let i = 0; i < 20; i++) {
    const key = randomBytes(32);
    const block = randomBytes(16);
    const ref = createCipheriv("aes-256-ecb", key, null).setAutoPadding(false).update(block);
    eq(aes256(key).encrypt(block), ref);
    eq(aes256(key).decrypt(ref), block);
  }
  const key = randomBytes(32);
  const iv = Buffer.from("ffffffffffffffffffffffffffffff00", "hex"); // the counter wraps
  const data = randomBytes(4099);
  eq(aesCtr(key, iv, data), createCipheriv("aes-256-ctr", key, iv).update(data));
  // IGE from ECB: c_i = E(p_i ^ c_{i-1}) ^ p_{i-1}
  const ige = randomBytes(32);
  const plain = randomBytes(64);
  const ecb = (b) => createCipheriv("aes-256-ecb", key, null).setAutoPadding(false).update(b);
  let cPrev = ige.subarray(0, 16);
  let pPrev = ige.subarray(16, 32);
  const want = [];
  for (let o = 0; o < 64; o += 16) {
    const p = plain.subarray(o, o + 16);
    const c = Buffer.from(ecb(Buffer.from(p.map((x, i) => x ^ cPrev[i])))).map((x, i) => x ^ pPrev[i]);
    want.push(c); cPrev = c; pPrev = p;
  }
  const enc = aesIge(key, ige, plain);
  eq(enc, Buffer.concat(want));
  eq(aesIge(key, ige, enc, true), plain);
  assert.throws(() => aesIge(key, ige, randomBytes(15)));
  assert.ok(createDecipheriv); // (node has no IGE; the ECB construction above is the reference)
});

test("BigInt helpers", () => {
  assert.equal(bigFromBytes(Uint8Array.of(1, 0)), 256n);
  eq(bigToBytes(258n, 4), Uint8Array.of(0, 0, 1, 2));
  assert.equal(modPow(3n, 200n, 1000007n), 3n ** 200n % 1000007n);
  assert.ok(probablyPrime(2n ** 127n - 1n));
  assert.ok(!probablyPrime(2n ** 128n + 1n));
  assert.ok(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2)));
  assert.ok(!bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3)));
});
