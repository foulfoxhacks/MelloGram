// Where the browser keeps end-to-end overlay secrets (docs/FOLLOW-UPS.md, item 3).
//
// - One AES-GCM wrapping key per browser profile, generated with
//   extractable: false. IndexedDB stores the CryptoKey object itself, so page
//   script can ask the browser to encrypt or decrypt with it but can never
//   read its bytes.
// - The identity secret and every session or group state are sealed with that
//   key. Each sealed record carries its purpose in the associated data, and
//   session state also carries the id of the last message it saw, so a state
//   swapped for another record or rolled back to an older one is detected.
// - Locked by default: nothing is unwrapped until unlock() is called from an
//   explicit user action. There is no silent restore on page load.
// - Fail closed: without IndexedDB or WebCrypto (private mode, blocked
//   storage) the store says why and stays unavailable. It never falls back to
//   localStorage.
// - Nothing leaves the browser. Each browser is its own device: pair it with
//   the desktop app as a new peer instead of copying a key across.

const DB_NAME = "mellogram.overlay.v1";
const STORE = "kv";
const WRAP = "wrap";
const IDENTITY = "identity";
const AD_IDENTITY = "mellogram.overlay.identity.v1";
const adState = (name, messageId) => `mellogram.overlay.state.v1|${name}|${messageId}`;

const enc = new TextEncoder();

/** IndexedDB as a tiny key/value backend. Rejects when storage is blocked. */
export function indexedDbBackend(idb = globalThis.indexedDB, name = DB_NAME) {
  if (!idb) return null;
  let dbPromise;
  const db = () => (dbPromise ||= new Promise((resolve, reject) => {
    const req = idb.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB is blocked"));
    req.onblocked = () => reject(new Error("IndexedDB is blocked by another tab"));
  }));
  const run = (mode, fn) => db().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB write was aborted"));
  }));
  return {
    get: (k) => run("readonly", (s) => s.get(k)),
    put: (k, v) => run("readwrite", (s) => s.put(v, k)),
    delete: (k) => run("readwrite", (s) => s.delete(k)),
    keys: () => run("readonly", (s) => s.getAllKeys()),
    clear: () => run("readwrite", (s) => s.clear()),
  };
}

/**
 * The overlay store. `backend` is any {get, put, delete, keys, clear} with
 * structured-clone semantics (IndexedDB in the browser, a Map in tests).
 */
export function createOverlayStore({ backend = indexedDbBackend(), subtle = globalThis.crypto?.subtle, random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) } = {}) {
  let wrapKey = null; // in memory only while unlocked
  const unavailable = !backend ? "This browser has no IndexedDB here (private mode or blocked storage), so overlay keys cannot be kept safely."
    : !subtle ? "This browser has no WebCrypto here, so overlay keys cannot be sealed."
    : null;

  const need = () => {
    if (unavailable) throw new Error(unavailable);
    if (!wrapKey) throw new Error("The overlay is locked on this device. Unlock it first.");
  };

  async function seal(bytes, ad) {
    const iv = random(12);
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(ad) }, wrapKey, bytes));
    return { iv, ct };
  }

  async function open(record, ad) {
    try {
      return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: record.iv, additionalData: enc.encode(ad) }, wrapKey, record.ct));
    } catch {
      throw new Error("Stored overlay data did not verify: it was changed, swapped or rolled back.");
    }
  }

  return {
    /** What the UI should show before anything is unlocked. */
    async status() {
      if (unavailable) return { available: false, reason: unavailable, hasIdentity: false, unlocked: false };
      try {
        const keys = await backend.keys();
        return { available: true, reason: null, hasIdentity: keys.includes(IDENTITY), unlocked: !!wrapKey };
      } catch (e) {
        return { available: false, reason: `Browser storage refused access: ${e?.message || e}`, hasIdentity: false, unlocked: false };
      }
    },

    /**
     * Loads (or on first use creates) the wrapping key. Call only from an
     * explicit "unlock this device" action. Returns the identity secret, or
     * null when this browser has none yet.
     */
    async unlock() {
      if (unavailable) throw new Error(unavailable);
      let key = await backend.get(WRAP);
      if (!key) {
        key = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        await backend.put(WRAP, key);
      }
      if (key.extractable) throw new Error("The stored wrapping key is extractable; refusing to use it.");
      wrapKey = key;
      const sealed = await backend.get(IDENTITY);
      return sealed ? open(sealed, AD_IDENTITY) : null;
    },

    lock() { wrapKey = null; },

    async saveIdentity(secret) {
      need();
      await backend.put(IDENTITY, await seal(secret, AD_IDENTITY));
    },

    /**
     * Seals a session or group state. `messageId` is the last message the
     * state has processed; it is bound into the seal and returned on load.
     */
    async saveState(name, bytes, messageId) {
      need();
      if (!/^[\w:.-]{1,80}$/.test(name)) throw new Error("bad state name");
      if (!Number.isSafeInteger(messageId) || messageId < 0) throw new Error("bad message id");
      const sealed = await seal(bytes, adState(name, messageId));
      await backend.put(`state:${name}`, { ...sealed, messageId });
    },

    /**
     * Opens a state. When `newestSeen` (the newest message id the chat shows
     * as already handled) is ahead of the stored state, the state was rolled
     * back and is refused.
     */
    async loadState(name, newestSeen = 0) {
      need();
      const record = await backend.get(`state:${name}`);
      if (!record) return null;
      const bytes = await open(record, adState(name, record.messageId));
      if (record.messageId < newestSeen) throw new Error(`Overlay state for ${name} is older than messages it already handled: it was rolled back.`);
      return { bytes, messageId: record.messageId };
    },

    async deleteState(name) { need(); await backend.delete(`state:${name}`); },

    /** "Clear this device": the wrapping key, identity and every state. */
    async forget() {
      wrapKey = null;
      if (!unavailable) await backend.clear();
    },
  };
}
