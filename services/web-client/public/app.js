// Renders the live capability list from /api/status. No dependencies, no
// storage: the page re-fetches on load and on visibility changes so it cannot
// show a stale claim about what works.
import { setLoginAvailability } from "./signin.js";

const list = document.getElementById("capabilities");
const version = document.getElementById("version");
const stage = document.getElementById("stage");
const note = document.getElementById("status-note");

function row(item) {
  const li = document.createElement("li");
  li.dataset.ready = item.beta ? "beta" : String(item.ready);

  const mark = document.createElement("span");
  mark.className = "mark";
  mark.setAttribute("aria-hidden", "true");

  const body = document.createElement("span");
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = item.label;
  const detail = document.createElement("span");
  detail.className = "detail";
  detail.textContent = item.detail;

  body.append(label, detail);
  li.append(mark, body);
  li.setAttribute("aria-label", `${item.label}: ${item.ready ? "available" : item.beta ? "beta" : "unavailable"}`);
  return li;
}

function render(data) {
  list.replaceChildren(...data.capabilities.map(row));
  setLoginAvailability(data.telegramBeta === true);
  version.textContent = `v${data.version} · ${data.capabilities.filter((item) => item.ready).length} of ${data.capabilities.length} ready`;
  if (data.stage) stage.textContent = data.stage;
  note.textContent = "Status provided by /api/status.";
}

function failed() {
  list.replaceChildren();
  const li = document.createElement("li");
  li.className = "muted";
  li.textContent = "The status API did not answer. The shell still renders, but check /api/health.";
  list.append(li);
  note.textContent = "";
}

let refreshId = 0;
async function refresh() {
  const id = ++refreshId;
  try {
    const response = await fetch("/api/status", {
      headers: { Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error("Status unavailable");
    const data = await response.json();
    if (id === refreshId) render(data);
  } catch {
    if (id !== refreshId) return;
    version.textContent = "";
    stage.textContent = "status unavailable";
    setLoginAvailability(false, true);
    failed();
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});

refresh();

// ---- overlay spike ---------------------------------------------------------

const overlayRun = document.getElementById("overlay-run");
const overlayOut = document.getElementById("overlay-out");
const overlayNote = document.getElementById("overlay-note");
const overlayField = (id) => document.getElementById(id);

// Runs one full pairwise exchange with two throwaway identities. Everything is
// in memory: no secret is stored, and leaving the page throws it away.
async function runOverlay() {
  overlayRun.disabled = true;
  overlayOut.hidden = true;
  const allocations = [];
  overlayNote.textContent = "Loading the WebAssembly module…";
  try {
    const { default: init, WasmIdentity, WasmSession, accept } = await import("./wasm/mellogram_overlay.js");
    await init();
    const alice = WasmIdentity.generate();
    allocations.push(alice);
    const bob = WasmIdentity.generate();
    allocations.push(bob);
    const chat = 424242;

    const outbound = WasmSession.start(alice, bob.bundle(), chat);
    allocations.push(outbound);
    const cipher = outbound.encrypt("hello from the browser", chat);
    const accepted = JSON.parse(accept(bob, cipher, chat));
    const state = Uint8Array.from(atob(accepted.state), (c) => c.charCodeAt(0));
    let inbox;
    try { inbox = WasmSession.fromState(state); }
    finally { state.fill(0); }
    allocations.push(inbox);
    const reply = outbound.decrypt(inbox.encrypt("read you loud and clear", chat), chat);
    const safety = alice.safetyNumber(bob.bundle());
    if (accepted.plaintext !== "hello from the browser" || reply !== "read you loud and clear"
        || outbound.awaitingReply() || safety !== bob.safetyNumber(alice.bundle())) {
      throw new Error("The exchange did not verify.");
    }

    overlayField("overlay-safety").textContent = safety;
    overlayField("overlay-cipher").textContent = `${cipher.slice(0, 64)}…`;
    overlayField("overlay-roundtrip").textContent = accepted.plaintext;
    overlayOut.hidden = false;
    overlayNote.textContent = "Both sides agree on the safety number, and the message plus its reply decrypted.";
  } catch (e) {
    overlayNote.textContent = `The overlay module did not load: ${e}`;
  } finally {
    for (const value of allocations.reverse()) value.free();
    overlayRun.disabled = false;
  }
}

overlayRun?.addEventListener("click", runOverlay);

// ---- group round trip ---------------------------------------------------------
// Three throwaway members, in memory: Alice's sender key reaches Bob and Carol
// inside envelopes (as it would inside their pairwise chats), both read her
// message, and Carol asks for a key the way a member who can't read would.

const groupRun = document.getElementById("overlay-group-run");
const groupNote = document.getElementById("overlay-group-note");

async function runGroup() {
  groupRun.disabled = true;
  const allocations = [];
  const keep = (v) => (allocations.push(v), v);
  groupNote.textContent = "Loading the WebAssembly module…";
  try {
    const wasm = await import("./wasm/mellogram_overlay.js");
    await wasm.default();
    const group = -1001234567890;
    const [alice, bob, carol] = [1, 2, 3].map(() => keep(wasm.WasmIdentity.generate()));
    const key = keep(wasm.WasmSenderKey.generate());
    const envelope = wasm.groupKeyEnvelope(group, key);
    const atBob = keep(wasm.WasmGroupReceiver.fromKey(JSON.parse(wasm.openGroupKeyEnvelope(envelope)).key));
    const cipher = key.encrypt(alice, "hello, group", group);
    const bobReads = atBob.decrypt(alice.bundle(), cipher, group);
    // Carol has no key yet: she asks, Alice answers with the same envelope.
    const request = wasm.groupKeyRequest(group);
    if (wasm.classify(request) !== "request" || wasm.openGroupKeyRequest(request) !== group) throw new Error("The key request did not round-trip.");
    const atCarol = keep(wasm.WasmGroupReceiver.fromKey(JSON.parse(wasm.openGroupKeyEnvelope(envelope)).key));
    const carolReads = atCarol.decrypt(alice.bundle(), cipher, group);
    let wrongSender = false;
    try { keep(wasm.WasmGroupReceiver.fromKey(JSON.parse(wasm.openGroupKeyEnvelope(envelope)).key)).decrypt(bob.bundle(), cipher, group); } catch { wrongSender = true; }
    if (bobReads !== "hello, group" || carolReads !== "hello, group" || !wrongSender || wasm.classify(cipher) !== "group") throw new Error("The group exchange did not verify.");
    void carol;
    groupNote.textContent = `Bob and Carol both read Alice's message under key ${key.id().slice(0, 8)}…; Carol got it by asking. A message checked against the wrong sender was refused.`;
  } catch (e) {
    groupNote.textContent = `The group demo failed: ${e}`;
  } finally {
    for (const v of allocations.reverse()) v.free?.();
    groupRun.disabled = false;
  }
}

groupRun?.addEventListener("click", runGroup);

// ---- this browser's overlay key -----------------------------------------------

const device = {
  status: document.getElementById("device-status"),
  unlock: document.getElementById("device-unlock"),
  lock: document.getElementById("device-lock"),
  forget: document.getElementById("device-forget"),
  out: document.getElementById("device-out"),
  bundle: document.getElementById("device-bundle"),
};
let overlayStore = null;

async function deviceRefresh() {
  if (!device.status) return;
  const { createOverlayStore } = await import("./overlay-store.js");
  overlayStore ||= createOverlayStore();
  const s = await overlayStore.status();
  device.unlock.hidden = !s.available || s.unlocked;
  device.lock.hidden = !s.unlocked;
  device.forget.hidden = !s.available || (!s.hasIdentity && !s.unlocked);
  if (!s.unlocked) device.out.hidden = true;
  device.status.textContent = !s.available ? s.reason
    : s.unlocked ? "Unlocked for this tab. Lock it when you are done."
    : s.hasIdentity ? "This browser has an overlay key. It stays sealed until you unlock it."
    : "No overlay key in this browser yet. Unlocking creates one.";
}

device.unlock?.addEventListener("click", async () => {
  device.unlock.disabled = true;
  try {
    const wasm = await import("./wasm/mellogram_overlay.js");
    await wasm.default();
    let secret = await overlayStore.unlock();
    let identity;
    if (secret) {
      identity = wasm.WasmIdentity.fromSecret(secret);
    } else {
      identity = wasm.WasmIdentity.generate();
      secret = identity.secretBytes();
      await overlayStore.saveIdentity(secret);
    }
    secret.fill(0);
    device.bundle.textContent = identity.bundle();
    identity.free();
    device.out.hidden = false;
  } catch (e) {
    device.status.textContent = `Could not unlock: ${e?.message || e}`;
    device.unlock.disabled = false;
    return;
  }
  device.unlock.disabled = false;
  deviceRefresh();
});
device.lock?.addEventListener("click", () => { overlayStore.lock(); deviceRefresh(); });
device.forget?.addEventListener("click", async () => {
  if (!confirm("Clear this browser's overlay key? Chats encrypted to it can no longer be read here.")) return;
  await overlayStore.forget();
  deviceRefresh();
});
deviceRefresh().catch((e) => { if (device.status) device.status.textContent = String(e); });
