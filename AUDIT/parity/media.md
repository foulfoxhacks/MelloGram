# Media parity (desktop + Android app)

Covers the media rows of `AUDIT/11_UPSTREAM_GAP_ANALYSIS.md`: playable video,
round video messages, music and a playlist, self-destruct / view-once, video
profile photos, and a video editor. Independent implementation on the
documented MTProto API. No Telegram Desktop or Android code was used.

## What was built

| Feature | Backend (`crates/mellogram-telegram/src/media_parity.rs`) | Command (`app/src-tauri/src/media_parity.rs`) | UI (`app/ui/media_parity.js`) |
|---|---|---|---|
| Videos as playable video | `InputMediaUploadedDocument` with `DocumentAttributeVideo` (duration, w/h, `supports_streaming` for MP4), thumbnail (≤200 KB JPEG), `video_cover` (uploaded through `messages.uploadMedia`), `force_file` for "send as file" | `send_rich_media` | 🎬 menu → "Photo or video…", and a single video picked with 📎 now opens the send dialog. The webview reads duration and size with `<video>` and draws the thumbnail and cover on a canvas, so no ffmpeg is needed (works on Android too) |
| Round video messages | `round_message` attribute; square, ≤60 s, ≤640 px checked | `send_rich_media` (kind `round`) | 🎬 → "Round video message": `getUserMedia` → square crop to 384×384 on a canvas → `MediaRecorder` (MP4 where the webview supports it, else WebM). 60 s auto-stop, preview loop, Retake / Send, view-once in private chats. A refused permission or a missing camera shows a clear message |
| Music | `DocumentAttributeAudio` (title, performer, duration) | `send_rich_media` (kind `audio`) | 🎬 → "Music…" (and 📎 with one audio file): title and performer come from ID3v2.2/2.3/2.4 tags or "Artist - Title" in the file name, and can be edited. Music bubbles get a playlist player bar (previous, play/pause, next, seek, close, auto-advance, media-session keys). Its tracks are the music messages loaded in the current chat |
| Self-destruct / view-once | `ttl_seconds` on uploaded photo and document (1–60 s, or `0x7fffffff` for view-once; round videos view-once only; private chats only; not with scheduling). Received ones: `MediaInfo.ttl_seconds / view_once / expired / unopened`, read from the raw media, including expired media with no file left. `messages.readMessageContents` (or the channel variant) when opened | `open_ttl_media`, `purge_message_media` | Timer selector in the photo/video dialog. Received: a placeholder "Tap to view", then a full-screen viewer with no context menu or save option. The countdown starts on open, and a video plays to its end. View-once is gone when closed. Afterwards the bubble shows "expired/opened", the message is remembered as used in localStorage, and its cached files are deleted from the encrypted media cache. Outgoing ones show a "Self-destructing …" card |
| Video profile photos | `photos.uploadProfilePhoto` (video + `video_start_ts` + still frame); `messages.editChatPhoto` / `channels.editPhoto` with `InputChatUploadedPhoto` video. Showing received ones: `users.getFullUser` / `messages.getFullChat` / `channels.getFullChannel` → `Photo.video_sizes` → download through `InputPhotoFileLocation` on the photo's DC (≤16 MB) | `set_profile_video`, `set_chat_video`, `chat_photo_video` (sealed into the encrypted cache as `avatarvid_<chat>_<photo>.mp4`) | "Set video" button next to "Change photo" in your account page and in Edit group/channel. Dialog: trim to ≤10 s, still-frame picker, square 640 px silent re-encode. The chat info panel plays the animated profile video when the chat has one (fetched once per chat per session) |
| Video editor | — | — | In the video send dialog: trim start/end, quality (Original/1080/720/480/360p), cover frame. Re-encoding uses canvas `captureStream` + WebAudio + `MediaRecorder` in real time (it takes as long as the clip). Where the webview lacks those APIs the controls are disabled and the original is sent; the cover frame still works |

Also:
- `MediaInfo` in `mellogram-core` gained `ttl_seconds`, `view_once`, `expired`,
  `unopened` and `streaming` (all `#[serde(default)]`).
- Plugins see `send_rich_media` like any outgoing message (`process_outgoing`
  can change the caption or cancel the send). E2E-overlay chats refuse
  attachments, as the normal send path does.
- Camera permission: the desktop window allows `PermissionKind::Camera` the
  same way it already allows the microphone (the camera only starts on
  "Record"). On Android, `scripts/configure-android.py` adds
  `android.permission.CAMERA` and optional `android.hardware.camera(.front)`
  features. wry's `RustWebChromeClient` asks for the runtime permission when
  the page calls `getUserMedia`.

## Verified here
- Rust unit tests (`media_parity::tests`, 10 tests): timer rules, metadata
  validation, round-video limits, video, GIF and music attributes, MIME
  cleanup, `InputMedia` building (timer, cover, `force_file`), profile-video
  limits, video-size choice, and how expired, view-once and unread media
  are described. Tauri side: purge prefix safety and cache-name validity.
- `node --test scripts/media-parity.test.mjs` (8 tests): ID3 parsing
  (Latin-1, UTF-8, UTF-16 BOM, garbage), file-name split, size and crop
  math, recorder MIME choice, trim clamping, playlist neighbours.
- UI in the fake backend (`node scripts/ui-preview.mjs`, sample messages 1005–1009 in "Ada"):
  - TTL photo: opens, counts down, closes, then shows "expired" and calls `purge_message_media`.
  - View-once and expired cards render.
  - The music player plays, and Next moves to the next track.
  - A canvas-generated video: the dialog probes 320×240 and 0:02, a trim re-encodes to 1.2 s, and thumbnail and cover are staged and sent.
  - The round recorder, with `getUserMedia` stubbed by a canvas stream: records, previews and sends a 384×384 `round` request. A denied camera shows the permission message.
  - The profile video dialog re-encodes a non-square WebM to square MP4 and calls `set_chat_video`.
  - The phone layout (375 px) was checked.

## Not verified / limits
- Nothing was tested against Telegram's servers (no account), so these are unchecked:
  - whether the server accepts WebM round videos or profile videos (MP4 is used wherever the webview's MediaRecorder supports it, as current WebView2 and Android WebView do);
  - `video_cover` handling;
  - the profile-video download path.
- Real camera capture was not run (the preview browser blocks devices), and neither were Android runtime permission prompts.
- Re-encoding runs in real time and needs the tab to stay active. WebCodecs is
  not used, because muxing it to MP4 would need a library this project doesn't have.
- Received TTL media: after the local timer the bubble is hidden and the cache
  is cleared. Telegram's own deletion update then removes the message.
  View-once media you sent cannot be opened by you (as in the official apps).
- The playlist covers the music loaded in the current chat (no cross-chat queue, no shuffle or repeat).
- `chat_photo_video` costs one `getFull*` call per chat per session when the info panel opens.
