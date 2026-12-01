# Outstanding issues and owners

Severity follows the requested scale: P0 critical security/data loss, P1 core outage, P2 major feature/platform gap, P3 minor, P4 enhancement. “Open” means there is no complete runtime verification or implementation yet.

| ID | Severity | Status | Owner | Issue and evidence | Next action / handoff |
|---|---:|---|---|---|---|
| AUTH-01 | P1 | Request accepted; code receipt / authorization open | Android + shared auth | Pixel 6 AVD logs from the updated APK show `request_code` executed and Telegram returned delivery `app`. The user still reports no code visible. An earlier attempt's resend returned 406 `SEND_CODE_UNAVAILABLE`; the app now hides resend when Telegram supplied no next method and maps the RPC to a clear message. | User checks other signed-in Telegram apps for the Telegram service notification. If absent, capture only a new redacted request/delivery/error trace. Successful code entry, 2FA, and session creation remain unverified. |
| AUTH-01a | P1 | Implemented; real-account scan unverified | Shared auth | Native clients now offer QR login (`qr_login`), verified live up to token issue. | Scan with a real account on Windows and Android, including 2FA. |
| SEC-01 | P1 | Open | Release | `config/telegram-app.json` commits the Telegram `api_hash`. | Rotate at my.telegram.org; inject via CI secrets and Worker vars. |
| AUTH-02 | P2 | Open / external behavior | Backend integration | No MelloGram SMS gateway was found. Telegram controls whether SMS or another route is available for the account and API context. | Keep delivery methods driven by Telegram response; do not promise SMS. Only add an owned SMS provider as a separately scoped product/backend project. |
| WEB-01 | P2 | Open / product capability missing | Web engineering + architecture | `services/web-client` is an independent Telegram preview and does not provide the authenticated desktop application's full routes and features. | Implement against `WEB_APPLICATION_BLUEPRINT.md`; preserve public site and preview-compatible API/security boundaries; verify feature by feature. |
| WIN-01 | P2 | Build pass; GUI runtime open | Windows + QA | Post-fix Windows release binary built. Safe isolated-profile GUI startup, IPC, navigation, login, persistence, and restart have not yet been reported. | Complete `WINDOWS_RUNTIME_VERIFICATION.md`; use isolated app data; never reuse the operator's current session. |
| INT-01 | P2 | Partially verified | Shared API + QA | Android Telegram protocol request was observed, but successful code submission/session creation awaits user's local action. Live browser and MelloID integrations were not exercised. | Report exact tested stages. Use authorized test accounts, redacted evidence, and do not infer live auth from unit tests or builds. |

## Closure policy

Close an issue only with its listed runtime evidence. Where user action or external service behavior is required, retain the issue as open and provide the precise safe next step rather than marking it fixed from compilation alone.
