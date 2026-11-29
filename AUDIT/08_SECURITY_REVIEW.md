# Security review

Observed controls: browser CSP/HSTS/CORS and fixed Telegram relay targets; bounded profile/import validation; backup tests exclude Telegram credentials; Tauri asset protocol has a limited scope; selected secrets use sealed storage.

Open review items:
1. Custom Telegram API hash is stored in serialized settings; check file ACLs and consider sealed storage.
2. Tauri CSP permits unsafe-eval; verify actual dependency before tightening.
3. Main webview has privileged IPC; review QuickCSS/theme/plugin content and XSS boundaries.
4. Android FCM service is scaffolding, not OTP delivery.
5. No penetration, ACL or live Worker header audit performed. The PR's GitHub Actions dependency audit found `RUSTSEC-2026-0620` through transitive `curve25519-dalek 5.0.0`; `Cargo.lock` is now updated to patched `5.1.0`. The advisory is specific to its AVX-512 backend. No explicit AVX-512 or `target-cpu=native` build flags were found in the repository. On the updated lock, local `cargo audit` passes with the same six allowed upstream warnings; both service `npm audit --omit=dev --audit-level=high` checks report zero vulnerabilities, and workspace tests pass. The PR rerun is queued behind native package jobs.

No exploit was confirmed.
