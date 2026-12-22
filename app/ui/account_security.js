// Settings → Two-Step Verification, Phone Number, Login Email and Passkeys,
// plus "Forgot password?" on the sign-in screen. Behaviour follows Telegram's
// own apps; this is MelloGram's own implementation on the documented API.
//
// Safety rules: every change that needs the password asks for it again; every
// destructive step shows what it will do and needs an explicit confirmation;
// after every step the state is reloaded from Telegram rather than assumed.
"use strict";

(() => {
  const { Bridge, UI, h } = window.MelloGram;

  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const when = (t) => new Date(t * 1000).toLocaleString();
  const until = (t) => {
    const s = Math.max(0, t - Date.now() / 1000);
    const d = Math.floor(s / 86400), hrs = Math.floor((s % 86400) / 3600), m = Math.ceil((s % 3600) / 60);
    return d ? `${d} day${d === 1 ? "" : "s"} ${hrs} h` : hrs ? `${hrs} h ${m} min` : `${m} min`;
  };

  /** A modal form. `fields`: [{ name, label, type, value, placeholder, hint, meter, autocomplete }].
   *  `check(values)` may return an error string. Resolves with the values, or null if cancelled. */
  function ask(title, intro, fields, okLabel = "Continue", { danger = false, check } = {}) {
    return new Promise((resolve) => {
      const inputs = {};
      const err = h("p", { class: "mg-error mg-sec-error", hidden: true });
      const rows = fields.map((f) => {
        const input = h("input", {
          type: f.type || "text", name: f.name, value: f.value || "", placeholder: f.placeholder || "",
          autocomplete: f.autocomplete || (f.type === "password" ? "off" : "off"), maxLength: f.max || 1024,
          inputmode: f.inputmode || null, spellcheck: false,
        });
        if (f.type === "checkbox") { input.checked = Boolean(f.value); input.value = "on"; }
        inputs[f.name] = input;
        const extra = [];
        if (f.meter) extra.push(meter(input));
        if (f.hint) extra.push(h("small", { class: "mg-hint", text: f.hint }));
        if (f.type === "checkbox") return h("label", { class: "mg-check mg-sec-field" }, input, ` ${f.label}`, ...extra);
        return h("label", { class: "mg-sec-field" }, f.label, input, ...extra);
      });
      let close;
      const done = (v) => { close(); resolve(v); };
      const submit = (e) => {
        e?.preventDefault();
        const values = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.type === "checkbox" ? el.checked : el.value]));
        const problem = check?.(values);
        if (problem) { err.textContent = problem; err.hidden = false; return; }
        done(values);
      };
      const form = h("form", { class: "mg-sec-form", onsubmit: submit },
        ...(Array.isArray(intro) ? intro : [intro]).filter(Boolean).map((t) => (t instanceof Node ? t : h("p", { text: t }))),
        ...rows, err,
        h("div", { class: "mg-toolbar" },
          h("button", { class: `mg-btn ${danger ? "mg-danger" : "mg-primary"}`, type: "submit", text: okLabel }),
          h("button", { class: "mg-btn", type: "button", text: "Cancel", onclick: () => done(null) })));
      close = UI.modal(title, form);
      setTimeout(() => form.querySelector("input")?.focus(), 30);
    });
  }

  /** zxcvbn strength meter under a password input (scored in Rust). */
  function meter(input) {
    const bar = h("span", { class: "mg-sec-meter-bar" });
    const label = h("small", { class: "mg-hint" });
    const box = h("span", { class: "mg-sec-meter", "data-score": "-1" }, h("span", { class: "mg-sec-meter-track" }, bar), label);
    let seq = 0;
    input.addEventListener("input", async () => {
      const mine = ++seq;
      if (!input.value) { box.dataset.score = "-1"; label.textContent = ""; return; }
      try {
        const r = await call("password_strength", { password: input.value });
        if (mine !== seq) return;
        box.dataset.score = String(r.score);
        label.textContent = ["Very weak", "Weak", "Fair", "Strong", "Very strong"][r.score] + (r.advice ? ` — ${r.advice}` : "");
      } catch { /* the meter is advice only */ }
    });
    return box;
  }

  const button = (text, onclick, cls = "") => h("button", { class: `mg-btn ${cls}`.trim(), type: "button", text, onclick });
  const busy = (fn) => async (e) => {
    const b = e?.currentTarget;
    if (b) b.disabled = true;
    try { await fn(); } catch (x) { fail(x); } finally { if (b) b.disabled = false; }
  };

  const newPasswordFields = (withEmail) => [
    { name: "password", label: "New password", type: "password", meter: true },
    { name: "repeat", label: "Repeat the new password", type: "password" },
    { name: "hint", label: "Hint (optional)", max: 128, hint: "Shown when you are asked for the password. It must not be the password." },
    ...(withEmail ? [{ name: "email", label: "Recovery email (optional)", type: "email", max: 254, hint: "Lets you reset the password if you forget it. Without one, a forgotten password can only be removed after a 7-day wait." }] : []),
  ];
  const checkNew = (v) => {
    if (!v.password) return "Enter a new password.";
    if (v.password !== v.repeat) return "The two passwords do not match.";
    if (v.hint && v.hint.trim().toLowerCase() === v.password.trim().toLowerCase()) return "The hint must not be the password itself.";
    return null;
  };

  /** After a change that sent a code to the recovery email. */
  async function confirmEmail(length) {
    for (;;) {
      const v = await ask("Confirm your recovery email", [
        `Telegram sent a ${length ? `${length}-digit ` : ""}code to your recovery email. The change is not finished until you enter it.`,
      ], [{ name: "code", label: "Code", inputmode: "numeric", autocomplete: "one-time-code", max: 12 }], "Confirm");
      if (!v) {
        const choice = await UI.confirm("Leave the email unconfirmed?", "Until the code is entered, the recovery email does not work. You can enter it later from this page, or cancel the email.", "Keep waiting");
        if (choice) return;
        continue;
      }
      try { await call("confirm_recovery_email", { code: v.code }); UI.toast("Recovery email confirmed", "success"); return; }
      catch (e) { fail(e); }
    }
  }

  async function afterChange(outcome, doneText) {
    if (outcome?.result === "email-code-sent") await confirmEmail(outcome.length);
    else UI.toast(doneText, "success");
  }

  const reload = () => window.MelloGram.Settings?.show?.("twostep");

  // ---- flows ----

  async function enablePassword() {
    const v = await ask("Set a password", "You will be asked for this password, in addition to the code, when you sign in on a new device.", newPasswordFields(true), "Set password", { check: checkNew });
    if (!v) return;
    const outcome = await call("set_two_step_password", { current: null, new: { password: v.password, hint: v.hint, email: v.email || null } });
    await afterChange(outcome, "Two-step verification is on");
  }

  async function changePassword() {
    const cur = await ask("Change password", "Enter your current password first.", [{ name: "current", label: "Current password", type: "password" }], "Next");
    if (!cur) return;
    await call("check_two_step_password", { current: cur.current });
    const v = await ask("New password", "Choose the new password.", newPasswordFields(false), "Change password", { check: checkNew });
    if (!v) return;
    const outcome = await call("set_two_step_password", { current: cur.current, new: { password: v.password, hint: v.hint } });
    await afterChange(outcome, "Password changed");
  }

  async function changeHint(status) {
    const v = await ask("Change hint", status.hint ? `Current hint: ${status.hint}` : "There is no hint now.", [
      { name: "current", label: "Current password", type: "password" },
      { name: "hint", label: "New hint (leave empty for none)", max: 128 },
    ], "Save hint", { check: (x) => (!x.current ? "Enter your current password." : x.hint && x.hint.trim().toLowerCase() === x.current.trim().toLowerCase() ? "The hint must not be the password itself." : null) });
    if (!v) return;
    await afterChange(await call("set_two_step_hint", { current: v.current, hint: v.hint }), "Hint saved");
  }

  async function changeEmail() {
    const cur = await ask("Recovery email", "Enter your current password first.", [{ name: "current", label: "Current password", type: "password" }], "Next");
    if (!cur) return;
    const email = await call("check_two_step_password", { current: cur.current });
    const v = await ask("Recovery email", email ? `Current recovery email: ${email}` : "No recovery email is set.", [
      { name: "email", label: "New recovery email (leave empty to remove it)", type: "email", max: 254 },
    ], "Save");
    if (!v) return;
    if (!v.email.trim()) {
      if (!await UI.confirm("Remove the recovery email?", "Without a recovery email, a forgotten password cannot be reset by email; it can only be removed after a 7-day wait.", "Remove email")) return;
    }
    await afterChange(await call("set_recovery_email", { current: cur.current, email: v.email }), v.email.trim() ? "Recovery email saved" : "Recovery email removed");
  }

  async function removePassword() {
    const v = await ask("Turn off two-step verification", [
      h("p", { class: "mg-sec-warn", text: "Anyone who gets a login code for your number will be able to sign in without a password. Your recovery email is removed too." }),
    ], [{ name: "current", label: "Current password", type: "password" }], "Next", { danger: true, check: (x) => (!x.current ? "Enter your current password." : null) });
    if (!v) return;
    if (!await UI.confirm("Turn off two-step verification?", "This removes your password and recovery email from your Telegram account on every device. This cannot be undone; you can set a new password later.", "Turn off")) return;
    await call("remove_two_step_password", { current: v.current });
    UI.toast("Two-step verification is off", "success");
  }

  /** Forgot password (signed in or signing in). Returns a LoginState when signing in. */
  async function forgot(status, { login = false } = {}) {
    if (status.has_recovery) {
      const pattern = await call(login ? "login_request_recovery" : "request_password_recovery");
      const v = await ask("Reset with recovery email", `Telegram sent a code to ${pattern}.`, [
        { name: "code", label: "Code", inputmode: "numeric", autocomplete: "one-time-code", max: 12 },
      ], "Next");
      if (!v) return null;
      if (!login && !await call("check_recovery_code", { code: v.code })) throw new Error("That code is not valid or has expired.");
      const choice = await ask("New password", "Set a new password, or leave both fields empty to turn two-step verification off.", newPasswordFields(false), "Save", {
        check: (x) => (x.password || x.repeat ? checkNew(x) : null),
      });
      if (!choice) return null;
      if (!choice.password && !await UI.confirm("Turn off two-step verification?", "Your account will no longer ask for a password when signing in.", "Turn off")) return null;
      const n = choice.password ? { password: choice.password, hint: choice.hint } : null;
      if (login) return call("login_recover", { code: v.code, new: n });
      await call("recover_two_step_password", { code: v.code, new: n });
      UI.toast(n ? "New password set" : "Two-step verification is off", "success");
      return null;
    }
    const pending = status.reset;
    const text = pending?.state === "ready"
      ? "The waiting period is over. Resetting now removes your password (and any Telegram Passport data)."
      : "Without a recovery email, Telegram can remove your password after a 7-day wait. During the wait you can cancel the request from any signed-in device. Telegram Passport data is deleted when the reset happens.";
    if (!await UI.confirm("Reset password?", text, pending?.state === "ready" ? "Reset now" : "Request reset")) return null;
    const r = await call(login ? "login_reset_password" : "reset_two_step_password");
    if (r.result === "done") UI.toast("Password removed", "success");
    else if (r.result === "requested") UI.toast(`Reset requested. Telegram will allow it on ${when(r.until)}.`, "success");
    else UI.toast(`A reset was refused recently. Try again after ${when(r.retry)}.`, "error");
    return null;
  }

  async function changePhone() {
    const v = await ask("Change phone number", [
      "Your account, chats and contacts move to the new number. Contacts who have your new number saved will see you.",
    ], [{ name: "phone", label: "New number (international format)", type: "tel", placeholder: "+1 555 123 4567", max: 24 }], "Send code");
    if (!v) return;
    if (!await UI.confirm("Move your account to this number?", `Telegram will send a code to ${v.phone}. After you enter it, your old number no longer signs in to this account.`, "Send code")) return;
    const started = await call("send_change_phone_code", { phone: v.phone });
    const via = started.delivery?.via === "app" ? "in Telegram" : started.delivery?.via === "sms" ? "by SMS" : started.delivery?.via === "call" ? "by phone call" : "";
    const c = await ask("Enter the code", `Telegram sent a code to +${started.phone} ${via}.`, [{ name: "code", label: "Code", inputmode: "numeric", autocomplete: "one-time-code", max: 12 }], "Change number");
    if (!c) return;
    await call("change_phone", { phone: started.phone, hash: started.hash, code: c.code });
    UI.toast(`Your number is now +${started.phone}`, "success");
  }

  async function changeLoginEmail(status) {
    const v = await ask("Change login email", `Codes for signing in are sent to ${status.login_email_pattern}.`, [{ name: "email", label: "New login email", type: "email", max: 254 }], "Send code");
    if (!v) return;
    const sent = await call("send_login_email_code", { email: v.email });
    const c = await ask("Confirm the new email", `Telegram sent a ${sent.length}-digit code to ${sent.pattern}.`, [{ name: "code", label: "Code", inputmode: "numeric", max: 12 }], "Confirm");
    if (!c) return;
    const email = await call("verify_login_email", { code: c.code });
    UI.toast(`Login email is now ${email}`, "success");
  }

  // ---- page ----

  async function page() {
    const root = h("div", { class: "mg-settings-section mg-sec" }, h("h2", { text: "Two-Step Verification" }));
    let s;
    try { s = await call("two_step_status"); } catch (e) { root.append(h("p", { class: "mg-error", text: String(e) })); return root; }
    const act = (fn) => busy(async () => { await fn(); reload(); });
    if (!s.supported) root.append(h("p", { class: "mg-sec-warn", text: "Telegram asked for a password algorithm this version does not know. Update MelloGram before changing the password." }));
    const rows = [];
    if (!s.has_password) {
      rows.push(h("p", { text: "Off. Turn it on to protect your account with a password in addition to the login code." }),
        h("div", { class: "mg-toolbar" }, button("Set password", act(enablePassword), "mg-primary")));
    } else {
      rows.push(h("p", { text: "On. You are asked for your password when you sign in on a new device." }));
      if (s.hint) rows.push(h("p", { class: "mg-hint", text: `Hint: ${s.hint}` }));
      rows.push(h("p", { class: "mg-hint", text: s.has_recovery ? "A recovery email is set." : "No recovery email is set." }));
      rows.push(h("div", { class: "mg-toolbar mg-sec-actions" },
        button("Change password", act(changePassword)),
        button("Change hint", act(() => changeHint(s))),
        button(s.has_recovery ? "Change recovery email" : "Set recovery email", act(changeEmail)),
        button("Forgot password?", act(() => forgot(s))),
        button("Turn off", act(removePassword), "mg-danger")));
    }
    if (s.email_unconfirmed_pattern) {
      rows.push(h("div", { class: "mg-sec-box" },
        h("p", { text: `Waiting for the code sent to ${s.email_unconfirmed_pattern}.` }),
        h("div", { class: "mg-toolbar" },
          button("Enter code", act(() => confirmEmail(null)), "mg-primary"),
          button("Resend", busy(async () => { await call("resend_recovery_email"); UI.toast("Code sent again", "success"); })),
          button("Cancel email", act(async () => {
            if (await UI.confirm("Cancel the unconfirmed email?", "The email that is waiting for confirmation is dropped. Nothing else changes.", "Cancel email")) await call("cancel_recovery_email");
          })))));
    }
    if (s.reset?.state === "waiting") {
      rows.push(h("div", { class: "mg-sec-box mg-sec-warn-box" },
        h("p", { text: `A password reset was requested. Telegram will remove the password in ${until(s.reset.until)} (${when(s.reset.until)}).` }),
        h("div", { class: "mg-toolbar" }, button("Cancel reset", act(async () => {
          if (await UI.confirm("Cancel the reset?", "Your password stays as it is.", "Cancel reset")) await call("decline_password_reset");
        }), "mg-primary"))));
    } else if (s.reset?.state === "ready") {
      rows.push(h("div", { class: "mg-sec-box mg-sec-warn-box" },
        h("p", { text: "The reset waiting period is over. You can remove the password now." }),
        h("div", { class: "mg-toolbar" },
          button("Reset now", act(() => forgot({ ...s, has_recovery: false })), "mg-danger"),
          button("Keep password", act(() => call("decline_password_reset"))))));
    }
    root.append(...rows);

    root.append(h("h3", { text: "Phone number" }),
      h("p", { class: "mg-hint", text: "Move your account, chats and contacts to a new number." }),
      h("div", { class: "mg-toolbar" }, button("Change number", busy(changePhone))));
    if (s.login_email_pattern) {
      root.append(h("h3", { text: "Login email" }), h("p", { class: "mg-hint", text: `Login codes are sent to ${s.login_email_pattern}.` }),
        h("div", { class: "mg-toolbar" }, button("Change login email", busy(() => changeLoginEmail(s)))));
    }

    const keys = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading…" }));
    root.append(h("h3", { text: "Passkeys" }), keys,
      h("p", { class: "mg-hint", text: "Passkeys are created in Telegram's own apps (they belong to telegram.org, which this app cannot sign for). You can review and remove them here." }));
    call("list_passkeys").then((list) => {
      keys.replaceChildren(...(list.length ? list.map((k) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("b", { text: k.name || "Passkey" }), h("div", { class: "mg-hint", text: `Added ${when(k.date)}${k.last_used ? ` · last used ${when(k.last_used)}` : ""}` })),
        button("Remove", busy(async () => {
          if (!await UI.confirm("Remove this passkey?", `"${k.name || "Passkey"}" will no longer sign in to your account.`, "Remove")) return;
          await call("delete_passkey", { id: k.id });
          reload();
        }), "mg-btn-small mg-danger"))) : [h("p", { class: "mg-hint", text: "No passkeys." })]));
    }, () => keys.replaceChildren(h("p", { class: "mg-hint", text: "Passkeys are not available for this account." })));
    return root;
  }

  window.MelloGram.Settings?.addPage?.("twostep", { group: "Security", label: "Two-Step Verification", render: page }, "devices");

  // ---- sign-in screen: "Forgot password?" ----

  /** Called by the login form's need-password step. Returns a new login state or null. */
  async function loginForgot(loginState) {
    try {
      // While signing in, only the recovery-email flag is known after asking.
      const hasRecovery = await UI.confirm("Forgot your password?", "If your account has a recovery email, Telegram can send a reset code there. Otherwise you can ask Telegram to remove the password after a 7-day wait.", "Use recovery email");
      return await forgot({ has_recovery: hasRecovery, reset: loginState?.reset }, { login: true });
    } catch (e) { fail(e); return null; }
  }

  window.MelloGram.AccountSecurity = { page, ask, meter, loginForgot, forgot };
})();
