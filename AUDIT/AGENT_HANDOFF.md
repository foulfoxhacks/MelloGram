# Phase 4 agent handoff

## Completed

- **Lead / integration:** protected the no-Git checkout with a full sibling backup, initialized the `main` branch, and committed baseline `aab3700`. Implemented the Telegram unavailable-resend guard and browser error mapping. Regression tests and Android APK/Windows executable builds pass.
- **Android/shared authentication:** live Pixel AVD request reached Telegram. Initial challenge was app-delivered; resend produced RPC 406 `SEND_CODE_UNAVAILABLE`. No SMS gateway exists in the repo. Code/password entry and successful authorization are still user-controlled and unverified.
- **Web:** audit confirms the present `services/web-client` is a separate, limited Telegram browser client. The full authenticated desktop-equivalent app is not present; a blueprint and feature inventory are required before phased implementation.
- **Windows:** post-fix release binary exists. Launch/login/runtime only count after testing with isolated profile data.

## Architecture decisions

1. Desktop and Android share `crates/mellogram-telegram` and the Tauri UI in `app/ui`.
2. Browser auth uses `@mtcute/web`, IndexedDB, and a same-origin Telegram relay; it is not the Tauri app shell.
3. MelloID is a distinct identity/profile service.
4. No MelloGram SMS provider was found. Never claim SMS delivery is repaired by the resend guard.
5. Do not refactor shared auth to make resend available when Telegram reports no `next_type`.
6. Do not deploy or publish in this phase.

## Relevant files

- `crates/mellogram-telegram/src/lib.rs`: Telegram delivery/error model and resend guard.
- `app/ui/app.js`: delivery guidance and resend visibility.
- `services/web-client/browser/telegram.js`, `services/web-client/test/telegram.test.js`: browser friendly error mapping and test.
- `AUDIT/PHASE_4_IMPLEMENTATION_PLAN.md`: ordered work and gates.
- `AUDIT/ANDROID_AUTH_REPRODUCTION.md`: redacted live repro, when completed.
- `AUDIT/WEB_APPLICATION_BLUEPRINT.md`: full authenticated browser architecture, when completed.
- `AUDIT/WINDOWS_RUNTIME_VERIFICATION.md`: isolated GUI/runtime evidence, when completed.
- `AUDIT/BACKEND_INTEGRATION_RESULTS.md`, `AUDIT/TEST_RESULTS.md`, `AUDIT/OUTSTANDING_ISSUES.md`: integration, test, and ownership records.

## Verification already completed

- `cargo test -p mellogram-telegram --quiet`: pass, 7 tests.
- `cargo test --workspace --exclude mellogram --quiet`: pass, no failures.
- `npm.cmd run check` in `services/web-client`: pass, 40 tests and bundle build.
- `npm.cmd test` in `services/melloid-public`: pass, 25 tests.
- `node site/build.mjs`, `node site/check.mjs`: pass.
- `cargo tauri android build --apk --debug --target aarch64`: pass; corrected APK installed and launched after the user finished their attempt; no fatal AndroidRuntime error was observed.
- `cargo tauri build --no-bundle` in `app`: pass; output `target/release/mellogram.exe`.

## Next actions and ownership transfer

1. **Android owner:** the corrected APK is installed/launched. Successful login and resend UI outcome remain unverified because no screenshot/accessibility content was captured. If further visual verification is needed, have the user inspect locally; never capture chats or code/password fields.
2. **Windows owner:** continue GUI startup using a genuinely isolated app profile. Test startup, safe IPC action, navigation, shutdown/restart, and persistence. Login is optional unless an authorized isolated test account is available. Record untested workflows as open in `WINDOWS_RUNTIME_VERIFICATION.md`.
3. **Web owner:** complete inventory in `WEB_APPLICATION_BLUEPRINT.md`; plan and implement a real phased client that calls browser-compatible features, not a static shell. Keep `WEB-01` open until core flows are implemented and runtime-tested.
4. **Lead/QA:** review documentation for conflicting claims, run regression after any further code changes, update `OUTSTANDING_ISSUES.md`, and commit a reviewable Phase 4 checkpoint after reports settle.

## Secret handling and blockers

Never record phone numbers, codes, passwords, API hashes, tokens, SQLite session files, or MTProto auth keys. The current UI/resend issue is fixed in code, but verification-code acceptance is pending user interaction. The full authenticated browser client remains work rather than an issue that can be closed by this audit. No external verification or deploy has been authorized.
