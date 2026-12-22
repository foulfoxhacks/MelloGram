// Telegram sign-in: resume a session kept in this browser, or start a new one
// by QR code or phone code. The client and its keys live in IndexedDB through
// mtcute's IdbStorage; nothing is sent to the Worker beyond opaque MTProto.
import { openChats } from "./chats.js";
import { others, readAccounts, removeAccount, switchTo, writeAccounts } from "./accounts-store.js";

// Several accounts: each has its own database; this page signs in to the active one.
const registry = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };
const activeDb = () => readAccounts(registry()).active;

const byId = (id) => document.getElementById(id);
const signin = byId("signin");
const options = byId("signin-options");
const qr = byId("signin-qr");
const phone = byId("signin-phone");
const note = byId("signin-note");
const qrPanel = byId("qr-panel");
const canvas = byId("qr-code");
const form = byId("signin-form");
const input = byId("signin-value");
const submit = byId("signin-submit");
const resend = byId("signin-resend");
const cancel = byId("signin-cancel");

const READY_NOTE = "Sign in with Telegram. This browser keeps the session until you sign out.";
const DISABLED_NOTE = "Browser sign-in is disabled on this deployment.";

let available = false;
let current; // the shared client: { sdk, client }
let active; // the attempt in progress, if any
let signedIn = false;
let busy = false;

function setButtons() {
  const off = !available || busy || signedIn;
  qr.disabled = phone.disabled = off;
  cancel.disabled = !active;
}

function clearCode(attempt) {
  if (attempt) {
    clearTimeout(attempt.qrTimer);
    clearInterval(attempt.resendTimer);
    attempt.resendTimer = undefined;
  }
  resend.hidden = true;
  resend.disabled = true;
  resend.textContent = "Resend code";
  canvas.width = 0;
  qrPanel.hidden = true;
}

function updateResend(attempt, sent) {
  clearInterval(attempt.resendTimer);
  attempt.resendTimer = undefined;
  attempt.nextType = sent.nextType;
  if (!attempt.nextType || attempt.nextType === "none") {
    resend.hidden = true;
    resend.disabled = true;
    return;
  }
  const method = ({ app: "Telegram app", sms: "SMS", email: "email", call: "phone call", flash_call: "flash call", missed_call: "missed call", firebase: "SMS", fragment: "Fragment", sms_word: "SMS", sms_phrase: "SMS" })[attempt.nextType] || "another method";
  let left = Math.max(0, Number(sent.timeout) || 0);
  const render = () => {
    resend.disabled = left > 0;
    resend.textContent = left > 0 ? `Resend via ${method} in ${left}s` : `Resend via ${method}`;
  };
  resend.hidden = false;
  render();
  if (left > 0) {
    attempt.resendTimer = setInterval(() => {
      if (active !== attempt) {
        clearInterval(attempt.resendTimer);
        return;
      }
      left -= 1;
      render();
      if (left <= 0) {
        clearInterval(attempt.resendTimer);
        attempt.resendTimer = undefined;
      }
    }, 1000);
  }
}

// Builds (or rebuilds) the client and restores a session left by an earlier
// visit. A stored session that cannot be checked right now is not fatal: the
// sign-in buttons still work, and the next attempt reconnects.
async function boot() {
  if (!available || busy || active || signedIn || current) return;
  busy = true;
  setButtons();
  try {
    const [sdk, response] = await Promise.all([
      import("./generated/telegram.js"),
      fetch("/api/telegram-config", {
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      }),
    ]);
    if (!response.ok) throw new Error("Sign-in unavailable");
    const client = sdk.createTelegram(await response.json(), location.href, activeDb());
    if (!available) {
      void client.destroy().catch(() => {});
      return;
    }
    current = { sdk, client };
    note.textContent = "Connecting to Telegram…";
    // A hung connection must not leave the page on "Connecting…": after the
    // timeout the sign-in buttons are offered instead.
    const user = await sdk.resumeSession(client, AbortSignal.timeout(15000)).catch(() => null);
    if (!available) return;
    if (user) return signedInAs(user);
    note.textContent = READY_NOTE;
    offerReturn();
  } catch {
    current?.client.destroy().catch(() => {});
    current = undefined;
    note.textContent = "Could not reach Telegram. Check your connection and try again.";
  } finally {
    busy = false;
    setButtons();
  }
}

function signedInAs(user) {
  if (!current) return;
  signedIn = true;
  clearCode(active);
  active = undefined;
  form.reset();
  form.hidden = true;
  cancel.hidden = true;
  options.hidden = false;
  submit.disabled = false;
  qrPanel.hidden = true;
  signin.hidden = true;
  note.textContent = "";
  setButtons();
  backTo.hidden = true;
  openChats(current.client, current.sdk, user, ended, { db: activeDb() });
}

// While adding an account, the other signed-in accounts stay one click away.
const backTo = document.createElement("button");
backTo.type = "button";
backTo.className = "mw-btn mw-ghost";
backTo.hidden = true;
cancel.after(backTo);
function offerReturn() {
  const state = readAccounts(registry());
  const other = others(state)[0];
  backTo.hidden = !other;
  if (!other) return;
  backTo.textContent = `Back to ${other.name}`;
  backTo.onclick = () => { writeAccounts(registry(), switchTo(state, other.db)); location.reload(); };
}

// Called by the chats view when the session ends, either because the user
// signed out, cleared this browser, or Telegram revoked the key.
function ended(message, { removed = false } = {}) {
  if (removed) {
    // The account left this browser: drop it, and open another signed-in one.
    const state = readAccounts(registry());
    const next = writeAccounts(registry(), removeAccount(state, state.active));
    if (next.active !== state.active) { location.reload(); return; }
  }
  signedIn = false;
  const previousAttempt = active;
  active = undefined;
  clearCode(previousAttempt);
  form.reset();
  form.hidden = true;
  cancel.hidden = true;
  options.hidden = false;
  signin.hidden = false;
  submit.disabled = false;
  note.textContent = message || READY_NOTE;
  setButtons();
  current?.client.destroy().catch(() => {});
  current = undefined;
}

function field(attempt, step, label, type, autocomplete, mode = "text") {
  if (active !== attempt) return;
  attempt.step = step;
  input.value = "";
  input.type = type;
  input.autocomplete = autocomplete;
  input.inputMode = mode;
  byId("signin-label").textContent = label;
  submit.textContent = step === "phone" ? "Request code" : "Continue";
  submit.disabled = false;
  form.hidden = false;
  input.focus();
}

// A half-finished attempt leaves the socket in an unknown state, so the client
// is thrown away and rebuilt from storage on the next click.
function reset(attempt, message) {
  if (active !== attempt) return;
  active = undefined;
  attempt.abort.abort();
  clearCode(attempt);
  form.reset();
  form.hidden = true;
  cancel.hidden = true;
  options.hidden = false;
  submit.disabled = false;
  note.textContent = message;
  setButtons();
  if (current?.client === attempt.client) {
    current.client.destroy().catch(() => {});
    current = undefined;
  }
  (available ? qr : signin.querySelector("a"))?.focus();
}

async function start(kind) {
  if (!available || active || signedIn) return;
  if (!current) {
    await boot();
    if (!current || !available) return;
  }
  const attempt = { abort: new AbortController(), sdk: current.sdk, client: current.client };
  active = attempt;
  options.hidden = true;
  cancel.hidden = false;
  setButtons();
  note.textContent = kind === "phone"
    ? "Enter your existing Telegram account’s phone number."
    : "Connecting to Telegram for a QR code…";
  try {
    const sdk = attempt.sdk;
    const client = attempt.client;
    if (kind === "phone") {
      field(attempt, "phone", "Phone number with country code", "tel", "tel", "tel");
      return;
    }
    const signal = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(180000)]);
    const user = await client.signInQr({
      abortSignal: signal,
      onUrlUpdated(url, expires) {
        if (active !== attempt) return;
        clearCode(attempt);
        if (expires.getTime() <= Date.now()) return;
        sdk.drawLoginCode(canvas, url);
        qrPanel.hidden = false;
        note.textContent = "Scan the QR code in Telegram. The code refreshes automatically.";
        attempt.qrTimer = setTimeout(() => clearCode(attempt), expires.getTime() - Date.now());
      },
      onQrScanned() {
        if (active !== attempt) return;
        clearCode(attempt);
        note.textContent = "QR code scanned. Finishing sign-in…";
      },
      password: () => new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        attempt.password = (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        };
        clearCode(attempt);
        field(attempt, "qr-password", "Telegram two-step verification password", "password", "current-password");
        note.textContent = attempt.passwordRejected
          ? "Telegram rejected that password. Try again."
          : "Telegram requires your two-step verification password.";
      }),
      invalidPasswordCallback() { attempt.passwordRejected = true; },
    });
    signedInAs(user);
  } catch (error) {
    reset(attempt, attempt.sdk?.telegramError(error, "Could not complete Telegram sign-in. Try again.") ?? "Sign-in could not be loaded. Try again.");
  }
}

export function setLoginAvailability(enabled, unavailable = false) {
  available = enabled;
  if (!enabled) {
    if (current && !signedIn) {
      current.client.destroy().catch(() => {});
      current = undefined;
    }
    qr.disabled = phone.disabled = true;
    if (!active && !signedIn && !signin.hidden) {
      note.textContent = unavailable ? "Could not check sign-in availability. Reload to try again." : DISABLED_NOTE;
    }
    return;
  }
  setButtons();
  if (!active && !signedIn && !current) void boot();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const attempt = active;
  if (!attempt?.step || submit.disabled) return;
  const { client, sdk, step } = attempt;
  const value = input.value;
  input.value = "";
  if (step === "phone" && !/^\+[1-9]\d{5,14}$/.test(value.trim())) {
    note.textContent = "Enter your phone number with a + and country code.";
    input.focus();
    return;
  }
  submit.disabled = true;
  note.textContent = "Waiting for Telegram…";
  try {
    if (step === "qr-password") {
      attempt.password(value);
      return;
    }
    const abortSignal = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(30000)]);
    if (step === "phone") {
      attempt.phone = value.trim();
      const sent = await client.sendCode({ phone: attempt.phone, abortSignal });
      if (active !== attempt) return;
      if (!sent.phoneCodeHash) return signedInAs(sent);
      if (["email_required", "firebase", "fragment", "missed_call", "flash_call"].includes(sent.type)) {
        return reset(attempt, "This Telegram verification method is unavailable on the web. Try QR sign-in.");
      }
      attempt.codeHash = sent.phoneCodeHash;
      field(attempt, "code", "Telegram verification code", "text", "one-time-code");
      updateResend(attempt, sent);
      if (sent.type === "app") {
        note.textContent = "Telegram sent the code as a service message to your other signed-in Telegram apps—not by SMS. Open Telegram on another device to read it."
          + (sent.nextType === "none" ? " Telegram did not offer another delivery method for this login." : "");
      } else if (sent.type === "sms" || sent.type === "sms_word" || sent.type === "sms_phrase") {
        note.textContent = "Telegram sent the code by SMS. Wait for the message, then enter it here.";
      } else if (sent.type === "email") {
        note.textContent = "Telegram sent the code to your configured login email. Check that inbox, including spam.";
      } else {
        note.textContent = "Enter the code Telegram sent using the delivery method shown for your account.";
      }
    } else {
      const user = step === "code"
        ? await client.signIn({ phone: attempt.phone, phoneCodeHash: attempt.codeHash, phoneCode: value.trim(), abortSignal })
        : await client.checkPassword({ password: value, abortSignal });
      signedInAs(user);
    }
  } catch (error) {
    if (active !== attempt) return;
    if (step === "code" && sdk.needsPassword(error)) {
      field(attempt, "password", "Telegram two-step verification password", "password", "current-password");
      note.textContent = "Telegram requires your two-step verification password.";
    } else {
      note.textContent = sdk.telegramError(error, "Telegram could not complete this step. Try again or use QR sign-in.");
      input.focus();
    }
  } finally {
    if (active === attempt && step !== "qr-password") submit.disabled = false;
  }
});

resend.addEventListener("click", async () => {
  const attempt = active;
  if (!attempt || attempt.step !== "code" || !attempt.nextType || resend.disabled) return;
  resend.disabled = true;
  note.textContent = "Asking Telegram for the next delivery method…";
  try {
    const abortSignal = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(30000)]);
    const sent = await attempt.client.resendCode({
      phone: attempt.phone,
      phoneCodeHash: attempt.codeHash,
      abortSignal,
    });
    if (active !== attempt) return;
    if (!sent.phoneCodeHash) return signedInAs(sent);
    attempt.codeHash = sent.phoneCodeHash;
    updateResend(attempt, sent);
    note.textContent = sent.type === "app"
      ? "Telegram sent a new code to your other signed-in Telegram apps—not by SMS."
      : sent.type === "email"
        ? "Telegram sent a new code to your configured login email."
        : "Telegram sent a new code using the delivery method shown for your account.";
  } catch (error) {
    if (active !== attempt) return;
    const message = attempt.sdk.telegramError(error, "Telegram could not resend this code. Check the original delivery method or try QR sign-in.");
    if (/SEND_CODE_UNAVAILABLE/i.test(String(error?.message || error)) || /did not offer another delivery method/i.test(message)) {
      attempt.nextType = "none";
      clearInterval(attempt.resendTimer);
      attempt.resendTimer = undefined;
      resend.hidden = true;
    }
    note.textContent = message;
  } finally {
    if (active === attempt && !resend.hidden && attempt.resendTimer == null) resend.disabled = false;
  }
});

qr.addEventListener("click", () => void start("qr"));
phone.addEventListener("click", () => void start("phone"));
cancel.addEventListener("click", () => {
  if (active) reset(active, "Sign-in canceled.");
});
