"use strict";
document.addEventListener("DOMContentLoaded", async () => {
  const hero = document.querySelector(".tg-hero-id, .hero");
  const params = new URLSearchParams(location.search);
  if (params.has("error")) {
    const p = document.createElement("p");
    p.className = "result error";
    p.textContent = "Telegram sign-in could not be completed. Please try again.";
    hero?.append(p);
  }
  // Already signed in: send people to their dashboard instead of a new login.
  const cta = document.querySelector(".tg-cta");
  if (!cta) return;
  try {
    const response = await fetch("/api/v1/me", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return;
    const me = await response.json();
    cta.href = "/dashboard";
    cta.textContent = me.name ? `Open your dashboard, ${me.name.split(" ")[0]}` : "Open your dashboard";
  } catch { /* stay on Continue with Telegram */ }
});
