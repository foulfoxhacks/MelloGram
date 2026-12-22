# Connectivity parity: proxies, restore, dictation, connection status

Branch `worktree-agent-a8f9bbc51c97e9cda`. Two agents built this. The first
one wrote the proxy transport, relay and backend commands (commits `bf80b34`,
`c8f844b`). The second one wrote the UI, calls wiring, chat windows,
dictation UI, fake backend and this report. Nothing here has been tested
against Telegram's servers or a real proxy. There was no account and no proxy
to test with. Every protocol path was tested only against loopback fakes in
unit tests.

## What was built

### Proxies (Settings → Proxy)
- **Types.** SOCKS5 (with optional username and password), HTTP CONNECT
  (with optional username and password), MTProto with plain, `dd` (random
  padding) and `ee` (fake TLS) secrets, and WEB (saved and shared only; see
  below). Secrets are accepted as hex or as base64/base64url.
- **How it connects.** grammers 0.12 can only dial through `socks5://`. So
  every route goes through a loopback SOCKS5 relay
  (`crates/mellogram-telegram/src/proxy/relay.rs`), which needs per-run
  random credentials and accepts only loopback peers. The relay opens the
  real upstream and does the obfuscation itself: obfuscated2 (`obfs.rs`),
  padded intermediate, and fake-TLS ClientHello/HMAC (`faketls.rs`). DC ids
  come from `help.getConfig`, with a built-in table as fallback.
  Switching proxies takes effect at once: the open connections are closed
  and grammers reconnects. Only the first switch from a direct connection
  needs one reconnect, and the UI asks before doing it.
- **Proxy list.** Add by hand or by pasting a link, edit, delete (with a
  confirmation), "Use proxy" toggle, radio to pick one. Passwords and
  secrets are kept in the sealed secret store (`proxy:<id>`), never in
  `connectivity.json`. Status labels follow Telegram's wording: Connected,
  Available (ping: N ms), Unavailable, Not checked.
- **Ping.** `req_pq_multi` → `resPQ` round trip to DC 2 through the proxy,
  for one proxy or all of them. This also proves the secret is right.
- **Auto-switch.** When the selected route fails, the relay tries the
  others, fastest working one first. A selected route that failed within the
  last 2 minutes is tried after the working ones, so reconnects don't each
  wait 10 s for it to time out. The UI re-checks every proxy (at most once
  a minute) while the app stays in "Connecting…" for more than 8 s.
- **Links.** `tg://proxy`, `tg://socks`, `tg://webproxy`, `t.me/proxy`,
  `t.me/socks` and `t.me/webproxy` (also `telegram.me` and `telegram.dog`).
  A clicked link anywhere in the app, or one typed into "Open link", opens
  Telegram's "Proxy server" dialog. The dialog shows server, port and type
  with the secret hidden, then offers Connect proxy or Cancel.
  `socks5://`, `socks5h://` and `http://` URLs are accepted in the add form.
- **Sharing.** Link or QR code, shown only after a warning that the link
  contains the secret.
- **`proxy.use_for_calls`.** The setting exists and is wired.
  `call_capabilities.relay_only` (in `calls.rs`; the TODO is removed) is now
  true only while "Use proxy for calls" is on and a proxy is in use. The
  older single SOCKS5 setting also counts. `calls.js` reloads its
  capabilities on `mg:proxy-changed`. **Difference from Telegram:**
  tgcalls can carry calls through a SOCKS5 proxy, but a WebRTC call in a
  webview cannot. The closest equivalent is to force TURN-relay-only
  calls, so the peer never sees your address. The settings UI says this.
- **Sponsored channel.** The relay calls `help.getPromoData` and caches the
  answer until `expires` (minimum 1 min, maximum 1 h). It asks again after
  a proxy change. While the proxy is in use, the proxy's channel is pinned
  at the top of the chat list with a "Proxy sponsor" label. This works even
  when you are not subscribed (it gets its own row). It cannot be hidden: the
  context menu offers only Open and Proxy settings, and the backend refuses
  `help.hidePromoData` for it. Opening it shows a line saying the proxy owner
  chose it. A public service announcement from the same call gets a "PSA"
  label and can be hidden.
- **Older setting.** The single SOCKS5 URL in Network & Tunnels still
  works. It is used, through the relay, while "Use proxy" is off.

### WEB proxy (Telegram Desktop 7.1)
The wire format is public. tdesktop's proof-of-concept server repository
`telegramdesktop/tproxy-server` has a `PROTOCOL.md`, which I checked through
the GitHub API during this work. It defines:
- the link format `t.me/webproxy?server=&secret=`, with a `0x70`-marked
  base64url secret for base-path deployments;
- the bridge capability, `HMAC-SHA256(secret, "tdesktop-web-proxy-bridge-v1\n" + host)`;
- the frame header `type:u8 | stream_id:u24 | length:u32`, with OPEN, DATA,
  CLOSE, WINDOW, PING, PONG, HELLO, WELCOME and BYE frames.

MelloGram implements and tests secret decoding, the capability, the bridge
URL and the frame codec (`proxy/webproxy.rs`). **MelloGram does not connect
through WEB proxies yet.** The carrier is not implemented: the hidden bridge
webview with the `TelegramWebProxy` object, session tokens, and HTTPS
long-poll or WebSocket lanes. WEB proxies can be saved, listed and shared.
They are marked "Not supported yet" everywhere, cannot be selected, and the
relay skips them.

### Connection status
- Above the chat list on desktop, and in place of the app title on the
  phone layout: "Waiting for network…" (from `navigator.onLine`),
  "Connecting…" or "Connecting to proxy…" (from `connection_status`:
  no live client, a stale update loop, or the relay carrying no
  connections), and "Updating…" while the chat list reloads after a
  reconnect.
- A shield button next to the "Messages" heading appears while a proxy is
  set. It is dimmed while connecting and opens Proxy settings.
- Network type: `navigator.connection.type` where available (Android
  WebView). Otherwise `effectiveType`, where 2g and 3g count as mobile data.
  It is shown in Settings → Data & Network.

### Data saver and auto-download per network (Settings → Data & Network)
- Data saver: nothing downloads or autoplays by itself.
- "Follow the system data saver" uses the Save-Data hint (`navigator.connection.saveData`).
- Separate auto-download limits for Wi-Fi/Ethernet and for mobile data, and
  an "autoplay GIFs and video stickers on mobile data" setting. `media.js`
  uses them through `Connectivity.autoDownloadMb` and
  `Connectivity.autoplayOk`.
- Until the user saves this page, the Wi-Fi limit follows the existing
  Media & Storage limit, so existing installs keep their choice.
- **Difference from Telegram:** Telegram sets limits per media type for
  each network. MelloGram only ever auto-downloads photos, stickers and GIFs
  (videos and files always wait for a tap), so there is one limit per
  network.

### Restore windows and chats on relaunch (Settings → Windows & Restore)
- On by default, as in tdesktop. Per account it remembers the open chat,
  the scroll position (the message at the top and its pixel offset; none when
  at the latest messages) and whether the info panel was open. The UI
  restores these after the chat list loads. It waits on a timer rather than
  `requestAnimationFrame`, which never fires while the window starts hidden
  in the tray.
- Desktop: the main window's size, position and maximised state.
- **Detached chat windows (new).** On desktop, right-click a chat and choose
  "Open in new window". The chat opens in its own window
  (`chat-<account>-<id>`, `index.html?chat=<id>`) with the same interface
  showing only that chat. Open chat windows and their geometry are
  remembered and reopened on the next launch. A window the user closes is
  forgotten. Windows destroyed because the main window closed are kept.
  Closing the main window closes them.
- **Security.** Chat windows pass `bots::main_window_only` (labels are
  strictly parsed; `miniapp-*` stays blocked). They have a capability entry
  (`chat-*` in `capabilities/default.json`). They may only navigate to
  MelloGram's own bundled pages (`restore::app_page`).
- Turning the setting off deletes `restore.json` except the switch itself.
- Within one run, the account switcher's sessionStorage restore
  (`accounts.js`) still wins.

### Dictation (composer 🗣 button)
1. The webview's `SpeechRecognition` / `webkitSpeechRecognition` when it
   works. Results appear live. If the engine exists but refuses to run
   (WebView2 and many Android WebViews do this), that is remembered for the
   session and step 2 is used.
2. Otherwise, on a Premium account: record WebM/Opus (2 minutes at most),
   stage it, remux it to Ogg, and send it to `messages.transcribeAudioFile`.
   Pending results are completed by `updateTranscribedAudioFile`. **This
   differs from the brief:** it does not upload as a voice message and call
   `messages.transcribeAudio`, because that would send a message to the chat.
   `transcribeAudioFile` exists in layer 233 for exactly this purpose and
   sends nothing.
3. Otherwise: a clear explanation, with an option to try Telegram's free
   trial transcriptions. Telegram's refusal (`PREMIUM_ACCOUNT_REQUIRED`) is
   explained in plain words.

The text is inserted at the cursor in the composer. It is **never sent**.
Cancelling, or switching chats while transcribing, drops the result.

## Wiring
- Commands (`app/src-tauri/src/proxy.rs`, `restore.rs`, `dictation.rs`):
  `proxy_settings`, `proxy_parse_link`, `proxy_save`, `proxy_remove`,
  `proxy_select`, `proxy_set_options`, `proxy_check`, `proxy_share_link`,
  `proxy_reconnect`, `proxy_for_calls`, `proxy_promo`, `proxy_hide_promo`,
  `connection_status`, `get_data_prefs`, `set_data_prefs`,
  `auto_download_limit`, `restore_get`, `restore_save`,
  `restore_set_enabled`, `open_chat_window`, `dictation_transcribe`.
- UI: `app/ui/connectivity.js`, `restore.js`, `dictation.js`,
  `connectivity.css`. Mobile is handled through the phone app bar status,
  touch-sized proxy actions, and chat windows hidden on mobile.
- Fake backend (`scripts/ui-preview.mjs`): there is a stateful handler for
  every command above. Restore state persists in localStorage so a reload
  shows it working.
- Small edits to shared files:
  - `lib.rs`: registrations; the window-event handler skips non-main
    windows; closing the main window closes chat windows.
  - `bots.rs`: the guard accepts chat windows.
  - `calls.rs`: `relay_only`.
  - `calls.js`: re-reads capabilities.
  - `media.js`: per-network limit and autoplay.
  - `actions.js`: proxy links in Open link.
  - `settings.js`: two hint texts.
  - `index.html`: tags.
  - `capabilities/default.json`: `chat-*`.
  - `crates/mellogram-telegram/src/lib.rs`: `via_relay`, the dictation
    update hook.

## Verified
- Unit tests:
  - link parsing for every format;
  - secrets (hex and base64);
  - the obfuscated2 round trip;
  - fake-TLS hello signing and server-reply verification;
  - padding stripping;
  - DC mapping;
  - candidate order, including the new failed-selected demotion;
  - loopback end-to-end through the relay to fake MTProxy servers (plain,
    dd, ee), a SOCKS5 relay with credentials, and an HTTP CONNECT handshake;
  - WEB proxy capability and frames;
  - relay config order;
  - calls routing;
  - data-saver profiles and seeding;
  - restore views, chat windows, label parsing and allowed navigation;
  - dictation update delivery (early and late);
  - Telegram error descriptions.
- In the UI preview (fake backend, desktop and 375 px phone layout):
  - the proxy page, add from a clicked `t.me/proxy` and `tg://socks` link,
    the selected proxy and the sponsor row pinned at the top;
  - Connecting… and Updating… in the sidebar and the phone app bar;
  - the Data & Network page;
  - a restored chat, scroll anchor and info panel after a reload;
  - a chat window (`?chat=`) showing only the chat;
  - the dictation Telegram path (recording, upload, transcription inserted
    into the composer, no `send_message` call);
  - the non-Premium explanation;
  - a refused microphone leading to a clear message.

## Not verified / left
- No traffic has gone through a real proxy or to Telegram. Not verified:
  - fake-TLS and padded-intermediate compatibility with real MTProxy
    servers (mtg, the official MTProxy);
  - the `help.getConfig` DC learning;
  - `help.getPromoData` behaviour.
- The WEB proxy carrier is not implemented (see above).
- Calls cannot travel through the proxy itself (WebRTC limitation); this is
  relay-only instead.
- Chat windows were not run in a real Tauri build. Not checked: the
  `on_navigation` filter with WebView2's `http://tauri.localhost` origin,
  that geometry restores on HiDPI, and that two webviews share the event
  stream cleanly. Every window receives `mg://event`, so each one renders
  updates.
- There is no OS-level `tg://` protocol registration. Proxy links work
  inside the app only.
- Real `SpeechRecognition` was not exercised: the preview pane blocks the
  microphone. The WebView2 and Android WebView behaviour is from their
  documentation, not tested here.
- The web client (`services/web-client`) has none of these features.
