// The rest of AUDIT/parity/account-money.md that the web can do safely:
//  • Buy Stars: Telegram's top-up options, then the payment provider's own
//    HTTPS page in a sandboxed frame. The card is typed into the provider's
//    page; only the token it posts back (payment_form_submit, checked for
//    anything shaped like a card number) is passed on. The price is confirmed
//    before paying and checked again just before.
//  • Stars revenue for channels and bots you manage (balances and chart);
//    withdrawals stay in the apps (they need the 2FA password and Fragment).
//  • Change the login email (code sent to the new address).
//  • Passkeys: list and remove. Creating one isn't possible here (passkeys
//    belong to telegram.org's origin).
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { linePath, parseGraph } from "./channel-tools.js";
import { starsText } from "./web-money.js";
import { cardFormProblem, invoiceTotal, money, providerSubmit, revenueRows, topupChoices, validEmail } from "./money-tools.js";

export function installMoneyExtra(ctx) {
  const { client, sdk } = ctx;
  const err = (e, fallback) => sdk.telegramError(e, fallback);
  const confirmStep = (title, text, yes, danger = false) => new Promise((resolve) => {
    let done = false;
    showDialog(title, (body, close) => body.append(el("p", { text }), el("div", { class: "mw-row-actions" },
      el("button", { type: "button", class: `mw-btn ${danger ? "mw-danger" : "mw-primary"}`, text: yes, onclick: () => { done = true; close(); resolve(true); } }),
      el("button", { type: "button", class: "mw-btn", text: "Cancel", onclick: () => { done = true; close(); resolve(false); } }))));
    const watch = setInterval(() => { if (!document.querySelector(".tg-dialog")) { clearInterval(watch); if (!done) resolve(false); } }, 300);
  });

  // ---- buying Stars ----------------------------------------------------------------------

  async function buyStars() {
    showDialog("Buy Stars", async (body, close) => {
      body.append(el("p", { class: "mw-muted", text: "Loading prices…" }));
      try {
        const choices = topupChoices(await client.call({ _: "payments.getStarsTopupOptions" }));
        if (!choices.length) { body.replaceChildren(el("p", { class: "mw-muted", text: "Telegram offers no Star packages here." })); return; }
        body.replaceChildren(
          el("p", { class: "mw-muted", text: "You pay on the payment provider's page; MelloGram never sees your card." }),
          ...choices.map((c) => el("button", { type: "button", class: "tg-chat mw-person mw-money-row", onclick: () => { close(); void checkout(c); } },
            el("b", { text: starsText(c.stars) }), el("span", { text: money(c.amount, c.currency) }))));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: err(e, "Stars can't be bought right now.") })); }
    });
  }

  async function checkout(choice) {
    const invoice = { _: "inputInvoiceStars", purpose: { _: "inputStorePaymentStarsTopup", stars: sdk.longFrom(String(choice.stars)), currency: choice.currency, amount: sdk.longFrom(String(choice.amount)) } };
    let form;
    try { form = await client.call({ _: "payments.getPaymentForm", invoice }); } catch (e) { ctx.fail(e, "The payment could not be started."); return; }
    const problem = cardFormProblem(form, location.origin);
    if (problem) { ctx.say(problem); return; }
    const total = invoiceTotal(form.invoice);
    const price = money(total, form.invoice.currency);
    if (!(await confirmStep("Buy Stars?", `${starsText(choice.stars)} for ${price}. The payment provider's page opens next; you type your card there.`, "Continue"))) return;
    providerPage(form, async (credentials, title) => {
      if (!(await confirmStep("Confirm payment", `Pay ${price}${title ? ` with ${title}` : ""} for ${starsText(choice.stars)}?`, `Pay ${price}`))) return "cancelled";
      try {
        const again = await client.call({ _: "payments.getPaymentForm", invoice });
        if (invoiceTotal(again.invoice) !== total || again.invoice.currency !== form.invoice.currency) { ctx.say("The price changed; nothing was paid."); return "cancelled"; }
        const r = await client.call({ _: "payments.sendPaymentForm", formId: again.formId, invoice, credentials: { _: "inputPaymentCredentials", data: { _: "dataJSON", data: credentials } } });
        if (r._ === "payments.paymentVerificationNeeded") return { verify: r.url };
        ctx.say(`Paid ${price}. ${starsText(choice.stars)} will appear in your balance.`);
        return "paid";
      } catch (e) { ctx.fail(e, "Not paid."); return "failed"; }
    });
  }

  /** The provider's page in a sandboxed frame; `onSubmit(credentialsJson, title)` pays. */
  function providerPage(form, onSubmit) {
    const url = new URL(form.url);
    const frame = el("iframe", { class: "mw-miniapp-frame", title: "Payment provider", src: url.toString() });
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-same-origin");
    frame.setAttribute("allow", "payment");
    frame.setAttribute("referrerpolicy", "no-referrer");
    const note = el("small", { class: "mw-muted", text: `Secure page of ${url.hostname}` });
    const root = el("section", { class: "mw-miniapp", role: "dialog", "aria-label": "Payment" },
      el("header", { class: "mw-miniapp-head" }, el("b", { text: form.title || "Payment" }), note,
        el("button", { type: "button", class: "mw-icon-btn", text: "✕", title: "Close", "aria-label": "Close", onclick: () => finish() })),
      frame);
    document.body.append(root);
    let busy = false;
    let origin = url.origin;
    const finish = () => { removeEventListener("message", onMessage); root.remove(); };
    async function onMessage(e) {
      if (e.source !== frame.contentWindow || e.origin !== origin || busy) return;
      const sub = providerSubmit(e.data);
      if (!sub) return;
      if (sub.refused) { ctx.say("The payment page sent what looks like a card number instead of a token, so nothing was paid."); finish(); return; }
      busy = true;
      const result = await onSubmit(sub.credentials, sub.title);
      busy = false;
      if (result?.verify) {
        // 3-D Secure: the bank's page, in the same kind of frame.
        let v;
        try { v = new URL(result.verify); } catch { v = null; }
        if (!v || v.protocol !== "https:") { ctx.say("The bank's check page isn't HTTPS; nothing more was done."); finish(); return; }
        origin = v.origin;
        note.textContent = `Bank check on ${v.hostname} — close this when it says you're done`;
        frame.src = v.toString();
        return;
      }
      if (result !== "cancelled") finish();
    }
    addEventListener("message", onMessage);
  }

  // ---- revenue ---------------------------------------------------------------------------

  function revenue(chat) {
    showDialog(`Stars revenue · ${chat.displayName}`, async (body) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const r = await client.call({ _: "payments.getStarsRevenueStats", peer: chat.inputPeer });
        const rows = revenueRows(r.status, starsText);
        body.replaceChildren(...rows.map(([k, v]) => el("div", { class: "mw-money-row" }, el("span", { text: k }), el("b", { text: v }))));
        if (r.usdRate) body.append(el("p", { class: "mw-muted", text: `≈ $${(Number(r.status?.availableBalance?.amount ?? 0) * r.usdRate).toFixed(2)} available` }));
        const g = r.revenueGraph?._ === "statsGraph" ? parseGraph(r.revenueGraph.json?.data) : null;
        if (g) {
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("viewBox", "0 0 320 120");
          svg.setAttribute("class", "mw-chart-svg");
          svg.setAttribute("role", "img");
          svg.setAttribute("aria-label", "Revenue over time");
          const max = Math.max(1, ...g.series.flatMap((s) => s.values));
          for (const s of g.series) {
            const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
            p.setAttribute("d", linePath(s.values, 320, 120, max));
            p.setAttribute("fill", "none");
            p.setAttribute("stroke", s.color || "currentColor");
            p.setAttribute("stroke-width", "1.5");
            svg.append(p);
          }
          body.append(el("figure", { class: "mw-chart" }, el("figcaption", { text: "Revenue" }), svg));
        }
        body.append(el("p", { class: "mw-muted", text: r.status?.withdrawalEnabled ? "Withdrawing to Fragment needs your two-step verification password; use the MelloGram app or an official app." : "Withdrawals aren't available for this account yet." }));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: err(e, "Revenue is only shown to the owner.") })); }
    });
  }

  // ---- login email -----------------------------------------------------------------------

  function loginEmail() {
    showDialog("Login email", async (body, close) => {
      let pattern = null;
      try { pattern = (await client.call({ _: "account.getPassword" })).loginEmailPattern || null; } catch { /* unknown */ }
      const input = el("input", { type: "email", autocomplete: "email", placeholder: "New email address", "aria-label": "New email address" });
      body.append(
        el("p", { class: "mw-muted", text: pattern ? `Telegram sends login codes to ${pattern}.` : "This account has no login email; Telegram can only add one during sign-in." }),
        pattern ? input : "",
        pattern ? el("button", { type: "button", class: "mw-btn mw-primary", text: "Send code", onclick: async () => {
          const email = input.value.trim();
          if (!validEmail(email)) { ctx.say("That doesn't look like an email address."); return; }
          try {
            const sent = await client.call({ _: "account.sendVerifyEmailCode", purpose: { _: "emailVerifyPurposeLoginChange" }, email });
            close();
            verify(email, sent);
          } catch (e) { ctx.fail(e, "The code was not sent."); }
        } }) : "");
    });
  }

  function verify(email, sent) {
    showDialog("Enter the code", (body, close) => {
      const code = el("input", { inputmode: "numeric", autocomplete: "one-time-code", maxlength: String(sent.length || 8), placeholder: "Code", "aria-label": "Code" });
      body.append(el("p", { text: `We sent a ${sent.length || ""}-digit code to ${sent.emailPattern || email}.` }), code,
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Change email", onclick: async () => {
          try {
            await client.call({ _: "account.verifyEmail", purpose: { _: "emailVerifyPurposeLoginChange" }, verification: { _: "emailVerificationCode", code: code.value.trim() } });
            close();
            ctx.say(`Login codes now go to ${email}.`);
          } catch (e) { ctx.fail(e, "Wrong or expired code."); }
        } }));
      code.focus();
    });
  }

  // ---- passkeys ----------------------------------------------------------------------------

  function passkeys() {
    showDialog("Passkeys", async (body) => {
      const paint = async () => {
        body.replaceChildren(el("p", { class: "mw-muted", text: "Loading…" }));
        try {
          const r = await client.call({ _: "account.getPasskeys" });
          const list = r.passkeys || [];
          body.replaceChildren(
            el("p", { class: "mw-muted", text: "Passkeys let you sign in to Telegram without a code. New ones are added in Telegram's apps; you can remove them here." }),
            ...(list.length ? list.map((k) => el("div", { class: "mw-money-row" },
              el("span", { text: `🔑 ${k.name || "Passkey"} · added ${new Date(k.date * 1000).toLocaleDateString()}${k.lastUsageDate ? ` · last used ${new Date(k.lastUsageDate * 1000).toLocaleDateString()}` : ""}` }),
              el("button", { type: "button", class: "mw-btn mw-danger", text: "Remove", onclick: async () => {
                if (!(await confirmStep("Remove this passkey?", `“${k.name || "Passkey"}” will no longer sign you in. This cannot be undone.`, "Remove", true))) return;
                try { await client.call({ _: "account.deletePasskey", id: k.id }); ctx.say("Passkey removed."); await paint(); } catch (e) { ctx.fail(e, "Not removed."); }
              } }))) : [el("p", { class: "mw-muted", text: "No passkeys." })]));
        } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: err(e, "Passkeys aren't available.") })); }
      };
      await paint();
    });
  }

  ctx.addSetting?.("⭐ Buy Stars…", buyStars);
  ctx.addSetting?.("✉ Login email…", loginEmail);
  ctx.addSetting?.("🔑 Passkeys…", passkeys);

  return {
    chatMenu(chat, thread) {
      if (thread) return [];
      const manages = chat.bot || (chat.kind === "channel" && (chat.creator || chat.adminRights));
      return manages ? [{ label: "💫 Stars revenue", run: () => revenue(chat) }] : [];
    },
  };
}
