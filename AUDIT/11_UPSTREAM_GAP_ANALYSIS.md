# Gap analysis against the official clients (2026-12-21)

Baseline: MelloGram `main` at `b159c9c`, compared with tdesktop **v7.5.3**
(2026-12-11) and Telegram Android **13.4.6** (2026-12-08). Starts from
`04_FEATURE_PARITY_MATRIX.md`; only rows that are still missing or partial are
listed. Desktop and Android are one Tauri codebase, so a gap closed there is
closed on both; the web client (`services/web-client`) is separate.

Effort: **S** days, **M** 1–3 weeks, **L** a month or more, **XL** a separate
project.

## Tier 1: missing from the native apps, can be built on grammers now

| Gap | Upstream | Effort | Notes |
|---|---|---|---|
| Send videos as playable video (attributes, thumbnail, streaming flag) | both | S | Currently sent as files |
| Record round video messages | both | M | Camera capture in webview, then upload as round video |
| Music files in the attach menu (audio attributes, playlist player) | tdesktop 7.1 | S | |
| Self-destruct timers and view-once photos and videos | tdesktop 7.1 | S | `ttl_seconds` on input media |
| Video profile photos (self, groups, channels) | tdesktop 7.1 | M | |
| Video editor: trim, quality, cover frame | tdesktop 7.1 | M | ffmpeg or WebCodecs |
| Stories: post video, edit, archive, highlights, privacy lists | both | M | |
| Boosts, channel and group statistics, giveaways (view) | both | M | Stats graphs are JSON from `stats.*` |
| Welcome messages for groups and channels | tdesktop 7.1 | S | |
| Rich text editor: lists, tables, buttons, file blocks, markdown paste | tdesktop 7.0–7.1 | M | Needs current layer support in grammers |
| Restore open windows and chats on relaunch | tdesktop 7.1 | S | Partly there (open chat per account) |
| Proxy settings, including MTProto, SOCKS5 and the new WEB proxy type | both | M | Important for the "better unofficial client" promise |
| News feed (posts from your channels plus recommended) | tdesktop 7.5 | M | |
| Dictation: speak a voice message, send as text | tdesktop 7.5 | M | Local speech model, or Telegram's transcription for Premium |
| Communities | tdesktop 7.0 | M | Needs the current API layer |
| Invisible bot messages | tdesktop 7.0 | S | |
| Bot HTML profile pages and HTML widgets | tdesktop 7.4–7.5 | M | Sandboxed iframe |
| Mini apps and games (WebApp bridge) | both | M | Sandboxed webview; login and payment buttons stay out |

## Tier 2: protocol-heavy, a separate subproject each

| Gap | Effort | Why |
|---|---|---|
| Secret chats | L | grammers has no implementation. Needs DH, layer 46+ messages, re-keying, and a security review before release |
| Voice, video and group calls, screen sharing (with app sound) | XL | Needs `tgcalls`/WebRTC signalling plus native audio and video on 3 OSes and Android. Biggest single gap |
| Change phone number, two-step password and recovery email | M | Code is small (SRP is already used for sign-in). Blocked earlier only because it can't be tested without a spare account |

## Tier 3: money (owner decision)

Payments, Stars, gifts, Premium purchase, the Money section, Gram staking.
These were left out on purpose. Of these, viewing gifts and Stars balance is
low-risk; buying, staking and sending are not.

## Web client gaps (separate code, behind the Worker relay)

All of Tier 1 applies, plus these rows the native apps already have:
several accounts, profile editing, devices and website logins, self-destruct
timer, archive and mute, folders (view and edit), quotes, multi-select,
media over 4 MiB (needs chunked or streamed downloads through the relay),
scheduled message edit, who reacted, readers and read date, global jump to
message, translation, sticker and GIF set management, group and channel
admin tools, invite links, forum topics, comments, bot commands and
keyboards, inline bots, stories, `t.me` link handling. That is about 25
features, and most can be ported from the native UI's JS.

## Release blockers (not features)

From `OUTSTANDING_ISSUES.md`, still open and needed for "production ready":

- **PAR-01 / INT-01**: nothing added on 2026-12-17 has been tried with a
  signed-in account. Code-complete is not the same as working.
- **AUTH-01**: Android sign-in code delivery isn't confirmed end to end.
- **WIN-01**: Windows GUI runtime check not done.
- **SEC-01**: the `MELLOGRAM_TELEGRAM_API_HASH` and `_API_ID` repository
  secrets must be set before a release tag.
- No GitHub release published yet; the Android signing keystore isn't in CI.
