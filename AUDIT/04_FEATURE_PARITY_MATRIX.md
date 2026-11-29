# Feature parity matrix

| Feature | Desktop | Android | Browser preview |
|---|---|---|---|
| Telegram sign-in | Phone/code/2FA | Shared MTProto flow | QR/phone |
| Session | SQLite app config | Shared backend/platform config | Browser IndexedDB |
| Chats/history/send | Implemented | Shared implementation | Recent supported chats |
| Media | Broader workflows | Shared implementation, device unverified | Downloads capped at 4 MiB; no upload |
| Channels/topics | Telegram-dependent | Telegram-dependent | Documented limitations |
| Settings/plugins/themes/workspaces | Core product | Shared UI/adapted layout | Absent |
| E2E overlay | Rust support with constraints | Shared backend components | Demo only |

Browser preview is not feature parity by design. Persistence and messaging were not tested against a live account.
