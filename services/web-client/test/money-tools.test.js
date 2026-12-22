import assert from "node:assert/strict";
import { test } from "node:test";
import { cardFormProblem, invoiceTotal, looksLikeCard, money, providerSubmit, revenueRows, topupChoices, validEmail } from "../public/money-tools.js";

test("prices use the currency's decimals", () => {
  assert.equal(money(499, "USD"), "$4.99");
  assert.equal(money(500, "JPY"), "¥500");
  assert.equal(invoiceTotal({ prices: [{ amount: 100 }, { amount: 25n }] }), 125);
});

test("top-up options are sorted and checked", () => {
  const c = topupChoices([{ _: "starsTopupOption", stars: 250, currency: "USD", amount: 499 }, { _: "starsTopupOption", stars: 50, currency: "USD", amount: 99 }, { _: "starsTopupOption", stars: 10, currency: "us" }]);
  assert.deepEqual(c.map((o) => o.stars), [50, 250]);
});

test("only plain HTTPS provider pages on another origin, without extra details", () => {
  const form = (o) => ({ _: "payments.paymentForm", url: "https://pay.example/x", invoice: {}, ...o });
  assert.equal(cardFormProblem(form(), "https://web.example"), null);
  assert.match(cardFormProblem(form({ url: "" }), "https://web.example"), /no web page/);
  assert.match(cardFormProblem(form({ url: "http://pay.example" }), "https://web.example"), /HTTPS/);
  assert.match(cardFormProblem(form({ url: "http://localhost:1/p" }), "https://web.example"), /HTTPS/);
  assert.equal(cardFormProblem(form({ url: "http://localhost:1/p" }), "http://127.0.0.1:2"), null);
  assert.match(cardFormProblem(form({ url: "https://web.example/pay" }), "https://web.example"), /own address/);
  assert.match(cardFormProblem(form({ invoice: { shippingAddressRequested: true } }), "https://web.example"), /shipping/);
  assert.match(cardFormProblem({ _: "payments.paymentFormStars" }, "x"), /not a card/);
});

test("card numbers are recognised (Luhn) and never accepted as a token", () => {
  assert.ok(looksLikeCard("4242 4242 4242 4242"));
  assert.ok(looksLikeCard('{"number":"4111-1111-1111-1111"}'));
  assert.ok(!looksLikeCard("tok_1N3x9dAbCdEf"));
  assert.ok(!looksLikeCard("1234567890123"));
  assert.deepEqual(providerSubmit(JSON.stringify({ eventType: "payment_form_submit", eventData: { credentials: { token: "tok_abc" }, title: "Visa *4242" } })), { credentials: '{"token":"tok_abc"}', title: "Visa *4242" });
  assert.deepEqual(providerSubmit({ eventType: "payment_form_submit", eventData: { credentials: { card: "4242424242424242" } } }), { refused: true });
  assert.equal(providerSubmit({ eventType: "web_app_ready" }), null);
  assert.equal(providerSubmit("nope"), null);
});

test("revenue rows and emails", () => {
  const rows = revenueRows({ availableBalance: 1, currentBalance: 2, overallRevenue: 3 }, (v) => `⭐${v}`);
  assert.deepEqual(rows.map((r) => r[1]), ["⭐1", "⭐2", "⭐3"]);
  assert.ok(validEmail("a@b.co"));
  assert.ok(!validEmail("a@b"));
  assert.ok(!validEmail("a b@c.de"));
});
