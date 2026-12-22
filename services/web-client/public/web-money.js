// MelloGram Web: account security and money, as in the desktop and Android
// apps (account_security.js, money.js), on mtcute in the browser.
//   • two-step verification: turn on, change password or hint, recovery email
//     (set, confirm, resend, cancel), turn off, 7-day reset; change phone number
//   • Stars: balance, history, subscriptions (cancel/restore), paying Stars
//     invoices from links; received gifts (show/hide, convert); Premium gift codes
// Every destructive step asks for the password again and for confirmation;
// every payment shows the exact amount and recipient first. Card payments need
// the payment provider's page in a separate secure window, which the browser
// client does not have; those go to the apps.
import { showDialog, showMenu } from "./message-tools.js";

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
  return node;
};

// ---- pure helpers (tested) ----------------------------------------------------------

const num = (v) => (v == null ? 0 : typeof v === "number" ? v : Number(String(v)));

/** "⭐ 1,250" for a StarsAmount (or a plain number of Stars); TON for starsTonAmount. */
export function starsText(a) {
  if (a == null) return "—";
  if (typeof a === "number" || typeof a === "bigint" || a.high !== undefined) return `⭐ ${new Intl.NumberFormat("en").format(num(a))}`;
  if (a._ === "starsTonAmount") return `${new Intl.NumberFormat("en", { maximumFractionDigits: 4 }).format(num(a.amount) / 1e9)} TON`;
  const v = num(a.amount) + num(a.nanos) / 1e9;
  return `⭐ ${new Intl.NumberFormat("en", { maximumFractionDigits: 2 }).format(v)}`;
}

/** Slug from t.me/invoice/<slug>, t.me/$<slug> or tg://invoice?slug=<slug>; null otherwise. */
export function invoiceSlug(link) {
  const s = String(link || "").trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/(?:invoice\/|\$)([\w-]{1,128})\/?(?:[?#].*)?$/i) || s.match(/^tg:\/\/invoice\?(?:.*&)?slug=([\w-]{1,128})/i);
  return m ? m[1] : null;
}

/** Slug from t.me/giftcode/<slug> or a bare code. */
export function giftCodeSlug(link) {
  const s = String(link || "").trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/giftcode\/([\w-]{1,128})\/?$/i) || s.match(/^([\w-]{1,128})$/);
  return m ? m[1] : null;
}

/** Why a new password can't be used, or null. */
export function newPasswordProblem(password, repeat, hint) {
  if (!password) return "Enter a new password.";
  if (password !== repeat) return "The two passwords do not match.";
  if (hint && hint.trim().toLowerCase() === password.trim().toLowerCase()) return "The hint must not be the password itself.";
  if (String(hint || "").length > 128) return "The hint can be at most 128 characters.";
  return null;
}

/** Two-step state from account.password, as shown to the user. */
export function twoStepSummary(pwd, now = Date.now() / 1000) {
  const reset = pwd.pendingResetDate ? (pwd.pendingResetDate > now ? { state: "waiting", until: pwd.pendingResetDate } : { state: "ready" }) : { state: "none" };
  return {
    on: Boolean(pwd.hasPassword), recovery: Boolean(pwd.hasRecovery), hint: pwd.hint || null,
    unconfirmed: pwd.emailUnconfirmedPattern || null, reset,
    supported: pwd.newAlgo?._ === "passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow",
  };
}

/** `EMAIL_UNCONFIRMED_6` → { length: 6 }; null for any other error. */
export function emailUnconfirmed(error) {
  const m = String(error?.text || error?.message || error).match(/EMAIL_UNCONFIRMED(?:_(\d+))?/);
  return m ? { length: m[1] ? Number(m[1]) : null } : null;
}

/** Total of a Stars payment form, in Stars. */
export function formTotal(form) {
  return (form?.invoice?.prices || []).reduce((sum, p) => sum + num(p.amount), 0);
}

// ---- UI -----------------------------------------------------------------------------------

export function installMoney({ client, sdk, status }) {
  const say = (t) => { status.textContent = t; };
  const tgErr = (e, fallback) => sdk.telegramError(e, fallback || String(e?.message || e));
  const self = { _: "inputPeerSelf" };

  /** A small form inside a dialog; resolves with the values or null. */
  const ask = (title, intro, fields, okText = "Continue", danger = false, check = null) => new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    showDialog(title, (body, close) => {
      const inputs = {};
      const error = el("p", { class: "mw-muted mw-money-error", role: "alert" });
      const form = el("form", { class: "mw-money-form" },
        ...(Array.isArray(intro) ? intro : [intro]).filter(Boolean).map((t) => el("p", { text: t })),
        ...fields.map((f) => {
          const input = el("input", { name: f.name, type: f.type || "text", value: f.value || "", maxlength: String(f.max || 1024), autocomplete: "off", inputmode: f.inputmode || null });
          if (f.type === "checkbox") input.checked = Boolean(f.value);
          inputs[f.name] = input;
          return el("label", { class: "mw-money-field" }, f.type === "checkbox" ? [input, ` ${f.label}`] : [f.label, input]);
        }),
        error,
        el("div", { class: "mw-money-actions" },
          el("button", { type: "submit", class: `mw-btn ${danger ? "mw-danger" : ""}`, text: okText }),
          el("button", { type: "button", class: "mw-btn mw-ghost", text: "Cancel", onclick: () => { finish(null); close(); } })));
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const v = Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.type === "checkbox" ? i.checked : i.value]));
        const problem = check?.(v);
        if (problem) { error.textContent = problem; return; }
        finish(v); close();
      });
      body.append(form);
      // Closing with ✕ or Escape counts as cancel.
      const back = body.closest(".tg-dialog-back");
      new MutationObserver((_, obs) => { if (!back?.isConnected) { obs.disconnect(); finish(null); } }).observe(document.body, { childList: true });
    });
  });

  const confirmStep = (title, text, okText) => ask(title, text, [], okText, /off|remove|reset|convert|cancel/i.test(okText)).then((v) => v != null);

  // ---- two-step verification ----

  async function confirmEmailCode(length) {
    const v = await ask("Confirm recovery email", `Enter the ${length ? `${length}-digit ` : ""}code Telegram sent to your recovery email. Until then the change is not finished.`, [{ name: "code", label: "Code", inputmode: "numeric", max: 12 }], "Confirm");
    if (!v) return say("Recovery email not confirmed yet. Open Two-step verification to enter the code later.");
    await client.call({ _: "account.confirmPasswordEmail", code: v.code.replace(/\s/g, "") });
    say("Recovery email confirmed.");
  }

  async function withEmailStep(run, done) {
    try { await run(); say(done); }
    catch (e) { const u = emailUnconfirmed(e); if (u) await confirmEmailCode(u.length); else throw e; }
  }

  const newFields = (email) => [
    { name: "password", label: "New password", type: "password" }, { name: "repeat", label: "Repeat the new password", type: "password" },
    { name: "hint", label: "Hint (optional)", max: 128 }, ...(email ? [{ name: "email", label: "Recovery email (optional)", type: "email", max: 254 }] : []),
  ];

  async function twoStep() {
    let pwd;
    try { pwd = await client.call({ _: "account.getPassword" }); } catch (e) { return say(tgErr(e, "Two-step verification is unavailable.")); }
    const s = twoStepSummary(pwd);
    const items = [];
    if (!s.supported) say("Telegram asked for a password algorithm this version does not know; changes are disabled.");
    if (!s.on) items.push({ label: "Turn on two-step verification", run: enable });
    else {
      items.push({ label: "Change password", run: change }, { label: "Change hint", run: () => hint(s) }, { label: s.recovery ? "Change recovery email" : "Set recovery email", run: email },
        { label: "Forgot password? (reset)", run: () => reset(s) }, { label: "Turn off two-step verification", danger: true, run: remove });
    }
    if (s.unconfirmed) items.push({ label: `Enter code sent to ${s.unconfirmed}`, run: () => confirmEmailCode(null) }, { label: "Resend email code", run: () => client.call({ _: "account.resendPasswordEmail" }).then(() => say("Code sent again.")) }, { label: "Cancel unconfirmed email", run: () => client.call({ _: "account.cancelPasswordEmail" }).then(() => say("Email cancelled.")) });
    if (s.reset.state === "waiting") items.push({ label: `Cancel reset (due ${new Date(s.reset.until * 1000).toLocaleString()})`, run: () => client.call({ _: "account.declinePasswordReset" }).then(() => say("Reset cancelled; your password stays.")) });
    items.push({ label: "Change phone number", run: changePhone });
    const wrap = (fn) => () => fn().catch((e) => say(tgErr(e, "Not changed.")));
    const r = document.getElementById("reload-chats").getBoundingClientRect();
    say(s.on ? `Two-step verification is on${s.hint ? ` (hint: ${s.hint})` : ""}${s.recovery ? ", recovery email set" : ", no recovery email"}.` : "Two-step verification is off.");
    showMenu(r.left, r.bottom + 4, (s.supported ? items : items.filter((i) => !/password|hint|email|Turn/.test(i.label))).map((i) => ({ ...i, run: wrap(i.run) })));
  }

  async function enable() {
    const v = await ask("Turn on two-step verification", "You will be asked for this password, in addition to the code, on new devices.", newFields(true), "Set password", false, (x) => newPasswordProblem(x.password, x.repeat, x.hint));
    if (!v) return;
    await withEmailStep(() => client.enableCloudPassword({ password: v.password, hint: v.hint || undefined, email: v.email || undefined }), "Two-step verification is on.");
  }

  async function change() {
    const v = await ask("Change password", null, [{ name: "current", label: "Current password", type: "password" }, ...newFields(false)], "Change password", false,
      (x) => (!x.current ? "Enter your current password." : newPasswordProblem(x.password, x.repeat, x.hint)));
    if (!v) return;
    await client.changeCloudPassword({ currentPassword: v.current, newPassword: v.password, hint: v.hint || undefined });
    say("Password changed.");
  }

  async function hint(s) {
    const v = await ask("Change hint", s.hint ? `Current hint: ${s.hint}` : "There is no hint now.", [{ name: "current", label: "Current password", type: "password" }, { name: "hint", label: "New hint", max: 128 }], "Save", false,
      (x) => (!x.current ? "Enter your current password." : x.hint && x.hint.trim().toLowerCase() === x.current.trim().toLowerCase() ? "The hint must not be the password itself." : null));
    if (!v) return;
    // Telegram sets hint and password together: re-send the same password with a new salt.
    await client.changeCloudPassword({ currentPassword: v.current, newPassword: v.current, hint: v.hint });
    say("Hint saved.");
  }

  async function email() {
    const v = await ask("Recovery email", "Leave the email empty to remove it.", [{ name: "current", label: "Current password", type: "password" }, { name: "email", label: "Recovery email", type: "email", max: 254 }], "Save", false, (x) => (!x.current ? "Enter your current password." : null));
    if (!v) return;
    if (!v.email.trim() && !await confirmStep("Remove recovery email?", "Without it, a forgotten password can only be removed after a 7-day wait.", "Remove email")) return;
    const pwd = await client.call({ _: "account.getPassword" });
    const check = await client.computeSrpParams(pwd, v.current);
    await withEmailStep(() => client.call({ _: "account.updatePasswordSettings", password: check, newSettings: { _: "account.passwordInputSettings", email: v.email.trim() } }), v.email.trim() ? "Recovery email saved." : "Recovery email removed.");
  }

  async function remove() {
    const v = await ask("Turn off two-step verification", "Anyone with a login code for your number could then sign in without a password. Your recovery email is removed too.", [{ name: "current", label: "Current password", type: "password" }], "Next", true, (x) => (!x.current ? "Enter your current password." : null));
    if (!v) return;
    if (!await confirmStep("Turn off two-step verification?", "This removes the password and recovery email on every device. This cannot be undone.", "Turn off")) return;
    const pwd = await client.call({ _: "account.getPassword" });
    const check = await client.computeSrpParams(pwd, v.current);
    await client.call({ _: "account.updatePasswordSettings", password: check, newSettings: { _: "account.passwordInputSettings", newAlgo: { _: "passwordKdfAlgoUnknown" }, newPasswordHash: new Uint8Array(0), hint: "", email: "" } });
    say("Two-step verification is off.");
  }

  async function reset(s) {
    if (s.recovery) {
      const r = await client.call({ _: "auth.requestPasswordRecovery" });
      const v = await ask("Reset with recovery email", `Telegram sent a code to ${r.emailPattern}. After you enter it the password is removed; you can set a new one afterwards.`, [{ name: "code", label: "Code", inputmode: "numeric", max: 12 }], "Remove password", true);
      if (!v) return;
      await client.call({ _: "auth.recoverPassword", code: v.code.replace(/\s/g, "") });
      return say("Password removed. Set a new one from Two-step verification.");
    }
    if (!await confirmStep("Reset password?", "Without a recovery email, Telegram removes the password after a 7-day wait. You can cancel during the wait from any device. Telegram Passport data is deleted.", "Request reset")) return;
    const r = await client.call({ _: "account.resetPassword" });
    if (r._ === "account.resetPasswordOk") say("Password removed.");
    else if (r._ === "account.resetPasswordRequestedWait") say(`Reset requested; Telegram will allow it on ${new Date(r.untilDate * 1000).toLocaleString()}.`);
    else say(`A reset was refused recently; try again after ${new Date(r.retryDate * 1000).toLocaleString()}.`);
  }

  async function changePhone() {
    const v = await ask("Change phone number", "Your account, chats and contacts move to the new number.", [{ name: "phone", label: "New number (international format)", type: "tel", max: 24 }], "Send code");
    if (!v) return;
    const phone = v.phone.replace(/[^\d]/g, "");
    if (phone.length < 5) return say("Enter the number in international format.");
    if (!await confirmStep("Move your account?", `Telegram sends a code to +${phone}. Once entered, your old number no longer signs in to this account.`, "Send code")) return;
    const sent = await client.call({ _: "account.sendChangePhoneCode", phoneNumber: phone, settings: { _: "codeSettings" } });
    const c = await ask("Enter the code", `Code sent to +${phone}.`, [{ name: "code", label: "Code", inputmode: "numeric", max: 12 }], "Change number");
    if (!c) return;
    await client.call({ _: "account.changePhone", phoneNumber: phone, phoneCodeHash: sent.phoneCodeHash, phoneCode: c.code.replace(/\s/g, "") });
    say(`Your number is now +${phone}.`);
  }

  // ---- Stars ----

  async function stars() {
    showDialog("Telegram Stars", async (body) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const st = await client.call({ _: "payments.getStarsTransactions", peer: self, offset: "", limit: 30 });
        const subs = await client.call({ _: "payments.getStarsSubscriptions", peer: self, offset: "" }).catch(() => null);
        const names = new Map([...(st.users || []).map((u) => [num(u.id), [u.firstName, u.lastName].filter(Boolean).join(" ")]), ...(st.chats || []).map((c) => [num(c.id), c.title])]);
        const peerName = (p) => (p?._ === "starsTransactionPeer" ? names.get(num(p.peer.userId ?? p.peer.channelId ?? p.peer.chatId)) : { starsTransactionPeerFragment: "Fragment", starsTransactionPeerAppStore: "App Store", starsTransactionPeerPlayMarket: "Google Play", starsTransactionPeerPremiumBot: "Premium Bot", starsTransactionPeerAds: "Telegram Ads", starsTransactionPeerAPI: "Bot API" }[p?._]) || "Telegram";
        body.replaceChildren(
          el("p", { class: "mw-money-balance", text: starsText(st.balance) }),
          el("p", { class: "mw-muted", text: "Buying Stars needs the payment provider's page; use the MelloGram app or an official app. Stars invoices can be paid here." }),
          el("h4", { text: "Transactions" }),
          ...(st.history?.length ? st.history.map((t) => el("div", { class: "mw-money-row" },
            el("span", { text: `${t.title || peerName(t.peer)} · ${new Date(t.date * 1000).toLocaleDateString()}${t.refund ? " · refund" : ""}` }),
            el("b", { text: `${num(t.amount.amount) < 0 ? "−" : "+"}${starsText({ ...t.amount, amount: Math.abs(num(t.amount.amount)), nanos: Math.abs(num(t.amount.nanos)) })}` }))) : [el("p", { class: "mw-muted", text: "No transactions yet." })]),
          el("h4", { text: "Subscriptions" }),
          ...(subs?.subscriptions?.length ? subs.subscriptions.map((s) => el("div", { class: "mw-money-row" },
            el("span", { text: `${s.title || "Subscription"} · ${starsText(num(s.pricing.amount))} / ${Math.round(s.pricing.period / 86400)} days · ${s.canceled ? "ends" : "renews"} ${new Date(s.untilDate * 1000).toLocaleDateString()}` }),
            el("button", { type: "button", class: "mw-btn mw-ghost", text: s.canceled ? "Restore" : "Cancel", onclick: async (e) => {
              if (!await confirmStep(s.canceled ? "Restore subscription?" : "Cancel subscription?", s.canceled ? `It renews on ${new Date(s.untilDate * 1000).toLocaleDateString()} for ${starsText(num(s.pricing.amount))}.` : "You keep access until the paid period ends; it will not renew.", s.canceled ? "Restore" : "Cancel subscription")) return;
              try { await client.call({ _: "payments.changeStarsSubscription", peer: self, subscriptionId: s.id, canceled: !s.canceled }); e.target.textContent = s.canceled ? "Cancel" : "Restore"; s.canceled = !s.canceled; say("Saved."); } catch (x) { say(tgErr(x, "Not changed.")); }
            } }))) : [el("p", { class: "mw-muted", text: "No subscriptions." })]));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: tgErr(e, "Stars are unavailable.") })); }
    });
  }

  /** Pays a Stars invoice from a link, after showing amount and recipient. */
  async function payInvoice(link) {
    const slug = invoiceSlug(link);
    if (!slug) return say("That is not an invoice link.");
    const invoice = { _: "inputInvoiceSlug", slug };
    let form;
    try { form = await client.call({ _: "payments.getPaymentForm", invoice }); } catch (e) { return say(tgErr(e, "That invoice can't be opened.")); }
    if (form._ !== "payments.paymentFormStars" || form.invoice.currency !== "XTR") return say("This invoice is paid by card on the payment provider's page. Use the MelloGram app or an official app.");
    const total = formTotal(form);
    const bot = (form.users || []).find((u) => num(u.id) === num(form.botId));
    const who = bot ? [bot.firstName, bot.lastName].filter(Boolean).join(" ") + (bot.username ? ` (@${bot.username})` : "") : "the seller";
    if (!await confirmStep("Confirm payment", `${form.title}${form.description ? ` — ${form.description}` : ""}. Pay ${starsText(total)} to ${who}?`, `Pay ${starsText(total)}`)) return;
    try {
      // Pay only if the form still costs what was shown.
      const again = await client.call({ _: "payments.getPaymentForm", invoice });
      if (formTotal(again) !== total) return say("The price changed; nothing was paid.");
      await client.call({ _: "payments.sendStarsForm", formId: again.formId, invoice });
      say(`Paid ${starsText(total)}.`);
      return true;
    } catch (e) { say(tgErr(e, "Not paid.")); }
  }

  async function gifts() {
    showDialog("Gifts", async (body) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const r = await client.call({ _: "payments.getSavedStarGifts", peer: self, offset: "", limit: 50 });
        body.replaceChildren(...(r.gifts.length ? r.gifts.map((g) => {
          const ref = g.msgId ? { _: "inputSavedStarGiftUser", msgId: g.msgId } : null;
          const unique = g.gift._ === "starGiftUnique";
          return el("div", { class: "mw-money-row" },
            el("span", { text: `${unique ? `${g.gift.title} #${g.gift.num}` : starsText(num(g.gift.stars))} · ${new Date(g.date * 1000).toLocaleDateString()}${g.unsaved ? " · hidden" : ""}${g.message?.text ? ` · “${g.message.text}”` : ""}` }),
            ref ? el("button", { type: "button", class: "mw-btn mw-ghost", text: g.unsaved ? "Show" : "Hide", onclick: async (e) => {
              try { await client.call({ _: "payments.saveStarGift", unsave: !g.unsaved, stargift: ref }); g.unsaved = !g.unsaved; e.target.textContent = g.unsaved ? "Show" : "Hide"; } catch (x) { say(tgErr(x, "Not changed.")); }
            } }) : "",
            ref && !unique && g.convertStars ? el("button", { type: "button", class: "mw-btn mw-ghost", text: `Convert to ${starsText(num(g.convertStars))}`, onclick: async (e) => {
              if (!await confirmStep("Convert this gift?", `You get ${starsText(num(g.convertStars))} and the gift disappears. This cannot be undone.`, "Convert")) return;
              try { await client.call({ _: "payments.convertStarGift", stargift: ref }); e.target.closest(".mw-money-row").remove(); say("Converted."); } catch (x) { say(tgErr(x, "Not converted.")); }
            } }) : "");
        }) : [el("p", { class: "mw-muted", text: "No gifts yet." })]));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: tgErr(e, "Gifts are unavailable.") })); }
    });
  }

  async function giftCode() {
    const v = await ask("Premium gift code", null, [{ name: "code", label: "Code or t.me/giftcode/… link" }], "Check");
    if (!v) return;
    const slug = giftCodeSlug(v.code);
    if (!slug) return say("That gift code is not valid.");
    try {
      const c = await client.call({ _: "payments.checkGiftCode", slug });
      if (c.usedDate) return say(`This code was already used on ${new Date(c.usedDate * 1000).toLocaleDateString()}.`);
      if (!await confirmStep("Activate Premium?", `${c.days} days of Telegram Premium.`, "Activate")) return;
      await client.call({ _: "payments.applyGiftCode", slug });
      say("Premium activated.");
    } catch (e) { say(tgErr(e, "The code could not be used.")); }
  }

  const button = el("button", { type: "button", class: "mw-icon-btn", title: "Security, Stars and gifts", "aria-label": "Security, Stars and gifts", text: "⭐", onclick: (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(r.left, r.bottom + 4, [
      { label: "🔐 Two-step verification", run: () => twoStep().catch((x) => say(tgErr(x))) },
      { label: "⭐ Stars", run: stars },
      { label: "🧾 Pay an invoice link", run: async () => { const v = await ask("Pay an invoice", null, [{ name: "link", label: "Link (t.me/invoice/… or t.me/$…)" }], "Open"); if (v) await payInvoice(v.link); } },
      { label: "🎁 Gifts", run: gifts },
      { label: "💎 Premium gift code", run: () => giftCode().catch((x) => say(tgErr(x))) },
    ]);
  } });
  document.getElementById("reload-chats")?.before(button);

  return { payInvoice, dispose: () => button.remove() };
}
