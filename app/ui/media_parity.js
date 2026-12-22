// Media features of the official clients, without native dependencies:
//  * videos sent as playable, streamable video (duration, size, thumbnail and
//    cover frame measured here with a <video> element and a canvas), with a
//    "send as file" choice and a small editor (trim, quality, cover frame;
//    re-encoded with MediaRecorder where the webview can, otherwise the
//    original is sent);
//  * round video messages recorded from the camera (square, up to 60 s,
//    preview before sending);
//  * music with title and performer, and a playlist player for the tracks in
//    a chat (previous / next, media keys);
//  * self-destructing and view-once photos and videos, sent and received;
//  * video profile photos for you, groups and channels, and animated profile
//    videos where others set them.
// The backend half is app/src-tauri/src/media_parity.rs.
"use strict";

// ---- pure helpers (also loaded by scripts/media-parity.test.mjs) ----------------

const MediaParityPure = (() => {
  const VIEW_ONCE = 0x7fffffff;
  const TTL_CHOICES = [0, VIEW_ONCE, 3, 5, 10, 15, 30, 60];

  function ttlLabel(ttl) {
    if (!ttl) return "Off";
    if (ttl === VIEW_ONCE) return "View once";
    return `${ttl} s`;
  }

  /** "Artist - Title.mp3" → { performer, title }. */
  function splitFileName(name) {
    const base = String(name || "").replace(/\.[a-z0-9]{1,5}$/i, "").replace(/_/g, " ").trim();
    const m = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    return m ? { performer: m[1].trim(), title: m[2].trim() } : { performer: "", title: base };
  }

  function syncsafe(b, i) {
    return ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f);
  }

  function decodeText(bytes) {
    if (!bytes.length) return "";
    const enc = bytes[0];
    let body = bytes.subarray(1);
    let text;
    if (enc === 1 || enc === 2) {
      let le = enc === 1;
      if (enc === 1 && body.length >= 2) {
        if (body[0] === 0xff && body[1] === 0xfe) { le = true; body = body.subarray(2); } else if (body[0] === 0xfe && body[1] === 0xff) { le = false; body = body.subarray(2); }
      }
      if (enc === 2) le = false;
      let s = "";
      for (let i = 0; i + 1 < body.length; i += 2) {
        const c = le ? body[i] | (body[i + 1] << 8) : (body[i] << 8) | body[i + 1];
        if (c === 0) break;
        s += String.fromCharCode(c);
      }
      text = s;
    } else if (enc === 3) {
      text = new TextDecoder("utf-8").decode(body);
    } else {
      text = Array.from(body, (c) => String.fromCharCode(c)).join("");
    }
    return text.replace(/\u0000.*$/s, "").trim();
  }

  /** Title and performer from an ID3v2.2/2.3/2.4 tag at the start of `buf`. */
  function parseId3(buf) {
    const b = new Uint8Array(buf);
    const out = {};
    if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return out;
    const ver = b[3];
    const end = Math.min(b.length, 10 + syncsafe(b, 6));
    let i = 10;
    if (b[5] & 0x40 && ver >= 3) i += ver === 4 ? syncsafe(b, 10) : ((b[10] << 24) | (b[11] << 16) | (b[12] << 8) | b[13]) + 4;
    const want = ver === 2 ? { TT2: "title", TP1: "performer" } : { TIT2: "title", TPE1: "performer" };
    const idLen = ver === 2 ? 3 : 4, hdr = ver === 2 ? 6 : 10;
    while (i + hdr <= end) {
      const id = String.fromCharCode(...b.subarray(i, i + idLen));
      if (!/^[A-Z0-9]+$/.test(id)) break;
      let size;
      if (ver === 2) size = (b[i + 3] << 16) | (b[i + 4] << 8) | b[i + 5];
      else if (ver === 4) size = syncsafe(b, i + 4);
      else size = ((b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7]) >>> 0;
      if (size <= 0 || i + hdr + size > end) break;
      if (want[id] && !out[want[id]]) out[want[id]] = decodeText(b.subarray(i + hdr, i + hdr + size)).slice(0, 256);
      i += hdr + size;
    }
    return out;
  }

  /** Scales w×h to fit within `max` on its longer side (even numbers, for encoders). */
  function fitSize(w, h, max) {
    if (!w || !h) return { width: 0, height: 0 };
    const s = Math.min(1, max / Math.max(w, h));
    const even = (n) => Math.max(2, Math.round((n * s) / 2) * 2);
    return { width: even(w), height: even(h) };
  }

  /** The centred square of a w×h frame. */
  function squareCrop(w, h) {
    const side = Math.min(w, h);
    return { sx: Math.round((w - side) / 2), sy: Math.round((h - side) / 2), side };
  }

  /** First recorder type the webview supports, preferring MP4 (what Telegram's apps expect). */
  function pickMime(isSupported) {
    const list = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
    return list.find((t) => { try { return isSupported(t); } catch { return false; } }) || null;
  }

  /** Clamps a trim range to the clip and to `maxLen` seconds. */
  function clampTrim(start, end, duration, maxLen = Infinity) {
    let s = Math.max(0, Math.min(Number(start) || 0, duration));
    let e = Math.max(s, Math.min(Number(end) || duration, duration));
    if (e - s > maxLen) e = s + maxLen;
    return { start: s, end: e };
  }

  const QUALITIES = [
    { id: "original", label: "Original", side: 0, bps: 0 },
    { id: "1080", label: "1080p", side: 1920, bps: 6_000_000 },
    { id: "720", label: "720p", side: 1280, bps: 2_500_000 },
    { id: "480", label: "480p", side: 854, bps: 1_200_000 },
    { id: "360", label: "360p", side: 640, bps: 700_000 },
  ];

  /** Next or previous track id in a playlist (sorted message ids), or null. */
  function neighbour(ids, current, step) {
    const sorted = [...ids].sort((a, b) => a - b);
    const i = sorted.indexOf(current);
    if (i < 0) return null;
    const j = i + step;
    return j >= 0 && j < sorted.length ? sorted[j] : null;
  }

  return { VIEW_ONCE, TTL_CHOICES, ttlLabel, splitFileName, parseId3, fitSize, squareCrop, pickMime, clampTrim, QUALITIES, neighbour };
})();

if (typeof module !== "undefined" && module.exports) module.exports = MediaParityPure;

if (typeof window !== "undefined" && window.MelloGram) (() => {
  const { Bridge, UI, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const P = MediaParityPure;
  const CHUNK = 512 * 1024;
  const ROUND_SIDE = 384;
  const ROUND_MAX = 60;
  const PROFILE_SIDE = 640;
  const PROFILE_MAX = 10;
  const fmtDur = (s) => { s = Math.max(0, Math.round(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const isPrivate = (chat) => chat && chat.kind === "user" && !chat.bot;

  // ---- staging ---------------------------------------------------------------------

  function toBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  async function stageBlob(blob, name, onProgress) {
    const id = await Bridge.invoke("begin_upload", { name, size: blob.size });
    try {
      for (let at = 0; at < blob.size; at += CHUNK) {
        await Bridge.invoke("upload_chunk", { id, data: toBase64(await blob.slice(at, at + CHUNK).arrayBuffer()) });
        onProgress?.(Math.min(1, (at + CHUNK) / blob.size));
      }
      return (await Bridge.invoke("finish_upload", { id })).path;
    } catch (e) {
      Bridge.invoke("cancel_upload", { id }).catch(() => {});
      throw e;
    }
  }

  // ---- probing ---------------------------------------------------------------------

  const once = (el, ev, ms = 15000) => new Promise((ok, fail) => {
    const t = setTimeout(() => { cleanup(); fail(new Error(`timed out waiting for ${ev}`)); }, ms);
    const onEv = () => { cleanup(); ok(); };
    const onErr = () => { cleanup(); fail(new Error("the webview cannot read this file")); };
    const cleanup = () => { clearTimeout(t); el.removeEventListener(ev, onEv); el.removeEventListener("error", onErr); };
    el.addEventListener(ev, onEv);
    el.addEventListener("error", onErr);
  });

  async function seek(v, t) {
    if (Math.abs(v.currentTime - t) < 0.01 && v.readyState >= 2) return;
    const p = once(v, "seeked");
    v.currentTime = t;
    await p;
  }

  /** Loads a video blob and reads its length and size. Keeps the element for frames. */
  async function probeVideo(blob) {
    const url = URL.createObjectURL(blob);
    const v = h("video", { muted: true, playsInline: true, preload: "auto" });
    v.muted = true;
    v.src = url;
    await once(v, "loadedmetadata");
    let duration = v.duration;
    if (!Number.isFinite(duration)) {
      // MediaRecorder WebM has no duration header: seek far to find the end.
      const p = once(v, "durationchange", 8000).catch(() => {});
      v.currentTime = 1e7;
      await p;
      duration = Number.isFinite(v.duration) ? v.duration : 0;
      await seek(v, 0).catch(() => {});
    }
    if (v.readyState < 2) await once(v, "loadeddata").catch(() => {});
    return { url, video: v, duration, width: v.videoWidth, height: v.videoHeight };
  }

  async function probeAudio(blob) {
    const url = URL.createObjectURL(blob);
    const a = h("audio", { preload: "metadata" });
    a.src = url;
    try { await once(a, "loadedmetadata"); return Number.isFinite(a.duration) ? a.duration : 0; } finally { URL.revokeObjectURL(url); }
  }

  const toBlob = (canvas, type, q) => new Promise((ok) => canvas.toBlob(ok, type, q));

  /** A JPEG of the frame at `t`, at most `max` px (square crop when asked), under `maxBytes`. */
  async function frameJpeg(v, t, { max = 320, square = false, maxBytes = 200 * 1024 } = {}) {
    await seek(v, Math.max(0, Math.min(t, (v.duration || t) - 0.05)));
    const crop = square ? P.squareCrop(v.videoWidth, v.videoHeight) : { sx: 0, sy: 0, side: 0 };
    const size = square ? { width: Math.min(max, crop.side), height: Math.min(max, crop.side) } : P.fitSize(v.videoWidth, v.videoHeight, max);
    const c = h("canvas", { width: size.width, height: size.height });
    const g = c.getContext("2d");
    if (square) g.drawImage(v, crop.sx, crop.sy, crop.side, crop.side, 0, 0, size.width, size.height);
    else g.drawImage(v, 0, 0, size.width, size.height);
    for (const q of [0.85, 0.7, 0.55, 0.4]) {
      const b = await toBlob(c, "image/jpeg", q);
      if (b && b.size <= maxBytes) return b;
    }
    return null;
  }

  // ---- re-encoding (MediaRecorder; real time, no native deps) ---------------------

  const canRecordCanvas = () => !!(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream);
  const recorderMime = () => (window.MediaRecorder ? P.pickMime((t) => MediaRecorder.isTypeSupported(t)) : null);

  /**
   * Plays `v` from `start` to `end` onto a canvas (scaled to `side`, or a
   * square crop of `side` px) and records the canvas plus the sound.
   */
  async function reencode(v, { start, end, side, square = false, bps = 2_500_000, onProgress, mute = false }) {
    const mime = recorderMime();
    if (!mime || !canRecordCanvas()) throw new Error("this webview cannot re-encode video");
    const crop = square ? P.squareCrop(v.videoWidth, v.videoHeight) : null;
    const size = square ? { width: side, height: side } : P.fitSize(v.videoWidth, v.videoHeight, side || Math.max(v.videoWidth, v.videoHeight));
    const canvas = h("canvas", { width: size.width, height: size.height });
    const g = canvas.getContext("2d");
    const stream = canvas.captureStream(30);
    let ctx = null;
    if (!mute) {
      try {
        ctx = new AudioContext();
        const src = ctx.createMediaElementSource(v);
        const dest = ctx.createMediaStreamDestination();
        src.connect(dest);
        dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
      } catch { ctx = null; }
    }
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bps, audioBitsPerSecond: 96000 });
    const parts = [];
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const stopped = new Promise((ok) => (rec.onstop = ok));
    v.muted = mute;
    await seek(v, start);
    const draw = () => {
      if (crop) g.drawImage(v, crop.sx, crop.sy, crop.side, crop.side, 0, 0, size.width, size.height);
      else g.drawImage(v, 0, 0, size.width, size.height);
    };
    draw();
    rec.start(500);
    await v.play();
    await new Promise((ok) => {
      const tick = () => {
        draw();
        onProgress?.(Math.min(1, (v.currentTime - start) / Math.max(0.1, end - start)));
        if (v.currentTime >= end || v.ended) return ok();
        if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(tick); else requestAnimationFrame(tick);
      };
      tick();
    });
    v.pause();
    rec.stop();
    await stopped;
    stream.getTracks().forEach((t) => t.stop());
    ctx?.close().catch(() => {});
    return { blob: new Blob(parts, { type: mime.split(";")[0] }), width: size.width, height: size.height, duration: end - start, mime: mime.split(";")[0] };
  }

  // ---- sending ----------------------------------------------------------------------

  async function sendRich(chat, media, text) {
    const result = await Bridge.invoke("send_rich_media", { request: { chat_id: chat.id, text: text || "", format: true, media } });
    if (result?.status === "sent") App().addMessage(result.message);
    else if (result?.status === "cancelled") { if (result.reason) UI.toast(result.reason, "info"); }
    else if (result?.status === "scheduled") UI.toast("Scheduled", "success");
    return result;
  }

  const ext = (mime, fallback) => ({ "video/mp4": "mp4", "video/webm": "webm" }[mime] || fallback);

  function ttlSelect() {
    const sel = h("select", { "aria-label": "Self-destruct timer" }, ...P.TTL_CHOICES.map((t) => h("option", { value: String(t), text: P.ttlLabel(t) })));
    return sel;
  }

  function range(label, min, max, value, step = 0.1) {
    const input = h("input", { type: "range", min: String(min), max: String(max), step: String(step), value: String(value) });
    const out = h("span", { class: "mgm-range-val", text: fmtDur(value) });
    input.addEventListener("input", () => { out.textContent = `${Number(input.value).toFixed(1)} s`; });
    return { input, el: h("label", { class: "mgm-range" }, h("span", { text: label }), input, out) };
  }

  /** The send dialog for one picked photo, video or music file. */
  async function openSendDialog(file, hint) {
    const chat = App().currentChat();
    if (!chat) return UI.toast("Open a chat first", "info");
    const type = hint || (/^video\//.test(file.type) ? "video" : /^audio\//.test(file.type) ? "audio" : /^image\//.test(file.type) ? "photo" : "file");
    const caption = h("textarea", { class: "mgm-caption", rows: 2, placeholder: "Add a caption…", value: document.getElementById("composer")?.value || "" });
    const status = h("p", { class: "mg-hint mgm-status", role: "status" });
    const body = [];
    let collect;
    let probe = null;
    const ttl = ttlSelect();
    const spoiler = h("input", { type: "checkbox" });
    const asFile = h("input", { type: "checkbox" });
    const privateTools = isPrivate(chat) ? h("label", { class: "mgm-inline" }, "Self-destruct ", ttl) : h("small", { class: "mg-muted", text: "Self-destruct timers work in private chats only." });

    if (type === "photo") {
      const url = URL.createObjectURL(file);
      body.push(h("img", { class: "mgm-preview", src: url, alt: "Photo to send" }));
      body.push(h("div", { class: "mg-toolbar" }, privateTools, h("label", { class: "mg-check" }, spoiler, " Hide with spoiler"), h("label", { class: "mg-check" }, asFile, " Send as file")));
      collect = async () => {
        if (asFile.checked) return { kind: "file", blob: file, name: file.name };
        return { kind: "photo", blob: file, name: file.name, ttl: Number(ttl.value), spoiler: spoiler.checked };
      };
    } else if (type === "video") {
      try { probe = await probeVideo(file); } catch (e) { UI.toast(`Can't read this video (${e.message}); it will be sent as a file.`, "info"); }
      if (!probe || !probe.width) {
        collect = async () => ({ kind: "file", blob: file, name: file.name });
        body.push(h("p", { text: `${file.name} will be sent as a file.` }));
      } else {
        const v = probe.video;
        v.controls = true;
        v.className = "mgm-preview";
        const d = probe.duration;
        const startR = range("Start", 0, d, 0), endR = range("End", 0, d, d), coverR = range("Cover", 0, d, Math.min(1, d / 3));
        const quality = h("select", { "aria-label": "Quality" }, ...P.QUALITIES.filter((q) => !q.side || q.side < Math.max(probe.width, probe.height) * 1.01).map((q) => h("option", { value: q.id, text: q.label })));
        const canEdit = canRecordCanvas() && !!recorderMime();
        if (!canEdit) [startR.input, endR.input, quality].forEach((el) => { el.disabled = true; });
        coverR.input.addEventListener("change", () => seek(v, Number(coverR.input.value)).catch(() => {}));
        startR.input.addEventListener("change", () => seek(v, Number(startR.input.value)).catch(() => {}));
        body.push(v, h("small", { class: "mg-muted", text: `${probe.width}×${probe.height} · ${fmtDur(d)} · ${(file.size / 1048576).toFixed(1)} MB` }),
          h("details", { class: "mgm-editor" }, h("summary", { text: "Edit: trim, quality, cover" }),
            startR.el, endR.el, coverR.el, h("label", { class: "mgm-inline" }, "Quality ", quality),
            canEdit ? h("small", { class: "mg-muted", text: "Trimming or changing quality re-encodes the video in real time here (it takes as long as the clip)." })
              : h("small", { class: "mg-muted", text: "This webview can't re-encode video, so the original is sent; the cover frame still works." })),
          h("div", { class: "mg-toolbar" }, privateTools, h("label", { class: "mg-check" }, spoiler, " Hide with spoiler"), h("label", { class: "mg-check" }, asFile, " Send as file")));
        collect = async () => {
          if (asFile.checked) return { kind: "file", blob: file, name: file.name };
          const trim = P.clampTrim(startR.input.value, endR.input.value, d);
          const q = P.QUALITIES.find((x) => x.id === quality.value) || P.QUALITIES[0];
          const edited = canEdit && (trim.start > 0.05 || trim.end < d - 0.05 || q.side);
          const cover = await frameJpeg(v, Number(coverR.input.value), { max: 1280, maxBytes: 2 * 1024 * 1024 }).catch(() => null);
          const thumb = await frameJpeg(v, Number(coverR.input.value)).catch(() => null);
          let out = { blob: file, width: probe.width, height: probe.height, duration: d, mime: file.type || null, name: file.name };
          if (edited) {
            status.textContent = "Re-encoding…";
            try {
              const r = await reencode(v, { ...trim, side: q.side, bps: q.bps || 4_000_000, onProgress: (p) => { status.textContent = `Re-encoding… ${Math.round(p * 100)}%`; } });
              out = { ...r, name: file.name.replace(/\.[^.]+$/, "") + "." + ext(r.mime, "mp4") };
            } catch (e) { UI.toast(`Re-encoding failed (${e.message}); sending the original.`, "info"); }
          }
          return { kind: "video", ...out, thumb, cover, ttl: Number(ttl.value), spoiler: spoiler.checked, streaming: /mp4/.test(out.mime || file.type || "") };
        };
      }
    } else if (type === "audio") {
      const tags = { ...P.splitFileName(file.name), ...P.parseId3(await file.slice(0, 256 * 1024).arrayBuffer()) };
      const title = h("input", { value: tags.title || "", maxLength: 256, placeholder: "Title" });
      const performer = h("input", { value: tags.performer || "", maxLength: 256, placeholder: "Performer" });
      const duration = await probeAudio(file).catch(() => 0);
      body.push(h("div", { class: "mgm-music" }, h("span", { class: "mgm-music-icon", text: "🎵" }), h("div", {}, h("b", { text: file.name }), h("small", { class: "mg-muted", text: fmtDur(duration) }))),
        h("label", {}, "Title", title), h("label", {}, "Performer", performer), h("label", { class: "mg-check" }, asFile, " Send as file"));
      collect = async () => (asFile.checked ? { kind: "file", blob: file, name: file.name } : { kind: "audio", blob: file, name: file.name, duration, title: title.value, performer: performer.value });
    } else {
      collect = async () => ({ kind: "file", blob: file, name: file.name });
      body.push(h("p", { text: file.name }));
    }

    let close;
    const sendBtn = h("button", { class: "mg-btn mg-primary", text: "Send", onclick: async () => {
      sendBtn.disabled = true;
      try {
        const c = await collect();
        status.textContent = "Uploading…";
        const media = await buildMedia(c, (p) => { status.textContent = `Uploading… ${Math.round(p * 100)}%`; });
        status.textContent = "Sending…";
        await sendRich(chat, media, caption.value);
        const composer = document.getElementById("composer");
        if (composer && composer.value === caption.value) composer.value = "";
        close();
      } catch (e) {
        UI.toast(String(e?.message || e), "error");
        status.textContent = "";
        sendBtn.disabled = false;
      }
    } });
    close = UI.modal(type === "audio" ? "Send music" : type === "video" ? "Send video" : type === "photo" ? "Send photo" : "Send file", [...body, caption, status, h("div", { class: "mg-toolbar" }, sendBtn)]);
  }

  /** Stages the files of a collected choice and returns the backend's media object. */
  async function buildMedia(c, onProgress) {
    const path = await stageBlob(c.blob, c.name, onProgress);
    const media = { kind: c.kind, path, file_name: c.name, mime: c.mime || c.blob.type || null, spoiler: !!c.spoiler, ttl_seconds: c.ttl || null };
    if (c.kind === "video" || c.kind === "round") {
      media.video = { duration: c.duration, width: c.width, height: c.height, supports_streaming: !!c.streaming };
      if (c.thumb) media.thumb = await stageBlob(c.thumb, "thumb.jpg");
      if (c.cover && c.kind === "video") media.cover = await stageBlob(c.cover, "cover.jpg");
    }
    if (c.kind === "audio") media.audio = { duration: c.duration || 0, title: c.title || null, performer: c.performer || null };
    return media;
  }

  // ---- round video messages -----------------------------------------------------------

  async function recordRound() {
    const chat = App().currentChat();
    if (!chat) return UI.toast("Open a chat first", "info");
    if (!navigator.mediaDevices?.getUserMedia || !canRecordCanvas() || !recorderMime()) return UI.toast("Recording video isn't available in this webview.", "error");
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 640 } }, audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      const denied = e?.name === "NotAllowedError" || e?.name === "SecurityError";
      return UI.toast(denied ? "MelloGram isn't allowed to use the camera. Allow camera (and microphone) access in your system settings, then try again." : e?.name === "NotFoundError" ? "No camera was found." : `Camera unavailable: ${e?.message || e}`, "error");
    }
    const live = h("video", { class: "mgm-round-live", muted: true, playsInline: true, autoplay: true });
    live.muted = true;
    live.srcObject = stream;
    const ring = h("div", { class: "mgm-round" }, live);
    const clock = h("span", { class: "mgm-round-time", text: `0:00 / ${fmtDur(ROUND_MAX)}` });
    const viewOnce = h("input", { type: "checkbox" });
    const recBtn = h("button", { class: "mg-btn mg-primary", text: "● Record" });
    const sendBtn = h("button", { class: "mg-btn mg-primary", text: "Send", hidden: true });
    const retake = h("button", { class: "mg-btn", text: "Retake", hidden: true });
    let recording = null, result = null;
    const stopAll = () => { stream.getTracks().forEach((t) => t.stop()); if (recording) { clearInterval(recording.timer); try { recording.rec.stop(); } catch { /* stopped */ } } if (result) URL.revokeObjectURL(result.url); };
    const close0 = UI.modal("Round video message", [ring, clock,
      isPrivate(chat) ? h("label", { class: "mg-check" }, viewOnce, " View once") : "",
      h("div", { class: "mg-toolbar" }, recBtn, retake, sendBtn)]);
    const overlay = ring.closest(".mg-overlay");
    const close = () => { stopAll(); close0(); };
    // Closing the modal with ✕, Escape or a click outside also releases the camera.
    new MutationObserver((_, obs) => { if (!overlay?.isConnected) { stopAll(); obs.disconnect(); } }).observe(document.body, { childList: true });

    const start = async () => {
      if (live.readyState < 2) await once(live, "loadeddata").catch(() => {});
      const canvas = h("canvas", { width: ROUND_SIDE, height: ROUND_SIDE });
      const g = canvas.getContext("2d");
      const out = canvas.captureStream(30);
      stream.getAudioTracks().forEach((t) => out.addTrack(t));
      const mime = recorderMime();
      const rec = new MediaRecorder(out, { mimeType: mime, videoBitsPerSecond: 1_000_000, audioBitsPerSecond: 64000 });
      const parts = [];
      rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
      const stopped = new Promise((ok) => (rec.onstop = ok));
      let thumb = null;
      const draw = () => {
        if (!recording) return;
        const c = P.squareCrop(live.videoWidth, live.videoHeight);
        g.drawImage(live, c.sx, c.sy, c.side, c.side, 0, 0, ROUND_SIDE, ROUND_SIDE);
        requestAnimationFrame(draw);
      };
      const began = performance.now();
      recording = { rec, began, timer: setInterval(() => {
        const s = (performance.now() - began) / 1000;
        clock.textContent = `${fmtDur(s)} / ${fmtDur(ROUND_MAX)}`;
        if (!thumb && s > 0.3) toBlob(canvas, "image/jpeg", 0.8).then((b) => { thumb = b; });
        if (s >= ROUND_MAX) finish();
      }, 200) };
      ring.classList.add("mgm-recording");
      draw();
      rec.start(500);
      recBtn.textContent = "■ Stop";
      const finish = async () => {
        if (!recording) return;
        const r = recording;
        recording = null;
        clearInterval(r.timer);
        const duration = Math.min(ROUND_MAX, (performance.now() - r.began) / 1000);
        rec.stop();
        await stopped;
        ring.classList.remove("mgm-recording");
        if (duration < 1) { UI.toast("Hold on a little longer to record a round video.", "info"); recBtn.textContent = "● Record"; return; }
        const blob = new Blob(parts, { type: mime.split(";")[0] });
        result = { blob, duration, thumb, url: URL.createObjectURL(blob), mime: mime.split(";")[0] };
        const play = h("video", { class: "mgm-round-live", src: result.url, playsInline: true, autoplay: true, loop: true, controls: false });
        play.addEventListener("click", () => (play.paused ? play.play() : play.pause()));
        ring.replaceChildren(play);
        recBtn.hidden = true; retake.hidden = false; sendBtn.hidden = false;
      };
      recBtn.onclick = finish;
    };
    recBtn.onclick = start;
    retake.onclick = () => {
      if (result) URL.revokeObjectURL(result.url);
      result = null;
      ring.replaceChildren(live);
      recBtn.hidden = false; recBtn.textContent = "● Record"; recBtn.onclick = start; retake.hidden = true; sendBtn.hidden = true;
      clock.textContent = `0:00 / ${fmtDur(ROUND_MAX)}`;
    };
    sendBtn.onclick = async () => {
      if (!result) return;
      sendBtn.disabled = retake.disabled = true;
      try {
        const media = await buildMedia({ kind: "round", blob: result.blob, name: `round.${ext(result.mime, "mp4")}`, mime: result.mime, duration: result.duration, width: ROUND_SIDE, height: ROUND_SIDE, thumb: result.thumb, ttl: viewOnce.checked ? P.VIEW_ONCE : 0 },
          (p) => { clock.textContent = `Uploading… ${Math.round(p * 100)}%`; });
        await sendRich(chat, media, "");
        close();
      } catch (e) {
        UI.toast(String(e?.message || e), "error");
        sendBtn.disabled = retake.disabled = false;
      }
    };
  }

  // ---- attach menu ------------------------------------------------------------------

  function pick(accept, fn) {
    const input = h("input", { type: "file", accept, hidden: true });
    input.addEventListener("change", () => { const f = input.files?.[0]; input.remove(); if (f) fn(f); });
    document.body.append(input);
    input.click();
  }

  const mediaBtn = h("button", { class: "mg-icon-btn mgm-attach", title: "Photo or video, music, round video", "aria-label": "Send photo or video, music or a round video", text: "🎬", onclick: (e) => {
    e.stopPropagation();
    if (!App().currentChat()) return UI.toast("Open a chat first", "info");
    const r = e.currentTarget.getBoundingClientRect();
    UI.contextMenu(r.left, r.top - 4, [
      { label: "🖼 Photo or video…", onClick: () => pick("image/*,video/*", (f) => openSendDialog(f)) },
      { label: "🎵 Music…", onClick: () => pick("audio/*,.mp3,.m4a,.flac,.ogg,.opus,.wav", (f) => openSendDialog(f, "audio")) },
      { label: "⏺ Round video message", onClick: recordRound },
    ]);
  } });
  document.getElementById("attach")?.after(mediaBtn);

  // A single video or music file picked with the regular 📎 button goes
  // through the send dialog too, so it arrives as playable video / music.
  document.getElementById("composer-buttons")?.addEventListener("change", (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.type !== "file" || input.files?.length !== 1) return;
    const f = input.files[0];
    if (!/^(video|audio)\//.test(f.type) || !App().currentChat()) return;
    e.stopPropagation();
    input.value = "";
    openSendDialog(f);
  }, true);

  // ---- music playlist -----------------------------------------------------------------

  const Player = (() => {
    const audio = new Audio();
    let current = null; // message
    const title = h("b", { class: "mgm-player-title" });
    const playBtn = h("button", { class: "mg-icon-btn", title: "Play / pause", "aria-label": "Play or pause", text: "⏸", onclick: () => (audio.paused ? audio.play().catch(() => {}) : audio.pause()) });
    const seekBar = h("input", { type: "range", min: "0", max: "1000", value: "0", class: "mgm-player-seek", "aria-label": "Position" });
    const bar = h("div", { class: "mgm-player", hidden: true, role: "region", "aria-label": "Music player" },
      h("button", { class: "mg-icon-btn", title: "Previous", "aria-label": "Previous track", text: "⏮", onclick: () => step(-1) }),
      playBtn,
      h("button", { class: "mg-icon-btn", title: "Next", "aria-label": "Next track", text: "⏭", onclick: () => step(1) }),
      title, seekBar,
      h("button", { class: "mg-icon-btn", title: "Close", "aria-label": "Stop and close the player", text: "✕", onclick: () => { audio.pause(); bar.hidden = true; current = null; sync(); } }));
    document.body.append(bar);
    const label = (m) => [m.media.performer, m.media.title || m.media.file_name].filter(Boolean).join(" — ") || "Audio";
    const tracks = () => (App().loadedMessages?.() || []).filter((m) => m.chat_id === current?.chat_id && m.media?.kind === "audio");
    audio.addEventListener("play", () => { playBtn.textContent = "⏸"; sync(); });
    audio.addEventListener("pause", () => { playBtn.textContent = "▶"; sync(); });
    audio.addEventListener("ended", () => step(1));
    audio.addEventListener("timeupdate", () => { if (audio.duration) seekBar.value = String(Math.round((audio.currentTime / audio.duration) * 1000)); });
    seekBar.addEventListener("input", () => { if (audio.duration) audio.currentTime = (Number(seekBar.value) / 1000) * audio.duration; });
    const listeners = new Set();
    const sync = () => listeners.forEach((fn) => fn());
    async function play(m) {
      if (current && current.chat_id === m.chat_id && current.id === m.id) { audio.paused ? audio.play().catch(() => {}) : audio.pause(); return; }
      current = m;
      title.textContent = label(m);
      bar.hidden = false;
      sync();
      try {
        const f = await Bridge.invoke("media_file", { chatId: m.chat_id, messageId: m.id, variant: "full", mime: m.media.mime || null });
        if (current !== m) return;
        audio.src = f.url;
        await audio.play();
        if ("mediaSession" in navigator) {
          navigator.mediaSession.metadata = new MediaMetadata({ title: m.media.title || m.media.file_name || "Audio", artist: m.media.performer || "" });
          navigator.mediaSession.setActionHandler("previoustrack", () => step(-1));
          navigator.mediaSession.setActionHandler("nexttrack", () => step(1));
        }
      } catch (e) { UI.toast(`Can't play this track: ${e?.message || e}`, "error"); }
    }
    function step(n) {
      if (!current) return;
      const list = tracks();
      const id = P.neighbour(list.map((m) => m.id), current.id, n);
      const next = list.find((m) => m.id === id);
      if (next) play(next); else if (n > 0) { playBtn.textContent = "▶"; }
    }
    const playing = (m) => current && current.chat_id === m.chat_id && current.id === m.id && !audio.paused;
    return { play, playing, onChange: (fn) => listeners.add(fn), offChange: (fn) => listeners.delete(fn) };
  })();

  function musicCard(m) {
    const md = m.media;
    const label = [md.performer, md.title || md.file_name].filter(Boolean).join(" — ") || "Audio";
    const btn = h("button", { class: "mg-play-round", title: "Play", "aria-label": `Play ${label}`, text: "▶", onclick: (e) => { e.stopPropagation(); Player.play(m); } });
    let seen = false;
    const update = () => {
      seen ||= btn.isConnected;
      if (seen && !btn.isConnected) return Player.offChange(update); // the bubble was re-rendered
      btn.textContent = Player.playing(m) ? "⏸" : "▶";
    };
    const card = h("div", { class: "mg-audio mgm-music-card" }, btn,
      h("div", { class: "mg-audio-meta" }, h("b", { text: md.title || md.file_name || "Audio" }), h("small", { class: "mg-muted", text: [md.performer, fmtDur(md.duration)].filter(Boolean).join(" · ") })));
    Player.onChange(update);
    return card;
  }

  // ---- self-destructing and view-once media -----------------------------------------------

  const CONSUMED = "mg-ttl-consumed";
  const consumed = new Set(JSON.parse(localStorage.getItem(CONSUMED) || "[]"));
  const keyOf = (m) => `${m.chat_id}:${m.id}`;
  function consume(m) {
    consumed.add(keyOf(m));
    localStorage.setItem(CONSUMED, JSON.stringify([...consumed].slice(-500)));
    Bridge.invoke("purge_message_media", { chatId: m.chat_id, messageId: m.id }).catch(() => {});
  }

  function ttlBox(m) {
    const md = m.media;
    const what = md.kind === "photo" ? "photo" : md.kind === "round-video" ? "video message" : "video";
    const icon = md.view_once ? "①" : "🔥";
    const box = h("div", { class: "mgm-ttl" });
    const gone = () => box.replaceChildren(h("span", { class: "mgm-ttl-icon", text: icon }), h("span", { text: `${what[0].toUpperCase()}${what.slice(1)} ${md.view_once ? "opened" : "expired"}` }));
    if (md.expired || consumed.has(keyOf(m))) { gone(); return box; }
    const timer = md.view_once ? "View once" : `Disappears ${md.ttl_seconds} s after opening`;
    if (m.outgoing) {
      box.append(h("span", { class: "mgm-ttl-icon", text: icon }), h("span", { text: `Self-destructing ${what}` }), h("small", { class: "mg-muted", text: timer }));
      return box;
    }
    const open = async () => {
      box.classList.add("mg-loading");
      try {
        const f = await Bridge.invoke("media_file", { chatId: m.chat_id, messageId: m.id, variant: "full", mime: md.mime || null });
        if (!f?.url) throw new Error("nothing to show");
        Bridge.invoke("open_ttl_media", { chatId: m.chat_id, messageId: m.id }).catch(() => {});
        viewTtl(m, f.url, () => { consume(m); gone(); });
      } catch (e) { UI.toast(`Can't open it: ${e?.message || e}`, "error"); } finally { box.classList.remove("mg-loading"); }
    };
    box.classList.add("mg-clickable");
    box.tabIndex = 0;
    box.addEventListener("click", (e) => { e.stopPropagation(); open(); });
    box.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
    box.append(h("span", { class: "mgm-ttl-icon", text: icon }), h("span", { text: `Tap to view ${what}` }), h("small", { class: "mg-muted", text: timer }));
    return box;
  }

  /** Full-screen, no saving; closes itself when the timer runs out. */
  function viewTtl(m, url, done) {
    const md = m.media;
    const overlay = h("div", { class: "mg-viewer mgm-ttl-viewer", role: "dialog", "aria-label": "Self-destructing media" });
    const el = md.kind === "photo" ? h("img", { src: url, alt: "Self-destructing photo", draggable: false }) : h("video", { src: url, autoplay: true, playsInline: true, controls: false });
    const left = h("div", { class: "mgm-ttl-left" });
    let timer = null;
    const close = () => { clearInterval(timer); overlay.remove(); document.removeEventListener("keydown", onKey); done(); };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    overlay.addEventListener("contextmenu", (e) => e.preventDefault());
    overlay.append(el, left, h("button", { class: "mg-icon-btn mg-viewer-close", text: "✕", title: "Close", onclick: close }));
    document.addEventListener("keydown", onKey);
    document.body.append(overlay);
    if (md.view_once) {
      left.textContent = "View once: it is gone when you close it";
      if (el.tagName === "VIDEO") el.addEventListener("ended", close);
    } else {
      // Like the official apps: a video plays to its end even when the timer is shorter.
      const secs = Math.max(md.ttl_seconds || 0, md.kind === "photo" ? 0 : Math.ceil(md.duration || 0));
      const end = Date.now() + secs * 1000;
      const tick = () => { const s = Math.max(0, Math.ceil((end - Date.now()) / 1000)); left.textContent = `🔥 ${s} s`; if (s <= 0) close(); };
      tick();
      timer = setInterval(tick, 250);
    }
  }

  // ---- rendering hooks -----------------------------------------------------------------

  function hookRender() {
    const Media = window.MelloGram.Media;
    if (!Media || Media.__mgm) return !!Media;
    const base = Media.render;
    Media.render = (m) => {
      const md = m.media;
      if (md && (md.ttl_seconds || md.expired)) return ttlBox(m);
      if (md && md.kind === "audio") return musicCard(m);
      return base(m);
    };
    Media.__mgm = true;
    return true;
  }
  if (!hookRender()) addEventListener("DOMContentLoaded", hookRender);

  // ---- video profile photos ----------------------------------------------------------------

  function videoPhotoButton({ chatId = null, done } = {}) {
    if (!canRecordCanvas()) return null;
    return h("button", { class: "mg-btn", text: "Set video", title: "Use a short video (up to 10 s) as the profile photo", onclick: () => pick("video/*", (f) => profileVideoDialog(f, chatId, done)) });
  }

  async function profileVideoDialog(file, chatId, done) {
    let probe;
    try { probe = await probeVideo(file); } catch (e) { return UI.toast(`Can't read this video: ${e.message}`, "error"); }
    const v = probe.video;
    v.className = "mgm-profile-preview";
    v.loop = true;
    const d = probe.duration;
    const startR = range("Start", 0, d, 0), endR = range("End", 0, d, Math.min(d, PROFILE_MAX)), coverR = range("Still frame", 0, Math.min(d, PROFILE_MAX), 0);
    const status = h("p", { class: "mg-hint", role: "status" });
    const canEncode = !!recorderMime();
    const save = h("button", { class: "mg-btn mg-primary", text: "Save", onclick: async () => {
      save.disabled = true;
      try {
        const trim = P.clampTrim(startR.input.value, endR.input.value, d, PROFILE_MAX);
        const stillAt = Math.min(Number(coverR.input.value), trim.end - trim.start);
        let clip;
        const ready = probe.width === probe.height && d <= PROFILE_MAX + 0.4 && trim.start < 0.05 && /mp4/.test(file.type);
        if (ready) clip = { blob: file, duration: d, mime: file.type };
        else if (canEncode) {
          status.textContent = "Preparing the video…";
          clip = await reencode(v, { ...trim, side: PROFILE_SIDE, square: true, bps: 2_000_000, mute: true, onProgress: (p) => { status.textContent = `Preparing the video… ${Math.round(p * 100)}%`; } });
        } else throw new Error("This webview can't convert videos; choose a square MP4 of at most 10 seconds.");
        const still = await frameJpeg(v, trim.start + stillAt, { max: PROFILE_SIDE, square: true, maxBytes: 1024 * 1024 }).catch(() => null);
        status.textContent = "Uploading…";
        const path = await stageBlob(clip.blob, `profile.${ext(clip.mime, "mp4")}`);
        const stillPath = still ? await stageBlob(still, "still.jpg") : null;
        const args = { path, duration: clip.duration, startTs: stillAt, still: stillPath };
        if (chatId != null) await Bridge.invoke("set_chat_video", { chatId, ...args });
        else await Bridge.invoke("set_profile_video", args);
        UI.toast("Video photo set", "success");
        close();
        avatarVideos.clear();
        done?.();
      } catch (e) { UI.toast(String(e?.message || e), "error"); status.textContent = ""; save.disabled = false; }
    } });
    const close = UI.modal(chatId != null ? "Video photo for this chat" : "Your video photo", [
      h("div", { class: "mgm-profile-ring" }, v), startR.el, endR.el, coverR.el,
      h("small", { class: "mg-muted", text: "Profile videos are square and at most 10 seconds long, without sound. The still frame is shown where video doesn't play." }),
      !canEncode ? h("small", { class: "mg-muted", text: "This webview can't convert video: only a square MP4 of 10 seconds or less can be used." }) : "",
      status, h("div", { class: "mg-toolbar" }, save)]);
    v.play().catch(() => {});
  }

  // Animated profile videos in the chat info panel.
  const avatarVideos = new Map(); // chatId -> Promise<url|null>
  function animateAvatar(avatar) {
    const chat = App().currentChat();
    if (!chat || avatar.__mgm) return;
    avatar.__mgm = true;
    if (!avatarVideos.has(chat.id)) avatarVideos.set(chat.id, Bridge.invoke("chat_photo_video", { chatId: chat.id }).catch(() => null));
    avatarVideos.get(chat.id).then((url) => {
      if (!url || !avatar.isConnected) return;
      const vid = h("video", { class: "mg-avatar-img mgm-avatar-video", src: url, muted: true, loop: true, autoplay: true, playsInline: true, "aria-hidden": "true" });
      vid.muted = true;
      vid.addEventListener("error", () => vid.remove());
      avatar.append(vid);
    });
  }
  new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) {
      if (!(n instanceof Element)) continue;
      const a = n.matches(".mg-info-avatar") ? n : n.querySelector?.(".mg-info-avatar");
      if (a) animateAvatar(a);
    }
  }).observe(document.body, { childList: true, subtree: true });

  window.MelloGram.MediaParity = { openSendDialog, recordRound, videoPhotoButton, profileVideoDialog, player: Player, pure: P };
})();
