// Posting and managing stories on the web, as in Telegram's apps (and
// app/ui/stories.js):
//   • "＋ Your story" in the story strip: post a photo or MP4 video (≤ 60 s)
//     with a caption, audience (everyone / contacts / close friends / selected
//     people, with "hide from"), lifetime, keep on profile and protect content,
//     as yourself or as a channel you run (stories.getChatsToSend)
//   • My stories: Active / Archive / On profile tabs; per story: viewers (with
//     reactions, contacts only, search), keep on profile or remove, pin to top,
//     copy link, delete (asks first)
//   • chat menu "Stories…" on your channels opens the same page for them
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { inputUserOf } from "./tl-peers.js";
import { STORY_PERIODS, storyAudience, storyPrivacy, storyProblem } from "./channel-tools.js";
import { probeVideo } from "./web-media.js";

export function installStoryPost(ctx) {
  const { client, sdk, signal } = ctx;
  const premium = Boolean(ctx.me?.isPremium);
  const strip = document.querySelector(".mw-stories");
  const mine = el("button", { type: "button", class: "mw-story-chip mw-story-mine", title: "Post a story or see yours", "aria-label": "Your story: post or manage", onclick: () => myStories() },
    el("span", { class: "mw-story-ring", text: "＋" }), el("small", { text: "Your story" }));
  if (strip) { strip.prepend(mine); new MutationObserver(() => { if (strip.firstChild !== mine) strip.prepend(mine); strip.hidden = false; }).observe(strip, { childList: true, attributes: true }); strip.hidden = false; }

  async function contactPicker(note) {
    const list = el("div", { class: "mw-contacts" }, el("p", { class: "mw-muted", text: "Loading contacts…" }));
    const chosen = new Map();
    try {
      const users = (await client.getContacts()).sort((a, b) => a.displayName.localeCompare(b.displayName));
      list.replaceChildren(...(users.length ? users.map((u) => el("label", { class: "tg-check" },
        el("input", { type: "checkbox", onchange: (e) => (e.target.checked ? chosen.set(String(u.id), u) : chosen.delete(String(u.id))) }), ` ${u.displayName}`)) : [el("p", { class: "mw-muted", text: "No contacts yet." })]));
    } catch (e) { list.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Contacts unavailable.") })); }
    return { node: el("div", {}, el("small", { class: "mw-muted", text: note }), list), users: () => [...chosen.values()].map((u) => u.inputPeer ? inputUserOf(u.inputPeer) || { _: "inputUser", userId: u.id, accessHash: u.raw?.accessHash } : { _: "inputUser", userId: u.id, accessHash: u.raw?.accessHash }) };
  }

  async function postAs() {
    const options = [{ label: "Me", peer: "me" }];
    try {
      const r = await client.call({ _: "stories.getChatsToSend" });
      for (const c of r.chats || []) if (c._ === "channel" && c.accessHash != null) options.push({ label: c.title, peer: { _: "inputPeerChannel", channelId: c.id, accessHash: c.accessHash } });
    } catch { /* only yourself */ }
    return options;
  }

  function post(preset) {
    showDialog("Post a story", async (body, close) => {
      const file = el("input", { type: "file", accept: "image/jpeg,image/png,video/mp4", "aria-label": "Photo or video" });
      const preview = el("div", { class: "mw-media-preview" });
      const caption = el("textarea", { rows: "2", maxlength: String(premium ? 2048 : 200), placeholder: "Caption", "aria-label": "Caption" });
      const as = el("select", { "aria-label": "Post as" });
      const audience = el("select", { "aria-label": "Who can see it" }, [["everyone", "Everyone"], ["contacts", "My contacts"], ["close", "Close friends"], ["selected", "Selected people"]].map(([v, t]) => el("option", { value: v, text: t })));
      const hours = el("select", { "aria-label": "Lifetime" }, STORY_PERIODS.map((h) => el("option", { value: String(h), text: `${h} hours${h !== 24 && !premium ? " (Premium)" : ""}`, disabled: h !== 24 && !premium })));
      hours.value = "24";
      const pinned = el("input", { type: "checkbox", checked: true });
      const protect = el("input", { type: "checkbox" });
      const note = el("p", { class: "mw-muted", role: "status" });
      const people = el("div", {});
      let picker = null;
      let probe = null;
      const peopleFor = async () => {
        const a = audience.value;
        picker = a === "close" ? null : await contactPicker(a === "selected" ? "Only these people can see the story:" : "Hide the story from:");
        people.replaceChildren(...(picker ? [picker.node] : [el("p", { class: "mw-muted", text: "Your close friends list is edited in the Telegram app." })]));
      };
      audience.addEventListener("change", peopleFor);
      file.addEventListener("change", async () => {
        const f = file.files[0];
        probe = null;
        preview.replaceChildren();
        if (!f) return;
        if (f.type === "video/mp4") {
          try { probe = await probeVideo(f); note.textContent = `${probe.width}×${probe.height} · ${Math.round(probe.duration)} s`; } catch (e) { note.textContent = e.message; }
        } else preview.append(el("img", { src: URL.createObjectURL(f), alt: "Story" }));
      });
      body.append(file, preview, caption,
        el("label", { class: "mw-privacy-row" }, el("span", { text: "Post as" }), as),
        el("label", { class: "mw-privacy-row" }, el("span", { text: "Who can see it" }), audience), people,
        el("label", { class: "mw-privacy-row" }, el("span", { text: "Stays up for" }), hours),
        el("label", { class: "tg-check" }, pinned, " Keep on my profile after it expires"),
        el("label", { class: "tg-check" }, protect, " Protect content (no screenshots or forwarding)"), note,
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Post", onclick: async (e) => {
          const f = file.files[0];
          const h = Number(hours.value);
          const problem = !f ? "Choose a photo or video." : storyProblem({ type: f.type, duration: probe?.duration || 0, size: f.size, hours: h, premium, caption: caption.value });
          if (problem) { note.textContent = problem; return; }
          let rules;
          try { rules = audience.value === "selected" ? storyPrivacy("selected", { allow: picker?.users() || [] }) : storyPrivacy(audience.value, { except: picker?.users() || [] }); } catch (x) { note.textContent = x.message; return; }
          e.currentTarget.disabled = true;
          note.textContent = "Uploading…";
          try {
            const bytes = new Uint8Array(await f.arrayBuffer());
            const media = f.type === "video/mp4"
              ? { type: "video", file: bytes, fileName: f.name, fileMime: "video/mp4", duration: Math.round(probe?.duration || 0), width: probe?.width, height: probe?.height, supportsStreaming: true, ...(probe?.thumb ? { thumb: probe.thumb } : {}) }
              : { type: "photo", file: bytes, fileName: f.name, fileMime: f.type };
            const target = (await postAs()).find((o) => o.label === as.value) || { peer: "me" };
            await client.sendStory({ peer: target.peer, media, caption: caption.value.trim() ? ctx.parseFormatting(caption.value) : undefined, privacyRules: rules, period: h * 3600, pinned: pinned.checked, forbidForwards: protect.checked });
            close();
            ctx.say("Story posted.");
          } catch (x) { note.textContent = sdk.telegramError(x, "The story was not posted."); e.currentTarget.disabled = false; }
        } }));
      as.replaceChildren(...(await postAs()).map((o) => el("option", { value: o.label, text: o.label })));
      if (preset) as.value = preset;
      await peopleFor();
    });
  }

  async function thumbUrl(story) {
    const media = story.media;
    const loc = media?.type === "photo" ? (media.getThumbnail?.("m") || media.getThumbnail?.("x") || media) : media?.thumbnails?.find?.((t) => !t.isVideo) || null;
    if (!loc) return null;
    try { return URL.createObjectURL(new Blob([await client.downloadAsBuffer(loc, { abortSignal: signal })], { type: "image/jpeg" })); } catch { return null; }
  }

  function viewers(peer, story) {
    showDialog(`Viewers · story ${story.id}`, (body) => {
      const q = el("input", { type: "search", placeholder: "Search viewers", "aria-label": "Search viewers" });
      const contacts = el("input", { type: "checkbox" });
      const reactions = el("input", { type: "checkbox" });
      const list = el("div", { class: "mw-contacts" });
      let offset;
      const load = async (more = false) => {
        if (!more) { offset = undefined; list.replaceChildren(el("p", { class: "mw-muted", text: "Loading…" })); }
        try {
          const r = await client.getStoryViewers(peer, story.id, { query: q.value.trim() || undefined, onlyContacts: contacts.checked, sortBy: reactions.checked ? "reaction" : "date", offset, limit: 50 });
          if (!more) list.replaceChildren();
          const rows = (r.viewers || []).map((v) => el("div", { class: "mw-privacy-row" },
            el("span", { text: `${v.reaction?.emoji || v.reaction?.emoticon || ""} ${v.peer?.displayName || v.user?.displayName || "Someone"}`.trim() }),
            el("small", { class: "mw-muted", text: v.date instanceof Date ? v.date.toLocaleString() : "" })));
          list.append(...(rows.length || more ? rows : [el("p", { class: "mw-muted", text: "No viewers yet." })]));
          offset = r.next;
          if (offset) list.append(el("button", { type: "button", class: "mw-btn mw-ghost", text: "More", onclick: (e) => { e.currentTarget.remove(); void load(true); } }));
          if (r.total != null) list.prepend(el("small", { class: "mw-muted", text: `${r.total} view${r.total === 1 ? "" : "s"}${r.reactionsCount ? ` · ${r.reactionsCount} reaction${r.reactionsCount === 1 ? "" : "s"}` : ""}` }));
        } catch (e) { list.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Viewers are not available (Premium keeps them for 24 hours after a story expires).") })); }
      };
      let t;
      q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(load, 300); });
      contacts.addEventListener("change", () => load());
      reactions.addEventListener("change", () => load());
      body.append(q, el("label", { class: "tg-check" }, contacts, " Contacts only"), el("label", { class: "tg-check" }, reactions, " Reactions first"), list);
      void load();
    });
  }

  function storyActions(peer, story, refresh) {
    const act = (fn, done) => async () => { try { await fn(); ctx.say(done); refresh(); } catch (e) { ctx.fail(e, "That didn't work."); } };
    const id = story.id;
    return [
      el("button", { type: "button", class: "mw-btn mw-ghost", text: "👁 Viewers", onclick: () => viewers(peer, story) }),
      el("button", { type: "button", class: "mw-btn mw-ghost", text: story.isPinned || story.raw?.pinned ? "Remove from profile" : "Keep on profile",
        onclick: act(() => client.call({ _: "stories.togglePinned", peer: peerOf(peer), id: [id], pinned: !(story.isPinned || story.raw?.pinned) }), "Saved.") }),
      el("button", { type: "button", class: "mw-btn mw-ghost", text: "📌 Pin to top", onclick: act(() => client.call({ _: "stories.togglePinnedToTop", peer: peerOf(peer), id: [id] }), "Pinned to the top of your profile (up to 3).") }),
      el("button", { type: "button", class: "mw-btn mw-ghost", text: "🔗 Copy link", onclick: async () => {
        try { const r = await client.call({ _: "stories.exportStoryLink", peer: peerOf(peer), id }); await navigator.clipboard.writeText(r.link); ctx.say("Link copied."); } catch (e) { ctx.fail(e, "No link for this story."); }
      } }),
      el("button", { type: "button", class: "mw-btn mw-ghost is-danger", text: "Delete", onclick: () => showDialog("Delete this story?", (b, close) => b.append(
        el("p", { text: "It is removed for everyone, including from your profile. This can't be undone." }),
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Delete story", onclick: async () => { close(); await act(() => client.call({ _: "stories.deleteStories", peer: peerOf(peer), id: [id] }), "Story deleted.")(); } }))) }),
    ];
  }

  const peerOf = (peer) => (peer === "me" ? { _: "inputPeerSelf" } : peer);

  function myStories(peer = "me", title = "My stories") {
    showDialog(title, (body) => {
      const tabs = el("div", { class: "mw-pick-tabs", role: "tablist" });
      const grid = el("div", { class: "mw-story-grid" });
      const urls = [];
      const show = async (tab) => {
        for (const b of tabs.children) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
        grid.replaceChildren(el("p", { class: "mw-muted", text: "Loading…" }));
        try {
          const list = tab === "active" ? ((await client.getPeerStories(peer))?.stories || []) : [...(await client.getProfileStories(peer, { kind: tab === "archive" ? "archived" : "pinned", limit: 60 }))];
          if (!list.length) { grid.replaceChildren(el("p", { class: "mw-muted", text: tab === "active" ? "No active stories." : tab === "archive" ? "The archive is empty." : "No stories on the profile." })); return; }
          grid.replaceChildren(...list.map((story) => {
            const tile = el("div", { class: "mw-story-tile" },
              el("div", { class: "mw-story-thumb", text: story.media?.type === "video" ? "▶" : "🖼" }),
              el("small", { class: "mw-muted", text: `${story.date instanceof Date ? story.date.toLocaleDateString() : ""} · ${storyAudience(story)}${story.interactions?.viewsCount != null ? ` · 👁 ${story.interactions.viewsCount}` : ""}` }),
              el("div", { class: "mw-row" }, storyActions(peer, story, () => show(tab))));
            thumbUrl(story).then((u) => { if (u) { urls.push(u); tile.firstChild.replaceChildren(el("img", { src: u, alt: story.caption || "Story" })); } });
            return tile;
          }));
        } catch (e) { grid.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Stories are not available.") })); }
      };
      tabs.append(...[["active", "Active"], ["archive", "Archive"], ["pinned", "On profile"]].map(([k, t]) => el("button", { type: "button", role: "tab", "data-tab": k, text: t, onclick: () => show(k) })));
      body.append(el("button", { type: "button", class: "mw-btn mw-primary", text: "＋ Post a story", onclick: () => post(peer === "me" ? "Me" : title.replace(/^Stories · /, "")) }), tabs, grid);
      void show("active");
      new MutationObserver((_, o) => { if (!body.isConnected) { o.disconnect(); urls.forEach(URL.revokeObjectURL); } }).observe(document.body, { childList: true });
    });
  }

  return {
    chatMenu(chat, thread) {
      if (thread || chat.kind !== "channel" || !(chat.creator || chat.adminRights?.postStories)) return [];
      return [{ label: "📸 Stories…", run: () => myStories(chat.inputPeer, `Stories · ${chat.displayName}`) }];
    },
    dispose() { mine.remove(); },
  };
}
