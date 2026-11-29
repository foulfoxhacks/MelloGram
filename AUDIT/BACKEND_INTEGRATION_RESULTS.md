# Backend and authentication integration results

## Confirmed architecture

- Windows desktop and Android use the shared Rust `mellogram-telegram` crate. It talks to Telegram MTProto directly and stores Telegram session state locally in SQLite.
- The web preview uses its own `@mtcute/web` client, IndexedDB session state, and same-origin WebSocket relay to Telegram data centres.
- MelloID is a distinct identity/profile service; it is not the provider for Telegram login codes.
- No MelloGram SMS gateway or SMS-provider integration was found. SMS must not be promised as a MelloGram-authored delivery channel.
- Desktop and web do not share one authenticated application session or one UI runtime today.

## Live Android result

On the local Pixel 6 Android 36 AVD, the Telegram send-code flow returned app delivery and a five-digit code length. The visible UI directed the user to another signed-in Telegram app and explicitly said the code was not sent by SMS. A resend attempt returned Telegram RPC 406 `SEND_CODE_UNAVAILABLE` from `auth.resendCode`.

This is Telegram's protocol response after the current delivery options are unavailable; it does not indicate an SMS provider failure, Android permission failure, or MelloGram backend outage. The client defect was offering a resend despite no `next_type`, then showing the raw server error. The fix guards that action and maps the error to a clear explanation.

The user retains control of code/password entry. No secret fields, phone number, or session material are recorded here. Whether code entry completes authorization remains pending user-confirmed emulator outcome.

## External-service verification boundaries

| Integration | Evidence | Result |
|---|---|---|
| Telegram MTProto initial sendCode | Live on local Pixel AVD | Reached Telegram; app-delivered challenge reported |
| Telegram auth.resendCode | Live on local Pixel AVD | RPC 406 `SEND_CODE_UNAVAILABLE` |
| Telegram SMS delivery | No SMS MelloGram service exists in this checkout; current request's next delivery was unavailable | Not supported/verified as an app guarantee; Telegram decides if an SMS route exists |
| Code submission and session creation | Requires user to enter secret locally | Pending; no result claimed |
| MelloID sign-in | Unit tests only in this phase | 25 tests pass; live identity-provider flow not exercised |
| Browser Telegram relay/session | Unit/integration tests only | 40 web client tests and generated build pass; live authenticated browser session not exercised |

## Security and handling

- No Telegram code, 2FA password, API hash, auth key, or session string is written in the audit.
- No authentication validation, TLS, authorization, or Telegram flood control was bypassed.
- Windows GUI work is restricted to an isolated profile; do not reuse the operator's existing MelloGram/Telegram app data.

## Remaining integration checks

1. Confirm the user's local Pixel login outcome only if they choose to share it; do not read or record secret input or private chat state. Updated APK is already installed/launched; no screen capture was taken.
2. Verify the no-resend UI locally if needed; automatic/protocol unit coverage is available, but visual absence of the control was not captured.
3. Validate Windows startup and Tauri IPC under an isolated profile; login requires a user-authorized test account and safe session boundary.
4. Exercise browser session persistence and post-login flows when the full authenticated browser product exists.
