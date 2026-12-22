# Bots parity: mini apps, games, login buttons, widgets, ephemeral messages

Area owner files: `crates/mellogram-telegram/src/bots.rs`, `app/src-tauri/src/bots.rs`,
`app/src-tauri/src/miniapp_bridge.js`, `app/src-tauri/capabilities/miniapp.json`,
`app/ui/bots.js`, `app/ui/bots.css`.

Nothing here was tested against Telegram's servers (there is no account in this
environment). Everything below is "built and unit/preview tested", not "live verified".

## What was built

| Feature | Telegram API (layer 233) | Where |
|---|---|---|
| Inline `web_app` buttons | `messages.requestWebView` (URL from the message's own markup) | `open_mini_app {kind:"button"}` |
| Reply-keyboard `web_app` buttons + `sendData` | `messages.requestSimpleWebView`, `messages.sendWebViewData` | `ReplyKeyboard.web_app_urls`, `open_mini_app {kind:"keyboard"}`, `mini_app_send_data` |
| Bot menu button (mini app) | `users.getFullUser` → `botInfo.menu_button`, `requestWebView(from_bot_menu)` | composer "Menu" button in bot chats |
| Main Mini App ("Open app", `t.me/bot?startapp`) | `messages.requestMainWebView` | chat action + links |
| Named Mini Apps (`t.me/bot/app?startapp=`, `tg://resolve?domain=&appname=`) | `messages.getBotApp`, `messages.requestAppWebView(write_allowed)` | consent dialog with description + "allow messages" when `inactive`/`request_write_access` |
| Attachment-menu bots (`?startattach`, 🧩 composer menu, add/remove) | `messages.getAttachMenuBots`, `toggleBotInAttachMenu`, `requestWebView` | peer-type filtering like the official apps |
| Keep-alive | `messages.prolongWebView` every 60 s while open; stops on `QUERY_ID_INVALID` | `mini_app_prolong` |
| Bot answered the query | `updateWebViewResultSent` → app closes | `TgEvent::Bot` → `UiEvent::Bot` |
| Cloud storage / custom methods | `bots.invokeWebViewCustomMethod` | `mini_app_custom_method` |
| requestWriteAccess | `bots.canSendMessage`, `bots.allowSendMessage` after a consent dialog | |
| requestPhone | sends your contact (`messages.sendMedia` inputMediaContact) to the bot after a consent dialog | |
| readTextFromClipboard | only right after a user gesture in the app; otherwise answered with no data | |
| Invoices (`web_app_open_invoice`) and inline "Buy" buttons | handed to `window.MelloMoney.openInvoice(slug)` / `openInvoice({chat_id, message_id})` when the payments module is loaded; otherwise a clear "not available yet" message and `invoice_closed {status:"failed"}` | |
| Games | `messages.getBotCallbackAnswer(game=true)` → URL opened in the same sandbox; `messages.getGameHighScores` ("High scores" on the game card and in the message menu); `TelegramGameProxy` provided; share_score/share_game → the Forward dialog | |
| Login URL buttons | `messages.requestUrlAuth` / `acceptUrlAuth` (write access, phone, anti-phishing match codes, request origin shown) / `declineUrlAuth` | consent dialog |
| HTML widgets (`messageMediaWidget`) | payload decoded (gzip or UTF-8, ≤ 512 KiB) | rendered in `<iframe sandbox="">` + CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:` |
| Ephemeral ("only you can see this") bot messages | `updateNewEphemeralMessage` / `Edit` / `DeleteEphemeralMessages`, `ephemeral.getWelcomeMessages`, `ephemeral.getCallbackAnswer` | strip under the history marked "Only you can see this message"; callback data never leaves Rust |

WebApp events handled: theme (computed from MelloGram's CSS variables, sanitised to
known keys and `#rrggbb` in Rust), viewport/safe areas, main/secondary/back/settings
buttons, popups (drawn by MelloGram on Android, by the in-page bridge on desktop), close
(with `setup_closing_behavior` confirmation), expand, request/exit fullscreen,
`sendData`, `openLink` (gesture only, http(s) only, external browser), `openTelegramLink`
(opened inside MelloGram), `switchInlineQuery` (current chat when no chat types), haptics
(no-op). Biometrics, location, sensors, emoji status, home screen, file download, prepared
messages and QR scanning answer "unsupported"/"cancelled" so apps never hang.

## Sandbox model (mini app content is untrusted)

* **Desktop**: each app gets its own webview window `miniapp-<n>`. It is never the
  main window. Layers of protection:
  1. `capabilities/miniapp.json` names `miniapp-*` with **no permissions**; the other
     capabilities name only `main`.
  2. Tauri refuses app commands from remote origins (no `remote` capability exists).
  3. `bots::main_window_only` wraps the whole `invoke_handler` and rejects every command
     whose webview label is not `main` (also covers a page that somehow reached a local
     origin).
  4. `on_navigation` allows only public `https` pages and `about:blank`
     (`tauri.localhost`, `*.localhost`, `mgmedia:`, `mgbridge:`, `file:` are refused);
     `on_new_window` denies popups; `on_permission_request` denies camera/mic/location…
  5. The only channel out is the `mgbridge:` protocol: the injected bridge posts
     `{token, event, data}`; Rust accepts it only with the window's random 192-bit token,
     an event from a fixed allow-list, an object payload and ≤ 64 KiB, then forwards it
     to the main window. Every sensitive action is decided in MelloGram's own UI and acts
     for the bot recorded when the session opened (session id), never one the page names.
  6. The global `on_window_event` ignores non-main windows (previously a mini app window
     closing would have run the main window's shutdown).
* **Android** (single window): the app runs in a sandboxed `<iframe>` overlay
  (`allow-scripts allow-same-origin allow-forms allow-popups`, no top navigation) and
  talks the official iframe protocol (`postMessage {eventType, eventData}`), the same as
  Telegram Web. Android WebView's message listener reports the frame's own origin to
  Tauri, so the frame is a remote origin and every command is refused. The main CSP
  gained `frame-src https:` for this. On very old WebViews without
  `WEB_MESSAGE_LISTENER`, wry falls back to the main frame's URL for IPC origin — a
  frame could then reach commands; documented risk, not mitigated beyond the label check
  (which cannot distinguish frames in the same webview).
* **Widgets**: no scripts, no network, opaque origin; the parent CSP also applies.

## Bot HTML profile pages

Layer 233 has no API for an HTML bot profile page: `botInfo` carries description,
description photo/document, commands, menu button, privacy policy, app settings and
verifier settings only. The "rich" content in that layer is `RichMessage` (Instant-View
`PageBlock`s, not HTML) and `messageMediaWidget` (implemented above). Nothing more to
build until the schema exposes it.

## Invisible bot messages

Implemented as `EphemeralMessage` (layer 233 `updateNewEphemeralMessage` etc.,
`welcome_template`, `ephemeral.getWelcomeMessages`). Ids live in their own namespace, so
they are kept out of the history and drawn in their own strip.

## Verified here

* Rust unit tests: theme sanitising, https/localhost URL checks, start params, app link
  parsing (`t.me/bot/app`, `?startapp`, `?startattach`, `tg://resolve`), widget payload
  decoding (gzip/UTF-8/invalid), keyboard `web_app` detection, ephemeral conversion with
  private callback data, navigation allow-list, bridge script substitution/escaping,
  bridge token/event/size checks.
* Browser preview (`node scripts/ui-preview.mjs`, bot chat "Test Bot"), desktop and
  375×812 mobile: inline web-app button → frame with theme/viewport events, main button →
  popup → `popup_closed`, phone consent → `phone_requested sent`, cloud storage
  round-trip, write access cancelled, close; login consent with match codes → accept;
  Buy fallback message; game open and high scores; keyboard web-app button; ephemeral
  welcome message and its callback; named app link with consent; menu button and 🧩
  attachment menu shown; widget rendered with its script blocked.

## Not verified / left

* Nothing against live Telegram (no account): server behaviour, URL fragments
  (`tgWebAppData`, version) are used exactly as Telegram returns them.
* The desktop bridge transport (`fetch` no-cors POST from an https page to
  `http://mgbridge.localhost/` on Windows, `mgbridge://localhost/` on macOS/Linux) was
  not exercised in a real Tauri window here; WebKit may treat the custom scheme as mixed
  content on macOS/Linux.
* Android build not compiled in this environment (`cfg(mobile)` paths).
* `switchInlineQuery` with chat types does not show a chat picker (asks the user to pick
  a chat); share_score forwards without `with_my_score`.
* Inline-bot "switch to web view" results and the side menu (`in_side_menu`) are not
  wired; widget queries (`messages.getBotWidgetQueryAnswer`, public data refresh) not
  wired (widgets are static).
