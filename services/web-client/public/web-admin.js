// Group and channel management on the web, matching the desktop app's
// "Manage" panel:
//   • members: search, filter (admins, restricted, banned, bots) and per
//     member promote / edit admin rights, restrict, ban, remove, unban
//   • permissions: what every member may do, and slow mode
//   • recent actions (the admin log)
//   • invite links: create, edit, copy, revoke, delete, who joined; join
//     requests: approve or decline
// Every removal, ban and revocation asks first.
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import {
  ADMIN_LOG_FILTERS, BAN_DURATIONS, MEMBER_PERMISSIONS, SLOW_MODE, adminLogFilter, adminRightsTL, allowedPermissions, banUntil,
  bannedRightsTL, describeAdminEvent, grantedRights, kickRightsTL, liftRightsTL, participantsFilter, rightsFor, slowModeLabel,
} from "./admin-rights.js";
import { entityIndex, inputChannelOf, inputPeerOfRaw, inputUserOf, rawName } from "./tl-peers.js";

/** What the signed-in user may manage in a chat row from listChats. */
export function manageRights(chat) {
  if (!chat || chat.kind === "user") return null;
  const r = chat.adminRights || {};
  const admin = chat.creator || Boolean(chat.adminRights);
  if (!admin) return null;
  return {
    members: chat.supergroup && (chat.creator || r.banUsers || r.addAdmins || chat.kind === "channel"),
    ban: chat.creator || Boolean(r.banUsers),
    promote: chat.creator || Boolean(r.addAdmins),
    permissions: chat.kind === "group" && (chat.creator || Boolean(r.banUsers)),
    slowMode: chat.supergroup && chat.kind === "group" && (chat.creator || Boolean(r.banUsers)),
    log: chat.supergroup,
    invites: chat.creator || Boolean(r.inviteUsers),
  };
}

export function installAdmin(ctx) {
  const { client, sdk } = ctx;
  const btn = (text, run, cls = "mw-ghost", extra = {}) => el("button", { type: "button", class: `mw-btn ${cls}`, text, onclick: run, ...extra });
  const muted = (text) => el("p", { class: "mw-muted", text });

  function confirmThen(title, text, label, run) {
    showDialog(title, (body, close) => body.append(el("p", { text }),
      el("div", { class: "mw-row" }, btn(label, async () => { close(); try { await run(); } catch (e) { ctx.fail(e, "That didn't work."); } }, "mw-danger"), btn("Cancel", close))));
  }

  function manage(chat) {
    const rights = manageRights(chat);
    if (!rights) return;
    showDialog(`Manage ${chat.displayName}`, (body) => {
      const pane = el("div", { class: "mw-manage-pane" });
      const tabs = [
        rights.members && ["Members", () => members(chat, rights, pane)],
        (rights.permissions || rights.slowMode) && ["Permissions", () => permissions(chat, rights, pane)],
        rights.log && ["Recent actions", () => adminLog(chat, pane)],
        rights.invites && ["Invite links", () => invites(chat, pane)],
        rights.invites && ["Join requests", () => requests(chat, pane)],
      ].filter(Boolean);
      const bar = el("div", { class: "mw-pick-tabs", role: "tablist" }, tabs.map(([label, run]) => el("button", { type: "button", role: "tab", text: label, onclick: (e) => {
        for (const t of bar.children) t.setAttribute("aria-selected", String(t === e.currentTarget));
        run();
      } })));
      body.append(bar, pane);
      bar.firstChild?.click();
    });
  }

  // ---- members ------------------------------------------------------------------------
  async function members(chat, rights, pane) {
    const channel = inputChannelOf(chat.inputPeer);
    const kind = el("select", { "aria-label": "Show" }, [["recent", "Recent members"], ["admins", "Admins"], ["restricted", "Restricted"], ["banned", "Removed"], ["bots", "Bots"]].map(([v, t]) => el("option", { value: v, text: t })));
    const q = el("input", { type: "search", class: "mw-search", placeholder: "Search members", "aria-label": "Search members" });
    const list = el("div", { class: "mw-members" });
    pane.replaceChildren(el("div", { class: "mw-row" }, kind, q), list);
    let seq = 0;
    const load = async () => {
      const mine = ++seq;
      list.replaceChildren(muted("Loading…"));
      try {
        const res = await client.call({ _: "channels.getParticipants", channel, filter: participantsFilter(kind.value, q.value.trim()), offset: 0, limit: 100, hash: sdk.longZero });
        if (mine !== seq) return;
        const idx = entityIndex(res);
        const rows = (res.participants || []).map((p) => {
          const userId = p.userId ?? p.peer?.userId;
          const user = userId != null ? idx.user(userId) : null;
          if (!user) return null;
          const role = p._ === "channelParticipantCreator" ? "owner" : p._ === "channelParticipantAdmin" ? (p.rank || "admin") : p._ === "channelParticipantBanned" ? (p.left || p.bannedRights?.viewMessages ? "removed" : "restricted") : user.bot ? "bot" : "";
          return el("div", { class: "mw-privacy-row" },
            el("span", {}, el("b", { text: rawName(user) }), role ? el("small", { class: "mw-muted", text: ` · ${role}` }) : null),
            p._ === "channelParticipantCreator" || user.self ? null : btn("⋯", () => memberActions(chat, rights, channel, user, p, load), "mw-ghost", { "aria-label": `Actions for ${rawName(user)}` }));
        }).filter(Boolean);
        list.replaceChildren(...(rows.length ? rows : [muted("Nobody here.")]));
      } catch (e) { if (mine === seq) list.replaceChildren(muted(sdk.telegramError(e, "Members are not available."))); }
    };
    let timer;
    q.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(load, 350); });
    kind.addEventListener("change", load);
    await load();
  }

  function memberActions(chat, rights, channel, user, participant, reload) {
    const peer = inputPeerOfRaw(user);
    const name = rawName(user);
    showDialog(name, (body, close) => {
      const isAdmin = participant._ === "channelParticipantAdmin";
      const isBanned = participant._ === "channelParticipantBanned";
      body.append(
        rights.promote ? btn(isAdmin ? "Edit admin rights…" : "Make admin…", () => { close(); promote(chat, channel, user, participant, reload); }) : null,
        rights.promote && isAdmin ? btn("Dismiss admin", () => { close(); confirmThen(`Dismiss ${name}?`, `${name} will lose all admin rights.`, "Dismiss", async () => {
          await client.call({ _: "channels.editAdmin", channel, userId: inputUserOf(peer), adminRights: adminRightsTL([]), rank: "" });
          ctx.say("Admin dismissed."); await reload();
        }); }) : null,
        rights.ban && chat.kind === "group" && !isAdmin ? btn("Restrict…", () => { close(); restrict(chat, channel, peer, name, participant, reload); }) : null,
        rights.ban && isBanned ? btn("Lift restrictions", async () => {
          close();
          try { await client.call({ _: "channels.editBanned", channel, participant: peer, bannedRights: liftRightsTL() }); ctx.say("Restrictions lifted."); await reload(); } catch (e) { ctx.fail(e, "Not changed."); }
        }) : null,
        rights.ban && !isAdmin ? btn("Remove from chat", () => { close(); confirmThen(`Remove ${name}?`, `${name} will be removed and can rejoin with an invite link.`, "Remove", async () => {
          await client.call({ _: "channels.editBanned", channel, participant: peer, bannedRights: kickRightsTL() });
          await client.call({ _: "channels.editBanned", channel, participant: peer, bannedRights: liftRightsTL() });
          ctx.say(`${name} was removed.`); await reload();
        }); }, "mw-ghost") : null,
        rights.ban && !isAdmin ? btn("Ban…", () => { close(); ban(channel, peer, name, reload); }, "mw-danger") : null,
      );
    });
  }

  function promote(chat, channel, user, participant, reload) {
    const kindOf = chat.kind === "channel" ? "channel" : "group";
    const current = new Set(participant.adminRights ? grantedRights(participant.adminRights) : ["deleteMessages", "banUsers", "inviteUsers", "pinMessages", "manageCall"]);
    // You can only grant rights you have.
    const mine = chat.creator ? null : new Set(grantedRights(chat.adminRights));
    showDialog(`Admin rights: ${rawName(user)}`, (body, close) => {
      const boxes = rightsFor(kindOf).map(([k, label]) => {
        const c = el("input", { type: "checkbox" });
        c.checked = current.has(k);
        c.disabled = mine ? !mine.has(k) : false;
        c.dataset.right = k;
        return el("label", { class: "tg-check" }, c, ` ${label}`);
      });
      const rank = el("input", { maxlength: "16", placeholder: "Custom title (optional)", "aria-label": "Custom title" });
      rank.value = participant.rank || "";
      const note = muted("");
      body.append(...boxes, rank, note, btn("Save", async () => {
        const granted = boxes.map((b) => b.querySelector("input")).filter((c) => c.checked).map((c) => c.dataset.right);
        try {
          await client.call({ _: "channels.editAdmin", channel, userId: inputUserOf(inputPeerOfRaw(user)), adminRights: adminRightsTL(granted), rank: rank.value.trim() });
          close(); ctx.say("Admin rights saved."); await reload();
        } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
      }, "mw-primary"));
    });
  }

  function restrict(chat, channel, peer, name, participant, reload) {
    const allowed = new Set(allowedPermissions(participant.bannedRights || chat.defaultBannedRights || {}));
    showDialog(`Restrict ${name}`, (body, close) => {
      const boxes = MEMBER_PERMISSIONS.map(([k, label]) => {
        const c = el("input", { type: "checkbox" });
        c.checked = allowed.has(k);
        c.dataset.perm = k;
        return el("label", { class: "tg-check" }, c, ` ${label}`);
      });
      const until = el("select", { "aria-label": "For how long" }, BAN_DURATIONS.map(([v, t]) => el("option", { value: v, text: t })));
      const note = muted("");
      body.append(muted("Unchecked permissions are taken away."), ...boxes, el("label", { class: "mw-field" }, "For", until), note, btn("Save", async () => {
        const keep = boxes.map((b) => b.querySelector("input")).filter((c) => c.checked).map((c) => c.dataset.perm);
        try {
          await client.call({ _: "channels.editBanned", channel, participant: peer, bannedRights: bannedRightsTL(keep, banUntil(until.value)) });
          close(); ctx.say(`${name} was restricted.`); await reload();
        } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
      }, "mw-primary"));
    });
  }

  function ban(channel, peer, name, reload) {
    showDialog(`Ban ${name}?`, (body, close) => {
      const until = el("select", { "aria-label": "For how long" }, BAN_DURATIONS.map(([v, t]) => el("option", { value: v, text: t })));
      body.append(el("p", { text: `${name} will be removed and can't come back with an invite link until the ban ends.` }), el("label", { class: "mw-field" }, "Ban for", until),
        el("div", { class: "mw-row" }, btn("Ban", async () => {
          close();
          try { await client.call({ _: "channels.editBanned", channel, participant: peer, bannedRights: kickRightsTL(banUntil(until.value)) }); ctx.say(`${name} was banned.`); await reload(); }
          catch (e) { ctx.fail(e, "Not banned."); }
        }, "mw-danger"), btn("Cancel", close)));
    });
  }

  // ---- permissions and slow mode ---------------------------------------------------------
  function permissions(chat, rights, pane) {
    const allowed = new Set(allowedPermissions(chat.defaultBannedRights || {}));
    const boxes = MEMBER_PERMISSIONS.map(([k, label]) => {
      const c = el("input", { type: "checkbox" });
      c.checked = allowed.has(k);
      c.dataset.perm = k;
      return el("label", { class: "tg-check" }, c, ` ${label}`);
    });
    const note = muted("");
    const slow = el("select", { "aria-label": "Slow mode" }, SLOW_MODE.map((s) => el("option", { value: String(s), text: slowModeLabel(s) })));
    pane.replaceChildren(
      rights.permissions ? el("div", {}, el("h4", { text: "What members can do" }), ...boxes, btn("Save permissions", async () => {
        const keep = boxes.map((b) => b.querySelector("input")).filter((c) => c.checked).map((c) => c.dataset.perm);
        try {
          const bannedRights = bannedRightsTL(keep);
          await client.call({ _: "messages.editChatDefaultBannedRights", peer: chat.inputPeer, bannedRights });
          chat.defaultBannedRights = bannedRights;
          note.textContent = "Permissions saved.";
        } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
      }, "mw-primary")) : null,
      rights.slowMode ? el("div", {}, el("h4", { text: "Slow mode" }), muted("Members can send one message per this interval."), slow, btn("Set slow mode", async () => {
        try {
          await client.call({ _: "channels.toggleSlowMode", channel: inputChannelOf(chat.inputPeer), seconds: Number(slow.value) });
          note.textContent = `Slow mode: ${slowModeLabel(Number(slow.value))}.`;
        } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
      })) : null,
      note);
  }

  // ---- admin log --------------------------------------------------------------------------
  async function adminLog(chat, pane) {
    const filter = el("select", { "aria-label": "Show" }, ADMIN_LOG_FILTERS.map(([v, t]) => el("option", { value: v, text: t })));
    const q = el("input", { type: "search", class: "mw-search", placeholder: "Search actions", "aria-label": "Search actions" });
    const list = el("div", { class: "mw-members" });
    pane.replaceChildren(el("div", { class: "mw-row" }, filter, q), list);
    const load = async () => {
      list.replaceChildren(muted("Loading…"));
      try {
        const res = await client.call({ _: "channels.getAdminLog", channel: inputChannelOf(chat.inputPeer), q: q.value.trim(), eventsFilter: adminLogFilter(filter.value), maxId: sdk.longZero, minId: sdk.longZero, limit: 100 });
        const { users } = entityIndex(res);
        list.replaceChildren(...((res.events || []).length ? res.events.map((ev) => el("div", { class: "mw-log-row" },
          el("small", { class: "mw-muted", text: new Date(ev.date * 1000).toLocaleString() }), el("span", { text: describeAdminEvent(ev, users) }))) : [muted("No actions in the last 48 hours.")]));
      } catch (e) { list.replaceChildren(muted(sdk.telegramError(e, "Recent actions are not available."))); }
    };
    let timer;
    q.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(load, 400); });
    filter.addEventListener("change", load);
    await load();
  }

  // ---- invite links and join requests --------------------------------------------------------
  async function invites(chat, pane) {
    const list = el("div", { class: "mw-members" });
    pane.replaceChildren(btn("Create a link…", () => createInvite(chat, load), "mw-primary"), list);
    async function load() {
      list.replaceChildren(muted("Loading…"));
      try {
        const [active, revoked] = await Promise.all([false, true].map((r) => client.call({ _: "messages.getExportedChatInvites", peer: chat.inputPeer, adminId: { _: "inputUserSelf" }, limit: 50, ...(r ? { revoked: true } : {}) })));
        const row = (inv, isRevoked) => el("div", { class: "mw-session" },
          el("div", {}, el("b", { text: inv.title || inv.link.replace(/^https?:\/\//, "") }),
            el("small", { class: "mw-muted", text: [inv.permanent ? "primary link" : "", inv.usage ? `${inv.usage} joined` : "", inv.requested ? `${inv.requested} pending` : "", inv.usageLimit ? `limit ${inv.usageLimit}` : "", inv.expireDate ? `expires ${new Date(inv.expireDate * 1000).toLocaleDateString()}` : "", inv.requestNeeded ? "approval needed" : ""].filter(Boolean).join(" · ") })),
          el("span", { class: "mw-row" },
            isRevoked ? null : btn("Copy", () => navigator.clipboard?.writeText(inv.link).then(() => ctx.say("Link copied."), () => {})),
            inv.usage ? btn(`Joined (${inv.usage})`, () => joinedBy(chat, inv)) : null,
            isRevoked || inv.permanent ? null : btn("Edit", () => inviteForm(chat, load, inv)),
            isRevoked ? btn("Delete", () => confirmThen("Delete this link?", "The revoked link is removed from the list.", "Delete", async () => {
              await client.call({ _: "messages.deleteExportedChatInvite", peer: chat.inputPeer, link: inv.link }); await load();
            })) : btn("Revoke", () => confirmThen("Revoke this link?", "Nobody will be able to join with it any more.", "Revoke", async () => {
              await client.call({ _: "messages.editExportedChatInvite", peer: chat.inputPeer, link: inv.link, revoked: true }); await load();
            }))));
        const a = (active.invites || []).filter((i) => i._ === "chatInviteExported");
        const r = (revoked.invites || []).filter((i) => i._ === "chatInviteExported");
        list.replaceChildren(...(a.length ? a.map((i) => row(i, false)) : [muted("No active links.")]), r.length ? el("h4", { text: "Revoked" }) : null, ...r.map((i) => row(i, true)));
      } catch (e) { list.replaceChildren(muted(sdk.telegramError(e, "Invite links are not available."))); }
    }
    await load();
  }

  const createInvite = (chat, reload) => inviteForm(chat, reload, null);

  /** Creates a link, or edits one (name, expiry, uses, approval) when `inv` is given. */
  function inviteForm(chat, reload, inv) {
    showDialog(inv ? "Edit invite link" : "New invite link", (body, close) => {
      const title = el("input", { maxlength: "32", placeholder: "Name (optional)", "aria-label": "Link name" });
      title.value = inv?.title || "";
      const choices = [["0", "Never expires"], ["3600", "In 1 hour"], ["86400", "In 1 day"], ["604800", "In 1 week"]];
      if (inv?.expireDate) choices.unshift(["keep", `Keep: ${new Date(inv.expireDate * 1000).toLocaleString()}`]);
      const expire = el("select", { "aria-label": "Expires" }, choices.map(([v, t]) => el("option", { value: v, text: t })));
      const limit = el("input", { type: "number", min: "0", max: "99999", value: String(inv?.usageLimit || 0), "aria-label": "Number of uses (0 = unlimited)" });
      const approve = el("input", { type: "checkbox" });
      approve.checked = Boolean(inv?.requestNeeded);
      const note = muted("");
      body.append(title, expire, el("label", { class: "mw-field" }, "Uses (0 = unlimited)", limit), el("label", { class: "tg-check" }, approve, " Admins must approve new members"), note,
        btn(inv ? "Save link" : "Create link", async () => {
          const uses = Math.max(0, Math.min(99999, Math.floor(Number(limit.value) || 0)));
          const expireDate = expire.value === "keep" ? inv.expireDate : Number(expire.value) ? Math.floor(Date.now() / 1000) + Number(expire.value) : 0;
          try {
            if (inv) {
              // Editing sends every field, so clearing one (no expiry, no limit) takes effect.
              await client.call({ _: "messages.editExportedChatInvite", peer: chat.inputPeer, link: inv.link, title: title.value.trim(), expireDate,
                usageLimit: approve.checked ? 0 : uses, requestNeeded: approve.checked });
              close();
              ctx.say("Link saved.");
            } else {
              const made = await client.call({ _: "messages.exportChatInvite", peer: chat.inputPeer, ...(title.value.trim() ? { title: title.value.trim() } : {}),
                ...(expireDate ? { expireDate } : {}), ...(uses && !approve.checked ? { usageLimit: uses } : {}), ...(approve.checked ? { requestNeeded: true } : {}) });
              close();
              navigator.clipboard?.writeText(made.link).catch(() => {});
              ctx.say("Link created and copied.");
            }
            await reload();
          } catch (e) { note.textContent = sdk.telegramError(e, inv ? "Link not saved." : "Link not created."); }
        }, "mw-primary"));
    });
  }

  /** Who joined with a link. */
  function joinedBy(chat, inv) {
    showDialog("Joined with this link", async (body) => {
      body.append(muted("Loading…"));
      try {
        const res = await client.call({ _: "messages.getChatInviteImporters", peer: chat.inputPeer, link: inv.link, offsetDate: 0, offsetUser: { _: "inputUserEmpty" }, limit: 100 });
        const idx = entityIndex(res);
        const rows = (res.importers || []).map((imp) => {
          const user = idx.user(imp.userId);
          return el("div", { class: "mw-privacy-row" }, el("span", { text: user ? rawName(user) : `User ${imp.userId}` }), el("small", { class: "mw-muted", text: new Date(imp.date * 1000).toLocaleString() }));
        });
        body.replaceChildren(...(rows.length ? rows : [muted("Nobody has joined with it yet.")]));
      } catch (e) { body.replaceChildren(muted(sdk.telegramError(e, "Not available."))); }
    });
  }

  async function requests(chat, pane) {
    const list = el("div", { class: "mw-members" });
    pane.replaceChildren(list);
    const decide = async (user, approved) => {
      await client.call({ _: "messages.hideChatJoinRequest", peer: chat.inputPeer, userId: inputUserOf(inputPeerOfRaw(user)), ...(approved ? { approved: true } : {}) });
    };
    async function load() {
      list.replaceChildren(muted("Loading…"));
      try {
        const res = await client.call({ _: "messages.getChatInviteImporters", requested: true, peer: chat.inputPeer, offsetDate: 0, offsetUser: { _: "inputUserEmpty" }, limit: 100 });
        const idx = entityIndex(res);
        const rows = (res.importers || []).map((imp) => {
          const user = idx.user(imp.userId);
          if (!user) return null;
          return el("div", { class: "mw-session" },
            el("div", {}, el("b", { text: rawName(user) }), el("small", { class: "mw-muted", text: [user.username ? `@${user.username}` : "", new Date(imp.date * 1000).toLocaleString(), imp.about || ""].filter(Boolean).join(" · ") })),
            el("span", { class: "mw-row" },
              btn("Approve", async () => { try { await decide(user, true); await load(); } catch (e) { ctx.fail(e, "Not approved."); } }, "mw-primary"),
              btn("Decline", async () => { try { await decide(user, false); await load(); } catch (e) { ctx.fail(e, "Not declined."); } })));
        }).filter(Boolean);
        list.replaceChildren(...(rows.length ? [
          el("div", { class: "mw-row" },
            btn(`Approve all (${rows.length})`, () => confirmThen("Approve everyone?", `All ${rows.length} people waiting will join.`, "Approve all", async () => { await client.call({ _: "messages.hideAllChatJoinRequests", peer: chat.inputPeer, approved: true }); await load(); })),
            btn("Decline all", () => confirmThen("Decline everyone?", `All ${rows.length} requests will be declined.`, "Decline all", async () => { await client.call({ _: "messages.hideAllChatJoinRequests", peer: chat.inputPeer }); await load(); }))),
          ...rows] : [muted("No pending join requests.")]));
      } catch (e) { list.replaceChildren(muted(sdk.telegramError(e, "Join requests are not available."))); }
    }
    await load();
  }

  return {
    chatMenu(chat, thread) {
      if (thread || !manageRights(chat)) return [];
      return [{ label: chat.kind === "channel" ? "Manage channel…" : "Manage group…", run: () => manage(chat) }];
    },
  };
}
