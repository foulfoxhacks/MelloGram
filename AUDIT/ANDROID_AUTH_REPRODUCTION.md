# Android Telegram authentication reproduction

**Status:** send-code request confirmed after the updated APK; Telegram selected in-app delivery. The earlier resend failure is fixed at the client boundary; successful authorization and receipt in another Telegram session remain unverified. No secret or phone value is recorded.

## Environment and steps

- Device: local Google Pixel 6 QEMU AVD `y2k9test`, Android 36 (`emulator-5554`).
- Build under test during reproduction: pre-fix arm64 debug APK.
- Launched `app.mellogram.desktop/.MainActivity`.
- User entered the phone locally and requested a code. No phone value was captured in logs/report.
- UI showed Telegram's message: it had sent a five-digit code from “Telegram” to another signed-in Telegram app, not SMS.
- A resend attempt then showed `Telegram error: request error: rpc error 406: SEND_CODE_UNAVAILABLE caused by auth.resendCode`.

## Authentication sequence

```mermaid
sequenceDiagram
    actor User
    participant UI as app/ui login
    participant Tauri as Tauri request_code/resend_code
    participant Rust as mellogram-telegram
    participant TG as Telegram MTProto
    User->>UI: Enter phone locally
    UI->>Tauri: request_code(phone)
    Tauri->>Rust: Telegram::request_code(phone)
    Rust->>TG: auth.sendCode (allow_firebase=false)
    TG-->>Rust: SentCode(type=App, length=5; next_type absent, inferred)
    Rust-->>UI: LoginState::Code(delivery)
    UI-->>User: Check another signed-in Telegram app; no SMS
    User->>UI: Tap generic Resend code (pre-fix)
    UI->>Tauri: resend_code()
    Tauri->>Rust: Telegram::resend_code()
    Rust->>TG: auth.resendCode
    TG-->>Rust: RPC 406 SEND_CODE_UNAVAILABLE
    Rust-->>UI: Raw RPC error (pre-fix)
    UI-->>User: Raw Telegram error (pre-fix)
```

The app delivery type, five-digit length, and resend RPC error were directly observed in UI feedback. The raw `SentCode` payload was not captured. `next_type` absence is inferred from the generic “Resend code” label: the source labels a provided next route as “Resend via …”. The diagram omits every personal/authentication value.

## Root cause and boundaries

This was not an Android permissions, HTTP serialization, MelloGram server, SMS gateway, or network-connectivity failure. The initial request reached Telegram and Telegram selected in-app delivery. Telegram returned `SEND_CODE_UNAVAILABLE` for resend because no other route was available for that request/account. The official [`auth.resendCode` method](https://core.telegram.org/method/auth.resendCode) documents this 406 condition; Telegram's [authorization guide](https://core.telegram.org/api/auth) describes `next_type` as the next delivery mechanism and notes that some delivery flows are restricted to official apps.

`allow_firebase=false` is set in this MTProto request. The repository contains Firebase Cloud Messaging scaffolding, not an SMS OTP provider for MelloGram sign-in. Therefore the app cannot promise SMS when Telegram has not offered it.

The shared delivery mapper recognizes Telegram's `App`, `Sms`, `Call`, `FlashCall`, `MissedCall`, `EmailCode`, `SetUpEmailRequired`, `FragmentSms`, `FirebaseSms`, `SmsWord`, and `SmsPhrase` variants. The current request sets `allow_firebase=false`; the resend uses `auth.resendCode` with the stored phone/hash and no custom reason. A delivery route must come from Telegram's `SentCode` response.

## Implemented fix

- `crates/mellogram-telegram/src/lib.rs`: `resend_code()` now checks the stored `CodeDelivery.next` and returns an actionable local message without making an impossible request when absent. Telegram's `SEND_CODE_UNAVAILABLE` RPC is mapped to that same friendly text as a fallback.
- `app/ui/app.js`: the app delivery guidance explains when Telegram offered no other route; the resend action is hidden when there is no `next` method.
- `services/web-client/browser/telegram.js`: the browser-side error map handles the same Telegram RPC; a test covers the message.

## Post-update request trace

After the user confirmed the prior attempt was finished, the updated APK was installed. A subsequent redacted `RustStdoutStderr` log trace from the running app showed:

```text
request_code: asking Telegram for a login code
request_code: code sent via app
```

The matching timestamps show the request reached Telegram and Telegram returned a successful `App` delivery result. This is not an SMS request. Telegram documents `auth.sentCodeTypeApp` as a service notification delivered to other logged-in Telegram sessions ([authorization guide](https://core.telegram.org/api/auth), [`auth.sentCodeTypeApp`](https://core.telegram.org/constructor/auth.sentCodeTypeApp)). The emulator did not expose whether the user saw that notification, and no other session or message content was inspected. The user reports that no code is visible; the remaining check is whether a service notification arrived in another signed-in Telegram app. Do not request or enter the code in chat.

## Verification

- `cargo test -p mellogram-telegram --quiet`: pass, 7 tests including the no-next-type guard.
- `npm.cmd run check` in `services/web-client`: pass, 40 tests and generated browser bundle.
- `cargo tauri android build --apk --debug --target aarch64` in `app`: pass.
- Earlier debug APK installed and launched on Pixel AVD: pass.
- After the user confirmed the login attempt was finished, ran `& 'C:\Users\Sammy J. Belcastro\AppData\Local\Android\Sdk\platform-tools\adb.exe' -s emulator-5554 install -r app/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`: pass. Ran `adb shell am start -n app.mellogram.desktop/.MainActivity`: pass; package process remained active, the resumed activity was MainActivity, and the filtered `AndroidRuntime:E` log query was empty.
- Updated APK request path: log-confirmed at `request_code` and successful Telegram response with delivery `app`; actual code receipt, submission, and authorization remain unverified.
- Updated resend control visibility: not inspected on the emulator because the screen was not captured and preserved app state may contain private chats.
- Code submission, 2FA, account authorization, local session creation/restoration, SMS delivery, and physical device behavior: not yet verified.

## Safe next step

The updated APK is installed. Check another signed-in Telegram session for the service notification. If it is absent, have the user start one fresh attempt and inspect only filtered auth event names / delivery method locally; do not capture the screen or inspect Telegram messages. User must enter any code or password directly. Record only pass/fail and redacted error class.
