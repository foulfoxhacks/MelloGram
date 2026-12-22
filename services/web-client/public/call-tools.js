// Call helpers without a DOM, ported from crates/mellogram-telegram/src/calls.rs
// (test/call-tools.test.js mirrors its tests).

/** What we offer in phone.requestCall / acceptCall / confirmCall: the
 *  WebRTC-based "10.0.0" protocol, which a browser can speak. */
export function protocol() {
  return { _: "phoneCallProtocol", udpP2p: true, udpReflector: true, minLayer: 65, maxLayer: 92, libraryVersions: ["10.0.0"] };
}

const hostOk = (h) => typeof h === "string" && h.length > 0 && h.length <= 64 && /^[A-Za-z0-9.:-]+$/.test(h);

/** RTCIceServer list from phoneConnectionWebrtc entries. Reflectors (the
 *  older UDP protocol) are skipped; hosts must be plain addresses. */
export function iceServers(connections) {
  const out = [];
  for (const c of connections || []) {
    if (c?._ !== "phoneConnectionWebrtc") continue;
    const port = Number(c.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const urls = [];
    for (const [scheme, on] of [["turn", c.turn], ["stun", c.stun]]) {
      if (!on) continue;
      if (hostOk(c.ip)) urls.push(`${scheme}:${c.ip}:${port}`);
      if (hostOk(c.ipv6)) urls.push(`${scheme}:[${c.ipv6}]:${port}`);
    }
    if (!urls.length) continue;
    out.push(c.turn ? { urls, username: String(c.username ?? ""), credential: String(c.password ?? "") } : { urls });
  }
  return out;
}

/** Why a call ended, as the UI says it. */
export function reasonName(reason) {
  switch (reason?._) {
    case "phoneCallDiscardReasonMissed": return "missed";
    case "phoneCallDiscardReasonBusy": return "busy";
    case "phoneCallDiscardReasonDisconnect": return "disconnected";
    case "phoneCallDiscardReasonHangup": return "ended";
    default: return "ended";
  }
}

export const RING_TIMEOUT_MS = 90000;
export const CONNECT_TIMEOUT_MS = 40000;

/** 75 -> "1:15", 3725 -> "1:02:05". */
export function fmtDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** The text of a call's MediaState for the other side's state line. */
export function mediaStateText(msg, name) {
  const bits = [];
  if (msg?.muted) bits.push(`${name} is muted`);
  if (msg?.videoState === "suspended") bits.push("Video paused");
  if (msg?.lowBattery) bits.push(`${name}'s battery is low`);
  return bits.join(" · ");
}

/** The JSON object we send as our media state. */
export function mediaState({ muted = false, camera = false, screen = false } = {}) {
  return { "@type": "MediaState", muted: Boolean(muted), lowBattery: false, videoState: camera ? "active" : "inactive", videoRotation: 0, screencastState: screen ? "active" : "inactive" };
}

/** One signalling JSON message from the other side, checked, or null. */
export function parseSignal(bytes) {
  let msg;
  try { msg = JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
  if (!msg || typeof msg !== "object") return null;
  const type = msg["@type"];
  if ((type === "offer" || type === "answer") && typeof msg.sdp === "string" && msg.sdp.length < 64 * 1024) return { type, sdp: msg.sdp };
  if (type === "candidate" && typeof msg.sdp === "string" && msg.sdp.length < 2048) return { type, candidate: msg.sdp, mid: typeof msg.mid === "string" ? msg.mid : String(msg.mid ?? "0"), mline: Number.isInteger(msg.mline) ? msg.mline : 0 };
  if (type === "MediaState") return { type, muted: Boolean(msg.muted), lowBattery: Boolean(msg.lowBattery), videoState: String(msg.videoState || "inactive") };
  return null;
}

/** A group call's audio participants -> remote sources for buildAnswer:
 *  one receive section per other participant with an audio source. */
export function audioSources(participants, myId) {
  return (participants || [])
    .filter((p) => p && !p.left && p.source != null && String(peerKey(p.peer)) !== String(myId))
    .map((p) => ({ ssrc: p.source >>> 0, peer: String(peerKey(p.peer)), muted: Boolean(p.muted) }));
}
const peerKey = (peer) => peer?.userId ?? peer?.channelId ?? peer?.chatId ?? null;
