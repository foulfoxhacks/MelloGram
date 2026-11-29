# Phase 4 test results

Only commands actually executed are listed. A successful build is not runtime authentication verification.

## Rust and application builds

| Check | Command | Result |
|---|---|---|
| Telegram Rust crate | `cargo test -p mellogram-telegram --quiet` | Pass, 7 tests |
| Rust workspace regression | `cargo test --workspace --exclude mellogram --quiet` | Pass, all emitted test binaries passed, no failures |
| Windows release executable | `cargo tauri build --no-bundle` (from `app`) | Pass; produced `target/release/mellogram.exe` |
| Android debug APK | `cargo tauri android build --apk --debug --target aarch64` (from `app`) | Pass; produced universal debug APK |

The workspace command excludes the `mellogram` Tauri application crate, as in the repository's baseline procedure. Windows Tauri IPC and login runtime remain separately assigned for isolated-profile testing.

The PR's first GitHub Actions dependency-audit run failed because transitive `curve25519-dalek 5.0.0` matched `RUSTSEC-2026-0620`. `Cargo.lock` was updated to patched `5.1.0`; all workspace tests passed on the new lock. Local `cargo audit` then passed with six allowed upstream warnings. `npm audit --omit=dev --audit-level=high` passed in both services with zero vulnerabilities. The updated GitHub Actions PR run is queued behind the previous native package run.

## Browser and public site

| Check | Command | Result |
|---|---|---|
| Web client check | `npm.cmd run check` (from `services/web-client`) | Pass, 40 tests and browser build |
| Desktop/mobile visual preview | Isolated local browser, synthetic fixture only | Pass: 1440px two-pane desktop; 390px single-pane mobile; no horizontal overflow; mobile back control returned to chat list |
| MelloID tests | `npm.cmd test` (from `services/melloid-public`) | Pass, 25 tests |
| Public site build | `node site/build.mjs` | Pass |
| Public site validation | `node site/check.mjs` | Pass |
| Tauri frontend script syntax | `node --check app/ui/app.js` | Pass |
| Patch whitespace | `git diff --check` | Pass |
| Rust formatting | `cargo fmt --all -- --check` | Fail: the existing workspace contains widespread rustfmt drift across unrelated files. No repository-wide rewrite was applied; the new resend guard was adjusted to rustfmt style. |

No live web login, browser session restoration, production API call, or deployed site was tested. The dependency-free local preview returned 501 for the MTProto WebSocket relay, so no real Telegram sign-in was attempted. The authenticated preview screenshots used synthetic data in an isolated browser context and do not demonstrate a connected account. An initial `/app` draft was removed after review because it did not use the shared desktop UI. No new authenticated web route remains. The desktop-equivalent web application is still a product gap and requires implementation beyond this targeted fix.

A later combined site build/check rerun was stopped after producing no output; the separate build and check before it both exited successfully, and site sources were unchanged.

## Android emulator

| Workflow | Result |
|---|---|
| Previous debug APK installed and launched on local Pixel 6 AVD (Android 36) | Pass |
| Initial Telegram code request | Telegram reported app delivery; UI reported a five-digit code length and said not SMS |
| Resend attempt | Telegram returned RPC 406 `SEND_CODE_UNAVAILABLE` from `auth.resendCode` |
| Updated APK build | Pass |
| Updated APK installed and app relaunched on Pixel AVD | Pass after user confirmed attempt finished; process active, MainActivity resumed, no filtered AndroidRuntime errors |
| Updated APK code request | Filtered log: `request_code` executed; Telegram returned `code sent via app` |
| Updated resend UI visibility visually rechecked | Not inspected; app data may contain a signed-in account and private chats |
| Code accepted, account authorized, session restored | Pending user-controlled secret entry; not claimed |
| SMS | Not a MelloGram service capability; no SMS integration was found |

## Windows GUI

The release build passes. GUI startup, IPC, navigation, login, persistence, restart, and shutdown were not run: the standard per-user app-data contains an existing Telegram session and app startup automatically reconnects. No existing user session was launched or read. See `WINDOWS_RUNTIME_VERIFICATION.md` for the isolated-VM handoff.
