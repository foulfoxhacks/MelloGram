//! Voice and video calls, group calls (video chats) and live streams.
//!
//! MelloGram does not ship Telegram's native call library. Media runs on the
//! WebRTC stack already inside the app's webview (WebView2, Android System
//! WebView, WebKitGTK), the way browser clients do it. This module does
//! everything that must not live in the webview or that needs MTProto:
//!
//! * one-to-one calls: the DH key exchange ([`dh`]), the key fingerprint and
//!   emoji ([`emoji`]), the call state machine driven by `updatePhoneCall`,
//!   and the encrypted, acknowledged signaling channel ([`signaling`]) that
//!   carries SDP offers/answers and ICE candidates as JSON (the "10.0.0" call
//!   protocol, plain WebRTC). The call key never reaches the webview.
//! * group calls: create/join/leave, participants, mute/volume/raise hand,
//!   recording, titles, screen sharing (presentation), RTMP URLs, invite links,
//!   and the SDP <-> join-JSON translation ([`sdp`]).

pub mod dh;
pub mod emoji;
pub mod sdp;
pub mod signaling;

use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Instant;

use grammers_client::tl;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::actions::{bad, peer_chat_id};
use crate::{Result, Telegram, TgEvent};

use dh::{DhParams, KEY_LEN};
use signaling::SignalingChannel;

/// The call protocol versions MelloGram speaks: "10.0.0" is plain WebRTC
/// (SDP + ICE as JSON) over the acknowledged signaling framing; it is the only
/// one a browser WebRTC stack can talk to official apps with.
pub const LIBRARY_VERSIONS: [&str; 1] = ["10.0.0"];
const MIN_LAYER: i32 = 65;
const MAX_LAYER: i32 = 92;
/// An unanswered outgoing call is hung up as missed after this long.
pub const RING_TIMEOUT_SECS: u64 = 90;

fn protocol() -> tl::enums::PhoneCallProtocol {
    tl::types::PhoneCallProtocol { udp_p2p: true, udp_reflector: true, min_layer: MIN_LAYER, max_layer: MAX_LAYER, library_versions: LIBRARY_VERSIONS.iter().map(|s| (*s).to_owned()).collect() }.into()
}

/// The version both sides can use, from the protocol in `phoneCall`. An
/// empty list (older servers) means ours.
pub fn negotiated_version(versions: &[String]) -> Option<&'static str> {
    if versions.is_empty() {
        return Some(LIBRARY_VERSIONS[0]);
    }
    LIBRARY_VERSIONS.iter().copied().find(|v| versions.iter().any(|x| x == v))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// A STUN/TURN server for `RTCPeerConnection`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct IceServer {
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

/// WebRTC-usable servers from `phoneCall.connections`. Telegram's own relays
/// (`phoneConnection`, a custom protocol) are not reachable from a webview.
pub fn ice_servers(connections: &[tl::enums::PhoneConnection]) -> Vec<IceServer> {
    let mut out: Vec<IceServer> = Vec::new();
    for c in connections {
        let tl::enums::PhoneConnection::Webrtc(w) = c else { continue };
        let mut urls = Vec::new();
        let host_ok = |h: &str| !h.is_empty() && h.len() <= 64 && h.bytes().all(|b| b.is_ascii_alphanumeric() || b".:-".contains(&b));
        for (scheme, on) in [("turn", w.turn), ("stun", w.stun)] {
            if !on {
                continue;
            }
            if host_ok(&w.ip) {
                urls.push(format!("{scheme}:{}:{}", w.ip, w.port));
            }
            if host_ok(&w.ipv6) {
                urls.push(format!("{scheme}:[{}]:{}", w.ipv6, w.port));
            }
        }
        if urls.is_empty() {
            continue;
        }
        let turn = w.turn;
        out.push(IceServer { urls, username: turn.then(|| w.username.clone()), credential: turn.then(|| w.password.clone()) });
    }
    out
}

/// Why a call ended, as the UI shows it.
pub fn reason_name(r: Option<&tl::enums::PhoneCallDiscardReason>) -> &'static str {
    use tl::enums::PhoneCallDiscardReason as R;
    match r {
        Some(R::Missed) => "missed",
        Some(R::Disconnect) => "disconnect",
        Some(R::Hangup) => "hangup",
        Some(R::Busy) => "busy",
        Some(R::MigrateConferenceCall(_)) => "conference",
        None => "hangup",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiscardReason {
    Hangup,
    Busy,
    Missed,
    Disconnect,
}

impl DiscardReason {
    fn tl(self) -> tl::enums::PhoneCallDiscardReason {
        use tl::enums::PhoneCallDiscardReason as R;
        match self {
            Self::Hangup => R::Hangup,
            Self::Busy => R::Busy,
            Self::Missed => R::Missed,
            Self::Disconnect => R::Disconnect,
        }
    }
}

// ---- events --------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct GroupCallInfo {
    pub id: String,
    pub access_hash: String,
    pub chat_id: Option<i64>,
    pub title: Option<String>,
    pub participants_count: i32,
    pub join_muted: bool,
    pub can_change_join_muted: bool,
    pub can_start_video: bool,
    pub rtmp_stream: bool,
    pub record_start_date: Option<i32>,
    pub record_video_active: bool,
    pub schedule_date: Option<i32>,
    pub schedule_start_subscribed: bool,
    pub unmuted_video_limit: i32,
    pub creator: bool,
    pub conference: bool,
    pub listeners_hidden: bool,
    pub invite_link: Option<String>,
    pub version: i32,
    /// Ended; `duration` says for how long it ran.
    pub discarded: bool,
    pub duration: Option<i32>,
}

fn group_call_info(c: &tl::enums::GroupCall, chat_id: Option<i64>) -> GroupCallInfo {
    match c {
        tl::enums::GroupCall::Call(c) => GroupCallInfo {
            id: c.id.to_string(),
            access_hash: c.access_hash.to_string(),
            chat_id,
            title: c.title.clone(),
            participants_count: c.participants_count,
            join_muted: c.join_muted,
            can_change_join_muted: c.can_change_join_muted,
            can_start_video: c.can_start_video,
            rtmp_stream: c.rtmp_stream,
            record_start_date: c.record_start_date,
            record_video_active: c.record_video_active,
            schedule_date: c.schedule_date,
            schedule_start_subscribed: c.schedule_start_subscribed,
            unmuted_video_limit: c.unmuted_video_limit,
            creator: c.creator,
            conference: c.conference,
            listeners_hidden: c.listeners_hidden,
            invite_link: c.invite_link.clone(),
            version: c.version,
            discarded: false,
            duration: None,
        },
        tl::enums::GroupCall::Discarded(c) => GroupCallInfo {
            id: c.id.to_string(),
            access_hash: c.access_hash.to_string(),
            chat_id,
            title: None,
            participants_count: 0,
            join_muted: false,
            can_change_join_muted: false,
            can_start_video: false,
            rtmp_stream: false,
            record_start_date: None,
            record_video_active: false,
            schedule_date: None,
            schedule_start_subscribed: false,
            unmuted_video_limit: 0,
            creator: false,
            conference: false,
            listeners_hidden: false,
            invite_link: None,
            version: 0,
            discarded: true,
            duration: Some(c.duration),
        },
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ParticipantVideo {
    pub endpoint: String,
    pub groups: Vec<sdp::SsrcGroup>,
    /// Every SSRC of the endpoint, in group order.
    pub ssrcs: Vec<u32>,
    pub paused: bool,
    pub audio_source: Option<u32>,
}

fn participant_video(v: &tl::enums::GroupCallParticipantVideo) -> ParticipantVideo {
    let tl::enums::GroupCallParticipantVideo::Video(v) = v;
    let groups: Vec<sdp::SsrcGroup> = v
        .source_groups
        .iter()
        .map(|tl::enums::GroupCallParticipantVideoSourceGroup::Group(g)| sdp::SsrcGroup { semantics: g.semantics.clone(), sources: g.sources.iter().map(|s| *s as u32).collect() })
        .collect();
    let mut ssrcs: Vec<u32> = Vec::new();
    for s in groups.iter().flat_map(|g| g.sources.iter()) {
        if !ssrcs.contains(s) {
            ssrcs.push(*s);
        }
    }
    ParticipantVideo { endpoint: v.endpoint.clone(), groups, ssrcs, paused: v.paused, audio_source: v.audio_source.map(|s| s as u32) }
}

#[derive(Debug, Clone, Serialize)]
pub struct GroupParticipant {
    pub peer_id: i64,
    pub name: String,
    pub photo: Option<String>,
    pub is_self: bool,
    pub muted: bool,
    pub can_self_unmute: bool,
    pub muted_by_you: bool,
    pub left: bool,
    pub just_joined: bool,
    pub raise_hand: bool,
    /// 1..=20000, 10000 = 100 %.
    pub volume: Option<i32>,
    pub volume_by_admin: bool,
    /// Audio SSRC (unsigned).
    pub source: u32,
    pub about: Option<String>,
    pub date: i32,
    pub active_date: Option<i32>,
    pub video: Option<ParticipantVideo>,
    pub presentation: Option<ParticipantVideo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum CallEvent {
    /// Someone is calling you.
    Incoming { call_id: String, user_id: i64, name: String, photo: Option<String>, video: bool },
    /// Progress of a call: "requesting", "waiting" (sent, not yet delivered),
    /// "ringing" (delivered), "exchanging-keys".
    State { call_id: String, state: &'static str },
    /// Keys agreed: start WebRTC with these settings.
    Ready {
        call_id: String,
        user_id: i64,
        outgoing: bool,
        video: bool,
        emojis: Vec<String>,
        ice_servers: Vec<IceServer>,
        p2p_allowed: bool,
        version: String,
        custom_parameters: Option<String>,
    },
    /// A signaling message (JSON text) from the other side.
    Signaling { call_id: String, data: String },
    Ended { call_id: String, access_hash: String, reason: &'static str, duration: i32, need_rating: bool, need_debug: bool, video: bool },
    Error { call_id: String, message: String },
    GroupCall { call: GroupCallInfo },
    GroupParticipants { call_id: String, participants: Vec<GroupParticipant>, version: i32 },
    GroupConnection { presentation: bool, params: String },
}

// ---- one-to-one call state --------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// Incoming, not answered yet.
    Ringing,
    /// We sent `requestCall`.
    Waiting,
    /// We accepted; waiting for the caller's `g_a`.
    Accepting,
    Ready,
}

struct PhoneCall {
    id: i64,
    access_hash: i64,
    user_id: i64,
    outgoing: bool,
    video: bool,
    stage: Stage,
    secret: Box<[u8; KEY_LEN]>,
    /// Ours when calling; the caller's once revealed when called.
    g_a: Vec<u8>,
    /// The caller's commitment (incoming calls).
    g_a_hash: Vec<u8>,
    channel: Option<SignalingChannel>,
    started: Option<Instant>,
    created: Instant,
    /// Signaling that arrived before the key did.
    early: Vec<Vec<u8>>,
}

impl Drop for PhoneCall {
    fn drop(&mut self) {
        self.secret.fill(0);
    }
}

/// Snapshot of the current one-to-one call for a reloaded UI.
#[derive(Debug, Clone, Serialize)]
pub struct ActiveCall {
    pub call_id: String,
    pub user_id: i64,
    pub outgoing: bool,
    pub video: bool,
    pub stage: &'static str,
    pub seconds: u64,
}

#[derive(Default)]
pub(crate) struct CallManager {
    calls: std::sync::Mutex<HashMap<i64, PhoneCall>>,
    sink: std::sync::Mutex<Option<mpsc::UnboundedSender<TgEvent>>>,
    queue: std::sync::Mutex<Option<mpsc::UnboundedSender<tl::enums::Update>>>,
    dh: tokio::sync::Mutex<Option<DhParams>>,
    names: std::sync::Mutex<HashMap<i64, (String, Option<String>)>>,
}

impl CallManager {
    fn emit(&self, ev: CallEvent) {
        if let Some(tx) = self.sink.lock().unwrap().as_ref() {
            let _ = tx.send(TgEvent::Call { call: ev });
        }
    }
}

/// Updates this module handles.
pub fn is_call_update(u: &tl::enums::Update) -> bool {
    use tl::enums::Update as U;
    matches!(u, U::PhoneCall(_) | U::PhoneCallSignalingData(_) | U::GroupCall(_) | U::GroupCallParticipants(_) | U::GroupCallConnection(_))
}

fn input_call(id: i64, access_hash: i64) -> tl::enums::InputPhoneCall {
    tl::types::InputPhoneCall { id, access_hash }.into()
}

/// A group call as the UI names it.
#[derive(Debug, Clone, Deserialize)]
pub struct GroupRef {
    pub id: String,
    pub access_hash: String,
}

impl GroupRef {
    fn input(&self) -> Result<tl::enums::InputGroupCall> {
        let id = self.id.parse().map_err(|_| bad("invalid group call"))?;
        let access_hash = self.access_hash.parse().map_err(|_| bad("invalid group call"))?;
        Ok(tl::types::InputGroupCall { id, access_hash }.into())
    }
}

fn parse_id(id: &str) -> Result<i64> {
    id.parse().map_err(|_| bad("invalid call id"))
}

fn json_data(s: impl Into<String>) -> tl::enums::DataJson {
    tl::types::DataJson { data: s.into() }.into()
}

fn updates_list(u: &tl::enums::Updates) -> Vec<tl::enums::Update> {
    match u {
        tl::enums::Updates::Updates(u) => u.updates.clone(),
        tl::enums::Updates::Combined(u) => u.updates.clone(),
        tl::enums::Updates::UpdateShort(u) => vec![u.update.clone()],
        _ => Vec::new(),
    }
}

fn updates_people(u: &tl::enums::Updates) -> (Vec<tl::enums::User>, Vec<tl::enums::Chat>) {
    match u {
        tl::enums::Updates::Updates(u) => (u.users.clone(), u.chats.clone()),
        tl::enums::Updates::Combined(u) => (u.users.clone(), u.chats.clone()),
        _ => (Vec::new(), Vec::new()),
    }
}

/// The connection parameters in a join's `Updates`.
pub fn connection_params(u: &tl::enums::Updates, presentation: bool) -> Option<String> {
    updates_list(u).into_iter().find_map(|u| match u {
        tl::enums::Update::GroupCallConnection(c) if c.presentation == presentation => {
            let tl::enums::DataJson::Json(d) = c.params;
            Some(d.data)
        }
        _ => None,
    })
}

/// A call-log entry from your message history.
#[derive(Debug, Clone, Serialize)]
pub struct CallLogEntry {
    pub chat_id: i64,
    pub message_id: i32,
    pub date: i64,
    pub outgoing: bool,
    pub video: bool,
    /// "missed" | "busy" | "hangup" | "disconnect" | "conference" | "group"
    pub reason: &'static str,
    pub duration: Option<i32>,
    pub name: String,
    pub photo: Option<String>,
}

impl Telegram {
    // ---- plumbing ----------------------------------------------------------------

    /// Called from `start_updates`: events go to `tx`; call updates are handled
    /// in order on one task, which also drives signaling resends.
    pub(crate) fn start_calls(self: &Arc<Self>, tx: mpsc::UnboundedSender<TgEvent>) {
        *self.calls.sink.lock().unwrap() = Some(tx);
        let (qtx, mut qrx) = mpsc::unbounded_channel::<tl::enums::Update>();
        *self.calls.queue.lock().unwrap() = Some(qtx);
        // Weak: this task must not keep a replaced client alive.
        let weak: Weak<Self> = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_millis(500));
            loop {
                tokio::select! {
                    u = qrx.recv() => {
                        let (Some(u), Some(tg)) = (u, weak.upgrade()) else { break };
                        tg.on_call_update(u).await;
                    }
                    _ = tick.tick() => {
                        let Some(tg) = weak.upgrade() else { break };
                        tg.calls_tick().await;
                    }
                }
            }
        });
    }

    /// Queues a call update from the update stream.
    pub(crate) fn queue_call_update(&self, u: tl::enums::Update) {
        if let Some(q) = self.calls.queue.lock().unwrap().as_ref() {
            let _ = q.send(u);
        }
    }

    async fn dh_params(&self) -> Result<(DhParams, Vec<u8>)> {
        let mut cached = self.calls.dh.lock().await;
        let version = cached.as_ref().map(|p| p.version).unwrap_or(0);
        let r = self.client.invoke(&tl::functions::messages::GetDhConfig { version, random_length: KEY_LEN as i32 }).await?;
        match r {
            tl::enums::messages::DhConfig::Config(c) => {
                let (g, p, v) = (c.g, c.p.clone(), c.version);
                // The safe-prime test is slow; run it off the async threads, once per version.
                let params = tokio::task::spawn_blocking(move || DhParams::new(g, &p, v, true)).await.map_err(|e| bad(e.to_string()))?.map_err(|e| bad(e.to_string()))?;
                *cached = Some(params.clone());
                Ok((params, c.random))
            }
            tl::enums::messages::DhConfig::NotModified(n) => {
                let params = cached.clone().ok_or_else(|| bad("Telegram did not send the key exchange settings"))?;
                Ok((params, n.random))
            }
        }
    }

    async fn caller_name(&self, user_id: i64, users: &[tl::enums::User]) -> (String, Option<String>) {
        if let Some(p) = self.people(users).into_iter().find(|p| p.id == user_id) {
            return (p.name, p.photo);
        }
        if let Ok(peer) = self.peer_ref(user_id).await {
            if let tl::enums::InputPeer::User(u) = tl::enums::InputPeer::from(peer) {
                let input = tl::enums::InputUser::User(tl::types::InputUser { user_id: u.user_id, access_hash: u.access_hash });
                if let Ok(list) = self.client.invoke(&tl::functions::users::GetUsers { id: vec![input] }).await {
                    if let Some(p) = self.people(&list).into_iter().next() {
                        return (p.name, p.photo);
                    }
                }
            }
        }
        ("Unknown caller".into(), None)
    }

    fn busy(&self) -> bool {
        !self.calls.calls.lock().unwrap().is_empty()
    }

    // ---- one-to-one calls ----------------------------------------------------------

    /// `phone.getCallConfig`: server tuning for calls, as JSON text.
    pub async fn call_config(&self) -> Result<String> {
        let tl::enums::DataJson::Json(d) = self.client.invoke(&tl::functions::phone::GetCallConfig {}).await?;
        Ok(d.data)
    }

    /// Starts a call. Returns the call id; progress arrives as events.
    pub async fn call_request(&self, user_id: i64, video: bool) -> Result<String> {
        if self.busy() {
            return Err(bad("you are already in a call"));
        }
        let user = match tl::enums::InputPeer::from(self.peer_ref(user_id).await?) {
            tl::enums::InputPeer::User(u) => tl::enums::InputUser::User(tl::types::InputUser { user_id: u.user_id, access_hash: u.access_hash }),
            _ => return Err(bad("only people can be called")),
        };
        let (params, random) = self.dh_params().await?;
        let (secret, g_a) = params.new_secret(&random).map_err(|e| bad(e.to_string()))?;
        let mut rid = [0u8; 4];
        let _ = getrandom::fill(&mut rid);
        let tl::enums::phone::PhoneCall::Call(r) = self
            .client
            .invoke(&tl::functions::phone::RequestCall { video, user_id: user, random_id: i32::from_le_bytes(rid) & 0x7fff_ffff, g_a_hash: dh::g_a_hash(&g_a).to_vec(), protocol: protocol() })
            .await?;
        self.remember(&r.users, &[]).await;
        let (id, access_hash) = match &r.phone_call {
            tl::enums::PhoneCall::Waiting(w) => (w.id, w.access_hash),
            tl::enums::PhoneCall::Requested(w) => (w.id, w.access_hash),
            _ => return Err(bad("Telegram did not start the call")),
        };
        self.calls.calls.lock().unwrap().insert(
            id,
            PhoneCall { id, access_hash, user_id, outgoing: true, video, stage: Stage::Waiting, secret: Box::new(secret), g_a: g_a.to_vec(), g_a_hash: Vec::new(), channel: None, started: None, created: Instant::now(), early: Vec::new() },
        );
        self.calls.emit(CallEvent::State { call_id: id.to_string(), state: "waiting" });
        Ok(id.to_string())
    }

    /// Answers an incoming call.
    pub async fn call_accept(&self, call_id: &str) -> Result<()> {
        let id = parse_id(call_id)?;
        let access_hash = {
            let calls = self.calls.calls.lock().unwrap();
            let c = calls.get(&id).filter(|c| c.stage == Stage::Ringing && !c.outgoing).ok_or_else(|| bad("that call is no longer ringing"))?;
            c.access_hash
        };
        let (params, random) = self.dh_params().await?;
        let (secret, g_b) = params.new_secret(&random).map_err(|e| bad(e.to_string()))?;
        if let Some(c) = self.calls.calls.lock().unwrap().get_mut(&id) {
            c.secret = Box::new(secret);
            c.stage = Stage::Accepting;
        }
        self.calls.emit(CallEvent::State { call_id: call_id.to_owned(), state: "exchanging-keys" });
        let r = self.client.invoke(&tl::functions::phone::AcceptCall { peer: input_call(id, access_hash), g_b: g_b.to_vec(), protocol: protocol() }).await;
        match r {
            Ok(tl::enums::phone::PhoneCall::Call(r)) => {
                self.on_phone_call(r.phone_call, &r.users).await;
                Ok(())
            }
            Err(e) => {
                self.calls.calls.lock().unwrap().remove(&id);
                self.calls.emit(CallEvent::Ended { call_id: call_id.to_owned(), access_hash: access_hash.to_string(), reason: "disconnect", duration: 0, need_rating: false, need_debug: false, video: false });
                Err(e.into())
            }
        }
    }

    /// Hangs up, declines or cancels.
    pub async fn call_discard(&self, call_id: &str, reason: DiscardReason) -> Result<()> {
        let id = parse_id(call_id)?;
        let Some(c) = self.calls.calls.lock().unwrap().remove(&id) else { return Ok(()) };
        let duration = c.started.map(|s| s.elapsed().as_secs() as i32).unwrap_or(0);
        let reason = if c.stage == Stage::Ringing && reason == DiscardReason::Hangup { DiscardReason::Busy } else { reason };
        let r = self
            .client
            .invoke(&tl::functions::phone::DiscardCall { video: c.video, peer: input_call(c.id, c.access_hash), duration, reason: reason.tl(), connection_id: 0 })
            .await;
        self.calls.emit(CallEvent::Ended { call_id: call_id.to_owned(), access_hash: c.access_hash.to_string(), reason: match reason { DiscardReason::Missed => "missed", DiscardReason::Busy => "busy", DiscardReason::Disconnect => "disconnect", DiscardReason::Hangup => "hangup" }, duration, need_rating: duration > 0, need_debug: false, video: c.video });
        match r {
            // Already ended on the other side.
            Err(e) if e.is("CALL_ALREADY_DECLINED") || e.is("CALL_ALREADY_ACCEPTED") || e.is("CALL_PEER_INVALID") => Ok(()),
            Err(e) => Err(e.into()),
            Ok(_) => Ok(()),
        }
    }

    /// Sends a signaling message (offer/answer/candidate/media state JSON).
    pub async fn call_send_signaling(&self, call_id: &str, json: &str) -> Result<()> {
        let id = parse_id(call_id)?;
        if json.len() > 64 * 1024 || serde_json::from_str::<serde_json::Value>(json).map(|v| !v.is_object()).unwrap_or(true) {
            return Err(bad("invalid signaling message"));
        }
        let (packet, access_hash) = {
            let mut calls = self.calls.calls.lock().unwrap();
            let c = calls.get_mut(&id).ok_or_else(|| bad("that call has ended"))?;
            let ch = c.channel.as_mut().ok_or_else(|| bad("the call is not connected yet"))?;
            (ch.send(json.as_bytes(), now_ms()).map_err(|e| bad(e.to_string()))?, c.access_hash)
        };
        self.client.invoke(&tl::functions::phone::SendSignalingData { peer: input_call(id, access_hash), data: packet }).await?;
        Ok(())
    }

    pub async fn call_rate(&self, call_id: &str, access_hash: &str, rating: i32, comment: &str) -> Result<()> {
        let id = parse_id(call_id)?;
        let hash = parse_id(access_hash)?;
        let comment: String = comment.chars().take(500).collect();
        self.client
            .invoke(&tl::functions::phone::SetCallRating { user_initiative: true, peer: input_call(id, hash), rating: rating.clamp(1, 5), comment })
            .await?;
        Ok(())
    }

    pub async fn call_save_debug(&self, call_id: &str, access_hash: &str, json: &str) -> Result<()> {
        let id = parse_id(call_id)?;
        let hash = parse_id(access_hash)?;
        if json.len() > 256 * 1024 || serde_json::from_str::<serde_json::Value>(json).is_err() {
            return Err(bad("invalid debug log"));
        }
        self.client.invoke(&tl::functions::phone::SaveCallDebug { peer: input_call(id, hash), debug: json_data(json) }).await?;
        Ok(())
    }

    pub fn active_call(&self) -> Option<ActiveCall> {
        let calls = self.calls.calls.lock().unwrap();
        calls.values().next().map(|c| ActiveCall {
            call_id: c.id.to_string(),
            user_id: c.user_id,
            outgoing: c.outgoing,
            video: c.video,
            stage: match c.stage {
                Stage::Ringing => "ringing",
                Stage::Waiting => "waiting",
                Stage::Accepting => "exchanging-keys",
                Stage::Ready => "ready",
            },
            seconds: c.started.map(|s| s.elapsed().as_secs()).unwrap_or(0),
        })
    }

    /// Your recent calls (`limit` at most 100), newest first.
    pub async fn call_history(&self, limit: usize, offset_id: i32, missed_only: bool) -> Result<Vec<CallLogEntry>> {
        let r = self
            .client
            .invoke(&tl::functions::messages::Search {
                peer: tl::enums::InputPeer::Empty,
                q: String::new(),
                from_id: None,
                saved_peer_id: None,
                saved_reaction: None,
                top_msg_id: None,
                filter: tl::types::InputMessagesFilterPhoneCalls { missed: missed_only }.into(),
                min_date: 0,
                max_date: 0,
                offset_id,
                add_offset: 0,
                limit: limit.clamp(1, 100) as i32,
                max_id: 0,
                min_id: 0,
                hash: 0,
            })
            .await?;
        use tl::enums::messages::Messages as M;
        let (messages, users, chats) = match r {
            M::Messages(m) => (m.messages, m.users, m.chats),
            M::Slice(m) => (m.messages, m.users, m.chats),
            M::ChannelMessages(m) => (m.messages, m.users, m.chats),
            M::NotModified(_) => return Ok(Vec::new()),
        };
        self.remember(&users, &chats).await;
        let people = self.people(&users);
        Ok(messages.iter().filter_map(|m| log_entry(m, &people)).collect())
    }

    /// Deletes your call log (`revoke`: for the other side too).
    pub async fn delete_call_history(&self, revoke: bool) -> Result<()> {
        loop {
            let tl::enums::messages::AffectedFoundMessages::Messages(r) = self.client.invoke(&tl::functions::messages::DeletePhoneCallHistory { revoke }).await?;
            if r.offset <= 0 {
                break;
            }
        }
        Ok(())
    }

    // ---- update handling --------------------------------------------------------------

    async fn on_call_update(&self, u: tl::enums::Update) {
        use tl::enums::Update as U;
        match u {
            U::PhoneCall(u) => self.on_phone_call(u.phone_call, &[]).await,
            U::PhoneCallSignalingData(u) => self.on_signaling(u.phone_call_id, &u.data).await,
            U::GroupCall(u) => {
                let chat_id = u.peer.as_ref().map(peer_chat_id);
                self.calls.emit(CallEvent::GroupCall { call: group_call_info(&u.call, chat_id) });
            }
            U::GroupCallParticipants(u) => {
                let tl::enums::InputGroupCall::Call(c) = &u.call else { return };
                let participants = self.participants_of(&u.participants, &[], &[]).await;
                self.calls.emit(CallEvent::GroupParticipants { call_id: c.id.to_string(), participants, version: u.version });
            }
            U::GroupCallConnection(c) => {
                let tl::enums::DataJson::Json(d) = c.params;
                self.calls.emit(CallEvent::GroupConnection { presentation: c.presentation, params: d.data });
            }
            _ => {}
        }
    }

    async fn on_phone_call(&self, call: tl::enums::PhoneCall, users: &[tl::enums::User]) {
        use tl::enums::PhoneCall as P;
        match call {
            P::Requested(r) => {
                let known = self.calls.calls.lock().unwrap().contains_key(&r.id);
                if known {
                    return;
                }
                if self.busy() {
                    // One call at a time, as the official apps do.
                    let _ = self
                        .client
                        .invoke(&tl::functions::phone::DiscardCall { video: r.video, peer: input_call(r.id, r.access_hash), duration: 0, reason: tl::enums::PhoneCallDiscardReason::Busy, connection_id: 0 })
                        .await;
                    return;
                }
                if negotiated_version(match &r.protocol {
                    tl::enums::PhoneCallProtocol::Protocol(p) => &p.library_versions,
                })
                .is_none()
                {
                    tracing::warn!("incoming call with no compatible protocol version");
                }
                self.calls.calls.lock().unwrap().insert(
                    r.id,
                    PhoneCall { id: r.id, access_hash: r.access_hash, user_id: r.admin_id, outgoing: false, video: r.video, stage: Stage::Ringing, secret: Box::new([0; KEY_LEN]), g_a: Vec::new(), g_a_hash: r.g_a_hash.clone(), channel: None, started: None, created: Instant::now(), early: Vec::new() },
                );
                let _ = self.client.invoke(&tl::functions::phone::ReceivedCall { peer: input_call(r.id, r.access_hash) }).await;
                let (name, photo) = self.caller_name(r.admin_id, users).await;
                self.calls.emit(CallEvent::Incoming { call_id: r.id.to_string(), user_id: r.admin_id, name, photo, video: r.video });
            }
            P::Waiting(w) => {
                if w.receive_date.is_some() && self.calls.calls.lock().unwrap().get(&w.id).is_some_and(|c| c.outgoing) {
                    self.calls.emit(CallEvent::State { call_id: w.id.to_string(), state: "ringing" });
                }
            }
            P::Accepted(a) => self.on_accepted(a).await,
            P::Call(c) => self.on_established(c).await,
            P::Discarded(d) => {
                let removed = self.calls.calls.lock().unwrap().remove(&d.id);
                if let Some(c) = removed {
                    self.calls.emit(CallEvent::Ended {
                        call_id: d.id.to_string(),
                        access_hash: c.access_hash.to_string(),
                        reason: reason_name(d.reason.as_ref()),
                        duration: d.duration.unwrap_or(0),
                        need_rating: d.need_rating,
                        need_debug: d.need_debug,
                        video: d.video,
                    });
                }
            }
            P::Empty(e) => {
                if let Some(c) = self.calls.calls.lock().unwrap().remove(&e.id) {
                    self.calls.emit(CallEvent::Ended { call_id: e.id.to_string(), access_hash: c.access_hash.to_string(), reason: "disconnect", duration: 0, need_rating: false, need_debug: false, video: c.video });
                }
            }
        }
    }

    /// Caller: the callee answered with `g_b`; finish the key and confirm.
    async fn on_accepted(&self, a: tl::types::PhoneCallAccepted) {
        let state = {
            let calls = self.calls.calls.lock().unwrap();
            calls.get(&a.id).filter(|c| c.outgoing && c.stage == Stage::Waiting).map(|c| (c.access_hash, c.g_a.clone(), *c.secret))
        };
        let Some((access_hash, g_a, secret)) = state else { return };
        let fail = |msg: String| {
            self.calls.emit(CallEvent::Error { call_id: a.id.to_string(), message: msg });
        };
        let params = match self.calls.dh.lock().await.clone() {
            Some(p) => p,
            None => return fail("the key exchange settings were lost".into()),
        };
        let key = match params.shared_key(&a.g_b, &secret) {
            Ok(k) => k,
            Err(e) => {
                fail(e.to_string());
                let _ = self.call_discard(&a.id.to_string(), DiscardReason::Disconnect).await;
                return;
            }
        };
        let fingerprint = dh::key_fingerprint(&key);
        self.calls.emit(CallEvent::State { call_id: a.id.to_string(), state: "exchanging-keys" });
        let r = self.client.invoke(&tl::functions::phone::ConfirmCall { peer: input_call(a.id, access_hash), g_a, key_fingerprint: fingerprint, protocol: protocol() }).await;
        match r {
            Ok(tl::enums::phone::PhoneCall::Call(r)) => {
                if let tl::enums::PhoneCall::Call(c) = r.phone_call {
                    self.finish_ready(c, key);
                } else {
                    Box::pin(self.on_phone_call(r.phone_call, &r.users)).await;
                }
            }
            Err(e) => {
                fail(crate::describe_invocation(&e));
                if let Some(c) = self.calls.calls.lock().unwrap().remove(&a.id) {
                    self.calls.emit(CallEvent::Ended { call_id: a.id.to_string(), access_hash: c.access_hash.to_string(), reason: "disconnect", duration: 0, need_rating: false, need_debug: false, video: c.video });
                }
            }
        }
    }

    /// `phoneCall`: for the callee this reveals `g_a`; for the caller it
    /// arrives after `confirmCall` (handled there).
    async fn on_established(&self, c: tl::types::PhoneCall) {
        let pending = {
            let calls = self.calls.calls.lock().unwrap();
            calls.get(&c.id).map(|x| (x.outgoing, x.stage, x.g_a_hash.clone(), *x.secret))
        };
        match pending {
            Some((false, Stage::Accepting, hash, secret)) => {
                let params = self.calls.dh.lock().await.clone();
                let result = params.ok_or(dh::DhError::BadPrime).and_then(|p| dh::finish_callee(&p, &c.g_a_or_b, &hash, &secret, c.key_fingerprint));
                match result {
                    Ok(key) => {
                        if let Some(x) = self.calls.calls.lock().unwrap().get_mut(&c.id) {
                            x.g_a = c.g_a_or_b.clone();
                        }
                        self.finish_ready(c, key);
                    }
                    Err(e) => {
                        self.calls.emit(CallEvent::Error { call_id: c.id.to_string(), message: e.to_string() });
                        if let Some(x) = self.calls.calls.lock().unwrap().remove(&c.id) {
                            self.calls.emit(CallEvent::Ended { call_id: c.id.to_string(), access_hash: x.access_hash.to_string(), reason: "disconnect", duration: 0, need_rating: false, need_debug: false, video: x.video });
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn finish_ready(&self, c: tl::types::PhoneCall, key: [u8; KEY_LEN]) {
        let tl::enums::PhoneCallProtocol::Protocol(proto) = &c.protocol;
        let version = negotiated_version(&proto.library_versions);
        let (ready, early) = {
            let mut calls = self.calls.calls.lock().unwrap();
            let Some(x) = calls.get_mut(&c.id) else { return };
            if x.stage == Stage::Ready {
                return;
            }
            x.stage = Stage::Ready;
            x.video |= c.video;
            x.started = Some(Instant::now());
            let mut ch = SignalingChannel::new(key, x.outgoing);
            let mut early = Vec::new();
            for p in std::mem::take(&mut x.early) {
                early.extend(ch.receive(&p, now_ms()).0);
            }
            x.channel = Some(ch);
            let emojis = emoji::fingerprint(&key, &x.g_a).iter().map(|s| (*s).to_owned()).collect();
            (
                CallEvent::Ready {
                    call_id: c.id.to_string(),
                    user_id: x.user_id,
                    outgoing: x.outgoing,
                    video: x.video,
                    emojis,
                    ice_servers: ice_servers(&c.connections),
                    p2p_allowed: c.p2p_allowed,
                    version: version.unwrap_or(LIBRARY_VERSIONS[0]).to_owned(),
                    custom_parameters: c.custom_parameters.as_ref().map(|tl::enums::DataJson::Json(d)| d.data.clone()),
                },
                early,
            )
        };
        if version.is_none() {
            self.calls.emit(CallEvent::Error { call_id: c.id.to_string(), message: "The other app did not offer a call version MelloGram supports; the call may not connect.".into() });
        }
        self.calls.emit(ready);
        for m in early {
            if let Ok(data) = String::from_utf8(m) {
                self.calls.emit(CallEvent::Signaling { call_id: c.id.to_string(), data });
            }
        }
    }

    async fn on_signaling(&self, call_id: i64, data: &[u8]) {
        let (messages, reply) = {
            let mut calls = self.calls.calls.lock().unwrap();
            let Some(c) = calls.get_mut(&call_id) else { return };
            match c.channel.as_mut() {
                Some(ch) => {
                    let (msgs, now) = ch.receive(data, now_ms());
                    let reply = if now { ch.service(now_ms()).map(|p| (p, c.access_hash)) } else { None };
                    (msgs, reply)
                }
                None => {
                    if c.early.len() < 64 {
                        c.early.push(data.to_vec());
                    }
                    return;
                }
            }
        };
        if let Some((packet, hash)) = reply {
            let _ = self.client.invoke(&tl::functions::phone::SendSignalingData { peer: input_call(call_id, hash), data: packet }).await;
        }
        for m in messages {
            match String::from_utf8(m) {
                Ok(data) => self.calls.emit(CallEvent::Signaling { call_id: call_id.to_string(), data }),
                Err(_) => tracing::debug!("signaling message that is not text"),
            }
        }
    }

    /// Resends unacknowledged signaling, sends owed acks, and gives up on
    /// outgoing calls nobody answered.
    async fn calls_tick(&self) {
        let now = now_ms();
        let mut packets = Vec::new();
        let mut expired = Vec::new();
        {
            let mut calls = self.calls.calls.lock().unwrap();
            for c in calls.values_mut() {
                if c.outgoing && c.stage == Stage::Waiting && c.created.elapsed().as_secs() >= RING_TIMEOUT_SECS {
                    expired.push(c.id);
                }
                if let Some(ch) = c.channel.as_mut() {
                    if ch.service_due(now) {
                        if let Some(p) = ch.service(now) {
                            packets.push((c.id, c.access_hash, p));
                        }
                    }
                }
            }
        }
        for (id, hash, data) in packets {
            let _ = self.client.invoke(&tl::functions::phone::SendSignalingData { peer: input_call(id, hash), data }).await;
        }
        for id in expired {
            let _ = self.call_discard(&id.to_string(), DiscardReason::Missed).await;
        }
    }

    // ---- group calls ------------------------------------------------------------------

    async fn chat_group_call(&self, chat_id: i64) -> Result<Option<tl::enums::InputGroupCall>> {
        let peer = tl::enums::InputPeer::from(self.peer_ref(chat_id).await?);
        let full = match peer {
            tl::enums::InputPeer::Chat(c) => self.client.invoke(&tl::functions::messages::GetFullChat { chat_id: c.chat_id }).await?,
            tl::enums::InputPeer::Channel(c) => self.client.invoke(&tl::functions::channels::GetFullChannel { channel: tl::types::InputChannel { channel_id: c.channel_id, access_hash: c.access_hash }.into() }).await?,
            _ => return Err(bad("video chats live in groups and channels")),
        };
        let tl::enums::messages::ChatFull::Full(full) = full;
        Ok(match full.full_chat {
            tl::enums::ChatFull::Full(c) => c.call,
            tl::enums::ChatFull::ChannelFull(c) => c.call,
            _ => None,
        })
    }

    /// The video chat / live stream running in a group or channel, if any.
    pub async fn group_call_of_chat(&self, chat_id: i64) -> Result<Option<GroupCallInfo>> {
        let Some(call) = self.chat_group_call(chat_id).await? else { return Ok(None) };
        let tl::enums::phone::GroupCall::Call(r) = self.client.invoke(&tl::functions::phone::GetGroupCall { call, limit: 1 }).await?;
        self.remember(&r.users, &r.chats).await;
        Ok(Some(group_call_info(&r.call, Some(chat_id))).filter(|c| !c.discarded))
    }

    pub async fn group_call_create(&self, chat_id: i64, title: Option<String>, rtmp: bool, schedule_date: Option<i32>) -> Result<GroupCallInfo> {
        let peer = self.peer_ref(chat_id).await?;
        let mut rid = [0u8; 4];
        let _ = getrandom::fill(&mut rid);
        let title = title.map(|t| t.trim().chars().take(64).collect::<String>()).filter(|t| !t.is_empty());
        let u = self.apply(&tl::functions::phone::CreateGroupCall { rtmp_stream: rtmp, peer: peer.into(), random_id: i32::from_le_bytes(rid), title, schedule_date }).await?;
        updates_list(&u)
            .into_iter()
            .find_map(|u| match u {
                tl::enums::Update::GroupCall(g) => Some(group_call_info(&g.call, Some(chat_id))),
                _ => None,
            })
            .ok_or_else(|| bad("Telegram did not start the video chat"))
    }

    pub async fn group_call_info(&self, call: &GroupRef) -> Result<(GroupCallInfo, Vec<GroupParticipant>, String)> {
        let tl::enums::phone::GroupCall::Call(r) = self.client.invoke(&tl::functions::phone::GetGroupCall { call: call.input()?, limit: 100 }).await?;
        self.remember(&r.users, &r.chats).await;
        let participants = self.participants_of(&r.participants, &r.users, &r.chats).await;
        Ok((group_call_info(&r.call, None), participants, r.participants_next_offset))
    }

    /// Joins with the `params` JSON from [`sdp::join_payload`]. Returns the
    /// server's connection JSON.
    pub async fn group_call_join(&self, call: &GroupRef, params: &str, muted: bool, video_stopped: bool, join_as: Option<i64>, invite_hash: Option<String>) -> Result<String> {
        let join_as = match join_as {
            Some(id) => self.peer_ref(id).await?.into(),
            None => tl::enums::InputPeer::PeerSelf,
        };
        let u = self
            .apply(&tl::functions::phone::JoinGroupCall {
                muted,
                video_stopped,
                call: call.input()?,
                join_as,
                invite_hash: invite_hash.filter(|h| !h.is_empty() && h.len() < 128),
                public_key: None,
                block: None,
                params: json_data(params),
            })
            .await?;
        self.emit_group_updates(&u).await;
        connection_params(&u, false).ok_or_else(|| bad("Telegram did not send the connection parameters"))
    }

    async fn emit_group_updates(&self, u: &tl::enums::Updates) {
        let (users, chats) = updates_people(u);
        for x in updates_list(u) {
            match x {
                tl::enums::Update::GroupCall(g) => self.calls.emit(CallEvent::GroupCall { call: group_call_info(&g.call, g.peer.as_ref().map(peer_chat_id)) }),
                tl::enums::Update::GroupCallParticipants(p) => {
                    let tl::enums::InputGroupCall::Call(c) = &p.call else { continue };
                    let participants = self.participants_of(&p.participants, &users, &chats).await;
                    self.calls.emit(CallEvent::GroupParticipants { call_id: c.id.to_string(), participants, version: p.version });
                }
                _ => {}
            }
        }
    }

    pub async fn group_call_leave(&self, call: &GroupRef, source: u32) -> Result<()> {
        let u = self.apply(&tl::functions::phone::LeaveGroupCall { call: call.input()?, source: source as i32 }).await?;
        self.emit_group_updates(&u).await;
        Ok(())
    }

    /// Ends the video chat for everyone (admins).
    pub async fn group_call_discard(&self, call: &GroupRef) -> Result<()> {
        let u = self.apply(&tl::functions::phone::DiscardGroupCall { call: call.input()? }).await?;
        self.emit_group_updates(&u).await;
        Ok(())
    }

    pub async fn group_call_participants(&self, call: &GroupRef, offset: &str, limit: usize) -> Result<(Vec<GroupParticipant>, String, i32)> {
        let tl::enums::phone::GroupParticipants::Participants(r) = self
            .client
            .invoke(&tl::functions::phone::GetGroupParticipants { call: call.input()?, ids: Vec::new(), sources: Vec::new(), offset: offset.to_owned(), limit: limit.clamp(1, 500) as i32 })
            .await?;
        self.remember(&r.users, &r.chats).await;
        Ok((self.participants_of(&r.participants, &r.users, &r.chats).await, r.next_offset, r.version))
    }

    /// Mute (others: admins; yourself: always), per-listener volume, raise hand, video pause.
    #[allow(clippy::too_many_arguments)]
    pub async fn group_call_edit_participant(&self, call: &GroupRef, peer_id: Option<i64>, muted: Option<bool>, volume: Option<i32>, raise_hand: Option<bool>, video_stopped: Option<bool>, video_paused: Option<bool>, presentation_paused: Option<bool>) -> Result<()> {
        let participant = match peer_id {
            Some(id) => self.peer_ref(id).await?.into(),
            None => tl::enums::InputPeer::PeerSelf,
        };
        let u = self
            .apply(&tl::functions::phone::EditGroupCallParticipant {
                call: call.input()?,
                participant,
                muted,
                volume: volume.map(|v| v.clamp(1, 20000)),
                raise_hand,
                video_stopped,
                video_paused,
                presentation_paused,
            })
            .await?;
        self.emit_group_updates(&u).await;
        Ok(())
    }

    pub async fn group_call_record(&self, call: &GroupRef, start: bool, video: bool, title: Option<String>, portrait: bool) -> Result<()> {
        let u = self
            .apply(&tl::functions::phone::ToggleGroupCallRecord {
                start,
                video: start && video,
                call: call.input()?,
                title: title.map(|t| t.chars().take(64).collect()).filter(|t: &String| !t.is_empty()),
                video_portrait: (start && video).then_some(portrait),
            })
            .await?;
        self.emit_group_updates(&u).await;
        Ok(())
    }

    pub async fn group_call_set_title(&self, call: &GroupRef, title: &str) -> Result<()> {
        let u = self.apply(&tl::functions::phone::EditGroupCallTitle { call: call.input()?, title: title.trim().chars().take(64).collect() }).await?;
        self.emit_group_updates(&u).await;
        Ok(())
    }

    pub async fn group_call_settings(&self, call: &GroupRef, join_muted: Option<bool>, reset_invite: bool) -> Result<()> {
        let u = self
            .apply(&tl::functions::phone::ToggleGroupCallSettings {
                reset_invite_hash: reset_invite,
                call: call.input()?,
                join_muted,
                messages_enabled: None,
                send_paid_messages_stars: None,
            })
            .await?;
        self.emit_group_updates(&u).await;
        Ok(())
    }

    pub async fn group_call_invite_link(&self, call: &GroupRef, can_self_unmute: bool) -> Result<String> {
        let tl::enums::phone::ExportedGroupCallInvite::Invite(r) = self.client.invoke(&tl::functions::phone::ExportGroupCallInvite { can_self_unmute, call: call.input()? }).await?;
        Ok(r.link)
    }

    pub async fn group_call_invite(&self, call: &GroupRef, user_ids: &[i64]) -> Result<()> {
        let mut users = Vec::new();
        for id in user_ids.iter().take(50) {
            if let tl::enums::InputPeer::User(u) = tl::enums::InputPeer::from(self.peer_ref(*id).await?) {
                users.push(tl::enums::InputUser::User(tl::types::InputUser { user_id: u.user_id, access_hash: u.access_hash }));
            }
        }
        if users.is_empty() {
            return Err(bad("pick people to invite"));
        }
        self.apply(&tl::functions::phone::InviteToGroupCall { call: call.input()?, users }).await?;
        Ok(())
    }

    pub async fn group_call_start_scheduled(&self, call: &GroupRef) -> Result<()> {
        let u = self.apply(&tl::functions::phone::StartScheduledGroupCall { call: call.input()? }).await?;
        self.emit_group_updates(&u).await;
        Ok(())
    }

    pub async fn group_call_subscribe(&self, call: &GroupRef, subscribed: bool) -> Result<()> {
        self.apply(&tl::functions::phone::ToggleGroupCallStartSubscription { call: call.input()?, subscribed: subscribed }).await?;
        Ok(())
    }

    /// Screen sharing: a second connection that only sends video.
    pub async fn group_call_join_presentation(&self, call: &GroupRef, params: &str) -> Result<String> {
        let u = self.apply(&tl::functions::phone::JoinGroupCallPresentation { call: call.input()?, params: json_data(params) }).await?;
        connection_params(&u, true).ok_or_else(|| bad("Telegram did not send the screen sharing parameters"))
    }

    pub async fn group_call_leave_presentation(&self, call: &GroupRef) -> Result<()> {
        self.apply(&tl::functions::phone::LeaveGroupCallPresentation { call: call.input()? }).await?;
        Ok(())
    }

    /// Which of `sources` the server still has in the call (to detect a
    /// silent drop and rejoin).
    pub async fn group_call_check(&self, call: &GroupRef, sources: &[u32]) -> Result<Vec<u32>> {
        let r = self.client.invoke(&tl::functions::phone::CheckGroupCall { call: call.input()?, sources: sources.iter().map(|s| *s as i32).collect() }).await?;
        Ok(r.into_iter().map(|s| s as u32).collect())
    }

    /// The RTMP server URL and stream key for streaming into a channel or
    /// group from OBS and similar (admins). `revoke` makes a new key.
    pub async fn group_call_rtmp_url(&self, chat_id: i64, revoke: bool) -> Result<(String, String)> {
        let peer = self.peer_ref(chat_id).await?;
        let tl::enums::phone::GroupCallStreamRtmpUrl::Url(r) = self
            .client
            .invoke(&tl::functions::phone::GetGroupCallStreamRtmpUrl { live_story: false, peer: peer.into(), revoke: revoke })
            .await?;
        Ok((r.url, r.key))
    }

    /// Accounts you can join a video chat as (yourself, channels you own).
    pub async fn group_call_join_as(&self, chat_id: i64) -> Result<Vec<crate::features::Person>> {
        let peer = self.peer_ref(chat_id).await?;
        let tl::enums::phone::JoinAsPeers::Peers(r) = self.client.invoke(&tl::functions::phone::GetGroupCallJoinAs { peer: peer.into() }).await?;
        self.remember(&r.users, &r.chats).await;
        let mut people = self.people(&r.users);
        people.extend(r.chats.iter().filter_map(|c| self.person_from_chat(c)));
        let order: Vec<i64> = r.peers.iter().map(peer_chat_id).collect();
        people.retain(|p| order.contains(&p.id));
        people.sort_by_key(|p| order.iter().position(|x| *x == p.id));
        Ok(people)
    }

    async fn participants_of(&self, list: &[tl::enums::GroupCallParticipant], users: &[tl::enums::User], chats: &[tl::enums::Chat]) -> Vec<GroupParticipant> {
        {
            let mut names = self.calls.names.lock().unwrap();
            for p in self.people(users).into_iter().chain(chats.iter().filter_map(|c| self.person_from_chat(c))) {
                names.insert(p.id, (p.name, p.photo));
            }
            if names.len() > 5000 {
                names.clear();
            }
        }
        let mut out = Vec::with_capacity(list.len());
        for tl::enums::GroupCallParticipant::Participant(p) in list {
            let peer_id = peer_chat_id(&p.peer);
            let known = self.calls.names.lock().unwrap().get(&peer_id).cloned();
            let (name, photo) = match known {
                Some(n) => n,
                None => {
                    let n = self.lookup_name(peer_id).await;
                    self.calls.names.lock().unwrap().insert(peer_id, n.clone());
                    n
                }
            };
            out.push(GroupParticipant {
                peer_id,
                name,
                photo,
                is_self: p.is_self,
                muted: p.muted,
                can_self_unmute: p.can_self_unmute,
                muted_by_you: p.muted_by_you,
                left: p.left,
                just_joined: p.just_joined,
                raise_hand: p.raise_hand_rating.is_some(),
                volume: p.volume,
                volume_by_admin: p.volume_by_admin,
                source: p.source as u32,
                about: p.about.clone(),
                date: p.date,
                active_date: p.active_date,
                video: p.video.as_ref().map(participant_video),
                presentation: p.presentation.as_ref().map(participant_video),
            });
        }
        out
    }

    async fn lookup_name(&self, peer_id: i64) -> (String, Option<String>) {
        if peer_id > 0 {
            return self.caller_name(peer_id, &[]).await;
        }
        ("Member".into(), None)
    }
}

fn log_entry(m: &tl::enums::Message, people: &[crate::features::Person]) -> Option<CallLogEntry> {
    let tl::enums::Message::Service(m) = m else { return None };
    let chat_id = peer_chat_id(&m.peer_id);
    let (video, reason, duration) = match &m.action {
        tl::enums::MessageAction::PhoneCall(a) => (a.video, reason_name(a.reason.as_ref()), a.duration),
        tl::enums::MessageAction::GroupCall(a) => (false, "group", a.duration),
        _ => return None,
    };
    let person = people.iter().find(|p| p.id == chat_id);
    Some(CallLogEntry {
        chat_id,
        message_id: m.id,
        date: i64::from(m.date),
        outgoing: m.out,
        video,
        reason,
        duration,
        name: person.map(|p| p.name.clone()).unwrap_or_else(|| "Unknown".into()),
        photo: person.and_then(|p| p.photo.clone()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_negotiation() {
        assert_eq!(negotiated_version(&[]), Some("10.0.0"));
        assert_eq!(negotiated_version(&["13.0.0".into(), "10.0.0".into()]), Some("10.0.0"));
        assert_eq!(negotiated_version(&["13.0.0".into()]), None);
    }

    #[test]
    fn protocol_advertises_webrtc_versions() {
        let tl::enums::PhoneCallProtocol::Protocol(p) = protocol();
        assert!(p.udp_p2p && p.udp_reflector);
        assert_eq!(p.library_versions, vec!["10.0.0".to_owned()]);
        assert_eq!((p.min_layer, p.max_layer), (65, 92));
    }

    #[test]
    fn ice_servers_skip_reflectors_and_bad_hosts() {
        let list = vec![
            tl::types::PhoneConnection { tcp: false, id: 1, ip: "1.2.3.4".into(), ipv6: String::new(), port: 500, peer_tag: vec![0; 16] }.into(),
            tl::types::PhoneConnectionWebrtc { turn: true, stun: false, id: 2, ip: "5.6.7.8".into(), ipv6: "2001:db8::1".into(), port: 3478, username: "u".into(), password: "p".into() }.into(),
            tl::types::PhoneConnectionWebrtc { turn: false, stun: true, id: 3, ip: "9.9.9.9".into(), ipv6: String::new(), port: 3478, username: String::new(), password: String::new() }.into(),
            tl::types::PhoneConnectionWebrtc { turn: true, stun: false, id: 4, ip: "bad host?".into(), ipv6: String::new(), port: 1, username: "u".into(), password: "p".into() }.into(),
        ];
        let s = ice_servers(&list);
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].urls, vec!["turn:5.6.7.8:3478".to_owned(), "turn:[2001:db8::1]:3478".to_owned()]);
        assert_eq!(s[0].credential.as_deref(), Some("p"));
        assert_eq!(s[1].urls, vec!["stun:9.9.9.9:3478".to_owned()]);
        assert!(s[1].username.is_none());
    }

    #[test]
    fn group_refs_parse() {
        let r = GroupRef { id: "123".into(), access_hash: "-5".into() };
        assert!(matches!(r.input().unwrap(), tl::enums::InputGroupCall::Call(c) if c.id == 123 && c.access_hash == -5));
        assert!(GroupRef { id: "x".into(), access_hash: "1".into() }.input().is_err());
    }

    #[test]
    fn participant_video_flattens_sources() {
        let v: tl::enums::GroupCallParticipantVideo = tl::types::GroupCallParticipantVideo {
            paused: false,
            endpoint: "ep".into(),
            source_groups: vec![
                tl::types::GroupCallParticipantVideoSourceGroup { semantics: "SIM".into(), sources: vec![1, 2] }.into(),
                tl::types::GroupCallParticipantVideoSourceGroup { semantics: "FID".into(), sources: vec![1, -1] }.into(),
            ],
            audio_source: Some(-2),
        }
        .into();
        let p = participant_video(&v);
        assert_eq!(p.ssrcs, vec![1, 2, u32::MAX]);
        assert_eq!(p.audio_source, Some(u32::MAX - 1));
    }

    #[test]
    fn join_connection_params_are_found_in_updates() {
        let u: tl::enums::Updates = tl::types::Updates {
            updates: vec![tl::types::UpdateGroupCallConnection { presentation: false, params: json_data("{\"transport\":{}}") }.into()],
            users: vec![],
            chats: vec![],
            date: 0,
            seq: 0,
        }
        .into();
        assert_eq!(connection_params(&u, false).as_deref(), Some("{\"transport\":{}}"));
        assert!(connection_params(&u, true).is_none());
    }

    #[test]
    fn call_events_serialize_with_a_kind() {
        let v = serde_json::to_value(CallEvent::State { call_id: "1".into(), state: "ringing" }).unwrap();
        assert_eq!(v, serde_json::json!({"kind":"state","call_id":"1","state":"ringing"}));
    }

    #[test]
    fn reasons() {
        assert_eq!(reason_name(Some(&tl::enums::PhoneCallDiscardReason::Missed)), "missed");
        assert_eq!(reason_name(None), "hangup");
        assert!(matches!(DiscardReason::Busy.tl(), tl::enums::PhoneCallDiscardReason::Busy));
    }
}
