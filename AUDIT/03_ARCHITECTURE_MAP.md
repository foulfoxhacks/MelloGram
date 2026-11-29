# Architecture map

| Area | Location | Boundary |
|---|---|---|
| Public website | site/ | Public marketing/docs, not Telegram auth UI |
| Desktop | app/src-tauri + app/ui | Tauri shell, Rust backend, shared UI |
| Android | Generated Tauri project + same app/ui/backend | Platform manifest/activity patches |
| Browser | services/web-client | Separate Worker + mtcute client; IndexedDB session |
| Telegram | crates/mellogram-telegram | Direct grammers MTProto auth and messaging |
| Customization | mellogram-core, mellogram-plugins | Local settings, workspaces, themes, plugins |
| E2E overlay | ametherian-truee2e, mellogram-e2e, WASM | Separate overlay/demo system |
| MelloID | melloid-core, services/melloid-public | Separate profile identity service |

Desktop and Android use the same local Telegram session architecture. Browser auth is independently implemented and does not restore desktop sessions.
