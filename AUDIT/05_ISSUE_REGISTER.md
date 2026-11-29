# Issue register

| ID | Severity | Status | Owner | Next action |
|---|---:|---|---|---|
| WEB-001 | P2 | Open; product capability absent | Web engineering/product | Implement and runtime-test full authenticated desktop-equivalent browser client. See `WEB_APPLICATION_BLUEPRINT.md`. |
| AUTH-001 | P1 | Root cause reproduced; targeted fix installed/launched; UI/auth outcome open | Android/shared auth | User entered the auth flow locally; after they finished, updated APK launched without fatal AndroidRuntime errors. Resend UI was not captured; successful authorization remains unverified. |
| AUTH-002 | P2 | Unsupported capability documented | Product/backend | No MelloGram SMS provider exists. Keep Telegram delivery methods protocol-driven; scope any owned SMS feature separately. |
| WIN-001 | P2 | Build passed; isolated GUI/runtime report pending | Windows/QA | Verify startup/IPC/navigation/persistence under isolated app data; don't use existing user sessions. |
| SEC-001 | P2 | Open from initial audit | Security | Assess persisted custom API hash protection and account/session data handling. |
| SEC-002 | P2 | Open from initial audit | Security | Review `unsafe-eval` CSP and Tauri privileged IPC/content boundaries. |
| QA-001 | P2 | Partial | Release QA | Complete login/session workflows and physical device/release package checks only where safe test accounts/devices exist. |
| OPS-001 | — | Closed | Lead | Git initialized on `main`; baseline commit is `aab3700`; backup path is in `PHASE_4_IMPLEMENTATION_PLAN.md`. |

No confirmed P0 security/data loss issue. The full list with evidence and ownership is in `OUTSTANDING_ISSUES.md`.
