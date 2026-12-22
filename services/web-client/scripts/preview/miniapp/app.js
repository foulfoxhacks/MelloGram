// A minimal client of the Telegram WebApp bridge, for the preview only.
const log = (t) => { document.getElementById("log").textContent += `${t}\n`; };
const post = (eventType, eventData = {}) => window.parent.postMessage(JSON.stringify({ eventType, eventData }), "*");
const params = new URLSearchParams(location.hash.slice(1));
try {
  const theme = JSON.parse(params.get("tgWebAppThemeParams") || "{}");
  document.body.style.setProperty("--bg", theme.bg_color || "#fff");
  document.body.style.setProperty("--fg", theme.text_color || "#111");
} catch { /* default colours */ }
log(`version ${params.get("tgWebAppVersion")} · platform ${params.get("tgWebAppPlatform")} · data ${params.get("tgWebAppData")}`);
window.addEventListener("message", (e) => {
  let ev;
  try { ev = JSON.parse(e.data); } catch { return; }
  log(`← ${ev.eventType} ${JSON.stringify(ev.eventData)}`);
  // The main button walks through the bridge: popup, then invoice, then data.
  if (ev.eventType === "main_button_pressed") document.getElementById("popup").click();
  if (ev.eventType === "popup_closed") post("web_app_open_invoice", { slug: "preview-invoice" });
  if (ev.eventType === "invoice_closed") post("web_app_data_send", { data: "order:42" });
});
post("web_app_ready");
post("web_app_setup_main_button", { is_visible: true, is_active: true, text: "Send order to the bot", color: "#30a46c" });
post("web_app_request_theme");
document.getElementById("popup").onclick = () => post("web_app_open_popup", { title: "Preview", message: "Pick one", buttons: [{ id: "yes", type: "ok" }, { id: "del", type: "destructive", text: "Delete" }] });
document.getElementById("link").onclick = () => post("web_app_open_link", { url: "https://example.com/" });
document.getElementById("invoice").onclick = () => post("web_app_open_invoice", { slug: "preview-invoice" });
document.getElementById("write").onclick = () => post("web_app_request_write_access");
document.getElementById("close").onclick = () => post("web_app_close");
