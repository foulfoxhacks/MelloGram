// DOM-free helpers for buying Stars, revenue and account extras
// (test/money-tools.test.js). The web client never sees card numbers: the
// payment provider's own page takes them and hands back a token.

const num = (v) => (v == null ? 0 : typeof v === "number" ? v : Number(String(v)));

/** Minor units -> "$4.99" in the currency's own number of decimals. */
export function money(amount, currency) {
  try {
    const f = new Intl.NumberFormat("en", { style: "currency", currency });
    const digits = f.resolvedOptions().maximumFractionDigits;
    return f.format(num(amount) / 10 ** digits);
  } catch { return `${num(amount)} ${currency}`; }
}

/** Top-up options sorted by Stars, without store-only (in-app purchase) entries. */
export function topupChoices(options) {
  return (options || []).filter((o) => o?._ === "starsTopupOption" && num(o.stars) > 0 && /^[A-Z]{3}$/.test(o.currency || ""))
    .map((o) => ({ stars: num(o.stars), currency: o.currency, amount: num(o.amount), extended: Boolean(o.extended), raw: o }))
    .sort((a, b) => a.stars - b.stars);
}

/** Total of an invoice's prices in minor units. */
export const invoiceTotal = (invoice) => (invoice?.prices || []).reduce((s, p) => s + num(p.amount), 0);

/** Why a card payment form can't be completed on the web, or null. */
export function cardFormProblem(form, pageOrigin) {
  if (form?._ !== "payments.paymentForm") return "This is not a card payment.";
  let u;
  try { u = new URL(form.url); } catch { return "This payment provider has no web page, so it can only be used in Telegram's apps."; }
  const local = (h) => ["localhost", "127.0.0.1", "[::1]"].includes(h);
  let pageLocal = false;
  try { pageLocal = local(new URL(pageOrigin).hostname); } catch { /* not a URL */ }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local(u.hostname) && pageLocal)) return "The payment page isn't HTTPS.";
  if (u.origin === pageOrigin) return "The payment page can't be on MelloGram's own address.";
  const inv = form.invoice || {};
  if (inv.nameRequested || inv.phoneRequested || inv.emailRequested || inv.shippingAddressRequested || inv.flexible) return "This purchase needs shipping or contact details; use the MelloGram app or an official app.";
  if (form.passwordMissing) return "Card payments need a two-step verification password on the account.";
  return null;
}

/** True when some run of 13–19 digits (spaces/dashes allowed) passes the Luhn check, i.e. looks like a card number. */
export function looksLikeCard(text) {
  for (const m of String(text).matchAll(/\d(?:[ -]?\d){12,18}/g)) {
    const digits = m[0].replace(/\D/g, "");
    for (let len = 19; len >= 13; len--) {
      for (let i = 0; i + len <= digits.length; i++) if (luhn(digits.slice(i, i + len))) return true;
    }
  }
  return false;
}
function luhn(d) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = d.charCodeAt(d.length - 1 - i) - 48;
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

/** The provider page's payment_form_submit message: { credentials, title } or null.
 *  A credential that contains anything shaped like a card number is refused. */
export function providerSubmit(data) {
  let v = data;
  if (typeof v === "string") { if (v.length > 16384) return null; try { v = JSON.parse(v); } catch { return null; } }
  if (v?.eventType !== "payment_form_submit") return null;
  let d = v.eventData;
  if (typeof d === "string") { try { d = JSON.parse(d); } catch { return null; } }
  const credentials = d?.credentials;
  if (!credentials || typeof credentials !== "object") return null;
  const json = JSON.stringify(credentials);
  if (json.length > 8192 || looksLikeCard(json)) return { refused: true };
  return { credentials: json, title: typeof d.title === "string" ? d.title.slice(0, 64) : "" };
}

/** starsRevenueStatus as display rows. */
export function revenueRows(status, fmt) {
  if (!status) return [];
  return [["Available", fmt(status.availableBalance)], ["Balance", fmt(status.currentBalance)], ["Earned in total", fmt(status.overallRevenue)]];
}

/** A login email: something@domain.tld, at most 254 characters. */
export const validEmail = (s) => typeof s === "string" && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
