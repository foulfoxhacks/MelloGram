# Feature parity matrix

Compared with the official Telegram apps: Telegram Desktop v7.5.3 and Telegram
Android 13.4.6 (both December 2026), on API layer 233. Last updated
2026-12-22. Area reports with details are in `AUDIT/parity/`.

- **Yes**: implemented on the real Telegram API.
- **Part**: works, with the limit in the notes.
- **No**: not implemented; see the notes.

"Yes" does **not** mean tested against Telegram's servers. Unit tests, clippy,
the web client's test suite and the interface against fake backends
(`scripts/ui-preview.mjs`, `services/web-client` preview) cover these
features. **Nothing added in December 2026 has been exercised with a
signed-in account** (issue PAR-01). Android is the same code as desktop and
has not been built or run on a device for this update.

| Feature | Desktop | Android | Web | Notes |
|---|---|---|---|---|
| **Account** | | | | |
| Sign-in: phone, QR, two-step password | Yes | Yes | Yes | |
| Several accounts | Yes | Yes | Yes | |
| Profile: name, bio, username, photo | Yes | Yes | Yes | |
| Video profile photos (you, groups, channels) | Yes | Yes | No | |
| Devices, sign out others, website logins | Yes | Yes | Yes | |
| Privacy settings, blocked users | Yes | Yes | Yes | |
| Account self-destruct timer | Yes | Yes | Yes | |
| Two-step password: set, change, hint, recovery email, forgot, 7-day reset, turn off | Yes | Yes | Part | Web: set, change and turn off |
| Change phone number | Yes | Yes | Yes | |
| Login email, passkeys | Part | Part | No | Passkeys can be listed and removed, not created |
| **Connection** | | | | |
| SOCKS5, HTTP, MTProto (dd/ee) proxies, links, latency, auto-switch | Yes | Yes | No | The browser can't use a proxy; the relay is the web's connection |
| WEB proxy (tdesktop 7.1) | Part | Part | No | Links can be saved and shared; connecting through one is not built |
| Sponsored proxy channel | Yes | Yes | No | Required by Telegram's terms |
| Connection status, data saver, auto-download per network | Yes | Yes | No | |
| Restore open chats, scroll, panels, windows on relaunch | Yes | Part | No | Chat windows are desktop only |
| **Chats** | | | | |
| List, pin, archive, mute, unread | Yes | Yes | Yes | |
| Folders: view, create, edit, reorder, delete | Yes | Yes | Yes | Shared (link) folders are read-only |
| Communities | Yes | Yes | No | No search across a community |
| Drafts synced with other devices | Yes | Yes | Yes | |
| Join by link or username, join requests | Yes | Yes | Yes | |
| Leave, clear history, delete | Yes | Yes | Yes | |
| `t.me` links open in the app | Yes | Yes | Yes | `tg://` links from outside the app are not registered with the OS |
| **Messages** | | | | |
| Formatting, replies, quotes, expandable quotes | Yes | Yes | Yes | |
| Rich text editor (shortcuts, Markdown paste, lossless edit) | Yes | Yes | No | |
| Rich messages: headings, lists, tables, buttons, files | Yes | Yes | No | Photo blocks show a placeholder |
| Edit, delete, forward, pin, multi-select | Yes | Yes | Yes | |
| Photos, files, albums, files over 4 MiB | Yes | Yes | Yes | |
| Videos sent as playable video, with trim, quality and cover | Yes | Yes | No | Re-encoding runs in real time in the webview |
| Music with title/performer, playlist player | Yes | Yes | No | |
| Voice notes | Yes | Yes | Yes | |
| Round video messages: record and play | Yes | Yes | No | |
| Self-destructing and view-once photos and videos | Yes | Yes | No | |
| Dictation (speech to text into the composer) | Yes | Yes | No | |
| Scheduled: list, edit, send now, delete | Yes | Yes | Yes | |
| Reactions, who reacted, readers, read date | Yes | Yes | Yes | |
| Search in chat and globally, jump to any message or date | Yes | Yes | Yes | |
| Polls and quizzes, translation | Yes | Yes | Yes | |
| Stickers, GIFs, sticker set management | Yes | Yes | Yes | Custom emoji show their fallback emoji |
| **Groups and channels** | | | | |
| Create; edit name, photo, description, link | Yes | Yes | Yes | |
| Admins, permissions, bans, slow mode, admin log | Yes | Yes | Yes | |
| Invite links, join requests, add members | Yes | Yes | Yes | |
| Topics: read, send, create, edit, pin, delete | Yes | Yes | Yes | |
| Channel posts, views, comments | Yes | Yes | Yes | |
| Welcome messages | Part | Part | No | Can be set; new members don't see them in MelloGram yet |
| Statistics, boosts | Yes | Yes | No | |
| Giveaways | Part | Part | No | Viewing only |
| News feed | Part | Part | No | No API in layer 233; built from your channels plus recommendations |
| Sponsored messages (required by the API terms) | Yes | Yes | Yes | |
| **Bots** | | | | |
| Buttons, keyboards, commands, start links | Yes | Yes | Yes | |
| Inline bots | Yes | Yes | Yes | |
| Mini apps (all entry points), attachment-menu bots | Yes | Part | No | Desktop: separate window with no permissions. Android: sandboxed frame |
| Games, high scores | Yes | Yes | No | |
| Login buttons | Yes | Yes | No | |
| HTML widgets, invisible bot messages | Yes | Yes | No | Bot HTML profile pages have no API in layer 233 |
| **Stories** | | | | |
| View, react, reply | Yes | Yes | Part | Web: viewing |
| Post photo and video, privacy lists, edit, archive, albums, viewers | Yes | Yes | No | |
| **Calls** | | | | |
| One-to-one voice and video | Yes | Yes | No | WebRTC in the webview. **Calls with official apps are unverified** (see calls.md) |
| Video chats, live streams, screen sharing | Yes | Part | No | Screen sharing is desktop only |
| **Secret chats** | Part | Part | No | Experimental, off by default, needs an external security review |
| **Money** | | | | |
| Stars: balance, history, buy, pay invoices, subscriptions | Yes | Yes | Part | Web: balance, history, subscriptions, paying invoices |
| Card payments, receipts | Yes | No | No | The provider's page opens in a separate window; Android has no second window yet |
| Paid media, Star reactions, revenue | Yes | Yes | No | |
| Gifts, Premium, gift codes | Yes | Yes | Part | Web: received gifts and gift codes. Upgrade, transfer and resale are not built |
| TON balance and history | Part | Part | No | View only; Gram staking has no API in layer 233 |
| MelloGram end-to-end overlay | Yes | Yes | Demo | Not a Telegram secret chat |

## Still blocked or out of reach

- **Live verification.** Everything above needs a run with a signed-in test
  account (PAR-01), plus a real proxy, a real call with an official app, and
  a device build for Android.
- **Calls with official apps** depend on both sides agreeing on a call
  protocol version. Group calls go through Telegram's servers and are more
  likely to work.
- **Secret chats** need an external security review before the experimental
  label comes off.
- **No API in layer 233:** bot HTML profile pages, Gram staking, a server-side
  News feed.
- **Not possible from a third-party app:** sending TON (the wallet key stays
  on the phone), creating telegram.org passkeys.
