// Dictation (Telegram Desktop 7.5): speak, and the words go into the
// composer for you to check. Nothing is ever sent by itself.
//
//  1. The webview's own speech recognition (SpeechRecognition) when it has
//     one that works: live, nothing leaves the device through MelloGram
//     (the browser engine may use its vendor's speech service).
//  2. Otherwise, on a Telegram Premium account: record, upload the recording
//     and use Telegram's recogniser (messages.transcribeAudioFile). No message
//     is sent; the text comes back into the composer.
//  3. Otherwise: a clear message saying what is missing.
"use strict";

(() => {
  const { Bridge, UI, h } = window.MelloGram;
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const $ = (id) => document.getElementById(id);
  const fail = (e) => UI.toast(String(e?.message || e), "error");

  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const OPUS = ["audio/webm;codecs=opus", "audio/webm"].find((t) => window.MediaRecorder?.isTypeSupported?.(t));
  const MAX_SECONDS = 120;
  const CHUNK = 512 * 1024;
  // Remembered once the webview's recogniser turns out not to work here
  // (WebView2 and many Android WebViews expose it but refuse to run it).
  let nativeBroken = sessionStorage.getItem("mg-dictation-native") === "broken";

  const btn = h("button", { class: "mg-icon-btn mg-dictate-btn", type: "button", title: "Dictate (speech to text)", "aria-label": "Dictate", "data-state": "idle", text: "🗣" });
  const live = h("span", { class: "mg-dictation-live" });
  const label = h("span", { text: "Listening…" });
  const stopBtn = h("button", { class: "mg-btn mg-btn-small", type: "button", text: "Done" });
  const cancelBtn = h("button", { class: "mg-btn mg-btn-small", type: "button", text: "Cancel" });
  const bar = h("div", { class: "mg-dictation-bar", hidden: true, role: "status", "aria-live": "polite" }, h("span", { class: "mg-dictation-dot" }), label, live, stopBtn, cancelBtn);
  $("composer-buttons")?.append(btn);
  $("reply-bar")?.before(bar);

  let session = null; // { stop(), cancel() }
  let pending = 0; // bumped when a transcription in progress is abandoned

  function setState(state, text) {
    btn.dataset.state = state;
    bar.hidden = state === "idle";
    label.textContent = text || "";
    if (state === "idle") live.textContent = "";
    stopBtn.hidden = state === "working";
  }

  /** Puts recognised text at the cursor, for review. */
  function insert(text) {
    text = String(text || "").trim();
    if (!text) return;
    const c = $("composer");
    const start = c.selectionStart ?? c.value.length;
    const end = c.selectionEnd ?? c.value.length;
    const before = c.value.slice(0, start);
    const sep = before && !/\s$/.test(before) ? " " : "";
    c.value = before + sep + text + c.value.slice(end);
    const at = (before + sep + text).length;
    c.setSelectionRange(at, at);
    // Same as typing: resizes the box and saves the draft. Never sends.
    c.dispatchEvent(new Event("input", { bubbles: true }));
    c.focus();
  }

  // ---- 1. the webview's recogniser ---------------------------------------------------------

  function native() {
    return new Promise((resolve) => {
      const rec = new Recognition();
      rec.lang = navigator.language || "en-US";
      rec.continuous = true;
      rec.interimResults = true;
      let finalText = "";
      let failed = null;
      let heard = false;
      rec.onresult = (e) => {
        heard = true;
        let interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += `${e.results[i][0].transcript} `;
          else interim += e.results[i][0].transcript;
        }
        live.textContent = (finalText + interim).trim();
      };
      rec.onerror = (e) => { failed = e.error || "error"; };
      let cancelled = false;
      rec.onend = () => {
        session = null;
        setState("idle");
        if (cancelled) return resolve({ ok: true });
        // The engine is there but cannot run here: use the next way instead.
        if (!heard && failed && failed !== "no-speech" && failed !== "aborted") return resolve({ ok: false, error: failed });
        insert(finalText);
        resolve({ ok: true });
      };
      session = { stop: () => rec.stop(), cancel: () => { cancelled = true; rec.abort(); } };
      setState("listening", "Listening…");
      try { rec.start(); } catch (e) { session = null; setState("idle"); resolve({ ok: false, error: String(e) }); }
      setTimeout(() => session?.stop(), MAX_SECONDS * 1000);
    });
  }

  // ---- 2. Telegram's recogniser (Premium) ----------------------------------------------------

  let premium = null;
  async function isPremium() {
    if (premium == null) { try { premium = !!(await call("own_profile"))?.premium; } catch { premium = false; } }
    return premium;
  }

  const toBase64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };

  async function stage(blob) {
    const id = await call("begin_upload", { name: "dictation.webm", size: blob.size });
    try {
      for (let at = 0; at < blob.size; at += CHUNK) await call("upload_chunk", { id, data: toBase64(await blob.slice(at, at + CHUNK).arrayBuffer()) });
      return (await call("finish_upload", { id })).path;
    } catch (e) { call("cancel_upload", { id }).catch(() => {}); throw e; }
  }

  async function viaTelegram() {
    if (!navigator.mediaDevices?.getUserMedia || !OPUS) throw "This device cannot record audio here, so dictation is not available.";
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
    catch { throw "MelloGram may not use the microphone. Allow it in the system settings to dictate."; }
    const rec = new MediaRecorder(stream, { mimeType: OPUS, audioBitsPerSecond: 32000 });
    const parts = [];
    rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    const started = Date.now();
    const tick = setInterval(() => { const s = Math.floor((Date.now() - started) / 1000); live.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; if (s >= MAX_SECONDS) rec.stop(); }, 250);
    let cancelled = false;
    const done = new Promise((r) => { rec.onstop = r; });
    session = { stop: () => rec.state !== "inactive" && rec.stop(), cancel: () => { cancelled = true; if (rec.state !== "inactive") rec.stop(); } };
    setState("recording", "Recording — Telegram turns it into text");
    rec.start(250);
    await done;
    clearInterval(tick);
    stream.getTracks().forEach((t) => t.stop());
    session = null;
    if (cancelled) { setState("idle"); return; }
    setState("working", "Transcribing…");
    const mine = ++pending;
    const chat = window.MelloGram.App?.currentChat()?.id;
    try {
      const path = await stage(new Blob(parts, { type: OPUS }));
      const r = await call("dictation_transcribe", { path });
      // Cancelled meanwhile, or another chat is open now: drop it.
      if (mine !== pending || window.MelloGram.App?.currentChat()?.id !== chat) return;
      if (!r.text?.trim()) UI.toast("No speech was recognised.", "info");
      insert(r.text);
      if (r.trial_remaining != null) UI.toast(`Free transcriptions left: ${r.trial_remaining}`, "info");
    } finally { if (mine === pending) setState("idle"); }
  }

  // ---- start / stop -----------------------------------------------------------------------

  async function start() {
    if (!window.MelloGram.App?.currentChat()) return;
    if (Recognition && !nativeBroken) {
      const r = await native();
      if (r.ok) return;
      if (r.error === "not-allowed") {
        UI.toast("MelloGram may not use the microphone. Allow it in the system settings to dictate.", "error");
        return;
      }
      nativeBroken = true;
      try { sessionStorage.setItem("mg-dictation-native", "broken"); } catch { /* fine */ }
    }
    if (!(await isPremium())) {
      UI.modal("Dictation is not available", [
        h("p", { text: "This device's web engine has no working speech recognition, and Telegram's own speech recognition needs Telegram Premium." }),
        h("p", { class: "mg-hint", text: "Telegram sometimes allows a few free transcriptions without Premium. You can try one: the recording is uploaded to Telegram only for recognition, and nothing is sent to the chat." }),
        h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn", text: "Try Telegram's recognition", onclick: (e) => { e.target.closest(".mg-overlay")?.remove(); viaTelegram().catch(fail); } })),
      ]);
      return;
    }
    await viaTelegram();
  }

  btn.addEventListener("click", () => {
    if (session) { session.stop(); return; }
    if (btn.dataset.state === "working") return;
    start().catch((e) => { setState("idle"); fail(e); });
  });
  stopBtn.addEventListener("click", () => session?.stop());
  const abandon = () => { if (session) session.cancel(); else if (btn.dataset.state === "working") { pending++; setState("idle"); } };
  cancelBtn.addEventListener("click", abandon);
  // Leaving the chat ends dictation without inserting anything.
  window.MelloGram.Hooks.chatOpen.add(abandon);

  window.MelloGram.Dictation = { start, insert, available: () => !!(Recognition || OPUS) };
})();
