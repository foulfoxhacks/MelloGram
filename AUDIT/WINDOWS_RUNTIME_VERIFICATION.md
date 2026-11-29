# Windows Runtime Verification

**Status:** Runtime launch blocked to protect the existing user account.

## Observations

- The post-fix lead build produced `target/release/mellogram.exe` (27,530,752 bytes; modified 2026-11-29 at 13:16 local time). This confirms executable generation only.
- No running process named `MelloGram` or `mellogram` was observed.
- Existence-only checks confirmed the standard roaming app-data folder `app.mellogram.desktop` exists and contains `telegram.session`; the local config folder exists but has no `telegram.session`. Only path existence was checked; the session file was not opened, copied, or read.
- No MSI or EXE installer artifact was found under `target/release/bundle`.

## Runtime blocker

The app initializes its state in Tauri's per-user `app_config_dir` and starts an automatic Telegram reconnect during setup (`app/src-tauri/src/lib.rs`, setup callback). This Windows account already has a Telegram session at its standard app-data location. Launching the executable could access and reconnect the user's existing account, so the GUI launch was intentionally not attempted. Authentication was not attempted, and the existing profile/session was not read or changed.

No GUI startup state, runtime IPC result, API/network result, install result, or clean-shutdown result is available. The Windows release build passed as recorded above, but the executable's presence does not establish that it starts successfully. This report records no GUI build/test execution by the Windows audit worker.

## Safe verification runbook

Complete this in a disposable Windows VM or separate Windows test account with no MelloGram configuration or Telegram session:

1. Confirm `%APPDATA%\app.mellogram.desktop\telegram.session` does not exist for that test account. Do not copy a real user's session into it.
2. Launch `target\release\mellogram.exe`. Record whether the main window appears, its initial unauthenticated screen, and any startup errors. Do not submit credentials or request a login code.
3. Inspect local UI loading and command errors. Do not record API hashes, codes, tokens, phone numbers, or message contents.
4. If the unauthenticated UI loads, verify only local interactions such as navigation and opening settings/diagnostics. Do not trigger Telegram chat or login actions.
5. Close the app and record whether it exits cleanly, plus Windows version, executable hash, timestamp, actions, and sanitized errors.

A disposable VM with outbound networking disabled provides stronger isolation. An environment variable override alone is not proof that Tauri resolves app data outside the normal profile.

## Handoff

- Static startup and IPC inventory is in `app/src-tauri/src/lib.rs`; setup initializes app state and starts `ensure_connected` in the background.
- Windows MSI build configuration is in `.github/workflows/mellogram.yml`.
- Windows runtime QA should complete the runbook in an isolated environment and append observed GUI, local IPC/diagnostics, and shutdown results here. Keep account workflows untested unless a dedicated test account is available.
