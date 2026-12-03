# Telegram's libraries — what MelloGram ports, and how

Date: 2026-12-03. Source: the submodules of
[telegramdesktop/tdesktop](https://github.com/telegramdesktop/tdesktop) `.gitmodules`
(Desktop App Toolkit libraries live under [desktop-app](https://github.com/desktop-app),
call and widget libraries under [TelegramMessenger](https://github.com/TelegramMessenger)).

## Licensing

| Library family | License | What it means for MelloGram (GPL-3.0-or-later) |
|---|---|---|
| Desktop App Toolkit (`lib_ui`, `lib_base`, `lib_lottie`, `lib_storage`, `lib_spellcheck`, `lib_translate`, `lib_qr`, `lib_webrtc`, `lib_webview`, `lib_rpl`, `lib_crl`, `lib_tl`) | GPL-3.0-or-later (`desktop-app/legal/LEGAL`) | Compatible. Code *derived* from it must keep "Copyright (c) The Desktop App Toolkit Authors" next to MelloGram's notice. |
| `tgcalls` | LGPL-3.0 | Compatible; derived parts stay LGPL-3.0 inside the GPL build. |
| `libprisma` (Prism grammars), nayuki `QR-Code-generator`, `xxHash`, `lz4`, `zxcvbn-c` | MIT / BSD | Compatible with attribution. |

**Approach.** MelloGram re-implements *behaviour* in Rust (or in its own JS for
the UI), on maintained Rust crates where they exist, instead of translating C++
line by line. That keeps the code MelloGram's own; where a design is closely
followed, the file says which library it follows.

## Library → MelloGram plan

Ordered by value to users ÷ effort. "Gap" refers to the parity map.

| # | Telegram library | What it does there | MelloGram approach | Gap it closes | Effort |
|---|---|---|---|---|---|
| 1 | `lib_translate` | Calls `messages.translateText` and shows the result | Rust command on grammers' raw invoke; "Translate" in the message menu, language picker | Translation (missing everywhere) | S |
| 2 | `libprisma` (MIT, Prism grammars) | Syntax highlighting for ```` ```lang ```` blocks | UI: vendored Prism.js (MIT) highlights `pre` entities; Rust side unchanged | Code blocks look like Telegram/Discord | S |
| 3 | `lib_spellcheck` (+ hunspell, cld3) | Spell-check and language detection in the composer | Composer uses the platform's spell-checker (WebView2, WebKitGTK/enchant, WKWebView, Android); Rust `spellbook` (Hunspell-compatible) + `whatlang` only if a platform lacks one | Spell-check (missing) | S |
| 4 | `zxcvbn-c` | Password strength for 2-step passwords | **Done:** Rust `zxcvbn` crate scores the app-lock PIN as it is typed and refuses score 0; the PIN hash moved to Argon2id (old hashes upgrade on the next unlock) | Security UX | S |
| 5 | `lib_qr` (nayuki QR) | QR login and link QR codes | **Done:** Rust `qrcodegen` (nayuki's own Rust port) draws an SVG QR for chat/channel links in chat info; only `https://` and `tg://` links are encoded | Share profiles by QR | S |
| 6 | `lib_storage` | Encrypted binlog cache for media and messages | **Done (media):** every cached photo, video, sticker, file and avatar is sealed in 64 KiB XChaCha20-Poly1305 chunks (`ametherian_truee2e::SealedStream`, key from the device key, file name bound in) and served to the webview by the `mgmedia:` protocol, which decrypts only the requested byte range (`no-store`). Old plaintext cache files are deleted at start. MelloGram keeps no message cache on disk, so there is nothing else to seal | Privacy: nothing readable on disk | M |
| 7 | `lib_ui/text` (entities, `spoiler_mess`, custom emoji) | Text layout, animated spoilers, custom emoji | Already rendered in the webview; add the particle spoiler effect (canvas) and **custom emoji** via `messages.getCustomEmojiDocuments` + the existing sticker renderer | Premium custom emoji show as ✨ today | M |
| 8 | `lib_lottie` (rlottie) | Animated stickers/emoji, cached frames | Keep lottie-web in the UI; for tray/notification previews use `velato` (pure-Rust Lottie) | Sticker previews outside the webview | M |
| 9 | `MicroTeX`, `cmark-gfm` | Formula and Markdown rendering | Vendored KaTeX (MIT) for math in messages; `pulldown-cmark` for pasted Markdown → entities | Eye-catching for technical communities | M |
| 10 | `libfido2`, `libcbor`, `webauthn` | Passkeys / security-key sign-in | `ctap-hid-fido2` (desktop) for **unlocking MelloGram with a security key**; passkey sign-in where Telegram offers it | Uncommon 2FA (task #16) | M |
| 11 | `twidget` + `widget-sandbox` + `nova-safe` | Telegram's new no-network HTML widgets inside messages, run on Nova (a Rust JS engine) | Render widgets in a network-less sandboxed iframe in the webview first; evaluate embedding Nova in Rust later | New Telegram feature; striking in chat | M–L |
| 12 | `lib_webrtc` + `tgcalls` (+ `tg_owt`) | 1:1 and group voice/video calls | Phase 1: voice messages (Opus via `audiopus` + `ogg`) to build the audio pipeline. Phase 2: group voice chats (`phone.joinGroupCall` JSON + WebRTC via `str0m`). Phase 3: 1:1 calls (tgcalls v2 signalling, e2e key exchange) | Calls (missing) | L–XL |
| — | `lib_base`, `lib_rpl`, `lib_crl`, `lib_tl`, `codegen`, `lib_webview`, `GSL`, `range-v3`, `expected` | Qt/C++ infrastructure | Not ported: Tokio, Rust std, grammers' TL codegen and Tauri already cover these | — | — |
| — | `hime`, `nimf`, `fcitx5-qt`, `kimageformats`, `kcoreaddons`, `xdg-desktop-portal` | Linux input methods and image formats for Qt | Not needed: the webview and OS handle IME and image formats | — | — |

## What to build first

1. Translation (1), code highlighting (2), spell-check (3): small, visible, no new risk.
2. Encrypted cache (6) and security-key unlock (10): privacy and security people notice.
3. Custom emoji and animated spoilers (7), math (9), widgets (11): the "looks better
   than stock" work that draws people over from Discord.
4. Voice messages, then group voice chats (12): the long road to calls.
