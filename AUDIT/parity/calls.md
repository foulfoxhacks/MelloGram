# Calls (desktop + Android app)

Voice and video calls, video chats (group calls), live streams and screen
sharing, using WebRTC inside the app's webview (WebView2, Android System
WebView, WebKitGTK) rather than a port of Telegram's native call library.
Independent implementation on the documented API; no Telegram client code.

## What was built

| Layer | Where | What |
|---|---|---|
| Key exchange | `crates/mellogram-telegram/src/calls/dh.rs`, `emoji.rs` | `phone.getDhConfig` checks (safe prime, `g`, range of `g_a`/`g_b`), `g_a_hash` commitment, key fingerprint, the 4-emoji verification derived from the shared key |
| Signalling | `calls/signaling.rs`, `calls/sdp.rs` | Encrypted `phone.sendSignalingData` / `updatePhoneCallSignalingData` carrying SDP and ICE as JSON. SDP ↔ the JSON join parameters Telegram's group-call servers use (ufrag, pwd, fingerprints, SSRC groups, payload types, header extensions) |
| One-to-one | `calls.rs` | `requestCall` / `acceptCall` / `confirmCall` / `discardCall` (with reasons) / `receivedCall` / `setCallRating` / `saveCallDebug`. Advertised protocol: layers per `PhoneCallProtocol`, library version `"10.0.0"` |
| Group calls | `calls.rs` | create, join (as yourself or a channel), leave, end, participants, mute, volume, raise hand, record, title, settings, invite links, scheduled start, `joinGroupCallPresentation` for screen share, RTMP stream info |
| Commands | `app/src-tauri/src/calls.rs` | 36 commands (`call_*`, `group_call_*`, SDP helpers). Camera, microphone and screen permissions in the WebView2 handler; Android manifest entries via `scripts/configure-android.py`; macOS usage strings in `Info.plist` |
| UI | `app/ui/calls.js`, `calls.css` | Incoming call ring with accept and decline, in-call controls (mute, camera, switch camera, speaker, hang up, timer, emoji key), video chat grid with raised hands and admin controls, screen-share picker, a Calls tab with history (`inputMessagesFilterPhoneCalls`), and the phone layout. A clear message where the webview lacks WebRTC (some WebKitGTK builds). Fake-backend handlers are in `scripts/ui-preview.mjs` |

## Verified here
- 40 unit tests: DH checks, fingerprint and emoji derivation, signalling
  encryption round trips, SDP ↔ JSON translation both ways, protocol
  negotiation.
- The UI against the fake backend (incoming call, in-call controls, video
  chat grid, phone layout).
- Clippy and the workspace tests (see the coordinator's merge log).

## Not verified / interop risk
- **No live account. Whether official Telegram apps accept a call from
  MelloGram is the main open question.** One-to-one calls with official
  clients depend on both sides agreeing on a library version and signalling
  format. If the official apps don't negotiate `"10.0.0"`, the call fails
  after 40 s with "the other app may not support MelloGram's call protocol".
  Group calls go through Telegram's servers and are more likely to work.
- Not tested on real devices: Android runtime permissions, WebView2's
  `getDisplayMedia` with app audio, and Linux (WebKitGTK must be built with
  WebRTC).
- The proxy-for-calls flag: done in the connectivity merge. With "Use proxy for
  calls" on, calls are forced through Telegram's relay servers, because a
  webview call can't travel through a SOCKS5 or MTProto proxy.
