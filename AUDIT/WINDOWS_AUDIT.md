# Windows/Tauri audit

One Tauri v2 Rust backend and the `app/ui` frontend serve desktop; Android shares these. `tauri.conf.json` points `frontendDist` to `../ui`; Rust registers the frontend commands in `app/src-tauri/src/lib.rs`.

Post-fix `cargo tauri build --no-bundle` passed and produced `target/release/mellogram.exe`. The workspace Rust test command excludes the `mellogram` app crate. The Android auth reproduction also exercises the same shared Rust auth implementation.

An isolated-profile Windows GUI runtime report is still pending. Startup, IPC interactions, navigation, settings/media, login, persistence, and restart must not be claimed until actually exercised. Do not access or reuse the operator's existing app data/session. Static review also noted unsafe-eval in CSP and custom API hash persistence; see `08_SECURITY_REVIEW.md` for follow-up scope.

See [WINDOWS_RUNTIME_VERIFICATION.md](WINDOWS_RUNTIME_VERIFICATION.md) for the dedicated runtime evidence and blocker details when complete.
