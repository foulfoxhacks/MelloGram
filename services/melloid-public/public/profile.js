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
  } catch (error) {
    status.textContent = error.message;
  }
}
load();
