// Voice and video calls in the browser, as in MelloGram's app/ui/calls.js:
//  • 1:1 calls: 📞 / 🎥 in a private chat's menu. The key exchange (DH with
//    Telegram's checked prime, g_a commitment, fingerprint) and the encrypted
//    signalling channel are ported from the desktop app (call-crypto.js); the
//    media is the browser's WebRTC, with ICE servers only from Telegram's
//    phoneConnectionWebrtc list (relay-only unless the call allows P2P).
//    Both sides see four emoji; if they match, the call is end-to-end encrypted.
//  • Incoming calls ring with Accept / Video / Decline; a second call while
//    you are in one is declined as busy. Unanswered calls stop after 90 s.
//  • Voice chats in groups and channels: join (muted first), unmute, see who
//    is in it, leave; admins can start one (asks first). Audio only on the web.
// No live Telegram call was made while building this (see AUDIT/parity/web-pass2.md).
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { inputChannelOf, inputUserOf } from "./tl-peers.js";
import { SignalingChannel, dhParams, emojiFingerprint, finishCallee, gaHash, keyFingerprint, newSecret, sharedKey } from "./call-crypto.js";
import { CONNECT_TIMEOUT_MS, RING_TIMEOUT_MS, audioSources, fmtDuration, iceServers, mediaState, mediaStateText, parseSignal, protocol, reasonName } from "./call-tools.js";
import { buildAnswer, joinPayload, localParams, mungeOffer, serverParams } from "./call-sdp.js";

const enc = new TextEncoder();
const same = (a, b) => a != null && b != null && String(a) === String(b);
const bigOf = (long) => BigInt.asIntN(64, BigInt(String(long)));

export function installCalls(ctx) {
  const { client, sdk } = ctx;
  let cur = null; // the 1:1 call
  let voice = null; // the voice chat
  let dhCache = null;

  async function dh() {
    const r = await client.call({ _: "messages.getDhConfig", version: dhCache?.version ?? 0, randomLength: 256 });
    if (r._ === "messages.dhConfig") dhCache = dhParams(r.g, r.p, r.version, true);
    if (!dhCache) throw new Error("Telegram sent no key exchange parameters.");
    return { params: dhCache, random: r.random };
  }

  async function media(video) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser can't use a microphone here (calls need HTTPS).");
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: video ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false });
    } catch (e) {
      if (video) { ctx.say("The camera is unavailable; the call continues with sound only."); return media(false); }
      throw new Error(e?.name === "NotAllowedError" ? "MelloGram needs the microphone for calls. Allow it in the browser's site settings." : "No microphone was found.");
    }
  }

  // ---- the call panel --------------------------------------------------------------------

  function panel(name, outgoing) {
    const status = el("p", { class: "mw-call-status", role: "status", text: outgoing ? "Requesting…" : "Incoming call" });
    const emoji = el("p", { class: "mw-call-emoji", hidden: true, title: "If these four emoji match on both devices, the call is end-to-end encrypted." });
    const remoteState = el("p", { class: "mw-muted" });
    const remoteVideo = el("video", { class: "mw-call-remote", autoplay: true, playsinline: "" });
    const localVideo = el("video", { class: "mw-call-local", autoplay: true, playsinline: "", muted: true });
    const remoteAudio = el("audio", { autoplay: true });
    const buttons = el("div", { class: "mw-call-buttons" });
    const root = el("section", { class: "mw-call", role: "dialog", "aria-label": `Call with ${name}` },
      el("div", { class: "mw-call-stage" }, remoteVideo, localVideo),
      el("h3", { text: name }), status, emoji, remoteState, buttons, remoteAudio);
    document.body.append(root);
    return { root, status, emoji, remoteState, remoteVideo, localVideo, remoteAudio, buttons };
  }

  function setButtons(c, list) {
    c.ui.buttons.replaceChildren(...list.map(([text, label, run, cls = ""]) => el("button", { type: "button", class: `mw-call-btn ${cls}`, text, title: label, "aria-label": label, onclick: run })));
  }

  let ringCtx = null;
  function ring(on) {
    if (!on) { ringCtx?.close().catch(() => {}); ringCtx = null; return; }
    try {
      ringCtx = new AudioContext();
      const g = ringCtx.createGain();
      g.gain.value = 0;
      g.connect(ringCtx.destination);
      const o = ringCtx.createOscillator();
      o.frequency.value = 440;
      o.connect(g);
      o.start();
      const t = ringCtx.currentTime;
      for (let i = 0; i < 45; i++) { g.gain.setValueAtTime(0.08, t + i * 2); g.gain.setValueAtTime(0, t + i * 2 + 1); }
    } catch { /* no sound: the panel still shows the call */ }
  }

  const inputCall = (c) => ({ _: "inputPhoneCall", id: c.id, accessHash: c.accessHash });

  async function hangUp(c, reason = "phoneCallDiscardReasonHangup", tell = true) {
    if (!c || c.ended) return;
    c.ended = true;
    ring(false);
    clearTimeout(c.ringTimer); clearTimeout(c.connectTimer); clearInterval(c.timer); clearInterval(c.serviceTimer);
    try { c.pc?.close(); } catch { /* closed */ }
    for (const t of c.stream?.getTracks() || []) t.stop();
    if (tell && c.id) {
      const duration = c.started ? Math.round((Date.now() - c.started) / 1000) : 0;
      try { await client.call({ _: "phone.discardCall", peer: inputCall(c), duration, reason: { _: reason }, connectionId: sdk.longZero, ...(c.video ? { video: true } : {}) }); } catch { /* already over */ }
    }
    c.ui.status.textContent = c.started ? `Call ended · ${fmtDuration((Date.now() - c.started) / 1000)}` : "Call ended";
    setButtons(c, []);
    setTimeout(() => c.ui.root.remove(), 1600);
    if (cur === c) cur = null;
  }

  function sendSignal(c, obj) {
    if (!c.channel || c.ended) return;
    try {
      const packet = c.channel.send(enc.encode(JSON.stringify(obj)), Date.now());
      client.call({ _: "phone.sendSignalingData", peer: inputCall(c), data: packet }).catch(() => {});
    } catch (e) { ctx.fail(e, "The call's signalling failed."); void hangUp(c, "phoneCallDiscardReasonDisconnect"); }
  }

  function activeButtons(c) {
    const mic = c.stream?.getAudioTracks()[0];
    const cam = c.stream?.getVideoTracks()[0];
    setButtons(c, [
      [c.muted ? "🔇" : "🎙", c.muted ? "Unmute" : "Mute", () => { c.muted = !c.muted; if (mic) mic.enabled = !c.muted; sendSignal(c, mediaState({ muted: c.muted, camera: c.camera })); activeButtons(c); }],
      [c.camera ? "📷" : "🚫", c.camera ? "Turn the camera off" : "Turn the camera on", async () => {
        if (!c.camera) {
          try {
            const s = await navigator.mediaDevices.getUserMedia({ video: true });
            const track = s.getVideoTracks()[0];
            c.stream.addTrack(track);
            await c.videoTx.sender.replaceTrack(track);
            c.ui.localVideo.srcObject = new MediaStream([track]);
            c.camera = true;
          } catch { ctx.say("The camera is unavailable."); return; }
        } else {
          cam?.stop();
          if (cam) c.stream.removeTrack(cam);
          await c.videoTx.sender.replaceTrack(null);
          c.ui.localVideo.srcObject = null;
          c.camera = false;
        }
        sendSignal(c, mediaState({ muted: c.muted, camera: c.camera }));
        activeButtons(c);
      }],
      ["📕", "Hang up", () => hangUp(c), "is-danger"],
    ]);
  }

  /** The key is agreed: show the emoji and connect the media. */
  function establish(c, call, key, gA) {
    c.key = key;
    c.channel = new SignalingChannel(key, c.outgoing);
    c.ui.emoji.textContent = emojiFingerprint(key, gA).join(" ");
    c.ui.emoji.hidden = false;
    c.ui.status.textContent = "Connecting…";
    const versions = call.protocol?.libraryVersions || [];
    if (!versions.includes("10.0.0")) c.ui.remoteState.textContent = "The other app may not support the browser's call protocol.";
    const servers = iceServers(call.connections);
    const pc = new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: call.p2pAllowed ? "all" : "relay", bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });
    c.pc = pc;
    c.polite = !c.outgoing;
    c.pending = [];
    pc.addTransceiver(c.stream.getAudioTracks()[0], { direction: "sendrecv", streams: [new MediaStream()] });
    c.videoTx = pc.addTransceiver("video", { direction: "sendrecv" });
    const cam = c.stream.getVideoTracks()[0];
    if (cam) { c.videoTx.sender.replaceTrack(cam); c.camera = true; c.ui.localVideo.srcObject = new MediaStream([cam]); }
    pc.ontrack = (e) => {
      if (e.track.kind === "audio") c.ui.remoteAudio.srcObject = new MediaStream([e.track]);
      else {
        c.ui.remoteVideo.srcObject = new MediaStream([e.track]);
        e.track.onunmute = () => c.ui.root.classList.add("has-video");
        e.track.onmute = () => c.ui.root.classList.remove("has-video");
      }
    };
    pc.onicecandidate = (e) => { if (e.candidate?.candidate) sendSignal(c, { "@type": "candidate", sdp: e.candidate.candidate, mid: e.candidate.sdpMid ?? "0", mline: e.candidate.sdpMLineIndex ?? 0 }); };
    pc.onnegotiationneeded = async () => {
      if (!c.outgoing && !c.negotiated) return; // the caller makes the first offer
      try { c.makingOffer = true; await pc.setLocalDescription(); sendSignal(c, { "@type": pc.localDescription.type, sdp: pc.localDescription.sdp }); } catch { /* retried on the next change */ } finally { c.makingOffer = false; }
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === "connected") {
        clearTimeout(c.connectTimer);
        if (!c.started) { c.started = Date.now(); c.timer = setInterval(() => { c.ui.status.textContent = fmtDuration((Date.now() - c.started) / 1000); }, 1000); }
        sendSignal(c, mediaState({ muted: c.muted, camera: c.camera }));
      } else if (s === "disconnected") c.ui.status.textContent = "Reconnecting…";
      else if (s === "failed") {
        if (c.outgoing && !c.restarted) { c.restarted = true; pc.restartIce(); c.ui.status.textContent = "Reconnecting…"; } else { ctx.say("The call connection failed."); void hangUp(c, "phoneCallDiscardReasonDisconnect"); }
      }
    };
    c.connectTimer = setTimeout(() => { if (!c.started) { ctx.say("Couldn't connect the call: the other app may not support the browser's call protocol, or a firewall blocks it."); void hangUp(c, "phoneCallDiscardReasonDisconnect"); } }, CONNECT_TIMEOUT_MS);
    c.serviceTimer = setInterval(() => {
      const now = Date.now();
      if (c.channel.serviceDue(now)) { const p = c.channel.service(now); if (p) client.call({ _: "phone.sendSignalingData", peer: inputCall(c), data: p }).catch(() => {}); }
    }, 500);
    activeButtons(c);
    for (const data of c.early || []) onSignalData(c, data);
    c.early = [];
  }

  async function onSignalData(c, data) {
    if (!c.channel) { (c.early ||= []).push(data); return; }
    const { messages, replyNow } = c.channel.receive(data, Date.now());
    if (replyNow) { const p = c.channel.service(Date.now()); if (p) client.call({ _: "phone.sendSignalingData", peer: inputCall(c), data: p }).catch(() => {}); }
    for (const raw of messages) {
      const msg = parseSignal(raw);
      if (!msg) continue;
      const pc = c.pc;
      try {
        if (msg.type === "offer" || msg.type === "answer") {
          const collision = msg.type === "offer" && (c.makingOffer || pc.signalingState !== "stable");
          if (!c.polite && collision) continue;
          await pc.setRemoteDescription({ type: msg.type, sdp: msg.sdp });
          c.negotiated = true;
          for (const cand of c.pending.splice(0)) await pc.addIceCandidate(cand).catch(() => {});
          if (msg.type === "offer") { await pc.setLocalDescription(); sendSignal(c, { "@type": pc.localDescription.type, sdp: pc.localDescription.sdp }); }
        } else if (msg.type === "candidate") {
          const cand = { candidate: msg.candidate, sdpMid: msg.mid, sdpMLineIndex: msg.mline };
          if (!pc.remoteDescription) c.pending.push(cand); else await pc.addIceCandidate(cand).catch(() => {});
        } else if (msg.type === "MediaState") c.ui.remoteState.textContent = mediaStateText(msg, c.name);
      } catch { /* a bad description from the other side: keep the call */ }
    }
  }

  // ---- outgoing ----------------------------------------------------------------------------

  async function startCall(chat, video) {
    if (cur || voice) { ctx.say("You are already in a call."); return; }
    const c = { outgoing: true, video, name: chat.displayName, chat, ui: panel(chat.displayName, true), muted: false };
    cur = c;
    setButtons(c, [["📕", "Cancel", () => hangUp(c), "is-danger"]]);
    try {
      c.stream = await media(video);
      if (c.ended) return;
      if (video && c.stream.getVideoTracks()[0]) c.ui.localVideo.srcObject = new MediaStream(c.stream.getVideoTracks());
      const { params, random } = await dh();
      const { secret, pub } = newSecret(params, random);
      Object.assign(c, { params, secret, gA: pub });
      const r = await client.call({ _: "phone.requestCall", ...(video ? { video: true } : {}), userId: inputUserOf(chat.inputPeer), randomId: crypto.getRandomValues(new Int32Array(1))[0], gAHash: gaHash(pub), protocol: protocol() });
      const call = r.phoneCall;
      Object.assign(c, { id: call.id, accessHash: call.accessHash });
      if (c.ended) { c.ended = false; await hangUp(c); return; }
      c.ui.status.textContent = call.receiveDate ? "Ringing…" : "Waiting…";
      c.ringTimer = setTimeout(() => { if (!c.key) { c.ui.status.textContent = "No answer"; void hangUp(c, "phoneCallDiscardReasonMissed"); } }, RING_TIMEOUT_MS);
    } catch (e) {
      c.ui.status.textContent = sdk.telegramError(e, e?.message || "The call could not start.");
      if (String(e?.message || e).includes("USER_PRIVACY_RESTRICTED")) c.ui.status.textContent = `${chat.displayName} doesn't accept calls from you.`;
      c.ended = true;
      for (const t of c.stream?.getTracks() || []) t.stop();
      setButtons(c, [["✕", "Close", () => c.ui.root.remove()]]);
      cur = null;
    }
  }

  async function onAccepted(c, call) {
    clearTimeout(c.ringTimer);
    try {
      const key = sharedKey(c.params, call.gB, c.secret);
      const fp = keyFingerprint(key);
      const r = await client.call({ _: "phone.confirmCall", peer: inputCall(c), gA: c.gA, keyFingerprint: sdk.longFrom(fp.toString()), protocol: protocol() });
      establish(c, r.phoneCall, key, c.gA);
    } catch (e) { ctx.fail(e, "The call's keys did not match."); void hangUp(c, "phoneCallDiscardReasonDisconnect"); }
  }

  // ---- incoming ----------------------------------------------------------------------------

  function incoming(call, users) {
    if (cur || voice) { client.call({ _: "phone.discardCall", peer: { _: "inputPhoneCall", id: call.id, accessHash: call.accessHash }, duration: 0, reason: { _: "phoneCallDiscardReasonBusy" }, connectionId: sdk.longZero }).catch(() => {}); return; }
    const u = users?.find?.((x) => same(x.id, call.adminId));
    const name = u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || "Someone" : ctx.chat?.(String(call.adminId))?.displayName || "Someone";
    const c = { outgoing: false, id: call.id, accessHash: call.accessHash, video: Boolean(call.video), gAHash: call.gAHash, name, ui: panel(name, false), muted: false };
    cur = c;
    c.ui.status.textContent = call.video ? "Incoming video call" : "Incoming call";
    ring(true);
    client.call({ _: "phone.receivedCall", peer: inputCall(c) }).catch(() => {});
    const accept = (video) => async () => {
      ring(false);
      setButtons(c, [["📕", "Hang up", () => hangUp(c), "is-danger"]]);
      c.ui.status.textContent = "Connecting…";
      try {
        c.stream = await media(video);
        const { params, random } = await dh();
        const { secret, pub } = newSecret(params, random);
        Object.assign(c, { params, secret });
        await client.call({ _: "phone.acceptCall", peer: inputCall(c), gB: pub, protocol: protocol() });
        c.ui.status.textContent = "Exchanging keys…";
      } catch (e) { ctx.fail(e, "The call could not be answered."); void hangUp(c, "phoneCallDiscardReasonDisconnect"); }
    };
    setButtons(c, [
      ["📞", "Accept", accept(false), "is-ok"],
      ...(call.video ? [["🎥", "Accept with video", accept(true), "is-ok"]] : []),
      ["📕", "Decline", () => hangUp(c, "phoneCallDiscardReasonBusy"), "is-danger"],
    ]);
    c.ringTimer = setTimeout(() => { if (!c.params) void hangUp(c, "phoneCallDiscardReasonMissed"); }, RING_TIMEOUT_MS);
  }

  function onCallReady(c, call) {
    clearTimeout(c.ringTimer);
    try {
      const key = finishCallee(c.params, call.gAOrB, c.gAHash, c.secret, bigOf(call.keyFingerprint));
      establish(c, call, key, call.gAOrB);
    } catch (e) { ctx.fail(e, "The call's keys did not match; it was ended for safety."); void hangUp(c, "phoneCallDiscardReasonDisconnect"); }
  }

  // ---- voice chats ----------------------------------------------------------------------

  async function groupCallOf(chat) {
    const full = chat.supergroup
      ? await client.call({ _: "channels.getFullChannel", channel: inputChannelOf(chat.inputPeer) })
      : await client.call({ _: "messages.getFullChat", chatId: chat.inputPeer.chatId });
    return full.fullChat?.call || null;
  }

  async function openVoiceChat(chat) {
    if (cur || voice) { ctx.say("You are already in a call."); return; }
    let call;
    try { call = await groupCallOf(chat); } catch (e) { ctx.fail(e, "The voice chat is not available."); return; }
    if (!call) {
      if (!(chat.creator || chat.adminRights?.manageCall)) { ctx.say("There is no voice chat here right now."); return; }
      showDialog("Start a voice chat?", (body, close) => body.append(
        el("p", { text: `Members of ${chat.displayName} will see it and can join.` }),
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Start voice chat", onclick: async () => {
          close();
          try {
            await client.call({ _: "phone.createGroupCall", peer: chat.inputPeer, randomId: crypto.getRandomValues(new Int32Array(1))[0] });
            const started = await groupCallOf(chat);
            if (started) void joinVoice(chat, started);
          } catch (e) { ctx.fail(e, "The voice chat was not started."); }
        } })));
      return;
    }
    void joinVoice(chat, call);
  }

  async function joinVoice(chat, call) {
    const v = { chat, call: { _: "inputGroupCall", id: call.id, accessHash: call.accessHash }, ui: panel(`Voice chat · ${chat.displayName}`, true), muted: true, remote: [], participants: [] };
    voice = v;
    v.ui.root.classList.add("is-voice");
    v.ui.status.textContent = "Joining…";
    const list = el("ul", { class: "mw-voice-list" });
    v.ui.remoteState.replaceWith(list);
    v.list = list;
    const leave = async () => {
      if (v.ended) return;
      v.ended = true;
      clearInterval(v.poll);
      try { await client.call({ _: "phone.leaveGroupCall", call: v.call, source: v.ssrc | 0 }); } catch { /* left */ }
      try { v.pc?.close(); } catch { /* closed */ }
      for (const t of v.stream?.getTracks() || []) t.stop();
      v.ui.root.remove();
      if (voice === v) voice = null;
    };
    v.leave = leave;
    const buttons = () => setButtons(v, [
      [v.muted ? "🔇" : "🎙", v.muted ? "Unmute" : "Mute", async () => {
        v.muted = !v.muted;
        v.stream.getAudioTracks()[0].enabled = !v.muted;
        buttons();
        try { await client.call({ _: "phone.editGroupCallParticipant", call: v.call, participant: { _: "inputPeerSelf" }, muted: v.muted }); } catch (e) { ctx.fail(e, "Not changed: an admin may have muted you."); }
      }],
      ["🚪", "Leave", leave, "is-danger"],
    ]);
    setButtons(v, [["🚪", "Leave", leave, "is-danger"]]);
    try {
      v.stream = await media(false);
      v.stream.getAudioTracks()[0].enabled = false;
      const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle", rtcpMuxPolicy: "require", iceServers: [] });
      v.pc = pc;
      pc.addTransceiver(v.stream.getAudioTracks()[0], { direction: "sendrecv", streams: [new MediaStream()] });
      pc.createDataChannel("data", { ordered: true });
      pc.ontrack = (e) => { const a = el("audio", { autoplay: true }); a.srcObject = new MediaStream([e.track]); v.ui.root.append(a); e.track.onended = () => a.remove(); };
      const offer = mungeOffer((await pc.createOffer()).sdp, null);
      await pc.setLocalDescription({ type: "offer", sdp: offer });
      const local = localParams(offer);
      v.ssrc = local.audioSsrc;
      const upd = await client.call({ _: "phone.joinGroupCall", call: v.call, joinAs: { _: "inputPeerSelf" }, params: { _: "dataJSON", data: joinPayload(local) }, muted: true });
      const conn = (upd.updates || []).find((u) => u._ === "updateGroupCallConnection" && !u.presentation);
      if (!conn) throw new Error("Telegram sent no connection for the voice chat.");
      v.server = serverParams(conn.params.data);
      if (v.server.stream) throw new Error("This is a live stream; the web client can't play live streams yet.");
      await pc.setRemoteDescription({ type: "answer", sdp: buildAnswer(offer, v.server, []) });
      buttons();
      v.ui.status.textContent = "Connected · you are muted";
      await refreshParticipants(v);
      v.poll = setInterval(() => { if (!document.hidden) void refreshParticipants(v); }, 15000);
    } catch (e) {
      v.ui.status.textContent = sdk.telegramError(e, e?.message || "Couldn't join the voice chat.");
      setButtons(v, [["✕", "Close", leave]]);
    }
  }

  /** Re-reads who is in the voice chat and renegotiates one receive section each. */
  async function refreshParticipants(v) {
    if (v.ended || v.busy) return;
    v.busy = true;
    try {
      const r = await client.call({ _: "phone.getGroupParticipants", call: v.call, ids: [], sources: [], offset: "", limit: 100 });
      const users = new Map((r.users || []).map((u) => [String(u.id), u]));
      const chats = new Map((r.chats || []).map((c) => [String(c.id), c]));
      v.participants = r.participants || [];
      v.list.replaceChildren(...v.participants.map((p) => {
        const id = String(p.peer?.userId ?? p.peer?.channelId ?? p.peer?.chatId);
        const who = users.get(id) || chats.get(id);
        const name = who ? [who.firstName, who.lastName].filter(Boolean).join(" ") || who.title || "Someone" : "Someone";
        return el("li", {}, `${p.muted ? "🔇" : "🎙"} ${p.self ? `${name} (you)` : name}${p.raiseHandRating ? " ✋" : ""}`);
      }));
      const want = audioSources(v.participants, ctx.me?.id).filter((s) => s.ssrc !== v.ssrc);
      const have = new Set(v.remote.map((s) => s.ssrc));
      if (want.length === v.remote.length && want.every((s) => have.has(s.ssrc))) return;
      // One receive-only audio section per other member, then a new offer/answer.
      const pc = v.pc;
      const recv = pc.getTransceivers().filter((t) => t.direction === "recvonly");
      while (recv.length < want.length) recv.push(pc.addTransceiver("audio", { direction: "recvonly" }));
      const offer = mungeOffer((await pc.createOffer()).sdp, null);
      await pc.setLocalDescription({ type: "offer", sdp: offer });
      const remote = want.map((s, i) => ({ mid: recv[i].mid, ssrcs: [s.ssrc], groups: [], stream: `peer${s.peer}` })).filter((s) => s.mid != null);
      await pc.setRemoteDescription({ type: "answer", sdp: buildAnswer(offer, v.server, remote) });
      v.remote = want;
    } catch { /* the next refresh retries */ } finally { v.busy = false; }
  }

  // ---- updates ---------------------------------------------------------------------------

  const onRaw = (upd, peers) => {
    try {
      if (upd._ === "updatePhoneCall") {
        const call = upd.phoneCall;
        if (call._ === "phoneCallRequested") { if (!cur || !same(cur.id, call.id)) incoming(call, peers?.users ? [...peers.users.values?.() ?? peers.users] : []); return; }
        const c = cur;
        if (!c || !same(c.id, call.id)) return;
        if (call._ === "phoneCallWaiting" && call.receiveDate && c.outgoing && !c.key) c.ui.status.textContent = "Ringing…";
        else if (call._ === "phoneCallAccepted" && c.outgoing && !c.key) void onAccepted(c, call);
        else if (call._ === "phoneCall" && !c.outgoing && !c.key && c.params) onCallReady(c, call);
        else if (call._ === "phoneCallDiscarded") { c.ui.remoteState.textContent = `Call ${reasonName(call.reason)}`; void hangUp(c, undefined, false); }
      } else if (upd._ === "updatePhoneCallSignalingData") {
        if (cur && same(cur.id, upd.phoneCallId)) void onSignalData(cur, upd.data);
      } else if (upd._ === "updateGroupCallParticipants" && voice && same(voice.call.id, upd.call?.id)) {
        clearTimeout(voice.soon);
        voice.soon = setTimeout(() => refreshParticipants(voice), 400);
      } else if (upd._ === "updateGroupCall" && voice && same(voice.call.id, upd.call?.id) && upd.call._ === "groupCallDiscarded") {
        ctx.say("The voice chat has ended.");
        void voice.leave();
      }
    } catch { /* one bad update must not break the others */ }
  };
  client.onRawUpdate?.add(onRaw);
  const beforeUnload = () => { if (cur) void hangUp(cur); if (voice) void voice.leave(); };
  addEventListener("pagehide", beforeUnload);

  return {
    chatMenu(chat, thread) {
      if (thread) return [];
      if (chat.kind === "user" && !chat.self && !chat.bot) return [
        { label: "📞 Voice call", run: () => startCall(chat, false) },
        { label: "🎥 Video call", run: () => startCall(chat, true) },
      ];
      if (chat.kind !== "user") return [{ label: chat.kind === "channel" ? "🎙 Live stream / voice chat…" : "🎙 Voice chat…", run: () => openVoiceChat(chat) }];
      return [];
    },
    dispose() {
      client.onRawUpdate?.remove(onRaw);
      removeEventListener("pagehide", beforeUnload);
      beforeUnload();
    },
  };
}
