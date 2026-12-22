import assert from "node:assert/strict";
import { test } from "node:test";
import { appLink, expectedOrigin, hexColor, invoiceSlugOf, launchUrl, loginDomain, mainButton, parseWebEvent, popupParams, safeAppUrl, sandboxFor, themeParams, webEvent } from "../public/webapp-tools.js";
import { buttonAction } from "../public/web-actions.js";
import { keyboardAction } from "../public/thread-tools.js";

test("only HTTPS apps (or local apps from a local client) are framed", () => {
  assert.ok(safeAppUrl("https://app.example/x", "https://web.example/"));
  assert.equal(safeAppUrl("http://app.example/x", "https://web.example/"), null);
  assert.equal(safeAppUrl("javascript:alert(1)", "https://web.example/"), null);
  assert.equal(safeAppUrl("https://u:p@app.example/", "https://web.example/"), null);
  assert.equal(safeAppUrl("http://localhost:1/a", "https://web.example/"), null);
  assert.ok(safeAppUrl("http://localhost:1/a", "http://127.0.0.1:2/"));
});

test("same-origin rights only for other origins; messages must come from the app's origin", () => {
  assert.equal(sandboxFor("https://app.example/", "https://web.example"), "allow-scripts allow-forms allow-same-origin");
  assert.equal(sandboxFor("https://web.example/app", "https://web.example"), "allow-scripts allow-forms");
  assert.equal(expectedOrigin("https://app.example/x", "allow-scripts allow-forms allow-same-origin"), "https://app.example");
  assert.equal(expectedOrigin("https://web.example/x", "allow-scripts allow-forms"), "null");
});

test("launch parameters are added without replacing the server's", () => {
  const u = new URL(launchUrl("https://app.example/#tgWebAppData=abc&tgWebAppPlatform=tdesktop", { bg_color: "#000000" }));
  const h = new URLSearchParams(u.hash.slice(1));
  assert.equal(h.get("tgWebAppData"), "abc");
  assert.equal(h.get("tgWebAppPlatform"), "tdesktop");
  assert.equal(h.get("tgWebAppVersion"), "8.0");
  assert.deepEqual(JSON.parse(h.get("tgWebAppThemeParams")), { bg_color: "#000000" });
});

test("events are parsed strictly", () => {
  assert.deepEqual(parseWebEvent('{"eventType":"web_app_ready","eventData":""}'), { type: "web_app_ready", data: {} });
  assert.deepEqual(parseWebEvent({ eventType: "web_app_data_send", eventData: { data: "x" } }), { type: "web_app_data_send", data: { data: "x" } });
  assert.deepEqual(parseWebEvent({ eventType: "web_app_open_link", eventData: '{"url":"https://a"}' }).data, { url: "https://a" });
  assert.equal(parseWebEvent("not json"), null);
  assert.equal(parseWebEvent({ eventType: "<script>" }), null);
  assert.equal(parseWebEvent("x".repeat(70000)), null);
  assert.deepEqual(JSON.parse(webEvent("theme_changed", { theme_params: {} })), { eventType: "theme_changed", eventData: { theme_params: {} } });
});

test("colours, theme, links, popups, buttons, invoices and login domains", () => {
  assert.equal(hexColor("rgb(255, 0, 16)"), "#ff0010");
  assert.equal(hexColor("#ABC"), "#aabbcc");
  assert.equal(hexColor("red"), null);
  assert.deepEqual(themeParams({ bg: "#000000", text: "nope" }), { bg_color: "#000000", header_bg_color: "#000000" });
  assert.deepEqual(appLink("https://t.me/x"), { url: "https://t.me/x", telegram: true });
  assert.equal(appLink("file:///etc/passwd"), null);
  assert.deepEqual(popupParams({ message: "Sure?", buttons: [{ id: "a", type: "ok" }, { id: "b", type: "destructive", text: "Delete" }] }).buttons.map((b) => b.text), ["OK", "Delete"]);
  assert.equal(popupParams({ message: "", buttons: [{ type: "ok" }] }), null);
  assert.equal(popupParams({ message: "x", buttons: [{ type: "default" }] }), null);
  assert.deepEqual(mainButton({ is_visible: true, text: " Pay ", color: "#112233" }), { visible: true, active: true, progress: false, text: "Pay", color: "#112233", textColor: null });
  assert.equal(invoiceSlugOf({ slug: "abc-1" }), "abc-1");
  assert.equal(invoiceSlugOf({ slug: "../x" }), null);
  assert.equal(loginDomain("https://shop.example/login?x=1"), "shop.example");
});

test("buttons: mini apps, games and login buttons are recognised", () => {
  const b = (type, o) => ({ text: "x", type: { _: type, ...o } });
  assert.deepEqual(buttonAction(b("keyboardButtonWebView", { url: "https://app.example" })), { kind: "webView", url: "https://app.example", simple: false });
  assert.equal(buttonAction(b("keyboardButtonWebView", { url: "http://app.example" })).kind, "unsupported");
  assert.equal(buttonAction(b("keyboardButtonGame")).kind, "game");
  assert.deepEqual(buttonAction(b("keyboardButtonUrlAuth", { url: "https://shop.example", buttonId: 3 })), { kind: "urlAuth", url: "https://shop.example", buttonId: 3 });
  assert.equal(buttonAction(b("keyboardButtonUrl", { url: "https://x.io" })).kind, "url");
  assert.deepEqual(keyboardAction({ _: "keyboardButtonSimpleWebView", url: "https://app.example" }), { kind: "webView", url: "https://app.example" });
  assert.equal(keyboardAction({ _: "keyboardButtonWebView", url: "ftp://x" }).kind, "unsupported");
});
