// Asks /api/status whether this deployment offers Telegram sign-in and shows
// or hides the sign-in panel accordingly. No storage: the page re-fetches on
// load and whenever the tab becomes visible, so it never acts on a stale
// answer. The full capability list stays available at /api/status.
import { setLoginAvailability } from "./signin.js";

let refreshId = 0;
async function refresh() {
  const id = ++refreshId;
  try {
    const response = await fetch("/api/status", {
      headers: { Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error("Status unavailable");
    const data = await response.json();
    if (id === refreshId) setLoginAvailability(data.telegramBeta === true);
  } catch {
    if (id === refreshId) setLoginAvailability(false, true);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});

refresh();
