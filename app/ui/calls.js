// Voice and video calls, video chats (group calls), live streams and screen
// sharing. Media uses the webview's own WebRTC; the backend does the key
// exchange, encrypts signaling and talks to Telegram (see
// crates/mellogram-telegram/src/calls.rs). The call key never reaches this page.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const $ = (id) => document.getElementById(id);
  const call = (cmd, args) => Bridge.invoke(cmd, args);
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const isPhone = () => document.body.classList.contains("mg-phone") || matchMedia("(max-width: 720px)").matches;

  // ---- platform support ---------------------------------------------------------------

  const support = {
    webrtc: typeof window.RTCPeerConnection === "function",
    media: !!navigator.mediaDevices?.getUserMedia,
    screen: !!navigator.mediaDevices?.getDisplayMedia,
    sinks: typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype,
  };
  let caps = { platform: "unknown", relay_only: false, library_versions: [] };
  call("call_capabilities").then((c) => { caps = c || caps; support.screen &&= caps.platform !== "android" && caps.platform !== "ios"; }).catch(() => {});
  // "Use proxy for calls" or the proxy changed (connectivity.js).
  window.addEventListener("mg:proxy-changed", () => call("call_capabilities").then((c) => { if (c) caps = c; }).catch(() => {}));

  function unsupportedReason() {
    if (!support.webrtc) {
      return caps.platform === "linux"
        ? "Calls need WebRTC, which this WebKitGTK build doesn't include. Install a WebKitGTK built with WebRTC (GStreamer webrtc plugins) to make calls."
        : "Calls need WebRTC, which this webview doesn't provide. Update WebView2 (Windows) or Android System WebView.";
    }
    if (!support.media) return "This webview can't use the microphone, so calls aren't available here.";
    return null;
  }

  async function getMic() {
    return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  }
  async function getCamera(facing = "user") {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
    return s.getVideoTracks()[0];
  }
  function mediaError(e) {
    if (e?.name === "NotAllowedError") return "MelloGram isn't allowed to use the microphone or camera. Allow it in your system settings and try again.";
    if (e?.name === "NotFoundError") return "No microphone or camera was found.";
    return String(e?.message || e);
  }
  /** A silent audio track, so a listener without a microphone still has a source. */
  function silentTrack() {
    const ctx = new AudioContext();
    const dst = ctx.createMediaStreamDestination();
    const track = dst.stream.getAudioTracks()[0];
    track.enabled = false;
    track.mgCtx = ctx;
    return track;
  }

  // ---- ring tones (generated, no audio files) -----------------------------------------

  let ringCtx = null, ringTimer = null;
  function ring(kind) {
    stopRing();
    try {
      ringCtx = new AudioContext();
      const beep = () => {
        if (!ringCtx) return;
        const t = ringCtx.currentTime;
        const freqs = kind === "incoming" ? [480, 620] : [425];
        for (const [i, f] of freqs.entries()) {
          const o = ringCtx.createOscillator(), g = ringCtx.createGain();
          o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(0.12, t + 0.05 + i * 0.01);
          g.gain.setValueAtTime(0.12, t + (kind === "incoming" ? 0.9 : 1.2));
          g.gain.exponentialRampToValueAtTime(0.0001, t + (kind === "incoming" ? 1.0 : 1.3));
          o.connect(g).connect(ringCtx.destination);
          o.start(t);
          o.stop(t + 1.4);
        }
      };
      beep();
      ringTimer = setInterval(beep, kind === "incoming" ? 2500 : 4000);
    } catch { /* no audio output */ }
    if (kind === "incoming") navigator.vibrate?.([600, 400, 600]);
  }
  function stopRing() {
    clearInterval(ringTimer);
    ringTimer = null;
    ringCtx?.close().catch(() => {});
    ringCtx = null;
    navigator.vibrate?.(0);
  }

  const fmtDuration = (s) => {
    s = Math.max(0, Math.floor(s));
    const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
    return (hh ? `${hh}:${String(mm).padStart(2, "0")}` : String(mm)) + ":" + String(ss).padStart(2, "0");
  };

  // ======================================================================================
  // One-to-one calls
  // ======================================================================================

  /** The current call: { id, userId, name, photo, outgoing, video, state, pc, ... } */
  let cur = null;

  function iconBtn(text, title, onclick, cls = "") {
    return h("button", { class: `mg-call-btn ${cls}`, title, "aria-label": title, text, onclick });
  }

  function buildView(c) {
    const remoteVideo = h("video", { class: "mg-call-remote", autoplay: true, playsInline: true });
    const localVideo = h("video", { class: "mg-call-local", autoplay: true, playsInline: true, muted: true, hidden: true });
    const remoteAudio = h("audio", { autoplay: true });
    const status = h("div", { class: "mg-call-status", role: "status", "aria-live": "polite", text: "" });
    const emoji = h("button", { class: "mg-call-emoji", hidden: true, title: "Encryption key", onclick: () => showKey() });
    const remoteState = h("div", { class: "mg-call-remote-state", hidden: true });
    const avatar = h("div", { class: "mg-call-avatar" }, App().avatar(c.name, c.userId, c.photo));
    const buttons = h("div", { class: "mg-call-buttons" });
    const minimize = h("button", { class: "mg-icon-btn mg-call-min", title: "Minimize", text: "▁", onclick: () => setMinimized(true) });
    const root = h("div", { class: "mg-call-view", role: "dialog", "aria-label": `Call with ${c.name}` },
      remoteVideo, remoteAudio,
      h("div", { class: "mg-call-top" }, minimize, emoji),
      h("div", { class: "mg-call-center" }, avatar, h("h2", { class: "mg-call-name", text: c.name }), status, remoteState),
      localVideo, buttons);
    const bar = h("button", { class: "mg-call-bar", hidden: true, onclick: () => setMinimized(false) });
    document.body.append(root, bar);
    return { root, bar, remoteVideo, localVideo, remoteAudio, status, emoji, remoteState, avatar, buttons };
  }

  function setMinimized(on) {
    if (!cur) return;
    cur.ui.root.hidden = on;
    cur.ui.bar.hidden = !on;
    renderBar();
  }
  function renderBar() {
    if (!cur) return;
    const t = cur.started ? fmtDuration((Date.now() - cur.started) / 1000) : cur.ui.status.textContent;
    cur.ui.bar.textContent = `📞 ${cur.name} · ${t}${cur.muted ? " · muted" : ""} — tap to return`;
  }

  function setStatus(text) {
    if (!cur) return;
    cur.ui.status.textContent = text;
    renderBar();
  }

  function renderButtons() {
    if (!cur) return;
    const b = cur.ui.buttons;
    if (cur.state === "incoming") {
      b.replaceChildren(...[
        iconBtn("✕", "Decline", () => hangUp("busy"), "mg-call-red"),
        cur.video ? iconBtn("🎥", "Answer with video", () => answer(true), "mg-call-green") : null,
        iconBtn("📞", "Answer", () => answer(false), "mg-call-green")
    ].filter(Boolean));
      return;
    }
    const cams = cur.cameras || 0;
    b.replaceChildren(...[
      iconBtn(cur.muted ? "🔇" : "🎙", cur.muted ? "Unmute" : "Mute", toggleMute, cur.muted ? "mg-call-on" : ""),
      iconBtn(cur.camera ? "📷" : "🚫", cur.camera ? "Turn camera off" : "Turn camera on", toggleCamera, cur.camera ? "mg-call-on" : ""),
      cur.camera && cams > 1 ? iconBtn("🔄", "Switch camera", switchCamera) : null,
      support.screen && caps.platform !== "android" ? iconBtn("🖥", cur.screen ? "Stop sharing screen" : "Share screen", toggleScreen, cur.screen ? "mg-call-on" : "") : null,
      support.sinks || caps.platform === "android" ? iconBtn("🔈", "Audio output", pickOutput) : null,
      iconBtn("✆", "Hang up", () => hangUp("hangup"), "mg-call-red")
    ].filter(Boolean));
  }

  function showKey() {
    if (!cur?.emojis) return;
    UI.modal("Encryption key", [
      h("div", { class: "mg-call-emoji-big", text: cur.emojis.join(" ") }),
      h("p", { text: `If ${cur.name} sees the same emoji, this call is end-to-end encrypted and no one in between can listen.` }),
    ]);
  }

  function startView(c) {
    if (cur) closeView();
    cur = { muted: false, camera: false, screen: false, ...c };
    cur.ui = buildView(cur);
    document.addEventListener("keydown", onKey);
    renderButtons();
    navigator.mediaDevices?.enumerateDevices?.().then((d) => { if (cur) { cur.cameras = d.filter((x) => x.kind === "videoinput").length; renderButtons(); } }).catch(() => {});
  }

  function onKey(e) {
    if (e.key === "Escape" && cur && !cur.ui.root.hidden && cur.state !== "incoming") setMinimized(true);
  }

  function closeView() {
    if (!cur) return;
    stopRing();
    clearInterval(cur.timer);
    clearTimeout(cur.connectTimer);
    try { cur.pc?.close(); } catch {}
    for (const t of [cur.mic, cur.camTrack, cur.screenTrack, cur.screenAudio, cur.mixTrack]) try { t?.stop(); } catch {}
    cur.mixCtx?.close().catch(() => {});
    cur.ui.root.remove();
    cur.ui.bar.remove();
    document.removeEventListener("keydown", onKey);
    cur = null;
  }

  // ---- starting, answering, ending -------------------------------------------------------

  async function startCall(chat, video) {
    const why = unsupportedReason();
    if (why) return UI.toast(why, "error");
    if (cur || group) return UI.toast("You're already in a call.", "error");
    let mic;
    try { mic = await getMic(); } catch (e) { return UI.toast(mediaError(e), "error"); }
    startView({ id: null, userId: chat.id, name: chat.title || chat.name || "Call", photo: chat.photo, outgoing: true, video, state: "requesting", mic });
    setStatus("Requesting…");
    try {
      cur.id = await call("call_request", { userId: chat.id, video });
      if (video) toggleCamera();
    } catch (e) {
      closeView();
      fail(e);
    }
  }

  async function answer(video) {
    if (!cur || cur.state !== "incoming") return;
    stopRing();
    const why = unsupportedReason();
    if (why) { UI.toast(why, "error"); return hangUp("busy"); }
    try { cur.mic = await getMic(); } catch (e) { UI.toast(mediaError(e), "error"); return hangUp("busy"); }
    cur.state = "accepting";
    renderButtons();
    setStatus("Exchanging encryption keys…");
    if (video) toggleCamera();
    try { await call("call_accept", { callId: cur.id }); } catch (e) { fail(e); }
  }

  async function hangUp(reason) {
    if (!cur) return;
    const c = cur;
    if (c.id) call("call_discard", { callId: c.id, reason }).catch(() => {});
    if (!c.id || reason === "busy") closeView();
    else setTimeout(() => { if (cur === c) closeView(); }, 4000); // the ended event closes it sooner
  }

  // ---- WebRTC -------------------------------------------------------------------------

  function signal(obj) {
    if (!cur?.id) return;
    call("call_signal", { callId: cur.id, data: JSON.stringify(obj) }).catch((e) => console.warn("signaling", e));
  }

  function sendMediaState() {
    if (!cur?.pc) return;
    signal({ "@type": "MediaState", muted: !!cur.muted, lowBattery: false, videoState: cur.camera ? "active" : "inactive", videoRotation: 0, screencastState: cur.screen ? "active" : "inactive" });
  }

  function startPeer(ready) {
    const c = cur;
    c.state = "connecting";
    c.emojis = ready.emojis;
    c.ui.emoji.textContent = ready.emojis.join("");
    c.ui.emoji.hidden = false;
    setStatus("Connecting…");
    renderButtons();
    const relay = !ready.p2p_allowed || caps.relay_only;
    const pc = new RTCPeerConnection({ iceServers: ready.ice_servers, iceTransportPolicy: relay ? "relay" : "all", bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });
    c.pc = pc;
    c.polite = !ready.outgoing; // the caller wins offer collisions
    c.makingOffer = false;
    c.ignoreOffer = false;
    c.pendingCandidates = [];
    c.audioSender = pc.addTransceiver(c.mixTrack || c.mic.getAudioTracks()[0], { direction: "sendrecv", streams: [new MediaStream()] }).sender;
    c.videoTx = pc.addTransceiver("video", { direction: "sendrecv" });
    if (c.camTrack || c.screenTrack) c.videoTx.sender.replaceTrack(c.screenTrack || c.camTrack);
    pc.ontrack = (e) => {
      if (e.track.kind === "audio") {
        c.ui.remoteAudio.srcObject = new MediaStream([e.track]);
      } else {
        c.ui.remoteVideo.srcObject = new MediaStream([e.track]);
        e.track.onunmute = () => c.ui.root.classList.add("mg-call-has-video");
        e.track.onmute = () => c.ui.root.classList.remove("mg-call-has-video");
      }
    };
    pc.onicecandidate = (e) => {
      if (e.candidate && e.candidate.candidate) signal({ "@type": "candidate", sdp: e.candidate.candidate, mid: e.candidate.sdpMid ?? "0", mline: e.candidate.sdpMLineIndex ?? 0 });
    };
    pc.onnegotiationneeded = async () => {
      // The caller makes the first offer; afterwards either side may renegotiate.
      if (!ready.outgoing && !c.negotiatedOnce) return;
      try {
        c.makingOffer = true;
        await pc.setLocalDescription();
        signal({ "@type": pc.localDescription.type, sdp: pc.localDescription.sdp });
      } catch (e) { console.warn("offer", e); } finally { c.makingOffer = false; }
    };
    pc.onconnectionstatechange = () => {
      if (cur !== c) return;
      const s = pc.connectionState;
      if (s === "connected") {
        clearTimeout(c.connectTimer);
        if (!c.started) {
          c.started = Date.now();
          c.timer = setInterval(() => { if (cur === c) setStatus(fmtDuration((Date.now() - c.started) / 1000)); }, 1000);
        }
        c.state = "active";
        setStatus(fmtDuration((Date.now() - c.started) / 1000));
        sendMediaState();
      } else if (s === "disconnected") {
        setStatus("Reconnecting…");
      } else if (s === "failed") {
        if (ready.outgoing && !c.restarted) { c.restarted = true; pc.restartIce(); setStatus("Reconnecting…"); } else { UI.toast("The call connection failed.", "error"); hangUp("disconnect"); }
      }
    };
    c.connectTimer = setTimeout(() => { if (cur === c && !c.started) { UI.toast("Couldn't connect the call. The other app may not support MelloGram's call protocol, or a firewall blocks it.", "error"); hangUp("disconnect"); } }, 40000);
  }

  async function onSignal(data) {
    const c = cur;
    if (!c?.pc) { (c && (c.early ||= []).push(data)); return; }
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const pc = c.pc;
    try {
      if (msg["@type"] === "offer" || msg["@type"] === "answer") {
        const collision = msg["@type"] === "offer" && (c.makingOffer || pc.signalingState !== "stable");
        c.ignoreOffer = !c.polite && collision;
        if (c.ignoreOffer) return;
        await pc.setRemoteDescription({ type: msg["@type"], sdp: msg.sdp });
        c.negotiatedOnce = true;
        for (const cand of c.pendingCandidates.splice(0)) await pc.addIceCandidate(cand).catch(() => {});
        if (msg["@type"] === "offer") {
          await pc.setLocalDescription();
          signal({ "@type": pc.localDescription.type, sdp: pc.localDescription.sdp });
        }
      } else if (msg["@type"] === "candidate") {
        const cand = { candidate: msg.sdp, sdpMid: msg.mid, sdpMLineIndex: msg.mline };
        if (!pc.remoteDescription) c.pendingCandidates.push(cand);
        else await pc.addIceCandidate(cand).catch((e) => { if (!c.ignoreOffer) console.warn("candidate", e); });
      } else if (msg["@type"] === "MediaState") {
        const bits = [];
        if (msg.muted) bits.push(`${c.name} is muted`);
        if (msg.videoState === "suspended") bits.push("Video paused");
        if (msg.lowBattery) bits.push(`${c.name}'s battery is low`);
        c.ui.remoteState.textContent = bits.join(" · ");
        c.ui.remoteState.hidden = !bits.length;
        c.ui.root.classList.toggle("mg-call-has-video", msg.videoState === "active" || msg.screencastState === "active");
      }
    } catch (e) { console.warn("signaling message", e); }
  }

  // ---- controls -------------------------------------------------------------------------

  function toggleMute() {
    if (!cur) return;
    cur.muted = !cur.muted;
    for (const t of cur.mic?.getAudioTracks() || []) t.enabled = !cur.muted;
    renderButtons();
    renderBar();
    sendMediaState();
  }

  async function setVideoTrack(track) {
    if (!cur) return;
    cur.ui.localVideo.srcObject = track ? new MediaStream([track]) : null;
    cur.ui.localVideo.hidden = !track;
    cur.ui.localVideo.classList.toggle("mg-call-mirror", !!track && track === cur.camTrack && cur.facing !== "environment");
    if (cur.videoTx) await cur.videoTx.sender.replaceTrack(track || null).catch(() => {});
  }

  async function toggleCamera() {
    if (!cur) return;
    if (cur.camera) {
      cur.camTrack?.stop();
      cur.camTrack = null;
      cur.camera = false;
      await setVideoTrack(cur.screenTrack || null);
    } else {
      try { cur.camTrack = await getCamera(cur.facing || "user"); } catch (e) { return UI.toast(mediaError(e), "error"); }
      cur.camera = true;
      if (!cur.screen) await setVideoTrack(cur.camTrack);
    }
    renderButtons();
    sendMediaState();
  }

  async function switchCamera() {
    if (!cur?.camera) return;
    cur.facing = cur.facing === "environment" ? "user" : "environment";
    let t;
    try { t = await getCamera(cur.facing); } catch (e) { return UI.toast(mediaError(e), "error"); }
    cur.camTrack?.stop();
    cur.camTrack = t;
    if (!cur.screen) await setVideoTrack(t);
  }

  /** Screen sharing, with the shared app's or system's sound mixed into the
   *  microphone where the webview offers it. */
  async function toggleScreen() {
    if (!cur) return;
    if (cur.screen) return stopScreen();
    let stream;
    try { stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: true }); } catch (e) { if (e?.name !== "NotAllowedError") fail(mediaError(e)); return; }
    cur.screenTrack = stream.getVideoTracks()[0];
    cur.screenTrack.onended = () => stopScreen();
    cur.screen = true;
    const sys = stream.getAudioTracks()[0];
    if (sys && cur.audioSender) {
      try {
        const ctx = new AudioContext(), dst = ctx.createMediaStreamDestination();
        ctx.createMediaStreamSource(cur.mic).connect(dst);
        ctx.createMediaStreamSource(new MediaStream([sys])).connect(dst);
        cur.mixCtx = ctx;
        cur.screenAudio = sys;
        cur.mixTrack = dst.stream.getAudioTracks()[0];
        await cur.audioSender.replaceTrack(cur.mixTrack);
      } catch (e) { console.warn("screen audio", e); }
    }
    await setVideoTrack(cur.screenTrack);
    renderButtons();
    sendMediaState();
    UI.toast(sys ? "Sharing your screen with sound." : "Sharing your screen.");
  }

  async function stopScreen() {
    if (!cur?.screen) return;
    cur.screenTrack?.stop();
    cur.screenAudio?.stop();
    cur.screenTrack = cur.screenAudio = null;
    cur.screen = false;
    if (cur.mixTrack && cur.audioSender) {
      await cur.audioSender.replaceTrack(cur.mic.getAudioTracks()[0]).catch(() => {});
      cur.mixTrack.stop();
      cur.mixCtx?.close().catch(() => {});
      cur.mixTrack = cur.mixCtx = null;
    }
    await setVideoTrack(cur.camTrack || null);
    renderButtons();
    sendMediaState();
  }

  async function pickOutput() {
    if (!cur) return;
    if (!support.sinks) return UI.toast("Use your phone's volume buttons or connect a headset to change where call audio plays.");
    const outs = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === "audiooutput");
    if (!outs.length) return UI.toast("No other audio outputs found.");
    const r = cur.ui.buttons.getBoundingClientRect();
    UI.contextMenu(r.left + r.width / 2, r.top - 8, outs.map((d, i) => ({ label: d.label || `Output ${i + 1}`, onClick: () => cur?.ui.remoteAudio.setSinkId(d.deviceId).catch(fail) })));
  }

  // ---- after the call ---------------------------------------------------------------------

  function rate(ev) {
    let stars = 0;
    const row = h("div", { class: "mg-call-stars", role: "radiogroup", "aria-label": "Rating" });
    const comment = h("textarea", { class: "mg-input", rows: 2, placeholder: "What went wrong? (optional)", maxlength: 500, hidden: true });
    const draw = () => row.replaceChildren(...[1, 2, 3, 4, 5].map((n) => h("button", { class: `mg-icon-btn${n <= stars ? " mg-on" : ""}`, role: "radio", "aria-checked": String(n === stars), text: n <= stars ? "★" : "☆", onclick: () => { stars = n; comment.hidden = n >= 4; draw(); } })));
    draw();
    const close = UI.modal("Rate this call", [row, comment, h("div", { class: "mg-toolbar" },
      h("button", { class: "mg-btn mg-primary", text: "Send", onclick: () => { if (stars) call("call_rate", { callId: ev.call_id, accessHash: ev.access_hash, rating: stars, comment: comment.value }).catch(fail); close(); } }),
      h("button", { class: "mg-btn", text: "Skip", onclick: () => close() }))]);
  }

  async function debugLog(ev, pc) {
    try {
      const stats = {};
      if (pc) (await pc.getStats()).forEach((r) => { if (["candidate-pair", "inbound-rtp", "outbound-rtp", "transport"].includes(r.type)) stats[r.id] = r; });
      await call("call_save_debug", { callId: ev.call_id, accessHash: ev.access_hash, data: JSON.stringify({ client: "MelloGram", version: caps.library_versions[0], stats }) });
    } catch { /* optional */ }
  }

  // ---- events from the backend --------------------------------------------------------------

  const ENDED = { missed: "Missed call", busy: "Line busy", hangup: "Call ended", disconnect: "Call disconnected", conference: "Moved to a group call" };

  function onCallEvent(ev) {
    switch (ev.kind) {
      case "incoming": {
        if (cur || group) return; // the backend already answered busy
        startView({ id: ev.call_id, userId: ev.user_id, name: ev.name, photo: ev.photo, outgoing: false, video: ev.video, state: "incoming" });
        setStatus(ev.video ? "Incoming video call" : "Incoming call");
        ring("incoming");
        break;
      }
      case "state": {
        if (!cur || cur.id !== ev.call_id) return;
        if (ev.state === "ringing") { setStatus("Ringing…"); ring("outgoing"); } else if (ev.state === "waiting") setStatus("Calling…");
        else if (ev.state === "exchanging-keys") { stopRing(); setStatus("Exchanging encryption keys…"); }
        break;
      }
      case "ready": {
        if (!cur || cur.id !== ev.call_id) return;
        stopRing();
        startPeer(ev);
        for (const d of (cur.early || []).splice(0)) onSignal(d);
        break;
      }
      case "signaling":
        if (cur && cur.id === ev.call_id) onSignal(ev.data);
        break;
      case "error":
        if (cur && cur.id === ev.call_id) UI.toast(ev.message, "error");
        break;
      case "ended": {
        if (!cur || cur.id !== ev.call_id) { if (ev.reason === "missed") UI.toast("Missed call"); refreshLog(); return; }
        const pc = cur.pc;
        setStatus(ENDED[ev.reason] || "Call ended");
        stopRing();
        if (ev.need_debug) debugLog(ev, pc);
        setTimeout(() => closeView(), 1200);
        if (ev.need_rating) setTimeout(() => rate(ev), 1300);
        refreshLog();
        break;
      }
      default: onGroupEvent(ev);
    }
  }

  Bridge.listen("mg://event", (ev) => { if (ev?.type === "call" && ev.call) onCallEvent(ev.call); });

  // A reloaded page during a call: say so rather than leaving it dangling.
  Hooks.ready.add(() => {
    call("call_active").then((a) => {
      if (!a || cur) return;
      UI.toast("A call was interrupted by a reload; it has been ended.", "error");
      call("call_discard", { callId: a.call_id, reason: "disconnect" }).catch(() => {});
    }).catch(() => {});
  });

  // ======================================================================================
  // Group calls (video chats) and live streams
  // ======================================================================================

  let group = null;

  const refArg = (g) => ({ id: g.call.id, access_hash: g.call.access_hash });

  async function openVideoChat(chat) {
    const why = unsupportedReason();
    if (group) return group.ui.root.hidden ? (group.ui.root.hidden = false, group.ui.bar.hidden = true) : null;
    if (cur) return UI.toast("Finish your call first.", "error");
    let info;
    try { info = await call("group_call_for_chat", { chatId: chat.id }); } catch (e) { return fail(e); }
    if (!info) {
      const admin = await call("chat_admin", { chatId: chat.id }).then((a) => a?.creator || a?.rights?.manage_call).catch(() => false);
      if (!admin) return UI.toast("There's no video chat here right now.");
      return startDialog(chat);
    }
    if (info.schedule_date && info.schedule_date > Date.now() / 1000) return scheduledDialog(chat, info);
    if (why) return UI.toast(why, "error");
    joinDialog(chat, info);
  }

  function startDialog(chat) {
    const title = h("input", { class: "mg-input", placeholder: "Title (optional)", maxlength: 64 });
    const when = h("input", { class: "mg-input", type: "datetime-local" });
    const rtmp = h("input", { type: "checkbox" });
    const close = UI.modal(chat.kind === "channel" ? "Start a live stream" : "Start a video chat", [
      title,
      h("label", { class: "mg-row" }, rtmp, " Stream with another app (RTMP, e.g. OBS)"),
      h("label", { class: "mg-row" }, "Schedule for later: ", when),
      h("div", { class: "mg-toolbar" },
        h("button", { class: "mg-btn mg-primary", text: "Start", onclick: async () => {
          close();
          const schedule = when.value ? Math.floor(new Date(when.value).getTime() / 1000) : null;
          try {
            const info = await call("group_call_create", { chatId: chat.id, title: title.value || null, rtmp: rtmp.checked, scheduleDate: schedule });
            if (rtmp.checked) await rtmpDialog(chat);
            if (!schedule && !rtmp.checked) joinDialog(chat, info);
            else if (schedule) UI.toast("Video chat scheduled.");
          } catch (e) { fail(e); }
        } }),
        h("button", { class: "mg-btn", text: "Cancel", onclick: () => close() })),
    ]);
  }

  async function rtmpDialog(chat) {
    let r;
    try { r = await call("group_call_rtmp", { chatId: chat.id, revoke: false }); } catch (e) { return fail(e); }
    const key = h("code", { class: "mg-call-secret", text: "••••••••••" });
    UI.modal("Stream with RTMP", [
      h("p", { text: "Paste these into your streaming app (OBS, XSplit…). Keep the key secret: anyone with it can stream here." }),
      h("b", { text: "Server URL" }), h("code", { class: "mg-call-secret", text: r.url }),
      h("button", { class: "mg-btn mg-small", text: "Copy URL", onclick: () => navigator.clipboard?.writeText(r.url) }),
      h("b", { text: "Stream key" }), key,
      h("div", { class: "mg-toolbar" },
        h("button", { class: "mg-btn mg-small", text: "Show", onclick: () => { key.textContent = r.key; } }),
        h("button", { class: "mg-btn mg-small", text: "Copy key", onclick: () => navigator.clipboard?.writeText(r.key) }),
        h("button", { class: "mg-btn mg-small mg-danger", text: "Revoke key", onclick: async () => {
          if (!await UI.confirm("Revoke stream key?", "Your streaming app will stop working until you paste the new key.", "Revoke")) return;
          try { r = await call("group_call_rtmp", { chatId: chat.id, revoke: true }); key.textContent = r.key; } catch (e) { fail(e); }
        } })),
    ]);
  }

  function scheduledDialog(chat, info) {
    const when = new Date(info.schedule_date * 1000).toLocaleString();
    const close = UI.modal(info.title || "Scheduled video chat", [
      h("p", { text: `Starts ${when}.` }),
      h("div", { class: "mg-toolbar" },
        h("button", { class: "mg-btn", text: info.schedule_start_subscribed ? "Don't notify me" : "Notify me", onclick: () => { call("group_call_subscribe", { call: refArg({ call: info }), subscribed: !info.schedule_start_subscribed }).then(() => UI.toast("Saved.")).catch(fail); close(); } }),
        info.can_change_join_muted ? h("button", { class: "mg-btn mg-primary", text: "Start now", onclick: async () => { close(); try { await call("group_call_start_scheduled", { call: refArg({ call: info }) }); joinDialog(chat, { ...info, schedule_date: null }); } catch (e) { fail(e); } } }) : null),
    ]);
  }

  async function joinDialog(chat, info) {
    const people = await call("group_call_join_as", { chatId: chat.id }).catch(() => []);
    const as = h("select", { class: "mg-input" }, ...people.map((p) => h("option", { value: String(p.id), text: p.name })));
    const muted = h("input", { type: "checkbox", checked: true });
    const close = UI.modal(info.title || (info.rtmp_stream ? "Live stream" : "Video chat"), [
      h("p", { class: "mg-muted", text: `${info.participants_count} ${info.participants_count === 1 ? "participant" : "participants"}` }),
      people.length > 1 ? h("label", { class: "mg-row" }, "Join as ", as) : null,
      h("label", { class: "mg-row" }, muted, " Join with microphone muted"),
      h("div", { class: "mg-toolbar" },
        h("button", { class: "mg-btn mg-primary", text: "Join", onclick: () => { close(); joinGroup(chat, info, { muted: muted.checked, joinAs: people.length > 1 && as.value ? Number(as.value) : null }); } }),
        h("button", { class: "mg-btn", text: "Cancel", onclick: () => close() })),
    ]);
  }

  // ---- group call view -------------------------------------------------------------------

  function buildGroupView(g) {
    const grid = h("div", { class: "mg-gc-grid" });
    const list = h("ul", { class: "mg-gc-list", "aria-label": "Participants" });
    const status = h("div", { class: "mg-call-status", role: "status", "aria-live": "polite" });
    const title = h("h2", { class: "mg-call-name", text: g.call.title || g.chat.title || "Video chat" });
    const rec = h("span", { class: "mg-gc-rec", hidden: true, text: "● REC" });
    const buttons = h("div", { class: "mg-call-buttons" });
    const audio = h("div", { hidden: true });
    const root = h("div", { class: "mg-call-view mg-gc-view", role: "dialog", "aria-label": "Video chat" },
      h("div", { class: "mg-call-top" },
        h("button", { class: "mg-icon-btn mg-call-min", title: "Minimize", text: "▁", onclick: () => { root.hidden = true; bar.hidden = false; } }),
        h("div", { class: "mg-gc-head" }, title, rec, status),
        h("button", { class: "mg-icon-btn", title: "Video chat settings", text: "⋯", onclick: (e) => groupMenu(e) })),
      h("div", { class: "mg-gc-body" }, grid, list), buttons, audio);
    const bar = h("button", { class: "mg-call-bar", hidden: true, onclick: () => { root.hidden = false; bar.hidden = true; } });
    document.body.append(root, bar);
    return { root, bar, grid, list, status, title, rec, buttons, audio };
  }

  function groupStatus(text) {
    if (!group) return;
    group.ui.status.textContent = text;
    group.ui.bar.textContent = `🎙 ${group.call.title || group.chat.title} · ${text} — tap to return`;
  }

  function renderGroupButtons() {
    const g = group;
    if (!g) return;
    const me = g.participants.get(g.selfId);
    const canSpeak = !me || me.can_self_unmute || !me.muted;
    g.ui.buttons.replaceChildren(...[
      canSpeak
        ? iconBtn(g.muted ? "🔇" : "🎙", g.muted ? "Unmute" : "Mute", groupToggleMute, g.muted ? "" : "mg-call-on")
        : iconBtn(g.hand ? "✋" : "🖐", g.hand ? "Lower hand" : "Raise hand", groupToggleHand, g.hand ? "mg-call-on" : ""),
      g.call.can_start_video !== false && !g.stream ? iconBtn(g.camera ? "📷" : "🚫", g.camera ? "Turn camera off" : "Turn camera on", groupToggleCamera, g.camera ? "mg-call-on" : "") : null,
      support.screen && !g.stream ? iconBtn("🖥", g.presenting ? "Stop sharing screen" : "Share screen", groupToggleScreen, g.presenting ? "mg-call-on" : "") : null,
      iconBtn("✆", "Leave", () => leaveGroup(), "mg-call-red")
    ].filter(Boolean));
  }

  function renderParticipants() {
    const g = group;
    if (!g) return;
    const ps = [...g.participants.values()].filter((p) => !p.left).sort((a, b) => (b.is_self - a.is_self) || ((b.active_date || 0) - (a.active_date || 0)));
    g.ui.list.replaceChildren(...ps.map((p) => {
      const state = p.raise_hand ? "✋ wants to speak" : p.muted ? (p.can_self_unmute ? "muted" : "muted by admin") : (g.speaking.has(p.source) ? "speaking" : "listening");
      const el = h("li", { class: `mg-gc-member${g.speaking.has(p.source) ? " mg-speaking" : ""}`, tabindex: 0, oncontextmenu: (e) => { e.preventDefault(); memberMenu(e, p); }, onclick: (e) => memberMenu(e, p) },
        App().avatar(p.name, p.peer_id, p.photo),
        h("div", {}, h("b", { text: p.is_self ? `${p.name} (you)` : p.name }), h("small", { class: "mg-muted", text: p.about ? `${state} · ${p.about}` : state })),
        h("span", { class: "mg-gc-mic", text: p.muted ? "🔇" : "🎙" }));
      return el;
    }));
    groupStatus(`${ps.length} ${ps.length === 1 ? "participant" : "participants"}`);
    renderGroupButtons();
  }

  function memberMenu(e, p) {
    const g = group;
    if (!g) return;
    const admin = g.call.can_change_join_muted;
    const items = [];
    if (!p.is_self) {
      items.push({ label: "Volume…", onClick: () => volumeDialog(p) });
      if (admin) items.push({ label: p.muted ? "Allow to speak" : "Mute for everyone", onClick: () => editMember(p.peer_id, { muted: !p.muted }) });
      else items.push({ label: p.muted_by_you ? "Unmute for me" : "Mute for me", onClick: () => editMember(p.peer_id, { muted: !p.muted_by_you }) });
      items.push({ label: "Open chat", onClick: () => App().openPeer({ id: p.peer_id, name: p.name, kind: p.peer_id > 0 ? "user" : "channel" }).catch(fail) });
    } else {
      items.push({ label: g.hand ? "Lower hand" : "Raise hand", onClick: groupToggleHand });
    }
    UI.contextMenu(e.clientX, e.clientY, items);
  }

  function volumeDialog(p) {
    const range = h("input", { type: "range", min: 0, max: 200, value: Math.round((p.volume ?? 10000) / 100), "aria-label": "Volume" });
    const label = h("span", { text: `${range.value}%` });
    range.oninput = () => { label.textContent = `${range.value}%`; const a = group?.audioEls.get(p.source); if (a) a.volume = Math.min(1, range.value / 100); };
    const close = UI.modal(`Volume for ${p.name}`, [h("div", { class: "mg-row" }, range, label), h("div", { class: "mg-toolbar" },
      h("button", { class: "mg-btn mg-primary", text: "Save", onclick: () => { editMember(p.peer_id, { volume: Math.max(1, range.value * 100) }); close(); } }))]);
  }

  function editMember(peerId, changes) {
    if (!group) return;
    return call("group_call_edit_participant", { edit: { call: refArg(group), peer_id: peerId, ...changes } }).catch(fail);
  }

  function groupMenu(e) {
    const g = group;
    if (!g) return;
    const admin = g.call.can_change_join_muted;
    const items = [{ label: "Copy invite link", onClick: async () => { try { const l = await call("group_call_invite_link", { call: refArg(g), canSelfUnmute: false }); await navigator.clipboard?.writeText(l); UI.toast("Invite link copied."); } catch (x) { fail(x); } } }];
    if (admin) {
      items.push({ label: "Edit title", onClick: () => {
        const input = h("input", { class: "mg-input", value: g.call.title || "", maxlength: 64, "aria-label": "Title" });
        const close = UI.modal("Video chat title", [input, h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Save", onclick: () => { call("group_call_set_title", { call: refArg(g), title: input.value }).catch(fail); close(); } }))]);
        input.focus();
      } });
      items.push({ label: g.call.join_muted ? "Let new members speak" : "Mute new members", onClick: () => call("group_call_settings", { call: refArg(g), joinMuted: !g.call.join_muted }).catch(fail) });
      items.push({ label: g.call.record_start_date ? "Stop recording" : "Start recording", onClick: () => recordDialog() });
      items.push({ label: "Stream with RTMP…", onClick: () => rtmpDialog(g.chat) });
      items.push({ label: "End video chat for everyone", danger: true, onClick: async () => {
        if (!await UI.confirm("End video chat?", "Everyone will be disconnected.", "End")) return;
        try { await call("group_call_end", { call: refArg(g) }); } catch (x) { fail(x); }
        teardownGroup();
      } });
    }
    if (support.sinks) items.push({ label: "Audio output…", onClick: async () => {
      const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput");
      UI.contextMenu(e.clientX, e.clientY, outs.map((d, i) => ({ label: d.label || `Output ${i + 1}`, onClick: () => { g.sink = d.deviceId; for (const a of g.audioEls.values()) a.setSinkId(d.deviceId).catch(() => {}); } })));
    } });
    UI.contextMenu(e.clientX, e.clientY, items);
  }

  async function recordDialog() {
    const g = group;
    if (!g) return;
    if (g.call.record_start_date) {
      if (await UI.confirm("Stop recording?", "The recording will be saved to Saved Messages of the chat's owner.", "Stop")) call("group_call_record", { call: refArg(g), start: false }).catch(fail);
      return;
    }
    const title = h("input", { class: "mg-input", placeholder: "Recording title (optional)", maxlength: 64 });
    const video = h("input", { type: "checkbox" });
    const close = UI.modal("Record video chat", [h("p", { text: "Everyone in the video chat will see it's being recorded." }), title, h("label", { class: "mg-row" }, video, " Record video too"),
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-primary", text: "Start recording", onclick: () => { call("group_call_record", { call: refArg(g), start: true, video: video.checked, title: title.value || null }).catch(fail); close(); } }))]);
  }

  // ---- group WebRTC -------------------------------------------------------------------

  /** Serializes renegotiations of one peer connection. */
  function queue(g, fn) {
    g.chain = (g.chain || Promise.resolve()).then(fn).catch((e) => console.warn("video chat", e));
    return g.chain;
  }

  async function connectGroup(g, { withCamera }) {
    const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle", rtcpMuxPolicy: "require", iceServers: [] });
    g.pc = pc;
    g.receivers = []; // { tx, kind, source: RemoteSource | null }
    g.audioTx = pc.addTransceiver(g.micTrack, { direction: "sendonly" });
    if (withCamera && g.camTrack) g.camTx = pc.addTransceiver(g.camTrack, { direction: "sendonly" });
    g.dc = pc.createDataChannel("data", { ordered: true });
    g.dc.onopen = () => sendConstraints(g);
    g.dc.onmessage = (e) => onDataMessage(g, e.data);
    pc.ontrack = (e) => onGroupTrack(g, e);
    pc.onconnectionstatechange = () => {
      if (group !== g) return;
      if (pc.connectionState === "connected") groupStatus(`${[...g.participants.values()].filter((p) => !p.left).length} participants`);
      if (pc.connectionState === "failed") { groupStatus("Reconnecting…"); rejoin(g); }
    };
    const offer = await pc.createOffer();
    const munged = await call("call_sdp_munge", { offer: offer.sdp, server: g.server || null });
    await pc.setLocalDescription({ type: "offer", sdp: munged });
    const local = await call("call_sdp_local", { offer: munged });
    g.source = local.audio_ssrc;
    g.server = await call("group_call_join", { request: { call: refArg(g), params: local.payload, muted: g.muted, video_stopped: !withCamera, join_as: g.joinAs, invite_hash: null } });
    const answer = await call("call_sdp_answer", { offer: munged, server: g.server, remote: [] });
    if (answer.stream) {
      g.stream = true;
      groupStatus("Live stream");
      UI.toast("This is a live stream. Watching broadcasts isn't supported in MelloGram yet; you can still see who's here and use the chat.", "error");
      renderGroupButtons();
      return;
    }
    await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    await syncReceivers(g);
  }

  function onGroupTrack(g, e) {
    const r = g.receivers.find((x) => x.tx === e.transceiver);
    if (!r) return;
    if (e.track.kind === "audio") {
      const a = h("audio", { autoplay: true });
      a.srcObject = new MediaStream([e.track]);
      if (g.sink) a.setSinkId?.(g.sink).catch(() => {});
      g.ui.audio.append(a);
      r.el = a;
    } else {
      const v = h("video", { autoplay: true, playsInline: true, muted: true });
      v.srcObject = new MediaStream([e.track]);
      r.el = h("div", { class: "mg-gc-tile" }, v, h("span", { class: "mg-gc-tile-name" }));
      g.ui.grid.append(r.el);
    }
    labelReceiver(g, r);
  }

  function labelReceiver(g, r) {
    if (!r.el || !r.source) return;
    const p = [...g.participants.values()].find((x) => String(x.peer_id) === r.source.stream.replace(/^p/, "").replace(/-screen$/, ""));
    if (r.kind === "audio") { g.audioEls.set(r.source.ssrcs[0], r.el); const vol = p?.volume; if (vol) r.el.volume = Math.min(1, vol / 10000); }
    const label = r.el.querySelector?.(".mg-gc-tile-name");
    if (label) label.textContent = p ? `${p.name}${r.source.stream.endsWith("-screen") ? " (screen)" : ""}` : "";
    if (r.el.tagName !== "AUDIO") r.el.hidden = false;
  }

  /** What we should be receiving: audio of unmuted members (at most 20, most
   *  recently active first) and up to 4 videos (screens first). */
  function wanted(g) {
    const ps = [...g.participants.values()].filter((p) => !p.left && !p.is_self);
    ps.sort((a, b) => (b.active_date || 0) - (a.active_date || 0));
    const audio = ps.filter((p) => !p.muted || p.can_self_unmute).slice(0, 20).filter((p) => p.source).map((p) => ({ kind: "audio", key: `a${p.source}`, source: { mid: "", ssrcs: [p.source], groups: [], stream: `p${p.peer_id}` } }));
    const videos = [];
    for (const p of ps) {
      if (p.presentation && !p.presentation.paused) videos.push({ p, v: p.presentation, screen: true });
    }
    for (const p of ps) if (p.video && !p.video.paused) videos.push({ p, v: p.video, screen: false });
    const video = videos.slice(0, 4).map(({ p, v, screen }) => ({ kind: "video", key: `v${v.endpoint}`, endpoint: v.endpoint, source: { mid: "", ssrcs: v.ssrcs, groups: v.groups, stream: `p${p.peer_id}${screen ? "-screen" : ""}` } }));
    return [...audio, ...(g.server && /"video"/.test(g.server) ? video : [])];
  }

  function syncReceivers(g) {
    return queue(g, async () => {
      if (!g.pc || g.stream || group !== g || !g.server) return;
      const want = wanted(g);
      let changed = false;
      for (const r of g.receivers) {
        if (r.source && !want.some((w) => w.key === r.key)) {
          r.source = null; r.key = null; changed = true;
          if (r.el) { r.el.remove(); r.el = null; }
        }
      }
      for (const w of want) {
        if (g.receivers.some((r) => r.key === w.key)) continue;
        let r = g.receivers.find((x) => !x.source && x.kind === w.kind);
        if (!r) { r = { tx: g.pc.addTransceiver(w.kind, { direction: "recvonly" }), kind: w.kind }; g.receivers.push(r); }
        r.source = { ...w.source };
        r.key = w.key;
        r.endpoint = w.endpoint;
        changed = true;
      }
      if (!changed) return;
      const offer = await g.pc.createOffer();
      const munged = await call("call_sdp_munge", { offer: offer.sdp, server: g.server });
      await g.pc.setLocalDescription({ type: "offer", sdp: munged });
      for (const r of g.receivers) if (r.source) r.source.mid = r.tx.mid;
      const remote = g.receivers.filter((r) => r.source).map((r) => r.source);
      const answer = await call("call_sdp_answer", { offer: munged, server: g.server, remote });
      await g.pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      for (const r of g.receivers) labelReceiver(g, r);
      sendConstraints(g);
    });
  }

  async function sendConstraints(g) {
    if (g.dc?.readyState !== "open") return;
    const endpoints = g.receivers.filter((r) => r.kind === "video" && r.endpoint).map((r, i) => [r.endpoint, i === 0 ? 720 : 360]);
    try { g.dc.send(await call("call_video_constraints", { endpoints })); } catch { /* channel closed */ }
  }

  function onDataMessage(g, data) {
    try {
      const m = JSON.parse(data);
      if (m.colibriClass === "DominantSpeakerEndpointChangeEvent" || m.colibriClass === "SenderVideoConstraints") return;
    } catch { /* not JSON */ }
  }

  async function joinGroup(chat, info, { muted, joinAs }) {
    const g = { chat, call: info, participants: new Map(), speaking: new Set(), audioEls: new Map(), muted, hand: false, camera: false, presenting: false, joinAs };
    try {
      try { g.micStream = await getMic(); g.micTrack = g.micStream.getAudioTracks()[0]; } catch (e) {
        UI.toast(`${mediaError(e)} Joining as a listener.`, "error");
        g.micTrack = silentTrack();
        g.muted = true;
        g.noMic = true;
      }
      g.micTrack.enabled = !g.muted;
      group = g;
      g.ui = buildGroupView(g);
      groupStatus("Connecting…");
      renderGroupButtons();
      const full = await call("group_call_get", { call: refArg(g) });
      g.call = { ...info, ...full.call, chat_id: chat.id };
      for (const p of full.participants) g.participants.set(p.peer_id, p);
      renderParticipants();
      await connectGroup(g, { withCamera: false });
      for (const p of g.participants.values()) if (p.is_self) g.selfId = p.peer_id;
      renderParticipants();
      g.ui.rec.hidden = !g.call.record_start_date;
      g.speakTimer = setInterval(() => updateSpeaking(g), 500);
      g.checkTimer = setInterval(async () => {
        if (group !== g || !g.source || g.stream) return;
        const still = await call("group_call_check", { call: refArg(g), sources: [g.source] }).catch(() => null);
        if (still && !still.includes(g.source)) rejoin(g);
      }, 15000);
    } catch (e) {
      fail(e);
      teardownGroup();
    }
  }

  async function updateSpeaking(g) {
    if (!g.pc || group !== g) return;
    const before = [...g.speaking].join();
    g.speaking.clear();
    try {
      for (const r of g.pc.getReceivers()) {
        if (r.track.kind !== "audio") continue;
        for (const s of r.getSynchronizationSources?.() || []) if (s.audioLevel > 0.05 && performance.timeOrigin + s.timestamp > Date.now() - 1000) g.speaking.add(s.source);
      }
    } catch { /* not supported */ }
    if (g.speaking.size && !g.muted) g.speaking.add(g.source);
    if ([...g.speaking].join() !== before) renderParticipants();
  }

  async function rejoin(g) {
    if (g.rejoining || group !== g) return;
    g.rejoining = true;
    try {
      g.pc?.close();
      for (const r of g.receivers || []) r.el?.remove();
      g.audioEls.clear();
      await connectGroup(g, { withCamera: g.camera });
    } catch (e) { fail(e); } finally { g.rejoining = false; }
  }

  function groupToggleMute() {
    const g = group;
    if (!g) return;
    if (g.noMic) return UI.toast("No microphone is available.", "error");
    g.muted = !g.muted;
    g.micTrack.enabled = !g.muted;
    editMember(null, { muted: g.muted });
    renderGroupButtons();
  }

  function groupToggleHand() {
    const g = group;
    if (!g) return;
    g.hand = !g.hand;
    editMember(null, { raise_hand: g.hand });
    renderGroupButtons();
  }

  async function groupToggleCamera() {
    const g = group;
    if (!g) return;
    if (g.camera) {
      g.camTrack?.stop();
      g.camTrack = null;
      g.camera = false;
      g.selfTile?.remove();
    } else {
      try { g.camTrack = await getCamera(); } catch (e) { return UI.toast(mediaError(e), "error"); }
      g.camera = true;
      const v = h("video", { autoplay: true, playsInline: true, muted: true, class: "mg-call-mirror" });
      v.srcObject = new MediaStream([g.camTrack]);
      g.selfTile = h("div", { class: "mg-gc-tile mg-gc-self" }, v, h("span", { class: "mg-gc-tile-name", text: "You" }));
      g.ui.grid.prepend(g.selfTile);
    }
    renderGroupButtons();
    // The server learns about our video sources from the join payload, so
    // turning the camera on or off joins again with the new sources.
    await rejoin(g);
    editMember(null, { video_stopped: !g.camera });
  }

  async function groupToggleScreen() {
    const g = group;
    if (!g) return;
    if (g.presenting) return stopPresenting(g);
    let stream;
    try { stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: true }); } catch (e) { if (e?.name !== "NotAllowedError") fail(mediaError(e)); return; }
    const track = stream.getVideoTracks()[0];
    track.onended = () => stopPresenting(g);
    try {
      const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });
      g.screen = { pc, stream };
      const sys = stream.getAudioTracks()[0];
      if (sys) pc.addTransceiver(sys, { direction: "sendonly" });
      pc.addTransceiver(track, { direction: "sendonly" });
      const offer = await pc.createOffer();
      const munged = await call("call_sdp_munge", { offer: offer.sdp, server: g.server });
      await pc.setLocalDescription({ type: "offer", sdp: munged });
      const local = await call("call_sdp_local", { offer: munged });
      const server = await call("group_call_present", { call: refArg(g), params: local.payload });
      const answer = await call("call_sdp_answer", { offer: munged, server, remote: [] });
      await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      g.presenting = true;
      UI.toast(sys ? "Sharing your screen with sound." : "Sharing your screen.");
    } catch (e) {
      fail(e);
      stopPresenting(g);
    }
    renderGroupButtons();
  }

  function stopPresenting(g) {
    if (!g.screen) return;
    for (const t of g.screen.stream.getTracks()) t.stop();
    try { g.screen.pc.close(); } catch {}
    g.screen = null;
    if (g.presenting) call("group_call_stop_presenting", { call: refArg(g) }).catch(() => {});
    g.presenting = false;
    renderGroupButtons();
  }

  async function leaveGroup() {
    const g = group;
    if (!g) return;
    if (g.source) call("group_call_leave", { call: refArg(g), source: g.source }).catch(() => {});
    teardownGroup();
  }

  function teardownGroup() {
    const g = group;
    if (!g) return;
    group = null;
    clearInterval(g.speakTimer);
    clearInterval(g.checkTimer);
    stopPresenting(g);
    try { g.pc?.close(); } catch {}
    for (const t of [g.micTrack, g.camTrack]) try { t?.stop(); } catch {}
    g.micTrack?.mgCtx?.close().catch(() => {});
    g.ui?.root.remove();
    g.ui?.bar.remove();
  }

  function onGroupEvent(ev) {
    const g = group;
    if (ev.kind === "group-call") {
      if (!g || ev.call.id !== g.call.id) { if (ev.call.chat_id != null) updateChatBadge(ev.call); return; }
      if (ev.call.discarded) { UI.toast("The video chat has ended."); teardownGroup(); return; }
      g.call = { ...g.call, ...ev.call, chat_id: g.call.chat_id };
      g.ui.title.textContent = g.call.title || g.chat.title || "Video chat";
      g.ui.rec.hidden = !g.call.record_start_date;
      renderGroupButtons();
    } else if (ev.kind === "group-participants") {
      if (!g || ev.call_id !== g.call.id) return;
      for (const p of ev.participants) {
        if (p.left) g.participants.delete(p.peer_id);
        else g.participants.set(p.peer_id, { ...g.participants.get(p.peer_id), ...p });
        if (p.is_self) {
          g.selfId = p.peer_id;
          // An admin muted us.
          if (p.muted && !p.can_self_unmute && !g.muted) { g.muted = true; g.micTrack.enabled = false; UI.toast("An admin muted you."); }
          if (!p.raise_hand) g.hand = false;
        }
      }
      renderParticipants();
      syncReceivers(g);
    }
  }

  // ---- entry points: chat header ---------------------------------------------------------

  const header = document.querySelector(".mg-chat-header");
  const voiceBtn = h("button", { class: "mg-icon-btn mg-call-entry", title: "Call", "aria-label": "Voice call", text: "📞", hidden: true, onclick: () => { const c = App().currentChat(); if (c) startCall(c, false); } });
  const videoBtn = h("button", { class: "mg-icon-btn mg-call-entry", title: "Video call", "aria-label": "Video call", text: "🎥", hidden: true, onclick: () => { const c = App().currentChat(); if (c) startCall(c, true); } });
  const chatBtn = h("button", { class: "mg-icon-btn mg-call-entry", title: "Video chat", "aria-label": "Video chat", text: "🎙", hidden: true, onclick: () => { const c = App().currentChat(); if (c) openVideoChat(c); } });
  header?.append(voiceBtn, videoBtn, chatBtn);

  function updateChatBadge(info) {
    const c = App().currentChat();
    if (c && c.id === info.chat_id) chatBtn.classList.toggle("mg-call-live", !info.discarded);
  }

  Hooks.chatOpen.add((chat) => {
    const me = App().me?.();
    const person = chat.kind === "user" && !chat.bot && chat.id !== me?.id;
    voiceBtn.hidden = videoBtn.hidden = !person;
    chatBtn.hidden = !(chat.kind === "group" || chat.kind === "supergroup" || chat.kind === "channel");
    chatBtn.classList.remove("mg-call-live");
    if (!chatBtn.hidden) call("group_call_for_chat", { chatId: chat.id }).then((i) => { if (i && App().currentChat()?.id === chat.id) chatBtn.classList.add("mg-call-live"); }).catch(() => {});
  });

  // ---- Calls tab (history) -----------------------------------------------------------------

  let logPanel = null;
  async function refreshLog() {
    if (!logPanel) return;
    const missed = logPanel.dataset.filter === "missed";
    let list = [];
    try { list = await call("call_history", { limit: 100, missed }); } catch (e) { logPanel.list.replaceChildren(h("li", { class: "mg-muted", text: String(e?.message || e) })); return; }
    const ICON = { missed: "↙ Missed", busy: "↙ Declined", hangup: "", disconnect: "⚠ Dropped", conference: "Group call", group: "Video chat" };
    logPanel.list.replaceChildren(...(list.length ? list.map((c) => h("li", { class: `mg-call-log-item${c.reason === "missed" && !c.outgoing ? " mg-missed" : ""}` },
      App().avatar(c.name, c.chat_id, c.photo),
      h("div", { class: "mg-call-log-text" },
        h("b", { text: c.name }),
        h("small", { class: "mg-muted", text: `${c.outgoing ? "↗ Outgoing" : (ICON[c.reason] || "↙ Incoming")}${c.video ? " video" : ""} · ${new Date(c.date * 1000).toLocaleString()}${c.duration ? ` · ${fmtDuration(c.duration)}` : ""}` })),
      c.reason !== "group" && c.chat_id > 0 ? h("button", { class: "mg-icon-btn", title: "Call back", "aria-label": `Call ${c.name}`, text: c.video ? "🎥" : "📞", onclick: () => { closeLog(); startCall({ id: c.chat_id, title: c.name, photo: c.photo }, c.video); } }) : null,
      h("button", { class: "mg-icon-btn", title: "Open chat", text: "💬", onclick: () => { closeLog(); App().openPeer({ id: c.chat_id, name: c.name, kind: c.chat_id > 0 ? "user" : "supergroup" }).catch(fail); } }),
    )) : [h("li", { class: "mg-muted", text: missed ? "No missed calls." : "No calls yet." })]));
  }

  function closeLog() { logPanel?.close(); logPanel = null; }

  function openLog() {
    const list = h("ul", { class: "mg-call-log" });
    const tabs = h("div", { class: "mg-filters", role: "tablist" });
    const panel = h("div", { class: "mg-call-log-panel" }, tabs, list,
      h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-danger mg-small", text: "Clear call history…", onclick: async () => {
        const both = h("input", { type: "checkbox" });
        let close;
        const ok = await new Promise((resolve) => {
          close = UI.modal("Clear call history?", [h("p", { text: "This deletes your call log. It can't be undone." }), h("label", { class: "mg-row" }, both, " Also delete for the other people"),
            h("div", { class: "mg-toolbar" }, h("button", { class: "mg-btn mg-danger", text: "Delete", onclick: () => resolve(true) }), h("button", { class: "mg-btn", text: "Cancel", onclick: () => resolve(false) }))]);
        });
        close();
        if (!ok) return;
        try { await call("call_history_delete", { revoke: both.checked }); refreshLog(); } catch (e) { fail(e); }
      } })));
    const close = UI.modal("Calls", panel);
    logPanel = { close, list, dataset: { filter: "all" } };
    for (const [key, label] of [["all", "All"], ["missed", "Missed"]]) {
      tabs.append(h("button", { type: "button", role: "tab", class: key === "all" ? "mg-active" : "", text: label, onclick: (e) => { logPanel.dataset.filter = key; for (const b of tabs.children) b.classList.toggle("mg-active", b === e.currentTarget); refreshLog(); } }));
    }
    refreshLog();
  }

  $("header-buttons")?.append(h("button", { class: "mg-icon-btn", id: "open-calls", title: "Calls", "aria-label": "Calls", text: "☎", onclick: openLog }));

  window.MelloGram.Calls = { startCall, openVideoChat, openLog, support, unsupportedReason, get current() { return cur; }, get group() { return group; } };
})();
