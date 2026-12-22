// Account settings on the web, matching the desktop app's Settings:
//   • several accounts: switcher on the avatar, "Add account" (each account has
//     its own IndexedDB database; switching reloads the page so nothing from
//     the previous account stays on screen)
//   • profile: name, bio, username, photo
//   • devices (sessions) and website logins, with confirmation before ending any
//   • account self-destruct timer
// Other modules add their own entries to the Settings menu with ctx.addSetting.
import { el } from "./web-actions.js";
import { showDialog, showMenu } from "./message-tools.js";
import { addAccount, others, readAccounts, rememberUser, switchTo, writeAccounts } from "./accounts-store.js";
import { TTL_CHOICES, nearestTtl, profileFields, sessionRows, ttlLabel, usernameProblem, webLoginRows } from "./account-tools.js";

const storage = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };

export function installAccount(ctx) {
  const { client, sdk, me } = ctx;
  const btn = (text, run, cls = "mw-ghost", extra = {}) => el("button", { type: "button", class: `mw-btn ${cls}`, text, onclick: run, ...extra });
  const settings = [];
  ctx.addSetting = (label, run) => settings.push({ label, run });

  // Remember who is signed in to this database, for the switcher.
  const store = storage();
  let accounts = readAccounts(store);
  accounts = writeAccounts(store, rememberUser(accounts, accounts.active, me));

  // ---- accounts --------------------------------------------------------------------
  function reloadInto(state) {
    writeAccounts(store, state);
    location.reload();
  }
  function accountMenu(x, y) {
    accounts = readAccounts(store);
    const items = others(accounts).map((a) => ({ label: `Switch to ${a.name}${a.username ? ` (@${a.username})` : ""}`, run: () => reloadInto(switchTo(accounts, a.db)) }));
    items.push({ label: "➕ Add account", run: () => {
      try {
        const suffix = Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => b.toString(16).padStart(2, "0")).join("");
        reloadInto(addAccount(accounts, suffix));
      } catch (e) { ctx.say(e.message); }
    } });
    items.push({ label: "⚙ Settings", run: () => openSettings(x, y) });
    showMenu(x, y, items);
  }
  const avatar = document.getElementById("account-avatar");
  avatar.setAttribute("role", "button");
  avatar.tabIndex = 0;
  avatar.title = "Accounts and settings";
  avatar.removeAttribute("aria-hidden");
  avatar.setAttribute("aria-label", "Accounts and settings");
  const onAvatar = (e) => {
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    const r = avatar.getBoundingClientRect();
    accountMenu(r.right + 6, r.top);
  };
  avatar.addEventListener("click", onAvatar, { signal: ctx.signal });
  avatar.addEventListener("keydown", onAvatar, { signal: ctx.signal });

  // ---- profile -----------------------------------------------------------------------
  function profile() {
    showDialog("Edit profile", async (body, close) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      let full;
      try {
        full = await client.call({ _: "users.getFullUser", id: { _: "inputUserSelf" } });
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Profile unavailable.") })); return; }
      const self = (full.users || []).find((u) => u._ === "user" && u.self) || full.users?.[0] || {};
      const premium = Boolean(self.premium);
      const first = el("input", { maxlength: "64", "aria-label": "First name", placeholder: "First name" });
      const last = el("input", { maxlength: "64", "aria-label": "Last name", placeholder: "Last name (optional)" });
      const about = el("textarea", { rows: "3", maxlength: premium ? "140" : "70", "aria-label": "Bio", placeholder: "Bio" });
      const username = el("input", { maxlength: "33", "aria-label": "Username", placeholder: "username", autocomplete: "off" });
      first.value = self.firstName || "";
      last.value = self.lastName || "";
      about.value = full.fullUser?.about || "";
      username.value = self.username || "";
      const userNote = el("small", { class: "mw-muted", role: "status" });
      const note = el("p", { class: "mw-muted", role: "status" });
      let checkTimer;
      username.addEventListener("input", () => {
        clearTimeout(checkTimer);
        const v = username.value.trim().replace(/^@/, "");
        const problem = usernameProblem(v);
        userNote.textContent = problem || (v ? "Checking…" : "Without a username people find you by phone number only.");
        if (problem || !v || v === self.username) { if (v === self.username) userNote.textContent = ""; return; }
        checkTimer = setTimeout(async () => {
          try {
            const free = await client.call({ _: "account.checkUsername", username: v });
            userNote.textContent = free ? `t.me/${v} is available.` : "That username is taken.";
          } catch (e) { userNote.textContent = sdk.telegramError(e, "That username can't be used."); }
        }, 450);
      });
      const photo = el("input", { type: "file", accept: "image/jpeg,image/png", hidden: true });
      photo.addEventListener("change", async () => {
        const file = photo.files?.[0];
        photo.value = "";
        if (!file) return;
        if (file.size > 10 * 1024 * 1024) { note.textContent = "Profile photos are at most 10 MB."; return; }
        note.textContent = "Uploading photo…";
        try { await client.setMyProfilePhoto({ type: "photo", media: file }); note.textContent = "Profile photo updated."; }
        catch (e) { note.textContent = sdk.telegramError(e, "Photo not changed."); }
      });
      body.replaceChildren(
        el("label", { class: "mw-field" }, "First name", first),
        el("label", { class: "mw-field" }, "Last name", last),
        el("label", { class: "mw-field" }, `Bio (${premium ? 140 : 70} characters)`, about),
        el("label", { class: "mw-field" }, "Username", username), userNote,
        el("div", { class: "mw-row" }, btn("Change photo…", () => photo.click()), photo),
        note,
        btn("Save", async () => {
          const fields = profileFields({ firstName: first.value, lastName: last.value, about: about.value }, { premium });
          if (fields.error) { note.textContent = fields.error; return; }
          const wanted = username.value.trim().replace(/^@/, "");
          const problem = usernameProblem(wanted);
          if (problem) { note.textContent = problem; return; }
          note.textContent = "Saving…";
          try {
            await client.call({ _: "account.updateProfile", ...fields });
            if (wanted !== (self.username || "")) await client.call({ _: "account.updateUsername", username: wanted });
            accounts = writeAccounts(store, rememberUser(readAccounts(store), accounts.active, { ...fields, username: wanted }));
            document.getElementById("account-name").textContent = [fields.firstName, fields.lastName].filter(Boolean).join(" ");
            close();
            ctx.say("Profile saved.");
          } catch (e) { note.textContent = sdk.telegramError(e, "Profile not saved."); }
        }, "mw-primary"));
      first.focus();
    });
  }

  // ---- devices and website logins -----------------------------------------------------
  function confirmThen(title, text, label, run) {
    showDialog(title, (body, close) => body.append(el("p", { text }),
      el("div", { class: "mw-row" }, btn(label, async () => { close(); try { await run(); } catch (e) { ctx.fail(e, "That didn't work."); } }, "mw-danger"), btn("Cancel", close))));
  }

  function devices() {
    showDialog("Devices", async (body) => {
      const draw = async () => {
        body.replaceChildren(el("p", { class: "mw-muted", text: "Loading…" }));
        try {
          const rows = sessionRows((await client.call({ _: "account.getAuthorizations" })).authorizations);
          const othersCount = rows.filter((r) => !r.current).length;
          body.replaceChildren(
            ...rows.map((r) => el("div", { class: "mw-session" },
              el("div", {}, el("b", { text: r.current ? `${r.title} · this browser` : r.title }), el("small", { text: r.device }), el("small", { class: "mw-muted", text: `${r.place}${r.active ? ` · ${r.active}` : ""}` }),
                r.pending ? el("small", { class: "mw-warn", text: "Not confirmed yet — end it if you don't recognise it." }) : null),
              r.current ? null : btn("End", () => confirmThen("End this session?", `${r.title} on ${r.device || "an unknown device"} will be signed out.`, "End session", async () => {
                await client.call({ _: "account.resetAuthorization", hash: r.hash });
                ctx.say("Session ended.");
                await draw();
              })))),
            othersCount ? btn(`End all other sessions (${othersCount})`, () => confirmThen("End all other sessions?", "Every other device signed in to this account will be signed out. This browser stays signed in.", "End all", async () => {
              await client.call({ _: "auth.resetAuthorizations" });
              ctx.say("All other sessions ended.");
              await draw();
            }), "mw-danger") : el("p", { class: "mw-muted", text: "No other devices are signed in." }));
        } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Devices unavailable.") })); }
      };
      await draw();
    });
  }

  function webLogins() {
    showDialog("Website logins", async (body) => {
      const draw = async () => {
        body.replaceChildren(el("p", { class: "mw-muted", text: "Loading…" }));
        try {
          const rows = webLoginRows(await client.call({ _: "account.getWebAuthorizations" }));
          body.replaceChildren(el("p", { class: "mw-muted", text: "Websites where you used “Log in with Telegram”." }),
            ...(rows.length ? rows.map((r) => el("div", { class: "mw-session" },
              el("div", {}, el("b", { text: r.domain }), el("small", { text: [r.bot, r.device].filter(Boolean).join(" · ") }), el("small", { class: "mw-muted", text: `${r.place} · ${r.active}` })),
              btn("Disconnect", () => confirmThen(`Disconnect ${r.domain}?`, "The website will no longer be able to use your Telegram login.", "Disconnect", async () => {
                await client.call({ _: "account.resetWebAuthorization", hash: r.hash });
                await draw();
              })))) : [el("p", { class: "mw-muted", text: "No websites are connected." })]),
            rows.length > 1 ? btn("Disconnect all websites", () => confirmThen("Disconnect all websites?", "Every website will lose your Telegram login.", "Disconnect all", async () => {
              await client.call({ _: "account.resetWebAuthorizations" });
              await draw();
            }), "mw-danger") : null);
        } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Website logins unavailable.") })); }
      };
      await draw();
    });
  }

  // ---- self-destruct timer -------------------------------------------------------------
  function selfDestruct() {
    showDialog("Delete my account if away for", async (body, close) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const current = (await client.call({ _: "account.getAccountTTL" })).days;
        const select = el("select", { "aria-label": "Period" }, TTL_CHOICES.map((d) => el("option", { value: String(d), text: ttlLabel(d) })));
        select.value = String(nearestTtl(current));
        const note = el("p", { class: "mw-muted", role: "status" });
        body.replaceChildren(
          el("p", { text: "If you don't come online at least once in this period, Telegram deletes your account with all messages and contacts." }),
          select, note,
          btn("Save", async () => {
            try {
              await client.call({ _: "account.setAccountTTL", ttl: { _: "accountDaysTTL", days: Number(select.value) } });
              close();
              ctx.say(`Your account will be deleted after ${ttlLabel(Number(select.value))} away.`);
            } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
          }, "mw-primary"));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Unavailable.") })); }
    });
  }

  settings.push(
    { label: "👤 Edit profile", run: profile },
    { label: "💻 Devices", run: devices },
    { label: "🌐 Website logins", run: webLogins },
    { label: "⏳ Delete account if away…", run: selfDestruct },
  );

  function openSettings(x, y) { showMenu(x, y, settings); }
  const gear = el("button", { type: "button", class: "mw-rail-btn", title: "Settings", "aria-label": "Settings", text: "⚙", onclick: (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    openSettings(r.right + 6, r.top - 160);
  } });
  document.getElementById("forget-session").before(gear);

  return {
    dispose() {
      gear.remove();
      avatar.setAttribute("aria-hidden", "true");
      avatar.removeAttribute("role");
      avatar.removeAttribute("tabindex");
    },
  };
}
