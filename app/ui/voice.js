// Voice notes: a 🎤 button beside Send. Records Opus with MediaRecorder,
// shows a live waveform and timer while the microphone is on, and sends the
// recording as a Telegram voice note. The backend (mellogram-voice) moves the
// Opus packets from WebM into Ogg without re-encoding and packs the waveform.
// Where the webview cannot record Opus (WKWebView records AAC), the clip is
// sent as an audio file instead.
"use strict";

(() => {
  const { Bridge, UI, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const $ = (id) => document.getElementById(id);
  const MAX_SECONDS = 60 * 60;
  const CHUNK = 512 * 1024;

  const OPUS = ["audio/webm;codecs=opus", "audio/webm"].find((t) => window.MediaRecorder?.isTypeSupported?.(t));

  const mic = h("button", { class: "mg-icon-btn mg-voice-btn", id: "voice", title: "Record a voice message", "aria-label": "Record a voice message", text: "🎤" });
  $("send")?.before(mic);
  const composer = $("composer");
  // Like Telegram: the mic shows while the composer is empty, Send otherwise.
  const sync = () => document.body.classList.toggle("mg-has-text", !!composer?.value.trim() || !$("attachments")?.hidden);
  composer?.addEventListener("input", sync);
  new MutationObserver(sync).observe($("attachments"), { attributes: true, childList: true });
  sync();

  let rec = null; // { recorder, stream, ctx, levels, started, timer, bar, canvas, cancelled }

  function toBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  async function stageBlob(blob, name) {
    const id = await Bridge.invoke("begin_upload", { name, size: blob.size });
    try {
      for (let at = 0; at < blob.size; at += CHUNK) {
        await Bridge.invoke("upload_chunk", { id, data: toBase64(await blob.slice(at, at + CHUNK).arrayBuffer()) });
      }
      return (await Bridge.invoke("finish_upload", { id })).path;
    } catch (e) {
      Bridge.invoke("cancel_upload", { id }).catch(() => {});
      throw e;
    }
  }

  function fmt(s) {
    return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  }

  function draw() {
    const { canvas, levels } = rec;
    const g = canvas.getContext("2d");
    const w = (canvas.width = canvas.clientWidth * devicePixelRatio);
    const hgt = (canvas.height = canvas.clientHeight * devicePixelRatio);
    g.clearRect(0, 0, w, hgt);
    g.fillStyle = getComputedStyle(canvas).color;
    const bar = 3 * devicePixelRatio, gap = 2 * devicePixelRatio;
    const n = Math.floor(w / (bar + gap));
    const recent = levels.slice(-n);
    recent.forEach((v, i) => {
      const bh = Math.max(bar, Math.min(1, v * 4) * hgt);
      g.fillRect(i * (bar + gap), (hgt - bh) / 2, bar, bh);
    });
  }

  async function start() {
    const chat = App().currentChat();
    if (!chat) return UI.toast("Open a chat first", "info");
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return UI.toast("Recording isn't available in this webview.", "error");
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      return UI.toast(`Microphone unavailable: ${e.message || e}`, "error");
    }
    const recorder = new MediaRecorder(stream, OPUS ? { mimeType: OPUS, audioBitsPerSecond: 32000 } : {});
    const parts = [];
    recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const canvas = h("canvas", { class: "mg-voice-wave", "aria-hidden": "true" });
    const clock = h("span", { class: "mg-voice-time", text: "0:00" });
    const bar = h("div", { class: "mg-voice-bar", role: "status", "aria-live": "polite" },
      h("span", { class: "mg-voice-dot", title: "Recording" }),
      clock, canvas,
      h("button", { class: "mg-btn", text: "Cancel", onclick: () => stop(false) }),
      h("button", { class: "mg-btn mg-primary", text: "Send", onclick: () => stop(true) }));
    document.querySelector(".mg-composer-row")?.after(bar);
    document.body.classList.add("mg-recording");
    rec = { recorder, stream, ctx, levels: [], started: performance.now(), bar, canvas, parts, chat, replyTo: null };
    rec.timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += s * s;
      rec.levels.push(Math.sqrt(sum / samples.length));
      const secs = (performance.now() - rec.started) / 1000;
      clock.textContent = fmt(secs);
      draw();
      if (secs >= MAX_SECONDS) stop(true);
    }, 50);
    recorder.start(1000);
  }

  async function stop(send) {
    if (!rec) return;
    const r = rec;
    rec = null;
    clearInterval(r.timer);
    const done = new Promise((ok) => (r.recorder.onstop = ok));
    if (r.recorder.state !== "inactive") r.recorder.stop();
    await done;
    r.stream.getTracks().forEach((t) => t.stop());
    r.ctx.close().catch(() => {});
    r.bar.remove();
    document.body.classList.remove("mg-recording");
    if (!send) return;
    const seconds = (performance.now() - r.started) / 1000;
    if (seconds < 0.7 || !r.parts.length) return UI.toast("Hold on a little longer to record a voice message.", "info");
    const blob = new Blob(r.parts, { type: r.recorder.mimeType || OPUS || "audio/mp4" });
    const opus = /webm/.test(blob.type);
    UI.toast("Sending voice message…", "info");
    try {
      const path = await stageBlob(blob, opus ? "voice.webm" : "voice.m4a");
      const request = { chat_id: r.chat.id, text: "", attachments: [path], format: false, voice: opus ? { levels: r.levels } : null };
      const result = await Bridge.invoke("send_message", { request });
      if (result?.status === "sent") App().addMessage(result.message);
      else if (result?.status === "cancelled" && result.reason) UI.toast(result.reason, "info");
    } catch (e) {
      UI.toast(String(e), "error");
    }
  }

  mic.addEventListener("click", () => (rec ? stop(true) : start()));
  addEventListener("keydown", (e) => { if (rec && e.key === "Escape") stop(false); });
  window.MelloGram.Voice = { recording: () => !!rec, cancel: () => stop(false) };
})();
