# MelloGram feature map: Vencord → Telegram

MelloGram adapts the *feature set* of the Vencord Discord mod to a Telegram
desktop client written in Rust. It does not reuse Vencord's code (Vencord is
GPL-3.0; MelloGram is an independent implementation and is also licensed
GPL-3.0-or-later). The plugin names are our own; the **Adapts** column records
which Vencord feature inspired each one.

Status: ✅ shipped in 0.1 · 🛠 planned (phase in brackets, see [ROADMAP](ROADMAP.md)) · ➖ Telegram already does this natively · ❌ not applicable or not appropriate on Telegram.

One important difference from Discord: Telegram **allows third-party clients**.
You register your own app at my.telegram.org and use the official MTProto
API, so MelloGram does not need to patch or inject into anyone else's client.
Features still have to respect the
[Telegram API Terms of Service](https://core.telegram.org/api/terms); that is
why a few Vencord ideas are marked ❌ below.

## 1. Core client-mod functionality

| Vencord | MelloGram | Status |
|---|---|---|
| Plugin manager (enable/disable/configure) | Settings → Plugins | ✅ |
| Plugin search & categories | Search box, category + status filters | ✅ |
| Plugin settings | Auto-rendered from each plugin's schema (bool, text, number, select, list) | ✅ |
| Plugin dependencies | Enabling auto-enables dependencies; disabling a dependency is blocked while needed | ✅ |
| Favourites | ☆ on each plugin card, favourites sort first | ✅ |
| Error reporting | Crashing plugins are isolated (`catch_unwind`), errors shown on the card, auto-paused after 3 faults | ✅ |
| Reset plugin settings | "Reset to defaults" in each plugin's settings | ✅ |
| Theme manager | Settings → Themes: enable, order, edit, delete | ✅ |
| QuickCSS | Live editor, applied as you type | ✅ |
| Theme imports | From `.css` file, from https URL, or create new | ✅ |
| Theme variables | `--vars` in a theme's `:root` become an editor with colour pickers | ✅ |
| Backup & Restore | JSON export/import of plugins, settings, themes, QuickCSS (credentials excluded) | ✅ |
| Settings sync (cloud) | Optional, authenticated, end-to-end encrypted sync | 🛠 (7) |
| Updater | Version + changelog shown; GitHub release check | ✅ — checks GitHub releases and installs signed updates |
| Changelog | Settings → About & Updates | ✅ |
| Notifications (custom, positioned) | Toasts with position + duration settings | ✅ |
| Developer tools | Developer tab: composed stylesheet, live event log, reload UI; webview devtools in debug builds | ✅ |
| Browser extension / userscript | — | ❌ MelloGram is a native desktop app |
| Stable / PTB / Canary | Release channels (stable / beta builds) | 🛠 (2) |
| Platforms | Windows + Linux (macOS builds from the same code) | ✅ |

## 2. Plugins by category

### A. Appearance & interface

| Vencord | MelloGram | Status |
|---|---|---|
| ClientTheme | **Client Colors** (`client-colors`) — accent, background, corner radius | ✅ |
| ShowMeYourName | **Name Display** (`name-display`) | ✅ |
| DontRoundMyTimestamps | **Precise Timestamps** (`precise-timestamps`) | ✅ |
| ThemeAttributes | Every element has stable `mg-*` classes + `data-*` attributes | ✅ (built in) |
| BetterFolders | Chat folders sidebar with custom icons | ✅ — Telegram folders as tabs (phone) and a folder rail with unread counts (desktop) |
| BetterSettings | Searchable settings, keyboard shortcut Ctrl+, | ✅ (built in) |
| AlwaysAnimate | Always play animated avatars / stickers | ✅ — Media settings: autoplay GIFs and video stickers |
| AlwaysExpandRoles | Always expand admin titles in member lists | 🛠 (3) |
| IrcColors | Per-user colours hashed from user id | ✅ Name Colours |
| RoleColorEverywhere | Admin-title colours in mentions/lists | 🛠 (3) |
| LoadingQuotes | Custom loading-screen quotes | 🛠 (2) |
| TypingTweaks | Show who is typing with avatars | 🛠 (3, needs typing updates) |
| Decor / FakeProfileThemes / USRBG | Third-party cosmetics shown to other users | ❌ requires an external service other clients can't see |
| NoProfileThemes | — | ➖ Telegram has no profile themes to hide |
| PlainFolderIcon | Plain Folder Icons plugin for the folder rail | ✅ |
| FixDiscordCss | — | ❌ Discord-specific |
| ColorSighted | Colour-blind friendly status dots | ✅ Colour-safe Status |
| oneko | Original cursor-following pet with our own art | 🛠 (later) |

### B. Chat & messaging

| Vencord | MelloGram | Status |
|---|---|---|
| ClearURLs | **Link Scrubber** (`link-scrubber`) — utm_*, fbclid, gclid, host-specific `si`, … | ✅ |
| TextReplace | **Text Replace** (`text-replace`) — plain and `re:` regex rules | ✅ |
| CustomCommands | **Quick Commands** (`quick-commands`) — /shrug, /tableflip, /lenny, your own | ✅ |
| CharacterCounter | **Character Counter** (`char-counter`) — of Telegram's 4096 limit | ✅ |
| MessageLogger | **Message History** (`message-history`) — deleted kept struck-through, edit history; memory only | ✅ |
| MessageLatency | **Send Latency** (`send-latency`) | ✅ |
| SilentMessageToggle | **Silent Send** (`silent-send`) — bell toggle, `/silent`, always-silent | ✅ |
| SilentTyping | **Silent Typing** (`silent-typing`) with per-chat allow list | ✅ |
| Unindent | **Unindent** (`unindent`) | ✅ |
| PreviewMessage | Rendered preview of formatting before sending | ✅ Format Preview |
| QuickReply | Ctrl+↑/↓ to pick a message to reply to/edit | ✅ — ↑ edits your last message, Ctrl+↑/↓ picks a reply, double-click replies |
| ReplyTimestamp | Timestamp in reply previews | ✅ — reply previews show the quoted message's time |
| MessageLinkEmbeds | Message Link Previews plugin: `t.me/…/123` links show the message; click to jump | ✅ |
| BetterSearch | In-chat and global search with filters | ✅ — in-chat search and global search |
| JumpToTop | Jump to first message | ✅ — “Go to first message” (chat menu, Ctrl+Home) |
| MessageClickActions | Click Actions plugin: configurable double-click and Shift+click | ✅ |
| MoreQuickReactions | Configurable quick-reaction bar | ✅ Quick Reactions |
| NoBlockedMessages | Hide messages from blocked users in groups | ✅ Hide Blocked |
| QuickMention | Mention button on messages | ✅ Quick Mention |
| RevealAllSpoilers | Ctrl+click reveals all spoilers | ✅ — Ctrl+click reveals every spoiler |
| GifPaste, ImageLink, HideMedia | Media-dependent | 🛠 (3) |
| AddAttachments (while editing) | Telegram allows replacing media on edit | 🛠 (3) |
| NoReplyMention | — | ➖ Telegram replies don't ping by default in the same way |
| TypingIndicator | Typing indicator in chat list | ✅ — typing shows in the chat list |
| ValidReply / ValidUser | — | ❌ Discord-specific bug fixes |

### C. Emoji, stickers & GIFs

| Vencord | MelloGram | Status |
|---|---|---|
| FavoriteEmojiFirst, CopyEmojiMarkdown | Emoji picker features | ✅ — recently used emoji first (copy as markdown: ➖ Telegram has no emoji markdown) |
| ExpressionManager | Sticker-set manager (reorder, archive, clone own packs) | 🛠 (4) |
| StickerPaste, BetterGifPicker, GifProviderSwitcher, BetterGifAltText | Sticker/GIF picker features | 🛠 (3) |
| FakeNitro | — | ❌ using Premium-only features without Premium breaks the API ToS |
| SuperReactionTweaks, GreetStickerPicker | — | ❌ Discord-specific |

### D. Media & files

| Vencord | MelloGram | Status |
|---|---|---|
| AnonymiseFileNames | **Anonymise Uploads** (`anonymise-uploads`) | ✅ |
| BetterUploadButton | Drag-and-drop attachments with chips | ✅ (built in) |
| ImageZoom, PictureInPicture, ViewIcons, NoMosaic | Media viewer | ✅ — full-screen viewer with wheel zoom; picture in picture for videos |
| ImageFilename, CopyFileContents, DirectFileDownload, VoiceDownload | File names on hover, Copy text / Preview for small text files, one-click Save to Downloads, Save on voice messages | ✅ |
| ReverseImageSearch | Context-menu reverse search (user-chosen engine) | 🛠 (3) |
| VoiceMessages | Record and send voice notes | ✅ — record, preview and send voice notes |
| FixImagesQuality | Settings → Media → Always load full-quality photos | ✅ |
| Dearrow | Community titles for YouTube link previews | 🛠 (later) |
| UnsuppressEmbeds | **Link Preview Control** (`link-previews`) — the Telegram counterpart | ✅ |
| WebContextMenus | — | ➖ native app already has full menus |

### E. Voice, calls & streaming

Telegram calls use a separate protocol (tgcalls / WebRTC). MelloGram 0.1 has
no call support; it is planned as its own phase.

| Vencord | MelloGram | Status |
|---|---|---|
| CallTimer, VolumeBooster, NotificationVolume, VoiceChatDoubleClick | Call UI features | 🛠 (6) |
| VcNarrator | Text-to-speech for voice-chat joins/leaves | 🛠 (6) |
| WebScreenShare(Fixes), BiggerStreamPreview | Screen sharing in group calls | 🛠 (6) |
| DisableCallIdle, SecretRingToneEnabler | — | ❌ Discord-specific |
| XSOverlay | Forward notifications to VR overlay | 🛠 (later) |

### F. Profiles, contacts & chats

| Vencord | MelloGram | Status |
|---|---|---|
| PinDMs | **Local Pins** (`pin-chats`) — unlimited, device-local | ✅ |
| ReadAllNotificationsButton | **Read All** (`read-all`) | ✅ |
| ServerInfo / MemberCount | Chat info panel with member count | ✅ — chat info panel with member count |
| PermissionsViewer | Show admin rights / default permissions for a chat | ✅ — admin tools show rights and default permissions |
| MutualGroupDMs | Groups in common | ✅ — “Groups in common” in user info |
| PlatformIndicators | — | ❌ Telegram does not expose the device a user is on |
| RelationshipNotifier | Notify when a contact removes you / leaves a group you share | ✅ Bond Watch |
| ShowConnections, ReviewDB | — | ❌ no Telegram equivalent / third-party service |
| ShowHiddenChannels / ShowHiddenThings | — | ❌ cannot and should not bypass access controls |
| ShowTimeoutDuration | Show restriction end time in groups you moderate | ✅ — restricted and banned members show “until …” |
| CopyUserURLs | "Copy t.me link" in user/chat menus | ✅ — “Copy link” in chat info |
| ForceOwnerCrown, BetterRoleContext, BetterRoleDot, AccountPanelServerProfile | Admin-title display tweaks | 🛠 (3) |
| FriendInvites, SortFriendRequests, ImplicitRelationships | Contacts manager | 🛠 (4) |

### G. Music & activity

| Vencord | MelloGram | Status |
|---|---|---|
| SpotifyControls / MusicRichPresence | "Now playing" in your bio or a pinned status via MPRIS (Linux) / SMTC (Windows), opt-in | 🛠 (4) |
| SpotifyShareCommands | `/np` command that shares the current track | 🛠 (4) |
| CustomRPC, GameActivityToggle, IgnoreActivities | — | ❌ Telegram has no rich presence |
| StreamerModeOnStream | Streamer Mode plugin: hides phone numbers, usernames and previews (Ctrl+Shift+S) | ✅ |
| AutoDNDWhilePlaying | Auto do-not-disturb while a game or stream runs | 🛠 (4) |
| SpotifyCrack | — | ❌ circumvents another service's terms |

### H. Privacy & notifications

| Vencord | MelloGram | Status |
|---|---|---|
| NoTrack | — | ➖ MelloGram has no telemetry at all |
| OnePingPerDM | Notify once per chat until you read it | ✅ — Notifications → One notification per chat |
| NoSystemBadge, NoPendingCount | Taskbar badge controls | ✅ — Notifications → Unread count on the app icon (macOS dock, Linux launchers; Windows has no numeric badge) |
| BlurNSFW | Blur media in chosen chats until hovered | ✅ Blur Media |
| CustomIdle | Control when you appear offline (Telegram "last seen" privacy is server-side) | ➖ |
| AlwaysTrust, OpenInApp | Link-open confirmation and app handlers | ✅ — asks before opening a text link that hides its address (app handlers: ➖ the OS decides) |

### I. Developer & diagnostics

| Vencord | MelloGram | Status |
|---|---|---|
| ViewRaw | **View Raw** (`view-raw`) | ✅ |
| Developer settings / ConsoleShortcuts | Developer tab, `window.MelloGram` in devtools | ✅ |
| CrashHandler | Plugin crash isolation + corrupt-settings recovery (`settings.json.broken`) | ✅ |
| StartupTimings | Startup timing panel | ✅ — Diagnostics → Startup |
| ShikiCodeblocks | Syntax-highlighted code blocks | ✅ — syntax-highlighted code blocks |
| Experiments | Feature flags for MelloGram's own experiments | 🛠 (8) |
| ReactErrorDecoder, F8Break, NoDevtoolsWarning, ConcatenatedComponentExtractor, DevCompanion | — | ❌ specific to patching Discord's React bundle |

### J. Convenience

| Vencord | MelloGram | Status |
|---|---|---|
| SendTimestamps | Insert localised dates (Telegram has no timestamp markup, so it inserts text) | ✅ Insert Time |
| FixCodeblockGap, Unindent | Code-block fixes | ✅ (Unindent) |
| NewGuildSettings | Default mute/archive settings for newly joined groups | 🛠 (3) |
| ReplaceGoogleSearch | Choose the search engine for "Search the web" | ✅ Web Search |
| WebKeybinds, NoF1 | Configurable keyboard shortcuts | 🛠 (2) |
| KeepCurrentChannel | Each account reopens the chat it had open when you switch back | ✅ |
| PauseInvitesForever, OverrideForumDefaults, NoOnboardingDelay, MutedServersActivityBadge, VesktopPatches, WebPWA, WebRichPresence | — | ❌ Discord/web specific |

## 3. Beyond Vencord (from the Control Center proposal)

| Idea | Status |
|---|---|
| Extension marketplace with ratings, collections, presets | 🛠 (10) |
| Third-party plugins (sandboxed WASM backend + permissioned UI scripts) | 🛠 (8–9) |
| Extension permissions manager | 🛠 (9) |
| Per-profile settings and admin-managed presets | 🛠 (7) |
| Rollback after failed updates, scheduled backups | 🛠 (7) |
| Theme sharing | 🛠 (10) |

The catalog table for the shipped plugins can be regenerated with:

```bash
cargo run -p mellogram-plugins --example catalog -- --markdown
```
