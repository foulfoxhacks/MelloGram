# Android audit

Android uses the shared Tauri UI and Rust Telegram backend. `app/ui/app.js` calls `request_code`; `app/src-tauri/src/commands.rs` forwards to `crates/mellogram-telegram`, which calls Telegram `auth.sendCode` directly. Telegram chooses the delivery route; no MelloGram SMS gateway exists. Android Firebase service is FCM scaffolding, not login OTP delivery. Firebase SMS login is disabled in the shared code path.

## Live reproduction

The app was installed/launched on the local Pixel 6 AVD (`y2k9test`, Android 36). Telegram accepted the initial code request and the UI reported a five-digit code sent to another signed-in Telegram app, not SMS. A resend attempt returned RPC 406 `SEND_CODE_UNAVAILABLE` from `auth.resendCode`. This is Telegram reporting no available alternate route; it is not evidence of an Android permission or MelloGram SMS backend defect.

## Targeted fix

The Rust layer now refuses to call `auth.resendCode` when the original `CodeDelivery.next` is absent and maps `SEND_CODE_UNAVAILABLE` to an actionable explanation. The Android UI explains that Telegram provided no alternate delivery method and hides the unavailable resend action. Rust crate tests pass (7); updated arm64 debug APK builds. The corrected APK has not been installed over the user's active login attempt.

The user controls any code or password entry. Successful code acceptance, session creation/restoration, SMS, and physical handset behavior remain unverified. Never log a phone, code, 2FA password, token, session, API hash, or auth key.

See [ANDROID_AUTH_REPRODUCTION.md](ANDROID_AUTH_REPRODUCTION.md) for redacted trace and sequence evidence when complete.
