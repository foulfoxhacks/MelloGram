import assert from "node:assert/strict";
import { test } from "node:test";
import { emailUnconfirmed, formTotal, giftCodeSlug, invoiceSlug, newPasswordProblem, starsText, twoStepSummary } from "../public/web-money.js";

test("invoice links give a slug; anything else gives none", () => {
  assert.equal(invoiceSlug("https://t.me/invoice/AbC_1-2"), "AbC_1-2");
  assert.equal(invoiceSlug("t.me/$xyz"), "xyz");
  assert.equal(invoiceSlug("tg://invoice?slug=q1"), "q1");
  assert.equal(invoiceSlug("https://t.me/invoice/abc?start=1"), "abc");
  assert.equal(invoiceSlug("https://evil.example/invoice/abc"), null);
  assert.equal(invoiceSlug("https://t.me/someone"), null);
  assert.equal(invoiceSlug(""), null);
});

test("gift codes", () => {
  assert.equal(giftCodeSlug("https://t.me/giftcode/CODE1"), "CODE1");
  assert.equal(giftCodeSlug("CODE2"), "CODE2");
  assert.equal(giftCodeSlug("t.me/other/CODE"), null);
  assert.equal(giftCodeSlug("bad code"), null);
});

test("new passwords are checked before anything is sent", () => {
  assert.equal(newPasswordProblem("", "", ""), "Enter a new password.");
  assert.match(newPasswordProblem("a", "b", ""), /do not match/);
  assert.match(newPasswordProblem("secret", "secret", " SECRET "), /hint/);
  assert.match(newPasswordProblem("secret", "secret", "h".repeat(129)), /128/);
  assert.equal(newPasswordProblem("secret", "secret", "pet"), null);
});

test("two-step summary follows the reset timer and algorithm support", () => {
  const algo = { _: "passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow" };
  assert.deepEqual(twoStepSummary({ hasPassword: true, newAlgo: algo, pendingResetDate: 2000 }, 1000).reset, { state: "waiting", until: 2000 });
  assert.deepEqual(twoStepSummary({ hasPassword: true, newAlgo: algo, pendingResetDate: 2000 }, 3000).reset, { state: "ready" });
  assert.equal(twoStepSummary({ hasPassword: false, newAlgo: algo }).supported, true);
  assert.equal(twoStepSummary({ hasPassword: false, newAlgo: { _: "passwordKdfAlgoUnknown" } }).supported, false);
});

test("EMAIL_UNCONFIRMED is a next step, other errors are not", () => {
  assert.deepEqual(emailUnconfirmed({ text: "EMAIL_UNCONFIRMED_6" }), { length: 6 });
  assert.deepEqual(emailUnconfirmed(new Error("EMAIL_UNCONFIRMED")), { length: null });
  assert.equal(emailUnconfirmed(new Error("PASSWORD_HASH_INVALID")), null);
});

test("amounts and totals", () => {
  assert.equal(starsText(1250), "⭐ 1,250");
  assert.equal(starsText({ _: "starsAmount", amount: 5, nanos: 500000000 }), "⭐ 5.5");
  assert.equal(starsText({ _: "starsTonAmount", amount: 1500000000 }), "1.5 TON");
  assert.equal(formTotal({ invoice: { prices: [{ amount: 30 }, { amount: 20 }] } }), 50);
  assert.equal(formTotal(null), 0);
});
