# Feature parity matrix

Compared with the official Telegram Android, Desktop and Web apps and the
documented API. Last updated 2026-12-17.

- **Yes**: implemented on the real Telegram API.
- **Part**: works, with the limit in the notes.
- **No**: not implemented; see the notes or "Blocked" below.

"Yes" does not mean tested against Telegram's servers. Unit tests, the type
checker and the interface against a fake backend (`scripts/ui-preview.mjs`)
cover these features, but **nothing added on 2026-12-17 has been exercised with
a signed-in account** (issue PAR-01). The Android column is the same code as
desktop, built by CI and not run on a device for this update.

| Feature | Desktop | Android | Web | Notes |
|---|---|---|---|---|
| **Account** | | | | |
| Sign-in: phone, QR, two-step password | Yes | Yes | Yes | |
| Several accounts | Yes | Yes | No | |
| Profile: name, bio, username, photo | Yes | Yes | No | |
| Devices, sign out all others, website logins | Yes | Yes | No | |
| Privacy settings, blocked users | Yes | Yes | Yes | |
| Account self-destruct timer | Yes | Yes | No | |
| Change phone number, two-step password or recovery email | No | No | No | Blocked: a mistake can lock the account |
| **Chats** | | | | |
| List, pin, archive, mute, unread | Yes | Yes | Part | Web: no archive or mute |
| Folders: view | Yes | Yes | No | |
| Folders: create, edit, reorder, delete | Yes | Yes | No | Shared (link) folders are read-only |
| Drafts synced with other devices | Yes | Yes | Yes | Never uploaded from overlay chats |
| Join by link or username, join requests | Yes | Yes | Yes | |
| Leave, clear history, delete | Yes | Yes | Part | Web: clear and leave |
| `t.me` links open in the app | Yes | Yes | No | |
| **Messages** | | | | |
| Text, formatting, replies, quotes shown | Yes | Yes | Part | Web does not show quotes |
| Edit (formatting kept), delete, forward, pin | Yes | Yes | Yes | |
| Select several messages | Yes | Yes | No | |
| Photos, files, albums | Yes | Yes | Part | Web: 4 MiB per file. Silent or scheduled groups are sent one by one |
| Videos sent as playable video | No | No | No | Sent as files |
| Voice notes | Yes | Yes | Yes | |
| Round video messages: record | No | No | No | Playback works |
| Scheduled: list, edit, send now, delete | Yes | Yes | Part | Web cannot edit them |
| Reactions, live updates, who reacted | Yes | Yes | Part | Web: react only |
| Read date, readers, live ✓✓ | Yes | Yes | Part | Web: ✓✓ in the chat list |
| Search in chat and globally, jump to any message | Yes | Yes | Part | Web jumps within loaded messages |
| Polls and quizzes, translation | Yes | Yes | Part | Web: polls only |
| Stickers, GIFs, add a sticker set | Yes | Yes | Part | Web: send only |
| **Groups and channels** | | | | |
| Create; edit name, photo, description, link | Yes | Yes | Part | Web: create groups |
| Admins, permissions, bans, slow mode, log | Yes | Yes | No | |
| Invite links, join requests, add members | Yes | Yes | No | |
| Topics: read, send, create, edit, pin, delete | Yes | Yes | No | Web hides forum groups |
| Channel posts, views, comments | Yes | Yes | Part | Web: no comments |
| Sponsored messages (required by the API terms) | Yes | Yes | Yes | Channels and bots |
| Boosts, statistics, giveaways | No | No | No | |
| **Bots** | | | | |
| Buttons, keyboards, commands, start links | Yes | Yes | Part | Web: buttons only |
| Inline bots | Yes | Yes | No | |
| Mini apps, games, login and payment buttons | No | No | No | The button says so |
| **Stories** | | | | |
| View, like, post a photo, delete | Yes | Yes | No | No video posting, editing or archive |
| **Calls, secret chats, money** | | | | |
| Voice, video and group calls, screen sharing | No | No | No | Blocked: needs Telegram's call library |
| Secret chats | No | No | No | Blocked: a separate protocol, device-bound |
| Payments, Stars, gifts, Premium purchase | No | No | No | Use an official app |
| MelloGram end-to-end overlay | Yes | Yes | Demo | Not a Telegram secret chat |

## Blocked

- **Calls.** Telegram calls need `tgcalls`/WebRTC with signalling, native audio
  and video on each platform. That is a separate project, not an API call.
- **Secret chats.** grammers does not implement them, and a home-made version
  would need a security review before anyone relied on it.
- **Two-step password and phone number changes.** Getting the password proof
  wrong can lock people out, and it cannot be tested without a spare account.
- **Payments.** Deliberately left to Telegram's own apps.
