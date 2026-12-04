import { automaticBadges, isAdmin, serverBadges, validateGrant } from "./badges.js";
import { adminRoutes, audit } from "./admin.js";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { publicProfileProjection, validateAndSanitizeProfile } from "./profile.js";
import { normalizeProviderIdentity, normalizeSteamIdentity, validateSteamOpenIdResponse } from "./connections.js";
import { communityRoutes, deleteCommunity } from "./communities.js";

const TELEGRAM_ISSUER = "https://oauth.telegram.org";
const TELEGRAM_JWKS = createRemoteJWKSet(new URL("https://oauth.telegram.org/.well-known/jwks.json"));
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;
const MAX_PROFILE_BYTES = 256 * 1024;

const encoder = new TextEncoder();
const randomToken = (bytes = 32) => {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return base64url(data);
};
function base64url(data) {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function cookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  const item = header.split(";").map((part) => part.trim()).find((part) => part.startsWith(name + "="));
  if (!item) return null;
  try { return decodeURIComponent(item.slice(name.length + 1)); }
  catch { return null; }
}
function cookieHeader(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
function expiredCookie(name) {
  return cookieHeader(name, "", 0);
}
// Every error body is { error: "<sentence for people>", code: "<stable id>" }.
// `error` was the only field before; `code` was added without breaking it.
const ERROR_CODES = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed", 409: "conflict", 413: "too_large", 422: "invalid", 429: "rate_limited", 500: "internal", 502: "upstream", 503: "unavailable" };
function json(data, status = 200, headers = {}) {
  if (status >= 400 && data && typeof data === "object" && data.error && !data.code) data = { ...data, code: ERROR_CODES[status] || "error" };
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}
function redirect(location, cookies = []) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers });
}
const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
function errorPage(message, status = 400, reference = null) {
  // The reference is a fixed reason code (never request data), so the person
  // running the deployment can distinguish expiry, state and signature
  // failures without looking at the callback URL.
  const note = reference ? `<p class="muted">Reference: <code>${escapeHtml(reference)}</code></p>` : "";
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MelloID sign-in error</title><link rel="stylesheet" href="/app.css"></head><body><main class="shell tg-shell"><section class="tg-hero-id"><img class="tg-hero-logo" src="/mark.png" alt="" width="132" height="132"><h1>Sign-in failed</h1><p class="lead">${escapeHtml(message)}</p>${note}<p class="muted"><a href="/">Return home</a></p></section></main></body></html>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
function requireSameOrigin(request, env) {
  const origin = request.headers.get("Origin");
  return origin === new URL(env.PUBLIC_BASE_URL).origin;
}
function setSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Strict-Transport-Security", "max-age=63072000");
  // A page that sets its own (narrower or Telegram-widget) CSP keeps it.
  if (headers.get("Content-Type")?.includes("text/html") && !headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function requireConfigured(env) {
  for (const key of ["PUBLIC_BASE_URL", "TELEGRAM_CLIENT_ID", "TELEGRAM_CLIENT_SECRET"]) {
    if (!env[key]) throw new Error(`Missing Worker configuration: ${key}`);
  }
}
async function getSession(request, env) {
  const sessionId = cookie(request, "melloid_session");
  if (!sessionId || sessionId.length > 128) return null;
  const sessionHash = await sha256(sessionId);
  const row = await env.DB.prepare(
    "SELECT owner_telegram_id, expires_at FROM sessions WHERE session_hash = ?1"
  ).bind(sessionHash).first();
  if (!row || row.expires_at <= Math.floor(Date.now() / 1000)) {
    if (row) await env.DB.prepare("DELETE FROM sessions WHERE session_hash = ?1").bind(sessionHash).run();
    return null;
  }
  return { telegramId: row.owner_telegram_id, sessionHash };
}
/**
 * The display identity Telegram vouched for at sign-in, cleaned for storage:
 * a name (<= 64 chars), a valid @username and an https photo URL, each or null.
 */
export function sessionIdentity({ name, username, photo } = {}) {
  const cleanName = typeof name === "string" ? [...name.replace(/\s+/g, " ").trim()].slice(0, 64).join("") : "";
  const cleanUser = typeof username === "string" && /^[A-Za-z0-9_]{4,32}$/.test(username) ? username : null;
  let cleanPhoto = null;
  if (typeof photo === "string" && photo.length <= 512) {
    try { const url = new URL(photo); if (url.protocol === "https:") cleanPhoto = url.href; } catch {}
  }
  return { name: cleanName || null, username: cleanUser, photo: cleanPhoto };
}
async function storeSessionIdentity(env, sessionHash, identity) {
  // Best effort: before migration 0004 the columns do not exist, and sign-in
  // must still succeed without them.
  try {
    await env.DB.prepare("UPDATE sessions SET tg_name = ?1, tg_username = ?2, tg_photo_url = ?3 WHERE session_hash = ?4")
      .bind(identity.name, identity.username, identity.photo, sessionHash).run();
  } catch (error) {
    console.warn("MelloID could not store the session identity", error?.message);
  }
}
async function getMe(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "Sign in with Telegram first." }, 401);
  let identity = { tg_name: null, tg_username: null, tg_photo_url: null };
  try {
    identity = await env.DB.prepare("SELECT tg_name, tg_username, tg_photo_url FROM sessions WHERE session_hash = ?1")
      .bind(session.sessionHash).first() || identity;
  } catch {}
  const profile = await env.DB.prepare("SELECT slug, visibility, updated_at, moderation FROM profiles WHERE owner_telegram_id = ?1")
    .bind(session.telegramId).first();
  return json({
    telegram_id: session.telegramId,
    is_admin: isAdmin(env, session.telegramId),
    name: identity.tg_name,
    username: identity.tg_username,
    photo_url: identity.tg_photo_url,
    profile: profile ? {
      slug: profile.slug,
      visibility: profile.visibility,
      // "hidden" when a MelloID admin took it out of public view.
      moderation: profile.moderation || "ok",
      updated_at: profile.updated_at,
      public_url: new URL(`/@/${profile.slug}`, env.PUBLIC_BASE_URL).toString(),
    } : null,
  });
}
async function requireSession(request, env) {
  const session = await getSession(request, env);
  return session || null;
}
async function startTelegramLogin(request, env) {
  requireConfigured(env);
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken(48);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)));
  const callback = new URL("/auth/telegram/callback", env.PUBLIC_BASE_URL).toString();
  const authorize = new URL("/auth", TELEGRAM_ISSUER);
  authorize.searchParams.set("client_id", env.TELEGRAM_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", callback);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", "openid profile");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("nonce", nonce);
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  return redirect(authorize.toString(), [
    cookieHeader("melloid_oauth_state", state, 600),
    cookieHeader("melloid_oauth_nonce", nonce, 600),
    cookieHeader("melloid_pkce_verifier", verifier, 600),
  ]);
}
// Telegram's OIDC subject and the Telegram user ID are separate claims.
export function telegramProfileId(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  return /^[1-9][0-9]{0,15}$/.test(String(value)) ? String(value) : null;
}
async function finishTelegramLogin(request, env) {
  requireConfigured(env);
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const expectedState = cookie(request, "melloid_oauth_state");
  const nonce = cookie(request, "melloid_oauth_nonce");
  const verifier = cookie(request, "melloid_pkce_verifier");
  const clearOAuth = [
    expiredCookie("melloid_oauth_state"),
    expiredCookie("melloid_oauth_nonce"),
    expiredCookie("melloid_pkce_verifier"),
  ];
  if (!state || state !== expectedState || !nonce || !verifier || !code) {
    return errorPage("The authorization state expired or did not match. Please sign in again.", 400);
  }
  const callback = new URL("/auth/telegram/callback", env.PUBLIC_BASE_URL).toString();
  const response = await fetch(new URL("/token", TELEGRAM_ISSUER), {
    method: "POST",
    headers: {
      "Authorization": "Basic " + btoa(`${env.TELEGRAM_CLIENT_ID}:${env.TELEGRAM_CLIENT_SECRET}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: callback,
      client_id: env.TELEGRAM_CLIENT_ID,
      code_verifier: verifier,
    }),
  });
  if (!response.ok) return errorPage("Telegram did not accept the authorization code.", 401);
  const tokens = await response.json();
  if (typeof tokens.id_token !== "string") return errorPage("Telegram did not return an ID token.", 401);
  let payload;
  try {
    ({ payload } = await jwtVerify(tokens.id_token, TELEGRAM_JWKS, {
      issuer: TELEGRAM_ISSUER,
      audience: env.TELEGRAM_CLIENT_ID,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "sub", "nonce", "id"],
    }));
  } catch {
    return errorPage("The Telegram identity token could not be verified.", 401);
  }
  const telegramId = telegramProfileId(payload.id);
  if (payload.nonce !== nonce || typeof payload.sub !== "string" || !payload.sub || !telegramId) {
    return errorPage("The Telegram identity token did not match this sign-in request.", 401);
  }

  const sessionId = randomToken();
  const sessionHash = await sha256(sessionId);
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  await env.DB.prepare(
    "INSERT INTO sessions (session_hash, owner_telegram_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)"
  ).bind(sessionHash, telegramId, expiresAt, Math.floor(Date.now() / 1000)).run();
  await storeSessionIdentity(env, sessionHash, sessionIdentity({
    name: payload.name, username: payload.preferred_username, photo: payload.picture,
  }));
  return redirect(new URL("/dashboard", env.PUBLIC_BASE_URL).toString(), [
    ...clearOAuth,
    cookieHeader("melloid_session", sessionId, SESSION_TTL_SECONDS),
  ]);
}
// ---- Telegram Login Widget -------------------------------------------------------------
//
// The widget (telegram.org/js/telegram-widget.js) needs only a bot from
// @BotFather with /setdomain pointing at this host. Telegram redirects back
// with the user's id, names, username, photo_url, auth_date and a hash; the
// hash is HMAC-SHA256 over the sorted "key=value" lines, keyed with
// SHA-256(bot token). Nothing else (no phone number, no session) is involved.

const WIDGET_MAX_AGE_SECONDS = 600;
const WIDGET_STATE_COOKIE = "__Host-melloid-widget-state";
const WIDGET_STATE = /^[A-Za-z0-9_-]{43}$/;
const BOT_USERNAME = /^[A-Za-z0-9_]{5,32}$/;

/**
 * The configured bot token, trimmed. A secret pasted into a dashboard keeps
 * any trailing newline or space, and that one character silently breaks every
 * Login Widget signature.
 */
export function widgetBotToken(env) {
  const token = typeof env?.TELEGRAM_BOT_TOKEN === "string" ? env.TELEGRAM_BOT_TOKEN.trim() : "";
  return token || null;
}
/**
 * The bot id half of a bot token (`8413521846:AAH…`). Bot ids are public —
 * they appear in every Bot API URL — so an error page may name one; the secret
 * half never leaves this function.
 */
export function botIdOf(token) {
  const id = String(token || "").split(":")[0];
  return /^[0-9]{5,12}$/.test(id) ? id : null;
}
export function widgetConfigured(env) {
  return Boolean(widgetBotToken(env) && BOT_USERNAME.test(env.TELEGRAM_BOT_USERNAME || ""));
}
export function oidcConfigured(env) {
  return Boolean(env.TELEGRAM_CLIENT_ID && env.TELEGRAM_CLIENT_SECRET);
}

/**
 * Verifies the payload `data-auth-url` receives and reports why it was not
 * accepted. Returns `{ id, reason }`: `id` is the verified Telegram user id,
 * or null with a short reason code ("missing", "malformed_hash", "expired",
 * "signature", ...).
 *
 * The signature covers every field Telegram sent except `hash`, exactly as
 * telegram.org documents it, so fields this build has never heard of are
 * included rather than rejected: an unsigned extra parameter can only make the
 * HMAC fail, and refusing a *signed* field that Telegram starts sending would
 * break sign-in for everyone.
 */
export async function verifyTelegramWidgetPayload(params, botToken, now = Math.floor(Date.now() / 1000)) {
  // Without a token there is nothing to verify against. Reporting that as a
  // bad signature sends the operator looking at the wrong bot.
  if (!botToken) return { id: null, reason: "bot_token_missing" };
  const names = [...params.keys()];
  if (!names.length) return { id: null, reason: "missing" };
  if (new Set(names).size !== names.length) return { id: null, reason: "duplicate_field" };
  const hash = params.get("hash") || "";
  if (!/^[0-9a-f]{64}$/.test(hash)) return { id: null, reason: "malformed_hash" };
  const id = telegramProfileId(params.get("id"));
  if (!id) return { id: null, reason: "malformed_id" };
  const authDate = Number(params.get("auth_date"));
  if (!Number.isInteger(authDate)) return { id: null, reason: "malformed_auth_date" };
  if (authDate > now + 60 || now - authDate > WIDGET_MAX_AGE_SECONDS) return { id: null, reason: "expired" };
  const lines = names
    .filter((key) => key !== "hash" && key !== "")
    .sort()
    .map((key) => `${key}=${params.get(key)}`);
  const secret = await crypto.subtle.digest("SHA-256", encoder.encode(botToken));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(lines.join("\n"))));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= expected.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0 ? { id, reason: null } : { id: null, reason: "signature" };
}

/** Returns the verified Telegram user id, or null. */
export async function verifyTelegramWidget(params, botToken, now = Math.floor(Date.now() / 1000)) {
  const { id } = await verifyTelegramWidgetPayload(params, botToken, now);
  return id;
}

function widgetLoginPage(env) {
  const bot = env.TELEGRAM_BOT_USERNAME;
  const state = randomToken();
  // Keeping state in the path leaves every Telegram query field signed.
  const authUrl = new URL(`/auth/telegram/widget/${state}`, env.PUBLIC_BASE_URL).toString();
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to MelloID</title><link rel="stylesheet" href="/app.css"></head>
<body><main class="shell tg-shell"><section class="tg-hero-id">
<img class="tg-hero-logo" src="/mark.png" alt="" width="132" height="132"><h1>Sign in</h1>
<p class="lead">Confirm with Telegram. MelloID receives your Telegram id, name, username and photo only: never your phone number, login code or session.</p>
<div class="tg-widget"><script async src="https://telegram.org/js/telegram-widget.js?22" data-telegram-login="${bot}" data-size="large" data-radius="12" data-auth-url="${escapeHtml(authUrl)}"></script></div>
<p class="muted"><a href="/">Back to MelloID</a></p></section></main></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": cookieHeader(WIDGET_STATE_COOKIE, state, WIDGET_MAX_AGE_SECONDS),
      "Referrer-Policy": "no-referrer",
      // Only this page may load Telegram's widget script and frame.
      "Content-Security-Policy": "default-src 'self'; script-src https://telegram.org; frame-src https://oauth.telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

const WIDGET_FAILURE_TEXT = {
  expired: "Telegram's sign-in confirmation expired. Please sign in again.",
  missing: "This page is the last step of sign-in with Telegram. Start again from MelloID.",
  bot_token_missing: "Telegram sign-in is not configured on this server yet. Please try again later.",
};

async function finishWidgetLogin(request, env, state) {
  if (!WIDGET_STATE.test(state ?? "") || cookie(request, WIDGET_STATE_COOKIE) !== state) {
    return errorPage("This sign-in did not start in this browser or has expired. Start again from MelloID.", 400, "state");
  }
  const url = new URL(request.url);
  const { id, reason } = await verifyTelegramWidgetPayload(url.searchParams, widgetBotToken(env));
  if (!id) {
    // The token prefix identifies a bot, but a failed HMAC cannot tell us
    // whether the token was rotated or the signed callback data changed.
    console.warn("MelloID widget sign-in rejected", {
      reason,
      fields: [...url.searchParams.keys()].join(","),
      widgetBot: env.TELEGRAM_BOT_USERNAME,
      tokenBotId: botIdOf(widgetBotToken(env)),
    });
    const message = WIDGET_FAILURE_TEXT[reason]
      || "Telegram's sign-in confirmation could not be verified. Start a fresh sign-in from MelloID. If this keeps happening, contact the site administrator.";
    return errorPage(message, 401, reason);
  }
  const sessionId = randomToken();
  const now = Math.floor(Date.now() / 1000);
  const sessionHash = await sha256(sessionId);
  const confirmationHash = await sha256(url.searchParams.get("hash"));
  const stateHash = await sha256(state);
  // D1 batches are transactional. Only the request that claims the signed
  // confirmation can insert a session, including for simultaneous callbacks.
  const [, claim] = await env.DB.batch([
    env.DB.prepare("DELETE FROM widget_confirmations WHERE expires_at < ?1").bind(now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO widget_confirmations (confirmation_hash, state_hash, session_hash, expires_at) VALUES (?1, ?2, ?3, ?4)"
    ).bind(confirmationHash, stateHash, sessionHash, now + WIDGET_MAX_AGE_SECONDS + 60),
    env.DB.prepare(
      "INSERT INTO sessions (session_hash, owner_telegram_id, expires_at, created_at) SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM widget_confirmations WHERE confirmation_hash = ?5 AND session_hash = ?1)"
    ).bind(sessionHash, id, now + SESSION_TTL_SECONDS, now, confirmationHash),
  ]);
  if (claim.meta.changes !== 1) {
    return errorPage("This Telegram sign-in was already used. Start again from MelloID.", 401, "used");
  }
  const params = url.searchParams;
  await storeSessionIdentity(env, sessionHash, sessionIdentity({
    name: [params.get("first_name"), params.get("last_name")].filter(Boolean).join(" "),
    username: params.get("username"),
    photo: params.get("photo_url"),
  }));
  return redirect(new URL("/dashboard", env.PUBLIC_BASE_URL).toString(), [
    expiredCookie(WIDGET_STATE_COOKIE),
    cookieHeader("melloid_session", sessionId, SESSION_TTL_SECONDS),
  ]);
}

async function logout(request, env) {
  if (!requireSameOrigin(request, env)) return json({ error: "Origin check failed." }, 403);
  const session = await getSession(request, env);
  if (session) await env.DB.prepare("DELETE FROM sessions WHERE session_hash = ?1").bind(session.sessionHash).run();
  return json({ ok: true }, 200, { "Set-Cookie": expiredCookie("melloid_session") });
}
async function getOwnProfile(request, env) {
  const session = await requireSession(request, env);
  if (!session) return json({ error: "Sign in with Telegram first." }, 401);
  const row = await env.DB.prepare(
    "SELECT profile_json, slug, visibility, updated_at FROM profiles WHERE owner_telegram_id = ?1"
  ).bind(session.telegramId).first();
  if (!row) return json({ profile: null });
  return json({
    profile: JSON.parse(row.profile_json),
    public_url: new URL(`/@/${row.slug}`, env.PUBLIC_BASE_URL).toString(),
    updated_at: row.updated_at,
  });
}
async function saveOwnProfile(request, env) {
  if (!requireSameOrigin(request, env)) return json({ error: "Origin check failed." }, 403);
  const session = await requireSession(request, env);
  if (!session) return json({ error: "Sign in with Telegram first." }, 401);
  const raw = await request.text();
  if (encoder.encode(raw).length > MAX_PROFILE_BYTES) return json({ error: "Profile export exceeds 256 KiB." }, 413);
  let profile;
  try {
    profile = validateAndSanitizeProfile(JSON.parse(raw));
  } catch (error) {
    return json({ error: error.message || "Invalid profile." }, 400);
  }
  const currentSlugOwner = await env.DB.prepare(
    "SELECT owner_telegram_id FROM profiles WHERE slug = ?1"
  ).bind(profile.slug).first();
  if (currentSlugOwner && currentSlugOwner.owner_telegram_id !== session.telegramId) {
    return json({ error: "That MelloID handle is already in use." }, 409);
  }
  const updatedAt = new Date().toISOString();
  try {
    await env.DB.prepare(
      "INSERT INTO profiles (owner_telegram_id, slug, visibility, profile_json, updated_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5) ON CONFLICT(owner_telegram_id) DO UPDATE SET slug = excluded.slug, visibility = excluded.visibility, profile_json = excluded.profile_json, updated_at = excluded.updated_at"
    ).bind(session.telegramId, profile.slug, profile.visibility, JSON.stringify(profile), updatedAt).run();
  } catch {
    return json({ error: "Could not save this handle. It may have been claimed by another user." }, 409);
  }
  return json({
    ok: true,
    slug: profile.slug,
    public_url: new URL(`/@/${profile.slug}`, env.PUBLIC_BASE_URL).toString(),
    updated_at: updatedAt,
  });
}

const STEAM_OPENID_LOGIN_URL = "https://steamcommunity.com/openid/login";
const STEAM_OPENID_NAMESPACE = "http://specs.openid.net/auth/2.0";
const SUPPORTED_CONNECTION_PROVIDERS = new Set(["github", "discord", "steam"]);

const CONNECTION_PROVIDERS = {
  github: {
    clientIdKey: "GITHUB_OAUTH_CLIENT_ID",
    clientSecretKey: "GITHUB_OAUTH_CLIENT_SECRET",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: "read:user",
    label: "GitHub",
  },
  discord: {
    clientIdKey: "DISCORD_OAUTH_CLIENT_ID",
    clientSecretKey: "DISCORD_OAUTH_CLIENT_SECRET",
    authorizeUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/v10/oauth2/token",
    scopes: "identify",
    label: "Discord",
  },
};

function connectionCookie(provider) {
  return `melloid_connect_state_${provider}`;
}
function requireConnectionProvider(provider, env) {
  const config = CONNECTION_PROVIDERS[provider];
  if (!config) throw new Error("Unsupported connection provider.");
  if (!env[config.clientIdKey] || !env[config.clientSecretKey]) {
    throw new Error(`${config.label} account linking is not configured yet.`);
  }
  return config;
}
function connectionCallbackUrl(provider, env) {
  return new URL(`/auth/connections/${provider}/callback`, env.PUBLIC_BASE_URL).toString();
}

async function storeVerifiedConnection(session, provider, identity, env) {
  const existingOwner = await env.DB.prepare(
    "SELECT owner_telegram_id FROM connections WHERE provider = ?1 AND provider_user_id = ?2"
  ).bind(provider, identity.provider_user_id).first();
  if (existingOwner && existingOwner.owner_telegram_id !== session.telegramId) {
    throw new Error("That external account is already linked to a different MelloID.");
  }
  const now = Math.floor(Date.now() / 1000);
  const verifiedAt = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO connections (owner_telegram_id, provider, provider_user_id, username, display_name, profile_url, avatar_url, verified_at, visible, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?9) ON CONFLICT(owner_telegram_id, provider) DO UPDATE SET provider_user_id = excluded.provider_user_id, username = excluded.username, display_name = excluded.display_name, profile_url = excluded.profile_url, avatar_url = excluded.avatar_url, verified_at = excluded.verified_at, visible = 1, updated_at = excluded.updated_at"
  ).bind(session.telegramId, provider, identity.provider_user_id, identity.username, identity.display_name,
    identity.profile_url, identity.avatar_url, verifiedAt, now).run();
  return verifiedAt;
}

async function startConnection(request, env, provider) {
  const session = await requireSession(request, env);
  if (!session) return redirect(new URL("/", env.PUBLIC_BASE_URL).toString());
  const config = requireConnectionProvider(provider, env);
  const state = randomToken();
  const verifier = randomToken(48);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)));
  const now = Math.floor(Date.now() / 1000);
  const stateHash = await sha256(state);
  await env.DB.prepare("DELETE FROM oauth_transactions WHERE expires_at <= ?1").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO oauth_transactions (state_hash, provider, owner_telegram_id, session_hash, code_verifier, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
  ).bind(stateHash, provider, session.telegramId, session.sessionHash, verifier, now + 600, now).run();

  const authorize = new URL(config.authorizeUrl);
  authorize.searchParams.set("client_id", env[config.clientIdKey]);
  authorize.searchParams.set("redirect_uri", connectionCallbackUrl(provider, env));
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", config.scopes);
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  if (provider === "github") authorize.searchParams.set("allow_signup", "false");
  return redirect(authorize.toString(), [cookieHeader(connectionCookie(provider), state, 600)]);
}

async function exchangeConnectionCode(provider, code, verifier, env) {
  const config = requireConnectionProvider(provider, env);
  const callback = connectionCallbackUrl(provider, env);
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: callback,
    code_verifier: verifier,
  });
  // GitHub OAuth apps accept client credentials in the form body; Discord
  // uses HTTP Basic client authentication. Do not send both mechanisms.
  if (provider === "github") {
    form.set("client_id", env[config.clientIdKey]);
    form.set("client_secret", env[config.clientSecretKey]);
  }
  const headers = { "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded" };
  if (provider === "discord") {
    headers.Authorization = "Basic " + btoa(`${env[config.clientIdKey]}:${env[config.clientSecretKey]}`);
  }
  const response = await fetch(config.tokenUrl, { method: "POST", headers, body: form });
  const tokens = await response.json().catch(() => ({}));
  if (!response.ok || typeof tokens.access_token !== "string") {
    console.warn(`${config.label} OAuth code exchange failed`, response.status);
    throw new Error(`${config.label} did not accept the account-link authorization.`);
  }
  return tokens.access_token;
}

async function fetchConnectedIdentity(provider, accessToken) {
  if (provider === "github") {
    const response = await fetch("https://api.github.com/user", {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "MelloID",
      },
    });
    if (!response.ok) throw new Error("GitHub did not return the authorized account profile.");
    return normalizeProviderIdentity("github", await response.json());
  }

  if (provider === "discord") {
    const response = await fetch("https://discord.com/api/v10/users/@me", {
      headers: { "Authorization": `Bearer ${accessToken}` },
    });
    if (!response.ok) throw new Error("Discord did not return the authorized account profile.");
    return normalizeProviderIdentity("discord", await response.json());
  }
  throw new Error("Unsupported account provider.");
}

async function finishConnection(request, env, provider) {
  const config = requireConnectionProvider(provider, env);
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const stateCookie = connectionCookie(provider);
  const cookieState = cookie(request, stateCookie);
  const clearState = expiredCookie(stateCookie);
  if (url.searchParams.has("error")) {
    return redirect(new URL("/dashboard?connection_error=authorization_denied", env.PUBLIC_BASE_URL).toString(), [clearState]);
  }
  if (!state || !code || !cookieState || state !== cookieState) {
    return errorPage("The account-link state expired or did not match. Start the connection again.", 400);
  }
  const session = await requireSession(request, env);
  if (!session) return redirect(new URL("/", env.PUBLIC_BASE_URL).toString(), [clearState]);

  const stateHash = await sha256(state);
  const transaction = await env.DB.prepare(
    "SELECT owner_telegram_id, session_hash, code_verifier, expires_at FROM oauth_transactions WHERE state_hash = ?1 AND provider = ?2"
  ).bind(stateHash, provider).first();
  await env.DB.prepare("DELETE FROM oauth_transactions WHERE state_hash = ?1").bind(stateHash).run();
  const now = Math.floor(Date.now() / 1000);
  if (!transaction || transaction.expires_at <= now
      || transaction.owner_telegram_id !== session.telegramId
      || transaction.session_hash !== session.sessionHash) {
    return errorPage("The account-link request expired or no longer matches this signed-in session.", 400);
  }

  try {
    const accessToken = await exchangeConnectionCode(provider, code, transaction.code_verifier, env);
    // The provider token is used only for this identity lookup. It is never
    // written to D1, exposed to the browser, or retained after this function.
    const identity = await fetchConnectedIdentity(provider, accessToken);
    await storeVerifiedConnection(session, provider, identity, env);
    return redirect(
      new URL(`/dashboard?connection=${provider}&status=connected`, env.PUBLIC_BASE_URL).toString(),
      [clearState]
    );
  } catch (error) {
    console.warn("MelloID connection callback failed", provider, error?.message || "unknown error");
    return redirect(
      new URL(`/dashboard?connection_error=${provider}`, env.PUBLIC_BASE_URL).toString(),
      [clearState]
    );
  }
}


async function startSteamConnection(request, env) {
  const session = await requireSession(request, env);
  if (!session) return redirect(new URL("/", env.PUBLIC_BASE_URL).toString());
  const state = randomToken();
  const stateHash = await sha256(state);
  const now = Math.floor(Date.now() / 1000);
  const callback = new URL("/auth/connections/steam/callback", env.PUBLIC_BASE_URL);
  callback.searchParams.set("state", state);
  const realm = new URL(env.PUBLIC_BASE_URL).origin + "/";
  await env.DB.prepare("DELETE FROM oauth_transactions WHERE expires_at <= ?1").bind(now).run();
  await env.DB.prepare("DELETE FROM steam_openid_nonces WHERE expires_at <= ?1").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO oauth_transactions (state_hash, provider, owner_telegram_id, session_hash, code_verifier, expires_at, created_at) VALUES (?1, 'steam', ?2, ?3, '', ?4, ?5)"
  ).bind(stateHash, session.telegramId, session.sessionHash, now + 600, now).run();

  const authorize = new URL(STEAM_OPENID_LOGIN_URL);
  authorize.searchParams.set("openid.ns", STEAM_OPENID_NAMESPACE);
  authorize.searchParams.set("openid.mode", "checkid_setup");
  authorize.searchParams.set("openid.return_to", callback.toString());
  authorize.searchParams.set("openid.realm", realm);
  authorize.searchParams.set("openid.identity", `${STEAM_OPENID_NAMESPACE}/identifier_select`);
  authorize.searchParams.set("openid.claimed_id", `${STEAM_OPENID_NAMESPACE}/identifier_select`);
  return redirect(authorize.toString(), [cookieHeader(connectionCookie("steam"), state, 600)]);
}

async function verifySteamAssertion(url, expectedReturnTo) {
  const assertion = validateSteamOpenIdResponse(
    url.searchParams,
    expectedReturnTo,
    Math.floor(Date.now() / 1000)
  );
  if (!assertion) return null;

  const form = new URLSearchParams();
  for (const [key, value] of url.searchParams.entries()) {
    if (key.startsWith("openid.") && key !== "openid.mode") form.append(key, value);
  }
  form.set("openid.mode", "check_authentication");
  const response = await fetch(assertion.opEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!response.ok) return null;
  const text = await response.text();
  if (!text.split(/\r?\n/).some((line) => line.trim() === "is_valid:true")) return null;
  return assertion;
}

async function steamPlayerSummary(steamId, env) {
  if (!env.STEAM_WEB_API_KEY) return null;
  const url = new URL("https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/");
  url.searchParams.set("key", env.STEAM_WEB_API_KEY);
  url.searchParams.set("steamids", steamId);
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const body = await response.json();
    const player = body.response?.players?.[0];
    return player?.steamid === steamId ? player : null;
  } catch {
    return null;
  }
}

async function finishSteamConnection(request, env) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const stateCookie = connectionCookie("steam");
  const cookieState = cookie(request, stateCookie);
  const clearState = expiredCookie(stateCookie);
  if (!state || !cookieState || state !== cookieState) {
    return errorPage("The Steam account-link state expired or did not match. Start the connection again.", 400);
  }
  const session = await requireSession(request, env);
  if (!session) return redirect(new URL("/", env.PUBLIC_BASE_URL).toString(), [clearState]);

  const stateHash = await sha256(state);
  const transaction = await env.DB.prepare(
    "SELECT owner_telegram_id, session_hash, expires_at FROM oauth_transactions WHERE state_hash = ?1 AND provider = 'steam'"
  ).bind(stateHash).first();
  await env.DB.prepare("DELETE FROM oauth_transactions WHERE state_hash = ?1").bind(stateHash).run();
  const now = Math.floor(Date.now() / 1000);
  if (!transaction || transaction.expires_at <= now
      || transaction.owner_telegram_id !== session.telegramId
      || transaction.session_hash !== session.sessionHash) {
    return errorPage("The Steam account-link request expired or no longer matches this signed-in session.", 400);
  }

  try {
    const callback = new URL("/auth/connections/steam/callback", env.PUBLIC_BASE_URL);
    callback.searchParams.set("state", state);
    const assertion = await verifySteamAssertion(url, callback.toString());
    if (!assertion) throw new Error("Steam OpenID assertion could not be verified.");

    const nonceHash = await sha256(assertion.responseNonce);
    await env.DB.prepare(
      "INSERT INTO steam_openid_nonces (nonce_hash, expires_at, created_at) VALUES (?1, ?2, ?3)"
    ).bind(nonceHash, now + 600, now).run();

    const summary = await steamPlayerSummary(assertion.steamId, env);
    const identity = normalizeSteamIdentity(assertion.steamId, summary);
    await storeVerifiedConnection(session, "steam", identity, env);
    return redirect(
      new URL("/dashboard?connection=steam&status=connected", env.PUBLIC_BASE_URL).toString(),
      [clearState]
    );
  } catch (error) {
    console.warn("MelloID Steam OpenID callback failed", error?.message || "unknown error");
    return redirect(
      new URL("/dashboard?connection_error=steam", env.PUBLIC_BASE_URL).toString(),
      [clearState]
    );
  }
}

async function getOwnConnections(session, env) {
  const result = await env.DB.prepare(
    "SELECT provider, provider_user_id, username, display_name, profile_url, avatar_url, verified_at, visible FROM connections WHERE owner_telegram_id = ?1 ORDER BY provider"
  ).bind(session.telegramId).all();
  return (result.results || []);
}
async function updateConnectionVisibility(request, env, session, provider) {
  if (!requireSameOrigin(request, env)) return json({ error: "Origin check failed." }, 403);
  if (!SUPPORTED_CONNECTION_PROVIDERS.has(provider)) return json({ error: "Unsupported connection provider." }, 400);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body." }, 400); }
  if (!body || typeof body.visible !== "boolean") return json({ error: "visible must be a boolean." }, 400);
  await env.DB.prepare(
    "UPDATE connections SET visible = ?1, updated_at = ?2 WHERE owner_telegram_id = ?3 AND provider = ?4"
  ).bind(body.visible ? 1 : 0, Math.floor(Date.now() / 1000), session.telegramId, provider).run();
  return json({ ok: true, visible: body.visible });
}
async function unlinkConnection(request, env, session, provider) {
  if (!requireSameOrigin(request, env)) return json({ error: "Origin check failed." }, 403);
  if (!CONNECTION_PROVIDERS[provider]) return json({ error: "Unsupported connection provider." }, 400);
  await env.DB.prepare(
    "DELETE FROM connections WHERE owner_telegram_id = ?1 AND provider = ?2"
  ).bind(session.telegramId, provider).run();
  return json({ ok: true });
}

async function getPublicProfile(slug, env) {
  if (!/^[a-z0-9-]{1,32}$/.test(slug)) return json({ error: "Profile not found." }, 404);
  const row = await env.DB.prepare(
    "SELECT owner_telegram_id, profile_json, visibility, updated_at, created_at, moderation FROM profiles WHERE slug = ?1"
  ).bind(slug).first();
  // Hidden by a MelloID admin reads exactly like a private profile.
  if (!row || row.visibility === "private" || row.moderation === "hidden") return json({ error: "Profile not found." }, 404);
  const linked = await env.DB.prepare(
    "SELECT provider, provider_user_id, username, display_name, profile_url, avatar_url, verified_at, visible FROM connections WHERE owner_telegram_id = ?1 AND visible = 1"
  ).bind(row.owner_telegram_id).all();
  const melloid = await melloidBadgesFor(env, row.owner_telegram_id, row.created_at, linked.results || []);
  const profile = publicProfileProjection(JSON.parse(row.profile_json), linked.results || [], melloid, row.created_at || null);
  if (!profile) return json({ error: "Profile not found." }, 404);
  return json({ profile, updated_at: row.updated_at }, 200, { "Cache-Control": "public, max-age=60" });
}
/**
 * Global badges for MelloGram clients: given up to 50 Telegram user ids,
 * returns the visible badges and handle of each one that has a PUBLIC
 * MelloID profile. Unlisted and private profiles are never matched, so this
 * reveals nothing a public profile page does not already show.
 */
export function parseBadgeIds(raw) {
  const ids = [...new Set(String(raw || "").split(",").map((v) => v.trim()).filter((v) => /^[1-9][0-9]{0,15}$/.test(v)))];
  return ids.slice(0, 50);
}
async function getBadges(url, env) {
  const ids = parseBadgeIds(url.searchParams.get("ids"));
  if (!ids.length) return json({ users: {} }, 200, { "Cache-Control": "public, max-age=300" });
  const placeholders = ids.map((_, i) => `?${i + 1}`).join(",");
  const rows = await env.DB.prepare(
    `SELECT owner_telegram_id, slug, profile_json, created_at FROM profiles WHERE visibility = 'public' AND owner_telegram_id IN (${placeholders})`
  ).bind(...ids).all();
  const users = {};
  for (const row of rows.results || []) {
    let profile;
    try { profile = JSON.parse(row.profile_json); } catch { continue; }
    const linked = await env.DB.prepare("SELECT provider, visible FROM connections WHERE owner_telegram_id = ?1 AND visible = 1").bind(row.owner_telegram_id).all();
    const melloid = await melloidBadgesFor(env, row.owner_telegram_id, row.created_at, linked.results || []);
    const badges = [...melloid, ...(profile.badges || []).filter((b) => b && b.visible)].slice(0, 6)
      .map((b) => ({ title: String(b.title || "").slice(0, 48), description: String(b.description || "").slice(0, 160) }));
    users[row.owner_telegram_id] = { slug: row.slug, badges };
  }
  return json({ users }, 200, { "Cache-Control": "public, max-age=300" });
}
/** MelloID-issued badges for one person: stored grants plus automatic ones. */
async function melloidBadgesFor(env, telegramId, createdAt, connections) {
  const issued = await env.DB.prepare(
    "SELECT badge_key, title, description, issued_at FROM issued_badges WHERE owner_telegram_id = ?1 ORDER BY issued_at"
  ).bind(String(telegramId)).all();
  return serverBadges(automaticBadges({ createdAt, connections }), issued.results || []);
}

/** Everything MelloID holds about the signed-in person, as one JSON file. */
async function exportMyData(session, env) {
  const id = session.telegramId;
  const profile = await env.DB.prepare("SELECT slug, visibility, profile_json, created_at, updated_at FROM profiles WHERE owner_telegram_id = ?1").bind(id).first();
  const connections = await env.DB.prepare("SELECT provider, provider_user_id, username, display_name, profile_url, avatar_url, verified_at, visible FROM connections WHERE owner_telegram_id = ?1").bind(id).all();
  const badges = await env.DB.prepare("SELECT badge_key, title, description, issued_by, issued_at FROM issued_badges WHERE owner_telegram_id = ?1").bind(id).all();
  const sessions = await env.DB.prepare("SELECT created_at, expires_at FROM sessions WHERE owner_telegram_id = ?1 ORDER BY created_at").bind(id).all();
  const roles = await env.DB.prepare("SELECT slug, role, granted_at FROM community_roles WHERE telegram_id = ?1").bind(id).all();
  const reports = await env.DB.prepare("SELECT slug, reason, detail, status, created_at FROM community_reports WHERE reporter_telegram_id = ?1").bind(id).all();
  const profileReports = await env.DB.prepare("SELECT slug, reason, detail, status, created_at FROM profile_reports WHERE reporter_telegram_id = ?1").bind(String(id)).all();
  return json({
    exported_at: new Date().toISOString(),
    telegram_id: id,
    profile: profile ? { slug: profile.slug, visibility: profile.visibility, created_at: profile.created_at, updated_at: profile.updated_at, data: JSON.parse(profile.profile_json) } : null,
    verified_connections: connections.results || [],
    melloid_badges: badges.results || [],
    community_roles: roles.results || [],
    community_reports_filed: reports.results || [],
    profile_reports_filed: profileReports.results || [],
    // Session secrets are never stored in clear and are not exported.
    sessions: (sessions.results || []).map((s) => ({ created_at: new Date(s.created_at * 1000).toISOString(), expires_at: new Date(s.expires_at * 1000).toISOString() })),
  }, 200, { "Content-Disposition": "attachment; filename=\"melloid-export.json\"", "Cache-Control": "no-store" });
}

/** Admin: grant (PUT) or revoke (DELETE) a badge for the profile with `slug`. */
async function adminBadge(request, env, session, slug, method) {
  if (!requireSameOrigin(request, env)) return json({ error: "Origin check failed." }, 403);
  if (!isAdmin(env, session.telegramId)) return json({ error: "Only MelloID admins can do that." }, 403);
  const row = await env.DB.prepare("SELECT owner_telegram_id FROM profiles WHERE slug = ?1").bind(slug).first();
  if (!row) return json({ error: "Profile not found." }, 404);
  if (method === "DELETE") {
    let key = new URL(request.url).searchParams.get("key");
    if (!key) { try { key = (await request.json())?.key; } catch { key = null; } }
    if (!/^[a-z0-9-]{1,32}$/.test(String(key || ""))) return json({ error: "Name the badge key to revoke." }, 400);
    await env.DB.prepare("DELETE FROM issued_badges WHERE owner_telegram_id = ?1 AND badge_key = ?2").bind(row.owner_telegram_id, key).run();
    await audit(env, session.telegramId, "badge.revoke", slug, key);
    return json({ ok: true });
  }
  let body;
  try { body = await request.json(); } catch { return json({ error: "Send a JSON body." }, 400); }
  let badge;
  try { badge = validateGrant(body); } catch (error) { return json({ error: error.message }, 400); }
  await env.DB.prepare(
    "INSERT INTO issued_badges (owner_telegram_id, badge_key, title, description, issued_by, issued_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(owner_telegram_id, badge_key) DO UPDATE SET title = excluded.title, description = excluded.description, issued_by = excluded.issued_by, issued_at = excluded.issued_at"
  ).bind(row.owner_telegram_id, badge.key, badge.title, badge.description, String(session.telegramId), Math.floor(Date.now() / 1000)).run();
  await audit(env, session.telegramId, "badge.grant", slug, badge.key);
  return json({ ok: true, badge });
}

async function staticAsset(path, request, env) {
  return env.ASSETS.fetch(new Request(new URL(path, request.url), request));
}

const communities = communityRoutes({ json, requireSameOrigin, requireSession, isAdmin, audit });
const adminApi = adminRoutes({ json, requireSameOrigin, requireSession, isAdmin });

// ---- rate limits -----------------------------------------------------------------
// Per client address, using the Workers rate-limit bindings in wrangler.toml.
// Sign-in and writes get tighter limits than reads. Without the bindings
// (tests, a bare local run) nothing is limited.
export function rateLimitClass(method, path) {
  if (path.startsWith("/auth/") || path === "/login") return "AUTH_LIMIT";
  if (!path.startsWith("/api/")) return null;
  return method === "GET" || method === "HEAD" ? "READ_LIMIT" : "WRITE_LIMIT";
}

export async function rateLimit(request, env) {
  const cls = rateLimitClass(request.method, new URL(request.url).pathname);
  const limiter = cls && env?.[cls];
  if (!limiter?.limit) return null;
  const who = request.headers.get("CF-Connecting-IP") || "local";
  const { success } = await limiter.limit({ key: `${cls}:${who}` });
  return success ? null : json({ error: "Too many requests. Wait a minute and try again." }, 429, { "Retry-After": "60" });
}

const router = {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      // HTTPS only (local development excepted): redirect reads, refuse writes.
      if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
        if (request.method !== "GET" && request.method !== "HEAD") return setSecurityHeaders(json({ error: "HTTPS is required." }, 403));
        url.protocol = "https:";
        return setSecurityHeaders(new Response(null, { status: 308, headers: { Location: url.toString() } }));
      }
      // Telegram sign-in: OpenID Connect when its client is configured,
      // otherwise the Login Widget; a clear 503 when neither is.
      if (path === "/login" && request.method === "GET") {
        if (!widgetConfigured(env)) return setSecurityHeaders(json({ error: "Telegram sign-in is not configured on this MelloID server yet." }, 503));
        return setSecurityHeaders(widgetLoginPage(env));
      }
      const widgetCallback = path.match(/^\/auth\/telegram\/widget(?:\/([^/]+))?$/);
      if (widgetCallback && request.method === "GET") {
        if (!widgetConfigured(env)) return setSecurityHeaders(json({ error: "Telegram sign-in is not configured on this MelloID server yet." }, 503));
        const response = await finishWidgetLogin(request, env, widgetCallback[1]);
        response.headers.set("Referrer-Policy", "no-referrer");
        return setSecurityHeaders(response);
      }
      if (path.startsWith("/auth/telegram/") && !oidcConfigured(env)) {
        if (path === "/auth/telegram/start" && widgetConfigured(env)) return setSecurityHeaders(redirect(new URL("/login", env.PUBLIC_BASE_URL).toString(), []));
        return setSecurityHeaders(json({ error: "Telegram sign-in is not configured on this MelloID server yet." }, 503));
      }
      if (path === "/auth/telegram/start" && request.method === "GET") return setSecurityHeaders(await startTelegramLogin(request, env));
      if (path === "/auth/telegram/callback" && request.method === "GET") return setSecurityHeaders(await finishTelegramLogin(request, env));
      const connectionStart = path.match(/^\/auth\/connections\/(github|discord|steam)\/start$/);
      if (connectionStart && request.method === "GET") {
        const provider = connectionStart[1];
        return setSecurityHeaders(await (provider === "steam"
          ? startSteamConnection(request, env) : startConnection(request, env, provider)));
      }
      const connectionCallback = path.match(/^\/auth\/connections\/(github|discord|steam)\/callback$/);
      if (connectionCallback && request.method === "GET") {
        const provider = connectionCallback[1];
        return setSecurityHeaders(await (provider === "steam"
          ? finishSteamConnection(request, env) : finishConnection(request, env, provider)));
      }
      if (path === "/auth/logout" && request.method === "POST") return setSecurityHeaders(await logout(request, env));
      if (path === "/api/v1/me/connections" && request.method === "GET") {
        const session = await requireSession(request, env);
        if (!session) return json({ error: "Sign in with Telegram first." }, 401);
        return setSecurityHeaders(json({ connections: await getOwnConnections(session, env) }));
      }
      const connectionVisibility = path.match(/^\/api\/v1\/me\/connections\/(github|discord|steam)$/);
      if (connectionVisibility && request.method === "PUT") {
        const session = await requireSession(request, env);
        if (!session) return json({ error: "Sign in with Telegram first." }, 401);
        return setSecurityHeaders(await updateConnectionVisibility(request, env, session, connectionVisibility[1]));
      }
      if (connectionVisibility && request.method === "DELETE") {
        const session = await requireSession(request, env);
        if (!session) return json({ error: "Sign in with Telegram first." }, 401);
        return setSecurityHeaders(await unlinkConnection(request, env, session, connectionVisibility[1]));
      }
      if (path.startsWith("/api/v1/admin/") || /^\/api\/v1\/profiles\/[^/]+\/reports$/.test(path)) {
        const response = await adminApi(request, env, url, path);
        if (response) return setSecurityHeaders(response);
      }
      if (path.startsWith("/api/v1/communities") || path.startsWith("/api/v1/me/communities") || path.startsWith("/api/v1/admin/communities")) {
        const response = await communities(request, env, url, path);
        if (response) return setSecurityHeaders(response);
      }
      if ((path === "/communities" || path === "/communities/") && request.method === "GET") return setSecurityHeaders(await staticAsset("/communities.html", request, env));
      if (/^\/c\/[a-z0-9-]{3,32}\/?$/.test(path) && request.method === "GET") return setSecurityHeaders(await staticAsset("/community.html", request, env));
      if (path === "/api/v1/me" && request.method === "GET") return setSecurityHeaders(await getMe(request, env));
      if (path === "/api/v1/me/profile" && request.method === "GET") return setSecurityHeaders(await getOwnProfile(request, env));
      if (path === "/api/v1/me/profile" && request.method === "PUT") return setSecurityHeaders(await saveOwnProfile(request, env));
      if (path === "/api/v1/me/profile" && request.method === "DELETE") {
        if (!requireSameOrigin(request, env)) return json({ error: "Origin check failed." }, 403);
        const session = await requireSession(request, env);
        if (!session) return json({ error: "Sign in with Telegram first." }, 401);
        await env.DB.prepare("DELETE FROM profiles WHERE owner_telegram_id = ?1").bind(session.telegramId).run();
        await env.DB.prepare("DELETE FROM connections WHERE owner_telegram_id = ?1").bind(session.telegramId).run();
        await env.DB.prepare("DELETE FROM oauth_transactions WHERE owner_telegram_id = ?1").bind(session.telegramId).run();
        await env.DB.prepare("DELETE FROM issued_badges WHERE owner_telegram_id = ?1").bind(session.telegramId).run();
        // Communities they own go with them; roles elsewhere are dropped.
        const owned = await env.DB.prepare("SELECT slug FROM communities WHERE owner_telegram_id = ?1").bind(session.telegramId).all();
        for (const c of owned.results || []) await deleteCommunity(env, c.slug);
        await env.DB.prepare("DELETE FROM community_roles WHERE telegram_id = ?1").bind(session.telegramId).run();
        await env.DB.prepare("DELETE FROM profile_reports WHERE reporter_telegram_id = ?1").bind(String(session.telegramId)).run();
        return setSecurityHeaders(json({ ok: true }));
      }
      if (path === "/api/v1/me/export" && request.method === "GET") {
        const session = await requireSession(request, env);
        if (!session) return json({ error: "Sign in with Telegram first." }, 401);
        return setSecurityHeaders(await exportMyData(session, env));
      }
      const grant = path.match(/^\/api\/v1\/admin\/profiles\/([a-z0-9-]{1,32})\/badges$/);
      if (grant && (request.method === "PUT" || request.method === "DELETE")) {
        const session = await requireSession(request, env);
        if (!session) return json({ error: "Sign in with Telegram first." }, 401);
        return setSecurityHeaders(await adminBadge(request, env, session, grant[1], request.method));
      }
      if (path === "/api/v1/badges" && request.method === "GET") return setSecurityHeaders(await getBadges(url, env));
      if (path.startsWith("/api/v1/profiles/") && request.method === "GET") {
        const slug = decodeURIComponent(path.slice("/api/v1/profiles/".length));
        return setSecurityHeaders(await getPublicProfile(slug, env));
      }
      if (path.startsWith("/@/") && request.method === "GET") return setSecurityHeaders(await staticAsset("/profile.html", request, env));
      if (path === "/dashboard" || path === "/dashboard/") return setSecurityHeaders(await staticAsset("/dashboard.html", request, env));
      // The asset layer serves files by their exact path (html_handling = none),
      // so the home page is named explicitly instead of relying on extension
      // mapping that would rewrite it.
      if (path === "/" || path === "/index.html") return setSecurityHeaders(await staticAsset("/index.html", request, env));
      // An API path nothing above answered: a structured error, not a page.
      if (path.startsWith("/api/")) return setSecurityHeaders(json({ error: "No such API route, or that method is not supported here." }, 404));
      return setSecurityHeaders(await env.ASSETS.fetch(request));
    } catch (error) {
      console.error("MelloID Worker error", error);
      return setSecurityHeaders(json({ error: "The MelloID service encountered an internal error." }, 500));
    }
  },
};

export default {
  async fetch(request, env, ctx) {
    try {
      const limited = await rateLimit(request, env);
      if (limited) return setSecurityHeaders(limited);
    } catch (error) {
      // A limiter outage must not take the service down with it.
      console.error("MelloID rate limiter error", error);
    }
    // Every response gets the security headers, including early returns.
    return setSecurityHeaders(await router.fetch(request, env, ctx));
  },
};
