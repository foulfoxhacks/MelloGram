# Telegram source review — what to port into MelloGram

Date: 2026-12-02. Sources read: Telegram Desktop (`telegramdesktop/tdesktop`, GPL-3.0 + OpenSSL exception) — `intro/intro_qr.cpp`, `intro/intro_phone.cpp`, `intro/intro_code.cpp`, `data/data_peer.cpp`, `api/api_updates.cpp`, `history/view/history_view_send_action.cpp`, `ui/image/image_location_factory.cpp`; Telegram Android (`DrKLO/Telegram`, GPL-2.0) — `ui/LoginActivity.java`.

**Licensing:** only behaviour and protocol usage were studied; MelloGram's Rust/JS is written independently. No Telegram source was copied.

## Confirmed: MelloGram already matches

| Area | Telegram does | MelloGram |
|---|---|---|
| QR login | `auth.exportLoginToken` with empty `except_ids`; re-export at `expires`; re-export on `updateLoginToken`; `loginTokenMigrateTo` → set main DC and `auth.importLoginToken` on it; `SESSION_PASSWORD_NEEDED` → 2FA | Same (`Telegram::qr_login`) |
| `auth.sendCode` settings (desktop) | `codeSettings` with **no flags** | Same — so official Desktop gets the same app-only delivery; QR is the real fallback |
| Profile photo downloads | `StorageFileLocation(dcId, …, inputPeerPhotoFileLocation)` — the photo's own DC | Fixed in 57c25eb (`ProfilePhotoAt`) |

## Fixes ported now

1. **"Didn't get the code?" for app-delivered codes** — Desktop's `noTelegramCode()` calls `auth.resendCode` whenever the code went to the Telegram app, without requiring `next_type`. Phase 4 had *blocked* that case, hiding Telegram's possible SMS fallback. Now allowed (`ensure_resend_available`), with the button labelled "Didn't get it? Send by SMS"; `SEND_CODE_UNAVAILABLE` still explains and points to QR.
2. **Future-auth tokens (Android)** — `LoginActivity` sends up to 20 saved `future_auth_token`s in `codeSettings.logout_tokens`; Telegram can then answer `auth.sentCodeSuccess` and sign a returning account in **without a code**. MelloGram now keeps the token from `auth.authorization.future_auth_token` and `auth.loggedOut.future_auth_token`, seals it in the secret store (`telegram-future-auth`), and sends it with `auth.sendCode`.
3. **Typing / recording indicators** — Desktop handles `updateUserTyping`, `updateChatUserTyping`, `updateChannelUserTyping`; each action shows for 6 s (games 10 s), `sendMessageCancelAction` clears, a new message from that user clears. Ported: `TgEvent::Typing` → `UiEvent::Typing`; chat list row and chat header show "typing…", "recording a voice message…", "Name is typing…" in groups, "N people are typing…".
4. **Live receipts** — new messages now reset `last_out` / `last_read` so a stale ✓✓ does not linger.

## Portable later (not done)

| Item | Source | Notes |
|---|---|---|
| Auto phone-call fallback | Desktop `sendCall()` | When `next_type` is `call`, Desktop resends automatically after the timeout. MelloGram shows a countdown and waits for a tap. |
| Stripped thumbnails for avatars | Telegram Android image loader | `userProfilePhoto.stripped_thumb` lets an avatar appear instantly (blurred) before download. Needs the documented stripped-JPEG header/footer expansion. |
| SMS Retriever / missed-call / flash-call | Android `allow_app_hash`, `allow_missed_call`, `allow_flashcall` | Need Google Play services or call-log permissions; Telegram decides whether to use them. Large privacy/permission cost; not recommended now. |
| Topic-aware typing | `top_msg_id` on typing updates | MelloGram shows topic typing on the chat as a whole. |

## Verification

Rust: `mellogram-telegram` 11/11 tests (typing mapping, resend rule, token cap/dedupe, folders, QR URL). UI typing indicators preview-tested with injected events (show, group naming, 6 s expiry). Live behaviour against a real account (SMS resend acceptance, code-less re-login after sign-out, real typing updates) is **not yet verified**.

## Branch review fixes (2026-12-02)

- MelloID dashboard: About visibility has its own checkbox (edits no longer publish a hidden section); a failed profile load stops instead of showing defaults that would overwrite the hosted profile; the Links editor edits title/address in place and keeps ids, position, enabled state and items of imported widgets.
- QR login stops polling on an error instead of retrying every 2 s.
- Two-step passwords: `auth.checkPassword` is called directly (SRP via `grammers-crypto`), so the authorization and its `future_auth_token` reach `finish_login`; SRP parameters are refreshed after a wrong password.
- Groups filters (desktop and phone) include every non-user, non-channel kind; phone "Personal" excludes bots like desktop.
- Web: avatar queue cannot stall on a stale bundle; exact last-seen times shown ("today at 14:03").
