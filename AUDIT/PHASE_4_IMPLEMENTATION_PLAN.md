# Phase 4 implementation plan

## Objective

Recover the MelloGram checkout safely, reproduce Android authentication with an authorized user on a local Pixel emulator, define the desktop-equivalent authenticated web client, and verify Windows runtime behavior. No deployment or publishing is authorized.

## Recovery and baseline

- Original checkout: `C:\Users\Sammy J. Belcastro\Downloads\MelloGram-main\MelloGram-main`.
- A sibling full copy was made before code changes: `C:\Users\Sammy J. Belcastro\Downloads\MelloGram-main\MelloGram-main-phase4-backup-20261129-125256`.
- The checkout lacked Git metadata. Git was initialized on `main`; baseline commit: `aab3700 chore: establish phase 4 baseline`.
- `.gitignore` now excludes Node dependencies and generated browser/site output. No secret-like filenames or build outputs were added to the baseline commit.

## Priorities and sequence

| Priority | Work | Exit evidence |
|---|---|---|
| P1 | Reproduce Telegram auth on the Google Pixel 6 AVD; identify actual protocol response and protect account data | Redacted local evidence, code path, and safe user-confirmed login outcome |
| P1 | Prevent offering unavailable resend; explain Telegram's response | Rust unit test, browser mapping test, APK build, updated emulator UI review |
| P1 | Verify Windows Tauri GUI using an isolated profile | Startup/IPC/navigation evidence; auth only if a safe authorized test session is available |
| P2 | Specify a full authenticated browser client against the desktop feature inventory | Blueprint with reusable architecture, capability mapping, milestones, and acceptance criteria |
| P2 | Confirm API/auth/session boundaries across clients | Static contract findings; identify external services and unsupported flows |
| P2 | Run regression builds and tests and consolidate handoff | Exact commands, results, limitations, and owned issues |

## Current implementation scope

The confirmed Android defect is Telegram returning RPC 406 `SEND_CODE_UNAVAILABLE` from `auth.resendCode` after initially sending a code through Telegram's in-app delivery. The targeted fix prevents a resend request when Telegram supplied no `next_type`, explains the remaining route in the login UI, and maps the server error to an actionable message. SMS is not a MelloGram backend feature and must not be invented as part of this fix.

The authenticated desktop-equivalent web client is a product capability absent from this checkout, not a redirect or stylesheet repair. This phase documents its implementation architecture and phased backlog; acceptance requires a functioning client and runtime feature checks, so it must remain open until implementation is delivered.

## Boundaries

- Do not expose or record phone numbers, login codes, 2FA passwords, API hashes, session files, or tokens.
- Do not log in with an existing Windows profile or overwrite local user data during runtime checks.
- Do not claim runtime authentication or feature parity from a successful build.
- Do not deploy or publish.

## Completion gate

Close each issue only after its platform-specific runtime evidence exists. Clearly label unavailable external verification and transfer it with an owner and exact next step.
