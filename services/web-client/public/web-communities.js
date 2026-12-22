// Telegram Communities on the web, as in Telegram Desktop 7.x and MelloGram's
// app/ui/communities.js:
//  • Chat list: a community row with the unread count of its chats; its chats
//    sit indented under it, or fold into the row ("Workshop, News…") with the
//    ⌄ / › button (communities.toggleCommunityCollapsedInDialogs). Search
//    still finds folded chats.
//  • Community page: about text and linked chats (open them; joining one asks
//    first), join / leave (confirmed), mute (1 h, 8 h, 2 days, forever) or
//    unmute, pin, fold or show its chats.
//  • Admins: edit name and description, link one of your groups or channels
//    (shown or hidden), show / hide / remove a linked chat (remove confirmed),
//    link requests (approve / decline, approve all / decline all confirmed),
//    a member's chats in the community and a community-wide ban (confirmed).
//  • "Create a community…" from a group or channel you own; service lines for
//    "added to a community" and "joined from a community".
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { inputPeerOfRaw, rawName } from "./tl-peers.js";
import { MUTE_CHOICES, communityOf, communityProblem, communityService, foldedPreview, groupByCommunity, linkedPeer, muteUntil } from "./community-tools.js";

export function installCommunities(ctx) {
  const { client, sdk, signal } = ctx;
  /** id -> community summary (communities you are in). */
  const known = new Map();
  let loaded = false;

  async function refresh() {
    try {
      const r = await client.call({ _: "communities.getJoinedCommunities" });
      known.clear();
      for (const raw of r.chats || []) { const c = communityOf(raw); if (c) known.set(c.id, c); }
      loaded = true;
      ctx.renderChats?.();
    } catch { /* an older server or no communities: the plain list stays */ }
  }
  void refresh();

  const confirm = (title, text, label, run) => showDialog(title, (body, close) => body.append(el("p", { text }),
    el("div", { class: "mw-row" }, el("button", { type: "button", class: "mw-btn mw-ghost", text: "Cancel", onclick: close }),
      el("button", { type: "button", class: "mw-btn mw-primary", text: label, onclick: async () => { close(); try { await run(); } catch (e) { ctx.fail(e, "That didn't work."); } } }))));

  async function collapse(c, collapsed) {
    c.collapsed = collapsed;
    ctx.renderChats?.();
    try { await client.call({ _: "communities.toggleCommunityCollapsedInDialogs", community: c.input, ...(collapsed ? { collapsed: true } : {}) }); } catch (e) { c.collapsed = !collapsed; ctx.renderChats?.(); ctx.fail(e, "Not saved."); }
  }

  // ---- the chat list ------------------------------------------------------------------

  function chatList(listEl, shown, { query, folder }) {
    if (!known.size || folder) return;
    const groups = groupByCommunity(shown, [...known.values()]);
    for (const g of groups) {
      const c = g.community;
      const rows = g.chats.map((chat) => listEl.querySelector(`:scope > li[data-id="${CSS.escape(String(chat.id))}"]`)).filter(Boolean);
      if (!rows.length) continue;
      const folded = c.collapsed && !query;
      const toggle = el("button", { type: "button", class: "mw-icon-btn mw-tgc-fold", text: folded ? "›" : "⌄", title: folded ? "Show its chats" : "Fold its chats into this row", "aria-label": folded ? "Show the community's chats" : "Fold the community's chats", "aria-expanded": String(!folded), onclick: (e) => { e.stopPropagation(); void collapse(c, !c.collapsed); } });
      const unread = g.unread || g.mutedUnread;
      const head = el("li", { class: "mw-tgc-row" }, el("button", { type: "button", class: "tg-chat mw-tgc-open", onclick: () => openCommunity(c) },
        el("span", { class: "tg-chat-avatar mw-tgc-avatar", text: "◈", "aria-hidden": "true" }),
        el("span", { class: "tg-chat-meta" },
          el("span", { class: "tg-chat-top" }, el("span", { class: "tg-chat-name", text: c.title })),
          el("span", { class: "tg-chat-bottom" }, el("span", { class: "tg-chat-last", text: folded ? foldedPreview(g.chats.map((x) => x.displayName)) : `Community · ${g.chats.length} chat${g.chats.length === 1 ? "" : "s"}` }),
            unread ? el("span", { class: g.unread ? "tg-unread" : "tg-unread is-muted", text: String(unread), "aria-label": `${unread} unread` }) : null))), toggle);
      rows[0].before(head);
      let after = head;
      for (const row of rows) {
        row.classList.add("mw-tgc-member");
        row.hidden = folded;
        after.after(row);
        after = row;
      }
    }
  }

  // ---- the community page ----------------------------------------------------------------

  async function openCommunity(c) {
    showDialog(c.title, async (body, close) => {
      body.classList.add("mw-tgc-page");
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      let full;
      try { full = await client.call({ _: "channels.getFullChannel", channel: c.input }); } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "This community is not available.") })); return; }
      const info = full.fullChat || {};
      const chats = new Map((full.chats || []).map((x) => [String(x.id), x]));
      const fresh = communityOf(chats.get(c.id));
      if (fresh) Object.assign(c, { ...fresh, collapsed: c.collapsed });
      const links = (info.linkedPeers || []).map(linkedPeer).filter(Boolean);
      const notify = info.notifySettings || {};
      const muted = (notify.muteUntil || 0) > Date.now() / 1000;
      const note = el("p", { class: "mw-muted", role: "status" });
      const mine = new Map(ctx.chats().map((x) => [String(x.id), x]));

      const linkRow = (p) => {
        const raw = chats.get(p.rawId);
        const local = mine.get(p.key);
        const name = local?.displayName || rawName(raw);
        const row = el("div", { class: "mw-privacy-row" },
          el("span", {}, el("b", { text: `${raw?.broadcast ? "📢" : "👥"} ${name}` }), p.visible ? null : el("small", { class: "mw-muted", text: " · hidden from members" })),
          el("button", { type: "button", class: "mw-btn mw-ghost", text: local ? "Open" : p.canViewHistory ? "View" : "Join…", onclick: () => {
            if (local) { close(); void ctx.choose(p.key); return; }
            const peer = inputPeerOfRaw(raw);
            if (!peer) { note.textContent = "This chat is not available."; return; }
            if (p.canViewHistory) { close(); ctx.openPeer({ id: Number(p.key), name, kind: raw?.broadcast ? "channel" : "group", inputPeer: peer, username: raw?.username, canPost: false }); return; }
            confirm(`Join ${name}?`, "You'll become a member of this chat and see it in your chat list.", "Join", async () => {
              await client.call({ _: "channels.joinChannel", channel: { _: "inputChannel", channelId: raw.id, accessHash: raw.accessHash } });
              close();
              ctx.say(`You joined ${name}.`);
              ctx.reloadChats?.();
            });
          } }));
        if (c.admin) {
          const peer = inputPeerOfRaw(raw);
          if (peer) row.append(
            el("button", { type: "button", class: "mw-btn mw-ghost", text: p.visible ? "Hide" : "Show", onclick: async () => {
              try { await client.call({ _: "communities.togglePeerLink", community: c.input, peer, ...(p.visible ? { hidden: true } : { visible: true }) }); close(); void openCommunity(c); } catch (e) { note.textContent = sdk.telegramError(e, "Not changed."); }
            } }),
            el("button", { type: "button", class: "mw-btn mw-ghost is-danger", text: "Remove", onclick: () => confirm(`Remove ${name}?`, "The chat stays as it is but leaves this community.", "Remove", async () => {
              await client.call({ _: "communities.togglePeerLink", community: c.input, peer, deleted: true });
              close(); ctx.say(`${name} was removed from the community.`); void openCommunity(c);
            }) }));
        }
        return row;
      };

      const actions = el("div", { class: "mw-row" });
      if (c.left) actions.append(el("button", { type: "button", class: "mw-btn mw-primary", text: "Join community", onclick: async () => {
        try { await client.call({ _: "channels.joinChannel", channel: c.input }); c.left = false; close(); ctx.say(`You joined ${c.title}.`); void refresh(); } catch (e) { note.textContent = sdk.telegramError(e, "Not joined."); }
      } }));
      else actions.append(el("button", { type: "button", class: "mw-btn mw-ghost is-danger", text: "Leave community", onclick: () => confirm(`Leave ${c.title}?`, "You leave the community. Its chats you are a member of stay in your list.", "Leave", async () => {
        await client.call({ _: "channels.leaveChannel", channel: c.input });
        close(); ctx.say(`You left ${c.title}.`); void refresh();
      }) }));
      const muteSel = el("select", { "aria-label": "Notifications" }, el("option", { value: "", text: muted ? "🔕 Muted — change…" : "🔔 Notifications on — mute…" }),
        ...(muted ? [el("option", { value: "0", text: "Unmute" })] : MUTE_CHOICES.map(([t, s]) => el("option", { value: String(s), text: `Mute for ${t.toLowerCase()}` }))));
      muteSel.addEventListener("change", async () => {
        if (!muteSel.value) return;
        const secs = muteSel.value === "Infinity" ? Infinity : Number(muteSel.value);
        try {
          await client.call({ _: "account.updateNotifySettings", peer: { _: "inputNotifyCommunity", community: c.input }, settings: { _: "inputPeerNotifySettings", muteUntil: muteUntil(secs) } });
          ctx.say(secs ? "Community muted." : "Community unmuted.");
          close();
        } catch (e) { note.textContent = sdk.telegramError(e, "Not changed."); }
      });
      actions.append(muteSel,
        el("button", { type: "button", class: "mw-btn mw-ghost", text: "📌 Pin", onclick: async () => { try { await client.call({ _: "messages.toggleDialogPin", pinned: true, peer: { _: "inputDialogPeerCommunity", community: c.input } }); ctx.say("Pinned."); } catch (e) { note.textContent = sdk.telegramError(e, "Not pinned."); } } }),
        el("button", { type: "button", class: "mw-btn mw-ghost", text: c.collapsed ? "Show its chats in the list" : "Fold its chats in the list", onclick: () => { void collapse(c, !c.collapsed); close(); } }));

      const out = [
        info.about ? el("p", { text: info.about }) : null,
        el("small", { class: "mw-muted", text: `${links.length} linked chat${links.length === 1 ? "" : "s"}${info.adminsCount ? ` · ${info.adminsCount} admin${info.adminsCount === 1 ? "" : "s"}` : ""}` }),
        el("div", { class: "mw-contacts" }, links.length ? links.map(linkRow) : [el("p", { class: "mw-muted", text: "No chats are linked yet." })]),
        actions,
      ];
      if (c.admin) out.push(el("h4", { text: "Admin" }), el("div", { class: "mw-row" },
        el("button", { type: "button", class: "mw-btn mw-ghost", text: "✏ Edit…", onclick: () => edit(c, info) }),
        el("button", { type: "button", class: "mw-btn mw-ghost", text: "🔗 Link a chat…", onclick: () => linkChat(c) }),
        el("button", { type: "button", class: "mw-btn mw-ghost", text: `📥 Link requests${info.peerLinkRequestsPending ? ` (${info.peerLinkRequestsPending})` : ""}…`, onclick: () => requests(c) }),
        el("button", { type: "button", class: "mw-btn mw-ghost", text: "👤 Members…", onclick: () => member(c) })));
      out.push(note);
      body.replaceChildren(...out.filter(Boolean));
    });
  }

  function edit(c, info) {
    showDialog(`Edit ${c.title}`, (body, close) => {
      const title = el("input", { type: "text", value: c.title, maxlength: "128", "aria-label": "Name" });
      const about = el("textarea", { rows: "3", maxlength: "255", "aria-label": "Description" });
      about.value = info.about || "";
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(title, about, note, el("button", { type: "button", class: "mw-btn mw-primary", text: "Save", onclick: async () => {
        const problem = communityProblem(title.value, about.value);
        if (problem) { note.textContent = problem; return; }
        try {
          if (title.value.trim() !== c.title) await client.call({ _: "channels.editTitle", channel: c.input, title: title.value.trim() });
          if (about.value.trim() !== (info.about || "")) await client.call({ _: "messages.editChatAbout", peer: { _: "inputPeerChannel", channelId: c.input.channelId, accessHash: c.input.accessHash }, about: about.value.trim() });
          c.title = title.value.trim();
          close();
          ctx.say("Saved.");
          ctx.renderChats?.();
        } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
      } }));
    });
  }

  function linkChat(c) {
    showDialog(`Link a chat to ${c.title}`, (body, close) => {
      const own = ctx.chats().filter((x) => x.supergroup && (x.creator || x.adminRights) && String(x.communityId) !== c.id);
      const pick = el("select", { "aria-label": "Chat" }, own.map((x) => el("option", { value: String(x.id), text: x.displayName })));
      const visible = el("input", { type: "checkbox", checked: true });
      const note = el("p", { class: "mw-muted", role: "status" });
      if (!own.length) { body.append(el("p", { class: "mw-muted", text: "You don't own or admin a group or channel that could be linked." })); return; }
      body.append(pick, el("label", { class: "tg-check" }, visible, " Shown to members (hidden chats are only visible to admins)"), note,
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Link", onclick: async () => {
          const chat = ctx.chat(pick.value);
          try {
            await client.call({ _: "communities.togglePeerLink", community: c.input, peer: chat.inputPeer, ...(visible.checked ? { visible: true } : { hidden: true }) });
            close(); ctx.say(`${chat.displayName} is linked (or a request was sent to its owner).`); ctx.reloadChats?.();
          } catch (e) { note.textContent = sdk.telegramError(e, "Not linked."); }
        } }));
    });
  }

  function requests(c) {
    showDialog(`Link requests · ${c.title}`, async (body, close) => {
      const list = el("div", { class: "mw-contacts" }, el("p", { class: "mw-muted", text: "Loading…" }));
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(list, note);
      const load = async () => {
        try {
          const r = await client.call({ _: "communities.getPeerLinkRequests", community: c.input, offset: "", limit: 50 });
          const chats = new Map((r.chats || []).map((x) => [String(x.id), x]));
          const users = new Map((r.users || []).map((x) => [String(x.id), x]));
          const reqs = r.requests || [];
          if (!reqs.length) { list.replaceChildren(el("p", { class: "mw-muted", text: "No pending requests." })); return; }
          list.replaceChildren(...reqs.map((q) => {
            const raw = chats.get(String(q.peer?.channelId ?? q.peer?.chatId)) || users.get(String(q.peer?.userId));
            const peer = inputPeerOfRaw(raw);
            const answer = (reject) => async () => {
              if (!peer) return;
              try { await client.call({ _: "communities.togglePeerLinkRequestApproval", community: c.input, peer, ...(reject ? { reject: true } : {}) }); await load(); } catch (e) { note.textContent = sdk.telegramError(e, "Not answered."); }
            };
            return el("div", { class: "mw-privacy-row" },
              el("span", { text: `${rawName(raw)} · asked by ${rawName(users.get(String(q.requestedBy)))}${q.visible ? "" : " · hidden"}` }),
              el("button", { type: "button", class: "mw-btn mw-ghost", text: "Approve", onclick: answer(false) }),
              el("button", { type: "button", class: "mw-btn mw-ghost", text: "Decline", onclick: answer(true) }));
          }), el("div", { class: "mw-row" },
            el("button", { type: "button", class: "mw-btn mw-ghost", text: "Approve all", onclick: () => confirm("Approve all requests?", `All ${reqs.length}${r.totalCount > reqs.length ? `+ (${r.totalCount})` : ""} chats will be linked to ${c.title}.`, "Approve all", async () => { await client.call({ _: "communities.toggleAllPeerLinkRequestApproval", community: c.input }); close(); ctx.say("All requests approved."); }) }),
            el("button", { type: "button", class: "mw-btn mw-ghost is-danger", text: "Decline all", onclick: () => confirm("Decline all requests?", "None of the waiting chats will be linked.", "Decline all", async () => { await client.call({ _: "communities.toggleAllPeerLinkRequestApproval", community: c.input, reject: true }); close(); ctx.say("All requests declined."); }) })));
        } catch (e) { list.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Requests are not available.") })); }
      };
      await load();
    });
  }

  async function member(c, preset) {
    showDialog(`Members · ${c.title}`, (body) => {
      const q = el("input", { type: "text", placeholder: "@username", "aria-label": "Member's username", value: preset?.username ? `@${preset.username}` : "" });
      const out = el("div", { class: "mw-contacts" });
      const note = el("p", { class: "mw-muted", role: "status" });
      const look = async () => {
        out.replaceChildren(el("p", { class: "mw-muted", text: "Looking…" }));
        let participant = preset?.inputPeer || null;
        const name = q.value.trim().replace(/^@/, "");
        try {
          if (!participant || name !== preset?.username) participant = await client.resolvePeer(name);
          const r = await client.call({ _: "communities.getParticipantJoinedChats", community: c.input, participant });
          const chats = new Map((r.chats || []).map((x) => [String(x.id), x]));
          const line = (id, tag) => el("div", { class: "mw-privacy-row" }, el("span", { text: `${rawName(chats.get(String(id)))}${tag}` }));
          out.replaceChildren(...[...(r.creatorChatIds || []).map((id) => line(id, " · created")), ...(r.joinedChatIds || []).map((id) => line(id, ""))],
            el("div", { class: "mw-row" },
              el("button", { type: "button", class: "mw-btn mw-ghost is-danger", text: "Ban from the community", onclick: () => confirm(`Ban ${name || "this member"}?`, `They are removed from every chat of ${c.title} and can't rejoin until unbanned.`, "Ban", async () => { await client.call({ _: "communities.toggleParticipantBanned", community: c.input, participant }); note.textContent = "Banned."; }) }),
              el("button", { type: "button", class: "mw-btn mw-ghost", text: "Unban", onclick: async () => { try { await client.call({ _: "communities.toggleParticipantBanned", community: c.input, participant, unban: true }); note.textContent = "Unbanned."; } catch (e) { note.textContent = sdk.telegramError(e, "Not changed."); } } })));
          if (!(r.creatorChatIds || []).length && !(r.joinedChatIds || []).length) out.prepend(el("p", { class: "mw-muted", text: "Not in any of the community's chats." }));
        } catch (e) { out.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "That member was not found.") })); }
      };
      body.append(el("div", { class: "mw-row" }, q, el("button", { type: "button", class: "mw-btn mw-primary", text: "Look up", onclick: look })), out, note);
      if (preset) void look();
    });
  }

  function create(chat) {
    showDialog(`Create a community from ${chat.displayName}`, (body, close) => {
      const title = el("input", { type: "text", maxlength: "128", placeholder: "Community name", "aria-label": "Community name", value: chat.displayName });
      const about = el("textarea", { rows: "3", maxlength: "255", placeholder: "Description (optional)", "aria-label": "Description" });
      const hidden = el("input", { type: "checkbox" });
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(el("p", { class: "mw-muted", text: "A community groups your groups and channels under one name. This chat becomes its first linked chat." }), title, about,
        el("label", { class: "tg-check" }, hidden, ` Hide ${chat.displayName} from members`), note,
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Create", onclick: async () => {
          const problem = communityProblem(title.value, about.value);
          if (problem) { note.textContent = problem; return; }
          try {
            await client.call({ _: "communities.create", title: title.value.trim(), ...(about.value.trim() ? { about: about.value.trim() } : {}), peer: chat.inputPeer, ...(hidden.checked ? { hidden: true } : {}) });
            close(); ctx.say("Community created."); void refresh(); ctx.reloadChats?.();
          } catch (e) { note.textContent = sdk.telegramError(e, "The community was not created."); }
        } }));
    });
  }

  function addTo(chat) {
    const mine = [...known.values()].filter((c) => c.admin);
    if (!mine.length) { create(chat); return; }
    showDialog(`Add ${chat.displayName} to a community`, (body, close) => {
      const pick = el("select", { "aria-label": "Community" }, mine.map((c) => el("option", { value: c.id, text: c.title })));
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(pick, note, el("div", { class: "mw-row" },
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Add", onclick: async () => {
          const c = known.get(pick.value);
          try { await client.call({ _: "communities.togglePeerLink", community: c.input, peer: chat.inputPeer, visible: true }); close(); ctx.say(`${chat.displayName} was added to ${c.title}.`); ctx.reloadChats?.(); } catch (e) { note.textContent = sdk.telegramError(e, "Not added."); }
        } }),
        el("button", { type: "button", class: "mw-btn mw-ghost", text: "New community…", onclick: () => { close(); create(chat); } })));
    });
  }

  const refreshTimer = setInterval(() => { if (!document.hidden) void refresh(); }, 5 * 60 * 1000);
  signal?.addEventListener("abort", () => clearInterval(refreshTimer));

  return {
    chatList,
    chatMenu(chat, thread) {
      if (thread || chat.kind === "user") return [];
      const items = [];
      const c = chat.communityId != null ? known.get(String(chat.communityId)) : null;
      if (c) items.push({ label: `◈ Open community “${c.title}”`, run: () => openCommunity(c) });
      if (chat.supergroup && chat.creator && !c && loaded) items.push({ label: "◈ Add to a community…", run: () => addTo(chat) });
      return items;
    },
    messageMenu(message, chat) {
      const c = chat?.communityId != null ? known.get(String(chat.communityId)) : null;
      if (!c?.admin || message.isOutgoing || !message.sender?.inputPeer) return [];
      return [{ label: "◈ Member's chats in this community", run: () => member(c, { inputPeer: message.sender.inputPeer, username: message.sender.username }) }];
    },
    service(message) {
      const action = message.raw?.action;
      const text = communityService(action, message.sender?.displayName, known);
      if (!text) return null;
      const c = known.get(String(action.communityId));
      return c ? el("button", { type: "button", class: "mw-linklike", text, onclick: () => openCommunity(c) }) : el("span", { text });
    },
    dispose() { clearInterval(refreshTimer); },
  };
}
