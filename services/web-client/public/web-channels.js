// Channel and group tools on the web, as in Telegram's apps (and
// app/ui/channels.js):
//   • Statistics… (channels and supergroups you admin): metric tiles and SVG
//     charts from stats.getBroadcastStats / getMegagroupStats, async graphs
//     loaded on demand, legend toggles; Post statistics from a message menu
//   • Boosts…: level and progress, your boost slots, boost with confirmation,
//     boosters (admins), the boost link; t.me/boost/… links open it
//   • giveaway messages: a 🎁 card, tap for prizes, dates and your status
//   • Welcome messages… (owners and admins): list, add, edit, delete (asks first)
//   • 📰 News feed: the latest posts of your most active channels in one
//     list, newest first, with per-channel hide; Similar channels… in menus
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { inputChannelOf } from "./tl-peers.js";
import { boostProgress, canWelcome, compact, feedChannels, giveawayCard, giveawayStatus, linePath, mergeFeed, metric, parseBoostLink, parseGraph, pickBoostSlot, statsDc } from "./channel-tools.js";

const HIDDEN_KEY = "mw-feed-hidden";
const BROADCAST_GRAPHS = [["growthGraph", "Growth"], ["followersGraph", "Followers"], ["muteGraph", "Notifications"], ["topHoursGraph", "Views by hour"], ["interactionsGraph", "Interactions"], ["viewsBySourceGraph", "Views by source"], ["newFollowersBySourceGraph", "New followers by source"], ["languagesGraph", "Languages"], ["reactionsByEmotionGraph", "Reactions"], ["storyInteractionsGraph", "Story interactions"]];
const MEGAGROUP_GRAPHS = [["growthGraph", "Growth"], ["membersGraph", "Members"], ["newMembersBySourceGraph", "New members by source"], ["languagesGraph", "Languages"], ["messagesGraph", "Messages"], ["actionsGraph", "Actions"], ["topHoursGraph", "Activity by hour"], ["weekdaysGraph", "Activity by weekday"]];

export function installChannels(ctx) {
  const { client, sdk } = ctx;

  /** A stats call, retried on the data centre Telegram names (STATS_MIGRATE). */
  async function statsCall(req) {
    try { return await client.call(req); } catch (e) {
      const dc = statsDc(e);
      if (!dc) throw e;
      return client.call(req, { dcId: dc });
    }
  }

  function chart(graph, title) {
    const box = el("figure", { class: "mw-chart" }, el("figcaption", { text: title }));
    const draw = (g) => {
      const parsed = g?._ === "statsGraph" ? parseGraph(g.json?.data) : null;
      if (!parsed) { box.append(el("p", { class: "mw-muted", text: g?._ === "statsGraphError" ? g.error : "No data." })); return; }
      const W = 320;
      const H = 120;
      const off = new Set();
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
      svg.setAttribute("class", "mw-chart-svg");
      svg.setAttribute("role", "img");
      const legend = el("div", { class: "mw-chart-legend" });
      const readout = el("small", { class: "mw-muted" });
      const render = () => {
        svg.replaceChildren();
        const shown = parsed.series.filter((s) => !off.has(s.key));
        const all = shown.flatMap((s) => s.values);
        const max = Math.max(1, ...all);
        // Lines are drawn between their lowest and highest value, as in Telegram's charts.
        const min = parsed.kind === "line" && all.length ? Math.min(...all) : 0;
        for (const s of shown) {
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", parsed.scaled ? linePath(s.values, W, H, Math.max(...s.values), parsed.kind === "line" ? Math.min(...s.values) : 0) : linePath(s.values, W, H, max, min));
          path.setAttribute("fill", "none");
          path.setAttribute("stroke", s.color || "currentColor");
          path.setAttribute("stroke-width", "1.5");
          svg.append(path);
        }
        svg.setAttribute("aria-label", `${title}: ${shown.map((s) => `${s.name} ${compact(s.values.at(-1))}`).join(", ")}`);
      };
      svg.addEventListener("pointermove", (e) => {
        const r = svg.getBoundingClientRect();
        const n = parsed.x.length || parsed.series[0].values.length;
        const i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1))));
        const when = parsed.x[i] ? new Date(parsed.x[i]).toLocaleDateString() : "";
        readout.textContent = `${when} ${parsed.series.filter((s) => !off.has(s.key)).map((s) => `${s.name}: ${compact(s.values[i])}`).join(" · ")}`;
      });
      for (const s of parsed.series) {
        const b = el("button", { type: "button", class: "mw-chart-key", text: s.name, "aria-pressed": "true", onclick: () => { off.has(s.key) ? off.delete(s.key) : off.add(s.key); b.setAttribute("aria-pressed", String(!off.has(s.key))); render(); } });
        if (s.color) b.style.borderColor = s.color;
        legend.append(b);
      }
      render();
      box.append(svg, legend, readout);
    };
    if (graph?._ === "statsGraphAsync") {
      const load = el("button", { type: "button", class: "mw-btn mw-ghost", text: "Load chart", onclick: async () => {
        load.disabled = true;
        try { const g = await statsCall({ _: "stats.loadAsyncGraph", token: graph.token }); load.remove(); draw(g); } catch (e) { load.disabled = false; ctx.fail(e, "The chart could not be loaded."); }
      } });
      box.append(load);
    } else draw(graph);
    return box;
  }

  function statistics(chat) {
    showDialog(`Statistics · ${chat.displayName}`, async (body) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const channel = inputChannelOf(chat.inputPeer);
        const broadcast = chat.kind === "channel";
        const s = await statsCall(broadcast ? { _: "stats.getBroadcastStats", channel } : { _: "stats.getMegagroupStats", channel });
        const tiles = (broadcast
          ? [["followers", "Followers"], ["viewsPerPost", "Views per post"], ["sharesPerPost", "Shares per post"], ["reactionsPerPost", "Reactions per post"], ["viewsPerStory", "Views per story"]]
          : [["members", "Members"], ["messages", "Messages"], ["viewers", "Viewing members"], ["posters", "Posting members"]])
          .map(([k, label]) => { const m = metric(s[k]); return m ? el("div", { class: "mw-metric" }, el("b", { text: m.value }), el("small", { class: m.up ? "is-up" : "is-down", text: m.change }), el("span", { class: "mw-muted", text: label })) : null; })
          .filter(Boolean);
        if (broadcast && s.enabledNotifications?.total) tiles.push(el("div", { class: "mw-metric" }, el("b", { text: `${((s.enabledNotifications.part / s.enabledNotifications.total) * 100).toFixed(1)}%` }), el("span", { class: "mw-muted", text: "Notifications on" })));
        const period = s.period ? `${new Date(s.period.minDate * 1000).toLocaleDateString()} – ${new Date(s.period.maxDate * 1000).toLocaleDateString()}` : "";
        body.replaceChildren(el("small", { class: "mw-muted", text: period }), el("div", { class: "mw-metrics" }, tiles),
          ...(broadcast ? BROADCAST_GRAPHS : MEGAGROUP_GRAPHS).filter(([k]) => s[k]).map(([k, t]) => chart(s[k], t)));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Statistics are available to admins of channels and large groups.") })); }
    });
  }

  function postStats(message) {
    showDialog("Post statistics", async (body) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const s = await statsCall({ _: "stats.getMessageStats", channel: inputChannelOf(message.chat.inputPeer), msgId: message.id });
        body.replaceChildren(el("div", { class: "mw-metrics" },
          el("div", { class: "mw-metric" }, el("b", { text: compact(message.raw?.views || 0) }), el("span", { class: "mw-muted", text: "Views" })),
          el("div", { class: "mw-metric" }, el("b", { text: compact(message.raw?.forwards || 0) }), el("span", { class: "mw-muted", text: "Shares" }))),
        chart(s.viewsGraph, "Views"), chart(s.reactionsByEmotionGraph, "Reactions"));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "No statistics for this post.") })); }
    });
  }

  // ---- boosts --------------------------------------------------------------------------

  function boosts(peer, name, admin) {
    showDialog(`Boosts · ${name}`, async (body, close) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const status = await client.call({ _: "premium.getBoostsStatus", peer });
        const p = boostProgress(status);
        const bar = el("div", { class: "tg-poll-bar" }, el("i"));
        bar.firstChild.style.width = `${p.percent}%`;
        const note = el("p", { class: "mw-muted", role: "status" });
        const out = [
          el("p", {}, el("b", { text: `Level ${p.level}` }), ` · ${p.boosts} boost${p.boosts === 1 ? "" : "s"}${p.max ? "" : ` · ${p.left} more for level ${p.level + 1}`}`), bar,
          status.myBoost ? el("p", { class: "mw-muted", text: "You boost this chat." }) : null,
          el("button", { type: "button", class: "mw-btn mw-ghost", text: "🔗 Copy boost link", onclick: async () => { await navigator.clipboard.writeText(status.boostUrl); ctx.say("Boost link copied."); } }),
          el("button", { type: "button", class: "mw-btn mw-primary", text: "⚡ Boost", onclick: async () => {
            try {
              const mine = await client.call({ _: "premium.getMyBoosts" });
              const slot = pickBoostSlot(mine.myBoosts);
              if (slot == null) { note.textContent = ctx.me?.isPremium ? "All your boosts are in use or cooling down." : "Boosting needs Telegram Premium."; return; }
              const used = mine.myBoosts.find((b) => b.slot === slot && b.peer);
              showDialog("Boost this chat?", (b, done) => b.append(
                el("p", { text: used ? "This moves one of your boosts from another chat to this one. The other chat loses it." : `This uses one of your boost slots on ${name}.` }),
                el("button", { type: "button", class: "mw-btn mw-primary", text: "Boost", onclick: async () => {
                  done();
                  try { await client.call({ _: "premium.applyBoost", slots: [slot], peer }); close(); ctx.say(`You boosted ${name}.`); } catch (x) { ctx.fail(x, "Not boosted."); }
                } })));
            } catch (x) { note.textContent = sdk.telegramError(x, "Your boosts are not available."); }
          } }),
          note,
        ];
        if (admin) {
          const list = el("div", { class: "mw-contacts" });
          out.push(el("h4", { text: "Boosters" }), list);
          try {
            const r = await client.call({ _: "premium.getBoostsList", peer, offset: "", limit: 50 });
            const users = new Map((r.users || []).map((u) => [String(u.id), u]));
            list.append(...(r.boosts?.length ? r.boosts.map((bst) => el("div", { class: "mw-privacy-row" },
              el("span", { text: `${bst.gift ? "🎁 " : ""}${[users.get(String(bst.userId))?.firstName, users.get(String(bst.userId))?.lastName].filter(Boolean).join(" ") || (bst.giveaway ? "Giveaway" : "Someone")}${bst.multiplier > 1 ? ` ×${bst.multiplier}` : ""}` }),
              el("small", { class: "mw-muted", text: `until ${new Date(bst.expires * 1000).toLocaleDateString()}` }))) : [el("p", { class: "mw-muted", text: "No boosts yet." })]));
          } catch (x) { list.append(el("p", { class: "mw-muted", text: sdk.telegramError(x, "Boosters are not available.") })); }
        }
        body.replaceChildren(...out.filter(Boolean));
      } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Boosts are not available for this chat.") })); }
    });
  }

  // ---- giveaways -----------------------------------------------------------------------

  function giveawayCardEl(message) {
    const card = giveawayCard(message.raw?.media);
    if (!card) return null;
    return el("button", { type: "button", class: "tg-giveaway", onclick: () => giveawayInfo(message, card) },
      el("b", { text: card.title }), ...card.lines.map((l) => el("small", { text: l })), el("small", { class: "mw-muted", text: "Tap for details" }));
  }

  function giveawayInfo(message, card) {
    showDialog(card.title.replace(/^🎁 /, ""), async (body) => {
      body.append(...card.lines.map((l) => el("p", { text: l })));
      const status = el("p", { class: "mw-muted", text: "Checking your status…" });
      body.append(status);
      try { status.textContent = giveawayStatus(await client.call({ _: "payments.getGiveawayInfo", peer: message.chat.inputPeer, msgId: message.id })); } catch (e) { status.textContent = sdk.telegramError(e, "Your status is not available."); }
    });
  }

  // ---- welcome messages ------------------------------------------------------------------

  function welcome(chat) {
    showDialog(`Welcome messages · ${chat.displayName}`, async (body) => {
      const list = el("div", { class: "mw-contacts" });
      const text = el("textarea", { rows: "3", maxlength: "4096", placeholder: "A message new members see when they join", "aria-label": "Welcome message" });
      const note = el("p", { class: "mw-muted", role: "status" });
      let editing = null;
      const save = el("button", { type: "button", class: "mw-btn mw-primary", text: "Add", onclick: async () => {
        const f = ctx.parseFormatting(text.value);
        if (!f.text.trim()) { note.textContent = "Write the message first."; return; }
        try {
          if (editing) await client.call({ _: "ephemeral.editMessage", welcome: true, peer: chat.inputPeer, receiverId: { _: "inputUserEmpty" }, id: editing, message: f.text, entities: f.entities });
          else await client.call({ _: "ephemeral.sendMessage", welcome: true, peer: chat.inputPeer, receiverId: { _: "inputUserEmpty" }, message: f.text, entities: f.entities, randomId: sdk.randomLong() });
          text.value = "";
          editing = null;
          save.textContent = "Add";
          await load();
        } catch (e) { note.textContent = sdk.telegramError(e, "Not saved."); }
      } });
      const load = async () => {
        try {
          const r = await client.call({ _: "ephemeral.getWelcomeMessages", peer: chat.inputPeer, hash: sdk.longZero });
          const msgs = r.messages || [];
          list.replaceChildren(...(msgs.length ? msgs.map((m) => el("div", { class: "mw-privacy-row" }, el("span", { text: m.message.slice(0, 200) || "(media)" }),
            el("button", { type: "button", class: "mw-btn mw-ghost", text: "Edit", onclick: () => { editing = m.id; text.value = m.message; save.textContent = "Save"; text.focus(); } }),
            el("button", { type: "button", class: "mw-btn mw-ghost", text: "Delete", onclick: () => showDialog("Delete this welcome message?", (b, close) => b.append(
              el("p", { text: "New members will no longer see it." }),
              el("button", { type: "button", class: "mw-btn mw-primary", text: "Delete", onclick: async () => { close(); try { await client.call({ _: "ephemeral.deleteWelcomeMessage", peer: chat.inputPeer, id: m.id }); await load(); } catch (e) { note.textContent = sdk.telegramError(e, "Not deleted."); } } }))) }))) : [el("p", { class: "mw-muted", text: "No welcome messages yet." })]));
        } catch (e) { list.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Welcome messages are not available here.") })); }
      };
      body.append(el("p", { class: "mw-muted", text: "Shown privately to each new member when they join." }), list, text, save, note);
      await load();
    });
  }

  // ---- news feed and similar channels ------------------------------------------------------

  const hidden = new Set(JSON.parse(localStorage.getItem(HIDDEN_KEY) || "[]"));
  const saveHidden = () => localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hidden]));

  function feed() {
    showDialog("📰 News feed", async (body) => {
      const list = el("div", { class: "mw-feed" }, el("p", { class: "mw-muted", text: "Loading your channels…" }));
      body.append(el("p", { class: "mw-muted", text: "The latest posts from the channels you follow, newest first." }), list);
      const channels = feedChannels(ctx.chats()).filter((c) => !hidden.has(String(c.id)));
      const lists = [];
      for (let i = 0; i < channels.length; i += 5) {
        lists.push(...await Promise.all(channels.slice(i, i + 5).map(async (c) => {
          try {
            const h = await client.getHistory(c.inputPeer, { limit: 4 });
            return [...h].map((m) => ({ chatId: c.id, chat: c, id: m.id, date: m.date instanceof Date ? m.date.getTime() : 0, text: m.text || (m.media ? "📎 Media" : ""), groupedId: m.groupedId ? String(m.groupedId) : null, views: m.raw?.views }));
          } catch { return []; }
        })));
      }
      const posts = mergeFeed(lists, hidden);
      if (!posts.length) { list.replaceChildren(el("p", { class: "mw-muted", text: "No posts yet. Join some channels." })); return; }
      list.replaceChildren(...posts.map((p) => el("article", { class: "mw-feed-post" },
        el("header", {}, el("b", { text: p.chat.displayName }), el("small", { class: "mw-muted", text: ` · ${new Date(p.date).toLocaleString()}${p.views ? ` · 👁 ${compact(p.views)}` : ""}` }),
          el("button", { type: "button", class: "mw-btn mw-ghost", text: "Hide channel", onclick: () => { hidden.add(String(p.chatId)); saveHidden(); for (const a of list.querySelectorAll(`[data-chat="${p.chatId}"]`)) a.remove(); } })),
        el("p", { text: p.text.slice(0, 600) }),
        el("button", { type: "button", class: "mw-btn mw-ghost", text: "Open", onclick: () => { document.querySelector(".tg-dialog-back")?.remove(); ctx.openPeer({ id: p.chatId, name: p.chat.displayName, kind: "channel", jump: p.id }); } }))));
      for (const [i, a] of [...list.children].entries()) a.dataset.chat = String(posts[i].chatId);
      if (hidden.size) body.append(el("button", { type: "button", class: "mw-btn mw-ghost", text: `Show ${hidden.size} hidden channel${hidden.size === 1 ? "" : "s"} again`, onclick: () => { hidden.clear(); saveHidden(); ctx.say("Hidden channels are back in the feed."); } }));
    });
  }

  function similar(chat) {
    showDialog(`Similar to ${chat.displayName}`, async (body) => {
      try {
        const r = await client.call({ _: "channels.getChannelRecommendations", channel: inputChannelOf(chat.inputPeer) });
        const chans = (r.chats || []).filter((c) => c._ === "channel");
        body.append(...(chans.length ? chans.map((c) => el("button", { type: "button", class: "tg-chat mw-person", onclick: () => { document.querySelector(".tg-dialog-back")?.remove(); ctx.openPeer({ id: -1000000000000 - Number(c.id), name: c.title, kind: c.megagroup ? "group" : "channel", inputPeer: { _: "inputPeerChannel", channelId: c.id, accessHash: c.accessHash }, username: c.username, canPost: false }); } },
          el("span", { class: "tg-chat-meta" }, el("b", { text: c.title }), el("span", { class: "mw-muted", text: [c.username ? `@${c.username}` : "", c.participantsCount ? `${compact(c.participantsCount)} subscribers` : ""].filter(Boolean).join(" · ") })))) : [el("p", { class: "mw-muted", text: "No recommendations." })]));
      } catch (e) { body.append(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Recommendations are not available.") })); }
    });
  }

  const feedBtn = el("button", { type: "button", class: "mw-icon-btn", title: "News feed", "aria-label": "News feed", text: "📰", onclick: feed });
  document.getElementById("reload-chats")?.before(feedBtn);

  // t.me/boost/… and t.me/name?boost links in messages open the boost page.
  const openBoostLink = (href) => {
    const boost = parseBoostLink(href);
    if (!boost?.username) return false;
    client.resolvePeer(boost.username).then((peer) => boosts(peer, `@${boost.username}`, false), (e) => ctx.fail(e, "That channel was not found."));
    return true;
  };
  ctx.messagesEl.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href]");
    if (a && openBoostLink(a.href)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, { capture: true, signal: ctx.signal });

  const isAdmin = (chat) => Boolean(chat.creator || chat.adminRights);
  return {
    renderMedia: giveawayCardEl,
    chatMenu(chat, thread) {
      if (thread || chat.kind === "user") return [];
      const items = [];
      if (chat.supergroup && isAdmin(chat)) items.push({ label: "📈 Statistics…", run: () => statistics(chat) });
      if (chat.supergroup) items.push({ label: "⚡ Boosts…", run: () => boosts(chat.inputPeer, chat.displayName, isAdmin(chat)) });
      if (canWelcome(chat)) items.push({ label: "👋 Welcome messages…", run: () => welcome(chat) });
      if (chat.kind === "channel") items.push({ label: "🔎 Similar channels…", run: () => similar(chat) });
      return items;
    },
    messageMenu(message, chat) {
      return chat?.kind === "channel" && isAdmin(chat) && message.raw?.views != null ? [{ label: "📈 Post statistics", run: () => postStats(message) }] : [];
    },
    dispose() { feedBtn.remove(); },
  };
}
