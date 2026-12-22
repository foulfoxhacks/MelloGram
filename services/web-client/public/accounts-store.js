// Several Telegram accounts in one browser. Each account has its own IndexedDB
// database (its authorization key and peer cache, owned by mtcute); this
// registry only remembers which databases exist, a display name for the
// switcher and which one is active. It never holds a key, a code or a phone
// number. Storage is injected (localStorage in the page, a Map in tests).

export const PRIMARY_DB = "mellogram-web";
export const REGISTRY_KEY = "mellogram-web-accounts";
export const MAX_ACCOUNTS = 6;
const DB = /^mellogram-web(?:-[a-z0-9]{4,16})?$/;

export const validDb = (db) => typeof db === "string" && DB.test(db);

const clean = (entry) => (validDb(entry?.db) ? {
  db: entry.db,
  name: typeof entry.name === "string" ? entry.name.slice(0, 80) : "",
  username: typeof entry.username === "string" && /^\w{1,32}$/.test(entry.username) ? entry.username : "",
} : null);

/** The registry, repaired: unknown names dropped, the primary account always present. */
export function readAccounts(storage) {
  let parsed = null;
  try { parsed = JSON.parse(storage?.getItem(REGISTRY_KEY) || "null"); } catch { parsed = null; }
  const seen = new Set();
  const list = [];
  for (const entry of Array.isArray(parsed?.list) ? parsed.list : []) {
    const ok = clean(entry);
    if (ok && !seen.has(ok.db) && list.length < MAX_ACCOUNTS) { seen.add(ok.db); list.push(ok); }
  }
  if (!seen.has(PRIMARY_DB)) list.unshift({ db: PRIMARY_DB, name: "", username: "" });
  if (list.length > MAX_ACCOUNTS) list.length = MAX_ACCOUNTS;
  const active = list.some((a) => a.db === parsed?.active) ? parsed.active : list[0].db;
  return { active, list };
}

export function writeAccounts(storage, state) {
  storage?.setItem(REGISTRY_KEY, JSON.stringify({ active: state.active, list: state.list.map(clean).filter(Boolean) }));
  return state;
}

/** Reserves a database for a new account and makes it active. */
export function addAccount(state, suffix) {
  if (state.list.length >= MAX_ACCOUNTS) throw new Error(`Up to ${MAX_ACCOUNTS} accounts can be added in one browser.`);
  const db = `${PRIMARY_DB}-${String(suffix).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16)}`;
  if (!validDb(db) || db === PRIMARY_DB || state.list.some((a) => a.db === db)) throw new Error("Could not reserve storage for another account.");
  return { active: db, list: [...state.list, { db, name: "", username: "" }] };
}

/** Records who is signed in to a database, for the switcher. */
export function rememberUser(state, db, user) {
  const name = String(user?.displayName || [user?.firstName, user?.lastName].filter(Boolean).join(" ") || "").slice(0, 80);
  const username = typeof user?.username === "string" ? user.username : "";
  return { ...state, list: state.list.map((a) => (a.db === db ? clean({ db, name, username }) : a)) };
}

export function switchTo(state, db) {
  if (!state.list.some((a) => a.db === db)) throw new Error("No such account in this browser.");
  return { ...state, active: db };
}

/**
 * Drops an account after sign-out or "forget". The primary database is never
 * removed from the list (it is the default sign-in slot), only blanked.
 */
export function removeAccount(state, db) {
  const list = db === PRIMARY_DB
    ? state.list.map((a) => (a.db === PRIMARY_DB ? { db, name: "", username: "" } : a))
    : state.list.filter((a) => a.db !== db);
  const signedIn = list.find((a) => a.db !== db && a.name);
  const active = state.active === db ? (signedIn?.db || PRIMARY_DB) : state.active;
  return { active, list };
}

/** Accounts other than the active one that have signed in, for the switcher. */
export const others = (state) => state.list.filter((a) => a.db !== state.active && a.name);
