# Telegram API credentials

MelloGram signs in to Telegram as a registered client application: an API ID
and an API hash from <https://my.telegram.org> → API development tools. These
identify the app, not a user. A user's login code, 2FA password and session
key never pass through any of this.

## Where each value lives

| Value | Where | Notes |
| --- | --- | --- |
| API ID | `config/telegram-app.json` | Public. Shared by the desktop app, Android and the web client. |
| API hash | Repository secret `MELLOGRAM_TELEGRAM_API_HASH` | **Never committed.** A test fails if the config file gains an `api_hash`. |
| API ID override | Repository secret `MELLOGRAM_TELEGRAM_API_ID` (optional) | Set it when the hash belongs to a different application than the ID in the config file. |

CI uses them like this:

- **Desktop and Android builds** compile both secrets in as
  `MELLOGRAM_TELEGRAM_API_ID` / `MELLOGRAM_TELEGRAM_API_HASH`.
- **The release job** refuses a `v*` tag when the hash secret is missing, and
  skips the rolling main-branch release, so no published build makes users type
  in API credentials.
- **The web client deploy** stores them on the Worker as the encrypted secrets
  `TELEGRAM_API_HASH` / `TELEGRAM_API_ID`. Without them, browser sign-in is
  off and `/api/status` says so.

## Rotating the hash

my.telegram.org does not let you reset an api_hash (only the app title and
short name can be edited, and each account has one api_id). A new hash means a
new app under a different Telegram account. If you do get one:

1. Get the new hash (and ID, if it changed) from my.telegram.org.
2. Set the repository secrets: GitHub → Settings → Secrets and variables →
   Actions → `MELLOGRAM_TELEGRAM_API_HASH` (and `MELLOGRAM_TELEGRAM_API_ID`).
3. If the ID changed, update `config/telegram-app.json` too, or keep the
   `MELLOGRAM_TELEGRAM_API_ID` secret set.
4. Re-run the Cloudflare deploy workflow so the Worker gets the new secret, and
   build a new release so installed apps get the new hash.

The old hash stays in git history, which is why it must be rotated rather than
just deleted.

## Local builds

Without the variables, a local build starts and asks for API credentials on
the sign-in screen. To build with them:

```powershell
$env:MELLOGRAM_TELEGRAM_API_ID = "<your-api-id>"
$env:MELLOGRAM_TELEGRAM_API_HASH = "<your-api-hash>"
cd app/src-tauri
cargo tauri build
```

For the web client locally, put `TELEGRAM_API_HASH=...` in
`services/web-client/.dev.vars` (git-ignored).

Per-user credentials saved in the app take precedence over the built-in ones.
Telegram credentials are never included in MelloGram backups or workspace
profiles.
