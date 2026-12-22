// DOM-free helpers for mini apps and games (test/webapp-tools.test.js).
// Mini apps run in a sandboxed frame and talk to the client only through
// postMessage events ({ eventType, eventData }), checked here.

export const WEBAPP_VERSION = "8.0";
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The app's URL if it may be framed: HTTPS, or a local test app while the client itself runs locally. */
export function safeAppUrl(url, pageUrl) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.username || u.password) return null;
  if (u.protocol === "https:") return u;
  try { if (u.protocol === "http:" && LOCAL.has(u.hostname) && LOCAL.has(new URL(pageUrl).hostname)) return u; } catch { /* no page url */ }
  return null;
}

/** sandbox attribute: same-origin rights only when the app's origin is not the client's,
 *  so an app can never reach into the client's own storage. */
export function sandboxFor(appUrl, clientOrigin) {
  const base = "allow-scripts allow-forms";
  try { return new URL(appUrl).origin !== clientOrigin ? `${base} allow-same-origin` : base; } catch { return base; }
}

/** The origin a frame's messages must come from ("null" when it has no same-origin rights). */
export const expectedOrigin = (appUrl, sandbox) => (sandbox.includes("allow-same-origin") ? new URL(appUrl).origin : "null");

/** Adds the launch parameters Telegram's clients pass in the URL fragment, keeping the server's. */
export function launchUrl(url, theme, platform = "web") {
  const u = new URL(url);
  const hash = new URLSearchParams(u.hash.slice(1));
  if (!hash.has("tgWebAppVersion")) hash.set("tgWebAppVersion", WEBAPP_VERSION);
  if (!hash.has("tgWebAppPlatform")) hash.set("tgWebAppPlatform", platform);
  if (!hash.has("tgWebAppThemeParams")) hash.set("tgWebAppThemeParams", JSON.stringify(theme));
  u.hash = hash.toString();
  return u.toString();
}

/** One event from the frame, or null. Accepts the JSON string or the object form. */
export function parseWebEvent(data) {
  let v = data;
  if (typeof v === "string") {
    if (v.length > 65536) return null;
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!v || typeof v !== "object" || typeof v.eventType !== "string" || !/^[a-z_]{1,64}$/.test(v.eventType)) return null;
  let d = v.eventData;
  if (typeof d === "string") { try { d = d ? JSON.parse(d) : {}; } catch { d = {}; } }
  return { type: v.eventType, data: d && typeof d === "object" ? d : {} };
}

/** The message posted back into the frame. */
export const webEvent = (eventType, eventData = {}) => JSON.stringify({ eventType, eventData });

/** #rrggbb from a CSS colour such as rgb(1, 2, 3); null otherwise. */
export function hexColor(css) {
  const s = String(css || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${[...s.slice(1)].map((c) => c + c).join("")}`.toLowerCase();
  const m = s.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
  return m ? `#${m.slice(1, 4).map((n) => Math.min(255, Number(n)).toString(16).padStart(2, "0")).join("")}` : null;
}

/** Theme params from a few CSS colours (values that are not colours are left out). */
export function themeParams({ bg, text, hint, link, button, buttonText, secondaryBg }) {
  const out = {};
  for (const [k, v] of Object.entries({ bg_color: bg, text_color: text, hint_color: hint, link_color: link, button_color: button, button_text_color: buttonText, secondary_bg_color: secondaryBg, header_bg_color: bg })) {
    const c = hexColor(v);
    if (c) out[k] = c;
  }
  return out;
}

/** A link a mini app asks to open: http(s) only; t.me links become in-app links. */
export function appLink(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  return { url: u.toString(), telegram: /^(t\.me|telegram\.me|telegram\.dog)$/i.test(u.hostname) };
}

/** web_app_open_popup parameters, checked as Telegram's apps do. */
export function popupParams(d) {
  const message = typeof d?.message === "string" ? d.message.slice(0, 256) : "";
  const title = typeof d?.title === "string" ? d.title.slice(0, 64) : "";
  const buttons = Array.isArray(d?.buttons) ? d.buttons.slice(0, 3) : [];
  if (!message || !buttons.length) return null;
  const out = [];
  for (const b of buttons) {
    const id = typeof b?.id === "string" ? b.id.slice(0, 64) : "";
    const type = ["default", "ok", "close", "cancel", "destructive"].includes(b?.type) ? b.type : "default";
    const text = type === "ok" ? "OK" : type === "close" ? "Close" : type === "cancel" ? "Cancel" : typeof b?.text === "string" ? b.text.slice(0, 64) : "";
    if (!text) return null;
    out.push({ id, type, text });
  }
  return { title, message, buttons: out };
}

/** web_app_setup_main_button parameters. */
export function mainButton(d) {
  return {
    visible: Boolean(d?.is_visible),
    active: d?.is_active !== false,
    progress: Boolean(d?.is_progress_visible),
    text: typeof d?.text === "string" ? d.text.trim().slice(0, 64) : "",
    color: hexColor(d?.color),
    textColor: hexColor(d?.text_color),
  };
}

/** web_app_open_invoice slug, checked. */
export const invoiceSlugOf = (d) => (typeof d?.slug === "string" && /^[\w-]{1,128}$/.test(d.slug) ? d.slug : null);

/** The site a login button signs into, for the consent text. */
export function loginDomain(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}
