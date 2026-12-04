"use strict";

// MelloID dashboard: sign-in gate, profile editor with live preview, publish /
// delete / import / export, and verified account connections.

const byId = (id) => document.getElementById(id);
const form = byId("editor");
const ACCENTS = ["#8c6cf7", "#5b8ef0", "#51bfef", "#35bdb1", "#3ecf6e", "#f2b84b", "#f07a5b", "#e45c9b", "#d97cf2"];
const MAX_LINKS = 8;

let profile = null;     // the working copy (schema_version 1)
let published = null;   // { public_url, updated_at, visibility } once hosted
let dirty = false;

// ---- helpers ------------------------------------------------------------------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.filter((child) => child != null));
  return node;
}

function showMessage(message, kind = "ok") {
  const banner = byId("result");
  banner.textContent = message;
  banner.dataset.kind = kind;
  banner.hidden = !message;
}

async function request(url, options = {}) {
  const response = await fetch(url, { credentials: "same-origin", ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return body;
}

const slugFrom = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
const initialsOf = (name) => String(name || "M").trim().split(/\s+/).slice(0, 2).map((w) => [...w][0] || "").join("").toUpperCase() || "M";

function newProfile(me) {
  return {
    schema_version: 1,
    slug: slugFrom(me.username) || `user-${String(me.telegram_id).slice(-6)}`,
    display_name: me.name || me.username || "MelloGram user",
    headline: "",
    visibility: "public",
    profile_theme: "aurora",
    avatar_frame: "glow",
    profile_effect: "none",
    accent_color: ACCENTS[0],
    avatar_url: me.photo_url || null,
    banner_url: null,
    bio_sections: [{ heading: "About", body: "", visible: true }],
    connections: [],
    badges: [],
    widgets: [],
    show_presence: false,
  };
}

// ---- editor <-> profile -------------------------------------------------------

function aboutSection() {
  if (!Array.isArray(profile.bio_sections)) profile.bio_sections = [];
  let about = profile.bio_sections[0];
  if (!about) {
    about = { heading: "About", body: "", visible: true };
    profile.bio_sections.unshift(about);
  }
  return about;
}

const linkWidgets = () => (profile.widgets || []).filter((w) => w.kind === "custom_link");

function ensureOption(select, value) {
  if (value && ![...select.options].some((o) => o.value === value)) select.append(el("option", { value, text: value }));
}

function fillForm() {
  const f = form.elements;
  f.display_name.value = profile.display_name || "";
  f.slug.value = profile.slug || "";
  f.headline.value = profile.headline || "";
  f.pronouns.value = profile.pronouns || "";
  f.about.value = aboutSection().body || "";
  f.about_visible.checked = aboutSection().visible !== false;
  for (const name of ["profile_theme", "avatar_frame", "profile_effect"]) {
    ensureOption(f[name], profile[name]);
    f[name].value = profile[name];
  }
  f.avatar_url.value = profile.avatar_url || "";
  f.banner_url.value = profile.banner_url || "";
  for (const radio of form.querySelectorAll('input[name="visibility"]')) radio.checked = radio.value === profile.visibility;
  renderSwatches();
  renderLinks();
}

function readForm() {
  const f = form.elements;
  profile.display_name = f.display_name.value;
  profile.slug = f.slug.value.trim().toLowerCase();
  profile.headline = f.headline.value;
  profile.pronouns = f.pronouns.value.trim() || null;
  aboutSection().body = f.about.value;
  // Its own checkbox: an imported private section must never turn public
  // just because the user edited something else.
  aboutSection().visible = f.about_visible.checked;
  profile.profile_theme = f.profile_theme.value;
  profile.avatar_frame = f.avatar_frame.value;
  profile.profile_effect = f.profile_effect.value;
  profile.avatar_url = f.avatar_url.value.trim() || null;
  profile.banner_url = f.banner_url.value.trim() || null;
  profile.visibility = form.querySelector('input[name="visibility"]:checked')?.value || "public";
  // Links: each row edits only the title and address of the widget it came
  // from (ids, position, enabled, items and other config are kept); rows added
  // here become new enabled custom_link widgets.
  const others = (profile.widgets || []).filter((w) => w.kind !== "custom_link");
  let nextPosition = Math.max(-1, ...(profile.widgets || []).map((w) => Number(w.position) || 0)) + 1;
  const links = [];
  for (const row of byId("links").querySelectorAll(".dash-link")) {
    const title = row.querySelector("[data-field=title]").value.trim();
    const url = row.querySelector("[data-field=url]").value.trim();
    const original = row.linkWidget;
    if (!original && !title && !url) continue;
    const widget = original
      ? { ...original, config: { ...(original.config || {}) } }
      : { id: `link-${crypto.randomUUID()}`, kind: "custom_link", enabled: true, position: nextPosition++, config: {} };
    widget.title = title || original?.title || "Link";
    if (url) widget.config.url = url;
    else delete widget.config.url;
    links.push(widget);
  }
  profile.widgets = [...others, ...links];
}

function renderSwatches() {
  const box = byId("swatches");
  const current = (profile.accent_color || "").toLowerCase();
  const values = ACCENTS.includes(current) || !current ? ACCENTS : [...ACCENTS, current];
  box.replaceChildren(...values.map((color) => {
    const button = el("button", {
      type: "button", class: "dash-swatch", role: "radio", "aria-checked": String(color === current),
      "aria-label": `Accent ${color}`, title: color,
      onclick: () => { profile.accent_color = color; renderSwatches(); changed(); },
    });
    button.style.setProperty("--swatch", color);
    return button;
  }), el("label", { class: "dash-swatch-custom", title: "Custom colour" },
    el("span", { text: "Custom" }),
    Object.assign(el("input", { type: "color", "aria-label": "Custom accent colour" }), {
      value: /^#[0-9a-f]{6}$/i.test(current) ? current : "#8c6cf7",
      oninput: (e) => { profile.accent_color = e.target.value; changed(); },
      onchange: () => renderSwatches(),
    })));
}

function renderLinks() {
  const box = byId("links");
  box.replaceChildren(...linkWidgets().map((w) => Object.assign(linkRow(w.title, w.config?.url || ""), { linkWidget: w })));
  updateLinksUi();
}

function linkRow(title = "", url = "") {
  const row = el("div", { class: "dash-link" },
    el("input", { "data-field": "title", maxlength: "48", placeholder: "Label", "aria-label": "Link label" }),
    el("input", { "data-field": "url", type: "url", placeholder: "https://…", "aria-label": "Link address" }),
    el("button", { type: "button", class: "button small danger", "aria-label": "Remove link", text: "Remove",
      onclick: () => { row.remove(); updateLinksUi(); changed(); } }));
  row.querySelector("[data-field=title]").value = title;
  row.querySelector("[data-field=url]").value = url;
  return row;
}

function updateLinksUi() {
  const count = byId("links").children.length;
  byId("links-empty").hidden = count > 0;
  byId("add-link").disabled = count >= MAX_LINKS;
}

// ---- validation + preview -------------------------------------------------------

function problems() {
  const out = [];
  if (!profile.display_name.trim()) out.push("Add a display name.");
  if (!/^[a-z0-9-]{1,32}$/.test(profile.slug)) out.push("The handle can use lowercase letters, numbers and hyphens (up to 32).");
  for (const [field, label] of [["avatar_url", "Avatar"], ["banner_url", "Banner"]]) {
    if (profile[field] && !window.MelloIDCard.safeUrl(profile[field])) out.push(`${label} URL must start with https:// or http://.`);
  }
  for (const row of byId("links").querySelectorAll(".dash-link")) {
    const title = row.querySelector("[data-field=title]").value.trim();
    const url = row.querySelector("[data-field=url]").value.trim();
    // A widget imported without an address (e.g. a list) is valid as it is;
    // a link added here needs one, and any address given must be a web URL.
    if (url ? !window.MelloIDCard.safeUrl(url) : (!row.linkWidget && title)) {
      out.push(`The link “${title || "Link"}” needs a full https:// address.`);
    }
  }
  return out;
}

function renderPreview() {
  const preview = byId("preview");
  const shown = structuredClone(profile);
  shown.bio_sections = (shown.bio_sections || []).filter((s) => s.visible && s.body);
  shown.widgets = (shown.widgets || []).filter((w) => w.enabled).sort((a, b) => a.position - b.position);
  shown.connections = (shown.connections || []).filter((c) => c.visible);
  shown.badges = (shown.badges || []).filter((b) => b.visible);
  shown.display_name = shown.display_name || "Your name";
  shown.slug = shown.slug || "handle";
  preview.replaceChildren(window.MelloIDCard.renderCard(shown));
  byId("slug-url").textContent = `Your page: ${location.origin}/@/${profile.slug || "handle"}`;
  byId("preview-note").textContent = profile.visibility === "private" ? "Private — only you can see this" : "Updates as you type";
}

function updateState() {
  const pill = byId("publish-state");
  if (!published) { pill.textContent = dirty ? "Draft" : "Not published"; pill.dataset.state = "draft"; }
  else if (dirty) { pill.textContent = "Unpublished changes"; pill.dataset.state = "changed"; }
  else { pill.textContent = published.visibility === "private" ? "Saved · private" : "Live"; pill.dataset.state = "live"; }
  byId("delete").disabled = !published;
  byId("download-data").disabled = !published;
  const view = byId("view-public");
  view.hidden = !published || published.visibility === "private";
  if (published) view.href = published.public_url;
  byId("publish").textContent = published ? "Save & publish" : "Publish profile";
}

function changed() {
  readForm();
  dirty = true;
  renderPreview();
  updateState();
}

// ---- actions ------------------------------------------------------------------------

async function publish(event) {
  event.preventDefault();
  readForm();
  const issues = problems();
  if (issues.length) return showMessage(issues.join(" "), "error");
  const button = byId("publish");
  button.disabled = true;
  try {
    const result = await request("/api/v1/me/profile", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(profile),
    });
    published = { public_url: result.public_url, updated_at: result.updated_at, visibility: profile.visibility };
    dirty = false;
    showMessage(profile.visibility === "private"
      ? "Saved. Your profile is private, so nobody else can view it."
      : `Published! Your profile is live at ${result.public_url}`);
  } catch (error) {
    showMessage(error.message, "error");
  } finally {
    button.disabled = false;
    updateState();
  }
}

async function removeProfile() {
  if (!confirm("Remove your hosted MelloID profile and its verified connections? Your local MelloGram profile is not affected.")) return;
  byId("delete").disabled = true;
  byId("download-data").disabled = true;
  try {
    await request("/api/v1/me/profile", { method: "DELETE" });
    published = null;
    dirty = true;
    showMessage("Your hosted profile was removed. The editor keeps a draft until you leave this page.");
    await loadConnections();
  } catch (error) {
    showMessage(error.message, "error");
  } finally {
    updateState();
  }
}

function exportJson() {
  readForm();
  const blob = new Blob([JSON.stringify(profile, null, 2)], { type: "application/json" });
  const link = el("a", { href: URL.createObjectURL(blob), download: `melloid-${profile.slug || "profile"}.json` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function downloadData() {
  const button = byId("download-data");
  button.disabled = true;
  try {
    const response = await fetch("/api/v1/me/export", { credentials: "same-origin" });
    if (!response.ok) throw new Error("Could not download your data.");
    const blob = await response.blob();
    const link = el("a", { href: URL.createObjectURL(blob), download: "melloid-data.json" });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (error) {
    alert(error.message);
  } finally {
    button.disabled = false;
  }
}

async function importJson(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  if (file.size > 256 * 1024) return showMessage("Profile JSON must be 256 KiB or smaller.", "error");
  try {
    const parsed = JSON.parse(await file.text());
    if (!parsed || parsed.schema_version !== 1) throw new Error("This is not a MelloID profile export (schema version 1).");
    profile = { ...newProfile({ telegram_id: "0" }), ...parsed };
    fillForm();
    changed();
    showMessage(`Imported ${file.name}. Review the preview, then publish.`);
  } catch (error) {
    showMessage(`Could not import this file: ${error.message}`, "error");
  }
}

// ---- connections ----------------------------------------------------------------------

const PROVIDERS = [["github", "GitHub"], ["discord", "Discord"], ["steam", "Steam"]];

async function loadConnections() {
  const list = byId("connections-list");
  try {
    const { connections = [] } = await request("/api/v1/me/connections");
    list.replaceChildren(...PROVIDERS.map(([provider, label]) => {
      const record = connections.find((item) => item.provider === provider);
      const card = el("article", { class: `dash-connection${record ? " linked" : ""}` },
        el("span", { class: `dash-provider dash-provider-${provider}`, "aria-hidden": "true", text: label[0] }),
        el("div", { class: "dash-connection-main" },
          el("strong", { text: label }),
          el("small", { text: record
            ? `${record.display_name || record.username} · verified ${new Date(record.verified_at).toLocaleDateString()}${record.visible ? "" : " · hidden"}`
            : "Not connected" })));
      const actions = el("div", { class: "dash-connection-actions" });
      if (record) {
        actions.append(
          el("button", { type: "button", class: "button small", text: record.visible ? "Hide" : "Show",
            onclick: (e) => connectionAction(e.target, `/api/v1/me/connections/${provider}`, {
              method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ visible: !record.visible }),
            }, `${label} visibility updated.`) }),
          el("button", { type: "button", class: "button small danger", text: "Disconnect",
            onclick: (e) => confirm(`Disconnect your ${label} account from MelloID?`)
              && connectionAction(e.target, `/api/v1/me/connections/${provider}`, { method: "DELETE" }, `${label} disconnected.`) }));
      } else {
        actions.append(el("a", { class: "button small primary", href: `/auth/connections/${provider}/start`, text: "Connect" }));
      }
      card.append(actions);
      return card;
    }));
  } catch (error) {
    list.replaceChildren(el("p", { class: "muted", text: error.message }));
  }
}

async function connectionAction(button, url, options, message) {
  button.disabled = true;
  try {
    await request(url, options);
    await loadConnections();
    showMessage(message);
  } catch (error) {
    showMessage(error.message, "error");
    button.disabled = false;
  }
}

// ---- boot ------------------------------------------------------------------------------

function showIdentity(me) {
  byId("me").hidden = false;
  byId("me-name").textContent = me.name || me.username || "Signed in";
  byId("me-handle").textContent = me.username ? `@${me.username}` : "Telegram account";
  const avatar = byId("me-avatar");
  avatar.textContent = initialsOf(me.name || me.username);
  const photo = window.MelloIDCard.safeUrl(me.photo_url);
  if (photo) {
    const img = el("img", { src: photo, alt: "", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => img.remove());
    avatar.append(img);
  }
}

async function load() {
  const params = new URLSearchParams(location.search);
  let me;
  try {
    me = await request("/api/v1/me");
  } catch (error) {
    byId("loading").hidden = true;
    if (error.status === 401) { byId("signed-out").hidden = false; return; }
    byId("loading").hidden = false;
    byId("loading").textContent = `The dashboard could not load: ${error.message}`;
    return;
  }
  showIdentity(me);
  let hosted;
  try {
    hosted = await request("/api/v1/me/profile");
  } catch (error) {
    // Never fall back to a blank profile here: publishing it would replace
    // the real one. Ask for a reload instead.
    byId("loading").hidden = false;
    byId("loading").textContent = `Your hosted profile could not be loaded (${error.message}). Reload the page to try again; nothing was changed.`;
    return;
  }
  if (hosted.profile) {
    profile = hosted.profile;
    published = { public_url: hosted.public_url, updated_at: hosted.updated_at, visibility: hosted.profile.visibility };
  } else {
    profile = newProfile(me);
  }
  fillForm();
  renderPreview();
  updateState();
  byId("loading").hidden = true;
  byId("signed-in").hidden = false;

  if (params.get("status") === "connected") showMessage(`${params.get("connection") || "Account"} verified and connected.`);
  else if (params.has("connection_error")) showMessage("The account link could not be completed. Try connecting again.", "error");
  else if (!published) showMessage("Welcome! Your profile is filled in from Telegram. Adjust anything, then publish.");
  if (params.size) history.replaceState({}, "", "/dashboard");
  loadConnections();
}

form.addEventListener("input", (event) => {
  if (event.target.name === "slug") {
    const clean = slugFrom(event.target.value.replace(/-$/, "")) + (event.target.value.endsWith("-") ? "-" : "");
    if (clean !== event.target.value) event.target.value = clean.slice(0, 32);
  }
  if (event.target.type === "color") return;
  changed();
});
form.addEventListener("change", (event) => { if (event.target.type !== "file") changed(); });
form.addEventListener("submit", publish);
byId("add-link").addEventListener("click", () => {
  byId("links").append(linkRow());
  updateLinksUi();
  byId("links").lastElementChild.querySelector("input").focus();
});
byId("delete").addEventListener("click", removeProfile);
byId("download-data").addEventListener("click", downloadData);
byId("export").addEventListener("click", exportJson);
byId("profile-file").addEventListener("change", importJson);
byId("logout").addEventListener("click", async () => {
  try { await request("/auth/logout", { method: "POST" }); } catch {}
  location.assign("/");
});
window.addEventListener("beforeunload", (event) => { if (dirty && profile) event.preventDefault(); });
load();
