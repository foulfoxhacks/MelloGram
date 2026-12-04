import { test } from "node:test";
import assert from "node:assert/strict";
import { createOverlayStore, indexedDbBackend } from "../public/overlay-store.js";

// A Map with IndexedDB's structured-clone semantics where they matter: values
// come back as copies, CryptoKey objects as the same non-extractable key.
function memoryBackend() {
  const m = new Map();
  const clone = (v) => (v instanceof CryptoKey ? v : structuredClone(v));
  return {
    map: m,
    get: async (k) => (m.has(k) ? clone(m.get(k)) : undefined),
    put: async (k, v) => { m.set(k, clone(v)); },
    delete: async (k) => { m.delete(k); },
    keys: async () => [...m.keys()],
    clear: async () => m.clear(),
  };
}

const bytes = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);

test("locked by default; first unlock creates a non-extractable key", async () => {
  const backend = memoryBackend();
  const store = createOverlayStore({ backend });
  assert.deepEqual(await store.status(), { available: true, reason: null, hasIdentity: false, unlocked: false });
  await assert.rejects(store.saveIdentity(bytes("secret")), /locked/);
  assert.equal(await store.unlock(), null);
  const wrap = backend.map.get("wrap");
  assert.ok(wrap instanceof CryptoKey);
  assert.equal(wrap.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("raw", wrap));
});

test("identity survives a reload and is never stored in the clear", async () => {
  const backend = memoryBackend();
  const first = createOverlayStore({ backend });
  await first.unlock();
  await first.saveIdentity(bytes("identity-secret-bytes"));
  const raw = JSON.stringify([...backend.map.values()].filter((v) => !(v instanceof CryptoKey)).map((v) => [...v.ct]));
  assert.ok(!raw.includes(JSON.stringify([...bytes("identity-secret-bytes")]).slice(1, -1)));

  const reloaded = createOverlayStore({ backend });
  assert.equal((await reloaded.status()).hasIdentity, true);
  assert.equal((await reloaded.status()).unlocked, false, "no silent restore");
  assert.equal(text(await reloaded.unlock()), "identity-secret-bytes");
  reloaded.lock();
  await assert.rejects(reloaded.loadState("x"), /locked/);
});

test("state is bound to its name and message id; swaps and rollbacks fail", async () => {
  const backend = memoryBackend();
  const store = createOverlayStore({ backend });
  await store.unlock();
  await store.saveState("chat:42", bytes("ratchet v1"), 100);
  const old = structuredClone(backend.map.get("state:chat:42"));
  await store.saveState("chat:42", bytes("ratchet v2"), 105);
  await store.saveState("chat:7", bytes("other chat"), 9);

  const loaded = await store.loadState("chat:42", 105);
  assert.equal(text(loaded.bytes), "ratchet v2");
  assert.equal(loaded.messageId, 105);

  // Swapping one chat's record into another's slot does not verify.
  backend.map.set("state:chat:7", structuredClone(backend.map.get("state:chat:42")));
  await assert.rejects(store.loadState("chat:7"), /did not verify/);

  // Relabelling an old record with a newer message id does not verify.
  backend.map.set("state:chat:42", { ...old, messageId: 105 });
  await assert.rejects(store.loadState("chat:42", 105), /did not verify/);

  // Putting the old record back intact is caught by the message id.
  backend.map.set("state:chat:42", old);
  await assert.rejects(store.loadState("chat:42", 105), /rolled back/);
  assert.equal(text((await store.loadState("chat:42", 100)).bytes), "ratchet v1");

  // A flipped ciphertext byte does not verify.
  const bad = structuredClone(old); bad.ct[0] ^= 1;
  backend.map.set("state:chat:42", bad);
  await assert.rejects(store.loadState("chat:42"), /did not verify/);

  await assert.rejects(store.saveState("../x", bytes("x"), 1), /bad state name/);
  await assert.rejects(store.saveState("ok", bytes("x"), -1), /bad message id/);
});

test("another browser's wrapping key cannot open this one's data", async () => {
  const a = memoryBackend();
  const store = createOverlayStore({ backend: a });
  await store.unlock();
  await store.saveIdentity(bytes("mine"));
  const b = memoryBackend();
  b.map.set("identity", structuredClone(a.map.get("identity")));
  await assert.rejects(createOverlayStore({ backend: b }).unlock(), /did not verify/);
});

test("fails closed without storage or WebCrypto, and forget clears everything", async () => {
  assert.equal(indexedDbBackend(undefined), null);
  const noIdb = createOverlayStore({ backend: null });
  const s = await noIdb.status();
  assert.equal(s.available, false);
  assert.match(s.reason, /IndexedDB/);
  await assert.rejects(noIdb.unlock(), /IndexedDB/);
  const noCrypto = createOverlayStore({ backend: memoryBackend(), subtle: null });
  assert.match((await noCrypto.status()).reason, /WebCrypto/);

  const refusing = createOverlayStore({ backend: { ...memoryBackend(), keys: async () => { throw new Error("SecurityError"); } } });
  assert.equal((await refusing.status()).available, false);

  const backend = memoryBackend();
  const store = createOverlayStore({ backend });
  await store.unlock();
  await store.saveIdentity(bytes("x"));
  await store.forget();
  assert.equal(backend.map.size, 0);
  assert.equal((await store.status()).unlocked, false);
});
