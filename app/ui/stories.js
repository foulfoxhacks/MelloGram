// Stories (view, react, post) and the sponsored messages Telegram's API terms
// require third-party apps to show in channels.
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

  const shown = () => { try { return localStorage.getItem("mg-stories") !== "off"; } catch { return true; } };

  async function refresh() {
    if (!shown()) { strip.hidden = true; return; }
    try { peers = await call("list_stories"); } catch { return; /* signed out or offline: keep what is there */ }
    strip.hidden = !peers.length;
    strip.replaceChildren(...peers.map((p, i) => h("button", { class: `mg-story${p.unseen ? " mg-unseen" : ""}`, role: "listitem", title: p.person.name, onclick: () => view(i) }, App().avatar(p.person.name, p.person.id, p.person.photo), h("span", { text: p.person.name }))));
  }

  function view(peerIndex) {
    const overlay = h("div", { class: "mg-overlay mg-story-view", role: "dialog", "aria-label": "Story" });
    const start = peers[peerIndex].stories.findIndex((s) => !s.seen);
    let at = [peerIndex, Math.max(0, start)];
    let timer;
    let seq = 0;
    const close = () => { clearTimeout(timer); seq++; overlay.remove(); document.removeEventListener("keydown", keys); refresh(); };
    const step = (by) => {
      let [p, s] = at;
      s += by;
      if (s < 0) { p -= 1; s = peers[p]?.stories.length - 1; }
      else if (s >= peers[p].stories.length) { p += 1; s = 0; }
      if (!peers[p]) return by > 0 ? close() : undefined;
      at = [p, s];
      show();
    };
    const keys = (e) => { if (e.key === "Escape") close(); else if (e.target.closest?.("input, textarea")) return; else if (e.key === "ArrowRight") step(1); else if (e.key === "ArrowLeft") step(-1); };

    async function show() {
      clearTimeout(timer);
      const mine = ++seq;
      const { person, stories } = peers[at[0]];
      const s = stories[at[1]];
      const stage = h("div", { class: "mg-story-stage" }, h("p", { class: "mg-hint", text: "Loading…" }));
      overlay.replaceChildren(h("div", { class: "mg-story-card" },
        h("div", { class: "mg-story-bars" }, ...stories.map((_, i) => h("i", { class: i <= at[1] ? "mg-on" : "" }))),
        h("div", { class: "mg-modal-head" }, h("b", { text: person.name }), h("small", { class: "mg-muted", text: new Date(s.date * 1000).toLocaleString() }), h("button", { class: "mg-icon-btn", title: "Close", text: "✕", onclick: close })),
        stage, s.text ? h("p", { text: s.text }) : "",
        h("div", { class: "mg-toolbar" },
          h("button", { class: "mg-btn", title: "Previous", text: "‹", onclick: () => step(-1) }),
          s.out ? h("span", { class: "mg-hint", text: `${s.views || 0} views` }) : h("button", { class: "mg-btn", text: s.reaction || "🤍", title: s.reaction ? "Remove reaction" : "Like", onclick: async (e) => {
            const next = s.reaction ? null : "❤";
            try { await call("react_story", { chatId: person.id, storyId: s.id, emoji: next }); s.reaction = next; e.target.textContent = next || "🤍"; } catch (err) { fail(err); }
          } }),
          s.out && person.id === App().me()?.id ? h("button", { class: "mg-btn mg-danger", text: "Delete", onclick: async () => {
            clearTimeout(timer);
            if (!(await UI.confirm("Delete this story?", "It can't be undone.", "Delete"))) return;
            try { await call("delete_story", { storyId: s.id }); close(); } catch (e) { fail(e); }
          } }) : "",
          h("button", { class: "mg-btn", title: "Next", text: "›", onclick: () => step(1) }))));
      let url = null;
      if (s.kind !== "unsupported") url = await call("story_file", { chatId: person.id, storyId: s.id, mime: s.mime }).catch((e) => { stage.replaceChildren(h("p", { class: "mg-error", text: String(e) })); });
      if (mine !== seq) return;
      if (!url) { if (s.kind === "unsupported") stage.replaceChildren(h("p", { class: "mg-hint", text: "This kind of story only opens in Telegram's own apps." })); return; }
      if (s.kind === "video") stage.replaceChildren(h("video", { src: url, autoplay: true, controls: true, playsInline: true, onended: () => step(1) }));
      else { stage.replaceChildren(h("img", { src: url, alt: s.text || `Story by ${person.name}` })); timer = setTimeout(() => step(1), 7000); }
      // Marking as read tells the author you saw it, as in Telegram's apps.
      if (!s.seen && !s.out) { s.seen = true; peers[at[0]].unseen = stories.some((x) => !x.seen); call("read_stories", { chatId: person.id, maxId: s.id }).catch(() => {}); }
    }
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.addEventListener("keydown", keys);
    document.body.append(overlay);
    show();
  }

  function post() {
    let path = null;
    const name = h("span", { class: "mg-hint", text: "No photo chosen" });
    const audience = h("select", {}, ...[["contacts", "My contacts"], ["everybody", "Everyone"], ["close-friends", "Close friends"]].map(([v, t]) => h("option", { value: v, text: t })));
    Act().form("New story", [["caption", "Caption (optional)", { rows: 2, max: 2048 }]], "Post for 24 hours", async (v) => {
      if (!path) throw "Choose a photo first.";
      const staged = path;
      path = null; // used up, whether or not posting works
      name.textContent = "Choose the photo again to retry";
      await call("post_story", { path: staged, caption: v.caption, audience: audience.value });
      UI.toast("Story posted", "success");
      refresh();
    }, [h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn", text: "Choose photo", onclick: async () => {
      try { const p = await Act().pickPhoto({ max: 1920 }); if (p) { path = p; name.textContent = "Photo ready"; } } catch (e) { fail(e); }
    } }), name), h("label", {}, "Who can see it", audience)]);
  }

  window.MelloGram.Stories = { refresh, post, get: shown, set: (on) => { localStorage.setItem("mg-stories", on ? "on" : "off"); refresh(); } };
  Hooks.ready.add(() => { refresh(); setInterval(() => { if (!document.hidden) refresh(); }, 10 * 60e3); });
})();
