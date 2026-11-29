# Implementation summary

## DOC-001 — correct platform matrix

- Platform/component: documentation, platform status.
- Original problem/root cause: `docs/PLATFORM.md` marked all web/service apps planned despite the existing limited browser preview.
- Files: `docs/PLATFORM.md` and initial `AUDIT/*.md`.
- Change: list `services/web-client` as a feature-limited preview and keep the full web/admin applications planned.
- Tests: initial Rust, web, MelloID, site and build checks passed; see `07_TEST_RESULTS.md`.
- Limitations: did not establish post-login desktop parity.
- Owner: lead.

## AUTH-001 — unavailable Telegram resend handling

- Platform/component: Rust Telegram auth shared by Android/Windows; browser Telegram error display.
- Original problem: UI showed a generic resend action without a Telegram-provided next route and surfaced raw RPC 406 `SEND_CODE_UNAVAILABLE`.
- Root cause: Telegram did not offer another delivery method; client did not guard the absent `next_type` or translate the error clearly.
- Files: `crates/mellogram-telegram/src/lib.rs`, `app/ui/app.js`, `services/web-client/browser/telegram.js`, `services/web-client/test/telegram.test.js`.
- Change: refuse resend when next delivery is absent; hide unavailable action; explain delivery constraints; map fallback server response in Rust and web client.
- Tests: Rust crate (7); web check (40, includes browser bundle); post-fix Android APK and Windows executable builds.
- Limitations: user-controlled code submission/session creation and updated APK UI review remain pending.
- Owner: lead/shared auth; Android QA for emulator verification.

The complete command and action history is in `IMPLEMENTATION_LOG.md`; test states and open risks are in `TEST_RESULTS.md` and `OUTSTANDING_ISSUES.md`.
