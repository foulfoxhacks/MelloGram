// Stories on the web (viewing): a strip of people and channels with active
// stories above the chat list, unseen ones first, and a full-screen viewer
// with previous / next, auto-advance and captions. Watching marks stories as
// seen, as Telegram's apps do. Posting stories comes in a later module.
import { el } from "./web-actions.js";
import { renderEntities } from "./message-tools.js";
import { MAX_PREVIEW } from "./media-paging.js";
import { avatarColor, initials } from "./chat-format.js";

const PHOTO_SECONDS = 6;

/** Peers with stories, unseen first. `list` is mtcute PeerStories[]. */
export function storyQueue(list) {
  return [...(list || [])]
    .filter((p) => p?.stories?.length)
    .map((p) => ({ peer: p.peer, stories: p.stories, maxReadId: p.maxReadId || 0, unseen: p.stories.some((s) => s.id > (p.maxReadId || 0)) }))
    .sort((a, b) => Number(b.unseen) - Number(a.unseen));
}

/** The story to start at: the first unseen one, else the first. */
export const firstUnseen = (entry) => Math.max(0, entry.stories.findIndex((s) => s.id > entry.maxReadId));

export function installStories(ctx) {
  const { client, sdk } = ctx;
  const strip = el("div", { class: "mw-stories", hidden: true, role: "list", "aria-label": "Stories" });
  ctx.filtersEl.before(strip);
  let queue = [];
  let viewer = null;

  async function load() {
    try {
      const all = await client.getAllStories();
      queue = storyQueue(all.peerStories);
      draw();
    } catch { strip.hidden = true; }
  }

  function draw() {
    strip.hidden = !queue.length;
    strip.replaceChildren(...queue.slice(0, 30).map((entry, i) => {
      const name = entry.peer.displayName || "Story";
      return el("button", { type: "button", role: "listitem", class: `mw-story-chip${entry.unseen ? " is-unseen" : ""}`, title: name, "aria-label": `${name}'s stories${entry.unseen ? ", new" : ""}`, onclick: () => open(i) },
        el("span", { class: "mw-story-ring", text: initials(name) }), el("small", { text: name.split(" ")[0].slice(0, 10) }));
    }));
    for (const [i, chip] of [...strip.children].entries()) chip.firstChild.style.background = avatarColor(queue[i].peer.id);
  }

  async function mediaUrl(story, signal) {
    const media = story.media;
    if (!media) return null;
    if (media.type === "photo") {
      const loc = media.getThumbnail?.("y") || media.getThumbnail?.("x") || media;
      const bytes = await client.downloadAsBuffer(loc, { abortSignal: signal });
      return { url: URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" })), kind: "image" };
    }
    if (media.type === "video") {
      const blob = (media.fileSize || 0) <= MAX_PREVIEW
        ? new Blob([await client.downloadAsBuffer(media, { abortSignal: signal })], { type: "video/mp4" })
        : await sdk.downloadVideo(client, media, signal);
      return { url: URL.createObjectURL(blob), kind: "video" };
    }
    return null;
  }

  function open(peerIndex, storyIndex = null) {
    close();
    const entry = queue[peerIndex];
    if (!entry) return;
    const abort = new AbortController();
    const stage = el("div", { class: "mw-story-stage" });
    const bars = el("div", { class: "mw-story-bars" });
    const caption = el("div", { class: "mw-story-caption" });
    const title = el("b", { text: entry.peer.displayName || "" });
    const when = el("small", {});
    const box = el("div", { class: "mw-story-viewer", role: "dialog", "aria-modal": "true", "aria-label": `${entry.peer.displayName || ""} story` },
      bars,
      el("div", { class: "mw-story-head" }, el("span", {}, title, " ", when), el("button", { type: "button", class: "tg-dialog-x", "aria-label": "Close", text: "✕", onclick: () => close() })),
      stage, caption,
      el("button", { type: "button", class: "mw-story-nav is-prev", "aria-label": "Previous story", text: "‹", onclick: () => step(-1) }),
      el("button", { type: "button", class: "mw-story-nav is-next", "aria-label": "Next story", text: "›", onclick: () => step(1) }));
    document.body.append(box);
    viewer = { box, abort, peerIndex, index: storyIndex ?? firstUnseen(entry), timer: 0, url: null };
    const keys = (e) => {
      if (e.key === "Escape") close();
      else if (e.key === "ArrowRight") step(1);
      else if (e.key === "ArrowLeft") step(-1);
    };
    document.addEventListener("keydown", keys);
    viewer.keys = keys;
    show();

    async function show() {
      const v = viewer;
      if (!v) return;
      clearTimeout(v.timer);
      if (v.url) URL.revokeObjectURL(v.url);
      const story = entry.stories[v.index];
      bars.replaceChildren(...entry.stories.map((_, i) => el("i", { class: i < v.index ? "is-done" : i === v.index ? "is-now" : "" })));
      when.textContent = story.date instanceof Date ? story.date.toLocaleString() : "";
      caption.replaceChildren();
      if (story.caption) caption.append(renderEntities(story.caption, story.entities || []));
      stage.replaceChildren(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const media = await mediaUrl(story, abort.signal);
        if (viewer !== v || !media) { if (!media) stage.replaceChildren(el("p", { class: "mw-muted", text: "This story can't be shown here." })); return; }
        v.url = media.url;
        if (media.kind === "image") {
          stage.replaceChildren(el("img", { src: media.url, alt: story.caption || "Story" }));
          v.timer = setTimeout(() => step(1), PHOTO_SECONDS * 1000);
        } else {
          const video = el("video", { src: media.url, autoplay: true, playsInline: true, controls: true });
          video.addEventListener("ended", () => step(1));
          stage.replaceChildren(video);
          video.play().catch(() => {});
        }
        if (story.id > entry.maxReadId) {
          entry.maxReadId = story.id;
          client.readStories(entry.peer.inputPeer, story.id).catch(() => {});
          entry.unseen = entry.stories.some((s) => s.id > entry.maxReadId);
          draw();
        }
      } catch (e) {
        if (viewer === v) stage.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "This story could not be loaded.") }));
      }
    }

    function step(dir) {
      const v = viewer;
      if (!v) return;
      const next = v.index + dir;
      if (next >= 0 && next < entry.stories.length) { v.index = next; show(); return; }
      const peer = v.peerIndex + dir;
      if (peer >= 0 && peer < queue.length) open(peer, dir < 0 ? queue[peer].stories.length - 1 : null);
      else close();
    }
  }

  function close() {
    if (!viewer) return;
    clearTimeout(viewer.timer);
    viewer.abort.abort();
    if (viewer.url) URL.revokeObjectURL(viewer.url);
    document.removeEventListener("keydown", viewer.keys);
    viewer.box.remove();
    viewer = null;
  }

  /** Opens one peer's stories (from a t.me/name/s/id link or a chat menu). */
  async function openPeer(peer, storyId) {
    try {
      const stories = await client.getPeerStories(peer);
      if (!stories.stories.length) { ctx.say("No active stories."); return; }
      const entry = storyQueue([stories])[0];
      let i = queue.findIndex((q) => String(q.peer.id) === String(entry.peer.id));
      if (i < 0) { queue.unshift(entry); i = 0; draw(); }
      const at = storyId ? queue[i].stories.findIndex((s) => s.id === storyId) : -1;
      open(i, at >= 0 ? at : null);
    } catch (e) { ctx.fail(e, "Stories are not available."); }
  }
  ctx.openStories = openPeer;

  void load();
  const refresh = setInterval(() => { if (document.visibilityState === "visible" && !viewer) void load(); }, 5 * 60 * 1000);

  return {
    chatMenu(chat, thread) {
      return !thread && (chat.kind === "user" || chat.kind === "channel") && !chat.self ? [{ label: "View stories", run: () => openPeer(chat.inputPeer) }] : [];
    },
    dispose() { clearInterval(refresh); close(); strip.remove(); },
  };
}
