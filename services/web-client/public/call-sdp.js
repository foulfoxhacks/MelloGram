// Group call SDP <-> Telegram's JSON, ported from MelloGram's own
// crates/mellogram-telegram/src/calls/sdp.rs (same rules; test/call-sdp.test.js
// mirrors its tests). DOM-free.
//
// The browser makes an offer; we send its ICE credentials, DTLS fingerprint
// and SSRCs to phone.joinGroupCall (joinPayload), then build the answer the
// browser expects from the server's JSON (serverParams + buildAnswer). Values
// from the server end up in SDP lines, so each is checked to be one safe token.

export const AUDIO_LEVEL = "urn:ietf:params:rtp-hdrext:ssrc-audio-level";
export const ABS_SEND_TIME = "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time";
export const TRANSPORT_CC = "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01";
export const VIDEO_ORIENTATION = "urn:3gpp:video-orientation";
export const AUDIO_EXTENSIONS = [[1, AUDIO_LEVEL], [2, ABS_SEND_TIME], [3, TRANSPORT_CC]];
const DEFAULT_VIDEO_EXT = [[2, ABS_SEND_TIME], [3, TRANSPORT_CC], [13, VIDEO_ORIENTATION]];
const OPUS_PT = 111;

export class SdpError extends Error {}
const bad = (m) => new SdpError(m);
const ieq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// ---- SDP parsing ------------------------------------------------------------------

function section(kind, port, proto, fmts) {
  const lines = [];
  const attrs = (name) => lines.map((l) => (l.startsWith(`a=${name}:`) ? l.slice(name.length + 3) : null)).filter((v) => v != null);
  return {
    kind, port, proto, fmts, lines,
    attr: (name) => attrs(name)[0] ?? null,
    attrs,
    hasFlag: (f) => lines.includes(`a=${f}`),
    mid() { return this.attr("mid"); },
    direction() { for (const d of ["sendrecv", "sendonly", "recvonly", "inactive"]) if (lines.includes(`a=${d}`)) return d; return "sendrecv"; },
    rejected: () => port === "0",
  };
}

function parse(sdp) {
  const session = [];
  const sections = [];
  for (const raw of String(sdp).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    if (line.startsWith("m=")) {
      const [kind, port, proto, ...fmts] = line.slice(2).split(/\s+/).filter(Boolean);
      if (!kind || !port || !proto) throw bad("malformed m= line");
      sections.push(section(kind, port, proto, fmts));
    } else if (sections.length) sections[sections.length - 1].lines.push(line);
    else session.push(line);
  }
  if (!session[0]?.startsWith("v=")) throw bad("not an SDP description");
  return { session, sections };
}

function sessionOrMedia(p, name) {
  for (const s of p.sections) { const v = s.attr(name); if (v != null) return v; }
  for (const l of p.session) if (l.startsWith(`a=${name}:`)) return l.slice(name.length + 3);
  return null;
}

const u32 = (s) => { const n = Number(s); return Number.isInteger(n) && n >= 0 && n <= 0xffffffff && /^\d+$/.test(s) ? n : null; };

function ssrcsOf(s) {
  const out = [];
  for (const a of s.attrs("ssrc")) { const n = u32(a.split(/\s+/)[0]); if (n != null && !out.includes(n)) out.push(n); }
  return out;
}

function groupsOf(s) {
  return s.attrs("ssrc-group").map((a) => {
    const [semantics, ...rest] = a.split(/\s+/).filter(Boolean);
    const sources = rest.map(u32).filter((n) => n != null);
    return semantics && sources.length ? { semantics, sources } : null;
  }).filter(Boolean);
}

/** ICE credentials, fingerprints and our sending SSRCs from a local offer. */
export function localParams(offer) {
  const p = parse(offer);
  const ufrag = sessionOrMedia(p, "ice-ufrag");
  if (ufrag == null) throw bad("the offer has no ICE username");
  const pwd = sessionOrMedia(p, "ice-pwd");
  if (pwd == null) throw bad("the offer has no ICE password");
  const fp = sessionOrMedia(p, "fingerprint");
  const at = fp ? fp.indexOf(" ") : -1;
  if (at < 0) throw bad("the offer has no DTLS fingerprint");
  const fingerprints = [{ hash: fp.slice(0, at).toLowerCase(), fingerprint: fp.slice(at + 1).trim(), setup: "passive" }];
  const sending = (s) => !s.rejected() && ["sendrecv", "sendonly"].includes(s.direction());
  const audio = p.sections.filter((s) => s.kind === "audio").find(sending);
  const video = p.sections.filter((s) => s.kind === "video").find(sending);
  return {
    ufrag, pwd, fingerprints,
    audioSsrc: audio ? (ssrcsOf(audio)[0] ?? null) : null,
    videoSsrcs: video ? ssrcsOf(video) : [],
    videoGroups: video ? groupsOf(video) : [],
  };
}

const signed = (n) => n | 0;

/** The `params` JSON for phone.joinGroupCall. */
export function joinPayload(local) {
  const ssrc = local.audioSsrc ?? local.videoSsrcs[0];
  if (ssrc == null) throw bad("nothing to send: the offer has no audio or video source");
  const obj = { ufrag: local.ufrag, pwd: local.pwd, fingerprints: local.fingerprints, ssrc: signed(ssrc) };
  const groups = local.videoGroups.map((g) => ({ semantics: g.semantics, sources: g.sources.map(signed) }));
  if (!groups.length && local.videoSsrcs.length) groups.push({ semantics: "SIM", sources: [signed(local.videoSsrcs[0])] });
  if (groups.length) obj["ssrc-groups"] = groups;
  return JSON.stringify(obj);
}

// ---- server JSON --------------------------------------------------------------------

const text = (v, k) => { const x = v?.[k]; return typeof x === "string" ? x : typeof x === "number" && Number.isFinite(x) ? String(x) : null; };
const int = (v, k) => { const x = v?.[k]; if (typeof x === "number" && Number.isInteger(x)) return x; if (typeof x === "string" && /^-?\d+$/.test(x)) return Number(x); return null; };
/** One SDP-safe token: printable ASCII, no spaces, at most 256 bytes. */
export const safeToken = (s) => typeof s === "string" && s.length > 0 && s.length <= 256 && /^[\x21-\x7e]+$/.test(s);

function fingerprintsOf(v) {
  return (Array.isArray(v?.fingerprints) ? v.fingerprints : []).map((f) => {
    const hash = text(f, "hash");
    const fingerprint = text(f, "fingerprint");
    return hash != null && fingerprint != null ? { hash, fingerprint, setup: text(f, "setup") ?? "" } : null;
  }).filter(Boolean);
}

function candidateOf(c) {
  const cand = {
    foundation: text(c, "foundation") ?? "1", component: text(c, "component") ?? "1", protocol: text(c, "protocol") ?? "udp",
    priority: text(c, "priority") ?? "1", ip: text(c, "ip"), port: text(c, "port"), type: text(c, "type") ?? "host",
    generation: text(c, "generation") ?? "0", relAddr: text(c, "rel-addr"), relPort: text(c, "rel-port"), tcptype: text(c, "tcptype"),
  };
  if (cand.ip == null || cand.port == null) return null;
  const fields = [cand.foundation, cand.component, cand.protocol, cand.priority, cand.ip, cand.port, cand.type, cand.generation];
  const extra = [cand.relAddr, cand.relPort, cand.tcptype];
  return fields.every(safeToken) && extra.every((f) => f == null || safeToken(f)) ? cand : null;
}

function payloadTypeOf(v) {
  const id = int(v, "id");
  if (id == null || id < 0 || id >= 128) return null;
  const name = text(v, "name");
  if (!safeToken(name)) return null;
  const parameters = v?.parameters && typeof v.parameters === "object" && !Array.isArray(v.parameters)
    ? Object.entries(v.parameters).map(([k, x]) => {
      const val = typeof x === "string" ? x : typeof x === "number" && Number.isFinite(x) ? String(x) : null;
      return val != null && safeToken(k) && safeToken(val) && !/[;=]/.test(k) && !val.includes(";") ? [k, val] : null;
    }).filter(Boolean)
    : [];
  const feedback = (Array.isArray(v?.["rtcp-fbs"]) ? v["rtcp-fbs"] : []).map((f) => {
    const t = text(f, "type");
    if (!safeToken(t)) return null;
    const s = text(f, "subtype");
    return safeToken(s) ? `${t} ${s}` : t;
  }).filter(Boolean);
  const clock = int(v, "clockrate");
  const ch = int(v, "channels");
  return { id, name, clockrate: clock != null && clock >= 0 && clock <= 0xffffffff ? clock : 90000, channels: ch != null && ch >= 0 ? ch : 0, parameters, feedback };
}

function extensionsOf(v) {
  return (Array.isArray(v?.["rtp-hdrexts"]) ? v["rtp-hdrexts"] : []).map((e) => {
    const id = int(e, "id");
    const uri = text(e, "uri");
    return id != null && id >= 1 && id <= 14 && safeToken(uri) ? [id, uri] : null;
  }).filter(Boolean);
}

/** Parses updateGroupCallConnection.params (or the join answer). */
export function serverParams(json) {
  let v;
  try { v = JSON.parse(json); } catch { throw bad("the server's connection parameters are not JSON"); }
  if (!v || typeof v !== "object") throw bad("the server's connection parameters are not JSON");
  if (v.stream === true || v.rtmp === true) return { ufrag: "", pwd: "", fingerprints: [], candidates: [], video: null, stream: true };
  const t = v.transport;
  if (!t || typeof t !== "object") throw bad("the server sent no transport");
  const ufrag = text(t, "ufrag");
  if (!safeToken(ufrag)) throw bad("the server sent no ICE username");
  const pwd = text(t, "pwd");
  if (!safeToken(pwd)) throw bad("the server sent no ICE password");
  const fingerprints = fingerprintsOf(t).filter((f) => safeToken(f.hash) && safeToken(f.fingerprint));
  if (!fingerprints.length) throw bad("the server sent no DTLS fingerprint");
  const candidates = (Array.isArray(t.candidates) ? t.candidates : []).map(candidateOf).filter(Boolean);
  const vid = v.video && typeof v.video === "object" && !Array.isArray(v.video) ? v.video : null;
  const video = vid ? {
    payloadTypes: (Array.isArray(vid["payload-types"]) ? vid["payload-types"] : []).map(payloadTypeOf).filter(Boolean),
    extensions: extensionsOf(vid),
    serverSources: (Array.isArray(vid.server_sources) ? vid.server_sources : []).filter((n) => Number.isInteger(n)).map((n) => n >>> 0),
  } : null;
  return { ufrag, pwd, fingerprints, candidates, video, stream: false };
}

// ---- offer munging ----------------------------------------------------------------

function codecsOf(s) {
  const out = [];
  for (const a of s.attrs("rtpmap")) {
    const sp = a.indexOf(" ");
    if (sp < 0) continue;
    const pt = u32(a.slice(0, sp));
    if (pt == null || pt > 255) continue;
    const [name = "", clock] = a.slice(sp + 1).split("/");
    out.push({ pt, name, clock: Number(clock) || 0, fmtp: [] });
  }
  for (const a of s.attrs("fmtp")) {
    const sp = a.indexOf(" ");
    if (sp < 0) continue;
    const pt = u32(a.slice(0, sp));
    const c = out.find((x) => x.pt === pt);
    if (c) c.fmtp = a.slice(sp + 1).split(";").map((kv) => { const i = kv.trim().indexOf("="); return i < 0 ? null : [kv.trim().slice(0, i).trim(), kv.trim().slice(i + 1).trim()]; }).filter(Boolean);
  }
  return out;
}

const param = (list, key) => list.find(([k]) => ieq(k, key))?.[1] ?? null;

/** Which offer payload type carries each server payload type: [[offer, server]]. */
function ptMap(offer, server) {
  const map = [];
  for (const spt of server.filter((p) => !ieq(p.name, "rtx"))) {
    const cands = offer.filter((c) => ieq(c.name, spt.name) && (c.clock === spt.clockrate || spt.clockrate === 0) && !map.some(([o]) => o === c.pt));
    let best = null;
    let score = -1;
    for (const c of cands) {
      const n = ["profile-level-id", "packetization-mode", "profile-id"].filter((k) => { const v = param(spt.parameters, k); const w = param(c.fmtp, k); return v != null && w != null && ieq(v, w); }).length;
      if (n >= score) { score = n; best = c.pt; } // max_by_key keeps the last of equals
    }
    if (best != null) map.push([best, spt.id]);
  }
  for (const spt of server.filter((p) => ieq(p.name, "rtx"))) {
    const apt = u32(param(spt.parameters, "apt") ?? "");
    const primary = map.find(([, s]) => s === apt);
    if (apt == null || !primary) continue;
    const rtx = offer.find((c) => ieq(c.name, "rtx") && u32(param(c.fmtp, "apt") ?? "") === primary[0]);
    if (rtx) map.push([rtx.pt, spt.id]);
  }
  return map;
}

function rewriteSection(out, s, map, extIds) {
  const newPt = (pt) => { const p = u32(pt); const m = p == null ? null : map.find(([o]) => o === p); return m ? m[1] : null; };
  out.push(`m=${s.kind} ${s.port} ${s.proto} ${s.fmts.map(newPt).filter((p) => p != null).join(" ")}`);
  for (const l of s.lines) {
    if (!l.startsWith("a=")) { out.push(l); continue; }
    const a = l.slice(2);
    const prefix = ["rtpmap:", "fmtp:", "rtcp-fb:"].find((p) => a.startsWith(p));
    if (prefix) {
      const rest = a.slice(prefix.length);
      const sp = rest.indexOf(" ");
      const [pt, tail0] = sp < 0 ? [rest, ""] : [rest.slice(0, sp), rest.slice(sp + 1)];
      if (pt === "*") { out.push(l); continue; }
      const n = newPt(pt);
      if (n == null) continue;
      let tail = tail0;
      if (prefix === "fmtp:") {
        tail = tail.split(";").map((kv) => {
          const t = kv.trim();
          const i = t.indexOf("=");
          if (i >= 0 && ieq(t.slice(0, i), "apt")) { const p = newPt(t.slice(i + 1).trim()); return p != null ? `apt=${p}` : t; }
          return t;
        }).join(";");
      }
      out.push(`a=${prefix}${n} ${tail}`.trimEnd());
    } else if (a.startsWith("extmap:")) {
      const parts = a.slice(7).split(/\s+/);
      const uri = parts[1] || "";
      const slash = (parts[0] || "").indexOf("/");
      const dir = slash >= 0 ? `/${parts[0].slice(slash + 1)}` : "";
      const known = extIds.find(([, u]) => u === uri);
      if (known) out.push(`a=extmap:${known[0]}${dir} ${uri}`);
    } else out.push(l);
  }
}

/** Rewrites a local offer before setLocalDescription: audio keeps only Opus
 *  (renumbered to 111), video keeps the server's codecs with the server's
 *  payload types, and header extensions take the server's ids. */
export function mungeOffer(offer, video = null) {
  const p = parse(offer);
  const out = [...p.session];
  const videoExt = video?.extensions?.length ? video.extensions : DEFAULT_VIDEO_EXT;
  for (const s of p.sections) {
    if (s.kind === "audio" && !s.rejected()) {
      const opus = codecsOf(s).find((c) => ieq(c.name, "opus"));
      if (!opus) throw bad("this browser has no Opus audio codec");
      rewriteSection(out, s, [[opus.pt, OPUS_PT]], AUDIO_EXTENSIONS);
    } else if (s.kind === "video" && !s.rejected()) {
      if (video?.payloadTypes?.length) {
        const map = ptMap(codecsOf(s), video.payloadTypes);
        if (!map.length) throw bad("this browser supports none of the call's video codecs");
        rewriteSection(out, s, map, videoExt);
      } else rewriteSection(out, s, codecsOf(s).map((c) => [c.pt, c.pt]), videoExt);
    } else {
      out.push(`m=${s.kind} ${s.port} ${s.proto} ${s.fmts.join(" ")}`, ...s.lines);
    }
  }
  return `${out.join("\r\n")}\r\n`;
}

// ---- answer --------------------------------------------------------------------------

function candidateLine(c) {
  let l = `a=candidate:${c.foundation} ${c.component} ${c.protocol} ${c.priority} ${c.ip} ${c.port} typ ${c.type}`;
  if (c.relAddr != null && c.relPort != null) l += ` raddr ${c.relAddr} rport ${c.relPort}`;
  if (c.tcptype != null) l += ` tcptype ${c.tcptype}`;
  return `${l} generation ${c.generation}`;
}

function payloadLines(out, pts) {
  for (const p of pts) {
    out.push(`a=rtpmap:${p.id} ${p.channels > 1 ? `${p.name}/${p.clockrate}/${p.channels}` : `${p.name}/${p.clockrate}`}`);
    if (p.parameters.length) out.push(`a=fmtp:${p.id} ${p.parameters.map(([k, v]) => `${k}=${v}`).join(";")}`);
    for (const f of p.feedback) out.push(`a=rtcp-fb:${p.id} ${f}`);
  }
}

const opus = () => ({ id: OPUS_PT, name: "opus", clockrate: 48000, channels: 2, parameters: [["minptime", "10"], ["useinbandfec", "1"]], feedback: ["transport-cc"] });

function ssrcLines(out, src, kind) {
  const stream = String(src.stream).replace(/[^A-Za-z0-9_-]/g, "");
  const track = `${kind}${src.ssrcs[0] ?? 0}`;
  for (const g of src.groups || []) if (/^[A-Za-z0-9]+$/.test(g.semantics)) out.push(`a=ssrc-group:${g.semantics} ${g.sources.join(" ")}`);
  for (const ssrc of src.ssrcs) out.push(`a=ssrc:${ssrc} cname:${stream}`, `a=ssrc:${ssrc} msid:${stream} ${track}`);
  out.push(`a=msid:${stream} ${track}`);
}

/** The remote answer for a (munged) local offer from the server's parameters.
 *  `remote`: [{ mid, ssrcs, groups, stream }] for receive-only sections. */
export function buildAnswer(offer, server, remote = []) {
  if (server.stream) throw bad("this call is a broadcast; it is not joined over WebRTC");
  const p = parse(offer);
  const fp = server.fingerprints[0];
  if (!fp) throw bad("the server sent no DTLS fingerprint");
  const mids = p.sections.filter((s) => !s.rejected()).map((s) => s.mid()).filter((m) => m != null);
  const out = ["v=0", `o=- ${1000000 + mids.length} 2 IN IP4 0.0.0.0`, "s=-", "t=0 0", `a=group:BUNDLE ${mids.join(" ")}`, "a=msid-semantic: WMS *"];
  const videoPts = server.video?.payloadTypes || [];
  const videoExt = server.video?.extensions?.length ? server.video.extensions : DEFAULT_VIDEO_EXT;
  for (const s of p.sections) {
    const mid = s.mid();
    if (mid == null) throw bad("an offer section has no mid");
    if (s.rejected()) { out.push(`m=${s.kind} 0 ${s.proto} ${s.fmts.join(" ")}`, `a=mid:${mid}`, "a=inactive"); continue; }
    const offered = s.fmts.map(u32).filter((n) => n != null);
    const pts = s.kind === "audio" ? [opus()] : s.kind === "video" ? videoPts.filter((x) => offered.includes(x.id)) : [];
    if (s.kind === "application") out.push(`m=application 9 ${s.proto} ${s.fmts.join(" ")}`);
    else {
      if (!pts.length) throw bad("no codec in common with the server");
      out.push(`m=${s.kind} 9 ${s.proto} ${pts.map((x) => x.id).join(" ")}`);
    }
    out.push("c=IN IP4 0.0.0.0", `a=ice-ufrag:${server.ufrag}`, `a=ice-pwd:${server.pwd}`, `a=fingerprint:${fp.hash} ${fp.fingerprint}`, "a=setup:active", `a=mid:${mid}`);
    if (s.kind === "application") {
      out.push(`a=sctp-port:${/^\d{1,5}$/.test(s.attr("sctp-port") || "") ? s.attr("sctp-port") : "5000"}`, "a=max-message-size:262144");
    } else {
      const source = remote.find((r) => r.mid === mid);
      const d = s.direction();
      const direction = d === "sendrecv" ? (source ? "sendrecv" : "recvonly") : d === "sendonly" ? "recvonly" : d === "recvonly" && source ? "sendonly" : "inactive";
      out.push(`a=${direction}`, "a=rtcp-mux");
      if (s.hasFlag("rtcp-rsize")) out.push("a=rtcp-rsize");
      const offeredExt = s.attrs("extmap");
      for (const [id, uri] of s.kind === "audio" ? AUDIO_EXTENSIONS : videoExt) {
        if (offeredExt.some((e) => { const [i, u] = e.split(/\s+/); return u === uri && i.split("/")[0] === String(id); })) out.push(`a=extmap:${id} ${uri}`);
      }
      payloadLines(out, pts);
      if (source && (direction === "sendonly" || direction === "sendrecv")) ssrcLines(out, source, s.kind);
    }
    for (const c of server.candidates) out.push(candidateLine(c));
    out.push("a=end-of-candidates");
  }
  return `${out.join("\r\n")}\r\n`;
}

/** The ReceiverVideoConstraints message for the server's data channel. */
export function videoConstraints(endpoints) {
  const constraints = {};
  const onStage = [];
  for (const [endpoint, height] of endpoints) {
    constraints[endpoint] = { minHeight: Math.min(height, 180), maxHeight: height };
    if (height >= 720) onStage.push(endpoint);
  }
  return JSON.stringify({ colibriClass: "ReceiverVideoConstraints", defaultConstraints: { maxHeight: 0 }, onStageEndpoints: onStage, constraints });
}
