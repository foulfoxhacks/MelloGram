# MelloGram service APIs (v1)

The contract for every HTTP API MelloGram runs. `services/melloid-public/test/api.test.js`
checks that each MelloID route in the code is listed in this file, so a route
cannot be added without documenting it here.

## Rules for every route

- **Versioned.** All JSON routes live under `/api/v1/`. A breaking change gets
  `/api/v2/`; v1 keeps working until clients have moved. Adding a field to a
  response or an optional field to a request is not breaking. Clients ignore
  fields they don't know.
- **Errors.** Every error is JSON: `{ "error": "<sentence for people>", "code": "<stable id>" }`.
  Branch on `code`, never on `error`. Codes: `bad_request` 400, `unauthorized`
  401, `forbidden` 403, `not_found` 404, `conflict` 409, `too_large` 413,
  `invalid` 422, `rate_limited` 429, `internal` 500, `upstream` 502,
  `unavailable` 503. An unknown `/api/` path is a `not_found` JSON error, never
  an HTML page.
- **Authentication.** A signed, HTTP-only session cookie set by Telegram
  sign-in. Routes marked *signed in* answer `unauthorized` without it.
  Writes also need a same-origin `Origin` header (`forbidden` otherwise).
- **Rate limits** per client address: sign-in 20/min, writes 60/min, reads
  600/min. Over the limit: `rate_limited` with `Retry-After: 60`.
- **Secrets.** No response contains a token, a provider access token, a
  Telegram login hash or a session key. Provider tokens are never stored.
- **Caching.** API responses are `Cache-Control: no-store` unless listed below.
- **Headers.** Every response has `X-Content-Type-Options`, `X-Frame-Options`,
  `Strict-Transport-Security` and `Permissions-Policy`.

## MelloID — `https://id.mellogram.foulfoxhacks.dev`

### Sign-in and connections (redirect flows, not JSON)

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/login` | Telegram Login Widget page. |
| GET | `/auth/telegram/widget/{state}` | Widget callback: verifies Telegram's signed payload, starts a session. |
| GET | `/auth/telegram/start` | OpenID Connect sign-in (when configured), else redirects to `/login`. |
| GET | `/auth/telegram/callback` | OpenID Connect callback. |
| GET | `/auth/connections/{github\|discord\|steam}/start` | *Signed in.* Starts linking an account (OAuth PKCE or Steam OpenID). |
| GET | `/auth/connections/{github\|discord\|steam}/callback` | Finishes linking; stores the provider's account id and public profile only. |
| POST | `/auth/logout` | Ends the session. |

### You

| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/api/v1/me` | | *Signed in.* `{ telegram_id, is_admin, name, username, photo_url, profile: { slug, visibility, moderation, updated_at, public_url } \| null }`. `moderation` is `hidden` when an admin took the profile out of public view. |
| GET | `/api/v1/me/profile` | | *Signed in.* Your editable profile. |
| PUT | `/api/v1/me/profile` | profile JSON (same shape as the desktop export) | *Signed in.* The saved, sanitised profile. Verified connections and issued badges are kept from the server, never taken from the body. |
| DELETE | `/api/v1/me/profile` | | *Signed in.* Deletes your profile, connections, badges, communities you own and your roles. `{ ok: true }` |
| GET | `/api/v1/me/export` | | *Signed in.* Everything MelloID holds about you, as a download. |
| GET | `/api/v1/me/connections` | | *Signed in.* `{ connections: [...] }` |
| PUT | `/api/v1/me/connections/{provider}` | `{ visible: bool }` | *Signed in.* Show or hide a linked account. |
| DELETE | `/api/v1/me/connections/{provider}` | | *Signed in.* Unlink it. |

### Public profiles and badges

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/profiles/{handle}` | Public projection only: sections marked public. 404 for private or unknown. |
| GET | `/api/v1/badges?ids=1,2,3` | Up to 50 Telegram ids → `{ users: { "<id>": [badge, ...] } }`. Cacheable. |
| POST | `/api/v1/profiles/{handle}/reports` | *Signed in.* `{ reason, detail }`; reason is `spam`, `scam`, `impersonation`, `abuse`, `illegal` or `other`. One per profile per day; not your own. |
| PUT, DELETE | `/api/v1/admin/profiles/{handle}/badges` | *MelloID admin.* Grant or remove a MelloID-issued badge. Audited. |

### MelloControl (MelloID admins only)

Admins are the Telegram ids in `ADMIN_TELEGRAM_IDS`. Every write below, and
every badge or community admin action, adds an entry to the audit log.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/admin/overview` | Counts: profiles (total, public, hidden by admins, open reports), communities (total, hidden, open reports), linked accounts by provider, badges issued, active sessions. |
| GET | `/api/v1/admin/reports` | Open profile reports and communities with open reports. Reporter ids are not shown. |
| PUT | `/api/v1/admin/profiles/{handle}/moderation` | `{ status: "ok" \| "hidden", reason }` (reason required to hide). Hidden reads as not found publicly; open reports on it are settled. |
| PUT | `/api/v1/admin/profile-reports/{id}` | `{ status: "resolved" \| "dismissed" }` |
| GET | `/api/v1/admin/audit` | `limit` ≤ 200. Newest first: `{ actor_telegram_id, action, target, detail, at }`. |

### MelloZone communities

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/communities` | `q`, `category`, `tag`, `sort` (`featured`, `recent`, `new`, `popular` = views in the last 30 days), `limit` ≤ 50, `offset`. Public and active only. |
| POST | `/api/v1/communities` | *Signed in.* Create (at most 10 owned). |
| GET | `/api/v1/me/communities` | *Signed in.* Communities you own or have a role in. |
| GET | `/api/v1/me/communities/recommended` | *Signed in.* Suggestions from your categories. |
| GET | `/api/v1/communities/by-chat/{username}` | Communities listing a public Telegram chat. Cacheable for 5 minutes. |
| GET | `/api/v1/communities/{slug}` | One community. `?view=1` counts a page view (no visitor data kept). |
| PUT | `/api/v1/communities/{slug}` | *Role: manage.* Update details. |
| DELETE | `/api/v1/communities/{slug}` | *Owner.* Delete it. |
| POST | `/api/v1/communities/{slug}/chats` | *Role: manage chats.* Link a chat; the Bot API must list you as its creator or an admin. |
| DELETE | `/api/v1/communities/{slug}/chats/{username}` | *Role: manage chats.* Unlink. |
| PUT, DELETE | `/api/v1/communities/{slug}/roles/{telegramId}` | *Role: manage roles.* Only roles below your own. |
| POST | `/api/v1/communities/{slug}/transfer` | *Owner.* Hand ownership to an admin. |
| POST | `/api/v1/communities/{slug}/announcements` | *Role: announce.* |
| DELETE | `/api/v1/communities/{slug}/announcements/{id}` | *Role: announce.* |
| POST | `/api/v1/communities/{slug}/reports` | *Signed in.* Five distinct open reports hide the community until reviewed. |
| PUT | `/api/v1/communities/{slug}/reports/{id}` | *Role: moderate.* Resolve or dismiss. |
| GET | `/api/v1/communities/{slug}/moderation` | *Role: moderate.* Open reports and the manager log. |
| GET | `/api/v1/communities/{slug}/analytics` | *Role: view analytics.* Daily view counts. |
| PUT | `/api/v1/admin/communities/{slug}` | *MelloID admin.* `featured`, `status`. Logged. |

## Web client API — `https://wc.mellogram.foulfoxhacks.dev`

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/health` | `{ ok: true, service }` for monitors. |
| GET | `/api/status` | What the browser client can do today (the capability list). |
| GET (WebSocket) | `/relay/dc/{1-5}` | MTProto bytes to a fixed Telegram data centre. Browser origin check, size and time limits. Carries Telegram's own encryption; the Worker cannot read it. |

## On this computer

| Interface | Contract |
| --- | --- |
| MelloRPC (`\\.\pipe\mellorpc-v1`, or a socket under the runtime dir) | docs/MELLORPC.md |
| Discord-compatible presence pipe | docs/MELLORPC.md |
| Plugin API | docs/PLUGIN_API.md |
