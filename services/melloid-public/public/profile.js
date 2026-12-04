"use strict";

const root = document.getElementById("profile-root");
const status = document.getElementById("profile-status");
function render(profile) {
  root.replaceChildren(window.MelloIDCard.renderCard(profile));
  root.hidden = false;
  status.hidden = true;
  document.title = `${profile.display_name} (@${profile.slug}) · MelloID`;
}
async function load() {
  const slug = location.pathname.split("/").filter(Boolean).at(-1) || "";
  if (!/^[a-z0-9-]{1,32}$/.test(slug)) {
    status.textContent = "This MelloID profile was not found.";
    return;
  }
  try {
    const response = await fetch("/api/v1/profiles/" + encodeURIComponent(slug));
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "Profile not found.");
    render(body.profile);
    root.after(await reportBox(slug));
  } catch (error) {
    status.textContent = error.message;
  }
}
load();

// "Report this profile" for signed-in visitors. Reports reach MelloID admins
// without the reporter's name.
async function reportBox(slug) {
  const make = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const me = await fetch("/api/v1/me", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const box = make("details", { className: "profile-report" }, make("summary", { textContent: "Report this profile" }));
  if (!me) {
    const p = make("p", { className: "muted" }, "Sign in to report it. ");
    p.append(make("a", { href: "/auth/telegram/start", textContent: "Sign in" }));
    box.append(p);
    return box;
  }
  if (me.profile?.slug === slug) return document.createDocumentFragment();
  const reason = make("select", { "ariaLabel": "Reason" }, ...[["spam", "Spam"], ["scam", "Scam or fraud"], ["impersonation", "Impersonation"], ["abuse", "Harassment or abuse"], ["illegal", "Illegal content"], ["other", "Something else"]].map(([v, t]) => make("option", { value: v, textContent: t })));
  reason.setAttribute("aria-label", "Reason");
  const detail = make("textarea", { rows: 3, maxLength: 500, placeholder: "What's wrong? (optional)" });
  detail.setAttribute("aria-label", "Details");
  const out = make("p", { className: "muted" });
  out.setAttribute("role", "status");
  const send = make("button", { type: "button", className: "button danger", textContent: "Send report" });
  send.addEventListener("click", async () => {
    send.disabled = true;
    const res = await fetch(`/api/v1/profiles/${encodeURIComponent(slug)}/reports`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: reason.value, detail: detail.value }) });
    const b = await res.json().catch(() => ({}));
    out.textContent = res.ok ? "Thanks — your report was sent to MelloID." : b.error || "The report could not be sent.";
    send.disabled = res.ok;
  });
  box.append(make("p", { className: "muted", textContent: "Reports go to MelloID's admins without your name." }), reason, detail, send, out);
  return box;
}
