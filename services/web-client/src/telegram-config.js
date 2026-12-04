// The Telegram application the browser client signs in with.
//
// The API ID comes from `config/telegram-app.json`, the file the desktop app
// also compiles in (crates/mellogram-core/src/settings.rs). The API hash is
// never committed: the deployment sets it as the Worker secret
// `TELEGRAM_API_HASH` (and may set `TELEGRAM_API_ID` with it). These are client
// application identifiers, not an account credential: a user's login code,
// password and session key never pass through this API.
import app from "../../../config/telegram-app.json" with { type: "json" };

const SHARED_API_ID = Number(app.api_id);
const validId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;

// Values that turn browser sign-in off for a deployment.
const OFF = new Set(["false", "0", "off", "no"]);

/**
 * Resolves the application credentials the page should use.
 *
 * Browser sign-in is on once the deployment has the `TELEGRAM_API_HASH` secret.
 * With only the hash set, the shared API ID is used; `TELEGRAM_API_ID` points
 * it at another registered application. `TELEGRAM_WEB_BETA=false` turns it
 * off. A missing or malformed value disables sign-in rather than guessing.
 */
export function telegramConfig(env = {}) {
  if (OFF.has(String(env.TELEGRAM_WEB_BETA ?? "").trim().toLowerCase())) return null;

  const id = String(env.TELEGRAM_API_ID ?? "").trim();
  const hash = String(env.TELEGRAM_API_HASH ?? "").trim();
  if (!/^[a-f\d]{32}$/i.test(hash)) return null;
  if (!id) return validId(SHARED_API_ID) ? { apiId: SHARED_API_ID, apiHash: hash } : null;

  const apiId = Number(id);
  if (!/^[1-9]\d*$/.test(id) || !validId(apiId)) return null;
  return { apiId, apiHash: hash };
}
