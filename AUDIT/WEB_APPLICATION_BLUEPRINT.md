# Authenticated web application blueprint

**Status: architectural blueprint complete; desktop-equivalent authenticated web client is not implemented in this checkout.** The current independent web client remains a limited Telegram preview. This report does not claim parity from a landing page or successful build.

## Finding: no broken post-login redirect

There is no desktop web shell/router handoff in the checkout. `services/web-client` is a Cloudflare Worker plus a small browser Telegram client; it is not the authenticated `app/ui` application. `app/ui` is served by Tauri and expects the `window.__TAURI__` bridge. Its `mg.js` has an existing browser-preview seam (`window.MG_MOCK`) but that seam is not a complete adapter in the checked-in public client.

The public site, browser preview, and API are separate concerns. Preserve the public landing page, metadata, routes, API host, relay behavior, and its security tests. Add an explicit authenticated web application route (for example `/app/`) on the web-client host; do not redirect root or SEO pages into it.

## Desktop feature inventory from `app/ui`

| Desktop area | Existing modules / entry points | Browser implementation need |
|---|---|---|
| Sign-in, code/password, logout, session restore | `app.js`, `request_code`, `submit_code`, `submit_password`, `login_state`, `logout` | Browser-specific auth adapter, safe error handling, IndexedDB session, refresh recovery |
| Chats, unread counts, message history, send/edit/delete, typing/read state | `app.js`, `list_chats`, `load_history`, `send_message`, `edit_message`, `delete_messages`, `typing`, `mark_read` | Map command contract to browser Telegram client; support pagination, optimistic updates, reconnect/error states |
| Chat info, members, profiles, membership | `info.js`, `profile.js`, `chat_info`, `chat_members`, MelloID profile commands | Browser-compatible data source and capability fallbacks |
| Attachments, media viewer, albums, locations | `media.js`, `media_file`, `save_media`, `media_lottie`, `send_location` | Blob URLs, browser download/file input/share APIs, MIME/size checks, geolocation permissions |
| Settings, notifications, media options, appearance, themes, CSS, wallpaper | `settings.js`, `studio.js`, `wallpapers.js`, `extras.js` | Persist settings in browser storage; adapt notification, file, wallpaper, CSS and color-scheme behavior |
| Plugins, commands, workspaces, app lock | `mg.js`, `extras.js`, `list_plugins`, `list_commands`, workspace/plugin/lock commands | Define a browser-safe extension sandbox; replace restart/workspace assumptions; preserve user consent and isolation |
| Customization, identity, E2E overlay | `profile.js`, `e2e.js`, `studio.js` | Port only after cryptographic/storage compatibility and browser threat review; no false parity claims |
| Native update, app info, backups, filesystem, shutdown/restart | Rust/Tauri commands | Browser download/import/export equivalents where safe; update/restart becomes refresh; mark unsupported OS integration explicitly |

The Rust command registry in `app/src-tauri/src/commands.rs` and the `app/ui/Bridge.invoke` call sites are the source of truth for full adapter inventory. The preview currently has only a two-pane Telegram experience and does not expose these desktop feature areas as a complete application.

## Recommended architecture

1. **Reuse the existing shell:** serve a generated copy/bundle of `app/ui` under `/app/`; do not hand-maintain a second implementation of its sidebar, header, settings navigation, chat view, composer, command palette, profile and media components. Keep scripts/styles same-origin and versioned together.
2. **Add a browser bridge before UI boot:** implement the existing `MG_MOCK.invoke/listen` seam as a typed browser adapter. Keep Tauri's bridge path untouched. Validate command names, input schemas, output schemas, and capability state at the adapter boundary.
3. **Use a browser Telegram provider:** adapt the current `@mtcute/web` client and same-origin relay to command families for login, chat list/history, send/edit/delete, and typing/read events. Preserve its current transport origin/DC allowlist, rate limit, CSP, and error behavior. Avoid inventing an application backend where browser Telegram MTProto is the existing integration.
4. **Keep browser session data local and explicit:** use IndexedDB for the MTProto session and local client data with clear logout/delete behavior. Do not store session secrets in localStorage or send them to the Worker. Confirm refresh/restore and multi-tab locking before release.
5. **Implement custom app data deliberately:** identify desktop SQLite-backed preferences, workspace/plugin/profile/settings and E2E state. Define a browser persistence schema and import/export path; do not silently claim data synchronization between desktop and web.
6. **Add feature capability declarations:** map every desktop command to `available`, `browser-equivalent`, `unsupported`, or `not-yet-implemented`; disable controls with clear explanations until the handler exists. Browser permissions for notifications, file downloads, geolocation and clipboard must be opt-in and feature-tested.
7. **Security:** use no new cross-origin token endpoint. Keep API and relay same-origin policy, CSP, HTTPS/HSTS, and server rate limits. Review browser-visible Telegram app credentials, IndexedDB exposure, XSS/plugin isolation, backups, and session clearing before enabling login publicly.

## Suggested route flow

```mermaid
flowchart TD
    Landing[Public site / existing routes] --> Login[Explicit web sign-in route]
    Login -->|no browser session| Challenge[Telegram code or password challenge]
    Challenge -->|accepted| App[Authenticated shared app/ui shell]
    Login -->|restored valid IndexedDB session| App
    App --> Bridge[Browser MG_MOCK bridge]
    Bridge --> Telegram[mtcute browser adapter + same-origin relay]
    Bridge --> Local[Browser-safe MelloGram persistence and APIs]
    Bridge --> Capability[Capability map for native-only commands]
```

## Implementation milestones and acceptance gates

| Milestone | Scope | Required runtime proof |
|---|---|---|
| W1: host and shell | Build pipeline copies/serves `app/ui`; public routes and SEO unchanged; auth guard | root/legacy routes, `/app/` deep link, browser refresh, responsive layout, no console or failed asset requests |
| W2: auth/session adapter | Browser `MG_MOCK`, Telegram auth challenge/code/password, IndexedDB persistence, logout | authorized test account login, refresh/restart restore, logout clears browser session; never use captured secrets |
| W3: core messaging | chat list/search/history, read state, typing, send/edit/delete, realtime events | two-account message exchange with pagination, failure/reconnect handling, no lost/duplicate messages |
| W4: desktop-equivalent navigation | profiles, info/member panels, settings/appearance/workspaces, command palette | feature matrix rows verified at browser runtime, including persistence |
| W5: media and advanced | file/photo/location flows, notifications, themes/plugins/E2E as security review permits | browser permission denial/acceptance, download/upload size limits, restart/refresh and data recovery |
| W6: release QA | security, accessibility, responsive, browser matrix, performance | full auth-to-chat end-to-end regression and public-page regression; deploy only with separate authorization |

## Current functional comparison

| Area | Desktop/Tauri | Browser preview today | Parity status |
|---|---|---|---|
| Telegram auth and session | Rust MTProto + local SQLite | mtcute + IndexedDB | Separate auth/session models; not shared |
| Chats and basic messaging | Full desktop app commands/UI | Limited two-pane Telegram preview | Partial; not desktop parity |
| MelloGram profile, settings, themes, plugins, workspaces | Implemented in `app/ui` and Rust commands | Not exposed as full app | Missing |
| Native file/system/update features | Tauri/OS integrations | Browser APIs only | Needs equivalent or explicit limit |
| Public website | Existing public routes | Separate from auth app | Preserve unchanged |

## Current verification and next owner

The existing web client passes `npm.cmd run check`: 40 tests and a browser bundle build, including the targeted Telegram resend error mapping. This verifies the current preview/backend tests, not a full authenticated app. No live browser login, desktop-equivalent route, responsive comparison, session refresh, feature workflow, console, or network inspection has been performed.

**Owner:** web engineering + architecture. Start W1 with a generated shared UI shell and typed command inventory, then W2/W3. Keep `WEB-01` open until core browser runtime flows and per-feature parity checks pass. Do not deploy or publish without separate authorization.
