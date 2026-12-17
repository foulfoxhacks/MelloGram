## More of Telegram, in the app — 2026-12-17

- Scheduled messages: see them per chat, edit, send now or delete.
- Drafts follow you between devices, like in Telegram's own apps. Unsent text is now saved to your Telegram account when you switch chats; Settings → Telegram Account turns that off. Chats that use the end-to-end overlay never upload drafts.
- Settings → Telegram Account: name, bio, username, photo, inactivity timer and websites signed in with Telegram. Settings → Chat Folders: create, edit, reorder and delete folders.
- Pictures are sent as photos, and several at once as an album. Tick "Send as files" to keep full quality.
- Links to Telegram chats, posts and invites open inside MelloGram. Invites show what you would join first.
- Jump to any message, however old: replies, pins, search results and mentions load the right part of the chat.
- Bots: buttons under messages, reply keyboards, commands, start links and inline bots such as @gif.
- Groups and channels: edit name, photo, description and public link, protected content, signatures, topics, invite links, join requests, adding members, leaving and deleting. Comments open under channel posts.
- Contacts: add by phone number, edit and remove. Auto-delete timers per chat.
- Select several messages to copy, forward or delete. Message → Info shows read time, readers and who reacted.
- Stories: watch, like, post a photo and delete. Opening a story tells its author, as in Telegram's apps; they can be hidden in Settings → Telegram Account.
- Channels and bots show Telegram's sponsored messages, which its API terms require of other apps.
- Read ticks, reactions, drafts and unread counts update live.
- Fixed: editing a message no longer drops its formatting. A brief connection error no longer stops new messages until a restart.
- Web client: channels, photos and files up to 4 MiB, scheduled messages, drafts, bot buttons, joining by link and leaving chats. Editing keeps formatting there too.

## Clicks, streaming and dependencies — 2026-12-11

- Click Actions plugin: choose what double-click does on a message (edit your own and reply to others by default, or reply, react, copy) and what Shift+click does (delete your own message, with or without asking).
- Streamer Mode plugin: blurs phone numbers, chat list previews and, optionally, @usernames while you share your screen. Ctrl+Shift+S toggles it and a badge shows when it is on.
- Message Link Previews plugin (on by default): a Telegram message link (t.me/name/123 or t.me/c/…/123) shows the message it points at, and clicking the preview opens that chat at the message.
- Small text files (code, logs, JSON, YAML and the like, up to 256 KB) get Copy text and Preview buttons, so you can read them without saving.
- Voice messages get a Save button, like music and files.
- Settings → Media → Always load full-quality photos loads every photo at full size as you scroll, whatever the auto-download limit.
- Plain Folder Icons plugin: one folder icon for every folder in the side rail.
- Switching accounts brings each account back to the chat it had open (remembered for this window session only).
- Updated ureq, hmac, sha1, sha2, argon2, jiff, getrandom and base64. App lock PINs set before the argon2 update keep working.
- Theme downloads now give up after 30 seconds instead of waiting forever.

## Android that feels like Android — 2026-12-10

- The Android app keeps its phone layout in landscape, on large phones, foldables and tablets, instead of falling back to the desktop layout. Tablets and unfolded foldables show the chat list and the chat side by side, touch-first.
- Landscape phones get slimmer bars so messages keep the room.
- The chat list on phones drops the desktop header: accounts move to the app bar and a floating pencil button starts a new chat, group or channel.
- Swipe a message left to reply, and swipe right from the left edge to go back to your chats.
- A jump-to-latest button appears when you scroll up, with a count of messages that arrived meanwhile.
- Unsent text stays with its chat and shows as a draft in the list (kept in memory only).
- Pin chats to the top of the list (long-press or right-click a chat).
- Messages are grouped under "Today", "Yesterday" and weekday headings.
- Desktop: the chat info panel now runs the full height of the window next to the left rail.
- Desktop: a folder rail down the left edge lists your Telegram folders with unread counts.
- Keyboard, like Telegram Desktop: ↑ edits your last message, Ctrl+↑/↓ picks a message to reply to, Esc cancels the reply, Ctrl+Home goes to the first message.
- Reply previews show when the quoted message was sent; Ctrl+click reveals every spoiler.
- MelloGram asks before opening a text link whose label hides where it goes.
- Videos can pop out into picture in picture.
- Notifications: optionally one per chat until you come back, and an unread count on the dock / launcher icon.
- Diagnostics shows how long startup took.
- New plugins: Web Search, Insert Time, Hide Blocked, Colour-safe Status, Format Preview, Quick Mention, Name Colours, Blur Media and Quick Reactions.
- serde_json updated for three new advisories.

## Fewer Telegram errors — 2026-12-04

- No more stack of "FLOOD_WAIT caused by messages.getDialogs" errors. The chat list is loaded once at a time and reused for a few seconds; the check for chats you lost access to runs at most every two minutes; and short flood waits from Telegram (up to a minute) are waited out instead of shown.
- "server msgkey mismatches with ours" no longer reaches the screen: a reply that cannot be decrypted drops that connection, and the request is sent again on a new one.
- Errors read as sentences, and the same message repeated shows once with a count.
- The web client waits out flood limits up to a minute too, and says how long to wait when one is longer.
- The Telegram API hash is no longer in the repository; builds and the web client get it from a secret.

## MelloConnect, MelloStats and MelloZone — 2026-12-04

- MelloConnect (Settings → MelloConnect) lists every service MelloGram talks to besides Telegram, with its status, what it can access, how it connects, troubleshooting, and configure or disconnect buttons.
- WakaTime works end to end: enter the key in MelloConnect (kept in the sealed secret store), and heartbeats go out at most every two minutes while you use MelloGram.
- Diagnostics gains a service health check with a response-time graph, and the traffic log: totals, data by destination, latest exchanges, CSV export and clear.
- MelloZone: community pages for public Telegram groups and channels on MelloID, with roles, announcements, reports and analytics. A chat can be linked only by its owner or an admin, as confirmed by the Telegram Bot API.
- The chat info panel can look up a public group or channel on MelloZone when you ask; only its username is sent.

## App lock factors, security gates and live layouts — 2026-12-04

- App lock can ask for an authenticator code after the PIN, with ten one-time recovery codes, and a duress PIN that wipes local data and signs out.
- CI now fails on licence or source problems (cargo-deny), clippy warnings and committed secrets (gitleaks). chrono was replaced with jiff.
- Layout styles switch instantly, without a restart.
- Photos and avatars that fail to load are retried, and failures show up under Diagnostics → Media.
- The web client shows photos inline, and pinned messages show their text.

## Accounts, admin tools and MelloID profiles — 2026-12-04

- Multiple Telegram accounts: add, switch and remove.
- Group admin tools: members, ban, restrict and remove, admin rights, default permissions, slow mode and recent actions.
- MelloID profiles gain pronouns, member since, MelloID-issued badges and a full data download.

## Pickers, voice messages and parity — 2026-12-03

- Sticker, GIF and emoji pickers; polls; global search; contacts; new groups and channels; shared media; forum topics; Telegram privacy settings. On desktop, Android and the web client.
- Voice messages: record and send as Telegram voice notes.
- The media cache is encrypted on disk.
- App lock PINs are hashed with Argon2id and checked for strength.
- Translation, code highlighting and spell-check; formatting, replies, reactions, edit and delete, forwarding, pins, search, mute and archive.
- Community layout: server rail, direct-messages column and account panel.
- Attach files and photos from desktop and Android.

## Chat folders, QR login and the web client — 2026-11-28 to 2026-12-02

- Chat folders as filter chips, QR code login, read receipts and profile photos.
- A browser client at wc.mellogram.foulfoxhacks.dev with a real MTProto connection.
- Network & Tunnels page for Tor, SOCKS5, WireGuard and Tailscale.
- Send Later, the traffic log backend, the activity tracker and global badges.
- Update checker, signed Android bundle and dependency audit.

## Login code delivery and resend — 2026-11-27

- Invoke `auth.sendCode` directly so the login screen can report the actual delivery channel: another signed-in Telegram session, SMS, a phone call, email, or Fragment. Third-party clients can be refused SMS entirely, so "we sent a code" was often false.
- Added "Resend code" using `auth.resendCode` with the `next_type` Telegram nominates, plus a countdown from the server's `timeout`.
- Added "Use a different number", which clears the pending login locally and cancels the code with `auth.cancelCode`.
- Phone numbers are normalised to E.164 on the backend before `auth.sendCode`; common RPC errors (flood limits, invalid or published API ID, banned numbers, SMS creation failures) now explain the next step.
- Handled `auth.sentCodeSuccess` (previously a panic) and `auth.sentCodePaymentRequired`, and replicated the private post-sign-in session setup for the raw `auth.signIn` path.

## Steam OpenID verification hardening — 2026-11-27

- Added a testable Steam OpenID response validator for exact return URL, signed identity fields, SteamID64, allowed OP endpoint, and recent nonce checks.
- The callback uses the validated OP endpoint for server-side check_authentication.
- Expanded connection visibility and disconnect endpoints to include Steam.
- Added a distinct steam-openid verification issuer marker.

## MelloID Steam account linking — 2026-11-27

- Added Steam Community OpenID 2.0 linking with callback assertion verification and nonce replay protection.
- Added optional Steam Web API player summary enrichment; account verification does not require a Steam Web API key.
- Added Steam to verified public connections and dashboard privacy controls.

## MelloID verified connections — 2026-11-27

- Added GitHub OAuth account linking (read:user) and Discord OAuth account linking (identify).
- Bound one-time PKCE connection requests to the signed-in Telegram session.
- Stored stable provider account IDs and public profile metadata only; provider tokens are not persisted.
- Added per-provider visibility toggles and disconnect controls.
- Added verified external accounts to public profiles only from owner-bound D1 records.
- Added database uniqueness constraints to prevent one external account being linked to multiple MelloID owners.

## MelloID Public Profiles service scaffold — 2026-11-27

- Added a Cloudflare Worker/D1 service with Telegram OpenID Connect login and PKCE.
- Added owner-only publishing, unique profile handles, public/unlisted/private visibility, and public projection filtering.
- Added dashboard import from MelloGram JSON exports and public profile pages.
- Sanitized uploaded connection verification and badge awards so profile imports cannot forge trust.
- Added Node.js tests for profile validation, public filtering, unsafe links, and trusted badge stripping.

## MelloID profile appearance presets — 2026-11-27

- Added six built-in profile themes, five avatar frame styles, and five profile effects.
- Added allowlisted appearance validation so exported profiles cannot inject arbitrary classes or scripts.
- Included selected theme/frame/effect presets in live preview and static HTML exports.

## MelloID modular profile widgets — 2026-11-27

- Added reorderable Games, Music, Projects, Communities, Activity, About and Custom Link widgets.
- Added per-widget visibility, bounded item content and safe HTTP(S) links.
- Included enabled widgets in static public profile exports.
- Added validation tests for widget item limits and URL schemes.

## MelloID collectible badges and native RPC example — 2026-11-27

- Added up to 24 self-curated collectible badges with bounded titles/descriptions and per-badge visibility.
- Preserved issuer-awarded badges and verified connections during ordinary profile edits.
- Added a dependency-free Node.js MelloRPC client example with automatic lease refresh.
- Extended CI JavaScript syntax checks to the profile editor and RPC sample client.

## MelloRPC local IPC service — 2026-11-27

- Added opt-in native MelloRPC and Discord Rich Presence IPC listeners.
- Added Windows named-pipe and Unix domain socket transports; no TCP listener.
- Added runtime lease expiry, disconnect cleanup, and profile presence events.
- Added MelloRPC settings (both listeners disabled by default; restart required).

## MelloID and MelloRPC foundation — 2026-11-27

- Added MelloID Studio with structured bios, profile appearance, visibility, connection cards and a live preview.
- Added portable JSON and static public HTML profile exports; the HTML export omits hidden profile elements.
- Added MelloRPC protocol types, native JSON framing, Discord IPC packet decoding, Rich Presence translation and bounded activity leases.
- Added Rust tests for identity validation, local persistence, RPC framing, Discord translation and lease expiry.
- Added frontend JavaScript syntax validation to CI.

# Changelog

## 0.1.0 — first preview

- Plugin manager: search, categories, favourites, per-plugin settings, dependency handling, crash isolation.
- 17 built-in plugins (Link Scrubber, Text Replace, Quick Commands, Message History, Silent Typing, Silent Send, …).
- Theme manager with ordering, `--variable` editor, install from file, URL or paste.
- QuickCSS editor with live preview.
- Backup & Restore (Telegram credentials are never exported).
- Telegram: phone + code + 2FA login, chat list, history, sending text and files, live updates.
