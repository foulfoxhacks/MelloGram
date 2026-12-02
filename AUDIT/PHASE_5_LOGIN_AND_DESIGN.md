# Phase 5 — QR login for native clients, shared design system

Date: 2026-11-30. Branch at start: `codex/auth-resend-across-clients` (`1d8c83d`).

## 1. Repository findings

- Desktop (Windows) and Android share `app/ui` and the Rust backend in `app/src-tauri` + `crates/mellogram-telegram` (grammers 0.12).
- The native clients supported **phone-code login only**. For third-party API IDs Telegram usually delivers the code as a service message to another signed-in Telegram app (`via: "app"`), offers no SMS, and answers a resend with `SEND_CODE_UNAVAILABLE`. That is the AUTH-01 symptom ("the code never arrives"): the request *is* sent (Phase 4 logs), but there was no way to finish sign-in without reading that message.
- MelloGram Web (`services/web-client`, mtcute) already had QR login and it works on the live deployment (QR rendered via the relay on 2026-11-30).
- The web client used an unrelated light theme and two-pane console, so it did not resemble the desktop app.
- `config/telegram-app.json` contains the Telegram `api_hash` in the public repository. The blueprint (§17.2) says it must not be committed; it has been public for a while, so the realistic fix is to rotate it at my.telegram.org and inject it via CI secrets. **Not changed in this phase.**

## 2. Changes

| File | Change |
|---|---|
| `crates/mellogram-telegram/src/lib.rs` | `LoginState::NeedQr { url, expires }`; `Telegram::qr_login()` (auth.exportLoginToken, DC migration + auth.importLoginToken, `SESSION_PASSWORD_NEEDED` → two-step password, `updateLoginToken` detection with expiry fallback); `cancel_qr()`; base64url `tg://login?token=` encoder + unit test. |
| `app/src-tauri/src/commands.rs`, `lib.rs` | New commands `qr_login`, `cancel_qr` (sanitised logging, no token in logs). |
| `app/ui/index.html`, `app/ui/app.js` | Login card gains a **QR code / Phone number** switcher, live QR canvas with 2 s polling, "Use QR code instead" on the code screen. Mouse/keyboard devices open on QR; touch devices open on phone (scanning needs a second device) with QR one tap away. Chat count in the list header. |
| `app/ui/vendor/qrcode-generator-2.0.4.js` + licence | Same MIT QR encoder the web client already ships. |
| `app/ui/mello-tokens.css` (new) | Shared design tokens (palette, gradients, bubbles). Single source of truth. |
| `app/ui/mello.css` (new) | Design skin: icon rail on the left, "Messages (N)" list, purple gradient conversation, purple/pink gradient bubbles, floating composer, gradient login. Loaded before `#mg-user-css`, so user themes and QuickCSS still override it. |
| `services/web-client/public/index.html`, `styles.css` | Rewritten to the desktop layout: same login card (gradient + QR/phone), rail / list / conversation app shell, mobile list↔conversation switch. Every element ID the existing scripts use is kept; no JS behaviour changed. |
| `services/web-client/public/mello-tokens.css` | Copy of the shared tokens; `scripts/build-browser.mjs` refreshes it on every build. |
| `services/web-client/test/design-tokens.test.js` (new) | Fails if the web copy of the tokens drifts, or if the shell loses an element ID a script looks up. |

### Follow-up: login artwork and feature-preservation check

- `services/web-client/public/login-bg.webp` (user-supplied mascot art) is the web sign-in background: card on the left, art on the right on wide screens; behind a tint on narrow screens.
- Preservation audit of the rebuild: the desktop/Android and Rust diffs only add code (one help sentence reworded, one call gains an argument). The web shell rebuild had dropped the *Open official Telegram Web*, *Help & FAQ* and *MelloID* links from the sign-in page and the "Signed in · this browser" note; all four are restored. Every other control, status line, the capability list and the overlay demo are kept, and a test now fails if a scripted element ID disappears.

## 3. Testing (actual results)

| Check | Result |
|---|---|
| `cargo test -p mellogram-telegram` | 8 passed (incl. new `qr_url_is_unpadded_base64url`) |
| `cargo build --release -p mellogram` (Windows) | Finished, 8m35s |
| Live QR probe (temporary example, throwaway session, no account) | Telegram returned a login token for MelloGram's API ID; same token on a second poll 3 s later; `cancel_qr` returned the state to phone entry. Probe removed afterwards. |
| `npm run check` in `services/web-client` | 42 tests passed, browser bundle built |
| Desktop UI in a browser with a scratch mock backend | QR screen → polling → two-step password screen; signed-in layout renders with no console errors |
| Web shell, desktop and 390 px widths | Sign-in card and app shell render as designed |
| Android APK | See §5 |

**Not verified:** an actual QR scan and sign-in with a real account on Windows or Android (needs the account holder's phone), two-step password after QR on a real account, and `updateLoginToken` arrival (if it does not arrive, the scan is still picked up when the token expires, at most ~30 s later).

## 4. Platform status

- **Windows:** QR + phone login implemented and built; new design applied. Real sign-in not exercised.
- **Android:** same UI and backend. Opens on phone login; QR tab available for signing in from a second device. A same-phone "open in Telegram" deep link was not added (no URL-opener plugin in the app, and Telegram's handling of `tg://login?token=` on the same device is unverified).
- **Web:** QR and phone login unchanged (already working); visual parity with desktop achieved. Still a chat console, not the full blueprint feature set (MelloID Studio, connections, presence, settings are not in the browser yet — WEB-01 stays open).

## 5. Remaining defects / next steps

1. Rotate the Telegram `api_hash`, remove it from `config/telegram-app.json`, inject through CI secrets / Worker variables.
2. Real-account QR login test on Windows and Android (scan, then 2FA).
3. SMS: Telegram decides; MelloGram can only resend when Telegram offers `next_type`. There is no MelloGram SMS gateway and adding one would not produce a Telegram login code.
4. Web: implement MelloID Studio, settings and presence pages in the new shell (WEB-01).
5. Desktop: rail entries for Home / Connections / Presence (blueprint §10.2) — the rail currently hosts plugin buttons, palette and settings.

## Follow-up 2 — web/desktop parity and MelloID dashboard (2026-11-30)

### Web client now mirrors the desktop chat UI
| Desktop feature | Web status |
|---|---|
| "Messages (N)" header, chat search (Ctrl+K / `/`) | Implemented (`#chat-count`, `#chat-search`) |
| Chat rows: coloured initials (same palette and id mapping as `app/ui/app.js`), last-message preview with "You:", time, pin marker, unread badge | Implemented (`browser/telegram.js` `listChats` now returns `kind`, `pinned`, `members`, `status`, `lastText`, `lastDate`, …) |
| Chat header avatar + subtitle (members / presence / @username) | Implemented |
| Empty state "Select a chat to start messaging" | Implemented |
| Day dividers, sender avatar + name in groups, time inside the bubble | Implemented |
| Settings, plugins, themes, wallpapers, palette, E2E overlay, uploads | Not in the browser (native-only or not yet ported); not shown as dead controls |

Verified by driving the real `public/chats.js` in a browser with a fake client: list, open chat, history rendering, search.

### MelloID
- **Login flow:** live smoke check (`scripts/smoke-signin.mjs https://id.mellogram.foulfoxhacks.dev`) passes: start → widget page → state cookie → stateless callback rejected. End-to-end widget sign-in is covered by the SQLite test, now also asserting the stored identity. A real Telegram confirmation still needs the account holder.
- **New:** `migrations/0004_session_identity.sql` (name, @username, photo on the session); `GET /api/v1/me`; the identity is cleaned (`sessionIdentity`) and stored best-effort so sign-in works before the migration is applied.
- **Dashboard rebuilt:** signed-out screen with Continue with Telegram; top bar with Telegram identity; in-browser editor (name, handle, headline, about, theme, frame, effect, accent swatches, avatar/banner, links, visibility); live preview using the same renderer as public pages (`public/profile-card.js`); publish / delete / import / export JSON; verified connections restyled. Home page CTA becomes "Open your dashboard" when signed in.
- Fixes: `[hidden]` was overridden by component CSS; avatar clipped under the banner on public pages; `pawprints` effect had no style; home-page error message targeted a missing `.hero`.
- Tests: MelloID 28/28, web client 43/43.

### Deployment notes
Apply D1 migration 0004 before deploying MelloID (`npx wrangler d1 migrations apply melloid-public --remote`). Nothing has been deployed or committed.

### Desktop ← web parity
- Desktop chat header now shows the chat avatar (same palette/photo logic as the list), matching MelloGram Web; hidden on the phone layout, which already draws its own.
- Desktop empty state uses the same pill and logo treatment as the web client.
- Operator note: D1 migrations must be run from `services/melloid-public` (where `wrangler.toml` lives), not the repository root.

### Android build status
The Rust library for `aarch64-linux-android` compiles with the QR-login changes (three runs). Gradle packaging failed every time from the agent's shells with `java.io.IOException: Unable to establish loopback connection` (Git Bash, PowerShell, sandbox off, `jdk.net.unixdomain.tmpdir` set). The Phase 4 APK built fine from an interactive terminal, so this is treated as an environment restriction on the agent's process, not a project defect. **The APK on disk (`app-universal-debug.apk`, 2026-11-29) predates QR login.** Rebuild from a normal terminal:

    cd app\src-tauri
    $env:NDK_HOME = "$env:ANDROID_HOME\ndk\28.2.13676358"
    cargo tauri android build --apk --debug --target aarch64 --target x86_64

## Follow-up 3 — avatars, receipts, filters (2026-12-01)

- **Profile photos (desktop/Android):** the media cache held only 3 avatars ever, so most chats showed initials. Photos were requested from the home DC because `ChatPhoto` carries no DC. The chat list now records each photo's DC (`peer_photo`) and downloads through a `Downloadable` that names it; failures are logged (`chat_photo … failed`) instead of being swallowed. **Unverified against a live account** — confirm avatars appear after updating.
- **Read receipts:** `ChatSummary.last_out` / `last_read` (from `read_outbox_max_id`); desktop and web show ✓ / green ✓✓ and a "You:" preview prefix.
- **Filters:** All / Unread / Personal / Groups / Channels chips on the desktop layout (phone keeps its own tabs); web gets All / Unread / Personal / Groups.
- **Web profile photos:** lazily downloaded small photos via mtcute (`downloadAvatar`, 256 KiB cap, JPEG blob, 3 at a time); CSP `img-src` now allows `blob:`.
- Tests: Telegram crate 8/8, web 44/44. Preview-verified with mock data.

## Follow-up 4 — Telegram chat folders (2026-12-02)

- `Telegram::chat_folders` (`messages.getDialogFilters`) → `ChatFolder` with include / exclude / pinned peers as Bot-API chat ids and the type rules; `chat_folders` Tauri command. `ChatSummary` gains `contact` and `muted` for those rules. Unit test covers peer-id mapping.
- Desktop: one chip per folder after the built-in filters; Telegram's rules (listed/pinned always in, excluded always out, then type flags, then muted/read exclusions); pinned chats first.
- Android/phone layout: folders appear as extra tabs using the same rules (`window.MelloGram.Folders`); rows are hidden rather than reordered, so folder pins do not move to the top there yet.
- Verified with mock data on desktop and phone layouts; not yet against a real account.
