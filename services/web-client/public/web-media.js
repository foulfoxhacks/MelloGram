// Media on the web, as in Telegram's apps (and app/ui/media_parity.js):
//   • 🎬 → Photo or video…: videos go out as playable, streamable video with
//     duration, size and a thumbnail measured here with <video> and a canvas;
//     "send as file", spoiler, and a self-destruct / view-once timer in
//     private chats
//   • 🎬 → Round video message: camera → square canvas → MediaRecorder,
//     up to 60 s, preview, retake or send (view-once in private chats)
//   • 🎬 → Music…: title and performer from ID3 tags or the file name, editable;
//     music in a chat gets a playlist player bar (previous, play/pause, next,
//     seek, media keys)
//   • received self-destructing photos and videos: "Tap to view", a viewer
//     without save or context menu, countdown, then "expired"
//   • video profile photos: set yours (Settings) or a group's / channel's (chat
//     menu), trimmed to 10 s and re-encoded square; play someone's animated
//     profile video from the chat menu
import { el } from "./web-actions.js";
import { showDialog, showMenu } from "./message-tools.js";
import { MAX_IN_MEMORY, formatBytes, progressLabel } from "./media-paging.js";
import {
  PROFILE_VIDEO_SECONDS, PROFILE_VIDEO_SIDE, ROUND_MAX_SECONDS, ROUND_SIDE, THUMB_MAX_BYTES, THUMB_SIDE, TTL_CHOICES, VIEW_ONCE,
  baseMime, clampTrim, clock, fitSize, musicMeta, neighbour, pickMime, playlistOf, roundProblem, sendKind, squareCrop, ttlCardText, ttlLabel,
  ttlProblem, ttlState, videoMedia,
} from "./media-tools.js";

const USED_KEY = "mw-ttl-used";

// ---- browser media helpers (need a DOM) ------------------------------------------------

/** Duration, size and a JPEG thumbnail of a video file, read by the browser. */
export async function probeVideo(blob, at = 0) {
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  try {
    await new Promise((ok, fail) => { video.onloadedmetadata = ok; video.onerror = () => fail(new Error("This browser can't read that video.")); video.src = url; });
    // WebM from MediaRecorder reports Infinity until seeked to the end.
    if (!Number.isFinite(video.duration)) {
      await new Promise((ok) => { video.ondurationchange = () => Number.isFinite(video.duration) && ok(); video.currentTime = 1e9; setTimeout(ok, 1500); });
    }
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    await new Promise((ok) => { video.onseeked = ok; video.currentTime = Math.min(Math.max(0, at), Math.max(0, duration - 0.05)); setTimeout(ok, 1500); });
    const thumb = await frameJpeg(video, THUMB_SIDE);
    return { duration, width: video.videoWidth, height: video.videoHeight, thumb };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The current frame of a <video> as JPEG bytes no larger than `side` px and 200 KB. */
async function frameJpeg(video, side) {
  const { width, height } = fitSize(video.videoWidth, video.videoHeight, side);
  if (!width) return null;
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  canvas.getContext("2d").drawImage(video, 0, 0, width, height);
  for (const q of [0.85, 0.7, 0.5]) {
    const blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", q));
    if (blob && blob.size <= THUMB_MAX_BYTES) return new Uint8Array(await blob.arrayBuffer());
  }
  return null;
}

/**
 * Re-encodes part of a video as a square (or scaled) clip by playing it into a
 * canvas and recording that canvas (real time, like the desktop editor).
 */
export async function reencode(blob, { start = 0, end, side, square = false, mute = false, onProgress } = {}) {
  const mime = pickMime((t) => globalThis.MediaRecorder?.isTypeSupported(t));
  if (!mime || !HTMLCanvasElement.prototype.captureStream) throw new Error("This browser can't re-encode video.");
  const url = URL.createObjectURL(blob);
  const video = Object.assign(document.createElement("video"), { src: url, playsInline: true, muted: mute });
  try {
    await new Promise((ok, fail) => { video.onloadedmetadata = ok; video.onerror = () => fail(new Error("This browser can't read that video.")); });
    const crop = square ? squareCrop(video.videoWidth, video.videoHeight) : { sx: 0, sy: 0, side: 0 };
    const size = square ? { width: side, height: side } : fitSize(video.videoWidth, video.videoHeight, side);
    const canvas = Object.assign(document.createElement("canvas"), size);
    const g = canvas.getContext("2d");
    const stream = canvas.captureStream(30);
    if (!mute && video.captureStream) for (const t of video.captureStream().getAudioTracks()) stream.addTrack(t);
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_500_000 });
    const parts = [];
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    await new Promise((ok) => { video.onseeked = ok; video.currentTime = start; });
    const stop = Number.isFinite(end) ? end : video.duration;
    const draw = () => {
      if (square) g.drawImage(video, crop.sx, crop.sy, crop.side, crop.side, 0, 0, side, side);
      else g.drawImage(video, 0, 0, size.width, size.height);
      onProgress?.((video.currentTime - start) / Math.max(0.1, stop - start));
      if (video.currentTime >= stop || video.ended) { video.pause(); if (rec.state !== "inactive") rec.stop(); return; }
      requestAnimationFrame(draw);
    };
    const done = new Promise((ok) => { rec.onstop = ok; });
    rec.start(500);
    await video.play();
    draw();
    await done;
    return { blob: new Blob(parts, { type: baseMime(mime) }), mime: baseMime(mime), width: size.width, height: size.height };
  } finally {
    video.pause();
    URL.revokeObjectURL(url);
  }
}

export function installMedia(ctx) {
  const { client, sdk, signal } = ctx;
  const used = new Set(JSON.parse(localStorage.getItem(USED_KEY) || "[]"));
  const remember = (key) => { used.add(key); localStorage.setItem(USED_KEY, JSON.stringify([...used].slice(-500))); };
  const target = () => (ctx.thread() ? ctx.thread().peer : ctx.selected()?.inputPeer);
  const isPrivate = () => { const c = ctx.selected(); return c?.kind === "user" && !c.self && !c.bot && !ctx.thread(); };
  const caption = () => (ctx.draft.value.trim() ? ctx.parseFormatting(ctx.draft.value) : undefined);
  const clearCaption = () => { ctx.draft.value = ""; ctx.draft.dispatchEvent(new Event("input")); };

  async function send(media, label) {
    const peer = target();
    if (!peer) return;
    ctx.say(`Sending ${label}…`);
    try {
      await client.sendMedia(peer, media, { ...ctx.sendTarget(), progressCallback: (s, t) => ctx.say(`Uploading ${label}… ${progressLabel(s, t)}`), abortSignal: signal });
      ctx.say(`${label[0].toUpperCase()}${label.slice(1)} sent.`);
      ctx.setReply(null);
      ctx.refreshSoon();
      return true;
    } catch (e) { ctx.fail(e, `The ${label} was not sent.`); return false; }
  }

  const ttlSelect = (kind) => {
    const select = el("select", { "aria-label": "Self-destruct timer" }, (kind === "round" ? [0, VIEW_ONCE] : TTL_CHOICES).map((t) => el("option", { value: String(t), text: ttlLabel(t) })));
    return el("label", { class: "mw-privacy-row", hidden: !isPrivate() }, el("span", { text: "🔥 Self-destruct" }), select);
  };

  // ---- photo or video -----------------------------------------------------------------

  function sendVisual(preset) {
    showDialog("Send a photo or video", (body, close) => {
      const input = el("input", { type: "file", accept: "image/jpeg,image/png,video/mp4,video/webm,video/quicktime", "aria-label": "Photo or video" });
      const preview = el("div", { class: "mw-media-preview" });
      const info = el("p", { class: "mw-muted", role: "status" });
      const asFile = el("input", { type: "checkbox" });
      const spoiler = el("input", { type: "checkbox" });
      const timer = ttlSelect("video");
      const cover = el("input", { type: "range", min: "0", max: "1", step: "0.1", value: "0", "aria-label": "Thumbnail frame", hidden: true });
      let file = null;
      let probe = null;
      const go = el("button", { type: "button", class: "mw-btn mw-primary", text: "Send", disabled: true });
      async function pick(f) {
        file = f;
        probe = null;
        go.disabled = true;
        preview.replaceChildren();
        if (!f) return;
        const kind = sendKind(f);
        if (kind === "video") {
          info.textContent = "Reading the video…";
          try {
            probe = await probeVideo(f);
            cover.max = String(Math.max(0, probe.duration).toFixed(1));
            cover.hidden = false;
            info.textContent = `${probe.width}×${probe.height} · ${clock(probe.duration)} · ${formatBytes(f.size)}`;
            if (probe.thumb) preview.append(el("img", { src: URL.createObjectURL(new Blob([probe.thumb], { type: "image/jpeg" })), alt: "Thumbnail" }));
          } catch (e) { info.textContent = `${e.message} It can still be sent as a file.`; asFile.checked = true; }
        } else if (kind === "photo") {
          info.textContent = `Photo · ${formatBytes(f.size)}`;
          preview.append(el("img", { src: URL.createObjectURL(f), alt: "Photo" }));
        } else info.textContent = `${f.type || "File"} · ${formatBytes(f.size)} · sent as a file`;
        go.disabled = false;
      }
      input.addEventListener("change", () => pick(input.files[0] || null));
      cover.addEventListener("change", async () => {
        if (!file || !probe) return;
        try { probe = { ...probe, ...(await probeVideo(file, Number(cover.value))) }; preview.replaceChildren(el("img", { src: URL.createObjectURL(new Blob([probe.thumb], { type: "image/jpeg" })), alt: "Thumbnail" })); } catch { /* keep the old one */ }
      });
      go.addEventListener("click", async () => {
        if (!file) return;
        const ttl = Number(timer.querySelector("select").value) || 0;
        const kind = sendKind(file, { asFile: asFile.checked });
        const problem = ttlProblem(ttl, { kind: kind === "video" || kind === "photo" ? kind : "document", chatKind: isPrivate() ? "user" : "group" });
        if (problem) { info.textContent = problem; return; }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const cap = caption();
        let media;
        if (kind === "video" && probe) media = videoMedia({ file: bytes, fileName: file.name, fileMime: file.type, duration: probe.duration, width: probe.width, height: probe.height, thumb: probe.thumb, ttl, spoiler: spoiler.checked, caption: cap });
        else if (kind === "photo") media = { type: "photo", file: bytes, fileName: file.name, fileMime: file.type, ...(ttl ? { ttlSeconds: ttl } : {}), ...(spoiler.checked ? { spoiler: true } : {}), ...(cap ? { caption: cap } : {}) };
        else media = { type: "document", file: bytes, fileName: file.name, fileMime: file.type || "application/octet-stream", ...(cap ? { caption: cap } : {}) };
        close();
        if (await send(media, kind === "video" ? "video" : kind === "photo" ? "photo" : "file") && cap) clearCaption();
      });
      body.append(input, preview, info, el("label", { class: "tg-check" }, cover, " Thumbnail frame"),
        el("label", { class: "tg-check" }, asFile, " Send as a file (no compression, not playable inline)"),
        el("label", { class: "tg-check" }, spoiler, " Hide with a spoiler"), timer,
        el("p", { class: "mw-muted", text: "The message text becomes the caption." }), go);
      if (preset) pick(preset);
    });
  }

  // ---- round video messages -----------------------------------------------------------

  function recordRound() {
    const mime = pickMime((t) => globalThis.MediaRecorder?.isTypeSupported(t));
    if (!navigator.mediaDevices?.getUserMedia || !mime || !HTMLCanvasElement.prototype.captureStream) return ctx.say("This browser can't record video messages.");
    showDialog("Round video message", async (body, close) => {
      const live = el("video", { class: "mw-round", muted: true, playsInline: true, autoplay: true });
      const status = el("p", { class: "mw-muted", role: "status", text: "Starting the camera…" });
      const timer = ttlSelect("round");
      const actions = el("div", { class: "mw-row" });
      body.append(live, status, timer, actions);
      let cam;
      try { cam = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: 640, height: 640 }, audio: { echoCancellation: true, noiseSuppression: true } }); }
      catch (e) { status.textContent = e?.name === "NotAllowedError" ? "Camera access was refused. Allow the camera for this site and try again." : `No camera available: ${e?.message || e}`; return; }
      const stopCam = () => cam.getTracks().forEach((t) => t.stop());
      const observer = new MutationObserver(() => { if (!body.isConnected) { stopCam(); observer.disconnect(); } });
      observer.observe(document.body, { childList: true, subtree: true });
      live.srcObject = cam;
      let result = null;
      const record = () => {
        result = null;
        const canvas = Object.assign(document.createElement("canvas"), { width: ROUND_SIDE, height: ROUND_SIDE });
        const g = canvas.getContext("2d");
        const stream = canvas.captureStream(30);
        for (const t of cam.getAudioTracks()) stream.addTrack(t);
        const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_000_000 });
        const parts = [];
        rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
        const started = performance.now();
        let raf;
        const draw = () => {
          const { sx, sy, side } = squareCrop(live.videoWidth || 1, live.videoHeight || 1);
          g.drawImage(live, sx, sy, side, side, 0, 0, ROUND_SIDE, ROUND_SIDE);
          const secs = (performance.now() - started) / 1000;
          status.textContent = `Recording ${clock(secs)} / ${clock(ROUND_MAX_SECONDS)}`;
          if (secs >= ROUND_MAX_SECONDS) { rec.stop(); return; }
          raf = requestAnimationFrame(draw);
        };
        rec.onstop = async () => {
          cancelAnimationFrame(raf);
          const blob = new Blob(parts, { type: baseMime(mime) });
          const duration = Math.min(ROUND_MAX_SECONDS, (performance.now() - started) / 1000);
          let thumb = null;
          try { thumb = (await probeVideo(blob)).thumb; } catch { /* sent without a thumbnail */ }
          result = { blob, duration, thumb };
          const replay = el("video", { class: "mw-round", src: URL.createObjectURL(blob), loop: true, autoplay: true, playsInline: true, muted: true });
          live.replaceWith(replay);
          status.textContent = `${clock(duration)} · ${formatBytes(blob.size)}`;
          actions.replaceChildren(el("button", { type: "button", class: "mw-btn mw-ghost", text: "Retake", onclick: () => { replay.replaceWith(live); actions.replaceChildren(startBtn); } }), sendBtn);
        };
        rec.start(500);
        draw();
        actions.replaceChildren(el("button", { type: "button", class: "mw-btn mw-primary", text: "Stop", onclick: () => rec.state !== "inactive" && rec.stop() }));
      };
      const startBtn = el("button", { type: "button", class: "mw-btn mw-primary", text: "● Record", onclick: record });
      const sendBtn = el("button", { type: "button", class: "mw-btn mw-primary", text: "Send", onclick: async () => {
        if (!result) return;
        const ttl = Number(timer.querySelector("select").value) || 0;
        const problem = roundProblem({ width: ROUND_SIDE, height: ROUND_SIDE, duration: result.duration }) || ttlProblem(ttl, { kind: "round", chatKind: isPrivate() ? "user" : "group" });
        if (problem) { status.textContent = problem; return; }
        stopCam();
        close();
        await send(videoMedia({ file: new Uint8Array(await result.blob.arrayBuffer()), fileMime: result.blob.type, duration: result.duration, width: ROUND_SIDE, height: ROUND_SIDE, thumb: result.thumb, round: true, ttl }), "video message");
      } });
      status.textContent = "Look into the camera, then record (up to 60 seconds).";
      actions.append(startBtn);
    });
  }

  // ---- music --------------------------------------------------------------------------

  function sendMusic(preset) {
    showDialog("Send music", (body, close) => {
      const input = el("input", { type: "file", accept: "audio/*", "aria-label": "Music file" });
      const title = el("input", { maxlength: "256", placeholder: "Title", "aria-label": "Title" });
      const performer = el("input", { maxlength: "256", placeholder: "Performer", "aria-label": "Performer" });
      const info = el("p", { class: "mw-muted", role: "status" });
      let file = null;
      let duration = 0;
      const pick = async (f) => {
        file = f;
        if (!f) return;
        const meta = musicMeta(f.name, await f.slice(0, 256 * 1024).arrayBuffer());
        title.value = meta.title;
        performer.value = meta.performer;
        const url = URL.createObjectURL(f);
        const probe = new Audio();
        duration = await new Promise((ok) => { probe.onloadedmetadata = () => ok(Number.isFinite(probe.duration) ? probe.duration : 0); probe.onerror = () => ok(0); probe.src = url; });
        URL.revokeObjectURL(url);
        info.textContent = `${clock(duration)} · ${formatBytes(f.size)}`;
      };
      input.addEventListener("change", () => pick(input.files[0] || null));
      body.append(input, title, performer, info, el("button", { type: "button", class: "mw-btn mw-primary", text: "Send", onclick: async () => {
        if (!file) { info.textContent = "Choose a music file first."; return; }
        const cap = caption();
        close();
        const ok = await send({ type: "audio", file: new Uint8Array(await file.arrayBuffer()), fileName: file.name, fileMime: file.type || "audio/mpeg", duration: Math.round(duration), title: title.value.trim() || undefined, performer: performer.value.trim() || undefined, ...(cap ? { caption: cap } : {}) }, "track");
        if (ok && cap) clearCaption();
      } }));
      if (preset) pick(preset);
    });
  }

  // ---- playlist player --------------------------------------------------------------------

  const audio = new Audio();
  audio.preload = "auto";
  const bar = el("div", { class: "mw-player", hidden: true, role: "region", "aria-label": "Music player" });
  ctx.messagesEl.before(bar);
  let current = null; // { id, title, performer, message, url }
  let tracks = [];
  const trackUrls = new Map();

  async function trackUrl(t) {
    if (!trackUrls.has(t.id)) {
      trackUrls.set(t.id, (async () => {
        const media = t.message.media;
        if (!(media?.fileSize > 0) || media.fileSize > MAX_IN_MEMORY) throw new Error("Too large to play here");
        const blob = await sdk.downloadMedia(client, media, signal, (d, total) => ctx.say(`Loading ${t.title}… ${progressLabel(d, total)}`));
        const type = /^audio\/[\w.+-]+$/.test(media.mimeType || "") ? media.mimeType : "audio/mpeg";
        return URL.createObjectURL(blob.slice(0, blob.size, type));
      })().catch((e) => { trackUrls.delete(t.id); throw e; }));
    }
    return trackUrls.get(t.id);
  }

  function drawBar() {
    if (!current) { bar.hidden = true; return; }
    bar.hidden = false;
    const seek = el("input", { type: "range", min: "0", max: String(Math.max(1, audio.duration || current.duration || 1)), step: "1", value: String(Math.floor(audio.currentTime)), "aria-label": "Seek" });
    seek.addEventListener("input", () => { audio.currentTime = Number(seek.value); });
    const ids = tracks.map((t) => t.id);
    bar.replaceChildren(
      el("button", { type: "button", class: "mw-icon-btn", text: "⏮", title: "Previous", "aria-label": "Previous track", disabled: neighbour(ids, current.id, -1) == null, onclick: () => step(-1) }),
      el("button", { type: "button", class: "mw-icon-btn", text: audio.paused ? "▶" : "⏸", title: audio.paused ? "Play" : "Pause", "aria-label": audio.paused ? "Play" : "Pause", onclick: () => (audio.paused ? audio.play() : audio.pause()) }),
      el("button", { type: "button", class: "mw-icon-btn", text: "⏭", title: "Next", "aria-label": "Next track", disabled: neighbour(ids, current.id, 1) == null, onclick: () => step(1) }),
      el("span", { class: "mw-player-title" }, el("b", { text: current.title }), current.performer ? el("small", { class: "mw-muted", text: ` · ${current.performer}` }) : null),
      seek,
      el("small", { class: "mw-muted mw-player-time", text: `${clock(audio.currentTime)} / ${clock(audio.duration || current.duration)}` }),
      el("button", { type: "button", class: "mw-icon-btn", text: "✕", title: "Close player", "aria-label": "Close player", onclick: stopPlayer }));
  }

  async function play(track) {
    tracks = playlistOf(ctx.history());
    if (!tracks.some((t) => t.id === track.id)) tracks.push(track);
    current = track;
    drawBar();
    try {
      audio.src = await trackUrl(track);
      await audio.play();
      ctx.say("");
      if ("mediaSession" in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: track.title, artist: track.performer });
        navigator.mediaSession.setActionHandler("previoustrack", () => step(-1));
        navigator.mediaSession.setActionHandler("nexttrack", () => step(1));
      }
    } catch (e) { ctx.fail(e, `Can't play ${track.title}.`); }
    drawBar();
  }
  function step(n) {
    if (!current) return;
    const id = neighbour(tracks.map((t) => t.id), current.id, n);
    const next = tracks.find((t) => t.id === id);
    if (next) void play(next);
  }
  function stopPlayer() { audio.pause(); audio.removeAttribute("src"); current = null; drawBar(); }
  const syncCards = () => {
    for (const b of ctx.messagesEl.querySelectorAll(".tg-music-play")) b.textContent = current && b.dataset.track === String(current.id) && !audio.paused ? "⏸" : "▶";
  };
  for (const ev of ["play", "pause", "loadedmetadata", "emptied"]) audio.addEventListener(ev, () => { drawBar(); syncCards(); });
  audio.addEventListener("timeupdate", () => {
    const seek = bar.querySelector("input[type=range]");
    if (seek && document.activeElement !== seek) seek.value = String(Math.floor(audio.currentTime));
    const t = bar.querySelector(".mw-player-time");
    if (t && current) t.textContent = `${clock(audio.currentTime)} / ${clock(audio.duration || current.duration)}`;
  });
  audio.addEventListener("ended", () => step(1));

  function musicCard(message) {
    const m = message.media;
    const track = { id: message.id, title: m.title || m.fileName || "Unknown track", performer: m.performer || "", duration: m.duration || 0, message };
    return el("div", { class: "tg-music" },
      el("button", { type: "button", class: "tg-music-play", "data-track": String(message.id), text: current?.id === message.id && !audio.paused ? "⏸" : "▶", "aria-label": `Play ${track.title}`,
        onclick: () => { if (current?.id === message.id) { if (audio.paused) audio.play(); else audio.pause(); } else void play(track); } }),
      el("span", { class: "tg-music-meta" }, el("b", { text: track.title }), el("small", { class: "mw-muted", text: [track.performer, clock(track.duration)].filter(Boolean).join(" · ") })));
  }

  // ---- self-destructing media -------------------------------------------------------------

  function ttlCard(message) {
    const s = ttlState(message, used);
    if (!s) return null;
    const card = el("button", { type: "button", class: `tg-ttl is-${s.state}`, text: `🔥 ${ttlCardText(s)}`, disabled: s.state !== "unopened" });
    if (s.state === "unopened") card.addEventListener("click", () => void openTtl(message, s, card));
    return card;
  }

  async function openTtl(message, s, card) {
    card.disabled = true;
    card.textContent = "Loading…";
    let url;
    try {
      const media = message.media;
      const bytes = await client.downloadAsBuffer(media, { abortSignal: signal });
      url = URL.createObjectURL(new Blob([bytes], { type: s.kind === "photo" ? "image/jpeg" : media.mimeType === "video/webm" ? "video/webm" : "video/mp4" }));
    } catch (e) { card.disabled = false; card.textContent = `🔥 ${ttlCardText(s)}`; ctx.fail(e, "The media could not be opened."); return; }
    // Telegram starts the timer for both sides once the content is read.
    const peer = message.chat.inputPeer;
    const read = peer?._ === "inputPeerChannel"
      ? client.call({ _: "channels.readMessageContents", channel: { _: "inputChannel", channelId: peer.channelId, accessHash: peer.accessHash }, id: [message.id] })
      : client.call({ _: "messages.readMessageContents", id: [message.id] });
    read.catch(() => {});
    const back = el("div", { class: "mw-ttl-viewer", role: "dialog", "aria-modal": "true", "aria-label": "Self-destructing media" });
    const countdown = el("div", { class: "mw-ttl-count", "aria-live": "polite" });
    const media = s.kind === "photo"
      ? el("img", { src: url, alt: "Self-destructing photo", draggable: "false" })
      : el("video", { src: url, autoplay: true, playsInline: true, controls: false, class: s.kind === "round" ? "mw-round" : "" });
    back.append(media, countdown, el("button", { type: "button", class: "mw-btn", text: "Close", onclick: () => finish() }));
    back.addEventListener("contextmenu", (e) => e.preventDefault());
    document.body.append(back);
    let left = s.viewOnce ? Infinity : s.ttl;
    let tick;
    const finish = () => {
      clearInterval(tick);
      back.remove();
      URL.revokeObjectURL(url);
      remember(s.key);
      card.replaceWith(ttlCard(message) || el("span"));
    };
    if (s.kind !== "photo") {
      media.addEventListener("loadedmetadata", () => { if (!s.viewOnce) left = Math.max(left, Math.ceil(media.duration || 0)); });
      media.addEventListener("ended", () => { if (s.viewOnce) finish(); });
    }
    const show = () => { countdown.textContent = s.viewOnce ? "View once · closes when you leave" : `${left} s`; };
    show();
    tick = setInterval(() => { if (Number.isFinite(left) && --left <= 0) finish(); else show(); }, 1000);
    document.addEventListener("keydown", function esc(e) { if (e.key === "Escape" && back.isConnected) { document.removeEventListener("keydown", esc); finish(); } });
  }

  // ---- video profile photos ------------------------------------------------------------

  function profileVideo(chat) {
    const title = chat ? `Profile video for ${chat.displayName}` : "Set a profile video";
    showDialog(title, (body, close) => {
      const input = el("input", { type: "file", accept: "video/mp4,video/webm,video/quicktime", "aria-label": "Video" });
      const start = el("input", { type: "number", min: "0", step: "0.1", value: "0", "aria-label": "Start (seconds)" });
      const still = el("input", { type: "number", min: "0", step: "0.1", value: "0", "aria-label": "Still frame (seconds into the clip)" });
      const info = el("p", { class: "mw-muted", role: "status", text: `Up to ${PROFILE_VIDEO_SECONDS} seconds; it is cropped square and re-encoded at ${PROFILE_VIDEO_SIDE} px without sound.` });
      let file = null;
      let duration = 0;
      input.addEventListener("change", async () => {
        file = input.files[0] || null;
        if (!file) return;
        try { duration = (await probeVideo(file)).duration; info.textContent = `${clock(duration)} long. The first ${PROFILE_VIDEO_SECONDS} s from the start time are used.`; } catch (e) { info.textContent = e.message; file = null; }
      });
      body.append(input, el("label", { class: "mw-privacy-row" }, el("span", { text: "Start at (s)" }), start), el("label", { class: "mw-privacy-row" }, el("span", { text: "Still frame (s into the clip)" }), still), info,
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Set video", onclick: async (e) => {
          if (!file) { info.textContent = "Choose a video first."; return; }
          e.currentTarget.disabled = true;
          try {
            const range = clampTrim(start.value, Number(start.value) + PROFILE_VIDEO_SECONDS, duration, PROFILE_VIDEO_SECONDS);
            const clip = await reencode(file, { start: range.start, end: range.end, side: PROFILE_VIDEO_SIDE, square: true, mute: true, onProgress: (p) => { info.textContent = `Re-encoding… ${Math.round(Math.min(1, p) * 100)}%`; } });
            const media = new Uint8Array(await clip.blob.arrayBuffer());
            const previewSec = Math.max(0, Math.min(Number(still.value) || 0, range.end - range.start));
            info.textContent = "Uploading…";
            if (chat) await client.setChatPhoto({ chatId: chat.inputPeer, type: "video", media, previewSec });
            else await client.setMyProfilePhoto({ type: "video", media, previewSec });
            close();
            ctx.say("Profile video set.");
          } catch (x) { info.textContent = sdk.telegramError(x, `Not set: ${x?.message || x}`); e.currentTarget.disabled = false; }
        } }));
    });
  }

  async function playProfileVideo(chat) {
    try {
      const photos = await client.getProfilePhotos(chat.inputPeer, { limit: 1 });
      const video = photos?.[0]?.thumbnails?.find((t) => t.isVideo);
      if (!video) { ctx.say(`${chat.displayName} has no profile video.`); return; }
      const bytes = await client.downloadAsBuffer(video, { abortSignal: signal });
      const url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
      showDialog(chat.displayName, (body) => body.append(el("video", { class: "mw-profile-video", src: url, autoplay: true, loop: true, muted: true, playsInline: true })));
    } catch (e) { ctx.fail(e, "The profile video could not be loaded."); }
  }

  // ---- composer button ------------------------------------------------------------------

  const btn = el("button", { type: "button", class: "mw-icon-btn", title: "Video, round video message or music", "aria-label": "Video, round video message or music", text: "🎬", onclick: (e) => {
    if (!ctx.selected()) return;
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(r.left, r.top - 8, [
      { label: "🖼 Photo or video…", run: () => sendVisual() },
      { label: "⭕ Round video message", run: recordRound },
      { label: "🎵 Music…", run: () => sendMusic() },
    ]);
  } });
  ctx.composerTools().append(btn);
  ctx.addSetting?.("🎞 Set a profile video…", () => profileVideo(null));

  return {
    renderMedia(message) {
      if (message.raw?.media?.ttlSeconds) return ttlCard(message);
      if (message.media?.type === "audio") return musicCard(message);
      return null;
    },
    chatMenu(chat, thread) {
      if (thread) return [];
      const items = [];
      if (chat.kind === "user" && !chat.self) items.push({ label: "🎞 Play profile video", run: () => playProfileVideo(chat) });
      if (chat.kind !== "user" && (chat.creator || chat.adminRights?.changeInfo)) items.push({ label: "🎞 Set a profile video…", run: () => profileVideo(chat) });
      return items;
    },
    chosen() { tracks = playlistOf(ctx.history()); },
    dispose() {
      stopPlayer();
      for (const p of trackUrls.values()) p.then((u) => URL.revokeObjectURL(u), () => {});
      btn.remove();
      bar.remove();
    },
  };
}
