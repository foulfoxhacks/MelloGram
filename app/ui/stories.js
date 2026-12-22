// Stories (view, react, reply, post photos and videos with privacy lists, edit,
// archive, profile highlights, viewers, channel stories) and the sponsored
// messages Telegram's API terms require third-party apps to show in channels.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const Act = () => window.MelloGram.Actions;
  const $ = (id) => document.getElementById(id);
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const fail = (e) => UI.toast(String(e?.message || e), "error");

  // ---- sponsored messages ---------------------------------------------------------

  const asked = new Map(); // chat id -> { at, list }: Telegram asks clients to reuse a result for 5 minutes
  const seen = new Set();
  const slot = h("div", { class: "mg-sponsored", hidden: true });
  document.querySelector(".mg-composer").before(slot);

  // A view counts once the message is really on screen.
  const watcher = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const id = e.target.dataset.sponsored;
      if (!e.isIntersecting || document.hidden || seen.has(id)) continue;
      seen.add(id);
      call("sponsored_event", { id, clicked: false }).catch(() => seen.delete(id));
    }
  }, { threshold: 0.9 });

  async function openSponsored(ad) {
    call("sponsored_event", { id: ad.id, clicked: true }).catch(() => {});
    try {
      if (Act().isTelegramLink(ad.url) && await Act().openLink(ad.url)) return;
      if (/^https?:\/\//i.test(ad.url) && await UI.confirm("Open this link?", ad.url, "Open")) window.open(ad.url, "_blank", "noopener");
    } catch (e) { fail(e); }
  }

  Hooks.chatOpen.add(async (chat) => {
    slot.hidden = true;
    watcher.disconnect();
    if (chat.kind !== "channel" && !chat.bot) return;
    let hit = asked.get(chat.id);
    if (!hit || Date.now() - hit.at > 5 * 60e3) {
      hit = { at: Date.now(), list: await call("list_sponsored", { chatId: chat.id }).catch(() => []) };
      asked.set(chat.id, hit);
    }
    const ad = hit.list[0];
    if (!ad || App().currentChat()?.id !== chat.id) return;
    slot.replaceChildren(h("small", { class: "mg-muted", text: ad.recommended ? "Recommended" : "Sponsored" }), h("b", { text: ad.title }), h("div", { text: ad.text }),
      ad.info ? h("small", { class: "mg-muted", text: ad.info }) : "",
      h("button", { class: "mg-btn mg-small", text: ad.button || "Open", onclick: () => openSponsored(ad) }));
    slot.dataset.sponsored = ad.id;
    slot.hidden = false;
    watcher.observe(slot);
  });

  // ---- story strip ------------------------------------------------------------------

  const strip = h("div", { class: "mg-stories", hidden: true, role: "list", "aria-label": "Stories" });
  ($("chat-list") || document.querySelector(".mg-chat-list"))?.before(strip);
  let peers = [];

  const pref = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
  const shown = () => pref("mg-stories", "on") !== "off";
  // Watching without read receipts: MelloGram simply doesn't report the view.
  const quiet = () => pref("mg-stories-quiet", "off") === "on";
  const me = () => App().me();
  /** Story commands take no chat id for your own profile. */
  const ctxOf = (person) => (person && String(person.id) !== String(me()?.id) ? person.id : null);
  const AUDIENCES = [["everybody", "Everyone"], ["contacts", "My contacts"], ["close-friends", "Close friends"], ["selected", "Selected people"]];
  const audienceName = (a) => (AUDIENCES.find(([v]) => v === a) || [null, "Unknown audience"])[1];
  const PERIODS = [[21600, "6 hours"], [43200, "12 hours"], [86400, "24 hours"], [172800, "48 hours"]];
  const when = (t) => new Date(t * 1000).toLocaleString();

  async function refresh() {
    if (!shown()) { strip.hidden = true; return; }
    try { peers = await call("list_stories"); } catch { return; /* signed out or offline: keep what is there */ }
    strip.hidden = false;
    const own = h("button", { class: "mg-story mg-story-own", role: "listitem", title: "Your stories", onclick: (e) => ownMenu(e) }, h("span", { class: "mg-avatar mg-story-plus", text: "+" }), h("span", { text: "Your story" }));
    strip.replaceChildren(own, ...peers.map((p, i) => h("button", { class: `mg-story${p.unseen ? " mg-unseen" : ""}`, role: "listitem", title: p.person.name, onclick: () => view(i) }, App().avatar(p.person.name, p.person.id, p.person.photo), h("span", { text: p.person.name }))));
  }

  function ownMenu(e) {
    // The click would otherwise reach the document and close the menu at once.
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    UI.contextMenu(r.left, r.bottom, [
      { label: "Post a story…", onClick: () => post() },
      { label: "My stories and archive…", onClick: () => manage(null) },
      { label: "Stealth mode…", onClick: stealthDialog },
      { label: quiet() ? "Report story views again" : "Watch without reporting views", onClick: () => { localStorage.setItem("mg-stories-quiet", quiet() ? "off" : "on"); UI.toast(quiet() ? "Stories you watch won't be marked as seen" : "Stories you watch are marked as seen again", "info"); } },
    ]);
  }

  /** Shows stories. `list` is [{ person, stories }]; defaults to the strip. */
  function view(peerIndex, list = peers, storyIndex = null) {
    const overlay = h("div", { class: "mg-overlay mg-story-view", role: "dialog", "aria-label": "Story" });
    const start = storyIndex ?? list[peerIndex].stories.findIndex((s) => !s.seen);
    let at = [peerIndex, Math.max(0, start)];
    let timer;
    let seq = 0;
    const close = () => { clearTimeout(timer); seq++; overlay.remove(); document.removeEventListener("keydown", keys); if (list === peers) refresh(); };
    const step = (by) => {
      let [p, s] = at;
      s += by;
      if (s < 0) { p -= 1; s = list[p]?.stories.length - 1; }
      else if (s >= list[p].stories.length) { p += 1; s = 0; }
      if (!list[p]) return by > 0 ? close() : undefined;
      at = [p, s];
      show();
    };
    const keys = (e) => { if (e.key === "Escape") close(); else if (e.target.closest?.("input, textarea")) return; else if (e.key === "ArrowRight") step(1); else if (e.key === "ArrowLeft") step(-1); };
    const pause = () => clearTimeout(timer);

    function ownerTools(person, s) {
      const chatId = ctxOf(person);
      const tools = [
        h("button", { class: "mg-btn mg-small", text: `👁 ${s.views || 0}`, title: "Viewers", onclick: () => { pause(); viewers(chatId, s); } }),
        h("button", { class: "mg-btn mg-small", text: "Edit", onclick: () => { pause(); edit(chatId, s, close); } }),
        h("button", { class: "mg-btn mg-small", text: s.pinned ? "Unpin from profile" : "Keep on profile", onclick: async (e) => {
          try { await call("set_stories_pinned", { chatId, ids: [s.id], pinned: !s.pinned }); s.pinned = !s.pinned; e.target.textContent = s.pinned ? "Unpin from profile" : "Keep on profile"; } catch (err) { fail(err); }
        } }),
        h("button", { class: "mg-btn mg-small", text: "Copy link", onclick: async () => {
          try { await navigator.clipboard.writeText(await call("story_link", { chatId, storyId: s.id })); UI.toast("Link copied", "success"); } catch (err) { fail(err); }
        } }),
      ];
      if (chatId != null) tools.push(h("button", { class: "mg-btn mg-small", text: "Statistics", onclick: () => { pause(); window.MelloGram.Channels?.storyStats(chatId, s.id); } }));
      tools.push(h("button", { class: "mg-btn mg-small mg-danger", text: "Delete", onclick: async () => {
        pause();
        if (!(await UI.confirm("Delete this story?", "It can't be undone.", "Delete"))) return;
        try { await call("delete_stories", { chatId, ids: [s.id] }); close(); } catch (e) { fail(e); }
      } }));
      return h("div", { class: "mg-toolbar mg-story-tools" }, ...tools);
    }

    function replyBox(person, s) {
      if (person.kind !== "user") return "";
      const input = h("input", { type: "text", maxLength: 4096, placeholder: `Reply to ${person.name}…`, onfocus: pause });
      const send = async () => {
        if (!input.value.trim()) return;
        try { await call("reply_story", { chatId: person.id, storyId: s.id, text: input.value }); input.value = ""; UI.toast("Reply sent", "success"); } catch (e) { fail(e); }
      };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") send(); });
      return h("div", { class: "mg-toolbar mg-story-reply" }, input, h("button", { class: "mg-btn", text: "Send", onclick: send }));
    }

    async function show() {
      clearTimeout(timer);
      const mine = ++seq;
      const { person, stories } = list[at[0]];
      const s = stories[at[1]];
      const stage = h("div", { class: "mg-story-stage" }, h("p", { class: "mg-hint", text: "Loading…" }));
      const meta = [when(s.date), s.out ? audienceName(s.audience) : "", s.edited ? "edited" : "", s.pinned ? "on profile" : "", s.expires * 1000 < Date.now() ? "expired" : ""].filter(Boolean).join(" · ");
      overlay.replaceChildren(h("div", { class: "mg-story-card" },
        h("div", { class: "mg-story-bars" }, ...stories.map((_, i) => h("i", { class: i <= at[1] ? "mg-on" : "" }))),
        h("div", { class: "mg-modal-head" }, h("b", { text: person.name }), h("small", { class: "mg-muted", text: meta }), h("button", { class: "mg-icon-btn", title: "Close", text: "✕", onclick: close })),
        stage, s.text ? h("p", { text: s.text }) : "",
        h("div", { class: "mg-toolbar" },
          h("button", { class: "mg-btn", title: "Previous", text: "‹", onclick: () => step(-1) }),
          s.out ? "" : h("button", { class: "mg-btn", text: s.reaction || "🤍", title: s.reaction ? "Remove reaction" : "Like", onclick: async (e) => {
            const next = s.reaction ? null : "❤";
            try { await call("react_story", { chatId: person.id, storyId: s.id, emoji: next }); s.reaction = next; e.target.textContent = next || "🤍"; } catch (err) { fail(err); }
          } }),
          h("button", { class: "mg-btn", title: "Next", text: "›", onclick: () => step(1) })),
        s.out ? ownerTools(person, s) : replyBox(person, s)));
      let url = null;
      if (s.kind !== "unsupported") url = await call("story_file", { chatId: person.id, storyId: s.id, mime: s.mime }).catch((e) => { stage.replaceChildren(h("p", { class: "mg-error", text: String(e) })); });
      if (mine !== seq) return;
      if (!url) { if (s.kind === "unsupported") stage.replaceChildren(h("p", { class: "mg-hint", text: "This kind of story only opens in Telegram's own apps." })); return; }
      if (s.kind === "video") stage.replaceChildren(h("video", { src: url, autoplay: true, controls: true, playsInline: true, onended: () => step(1) }));
      else { stage.replaceChildren(h("img", { src: url, alt: s.text || `Story by ${person.name}` })); timer = setTimeout(() => step(1), 7000); }
      // Marking as read tells the author you saw it, as in Telegram's apps,
      // unless you chose to watch without reporting views.
      if (!s.seen && !s.out) {
        s.seen = true;
        list[at[0]].unseen = stories.some((x) => !x.seen);
        if (!quiet()) call("read_stories", { chatId: person.id, maxId: s.id }).catch(() => {});
      }
    }
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.addEventListener("keydown", keys);
    document.body.append(overlay);
    show();
  }

  // ---- choosing files and people ---------------------------------------------------------

  const CHUNK = 384 * 1024;
  const MAX_VIDEO = 100 * 1024 * 1024;
  const base64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  async function stage(blob, name) {
    const id = await call("begin_upload", { name, size: blob.size });
    try {
      for (let at = 0; at < blob.size; at += CHUNK) await call("upload_chunk", { id, data: base64(await blob.slice(at, at + CHUNK).arrayBuffer()) });
      return (await call("finish_upload", { id })).path;
    } catch (e) { call("cancel_upload", { id }).catch(() => {}); throw e; }
  }

  /** Asks for an MP4 video up to 60 s; resolves { path, video } or null. */
  function pickVideo() {
    return new Promise((resolve, reject) => {
      const input = h("input", { type: "file", accept: "video/mp4" });
      input.addEventListener("cancel", () => resolve(null));
      input.addEventListener("change", async () => {
        const file = input.files[0];
        if (!file) return resolve(null);
        try {
          if (file.size > MAX_VIDEO) throw "Story videos can be at most 100 MB.";
          const src = URL.createObjectURL(file);
          const el = h("video", { preload: "metadata", muted: true, src });
          await new Promise((ok, no) => { el.onloadedmetadata = ok; el.onerror = () => no("That video can't be opened. Stories need an MP4 (H.264) video."); });
          const video = { duration: el.duration, width: el.videoWidth, height: el.videoHeight };
          URL.revokeObjectURL(src);
          if (!(video.duration > 0)) throw "That video's length can't be read.";
          if (video.duration > 60.5) throw `Story videos can be at most 60 seconds long; this one is ${Math.round(video.duration)} s. Trim it first.`;
          resolve({ path: await stage(file, "story.mp4"), video });
        } catch (e) { reject(e); }
      });
      input.click();
    });
  }

  /** A checklist of your contacts. Resolves the chosen ids, or null if closed. */
  async function pickPeople(title, chosen = []) {
    const contacts = await call("list_contacts");
    const picked = new Set(chosen.map(String));
    return new Promise((resolve) => {
      const search = h("input", { type: "search", placeholder: "Search contacts" });
      const list = h("div", { class: "mg-list mg-people-pick" });
      const draw = () => {
        const q = search.value.trim().toLowerCase();
        list.replaceChildren(...contacts.filter((p) => !q || p.name.toLowerCase().includes(q)).map((p) => h("label", { class: "mg-check" },
          h("input", { type: "checkbox", checked: picked.has(String(p.id)), onchange: (e) => (e.target.checked ? picked.add(String(p.id)) : picked.delete(String(p.id))) }), " ", p.name)));
        if (!list.children.length) list.append(h("p", { class: "mg-hint", text: contacts.length ? "Nobody matches." : "You have no contacts yet." }));
      };
      search.addEventListener("input", draw);
      draw();
      let done = false;
      const close = UI.modal(title, [search, list, h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Done", onclick: () => { done = true; close(); resolve(contacts.filter((p) => picked.has(String(p.id))).map((p) => p.id)); } }))]);
      // Closing with ✕ or Esc keeps the previous choice.
      const obs = new MutationObserver(() => { if (!done && !list.isConnected) { obs.disconnect(); resolve(null); } });
      obs.observe(document.body, { childList: true });
    });
  }

  /** Audience controls; `get()` returns a StoryPrivacy. */
  function privacyControls(initial = { audience: "contacts", allow: [], except: [] }) {
    let allow = initial.allow || [];
    let except = initial.except || [];
    let touched = false;
    const audience = h("select", {}, ...AUDIENCES.map(([v, t]) => h("option", { value: v, text: t, selected: v === initial.audience })));
    const people = h("button", { class: "mg-btn mg-small" });
    const label = () => {
      const a = audience.value;
      people.hidden = a === "close-friends";
      people.textContent = a === "selected" ? `Choose people (${allow.length})…` : `Hide from (${except.length})…`;
    };
    audience.addEventListener("change", () => { touched = true; label(); });
    people.addEventListener("click", async () => {
      try {
        const sel = audience.value === "selected";
        const ids = await pickPeople(sel ? "Who can see it" : "Hide the story from", sel ? allow : except);
        if (ids) { touched = true; if (sel) allow = ids; else except = ids; label(); }
      } catch (e) { fail(e); }
    });
    label();
    const el = h("div", { class: "mg-story-privacy" }, h("label", {}, "Who can see it", audience), people,
      h("p", { class: "mg-hint", text: "Your close friends list is edited in Telegram's own apps." }));
    return { el, touched: () => touched, get: () => ({ audience: audience.value, allow: audience.value === "selected" ? allow : [], except: ["everybody", "contacts"].includes(audience.value) ? except : [] }) };
  }

  // ---- posting and editing ---------------------------------------------------------------

  const photoPick = async () => { const p = await Act().pickPhoto({ max: 1920 }); return p && { path: p }; };

  /** New story. `chatId` posts as a channel or group you run. */
  function post(chatId = null) {
    let media = null; // { path, video? }
    const name = h("span", { class: "mg-hint", text: "No photo or video chosen" });
    const choose = (fn, label) => async () => {
      try { const m = await fn(); if (m) { media = m; name.textContent = label(m); } } catch (e) { fail(e); }
    };
    const privacy = privacyControls();
    const asWho = h("select", {}, h("option", { value: "", text: "My profile" }));
    const sync = () => { privacy.el.hidden = !!asWho.value; };
    asWho.addEventListener("change", sync);
    call("story_targets").then((list) => {
      for (const p of list) asWho.append(h("option", { value: String(p.id), text: p.name, selected: String(p.id) === String(chatId) }));
      sync();
    }, () => {});
    const period = h("select", {}, ...PERIODS.map(([v, t]) => h("option", { value: String(v), text: t, selected: v === 86400 })));
    const keep = h("input", { type: "checkbox" });
    const protect = h("input", { type: "checkbox" });
    Act().form("New story", [["caption", "Caption (optional)", { rows: 2, max: 2048 }]], "Post", async (v) => {
      if (!media) throw "Choose a photo or video first.";
      const staged = media;
      media = null; // used up, whether or not posting works
      name.textContent = "Choose the file again to retry";
      const target = asWho.value ? Number(asWho.value) : null;
      await call("send_story", { chatId: target, path: staged.path, story: { caption: v.caption, privacy: privacy.get(), period: Number(period.value), pinned: keep.checked, protect: protect.checked, video: staged.video || null } });
      UI.toast("Story posted", "success");
      refresh();
    }, [h("div", { class: "mg-toolbar" },
      h("button", { class: "mg-btn", text: "Photo", onclick: choose(photoPick, () => "Photo ready") }),
      h("button", { class: "mg-btn", text: "Video (up to 60 s)", onclick: choose(pickVideo, (m) => `Video ready · ${Math.round(m.video.duration)} s`) }), name),
    h("label", {}, "Post as", asWho), privacy.el,
    h("label", {}, "Lasts for", period), h("p", { class: "mg-hint", text: "Anything but 24 hours needs Telegram Premium." }),
    h("label", { class: "mg-check" }, keep, " Keep on my profile after it expires"),
    h("label", { class: "mg-check" }, protect, " Don't let others forward or save it")]);
  }

  function edit(chatId, s, done) {
    let media = null;
    const name = h("span", { class: "mg-hint", text: "Keeps the current photo or video" });
    const choose = (fn, label) => async () => { try { const m = await fn(); if (m) { media = m; name.textContent = label(m); } } catch (e) { fail(e); } };
    const audience = AUDIENCES.some(([v]) => v === s.audience) ? s.audience : "contacts";
    const privacy = privacyControls({ audience, allow: [], except: [] });
    const caption = Act().toMarkup ? Act().toMarkup(s.text || "", s.entities || []) : s.text || "";
    Act().form("Edit story", [["caption", "Caption", { rows: 2, max: 2048, value: caption }]], "Save", async (v) => {
      const staged = media;
      media = null;
      const changes = { caption: v.caption, privacy: chatId == null && privacy.touched() ? privacy.get() : null, video: staged?.video || null };
      await call("edit_story", { chatId, storyId: s.id, edit: changes, path: staged?.path || null });
      UI.toast("Story updated", "success");
      done?.();
    }, [h("div", { class: "mg-toolbar" },
      h("button", { class: "mg-btn", text: "New photo", onclick: choose(photoPick, () => "New photo ready") }),
      h("button", { class: "mg-btn", text: "New video", onclick: choose(pickVideo, (m) => `New video ready · ${Math.round(m.video.duration)} s`) }), name),
    chatId == null ? privacy.el : h("p", { class: "mg-hint", text: "Channel and group stories are public." }),
    chatId == null ? h("p", { class: "mg-hint", text: `Now: ${audienceName(s.audience)}. Changing it replaces the current list.` }) : ""]);
  }

  // ---- viewers ---------------------------------------------------------------------------

  function viewers(chatId, s) {
    const list = h("div", { class: "mg-list" }, h("p", { class: "mg-hint", text: "Loading…" }));
    const summary = h("p", { class: "mg-hint" });
    const search = h("input", { type: "search", placeholder: "Search viewers", maxLength: 64 });
    const contacts = h("input", { type: "checkbox" });
    const reactionsFirst = h("input", { type: "checkbox", checked: true });
    const more = h("button", { class: "mg-btn mg-small", text: "Load more", hidden: true });
    let offset = "";
    const row = (v) => h("div", { class: "mg-list-item" }, App().avatar(v.person.name, v.person.id, v.person.photo),
      h("div", { class: "mg-list-main" }, h("b", { text: v.person.name }), h("div", { class: "mg-hint", text: [v.kind === "view" ? (v.date ? when(v.date) : "") : v.kind === "forward" ? "Forwarded it" : "Reposted it", v.blocked ? "blocked" : ""].filter(Boolean).join(" · ") })),
      v.reaction ? h("span", { class: "mg-story-reaction", text: v.reaction }) : "");
    const load = async (reset) => {
      if (reset) { offset = ""; list.replaceChildren(h("p", { class: "mg-hint", text: "Loading…" })); }
      try {
        const r = await call("story_viewers", { chatId, storyId: s.id, query: search.value, offset, justContacts: contacts.checked, reactionsFirst: reactionsFirst.checked });
        if (reset) list.replaceChildren();
        summary.textContent = `${r.views} views · ${r.reactions} reactions · ${r.forwards} forwards`;
        list.append(...r.viewers.map(row));
        if (!list.children.length) list.append(h("p", { class: "mg-hint", text: "Nobody has viewed it yet, or the list is no longer available (Telegram keeps it for 24 hours after a story expires, longer with Premium)." }));
        offset = r.next_offset || "";
        more.hidden = !offset;
      } catch (e) { list.replaceChildren(h("p", { class: "mg-error", text: String(e) })); }
    };
    let t;
    search.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => load(true), 300); });
    contacts.addEventListener("change", () => load(true));
    reactionsFirst.addEventListener("change", () => load(true));
    more.addEventListener("click", () => load(false));
    UI.modal("Viewers", [summary, search, h("div", { class: "mg-toolbar" }, h("label", { class: "mg-check" }, contacts, " Contacts only"), h("label", { class: "mg-check" }, reactionsFirst, " Reactions first")), list, more]);
    load(true);
  }

  // ---- archive, profile stories and albums ------------------------------------------------

  /** Your stories (or those of a channel you run): archive, profile, albums. */
  function manage(chatId = null, title = "My stories") {
    const body = h("div", { class: "mg-story-manage" });
    const owner = chatId == null ? { id: me()?.id, name: me()?.name || "Me", photo: null, kind: "user" } : { id: chatId, name: title, photo: null, kind: "channel" };
    const tabs = [["archive", "Archive"], ["profile", "On profile"], ["albums", "Albums"]];
    const bar = h("div", { class: "mg-toolbar mg-story-tabs", role: "tablist" });
    let current = "archive";
    const select = (k) => { current = k; [...bar.children].forEach((b) => b.classList.toggle("mg-primary", b.dataset.tab === k)); render(); };
    bar.append(...tabs.map(([k, t]) => h("button", { class: "mg-btn mg-small", "data-tab": k, role: "tab", text: t, onclick: () => select(k) })));

    const card = (s, all, extra) => h("div", { class: "mg-story-tile" },
      h("button", { class: "mg-story-thumb", title: "Open", text: s.kind === "video" ? "▶" : "🖼", onclick: () => view(0, [{ person: owner, stories: all, unseen: false }], all.indexOf(s)) }),
      h("div", { class: "mg-hint", text: [new Date(s.date * 1000).toLocaleDateString(), s.pinned ? "📌" : "", s.views != null ? `👁 ${s.views}` : ""].filter(Boolean).join(" ") }),
      s.text ? h("div", { class: "mg-story-cap", text: s.text.slice(0, 80) }) : "",
      h("div", { class: "mg-toolbar" }, ...extra));

    async function pageList(cmd, args, extraFor) {
      const grid = h("div", { class: "mg-story-grid" }, h("p", { class: "mg-hint", text: "Loading…" }));
      const more = h("button", { class: "mg-btn mg-small", text: "Load more", hidden: true });
      const all = [];
      let pinnedTop = [];
      let next = 0;
      const load = async () => {
        const r = await call(cmd, { ...args, chatId, offsetId: next, offset: next });
        if (!all.length) grid.replaceChildren();
        pinnedTop = r.pinned_to_top || pinnedTop;
        all.push(...r.stories);
        grid.append(...r.stories.map((s) => {
          const tile = card(s, all, extraFor(s, () => pinnedTop, (v) => { pinnedTop = v; }, () => tile.remove()));
          return tile;
        }));
        if (!all.length) grid.append(h("p", { class: "mg-hint", text: "Nothing here yet." }));
        next = r.next_offset;
        more.hidden = next == null;
      };
      more.addEventListener("click", () => load().catch(fail));
      load().catch((e) => grid.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
      return [grid, more];
    }

    const pinBtn = (s) => h("button", { class: "mg-btn mg-small", text: s.pinned ? "Unpin" : "Keep on profile", onclick: async (e) => {
      try { await call("set_stories_pinned", { chatId, ids: [s.id], pinned: !s.pinned }); s.pinned = !s.pinned; e.target.textContent = s.pinned ? "Unpin" : "Keep on profile"; } catch (err) { fail(err); }
    } });
    const delBtn = (s, gone) => h("button", { class: "mg-btn mg-small mg-danger", text: "Delete", onclick: async () => {
      if (!(await UI.confirm("Delete this story?", "It is removed from the archive and the profile. It can't be undone.", "Delete"))) return;
      try { await call("delete_stories", { chatId, ids: [s.id] }); gone(); } catch (e) { fail(e); }
    } });
    const albumBtn = (s) => h("button", { class: "mg-btn mg-small", text: "Add to album…", onclick: async () => {
      try {
        const albums = await call("story_albums", { chatId });
        if (!albums.length) return UI.toast("Create an album first, in the Albums tab.", "info");
        const pick = h("select", {}, ...albums.map((a) => h("option", { value: String(a.id), text: a.title })));
        Act().form("Add to album", [], "Add", async () => { await call("update_story_album", { chatId, albumId: Number(pick.value), title: null, add: [s.id], remove: [] }); UI.toast("Added", "success"); }, [h("label", {}, "Album", pick)]);
      } catch (e) { fail(e); }
    } });

    async function render() {
      body.replaceChildren(h("p", { class: "mg-hint", text: "Loading…" }));
      if (current === "archive") {
        body.replaceChildren(h("p", { class: "mg-hint", text: "Every story, including expired ones. Only you (and, for a channel, its admins) can see the archive." }),
          ...(await pageList("story_archive", {}, (s, _top, _set, gone) => [pinBtn(s), albumBtn(s), delBtn(s, gone)])));
      } else if (current === "profile") {
        body.replaceChildren(h("p", { class: "mg-hint", text: "Stories kept on the profile. Up to three can be pinned to the top." }),
          ...(await pageList("pinned_stories", {}, (s, top, setTop, gone) => [
            h("button", { class: "mg-btn mg-small", text: top().includes(s.id) ? "Unpin from top" : "Pin to top", onclick: async (e) => {
              const on = top().includes(s.id);
              const next = on ? top().filter((x) => x !== s.id) : [s.id, ...top()].slice(0, 3);
              try { await call("pin_stories_to_top", { chatId, ids: next }); setTop(next); e.target.textContent = on ? "Pin to top" : "Unpin from top"; } catch (err) { fail(err); }
            } }),
            h("button", { class: "mg-btn mg-small", text: "Remove from profile", onclick: async () => { try { await call("set_stories_pinned", { chatId, ids: [s.id], pinned: false }); gone(); } catch (e) { fail(e); } } }),
          ])));
      } else {
        const list = h("div", { class: "mg-list" });
        const draw = async () => {
          const albums = await call("story_albums", { chatId });
          list.replaceChildren(...albums.map((a) => h("div", { class: "mg-list-item" }, h("div", { class: "mg-list-main" }, h("b", { text: a.title })),
            h("button", { class: "mg-btn mg-small", text: "Open", onclick: () => openAlbum(a) }),
            h("button", { class: "mg-btn mg-small", text: "Rename", onclick: () => Act().form("Rename album", [["title", "Name", { max: 64, value: a.title }]], "Save", async (v) => { await call("update_story_album", { chatId, albumId: a.id, title: v.title, add: [], remove: [] }); draw(); }) }),
            h("button", { class: "mg-btn mg-small mg-danger", text: "Delete", onclick: async () => {
              if (!(await UI.confirm(`Delete the album "${a.title}"?`, "The stories in it are kept.", "Delete"))) return;
              try { await call("delete_story_album", { chatId, albumId: a.id }); draw(); } catch (e) { fail(e); }
            } }))));
          if (!albums.length) list.append(h("p", { class: "mg-hint", text: "No albums yet. Albums group profile stories, like highlights." }));
        };
        body.replaceChildren(h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn", text: "New album", onclick: () => Act().form("New album", [["title", "Name", { max: 64 }]], "Create", async (v) => { await call("create_story_album", { chatId, title: v.title, stories: [] }); draw(); }) })), list);
        draw().catch((e) => list.replaceChildren(h("p", { class: "mg-error", text: String(e) })));
      }
    }

    async function openAlbum(a) {
      const holder = h("div");
      UI.modal(a.title, [holder]);
      holder.append(...(await pageList("album_stories", { albumId: a.id }, (s, _t, _s, gone) => [
        h("button", { class: "mg-btn mg-small", text: "Remove from album", onclick: async () => { try { await call("update_story_album", { chatId, albumId: a.id, title: null, add: [], remove: [s.id] }); gone(); } catch (e) { fail(e); } } }),
      ])));
    }

    UI.modal(title, [h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Post a story", onclick: () => post(chatId) })), bar, body]);
    select("archive");
  }

  function stealthDialog() {
    const status = h("p", { class: "mg-hint", text: "Loading…" });
    const describe = (st) => {
      const now = Date.now() / 1000;
      if (st.active_until && st.active_until > now) return `Stealth mode is on until ${new Date(st.active_until * 1000).toLocaleTimeString()}.`;
      if (st.cooldown_until && st.cooldown_until > now) return `Stealth mode can be used again at ${new Date(st.cooldown_until * 1000).toLocaleTimeString()}.`;
      return "Stealth mode is off.";
    };
    call("stealth_status").then((st) => { status.textContent = describe(st); }, (e) => { status.textContent = String(e); });
    UI.modal("Stealth mode", [
      h("p", { text: "Telegram's stealth mode (Premium) removes your views from the last 5 minutes and hides the ones in the next 25 minutes." }),
      status,
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Turn on", onclick: async () => { try { status.textContent = describe(await call("activate_stealth")); } catch (e) { fail(e); } } })),
      h("h4", { text: "Without Premium" }),
      h("label", { class: "mg-check" }, h("input", { type: "checkbox", checked: quiet(), onchange: (e) => localStorage.setItem("mg-stories-quiet", e.target.checked ? "on" : "off") }), " Watch stories without marking them as seen"),
      h("p", { class: "mg-hint", text: "MelloGram then never reports that you viewed a story. Stories you watched stay unseen on your other devices." }),
    ]);
  }

  /** Opens a person's or channel's current stories. */
  async function openPeerStories(chatId) {
    const p = await call("peer_stories", { chatId });
    if (!p) return UI.toast("No active stories.", "info");
    view(0, [p]);
  }

  window.MelloGram.Stories = { refresh, post, manage, viewers, openPeer: openPeerStories, get: shown, set: (on) => { localStorage.setItem("mg-stories", on ? "on" : "off"); refresh(); } };
  Hooks.ready.add(() => { refresh(); setInterval(() => { if (!document.hidden) refresh(); }, 10 * 60e3); });
})();
