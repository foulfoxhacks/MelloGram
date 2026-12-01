# MelloGram Phase 4 audit

**Status: targeted Android auth fix implemented and rechecked; mobile web chat layout corrected; desktop/full-web parity and successful Android authorization remain open.** Deployment to `main` is pending.

## Objective and scope

Recover the repository with a safe Git baseline, reproduce the Android Telegram auth failure, implement a narrowly scoped fix, define and prioritize the full web-client work, and verify platform builds/runtime honestly. Audit covers web, Windows/Tauri, Android, shared Telegram MTProto, MelloID, the public site, session handling, and test/build paths.

## Major findings

- Windows and Android share the Tauri UI and Rust Telegram MTProto backend; the browser preview is an independent mtcute client with its own IndexedDB session and relay.
- Android delivered an initial login challenge through another signed-in Telegram app. Resend then returned Telegram RPC 406 `SEND_CODE_UNAVAILABLE` because no alternate method was offered. The fix prevents the impossible resend and explains the available next step.
- No MelloGram SMS gateway was found; Telegram controls available delivery methods.
- The authenticated desktop-equivalent web application does not exist in this checkout. This is a substantial missing product capability, not a broken redirect.
- The updated APK and Windows executable build. The updated APK was installed/launched on the Pixel AVD without a fatal AndroidRuntime error; private UI was not captured, so successful login remains unverified. Windows GUI/login remains untested because the existing user profile contains a Telegram session and startup reconnects.
- After the updated APK was installed, a filtered log trace showed `request_code` followed by Telegram returning `code sent via app`. The code itself and other Telegram sessions were not inspected. Telegram documents this as a service message to other logged-in sessions.

## Completed fixes

- Guarded `auth.resendCode` when Telegram returned no `next_type`.
- Added a readable fallback for `SEND_CODE_UNAVAILABLE` in Rust and browser error handling.
- Updated Android login delivery explanation and hid the unavailable resend action.
- Added Rust and web regression tests.
- Updated browser phone-login delivery guidance and fixed the mobile browser layout to switch between a full-height chat list and conversation view; desktop remains two-pane.
- Created the protected baseline commit and implementation/test records.

## Outstanding

- Check another signed-in Telegram app for the service notification. If it is absent, collect a fresh request/delivery/error event trace only; do not capture codes or private chat content.
- Complete isolated Windows GUI and IPC verification without the existing profile/session.
- Build and runtime-test the full authenticated web client against the desktop feature inventory.
- Finish only live authentication checks that can be conducted with user-authorized accounts and no secret capture.

## Phase 5 update (2026-11-30)

QR-code login added to the shared Rust Telegram backend and the desktop/Android UI (the fallback for AUTH-01, where Telegram only delivers the phone code to another signed-in Telegram app). Desktop and web now share one design system (`app/ui/mello-tokens.css`). See [PHASE_5_LOGIN_AND_DESIGN.md](PHASE_5_LOGIN_AND_DESIGN.md).

## Reports

- Plan, recovery, implementation, and ownership: [PHASE_4_IMPLEMENTATION_PLAN.md](PHASE_4_IMPLEMENTATION_PLAN.md), [IMPLEMENTATION_LOG.md](IMPLEMENTATION_LOG.md), [AGENT_HANDOFF.md](AGENT_HANDOFF.md), [OUTSTANDING_ISSUES.md](OUTSTANDING_ISSUES.md)
- Platform work: [ANDROID_AUTH_REPRODUCTION.md](ANDROID_AUTH_REPRODUCTION.md), [WEB_APPLICATION_BLUEPRINT.md](WEB_APPLICATION_BLUEPRINT.md), [WINDOWS_RUNTIME_VERIFICATION.md](WINDOWS_RUNTIME_VERIFICATION.md)
- Integration and QA: [BACKEND_INTEGRATION_RESULTS.md](BACKEND_INTEGRATION_RESULTS.md), [TEST_RESULTS.md](TEST_RESULTS.md), [08_SECURITY_REVIEW.md](08_SECURITY_REVIEW.md)
- Initial audits: [01_REPOSITORY_DISCOVERY.md](01_REPOSITORY_DISCOVERY.md), [02_BASELINE_AUDIT.md](02_BASELINE_AUDIT.md), [03_ARCHITECTURE_MAP.md](03_ARCHITECTURE_MAP.md), [04_FEATURE_PARITY_MATRIX.md](04_FEATURE_PARITY_MATRIX.md), [05_ISSUE_REGISTER.md](05_ISSUE_REGISTER.md), [06_IMPLEMENTATION_SUMMARY.md](06_IMPLEMENTATION_SUMMARY.md), [WEB_AUDIT.md](WEB_AUDIT.md), [ANDROID_AUDIT.md](ANDROID_AUDIT.md), [WINDOWS_AUDIT.md](WINDOWS_AUDIT.md), [API_AUTH_AUDIT.md](API_AUTH_AUDIT.md), [DESIGN_PARITY_AUDIT.md](DESIGN_PARITY_AUDIT.md), [SECURITY_QA_AUDIT.md](SECURITY_QA_AUDIT.md)

Details and limitations are recorded in the linked evidence reports. Passing a build is not treated as a runtime pass.
