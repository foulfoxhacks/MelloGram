//! Commands for voice/video calls, group calls (video chats), live streams
//! and screen sharing. Media runs on the webview's WebRTC; see
//! `mellogram_telegram::calls` for the protocol side.

use std::sync::Arc;

use mellogram_telegram::calls::{sdp, ActiveCall, CallEvent, CallLogEntry, DiscardReason, GroupCallInfo, GroupParticipant, GroupRef};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Side effects of call events outside the webview: a system notification
/// for an incoming call, so it is noticed while MelloGram is in the tray.
pub fn on_event(state: &AppState, ev: &CallEvent) {
    if let CallEvent::Incoming { name, video, .. } = ev {
        let what = if *video { "Incoming video call" } else { "Incoming call" };
        crate::background::notify_text(state, what, name);
    }
}

#[derive(Serialize)]
pub struct Capabilities {
    platform: &'static str,
    /// Calls go through TURN relays only: a proxy is configured, and the
    /// official apps then hide your IP from the other side the same way.
    relay_only: bool,
    library_versions: Vec<&'static str>,
}

/// What the UI needs to know before starting WebRTC.
#[tauri::command]
pub fn call_capabilities(state: S<'_>) -> Capabilities {
    let proxy = state.store.lock().unwrap().settings.network.proxy_url.is_some();
    // TODO(proxy agent): honour a dedicated `proxy.use_for_calls` setting once
    // it exists; until then any configured proxy means relay-only calls.
    Capabilities {
        platform: if cfg!(target_os = "android") {
            "android"
        } else if cfg!(target_os = "ios") {
            "ios"
        } else if cfg!(target_os = "macos") {
            "macos"
        } else if cfg!(target_os = "linux") {
            "linux"
        } else {
            "windows"
        },
        relay_only: proxy,
        library_versions: mellogram_telegram::calls::LIBRARY_VERSIONS.to_vec(),
    }
}

#[tauri::command]
pub async fn call_config(state: S<'_>) -> R<String> {
    state.telegram().await?.call_config().await.map_err(err)
}

#[tauri::command]
pub async fn call_request(state: S<'_>, user_id: i64, video: bool) -> R<String> {
    let tg = state.telegram().await?;
    let id = tg.call_request(user_id, video).await.map_err(err)?;
    state.traffic.record("out", "telegram", "phone.requestCall", 300, "call");
    Ok(id)
}

#[tauri::command]
pub async fn call_accept(state: S<'_>, call_id: String) -> R<()> {
    state.telegram().await?.call_accept(&call_id).await.map_err(err)
}

#[tauri::command]
pub async fn call_discard(state: S<'_>, call_id: String, reason: Option<DiscardReason>) -> R<()> {
    state.telegram().await?.call_discard(&call_id, reason.unwrap_or(DiscardReason::Hangup)).await.map_err(err)
}

/// Sends one signaling message (JSON) to the other side of a call.
#[tauri::command]
pub async fn call_signal(state: S<'_>, call_id: String, data: String) -> R<()> {
    let tg = state.telegram().await?;
    tg.call_send_signaling(&call_id, &data).await.map_err(err)?;
    state.traffic.record("out", "telegram", "phone.sendSignalingData", data.len() as u64, "call signaling");
    Ok(())
}

#[tauri::command]
pub async fn call_rate(state: S<'_>, call_id: String, access_hash: String, rating: i32, comment: Option<String>) -> R<()> {
    state.telegram().await?.call_rate(&call_id, &access_hash, rating, comment.as_deref().unwrap_or("")).await.map_err(err)
}

#[tauri::command]
pub async fn call_save_debug(state: S<'_>, call_id: String, access_hash: String, data: String) -> R<()> {
    state.telegram().await?.call_save_debug(&call_id, &access_hash, &data).await.map_err(err)
}

#[tauri::command]
pub async fn call_active(state: S<'_>) -> R<Option<ActiveCall>> {
    Ok(state.telegram().await?.active_call())
}

#[tauri::command]
pub async fn call_history(state: S<'_>, limit: Option<usize>, offset_id: Option<i32>, missed: Option<bool>) -> R<Vec<CallLogEntry>> {
    state.telegram().await?.call_history(limit.unwrap_or(50), offset_id.unwrap_or(0), missed.unwrap_or(false)).await.map_err(err)
}

/// Clears the call log (the UI confirms first). `revoke`: for both sides.
#[tauri::command]
pub async fn call_history_delete(state: S<'_>, revoke: bool) -> R<()> {
    state.telegram().await?.delete_call_history(revoke).await.map_err(err)
}

// ---- group calls ----------------------------------------------------------------

#[tauri::command]
pub async fn group_call_for_chat(state: S<'_>, chat_id: i64) -> R<Option<GroupCallInfo>> {
    state.telegram().await?.group_call_of_chat(chat_id).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_create(state: S<'_>, chat_id: i64, title: Option<String>, rtmp: Option<bool>, schedule_date: Option<i32>) -> R<GroupCallInfo> {
    state.telegram().await?.group_call_create(chat_id, title, rtmp.unwrap_or(false), schedule_date).await.map_err(err)
}

#[derive(Serialize)]
pub struct GroupCallFull {
    call: GroupCallInfo,
    participants: Vec<GroupParticipant>,
    next_offset: String,
}

#[tauri::command]
pub async fn group_call_get(state: S<'_>, call: GroupRef) -> R<GroupCallFull> {
    let (call, participants, next_offset) = state.telegram().await?.group_call_info(&call).await.map_err(err)?;
    Ok(GroupCallFull { call, participants, next_offset })
}

#[derive(Deserialize)]
pub struct JoinRequest {
    call: GroupRef,
    /// JSON from `call_sdp_local` (`join_payload`).
    params: String,
    #[serde(default)]
    muted: bool,
    #[serde(default = "yes")]
    video_stopped: bool,
    join_as: Option<i64>,
    invite_hash: Option<String>,
}

fn yes() -> bool {
    true
}

/// Joins; returns the server's connection JSON for `call_sdp_answer`.
#[tauri::command]
pub async fn group_call_join(state: S<'_>, request: JoinRequest) -> R<String> {
    let tg = state.telegram().await?;
    let r = tg.group_call_join(&request.call, &request.params, request.muted, request.video_stopped, request.join_as, request.invite_hash).await.map_err(err)?;
    state.traffic.record("out", "telegram", "phone.joinGroupCall", request.params.len() as u64, "video chat");
    Ok(r)
}

#[tauri::command]
pub async fn group_call_leave(state: S<'_>, call: GroupRef, source: u32) -> R<()> {
    state.telegram().await?.group_call_leave(&call, source).await.map_err(err)
}

/// Ends the video chat for everyone (admins; the UI confirms first).
#[tauri::command]
pub async fn group_call_end(state: S<'_>, call: GroupRef) -> R<()> {
    state.telegram().await?.group_call_discard(&call).await.map_err(err)
}

#[derive(Serialize)]
pub struct ParticipantPage {
    participants: Vec<GroupParticipant>,
    next_offset: String,
    version: i32,
}

#[tauri::command]
pub async fn group_call_participants(state: S<'_>, call: GroupRef, offset: Option<String>, limit: Option<usize>) -> R<ParticipantPage> {
    let (participants, next_offset, version) = state.telegram().await?.group_call_participants(&call, offset.as_deref().unwrap_or(""), limit.unwrap_or(100)).await.map_err(err)?;
    Ok(ParticipantPage { participants, next_offset, version })
}

#[derive(Deserialize)]
pub struct ParticipantEdit {
    call: GroupRef,
    /// None: yourself.
    peer_id: Option<i64>,
    muted: Option<bool>,
    volume: Option<i32>,
    raise_hand: Option<bool>,
    video_stopped: Option<bool>,
    video_paused: Option<bool>,
    presentation_paused: Option<bool>,
}

#[tauri::command]
pub async fn group_call_edit_participant(state: S<'_>, edit: ParticipantEdit) -> R<()> {
    state
        .telegram()
        .await?
        .group_call_edit_participant(&edit.call, edit.peer_id, edit.muted, edit.volume, edit.raise_hand, edit.video_stopped, edit.video_paused, edit.presentation_paused)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn group_call_record(state: S<'_>, call: GroupRef, start: bool, video: Option<bool>, title: Option<String>, portrait: Option<bool>) -> R<()> {
    state.telegram().await?.group_call_record(&call, start, video.unwrap_or(false), title, portrait.unwrap_or(false)).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_set_title(state: S<'_>, call: GroupRef, title: String) -> R<()> {
    state.telegram().await?.group_call_set_title(&call, &title).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_settings(state: S<'_>, call: GroupRef, join_muted: Option<bool>, reset_invite: Option<bool>) -> R<()> {
    state.telegram().await?.group_call_settings(&call, join_muted, reset_invite.unwrap_or(false)).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_invite_link(state: S<'_>, call: GroupRef, can_self_unmute: Option<bool>) -> R<String> {
    state.telegram().await?.group_call_invite_link(&call, can_self_unmute.unwrap_or(false)).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_invite(state: S<'_>, call: GroupRef, user_ids: Vec<i64>) -> R<()> {
    state.telegram().await?.group_call_invite(&call, &user_ids).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_start_scheduled(state: S<'_>, call: GroupRef) -> R<()> {
    state.telegram().await?.group_call_start_scheduled(&call).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_subscribe(state: S<'_>, call: GroupRef, subscribed: bool) -> R<()> {
    state.telegram().await?.group_call_subscribe(&call, subscribed).await.map_err(err)
}

/// Starts screen sharing; returns the server's connection JSON.
#[tauri::command]
pub async fn group_call_present(state: S<'_>, call: GroupRef, params: String) -> R<String> {
    state.telegram().await?.group_call_join_presentation(&call, &params).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_stop_presenting(state: S<'_>, call: GroupRef) -> R<()> {
    state.telegram().await?.group_call_leave_presentation(&call).await.map_err(err)
}

#[tauri::command]
pub async fn group_call_check(state: S<'_>, call: GroupRef, sources: Vec<u32>) -> R<Vec<u32>> {
    state.telegram().await?.group_call_check(&call, &sources).await.map_err(err)
}

#[derive(Serialize)]
pub struct RtmpUrl {
    url: String,
    key: String,
}

#[tauri::command]
pub async fn group_call_rtmp(state: S<'_>, chat_id: i64, revoke: Option<bool>) -> R<RtmpUrl> {
    let (url, key) = state.telegram().await?.group_call_rtmp_url(chat_id, revoke.unwrap_or(false)).await.map_err(err)?;
    Ok(RtmpUrl { url, key })
}

#[tauri::command]
pub async fn group_call_join_as(state: S<'_>, chat_id: i64) -> R<Vec<mellogram_telegram::features::Person>> {
    state.telegram().await?.group_call_join_as(chat_id).await.map_err(err)
}

// ---- SDP translation (pure; no account needed) ------------------------------------------

/// Rewrites a local offer to the server's codec and extension numbering.
/// `server`: connection JSON from a previous join (for video), if any.
#[tauri::command]
pub fn call_sdp_munge(offer: String, server: Option<String>) -> R<String> {
    let video = match server.as_deref() {
        Some(s) => sdp::server_params(s).map_err(err)?.video,
        None => None,
    };
    sdp::munge_offer(&offer, video.as_ref()).map_err(err)
}

#[derive(Serialize)]
pub struct LocalJoin {
    /// `params` for `group_call_join` / `group_call_present`.
    payload: String,
    audio_ssrc: Option<u32>,
    video_ssrcs: Vec<u32>,
}

#[tauri::command]
pub fn call_sdp_local(offer: String) -> R<LocalJoin> {
    let p = sdp::local_params(&offer).map_err(err)?;
    Ok(LocalJoin { payload: sdp::join_payload(&p).map_err(err)?, audio_ssrc: p.audio_ssrc, video_ssrcs: p.video_ssrcs })
}

#[derive(Serialize)]
pub struct Answer {
    sdp: String,
    /// A broadcast: play it as a stream instead.
    stream: bool,
}

/// The remote answer for `setRemoteDescription`.
#[tauri::command]
pub fn call_sdp_answer(offer: String, server: String, remote: Vec<sdp::RemoteSource>) -> R<Answer> {
    let s = sdp::server_params(&server).map_err(err)?;
    if s.stream {
        return Ok(Answer { sdp: String::new(), stream: true });
    }
    Ok(Answer { sdp: sdp::build_answer(&offer, &s, &remote).map_err(err)?, stream: false })
}

/// The data-channel message selecting which videos to receive.
#[tauri::command]
pub fn call_video_constraints(endpoints: Vec<(String, u32)>) -> String {
    sdp::video_constraints(&endpoints)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broadcasts_answer_as_streams() {
        let a = call_sdp_answer("v=0\r\n".into(), r#"{"stream":true}"#.into(), vec![]).unwrap();
        assert!(a.stream && a.sdp.is_empty());
    }

    #[test]
    fn local_join_reports_errors_as_text() {
        assert!(call_sdp_local("nonsense".into()).is_err());
        assert!(call_sdp_munge("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=rtpmap:0 PCMU/8000\r\n".into(), None).unwrap_err().contains("Opus"));
    }
}
