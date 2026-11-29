# Phase 4 implementation log

All timestamps are local workstation time (America/New_York), 2026-11-29. No credentials or account identifiers are recorded.

## Repository recovery

- Verified the source checkout was the nested `MelloGram-main` directory and it had no `.git` metadata.
- Copied the checkout to sibling backup `MelloGram-main-phase4-backup-20261129-125256` before application edits. Copy retained 42,584 paths; one Android native-library symlink was materialized as its target bytes.
- Added generated output/dependency exclusions to `.gitignore`, initialized `main`, and created baseline commit `aab3700 chore: establish phase 4 baseline`.

## Baseline commands

- `cargo test --workspace --exclude mellogram`: passed (115 tests and 1 doctest; exact baseline output is in the earlier audit record).
- `npm.cmd ci` and `npm.cmd run check` in `services/web-client`: passed; baseline included 39 tests and browser build.
- `npm.cmd test` in `melloid`: passed, 25 tests.
- `node site/build.mjs` and `node site/check.mjs`: passed.
- `cargo tauri build --no-bundle` in `app`: passed before the Phase 4 edits.
- `cargo tauri android build --apk --debug --target aarch64` in `app`: passed before the Phase 4 edits; installed and launched on the Pixel emulator.

## Android reproduction and fix

- Started the local Google Pixel 6 AVD (`y2k9test`, Android 36) and launched `app.mellogram.desktop/.MainActivity` with the previously built debug APK.
- Observed Telegram's UI delivery message: it sent a 5-digit code through a message from “Telegram” to another signed-in Telegram app, not SMS.
- On the user-triggered resend attempt, the client displayed RPC 406 `SEND_CODE_UNAVAILABLE` from `auth.resendCode`.
- Edited `crates/mellogram-telegram/src/lib.rs` to stop resending when Telegram returned no next delivery method, and to map `SEND_CODE_UNAVAILABLE` to a useful message.
- Edited `app/ui/app.js` to explain that no alternate method was offered and to hide the unavailable resend action.
- Edited `services/web-client/browser/telegram.js` and `services/web-client/test/telegram.test.js` to map and test the same Telegram error.
- `cargo test -p mellogram-telegram --quiet`: passed, 7 tests.
- `npm.cmd run check` in `services/web-client`: passed, 40 tests and browser build.
- `cargo test --workspace --exclude mellogram --quiet`: passed after the fix (all workspace test binaries, no failures).
- `npm.cmd test` in `services/melloid-public`: passed, 25 tests.
- An initial MelloID test invocation used a nonexistent guessed directory and did not start; `rg --files -g package.json` identified `services/melloid-public`, where the test command above passed.
- `node site/build.mjs` and `node site/check.mjs`: passed again after the fix.
- A later combined rerun of `node site/build.mjs; node site/check.mjs` produced no output and was manually stopped; the preceding separate build and check runs had both exited 0. Site source was not changed by Phase 4.
- `node --check app/ui/app.js` and `git diff --check`: passed.
- `cargo fmt --all -- --check`: failed because the existing workspace has broad rustfmt drift across untouched code; no unrelated bulk formatting was applied. The changed resend destructure was formatted locally.
- Updated Android APK build, installation, and app launch passed after the user confirmed the test attempt was finished: package process remained active in MainActivity and the filtered AndroidRuntime error query was empty. Installation retained existing app data; no UI screenshot/accessibility data was collected.
- Initial `adb` command lookup failed because adb was not on PATH. Retried using the installed Android SDK `platform-tools\adb.exe`; install and launch then succeeded.
- Actual verification-code submission and authenticated session creation remain pending user interaction; no code or password was read or stored.
- One local screenshot was captured during the initial reproduction while the code field was empty, to read the visible Telegram error. A cleanup attempt for `%TEMP%\mellogram-phase4-pixel.png` was rejected by filesystem policy; the file may still exist in the user's temp directory. It contains no entered verification code. Do not copy or inspect it; the user can remove it locally if desired.

## In progress

- Windows post-edit build: `cargo tauri build --no-bundle` in `app`: passed; produced `target/release/mellogram.exe`.
- Windows runtime safety inspection used existence-only `Test-Path` checks for standard roaming/local app-data and the session filename, and a process-list query. It found an existing roaming `telegram.session` and no running MelloGram process. No session file was opened/copied and no app was launched; existing startup automatically reconnects Telegram.
- Detailed Android/Windows reports and the web blueprint are complete. The full shared-UI web client remains open.

## Discarded web-shell draft

- An initial draft added `services/web-client/public/app/{app.css,bridge.js,index.html,main.js}`, generated copies of desktop CSS, a `/app` redirect, and adapted the preview `chats.js`/`signin.js` flow.
- Review showed that draft still used the two-pane preview markup instead of `app/ui`; it would have redirected a successful sign-in into an incomplete preview route. It was removed/reverted before final QA so it is not counted as an implementation or parity result.
- No generated web app route remains in the working tree. The proper shared-shell architecture and feature gates are documented in `WEB_APPLICATION_BLUEPRINT.md`.

## Web login guidance and mobile layout

- Updated browser phone-login feedback to identify Telegram's `app`, SMS, and email delivery types. For `app`, users are directed to the service message in another signed-in Telegram app, with a note when Telegram provided no next delivery method.
- Changed the narrow-screen conversation layout from stacked sidebar and chat panes to a single-pane list/conversation switch, including a back-to-chats control. Desktop retains the existing sidebar plus conversation view.
- Rendered the web shell at 1440px and at an emulated 390x844 mobile viewport in an isolated browser context using synthetic sample data. The desktop screenshot showed the two-pane layout; mobile showed the list and conversation as separate views. The mobile back control returned to the list, and the document had no horizontal overflow. No account, Telegram messages, or OTPs were accessed.
- `npm.cmd run check` passed after these changes: 40 tests and the browser bundle build.

## Dependency audit follow-up

- GitHub Actions dependency audit for the PR found `RUSTSEC-2026-0620` on transitive `curve25519-dalek 5.0.0`.
- Updated the lockfile to patched `curve25519-dalek 5.1.0`; repository does not set AVX-512 or `target-cpu=native` flags. The advisory is backend-specific.
- `cargo test --workspace --exclude mellogram --quiet` passed with the updated lock. Local `cargo audit` is unavailable; the PR CI rerun is required before merge/deploy.

## Files modified by the targeted fix

- `crates/mellogram-telegram/src/lib.rs`
- `app/ui/app.js`
- `services/web-client/browser/telegram.js`
- `services/web-client/test/telegram.test.js`
- `services/web-client/public/index.html`
- `services/web-client/public/styles.css`
- `services/web-client/public/chats.js`
- `services/web-client/public/signin.js`
- `Cargo.lock`

No application services were deployed, published, or contacted through a MelloGram SMS gateway.
