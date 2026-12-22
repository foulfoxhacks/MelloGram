// Money: Stars, payments, gifts, Premium and TON, modelled on the "Money"
// section of Telegram's own apps. MelloGram's own implementation on the
// documented API.
//
// Every payment shows the exact amount and who receives it, and needs an
// explicit confirmation; the backend refuses to pay if the amount differs
// from the one confirmed. Card details are only ever typed into the payment
// provider's own page, in a separate window.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const button = (text, onclick, cls = "") => h("button", { class: `mg-btn ${cls}`.trim(), type: "button", text, onclick });
  const busy = (fn) => async (e) => {
    const b = e?.currentTarget;
    if (b) b.disabled = true;
    try { await fn(); } catch (x) { fail(x); } finally { if (b) b.disabled = false; }
  };
  const when = (t) => new Date(t * 1000).toLocaleString();
  const day = (t) => new Date(t * 1000).toLocaleDateString();

  // ---- amounts ----

  const nf = new Intl.NumberFormat();
  /** Stars with up to two decimals (Stars can have nanos). */
  function stars(a) {
    if (a == null) return "—";
    if (typeof a === "number") return `⭐ ${nf.format(a)}`;
    if (a.ton) return ton(a.value);
    const v = a.value + (a.nanos || 0) / 1e9;
    return `⭐ ${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(v)}`;
  }
  function ton(nano) {
    return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(nano / 1e9)} TON`;
  }
  /** Money in a currency's smallest unit (Telegram's `amount` convention). */
  const EXP = { JPY: 0, KRW: 0, VND: 0, CLP: 0, ISK: 0, UGX: 0, PYG: 0, BIF: 0, XAF: 0, XOF: 0, KMF: 0, GNF: 0, RWF: 0, BHD: 3, KWD: 3, JOD: 3, OMR: 3, TND: 3, IQD: 3, LYD: 3 };
  function money(amount, currency) {
    if (currency === "XTR") return stars(amount);
    if (currency === "TON") return ton(amount);
    const exp = EXP[currency] ?? 2;
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency, minimumFractionDigits: exp, maximumFractionDigits: exp }).format(amount / 10 ** exp); }
    catch { return `${(amount / 10 ** exp).toFixed(exp)} ${currency}`; }
  }

  // ---- invoices ----

  function priceTable(prices, currency, extra = []) {
    return h("table", { class: "mg-money-prices" },
      ...[...prices, ...extra].map((p) => h("tr", {}, h("td", { text: p.label }), h("td", { class: "mg-money-num", text: money(p.amount, currency) }))));
  }

  function recipientLine(form) {
    const who = form.recipient ? `${form.recipient.name}${form.recipient.username ? ` (@${form.recipient.username})` : ""}` : "the seller";
    return h("p", { class: "mg-money-recipient" }, "Paid to ", h("b", { text: who }));
  }

  function choose(title, intro, options) {
    return new Promise((resolve) => {
      let close;
      const done = (v) => { close(); resolve(v); };
      close = UI.modal(title, [h("p", { text: intro }), h("div", { class: "mg-money-choices" },
        ...options.map((o) => button(o.label, () => done(o.value), o.primary ? "mg-primary" : ""))),
      h("div", { class: "mg-toolbar" }, button("Cancel", () => done(null)))]);
    });
  }

  /** The order-details form for card invoices. Resolves with RequestedInfo or null. */
  async function askInfo(form) {
    const n = form.needs, s = form.saved_info || {};
    const a = s.shipping_address || {};
    const fields = [];
    if (n.name) fields.push({ name: "name", label: "Name", value: s.name, max: 256 });
    if (n.email) fields.push({ name: "email", label: "Email", type: "email", value: s.email, max: 254 });
    if (n.phone) fields.push({ name: "phone", label: "Phone", type: "tel", value: s.phone, max: 32 });
    if (n.shipping) {
      fields.push({ name: "street_line1", label: "Address", value: a.street_line1 }, { name: "street_line2", label: "Address line 2 (optional)", value: a.street_line2 },
        { name: "city", label: "City", value: a.city }, { name: "state", label: "State or region (optional)", value: a.state },
        { name: "country_iso2", label: "Country code (2 letters, e.g. DE)", value: a.country_iso2, max: 2 }, { name: "post_code", label: "Post code", value: a.post_code });
    }
    fields.push({ name: "save", label: "Save these details for next time", type: "checkbox" });
    const v = await window.MelloGram.AccountSecurity.ask("Order details", `${form.title}: the seller needs these details. They are sent to the seller through Telegram.`, fields, "Next", {
      check: (x) => (n.name && !x.name?.trim() ? "Enter a name." : n.email && !x.email?.trim() ? "Enter an email address." : n.phone && !x.phone?.trim() ? "Enter a phone number." : null),
    });
    if (!v) return null;
    const info = { name: v.name || null, email: v.email || null, phone: v.phone || null, shipping_address: null };
    if (n.shipping) info.shipping_address = { street_line1: v.street_line1, street_line2: v.street_line2, city: v.city, state: v.state, country_iso2: v.country_iso2, post_code: v.post_code };
    return { info, save: v.save };
  }

  /** Opens an invoice: shows the form and, after explicit confirmation, pays. */
  async function openInvoice(ref) {
    let form;
    try {
      form = await call("invoice_form", typeof ref === "string" ? { link: ref } : { invoice: ref });
    } catch (e) { fail(e); return { result: "error", error: String(e) }; }
    try {
      return form.kind === "stars" ? await payStars(form) : await payCard(form);
    } catch (e) { fail(e); return { result: "error", error: String(e) }; }
  }

  function payStars(form) {
    return new Promise((resolve) => {
      let close;
      const done = (v) => { close(); resolve(v); };
      const short = form.balance && form.balance.value < form.total;
      const pay = button(`Pay ${stars(form.total)}`, busy(async () => {
        const ok = await UI.confirm("Confirm payment", `Pay ${stars(form.total)} to ${form.recipient?.name || "the seller"} for "${form.title}"?${form.subscription_period ? " This renews automatically every period until you cancel it." : ""}`, `Pay ${stars(form.total)}`);
        if (!ok) return;
        const r = await call("pay_stars_invoice", { formId: form.form_id, expected: form.total });
        UI.toast("Paid", "success");
        done(r);
      }), "mg-primary");
      pay.disabled = short;
      close = UI.modal(form.title || "Payment", [
        form.photo ? h("img", { class: "mg-money-photo", src: form.photo, alt: "", referrerpolicy: "no-referrer" }) : null,
        form.description ? h("p", { text: form.description }) : null,
        recipientLine(form),
        priceTable(form.prices, "XTR"),
        h("p", { class: "mg-money-total" }, "Total ", h("b", { text: stars(form.total) })),
        form.subscription_period ? h("p", { class: "mg-hint", text: `Subscription: renews every ${Math.round(form.subscription_period / 86400)} days until cancelled.` }) : null,
        h("p", { class: "mg-hint", text: `Your balance: ${stars(form.balance)}` }),
        short ? h("p", { class: "mg-sec-warn", text: "You don't have enough Stars." }) : null,
        form.terms_url ? h("p", { class: "mg-hint" }, "By paying you accept the ", h("a", { href: form.terms_url, target: "_blank", rel: "noopener noreferrer", text: "terms" }), ".") : null,
        h("div", { class: "mg-toolbar" }, pay, short ? button("Buy Stars", () => { done({ result: "cancelled" }); buyStars(); }) : null, button("Cancel", () => done({ result: "cancelled" }))),
      ].filter(Boolean));
    });
  }

  async function payCard(form) {
    if (!form.provider_url && !form.other_methods.length) {
      UI.modal(form.title, [h("p", { text: form.native_provider
        ? `This seller uses ${form.native_provider}, which needs card details typed into the app itself. MelloGram never handles card numbers, so pay for this in an official Telegram app.`
        : "This seller's payment page cannot be opened here. Use an official Telegram app." })]);
      return { result: "unsupported" };
    }
    let shippingId = null, shippingPrice = null, tip = 0, save = false;
    if (form.needs.name || form.needs.phone || form.needs.email || form.needs.shipping) {
      const r = await askInfo(form);
      if (!r) return { result: "cancelled" };
      const options = await call("validate_payment_info", { formId: form.form_id, info: r.info, save: r.save });
      if (options.length) {
        const pick = await choose("Shipping", "Choose how it is delivered:", options.map((o) => ({ label: `${o.title} — ${money(o.amount, form.currency)}`, value: o })));
        if (!pick) return { result: "cancelled" };
        shippingId = pick.id; shippingPrice = { label: `Shipping: ${pick.title}`, amount: pick.amount };
      }
    }
    if (form.max_tip) {
      const tips = [0, ...form.suggested_tips.filter((t) => t > 0 && t <= form.max_tip)];
      const pick = await choose("Tip", "Add a tip for the seller?", tips.map((t) => ({ label: t ? money(t, form.currency) : "No tip", value: { t } })));
      if (!pick) return { result: "cancelled" };
      tip = pick.t;
    }
    const total = form.total + (shippingPrice?.amount || 0) + tip;
    let method = 0;
    const methods = [...(form.provider_url ? [{ title: "Card (payment provider's page)" }] : []), ...form.other_methods];
    if (methods.length > 1) {
      const pick = await choose("Pay with", "Choose a payment method:", methods.map((m, i) => ({ label: m.title, value: { i } })));
      if (!pick) return { result: "cancelled" };
      method = pick.i;
    }
    if (form.can_save) save = await UI.confirm("Save payment method?", "Let the payment provider save the card for next time (the card is stored by the provider, not by MelloGram).", "Save");
    const extra = [...(shippingPrice ? [shippingPrice] : []), ...(tip ? [{ label: "Tip", amount: tip }] : [])];
    const ok = await new Promise((resolve) => {
      let close;
      const done = (v) => { close(); resolve(v); };
      close = UI.modal("Confirm payment", [
        h("p", { text: form.title }), recipientLine(form), priceTable(form.prices, form.currency, extra),
        h("p", { class: "mg-money-total" }, "Total ", h("b", { text: money(total, form.currency) })),
        form.test ? h("p", { class: "mg-sec-warn", text: "Test invoice: no real money is charged." }) : null,
        form.recurring ? h("p", { class: "mg-sec-warn", text: "This payment repeats automatically until you cancel it with the seller." }) : null,
        h("p", { class: "mg-hint", text: "The payment provider's page opens in a separate window. Type card details there only; MelloGram never sees them." }),
        h("div", { class: "mg-toolbar" }, button(`Pay ${money(total, form.currency)}`, () => done(true), "mg-primary"), button("Cancel", () => done(false))),
      ].filter(Boolean));
    });
    if (!ok) return { result: "cancelled" };
    const r = await call("pay_with_provider", { formId: form.form_id, expected: total, shippingId, tip, save, method });
    if (r.result === "done") UI.toast("Paid", "success");
    else if (r.result === "verified-or-closed") UI.toast("Payment sent for the bank's check. The bot confirms in the chat when it is complete.", "info");
    else if (r.result === "cancelled") UI.toast("Payment cancelled; nothing was paid.", "info");
    return r;
  }

  async function showReceipt(chatId, messageId) {
    const r = await call("payment_receipt", { chatId, messageId });
    const extra = [...(r.shipping ? [{ label: `Shipping: ${r.shipping.label}`, amount: r.shipping.amount }] : []), ...(r.tip ? [{ label: "Tip", amount: r.tip }] : [])];
    UI.modal("Receipt", [
      h("p", {}, h("b", { text: r.title })), r.description ? h("p", { text: r.description }) : null,
      r.recipient ? h("p", { class: "mg-hint", text: `Paid to ${r.recipient.name}` }) : null,
      priceTable(r.prices, r.currency, extra),
      h("p", { class: "mg-money-total" }, "Total ", h("b", { text: money(r.total, r.currency) })),
      h("p", { class: "mg-hint", text: `${when(r.date)}${r.paid_with ? ` · ${r.paid_with}` : ""}${r.transaction_id ? ` · transaction ${r.transaction_id}` : ""}` }),
      r.info?.shipping_address ? h("p", { class: "mg-hint", text: ["Ship to:", r.info.name, r.info.shipping_address.street_line1, r.info.shipping_address.city, r.info.shipping_address.country_iso2].filter(Boolean).join(" ") }) : null,
    ].filter(Boolean));
  }

  // ---- Stars ----

  async function buyStars() {
    const options = await call("stars_topup_options");
    const pick = await choose("Buy Stars", "Choose an amount. Payment is made on the payment provider's page.", options.filter((o) => !o.extended || options.length < 8).map((o) => ({ label: `${stars(o.stars)} — ${money(o.amount, o.currency)}`, value: o })));
    if (!pick) return;
    await openInvoice({ kind: "stars-topup", stars: pick.stars, currency: pick.currency, amount: pick.amount });
  }

  function txRow(t) {
    const neg = t.amount.value < 0 || (t.amount.value === 0 && t.amount.nanos < 0);
    const sign = neg ? "−" : "+";
    const abs = { ...t.amount, value: Math.abs(t.amount.value), nanos: Math.abs(t.amount.nanos || 0) };
    const label = t.title || (t.reaction ? "Star reaction" : t.gift ? "Gift" : t.subscription_period ? "Subscription" : t.premium_months ? `Premium for ${t.premium_months} months` : t.peer.name || "Stars");
    return h("div", { class: "mg-list-item mg-money-tx" },
      h("div", { class: "mg-list-main" }, h("b", { text: label }),
        h("div", { class: "mg-hint", text: [t.peer.name !== label ? t.peer.name : null, when(t.date), t.refund ? "refund" : null, t.pending ? "pending" : null, t.failed ? "failed" : null].filter(Boolean).join(" · ") }),
        t.description ? h("div", { class: "mg-hint", text: t.description }) : null),
      h("span", { class: `mg-money-num ${neg ? "mg-money-out" : "mg-money-in"}`, text: `${sign}${stars(abs)}` }));
  }

  async function starsPage() {
    const root = h("div", { class: "mg-settings-section mg-money" }, h("h2", { text: "Telegram Stars" }));
    let o;
    try { o = await call("stars_overview"); } catch (e) { root.append(h("p", { class: "mg-error", text: String(e) })); return root; }
    root.append(h("p", { class: "mg-money-balance", text: stars(o.balance) }),
      h("p", { class: "mg-hint", text: "Stars pay for digital goods and services from bots, paid posts, reactions, gifts and subscriptions." }),
      h("div", { class: "mg-toolbar" }, button("Buy Stars", busy(buyStars), "mg-primary"), button("Send a gift", busy(() => sendGift(null)))));

    const list = h("div", { class: "mg-list" });
    let direction = "all", offset = "", ton = false;
    const more = button("Show more", busy(() => load(false)));
    const load = async (reset) => {
      if (reset) { offset = ""; list.replaceChildren(h("p", { class: "mg-hint", text: "Loading…" })); }
      const page = await call("stars_transactions", { ton, direction, offset });
      if (reset) list.replaceChildren();
      list.append(...page.items.map(txRow));
      if (!list.children.length) list.append(h("p", { class: "mg-hint", text: "No transactions yet." }));
      offset = page.next_offset || "";
      more.hidden = !offset;
    };
    const tabs = h("div", { class: "mg-money-tabs" }, ...[["all", "All"], ["in", "Incoming"], ["out", "Outgoing"]].map(([k, t]) =>
      h("button", { class: `mg-btn mg-btn-small ${k === direction ? "mg-active" : ""}`, type: "button", text: t, onclick: (e) => {
        direction = k; for (const b of tabs.children) b.classList.toggle("mg-active", b === e.currentTarget); load(true).catch(fail);
      } })));
    root.append(h("h3", { text: "Transactions" }), tabs, list, more);
    load(true).catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));

    const subs = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading…" }));
    root.append(h("h3", { text: "Subscriptions" }), subs);
    const loadSubs = async () => {
      const page = await call("stars_subscriptions", {});
      subs.replaceChildren(...(page.items.length ? page.items.map((s) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("b", { text: s.title || s.peer.name || "Subscription" }),
          h("div", { class: "mg-hint", text: `${stars(s.amount)} every ${Math.round(s.period / 86400)} days · ${s.canceled ? "ends" : "renews"} ${day(s.until)}${s.missing_balance ? " · not enough Stars" : ""}${s.bot_canceled ? " · cancelled by the bot" : ""}` })),
        s.missing_balance && s.can_refulfill ? button("Renew", busy(async () => {
          if (!await UI.confirm("Renew subscription?", `Pay ${stars(s.amount)} to ${s.peer.name || "the seller"} to renew "${s.title || "subscription"}".`, `Pay ${stars(s.amount)}`)) return;
          await call("renew_stars_subscription", { id: s.id }); await loadSubs();
        }), "mg-btn-small mg-primary") : null,
        s.bot_canceled ? null : button(s.canceled ? "Restore" : "Cancel", busy(async () => {
          const text = s.canceled ? `It will renew again on ${day(s.until)} for ${stars(s.amount)}.` : `You keep access until ${day(s.until)}; it will not renew.`;
          if (!await UI.confirm(s.canceled ? "Restore subscription?" : "Cancel subscription?", text, s.canceled ? "Restore" : "Cancel subscription")) return;
          await call("set_stars_subscription", { id: s.id, cancel: !s.canceled }); await loadSubs();
        }), `mg-btn-small ${s.canceled ? "" : "mg-danger"}`))) : [h("p", { class: "mg-hint", text: "No subscriptions." })]));
    };
    loadSubs().catch((e) => subs.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
    return root;
  }

  // ---- revenue (bots and channels you own) ----

  async function revenuePage() {
    const root = h("div", { class: "mg-settings-section mg-money" }, h("h2", { text: "Earnings" }),
      h("p", { class: "mg-hint", text: "Stars and TON earned by channels and bots you own. Withdrawals go through Fragment and need your two-step password." }));
    let chats = [];
    try { chats = (await call("list_chats")).filter((c) => c.kind === "channel" || c.bot); } catch { /* fine */ }
    const pick = h("select", {}, h("option", { value: "", text: "Choose a channel or bot" }), ...chats.map((c) => h("option", { value: String(c.id), text: c.title })));
    const out = h("div");
    const show = async () => {
      const chatId = Number(pick.value);
      if (!chatId) { out.replaceChildren(); return; }
      out.replaceChildren(h("p", { class: "mg-hint", text: "Loading…" }));
      const parts = [];
      for (const isTon of [false, true]) {
        let r;
        try { r = await call("revenue_stats", { chatId, ton: isTon }); } catch (e) { if (!isTon) parts.push(h("p", { class: "mg-error", text: String(e) })); continue; }
        parts.push(h("h3", { text: isTon ? "TON" : "Stars" }),
          h("p", { text: `Available: ${stars(r.available)} · Balance: ${stars(r.current)} · All time: ${stars(r.overall)}` }),
          r.next_withdrawal_at ? h("p", { class: "mg-hint", text: `Next withdrawal possible ${when(r.next_withdrawal_at)}` }) : null,
          h("div", { class: "mg-toolbar" }, button("Withdraw via Fragment", busy(async () => {
            if (!r.withdrawal_enabled) throw new Error("Withdrawals are not available for this account yet.");
            const v = await window.MelloGram.AccountSecurity.ask("Withdraw", `Available: ${stars(r.available)}. Enter the amount and your two-step password. Fragment's page opens in your browser to finish.`, [
              { name: "amount", label: isTon ? "Amount (TON, leave empty for all)" : "Amount (Stars, leave empty for all)", inputmode: "decimal", max: 20 },
              { name: "password", label: "Two-step password", type: "password" },
            ], "Continue");
            if (!v) return;
            const amount = v.amount.trim() ? Math.round(Number(v.amount) * (isTon ? 1e9 : 1)) : null;
            if (amount != null && !(amount > 0)) throw new Error("Enter an amount above zero.");
            const shown = amount == null ? stars(r.available) : stars({ value: amount, nanos: 0, ton: isTon });
            if (!await UI.confirm("Withdraw?", `Withdraw ${shown} from "${pick.selectedOptions[0].text}" through Fragment.`, "Withdraw")) return;
            const url = await call("revenue_withdrawal_url", { chatId, ton: isTon, amount, password: v.password });
            window.open(url, "_blank", "noopener");
          }))));
      }
      parts.push(h("div", { class: "mg-toolbar" }, button("Telegram Ads account", busy(async () => window.open(await call("revenue_ads_url", { chatId }), "_blank", "noopener")))));
      out.replaceChildren(...parts.filter(Boolean));
    };
    pick.onchange = () => show().catch(fail);
    root.append(pick, out);
    return root;
  }

  // ---- gifts ----

  async function giftSticker(g) {
    const el = h("span", { class: "mg-money-gift-art", text: "🎁" });
    if (g?.sticker) {
      Bridge.invoke("picker_file", { id: g.sticker, part: "thumb", mime: g.sticker_mime }).then((f) => {
        if (f?.url) el.replaceChildren(h("img", { src: f.url, alt: "" }));
      }, () => {});
    }
    return el;
  }

  async function sendGift(peerId) {
    let peer = peerId;
    if (peer == null) {
      const current = App()?.currentChat?.();
      const v = await window.MelloGram.AccountSecurity.ask("Send a gift", "Who is it for? Open their chat first, or enter a username.", [
        { name: "to", label: "Recipient", value: current ? current.title : "", placeholder: "@username" },
      ], "Next");
      if (!v) return;
      if (current && v.to === current.title) peer = current.id;
      else {
        const t = await call("open_link", { link: `https://t.me/${v.to.replace(/^@/, "")}` });
        if (t.kind !== "chat") throw new Error("Nobody with that username was found.");
        peer = t.chat_id;
      }
    }
    const gifts = (await call("star_gifts")).filter((g) => !g.sold_out);
    const grid = h("div", { class: "mg-money-gifts" });
    const chosen = await new Promise((resolve) => {
      let close;
      const done = (v) => { close(); resolve(v); };
      for (const g of gifts) {
        const card = h("button", { class: "mg-money-gift", type: "button", onclick: () => done(g) });
        giftSticker(g).then((art) => card.prepend(art));
        card.append(h("b", { text: stars(g.stars) }), g.limited ? h("small", { text: `${g.remains ?? "?"} of ${g.total ?? "?"} left` }) : null, g.require_premium ? h("small", { text: "Premium" }) : null);
        grid.append(card);
      }
      close = UI.modal("Choose a gift", [grid, h("div", { class: "mg-toolbar" }, button("Cancel", () => done(null)))]);
    });
    if (!chosen) return;
    const reason = await call("can_send_gift", { giftId: chosen.id });
    if (reason) throw new Error(reason);
    const v = await window.MelloGram.AccountSecurity.ask("Gift details", `${stars(chosen.stars)}${chosen.convert_stars ? ` · the recipient can turn it into ${stars(chosen.convert_stars)}` : ""}`, [
      { name: "message", label: "Message (optional)", max: 255 },
      { name: "hide", label: "Hide my name (only the recipient sees who sent it)", type: "checkbox" },
    ], "Next");
    if (!v) return;
    await openInvoice({ kind: "star-gift", peer, gift_id: chosen.id, hide_name: v.hide, message: v.message || null, include_upgrade: false });
  }

  function uniqueView(u) {
    return [
      h("p", {}, h("b", { text: `${u.title} #${u.num}` })),
      h("p", { class: "mg-hint", text: `${u.issued} of ${u.total} issued${u.owner ? ` · owner: ${u.owner}` : ""}${u.value ? ` · value ${money(u.value[0], u.value[1])}` : ""}` }),
      h("table", { class: "mg-money-prices" }, ...u.attributes.filter((a) => a.kind !== "original").map((a) => h("tr", {},
        h("td", { text: a.kind }), h("td", { text: a.name }), h("td", { class: "mg-money-num", text: a.rarity_permille != null ? `${(a.rarity_permille / 10).toFixed(1)}%` : a.rarity || "" })))),
      h("p", {}, h("a", { href: u.link, target: "_blank", rel: "noopener noreferrer", text: u.link })),
    ];
  }

  async function giftsPage() {
    const root = h("div", { class: "mg-settings-section mg-money" }, h("h2", { text: "Gifts" }),
      h("p", { class: "mg-hint", text: "Gifts you received. Shown gifts appear on your profile." }),
      h("div", { class: "mg-toolbar" }, button("Send a gift", busy(() => sendGift(null)), "mg-primary"),
        button("Look up a collectible", busy(async () => {
          const v = await window.MelloGram.AccountSecurity.ask("Collectible gift", null, [{ name: "slug", label: "Link (t.me/nft/…)" }], "Show");
          if (v) UI.modal("Collectible gift", uniqueView(await call("unique_gift", { slug: v.slug })));
        }))));
    const list = h("div", { class: "mg-money-gifts mg-money-saved" }, h("p", { class: "mg-hint", text: "Loading…" }));
    let offset = "";
    const more = button("Show more", busy(() => load(false)));
    const reload = () => window.MelloGram.Settings?.show?.("money-gifts");
    const load = async (reset) => {
      const page = await call("saved_gifts", { offset });
      if (reset) list.replaceChildren();
      for (const g of page.items) {
        const card = h("div", { class: `mg-money-gift ${g.unsaved ? "mg-money-hidden" : ""}` });
        giftSticker(g.gift || g.unique).then((art) => card.prepend(art));
        card.append(
          h("b", { text: g.unique ? `${g.unique.title} #${g.unique.num}` : stars(g.gift?.stars) }),
          h("small", { text: `${g.name_hidden ? "Anonymous" : g.from?.name || "Someone"} · ${day(g.date)}` }),
          g.message ? h("small", { class: "mg-money-msg", text: g.message }) : null,
          g.gift_ref ? h("div", { class: "mg-toolbar" },
            button(g.unsaved ? "Show" : "Hide", busy(async () => { await call("set_gift_shown", { giftRef: g.gift_ref, shown: g.unsaved }); reload(); }), "mg-btn-small"),
            g.convert_stars && !g.unique ? button(`Convert to ${stars(g.convert_stars)}`, busy(async () => {
              if (!await UI.confirm("Convert this gift?", `You get ${stars(g.convert_stars)} and the gift disappears. This cannot be undone.`, "Convert")) return;
              await call("convert_gift", { giftRef: g.gift_ref }); UI.toast("Converted", "success"); reload();
            }), "mg-btn-small mg-danger") : null,
            g.unique ? button("Details", () => UI.modal("Collectible gift", uniqueView(g.unique)), "mg-btn-small") : null) : null);
        list.append(card);
      }
      if (!list.children.length) list.append(h("p", { class: "mg-hint", text: "No gifts yet." }));
      offset = page.next_offset || "";
      more.hidden = !offset;
    };
    root.append(list, more);
    load(true).catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
    return root;
  }

  // ---- Premium ----

  const PREMIUM_FEATURES = [
    ["Doubled limits", "More chats, folders, pins, saved GIFs and stickers."], ["4 GB uploads", "Send files up to 4 GB."],
    ["Faster downloads", "No speed limit on downloads."], ["Voice-to-text", "Read voice and video messages."],
    ["No ads", "No sponsored messages in channels."], ["Unique reactions and emoji", "Custom emoji anywhere."],
    ["Advanced chat management", "Default folder, archive and hide new chats."], ["Profile badge", "A badge next to your name."],
    ["Animated profile pictures", "Video avatars everywhere."], ["Stories", "Priority order, stealth mode, more stories."],
  ];

  async function premiumPage() {
    const root = h("div", { class: "mg-settings-section mg-money" }, h("h2", { text: "Telegram Premium" }));
    let promo;
    try { promo = await call("premium_promo"); } catch (e) { root.append(h("p", { class: "mg-error", text: String(e) })); }
    if (promo?.status) root.append(h("p", { text: promo.status }));
    root.append(h("div", { class: "mg-money-features" }, ...PREMIUM_FEATURES.map(([t, d]) => h("div", {}, h("b", { text: t }), h("small", { class: "mg-hint", text: d })))));
    if (promo?.options?.length) {
      root.append(h("h3", { text: "Subscribe" }), h("div", { class: "mg-list" }, ...promo.options.map((o) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("b", { text: `${o.months} month${o.months === 1 ? "" : "s"}` }), h("div", { class: "mg-hint", text: `${money(o.amount, o.currency)}${o.current ? " · your plan" : ""}` })),
        o.current ? null : button("Subscribe", busy(async () => {
          // Telegram sells Premium through its Premium bot; the link opens its invoice.
          const inv = /t\.me\/\$|t\.me\/invoice\//.test(o.bot_url);
          if (!await UI.confirm("Subscribe to Premium?", `${o.months} months for ${money(o.amount, o.currency)}. ${inv ? "The invoice opens next; you confirm the payment there." : "This opens Telegram's Premium bot, where you pay."}`, "Continue")) return;
          if (inv) await openInvoice(o.bot_url);
          else { const t = await call("open_link", { link: o.bot_url }); if (t.kind === "chat") App().openChatById(t.chat_id); else window.open(o.bot_url, "_blank", "noopener"); }
        }), "mg-btn-small mg-primary")))));
    }
    root.append(h("h3", { text: "Gift codes" }), h("div", { class: "mg-toolbar" }, button("Use a gift code", busy(async () => {
      const v = await window.MelloGram.AccountSecurity.ask("Gift code", null, [{ name: "code", label: "Code or t.me/giftcode/… link" }], "Check");
      if (!v) return;
      const c = await call("check_gift_code", { code: v.code });
      if (c.used) throw new Error(`This code was already used on ${day(c.used)}.`);
      if (!await UI.confirm("Activate Premium?", `${c.days} days of Premium${c.from?.name ? ` from ${c.from.name}` : ""}${c.via_giveaway ? " (giveaway)" : ""}.`, "Activate")) return;
      await call("apply_gift_code", { code: v.code });
      UI.toast("Premium activated", "success");
    })), button("Gift Premium with Stars", busy(giftPremium))));
    return root;
  }

  async function giftPremium() {
    const current = App()?.currentChat?.();
    if (!current || current.kind !== "user" || current.bot) throw new Error("Open the chat with the person you want to gift Premium to, then try again.");
    const options = (await call("premium_gift_options")).filter((o) => o.currency === "XTR");
    if (!options.length) throw new Error("Telegram offers no Stars prices for Premium gifts right now.");
    const pick = await choose("Gift Premium", `For ${current.title}:`, options.map((o) => ({ label: `${o.months} months — ${stars(o.amount)}`, value: o })));
    if (!pick) return;
    await openInvoice({ kind: "premium-gift-stars", user: current.id, months: pick.months, message: null });
  }

  // ---- TON ----

  async function tonPage() {
    const root = h("div", { class: "mg-settings-section mg-money" }, h("h2", { text: "TON" }));
    try {
      const o = await call("stars_overview");
      root.append(h("p", { class: "mg-money-balance", text: o.ton ? ton(o.ton.value) : "0 TON" }),
        h("p", { class: "mg-hint", text: "TON earned in Telegram (for example from selling collectible gifts or channel revenue). Withdraw it from Settings → Earnings." }));
      const list = h("div", { class: "mg-list" });
      const page = await call("stars_transactions", { ton: true, direction: "all", offset: "" });
      list.append(...page.items.map(txRow));
      root.append(h("h3", { text: "TON transactions" }), list.children.length ? list : h("p", { class: "mg-hint", text: "None yet." }));
    } catch (e) { root.append(h("p", { class: "mg-error", text: String(e) })); }
    try {
      const w = await call("wallet_state");
      if (w) {
        root.append(h("h3", { text: "Wallet" }), h("p", { text: ton(w.balance) }), h("p", { class: "mg-hint mg-money-addr", text: w.address }));
        const tx = await call("wallet_transactions", {});
        root.append(h("div", { class: "mg-list" }, ...tx.items.map((t) => h("div", { class: "mg-list-item" },
          h("div", { class: "mg-list-main" }, h("b", { text: t.peer || (t.incoming ? "Received" : "Sent") }), h("div", { class: "mg-hint", text: [when(t.date), t.comment, t.failed ? "failed" : null, t.fee ? `fee ${ton(t.fee)}` : null].filter(Boolean).join(" · ") })),
          h("span", { class: `mg-money-num ${t.incoming ? "mg-money-in" : "mg-money-out"}`, text: `${t.incoming ? "+" : "−"}${ton(Math.abs(t.amount))}` })))));
        root.append(h("p", { class: "mg-hint", text: "Sending TON needs the wallet's signing key, which Telegram keeps on your phone. Send from Telegram's own app." }));
      }
    } catch { /* no wallet for this account */ }
    root.append(h("h3", { text: "Staking" }),
      h("p", { class: "mg-hint", text: "Telegram's API offers no staking calls to third-party apps. Staking (\"Stake Grams\") is done in the @wallet mini app." }),
      h("div", { class: "mg-toolbar" }, button("Open @wallet", busy(async () => {
        if (!await UI.confirm("Open @wallet?", "@wallet is a separate service inside Telegram. Any amount you stake there is confirmed in @wallet itself.", "Open")) return;
        const t = await call("open_link", { link: "https://t.me/wallet" });
        if (t.kind === "chat") { window.MelloGram.Settings?.close?.(); App().openChatById(t.chat_id); }
      }))));
    return root;
  }

  // ---- payments settings ----

  async function paymentsPage() {
    const root = h("div", { class: "mg-settings-section mg-money" }, h("h2", { text: "Payments" }));
    let s;
    try { s = await call("saved_payment_info"); } catch (e) { root.append(h("p", { class: "mg-error", text: String(e) })); return root; }
    const i = s.info || {};
    root.append(h("p", { class: "mg-hint", text: "Order details and card tokens that Telegram saved for payments to bots. Card numbers are kept by payment providers, never by MelloGram." }),
      h("p", { text: s.info ? ["Saved details:", i.name, i.email, i.phone, i.shipping_address?.city].filter(Boolean).join(" ") : "No saved order details." }),
      h("p", { text: s.has_credentials ? "A payment method is saved." : "No payment method is saved." }),
      h("div", { class: "mg-toolbar" },
        button("Clear order details", busy(async () => { if (await UI.confirm("Clear order details?", "Name, phone, email and address saved for payments are deleted.", "Clear")) { await call("clear_saved_payment_info", { info: true, credentials: false }); window.MelloGram.Settings?.show?.("money-payments"); } }), "mg-danger"),
        button("Clear payment methods", busy(async () => { if (await UI.confirm("Clear payment methods?", "Saved card tokens are deleted.", "Clear")) { await call("clear_saved_payment_info", { info: false, credentials: true }); window.MelloGram.Settings?.show?.("money-payments"); } }), "mg-danger")),
      h("h3", { text: "Open an invoice" }),
      h("div", { class: "mg-toolbar" }, button("Paste invoice link", busy(async () => {
        const v = await window.MelloGram.AccountSecurity.ask("Invoice", null, [{ name: "link", label: "Link (t.me/invoice/… or t.me/$…)" }], "Open");
        if (v) await openInvoice(v.link);
      }))));
    return root;
  }

  // ---- registration ----

  const S = window.MelloGram.Settings;
  S?.addPage?.("money-stars", { group: "Money", label: "Stars", render: starsPage }, "about");
  S?.addPage?.("money-gifts", { group: "Money", label: "Gifts", render: giftsPage }, "money-stars");
  S?.addPage?.("money-premium", { group: "Money", label: "Premium", render: premiumPage }, "money-gifts");
  S?.addPage?.("money-ton", { group: "Money", label: "TON", render: tonPage }, "money-premium");
  S?.addPage?.("money-earnings", { group: "Money", label: "Earnings", render: revenuePage }, "money-ton");
  S?.addPage?.("money-payments", { group: "Money", label: "Payments", render: paymentsPage }, "money-earnings");

  // Messages: invoices and paid media show as unsupported media; offer to
  // open them as an invoice, and a receipt for paid ones.
  const chat = () => App()?.currentChat?.();
  Hooks.messageActions.set("money-invoice", {
    label: "Pay / unlock…", when: (m) => !m.deleted && m.media?.kind === "unsupported",
    onClick: (m) => openInvoice({ kind: "message", chat_id: m.chat_id, message_id: m.id }),
  });
  Hooks.messageActions.set("money-receipt", {
    label: "Payment receipt", when: (m) => !m.deleted && m.media?.kind === "unsupported",
    onClick: (m) => showReceipt(m.chat_id, m.id).catch(fail),
  });
  Hooks.messageActions.set("money-star-reaction", {
    label: "Send Stars ⭐…", when: (m) => !m.deleted && !m.outgoing && chat()?.kind === "channel",
    onClick: async (m) => {
      try {
        const v = await window.MelloGram.AccountSecurity.ask("Send Stars", "Support this post with a Star reaction. The channel receives the Stars.", [
          { name: "count", label: "Stars", value: "1", inputmode: "numeric", max: 5 },
          { name: "anon", label: "Send anonymously", type: "checkbox" },
        ], "Next", { check: (x) => (!(Number(x.count) >= 1 && Number(x.count) <= 10000) ? "Choose between 1 and 10,000 Stars." : null) });
        if (!v) return;
        const n = Math.floor(Number(v.count));
        if (!await UI.confirm("Send Stars?", `Send ${stars(n)} to ${chat()?.title || "this channel"}${v.anon ? " anonymously" : ""}. Stars sent cannot be returned.`, `Send ${stars(n)}`)) return;
        await call("send_paid_reaction", { chatId: m.chat_id, messageId: m.id, count: n, anonymous: v.anon });
        UI.toast("Stars sent", "success");
      } catch (e) { fail(e); }
    },
  });

  // Gift a person from their chat.
  Hooks.chatActions.set("money-gift", { label: "Send a gift", when: (c) => c.kind === "user" && !c.bot, onClick: (c) => sendGift(c.id).catch(fail) });

  // Public API: other modules (bots / mini apps) open invoices through this.
  const api = { openInvoice, showReceipt, buyStars, sendGift, format: { stars, ton, money } };
  window.MelloGram.Money = api;
  window.MelloMoney = Object.freeze({
    /** `slugOrInvoice`: an invoice link or slug, or { chat_id, message_id }. Resolves { result: "done" | "cancelled" | … }. */
    openInvoice: (slugOrInvoice) => {
      if (typeof slugOrInvoice === "string") return openInvoice(/^[\w-]+$/.test(slugOrInvoice) ? { kind: "slug", slug: slugOrInvoice } : slugOrInvoice);
      if (slugOrInvoice && typeof slugOrInvoice === "object" && "chat_id" in slugOrInvoice) return openInvoice({ kind: "message", chat_id: slugOrInvoice.chat_id, message_id: slugOrInvoice.message_id });
      return openInvoice(slugOrInvoice);
    },
  });
})();
