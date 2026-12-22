//! Translation between browser WebRTC SDP and the JSON Telegram's group-call
//! server (an SFU) speaks in `phone.joinGroupCall` / `updateGroupCallConnection`.
//!
//! The server never sees SDP. A client joins by sending its ICE credentials,
//! DTLS fingerprint and RTP sources:
//!
//! ```json
//! {"ufrag":"..","pwd":"..","fingerprints":[{"hash":"sha-256","setup":"passive","fingerprint":"AB:.."}],
//!  "ssrc":-12345, "ssrc-groups":[{"semantics":"FID","sources":[1,2]}]}
//! ```
//!
//! and gets back the server's transport (ICE-full, DTLS client, candidates as
//! strings) plus the video payload types and header extensions it forwards:
//!
//! ```json
//! {"transport":{"ufrag":"..","pwd":"..","fingerprints":[..],"candidates":[{"ip":"..","port":"..",..}]},
//!  "video":{"payload-types":[{"id":100,"name":"VP8","clockrate":90000,"rtcp-fbs":[..]}],"rtp-hdrexts":[..]}}
//! ```
//!
//! The browser makes the offer; this module rewrites the offer's payload
//! types and header-extension ids to the server's numbering (the server
//! forwards other members' RTP untouched, so the numbers must agree), and
//! builds the answer the browser needs from the server's JSON, with one
//! receive-only section per remote audio source or video endpoint (SSRCs
//! signalled per section, which is how a bundled transport tells streams
//! apart). Audio is Opus at payload type 111 with audio level (1),
//! abs-send-time (2) and transport-cc (3), as the server expects.
//!
//! SSRCs are unsigned on the wire of RTP but signed 32-bit in the JSON.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const AUDIO_LEVEL: &str = "urn:ietf:params:rtp-hdrext:ssrc-audio-level";
pub const ABS_SEND_TIME: &str = "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time";
pub const TRANSPORT_CC: &str = "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01";
pub const VIDEO_ORIENTATION: &str = "urn:3gpp:video-orientation";

/// The audio header extensions the server expects, by id.
pub const AUDIO_EXTENSIONS: [(u8, &str); 3] = [(1, AUDIO_LEVEL), (2, ABS_SEND_TIME), (3, TRANSPORT_CC)];
const OPUS_PT: u8 = 111;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fingerprint {
    pub hash: String,
    pub fingerprint: String,
    #[serde(default)]
    pub setup: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SsrcGroup {
    pub semantics: String,
    pub sources: Vec<u32>,
}

/// What the join payload needs from a local offer.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LocalParams {
    pub ufrag: String,
    pub pwd: String,
    pub fingerprints: Vec<Fingerprint>,
    pub audio_ssrc: Option<u32>,
    pub video_ssrcs: Vec<u32>,
    pub video_groups: Vec<SsrcGroup>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Candidate {
    pub foundation: String,
    pub component: String,
    pub protocol: String,
    pub priority: String,
    pub ip: String,
    pub port: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub generation: String,
    pub rel_addr: Option<String>,
    pub rel_port: Option<String>,
    pub tcptype: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PayloadType {
    pub id: u8,
    pub name: String,
    pub clockrate: u32,
    pub channels: u32,
    /// fmtp parameters, in the server's order.
    pub parameters: Vec<(String, String)>,
    /// rtcp-fb "type[ subtype]".
    pub feedback: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerVideo {
    pub payload_types: Vec<PayloadType>,
    pub extensions: Vec<(u8, String)>,
    pub server_sources: Vec<u32>,
}

/// The server's side of a group call connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerParams {
    pub ufrag: String,
    pub pwd: String,
    pub fingerprints: Vec<Fingerprint>,
    pub candidates: Vec<Candidate>,
    pub video: Option<ServerVideo>,
    /// The call is a broadcast (RTMP or a large channel stream): media comes
    /// as file chunks, not over WebRTC.
    pub stream: bool,
}

/// A remote stream to receive in one offer section.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteSource {
    pub mid: String,
    /// The SSRCs the server sends in this section (audio: one; video: all of
    /// the endpoint's, simulcast layers and retransmission included).
    pub ssrcs: Vec<u32>,
    #[serde(default)]
    pub groups: Vec<SsrcGroup>,
    /// MediaStream id for the browser, e.g. the participant's peer id.
    pub stream: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SdpError(pub &'static str);

impl std::fmt::Display for SdpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

// ---- SDP parsing ------------------------------------------------------------------

struct Section<'a> {
    /// "audio" | "video" | "application"
    kind: &'a str,
    port: &'a str,
    proto: &'a str,
    fmts: Vec<&'a str>,
    lines: Vec<&'a str>,
}

impl<'a> Section<'a> {
    fn attr(&self, name: &str) -> Option<&'a str> {
        self.lines.iter().find_map(|l| l.strip_prefix("a=")?.strip_prefix(name)?.strip_prefix(':'))
    }
    fn attrs<'s>(&'s self, name: &'s str) -> impl Iterator<Item = &'a str> + 's {
        self.lines.iter().filter_map(move |l| l.strip_prefix("a=")?.strip_prefix(name)?.strip_prefix(':'))
    }
    fn has_flag(&self, flag: &str) -> bool {
        self.lines.iter().any(|l| l.strip_prefix("a=") == Some(flag))
    }
    fn mid(&self) -> Option<&'a str> {
        self.attr("mid")
    }
    fn direction(&self) -> &'static str {
        for d in ["sendrecv", "sendonly", "recvonly", "inactive"] {
            if self.has_flag(d) {
                return d;
            }
        }
        "sendrecv"
    }
    fn rejected(&self) -> bool {
        self.port == "0"
    }
}

struct Parsed<'a> {
    session: Vec<&'a str>,
    sections: Vec<Section<'a>>,
}

fn parse(sdp: &str) -> Result<Parsed<'_>, SdpError> {
    let mut session = Vec::new();
    let mut sections: Vec<Section> = Vec::new();
    for line in sdp.lines().map(str::trim_end).filter(|l| !l.is_empty()) {
        if let Some(m) = line.strip_prefix("m=") {
            let mut it = m.split_whitespace();
            let (Some(kind), Some(port), Some(proto)) = (it.next(), it.next(), it.next()) else { return Err(SdpError("malformed m= line")) };
            sections.push(Section { kind, port, proto, fmts: it.collect(), lines: Vec::new() });
        } else if let Some(s) = sections.last_mut() {
            s.lines.push(line);
        } else {
            session.push(line);
        }
    }
    if !session.first().is_some_and(|l| l.starts_with("v=")) {
        return Err(SdpError("not an SDP description"));
    }
    Ok(Parsed { session, sections })
}

fn session_or_media<'a>(p: &Parsed<'a>, name: &str) -> Option<&'a str> {
    p.sections
        .iter()
        .find_map(|s| s.attr(name))
        .or_else(|| p.session.iter().find_map(|l| l.strip_prefix("a=")?.strip_prefix(name)?.strip_prefix(':')))
}

fn ssrcs_of(s: &Section) -> Vec<u32> {
    let mut out: Vec<u32> = Vec::new();
    for a in s.attrs("ssrc") {
        if let Some(n) = a.split_whitespace().next().and_then(|n| n.parse().ok()) {
            if !out.contains(&n) {
                out.push(n);
            }
        }
    }
    out
}

fn groups_of(s: &Section) -> Vec<SsrcGroup> {
    s.attrs("ssrc-group")
        .filter_map(|a| {
            let mut it = a.split_whitespace();
            let semantics = it.next()?.to_owned();
            let sources: Vec<u32> = it.filter_map(|n| n.parse().ok()).collect();
            (!sources.is_empty()).then_some(SsrcGroup { semantics, sources })
        })
        .collect()
}

/// ICE credentials, fingerprints and our sending SSRCs from a local offer.
pub fn local_params(offer: &str) -> Result<LocalParams, SdpError> {
    let p = parse(offer)?;
    let ufrag = session_or_media(&p, "ice-ufrag").ok_or(SdpError("the offer has no ICE username"))?.to_owned();
    let pwd = session_or_media(&p, "ice-pwd").ok_or(SdpError("the offer has no ICE password"))?.to_owned();
    let fingerprints: Vec<Fingerprint> = session_or_media(&p, "fingerprint")
        .and_then(|f| f.split_once(' '))
        .map(|(hash, fp)| Fingerprint { hash: hash.to_ascii_lowercase(), fingerprint: fp.trim().to_owned(), setup: "passive".into() })
        .into_iter()
        .collect();
    if fingerprints.is_empty() {
        return Err(SdpError("the offer has no DTLS fingerprint"));
    }
    let sending = |s: &&Section| !s.rejected() && matches!(s.direction(), "sendrecv" | "sendonly");
    let audio_ssrc = p.sections.iter().filter(|s| s.kind == "audio").find(sending).and_then(|s| ssrcs_of(s).first().copied());
    let video = p.sections.iter().filter(|s| s.kind == "video").find(sending);
    Ok(LocalParams {
        ufrag,
        pwd,
        fingerprints,
        audio_ssrc,
        video_ssrcs: video.map(ssrcs_of).unwrap_or_default(),
        video_groups: video.map(groups_of).unwrap_or_default(),
    })
}

fn signed(n: u32) -> i64 {
    i64::from(n as i32)
}

/// The `params` JSON for `phone.joinGroupCall` / `joinGroupCallPresentation`.
/// A presentation has no audio of its own unless app sound is shared; its
/// `ssrc` is then the first video source, as the server needs one.
pub fn join_payload(local: &LocalParams) -> Result<String, SdpError> {
    let ssrc = local.audio_ssrc.or_else(|| local.video_ssrcs.first().copied()).ok_or(SdpError("nothing to send: the offer has no audio or video source"))?;
    let mut obj = serde_json::json!({
        "ufrag": local.ufrag,
        "pwd": local.pwd,
        "fingerprints": local.fingerprints,
        "ssrc": signed(ssrc),
    });
    let mut groups: Vec<Value> = local.video_groups.iter().map(|g| serde_json::json!({ "semantics": g.semantics, "sources": g.sources.iter().map(|s| signed(*s)).collect::<Vec<_>>() })).collect();
    if groups.is_empty() && !local.video_ssrcs.is_empty() {
        // A single video source with no retransmission stream.
        groups.push(serde_json::json!({ "semantics": "SIM", "sources": [signed(local.video_ssrcs[0])] }));
    }
    if !groups.is_empty() {
        obj["ssrc-groups"] = Value::Array(groups);
    }
    Ok(obj.to_string())
}

// ---- server JSON --------------------------------------------------------------------

fn text(v: &Value, key: &str) -> Option<String> {
    match v.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn int(v: &Value, key: &str) -> Option<i64> {
    match v.get(key)? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn fingerprints_of(v: &Value) -> Vec<Fingerprint> {
    v.get("fingerprints")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|f| Some(Fingerprint { hash: text(f, "hash")?, fingerprint: text(f, "fingerprint")?, setup: text(f, "setup").unwrap_or_default() }))
                .collect()
        })
        .unwrap_or_default()
}

fn safe_token(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256 && s.bytes().all(|b| b.is_ascii_graphic())
}

fn candidate_of(c: &Value) -> Option<Candidate> {
    let cand = Candidate {
        foundation: text(c, "foundation").unwrap_or_else(|| "1".into()),
        component: text(c, "component").unwrap_or_else(|| "1".into()),
        protocol: text(c, "protocol").unwrap_or_else(|| "udp".into()),
        priority: text(c, "priority").unwrap_or_else(|| "1".into()),
        ip: text(c, "ip")?,
        port: text(c, "port")?,
        kind: text(c, "type").unwrap_or_else(|| "host".into()),
        generation: text(c, "generation").unwrap_or_else(|| "0".into()),
        rel_addr: text(c, "rel-addr"),
        rel_port: text(c, "rel-port"),
        tcptype: text(c, "tcptype"),
    };
    // Everything ends up in an SDP line: refuse anything that could break it.
    let fields = [&cand.foundation, &cand.component, &cand.protocol, &cand.priority, &cand.ip, &cand.port, &cand.kind, &cand.generation];
    let extra = [&cand.rel_addr, &cand.rel_port, &cand.tcptype];
    (fields.iter().all(|f| safe_token(f)) && extra.iter().all(|f| f.as_deref().is_none_or(safe_token))).then_some(cand)
}

fn payload_type_of(v: &Value) -> Option<PayloadType> {
    let id = u8::try_from(int(v, "id")?).ok().filter(|id| *id < 128)?;
    let name = text(v, "name").filter(|n| safe_token(n))?;
    let parameters = v
        .get("parameters")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| {
                    let v = match v {
                        Value::String(s) => s.clone(),
                        Value::Number(n) => n.to_string(),
                        _ => return None,
                    };
                    (safe_token(k) && safe_token(&v) && !k.contains([';', '=']) && !v.contains(';')).then_some((k.clone(), v))
                })
                .collect()
        })
        .unwrap_or_default();
    let feedback = v
        .get("rtcp-fbs")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|f| {
                    let t = text(f, "type").filter(|t| safe_token(t))?;
                    Some(match text(f, "subtype").filter(|s| safe_token(s)) {
                        Some(s) => format!("{t} {s}"),
                        None => t,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(PayloadType {
        id,
        name,
        clockrate: int(v, "clockrate").and_then(|c| u32::try_from(c).ok()).unwrap_or(90000),
        channels: int(v, "channels").and_then(|c| u32::try_from(c).ok()).unwrap_or(0),
        parameters,
        feedback,
    })
}

fn extensions_of(v: &Value) -> Vec<(u8, String)> {
    v.get("rtp-hdrexts")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|e| Some((u8::try_from(int(e, "id")?).ok().filter(|id| (1..=14).contains(id))?, text(e, "uri").filter(|u| safe_token(u))?)))
                .collect()
        })
        .unwrap_or_default()
}

/// Parses `updateGroupCallConnection.params` (or the join answer).
pub fn server_params(json: &str) -> Result<ServerParams, SdpError> {
    let v: Value = serde_json::from_str(json).map_err(|_| SdpError("the server's connection parameters are not JSON"))?;
    if v.get("stream").and_then(Value::as_bool) == Some(true) || v.get("rtmp").and_then(Value::as_bool) == Some(true) {
        return Ok(ServerParams { ufrag: String::new(), pwd: String::new(), fingerprints: Vec::new(), candidates: Vec::new(), video: None, stream: true });
    }
    let t = v.get("transport").ok_or(SdpError("the server sent no transport"))?;
    let ufrag = text(t, "ufrag").filter(|s| safe_token(s)).ok_or(SdpError("the server sent no ICE username"))?;
    let pwd = text(t, "pwd").filter(|s| safe_token(s)).ok_or(SdpError("the server sent no ICE password"))?;
    let fingerprints: Vec<Fingerprint> = fingerprints_of(t).into_iter().filter(|f| safe_token(&f.hash) && safe_token(&f.fingerprint)).collect();
    if fingerprints.is_empty() {
        return Err(SdpError("the server sent no DTLS fingerprint"));
    }
    let candidates = t.get("candidates").and_then(Value::as_array).map(|l| l.iter().filter_map(candidate_of).collect()).unwrap_or_default();
    let video = v.get("video").filter(|v| v.is_object()).map(|vid| ServerVideo {
        payload_types: vid.get("payload-types").and_then(Value::as_array).map(|l| l.iter().filter_map(payload_type_of).collect()).unwrap_or_default(),
        extensions: extensions_of(vid),
        server_sources: vid.get("server_sources").and_then(Value::as_array).map(|l| l.iter().filter_map(|s| s.as_i64().map(|n| n as u32)).collect()).unwrap_or_default(),
    });
    Ok(ServerParams { ufrag, pwd, fingerprints, candidates, video, stream: false })
}

// ---- offer munging ----------------------------------------------------------------

struct Codec {
    pt: u8,
    name: String,
    clock: u32,
    channels: u32,
    fmtp: Vec<(String, String)>,
}

fn codecs_of(s: &Section) -> Vec<Codec> {
    let mut out: Vec<Codec> = Vec::new();
    for a in s.attrs("rtpmap") {
        let Some((pt, rest)) = a.split_once(' ') else { continue };
        let Ok(pt) = pt.parse::<u8>() else { continue };
        let mut it = rest.split('/');
        let name = it.next().unwrap_or_default().to_owned();
        let clock = it.next().and_then(|c| c.parse().ok()).unwrap_or(0);
        let channels = it.next().and_then(|c| c.parse().ok()).unwrap_or(0);
        out.push(Codec { pt, name, clock, channels, fmtp: Vec::new() });
    }
    for a in s.attrs("fmtp") {
        let Some((pt, params)) = a.split_once(' ') else { continue };
        let Ok(pt) = pt.parse::<u8>() else { continue };
        if let Some(c) = out.iter_mut().find(|c| c.pt == pt) {
            c.fmtp = params.split(';').filter_map(|kv| kv.trim().split_once('=')).map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned())).collect();
        }
    }
    out
}

fn param<'a>(list: &'a [(String, String)], key: &str) -> Option<&'a str> {
    list.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.as_str())
}

/// Which offer payload type carries each server payload type.
fn pt_map(offer: &[Codec], server: &[PayloadType]) -> Vec<(u8, u8)> {
    let mut map: Vec<(u8, u8)> = Vec::new();
    // Primary codecs first, so retransmission streams can follow their `apt`.
    for spt in server.iter().filter(|p| !p.name.eq_ignore_ascii_case("rtx")) {
        let candidates = offer.iter().filter(|c| c.name.eq_ignore_ascii_case(&spt.name) && (c.clock == spt.clockrate || spt.clockrate == 0) && !map.iter().any(|(o, _)| *o == c.pt));
        let best = candidates
            .max_by_key(|c| {
                // For H.264 and friends prefer the profile and packetization the server names.
                ["profile-level-id", "packetization-mode", "profile-id"]
                    .iter()
                    .filter(|k| param(&spt.parameters, k).is_some_and(|v| param(&c.fmtp, k).is_some_and(|w| w.eq_ignore_ascii_case(v))))
                    .count()
            })
            .map(|c| c.pt);
        if let Some(o) = best {
            map.push((o, spt.id));
        }
    }
    for spt in server.iter().filter(|p| p.name.eq_ignore_ascii_case("rtx")) {
        let Some(apt) = param(&spt.parameters, "apt").and_then(|a| a.parse::<u8>().ok()) else { continue };
        let Some(&(offer_primary, _)) = map.iter().find(|(_, s)| *s == apt) else { continue };
        if let Some(rtx) = offer.iter().find(|c| c.name.eq_ignore_ascii_case("rtx") && param(&c.fmtp, "apt").and_then(|a| a.parse::<u8>().ok()) == Some(offer_primary)) {
            map.push((rtx.pt, spt.id));
        }
    }
    map
}

fn rewrite_section(out: &mut Vec<String>, s: &Section, map: &[(u8, u8)], ext_ids: &[(u8, &str)]) {
    let new_pt = |pt: &str| pt.parse::<u8>().ok().and_then(|p| map.iter().find(|(o, _)| *o == p)).map(|(_, n)| *n);
    let fmts: Vec<String> = s.fmts.iter().filter_map(|f| new_pt(f)).map(|p| p.to_string()).collect();
    out.push(format!("m={} {} {} {}", s.kind, s.port, s.proto, fmts.join(" ")));
    for l in &s.lines {
        let Some(a) = l.strip_prefix("a=") else {
            out.push((*l).to_owned());
            continue;
        };
        let pt_attr = ["rtpmap:", "fmtp:", "rtcp-fb:"].iter().find(|p| a.starts_with(**p));
        if let Some(prefix) = pt_attr {
            let rest = &a[prefix.len()..];
            let (pt, tail) = rest.split_once(' ').unwrap_or((rest, ""));
            if pt == "*" {
                out.push((*l).to_owned());
                continue;
            }
            let Some(n) = new_pt(pt) else { continue };
            let mut tail = tail.to_owned();
            if *prefix == "fmtp:" {
                // Keep retransmission pointing at the renumbered primary.
                tail = tail
                    .split(';')
                    .map(|kv| match kv.trim().split_once('=') {
                        Some((k, v)) if k.eq_ignore_ascii_case("apt") => match new_pt(v.trim()) {
                            Some(p) => format!("apt={p}"),
                            None => kv.trim().to_owned(),
                        },
                        _ => kv.trim().to_owned(),
                    })
                    .collect::<Vec<_>>()
                    .join(";");
            }
            out.push(format!("a={prefix}{n} {tail}").trim_end().to_owned());
        } else if let Some(rest) = a.strip_prefix("extmap:") {
            // Renumber the extensions the server knows; drop the rest (their
            // ids could collide with the server's).
            let uri = rest.split_whitespace().nth(1).unwrap_or_default();
            let dir = rest.split_whitespace().next().and_then(|id| id.split_once('/')).map(|(_, d)| format!("/{d}")).unwrap_or_default();
            if let Some((id, _)) = ext_ids.iter().find(|(_, u)| *u == uri) {
                out.push(format!("a=extmap:{id}{dir} {uri}"));
            }
        } else if a == "extmap-allow-mixed" || a.starts_with("rtcp-rsize") {
            out.push((*l).to_owned());
        } else {
            out.push((*l).to_owned());
        }
    }
}

/// Rewrites a local offer before `setLocalDescription`: audio keeps only
/// Opus (renumbered to 111), video keeps the server's codecs with the
/// server's payload type numbers, and header extensions take the server's ids.
pub fn munge_offer(offer: &str, video: Option<&ServerVideo>) -> Result<String, SdpError> {
    let p = parse(offer)?;
    let mut out: Vec<String> = p.session.iter().map(|l| (*l).to_owned()).collect();
    let default_video_ext: Vec<(u8, String)> = vec![(2, ABS_SEND_TIME.into()), (3, TRANSPORT_CC.into()), (13, VIDEO_ORIENTATION.into())];
    let video_ext = video.map(|v| if v.extensions.is_empty() { default_video_ext.clone() } else { v.extensions.clone() }).unwrap_or(default_video_ext);
    let video_ext: Vec<(u8, &str)> = video_ext.iter().map(|(i, u)| (*i, u.as_str())).collect();
    for s in &p.sections {
        match s.kind {
            "audio" if !s.rejected() => {
                let codecs = codecs_of(s);
                let opus = codecs.iter().find(|c| c.name.eq_ignore_ascii_case("opus")).ok_or(SdpError("this webview has no Opus audio codec"))?;
                rewrite_section(&mut out, s, &[(opus.pt, OPUS_PT)], &AUDIO_EXTENSIONS);
            }
            "video" if !s.rejected() => match video {
                Some(v) if !v.payload_types.is_empty() => {
                    let map = pt_map(&codecs_of(s), &v.payload_types);
                    if map.is_empty() {
                        return Err(SdpError("this webview supports none of the call's video codecs"));
                    }
                    rewrite_section(&mut out, s, &map, &video_ext);
                }
                _ => {
                    let identity: Vec<(u8, u8)> = codecs_of(s).iter().map(|c| (c.pt, c.pt)).collect();
                    rewrite_section(&mut out, s, &identity, &video_ext);
                }
            },
            _ => {
                out.push(format!("m={} {} {} {}", s.kind, s.port, s.proto, s.fmts.join(" ")));
                out.extend(s.lines.iter().map(|l| (*l).to_owned()));
            }
        }
    }
    Ok(out.join("\r\n") + "\r\n")
}

// ---- answer --------------------------------------------------------------------------

fn candidate_line(c: &Candidate) -> String {
    let mut l = format!("a=candidate:{} {} {} {} {} {} typ {}", c.foundation, c.component, c.protocol, c.priority, c.ip, c.port, c.kind);
    if let (Some(a), Some(p)) = (&c.rel_addr, &c.rel_port) {
        l.push_str(&format!(" raddr {a} rport {p}"));
    }
    if let Some(t) = &c.tcptype {
        l.push_str(&format!(" tcptype {t}"));
    }
    l.push_str(&format!(" generation {}", c.generation));
    l
}

fn payload_lines(out: &mut Vec<String>, pts: &[PayloadType]) {
    for p in pts {
        let enc = if p.channels > 1 { format!("{}/{}/{}", p.name, p.clockrate, p.channels) } else { format!("{}/{}", p.name, p.clockrate) };
        out.push(format!("a=rtpmap:{} {enc}", p.id));
        if !p.parameters.is_empty() {
            out.push(format!("a=fmtp:{} {}", p.id, p.parameters.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(";")));
        }
        for f in &p.feedback {
            out.push(format!("a=rtcp-fb:{} {f}", p.id));
        }
    }
}

fn opus() -> PayloadType {
    PayloadType {
        id: OPUS_PT,
        name: "opus".into(),
        clockrate: 48000,
        channels: 2,
        parameters: vec![("minptime".into(), "10".into()), ("useinbandfec".into(), "1".into())],
        feedback: vec!["transport-cc".into()],
    }
}

fn ssrc_lines(out: &mut Vec<String>, src: &RemoteSource, kind: &str) {
    let stream = src.stream.replace(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_', "");
    let track = format!("{kind}{}", src.ssrcs.first().copied().unwrap_or(0));
    for g in &src.groups {
        if g.semantics.bytes().all(|b| b.is_ascii_alphanumeric()) {
            out.push(format!("a=ssrc-group:{} {}", g.semantics, g.sources.iter().map(u32::to_string).collect::<Vec<_>>().join(" ")));
        }
    }
    for ssrc in &src.ssrcs {
        out.push(format!("a=ssrc:{ssrc} cname:{stream}"));
        out.push(format!("a=ssrc:{ssrc} msid:{stream} {track}"));
    }
    out.push(format!("a=msid:{stream} {track}"));
}

/// Builds the remote answer for a (munged) local offer from the server's
/// parameters. `remote` maps receive-only offer sections to the remote
/// sources they carry; a receive-only section with no source is answered as
/// inactive.
pub fn build_answer(offer: &str, server: &ServerParams, remote: &[RemoteSource]) -> Result<String, SdpError> {
    if server.stream {
        return Err(SdpError("this call is a broadcast; it is not joined over WebRTC"));
    }
    let p = parse(offer)?;
    let fp = server.fingerprints.first().ok_or(SdpError("the server sent no DTLS fingerprint"))?;
    let mids: Vec<&str> = p.sections.iter().filter(|s| !s.rejected()).filter_map(Section::mid).collect();
    let mut out = vec![
        "v=0".to_owned(),
        format!("o=- {} 2 IN IP4 0.0.0.0", 1_000_000 + mids.len()),
        "s=-".to_owned(),
        "t=0 0".to_owned(),
        format!("a=group:BUNDLE {}", mids.join(" ")),
        "a=msid-semantic: WMS *".to_owned(),
    ];
    let video_pts = server.video.as_ref().map(|v| v.payload_types.clone()).unwrap_or_default();
    let video_ext: Vec<(u8, String)> = match server.video.as_ref() {
        Some(v) if !v.extensions.is_empty() => v.extensions.clone(),
        _ => vec![(2, ABS_SEND_TIME.into()), (3, TRANSPORT_CC.into()), (13, VIDEO_ORIENTATION.into())],
    };
    for s in &p.sections {
        let mid = s.mid().ok_or(SdpError("an offer section has no mid"))?;
        if s.rejected() {
            out.push(format!("m={} 0 {} {}", s.kind, s.proto, s.fmts.join(" ")));
            out.push(format!("a=mid:{mid}"));
            out.push("a=inactive".into());
            continue;
        }
        let offered: Vec<u8> = s.fmts.iter().filter_map(|f| f.parse().ok()).collect();
        let pts: Vec<PayloadType> = match s.kind {
            "audio" => vec![opus()],
            "video" => video_pts.iter().filter(|p| offered.contains(&p.id)).cloned().collect(),
            _ => Vec::new(),
        };
        if s.kind == "application" {
            out.push(format!("m=application 9 {} {}", s.proto, s.fmts.join(" ")));
        } else {
            if pts.is_empty() {
                return Err(SdpError("no codec in common with the server"));
            }
            out.push(format!("m={} 9 {} {}", s.kind, s.proto, pts.iter().map(|p| p.id.to_string()).collect::<Vec<_>>().join(" ")));
        }
        out.push("c=IN IP4 0.0.0.0".into());
        out.push(format!("a=ice-ufrag:{}", server.ufrag));
        out.push(format!("a=ice-pwd:{}", server.pwd));
        out.push(format!("a=fingerprint:{} {}", fp.hash, fp.fingerprint));
        // The server is the DTLS client; the browser takes the server role.
        out.push("a=setup:active".into());
        out.push(format!("a=mid:{mid}"));
        if s.kind == "application" {
            out.push(format!("a=sctp-port:{}", s.attr("sctp-port").unwrap_or("5000")));
            out.push("a=max-message-size:262144".into());
        } else {
            let source = remote.iter().find(|r| r.mid == mid);
            let direction = match (s.direction(), source) {
                ("sendrecv", Some(_)) => "sendrecv",
                ("sendrecv", None) | ("sendonly", _) => "recvonly",
                ("recvonly", Some(_)) => "sendonly",
                _ => "inactive",
            };
            out.push(format!("a={direction}"));
            out.push("a=rtcp-mux".into());
            if s.has_flag("rtcp-rsize") {
                out.push("a=rtcp-rsize".into());
            }
            let offered_ext: Vec<&str> = s.attrs("extmap").collect();
            let ext: Vec<(u8, &str)> = if s.kind == "audio" { AUDIO_EXTENSIONS.to_vec() } else { video_ext.iter().map(|(i, u)| (*i, u.as_str())).collect() };
            for (id, uri) in ext {
                // Answer only what the offer has, with the offer's id.
                if offered_ext.iter().any(|e| e.split_whitespace().nth(1) == Some(uri) && e.split_whitespace().next().and_then(|i| i.split('/').next()) == Some(&id.to_string())) {
                    out.push(format!("a=extmap:{id} {uri}"));
                }
            }
            payload_lines(&mut out, &pts);
            if let (Some(src), "sendonly" | "sendrecv") = (source, direction) {
                ssrc_lines(&mut out, src, s.kind);
            }
        }
        for c in &server.candidates {
            out.push(candidate_line(c));
        }
        out.push("a=end-of-candidates".into());
    }
    Ok(out.join("\r\n") + "\r\n")
}

/// The `ReceiverVideoConstraints` message for the server's data channel:
/// which video endpoints to forward and at what height (0 = none).
pub fn video_constraints(endpoints: &[(String, u32)]) -> String {
    let mut constraints = serde_json::Map::new();
    let mut on_stage = Vec::new();
    for (endpoint, height) in endpoints {
        constraints.insert(endpoint.clone(), serde_json::json!({ "minHeight": (*height).min(180), "maxHeight": height }));
        if *height >= 720 {
            on_stage.push(Value::String(endpoint.clone()));
        }
    }
    serde_json::json!({
        "colibriClass": "ReceiverVideoConstraints",
        "defaultConstraints": { "maxHeight": 0 },
        "onStageEndpoints": on_stage,
        "constraints": constraints,
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shaped like a Chromium offer: audio + data channel + a receive-only
    /// audio section added for another member.
    const OFFER: &str = "v=0\r\n\
o=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=group:BUNDLE 0 1 2\r\n\
a=extmap-allow-mixed\r\n\
a=msid-semantic: WMS stream\r\n\
m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126\r\n\
c=IN IP4 0.0.0.0\r\n\
a=rtcp:9 IN IP4 0.0.0.0\r\n\
a=ice-ufrag:AbCd\r\n\
a=ice-pwd:0123456789abcdefghijklmn\r\n\
a=ice-options:trickle\r\n\
a=fingerprint:sha-256 7A:6B:1C:2D\r\n\
a=setup:actpass\r\n\
a=mid:0\r\n\
a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level\r\n\
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time\r\n\
a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01\r\n\
a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid\r\n\
a=sendrecv\r\n\
a=msid:stream track\r\n\
a=rtcp-mux\r\n\
a=rtpmap:111 opus/48000/2\r\n\
a=rtcp-fb:111 transport-cc\r\n\
a=fmtp:111 minptime=10;useinbandfec=1\r\n\
a=rtpmap:63 red/48000/2\r\n\
a=fmtp:63 111/111\r\n\
a=rtpmap:9 G722/8000\r\n\
a=rtpmap:0 PCMU/8000\r\n\
a=rtpmap:8 PCMA/8000\r\n\
a=rtpmap:13 CN/8000\r\n\
a=rtpmap:110 telephone-event/48000\r\n\
a=rtpmap:126 telephone-event/8000\r\n\
a=ssrc:2843690421 cname:abc\r\n\
a=ssrc:2843690421 msid:stream track\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
c=IN IP4 0.0.0.0\r\n\
a=ice-ufrag:AbCd\r\n\
a=ice-pwd:0123456789abcdefghijklmn\r\n\
a=fingerprint:sha-256 7A:6B:1C:2D\r\n\
a=setup:actpass\r\n\
a=mid:1\r\n\
a=sctp-port:5000\r\n\
a=max-message-size:262144\r\n\
m=audio 9 UDP/TLS/RTP/SAVPF 111 63\r\n\
c=IN IP4 0.0.0.0\r\n\
a=mid:2\r\n\
a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level\r\n\
a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid\r\n\
a=recvonly\r\n\
a=rtcp-mux\r\n\
a=rtpmap:111 opus/48000/2\r\n\
a=rtpmap:63 red/48000/2\r\n";

    const VIDEO_OFFER: &str = "v=0\r\n\
o=- 1 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=group:BUNDLE 0\r\n\
m=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103 39 40\r\n\
c=IN IP4 0.0.0.0\r\n\
a=ice-ufrag:Vv\r\n\
a=ice-pwd:0123456789abcdefghijklmn\r\n\
a=fingerprint:sha-256 AA:BB\r\n\
a=setup:actpass\r\n\
a=mid:0\r\n\
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time\r\n\
a=extmap:4 urn:3gpp:video-orientation\r\n\
a=extmap:5 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01\r\n\
a=sendonly\r\n\
a=rtcp-mux\r\n\
a=rtpmap:96 VP8/90000\r\n\
a=rtcp-fb:96 goog-remb\r\n\
a=rtcp-fb:96 nack\r\n\
a=rtpmap:97 rtx/90000\r\n\
a=fmtp:97 apt=96\r\n\
a=rtpmap:102 H264/90000\r\n\
a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f\r\n\
a=rtpmap:103 rtx/90000\r\n\
a=fmtp:103 apt=102\r\n\
a=rtpmap:39 AV1/90000\r\n\
a=rtpmap:40 rtx/90000\r\n\
a=fmtp:40 apt=39\r\n\
a=ssrc-group:FID 111 222\r\n\
a=ssrc:111 cname:x\r\n\
a=ssrc:222 cname:x\r\n";

    const SERVER: &str = r#"{"transport":{"ufrag":"srv","pwd":"srvpwd0123456789abcdef","fingerprints":[{"fingerprint":"11:22:33","hash":"sha-256","setup":"active"}],"candidates":[{"generation":"0","component":"1","protocol":"udp","port":"32000","ip":"149.154.167.1","foundation":"1","id":"x","priority":"2130706431","type":"host","network":"0"},{"generation":"0","component":"1","protocol":"udp","port":"32001","ip":"2001:db8::1","foundation":"2","priority":"2130706430","type":"srflx","rel-addr":"10.0.0.1","rel-port":"5"}],"xmlns":"urn:xmpp:jingle:transports:ice-udp:1","rtcp-mux":true},
      "audio":{"payload-types":[{"id":111,"name":"opus","clockrate":48000,"channels":2}]},
      "video":{"endpoint":"e","payload-types":[{"id":100,"name":"VP8","clockrate":90000,"rtcp-fbs":[{"type":"goog-remb"},{"type":"nack"},{"type":"nack","subtype":"pli"}]},{"id":101,"name":"rtx","clockrate":90000,"parameters":{"apt":100}},{"id":104,"name":"H264","clockrate":90000,"parameters":{"profile-level-id":"42001f","packetization-mode":1}},{"id":105,"name":"rtx","clockrate":90000,"parameters":{"apt":104}}],"rtp-hdrexts":[{"id":2,"uri":"http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time"},{"id":3,"uri":"http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01"},{"id":13,"uri":"urn:3gpp:video-orientation"}],"server_sources":[-1]}}"#;

    #[test]
    fn local_params_come_from_the_offer() {
        let p = local_params(OFFER).unwrap();
        assert_eq!(p.ufrag, "AbCd");
        assert_eq!(p.pwd, "0123456789abcdefghijklmn");
        assert_eq!(p.fingerprints, vec![Fingerprint { hash: "sha-256".into(), fingerprint: "7A:6B:1C:2D".into(), setup: "passive".into() }]);
        assert_eq!(p.audio_ssrc, Some(2843690421));
        assert!(p.video_ssrcs.is_empty());
    }

    #[test]
    fn join_payload_uses_signed_ssrcs() {
        let p = local_params(OFFER).unwrap();
        let v: Value = serde_json::from_str(&join_payload(&p).unwrap()).unwrap();
        assert_eq!(v["ssrc"], serde_json::json!(2843690421u32 as i32));
        assert_eq!(v["ufrag"], "AbCd");
        assert_eq!(v["fingerprints"][0]["setup"], "passive");
        assert!(v.get("ssrc-groups").is_none());

        let video = local_params(VIDEO_OFFER).unwrap();
        let v: Value = serde_json::from_str(&join_payload(&video).unwrap()).unwrap();
        assert_eq!(v["ssrc"], 111, "a presentation without sound uses its video source");
        assert_eq!(v["ssrc-groups"][0], serde_json::json!({"semantics":"FID","sources":[111,222]}));
    }

    #[test]
    fn server_params_parse_strings_and_numbers() {
        let s = server_params(SERVER).unwrap();
        assert_eq!(s.ufrag, "srv");
        assert_eq!(s.candidates.len(), 2);
        assert_eq!(s.candidates[1].rel_addr.as_deref(), Some("10.0.0.1"));
        let v = s.video.unwrap();
        assert_eq!(v.payload_types.len(), 4);
        assert_eq!(v.payload_types[0].feedback, vec!["goog-remb", "nack", "nack pli"]);
        assert_eq!(v.payload_types[1].parameters, vec![("apt".to_owned(), "100".to_owned())]);
        assert_eq!(v.server_sources, vec![u32::MAX]);
        assert!(!s.stream);
        assert!(server_params(r#"{"stream":true}"#).unwrap().stream);
        assert!(server_params("nope").is_err());
        assert!(server_params(r#"{"transport":{"ufrag":"a","pwd":"b","fingerprints":[]}}"#).is_err());
    }

    #[test]
    fn hostile_server_values_cannot_inject_sdp_lines() {
        let evil = r#"{"transport":{"ufrag":"a\r\na=evil","pwd":"p","fingerprints":[{"hash":"sha-256","fingerprint":"1"}],"candidates":[]}}"#;
        assert!(server_params(evil).is_err());
        let evil = r#"{"transport":{"ufrag":"a","pwd":"p","fingerprints":[{"hash":"sha-256","fingerprint":"1"}],"candidates":[{"ip":"1.2.3.4\r\na=x","port":"1"}]}}"#;
        assert!(server_params(evil).unwrap().candidates.is_empty());
    }

    #[test]
    fn audio_is_munged_to_opus_and_server_extension_ids() {
        let m = munge_offer(OFFER, None).unwrap();
        assert!(m.contains("m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"));
        assert!(!m.contains("red/48000"));
        assert!(!m.contains("sdes:mid"));
        assert!(m.contains("a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level"));
        assert!(m.contains("a=fmtp:111 minptime=10;useinbandfec=1"));
        assert!(m.contains("m=application 9 UDP/DTLS/SCTP webrtc-datachannel"));
        // Still a valid offer for our own parser, with the same sources.
        assert_eq!(local_params(&m).unwrap(), local_params(OFFER).unwrap());
    }

    #[test]
    fn video_is_renumbered_to_the_server_payload_types() {
        let s = server_params(SERVER).unwrap();
        let m = munge_offer(VIDEO_OFFER, s.video.as_ref()).unwrap();
        assert!(m.contains("m=video 9 UDP/TLS/RTP/SAVPF 100 101 104 105\r\n"), "{m}");
        assert!(m.contains("a=rtpmap:100 VP8/90000"));
        assert!(m.contains("a=fmtp:101 apt=100"));
        assert!(m.contains("a=fmtp:105 apt=104"));
        assert!(m.contains("a=rtcp-fb:100 nack"));
        assert!(!m.contains("AV1"));
        // Extension ids follow the server.
        assert!(m.contains("a=extmap:13 urn:3gpp:video-orientation"));
        assert!(m.contains("a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01"));
        assert!(m.contains("a=ssrc-group:FID 111 222"));
    }

    #[test]
    fn answer_mirrors_the_offer_with_the_server_transport() {
        let s = server_params(SERVER).unwrap();
        let offer = munge_offer(OFFER, None).unwrap();
        let remote = vec![RemoteSource { mid: "2".into(), ssrcs: vec![555], groups: vec![], stream: "peer-42".into() }];
        let a = build_answer(&offer, &s, &remote).unwrap();
        assert!(a.starts_with("v=0\r\n"));
        assert!(a.contains("a=group:BUNDLE 0 1 2"));
        assert_eq!(a.matches("a=setup:active").count(), 3);
        assert!(a.contains("a=ice-ufrag:srv"));
        assert!(a.contains("a=fingerprint:sha-256 11:22:33"));
        assert!(a.contains("a=candidate:1 1 udp 2130706431 149.154.167.1 32000 typ host generation 0"));
        assert!(a.contains("typ srflx raddr 10.0.0.1 rport 5 generation 0"));
        // Our microphone: the server only receives it.
        let first = &a[a.find("a=mid:0").unwrap()..a.find("m=application").unwrap()];
        assert!(first.contains("a=recvonly"));
        assert!(first.contains("a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level"));
        assert!(first.contains("a=rtpmap:111 opus/48000/2"));
        // The data channel.
        assert!(a.contains("m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"));
        assert!(a.contains("a=sctp-port:5000"));
        // Another member's audio, signalled by SSRC.
        let third = &a[a.find("a=mid:2").unwrap()..];
        assert!(third.contains("a=sendonly"));
        assert!(third.contains("a=ssrc:555 cname:peer-42"));
        assert!(third.contains("a=ssrc:555 msid:peer-42 audio555"));
    }

    #[test]
    fn unmapped_receive_sections_are_inactive_and_rejected_ones_stay_rejected() {
        let s = server_params(SERVER).unwrap();
        let offer = munge_offer(OFFER, None).unwrap();
        let a = build_answer(&offer, &s, &[]).unwrap();
        assert!(a[a.find("a=mid:2").unwrap()..].contains("a=inactive"));
        let rejected = offer.replacen("m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:2", "m=audio 0 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:2", 1);
        let a = build_answer(&rejected, &s, &[]).unwrap();
        assert!(a.contains("a=group:BUNDLE 0 1\r\n"));
        assert!(a.contains("m=audio 0 "));
    }

    #[test]
    fn video_answers_use_server_codecs_and_groups() {
        let s = server_params(SERVER).unwrap();
        let offer = munge_offer(&VIDEO_OFFER.replace("a=sendonly", "a=recvonly"), s.video.as_ref()).unwrap();
        let remote = vec![RemoteSource { mid: "0".into(), ssrcs: vec![10, 11], groups: vec![SsrcGroup { semantics: "FID".into(), sources: vec![10, 11] }], stream: "p1".into() }];
        let a = build_answer(&offer, &s, &remote).unwrap();
        assert!(a.contains("m=video 9 UDP/TLS/RTP/SAVPF 100 101 104 105"));
        assert!(a.contains("a=fmtp:101 apt=100"));
        assert!(a.contains("a=rtcp-fb:100 nack pli"));
        assert!(a.contains("a=ssrc-group:FID 10 11"));
        assert!(a.contains("a=sendonly"));
        assert!(a.contains("a=extmap:13 urn:3gpp:video-orientation"));
    }

    #[test]
    fn broadcasts_are_not_answered() {
        let s = server_params(r#"{"stream":true}"#).unwrap();
        assert!(build_answer(OFFER, &s, &[]).is_err());
    }

    #[test]
    fn constraints_message() {
        let v: Value = serde_json::from_str(&video_constraints(&[("ep1".into(), 720), ("ep2".into(), 180)])).unwrap();
        assert_eq!(v["colibriClass"], "ReceiverVideoConstraints");
        assert_eq!(v["onStageEndpoints"], serde_json::json!(["ep1"]));
        assert_eq!(v["constraints"]["ep2"]["maxHeight"], 180);
        assert_eq!(v["defaultConstraints"]["maxHeight"], 0);
    }

    #[test]
    fn garbage_is_refused() {
        assert!(local_params("hello").is_err());
        assert!(munge_offer("", None).is_err());
        assert!(local_params("v=0\r\nm=audio 9 RTP/AVP 0\r\n").is_err());
    }
}
