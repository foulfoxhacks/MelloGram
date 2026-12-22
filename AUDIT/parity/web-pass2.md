# Web client parity, pass 2

Scope: `services/web-client` only. This pass adds media, stories and channels,
rich text and Communities, calls, secret chats, mini apps, and the remaining
money gaps.

Everything below was checked with `node --test test/*.test.js` (218 tests, 0
failures), `npm run build`, and the fake signed-in preview
(`node dev.mjs --preview`). **Nothing was checked against live Telegram.**
Camera and microphone were blocked in the preview browser. The preview swaps
in a silent stream for calls, so call media (audio and video) has not been
seen to work.

## What was built

| Area | Built | Main files |
| --- | --- | --- |
| Media | Playable video, round video messages, music playlist, self-destructing media, video profile photos | `media-tools.js`, `web-media.js` |
| Stories and channels | Post a story; My stories (active, archive, on profile); viewers; pin and unpin; export a link; delete (confirmed). Channel statistics with charts (including the `STATS_MIGRATE` DC retry); post statistics; boosts and boost links; giveaway cards; welcome messages; news feed; similar channels | `web-story-post.js`, `web-channels.js`, `channel-tools.js` |
| Rich text and Communities | WYSIWYG composer (shortcuts, formatting bar, Markdown paste). Rich messages can be shown, written and edited. Communities: chat-list grouping, community page, join and leave, mute, pin, and admin tools; destructive steps are confirmed | `richtext-core.js` (copy of `app/ui/richtext-core.js`), `rich-format.js`, `web-richtext.js`, `community-tools.js`, `web-communities.js` |
| Calls | 1:1 voice and video calls over the browser's WebRTC, with the desktop app's protocol: DH with prime checks, `g_a` commitment, fingerprint, the four-emoji key, and the encrypted signalling channel. Incoming calls ring and time out after 90 s; a second call gets a busy reply. ICE servers come only from `phoneConnectionWebrtc`; calls are relay-only unless P2P is allowed. Voice chats: join muted, unmute, participant list, leave; admins can start one (asks first). Audio only | `call-crypto.js`, `call-sdp.js`, `call-tools.js`, `crypto-sync.js`, `web-calls.js` |
| Secret chats | Port of `crates/mellogram-secret`: MTProto 2.0 (and 1.0 receive for old layers), DH checks, seq_no with gaps and resends, layers, re-keying, and the TL subset including media descriptions. Off by default, behind the desktop app's exact warning (Settings → Secret chats). State is sealed with the overlay store's scheme (non-extractable AES-GCM key in IndexedDB, separate database `mellogram.secret.v1`), locked until "Unlock", and a rolled-back version is refused. Supported: text with formatting, timers, typing, read receipts, delete for both, clear history, delete chat (all confirmed), the key picture, and manual re-keying | `secret-core.js`, `secret-tl.js`, `secret-tools.js`, `web-secret.js` |
| Mini apps and games | Opened from inline and keyboard buttons, a bot's menu button, a bot's main app ("🧩 Open app"), and game buttons. Sandbox is `allow-scripts allow-forms`, plus `allow-same-origin` only when the app's origin differs from the client's. Frames get no permissions (`allow=""`) and no referrer. The postEvent bridge accepts a message only from the frame's own window and exact origin. Links, popups, Stars invoices and write access all go through MelloGram dialogs. Phone and clipboard requests are refused. `sendWebViewData` is sent only for keyboard-button apps. Login buttons ask for consent first, naming the site and the bot, with message permission as a separate box. CSP: `frame-src https:` (local http origins are allowed only when `PUBLIC_BASE_URL` is local) | `webapp-tools.js`, `web-miniapps.js` |
| Money | Buy Stars: top-up options, then the provider's own HTTPS page in a sandboxed frame. Only the posted token is used, a Luhn-valid number anywhere in it is refused, and the price is confirmed and then checked again before `sendPaymentForm`. 3-D Secure opens in the same frame. Also: Stars revenue (balances and chart) for managed channels and bots, login email change by code, and passkey list and removal (confirmed) | `money-tools.js`, `web-money-extra.js` |

`/api/status` capabilities added or updated: `media`, `stories`,
`channels`, `richtext`, `calls`, `secretChats`, `miniApps`, `moneyExtra`.

## Tests mirroring the Rust ones

- `test/call-crypto.test.js` mirrors `calls/{dh,emoji,signaling}.rs`. This
  includes the signalling vector `3f6b636e…845537` and the emoji indices
  `[188, 101, 235, 306]`.
- `test/call-sdp.test.js` mirrors `calls/sdp.rs` and uses the same
  OFFER / VIDEO_OFFER / SERVER fixtures (`test/fixtures/sdp.js`).
- `test/call-tools.test.js` mirrors the `calls.rs` helpers (protocol, ICE servers).
- `test/secret.test.js` mirrors the tests in `crypto.rs`, `dh.rs`, `seq.rs`,
  `tl.rs` and `chat.rs`: the full key exchange, resends, aborts, layer
  negotiation, re-keying (including a lost commit and simultaneous requests),
  and serialisation.
- `test/crypto-sync.test.js` checks SHA-1, SHA-256, AES, CTR and IGE against
  `node:crypto`.
- `test/richtext-core.test.js` runs 3000 fuzzed comparisons against `app/ui/richtext-core.js`.

## Verified in the preview (fake backend only)

- Calls: an outgoing call does a real DH with the fake peer, and the
  fingerprints match. The emoji show, encrypted offers are sent and resent,
  and hang-up sends `discardCall`.
- Secret chats: enabling shows the warning. Start, accept and complete run
  against a real `SecretChat` acting as the other side. A formatted message
  is decrypted by the peer and its reply is decrypted here. The key picture
  shows. After a reload, unlock restores the chat.
- Mini apps: the app loads from another origin, and the theme and main
  button come through the bridge. A popup returns `popup_closed`, which leads
  to the invoice (paid through the Stars flow) and then `sendWebViewData`.
  The login consent dialog shows. The bot menu button shows.
- Money: buying Stars goes through the provider frame, the token, the
  re-check and `sendPaymentForm`. The revenue dialog and chart render.
- Earlier items: statistics charts, the stories grid and viewers, community
  rows and page, rich messages, and the WYSIWYG composer.

## Not verified or not done

- **No live Telegram verification for anything in this pass.**
  Interoperability with official apps is untested. That covers: call
  signalling and SDP against the official apps' WebRTC stack, group-call
  join and answer against Telegram's servers, secret chats against an
  official client, and real mini apps and payment providers.
- Call media was never heard or seen: the preview browser blocks camera and
  microphone. Screen sharing, video in voice chats, and live streams (RTMP)
  are not built.
- Secret chats: attachments are listed but not downloaded or sent.
  Screenshot notices are not sent. Messages that arrive while the page is
  closed rely on mtcute's qts catch-up, which is unverified. Updates that
  arrive while locked are held in memory only (up to 500) until unlock. The
  protocol port, like the crate, has had no external security review.
- Mini apps: fullscreen, home-screen shortcuts, biometrics, location,
  QR scanning, `switch_inline_query`, cloud and device storage, and story
  sharing are not built. Unknown events are ignored. `t.me/bot/app` and
  `startapp` links are not handled yet. Automated clicks inside cross-origin
  frames did not register in the preview browser, so in-frame buttons were
  exercised through the bridge, not by clicking.
- Money: completing 3-D Secure (there is no completion signal; the user
  closes the frame), real providers (Stripe and similar) inside a sandboxed
  frame, withdrawals, adding passkeys (WebAuthn for telegram.org isn't
  possible from this origin), receipts, saved cards, and paid media are not
  done.

## Shared files touched (small, additive)

- `public/chats.js`:
  - `service` and `renderMedia` hooks (item 1)
  - `chatList` hook and `data-id` on rows (item 3)
  - `ctx.payInvoice` (item 6)
- `public/web-modules.js`: module registrations.
- `public/index.html`: link to `web-pass2.css`.
- `public/web-actions.js`:
  - button kinds `webView`, `game`, `urlAuth`
  - the `buttonHandlers` registry
- `public/web-bots.js`: keyboard mini app buttons go to `ctx.openWebApp`.
- `public/thread-tools.js`: `keyboardAction` recognises web view buttons.
- `public/web-money.js`:
  - `payInvoice` returns `true` when paid
  - the Stars dialog text now points to Buy Stars
- `public/overlay-store.js`: `indexedDbBackend` takes an optional database name.
- `browser/telegram.js`:
  - `longFrom`
  - `communityId` in `listChats`
- `src/worker.js`:
  - Permissions-Policy (camera, microphone, display-capture for the page only)
  - `frame-src`
- `src/capabilities.js`: the entries listed above.
- `dev.mjs`: serves stand-in mini app and provider pages (preview only).
- `scripts/preview/boot.js`: fixtures for every feature.
- `test/parity-ui.test.js`, `test/worker.test.js`: module names, CSP checks.
