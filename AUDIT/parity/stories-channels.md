# Stories and channel tools: parity report

Area: stories beyond viewing, boosts, statistics, giveaways (viewing),
welcome messages, news feed. Desktop and Android (one Tauri codebase). The web
client was not part of this area.

Nothing here has been tested against Telegram's servers: there is no account
in this environment. Everything was checked with unit tests, `cargo clippy`,
and by driving the UI against the fake backend (`scripts/ui-preview.mjs`) in
desktop and mobile (375 px) layouts.

## What was built

| Feature | Backend (`mellogram-telegram`) | Command (`app/src-tauri`) | UI |
|---|---|---|---|
| Photo and video stories (MP4 up to 60 s, `documentAttributeVideo` with duration and size, streaming flag) | `stories::send_story` | `stories::send_story` | "Your story" in the story strip → Post a story |
| Privacy: everyone / contacts / close friends / selected people, with "hide from" exceptions | `stories::privacy_rules` | (part of `send_story` / `edit_story`) | Audience picker with a contact checklist |
| Lifetime 6/12/24/48 h, keep on profile, protect content | `send_story` | | Post dialog |
| Post as a channel or group you run (`stories.getChatsToSend`) | `story_targets`, `chat_id` on every story call | `story_targets` | "Post as" in the post dialog; chat menu → Stories… |
| Edit caption, audience or media (`stories.editStory`) | `edit_story` | `edit_story` | Edit button on your own stories |
| Archive (`stories.getStoriesArchive`), profile stories (`getPinnedStories`), keep on profile (`togglePinned`), pin to top (`togglePinnedToTop`, max 3) | `story_archive`, `pinned_stories`, `set_stories_pinned`, `pin_stories_to_top` | same names | "My stories and archive…" (tabs Archive / On profile / Albums) |
| Albums (layer 233 `stories.*Album*`) | `story_albums`, `album_stories`, `create/update/delete_story_album` | same names | Albums tab, "Add to album…" on archive tiles |
| Viewers with reactions, search, contacts only, reactions first, paging (`getStoryViewsList`) | `story_viewers` | `story_viewers` | 👁 button on your stories |
| Reply to a story (`inputReplyToStory`) and react | `reply_story` (react existed) | `reply_story` | Reply box under other people's stories |
| Story link (`exportStoryLink`), delete (also for channels) | `story_link`, `delete_stories` | same | Copy link / Delete |
| Channel stories viewing (`getPeerStories`) | `peer_stories` | `peer_stories` | Chat menu → Stories… → View current stories |
| Stealth mode (Premium, `activateStealthMode`) and a MelloGram-only "watch without marking as seen" | `stealth_status`, `activate_stealth` | same | "Your story" menu → Stealth mode… |
| Story statistics (`stats.getStoryStats`) | `channels::story_stats` | `story_stats` | Statistics button on channel stories, and in channel stats |
| Channel and supergroup statistics (`getBroadcastStats` / `getMegagroupStats`), async graphs and zoom (`loadAsyncGraph`), `STATS_MIGRATE` handled by calling the stats DC with exported authorization | `chat_stats`, `load_stats_graph`, `parse_chart` | `chat_stats`, `load_stats_graph` | Chat menu → Statistics…: metric tiles, SVG charts (line, step, stacked bar, percentage area, per-series scaling), legend toggles, hover/tap readout, click (or tap + button) to zoom into a day |
| Per-post statistics (`getMessageStats` + public forwards count) | `message_stats` | `message_stats` | Message menu → Post statistics (channels) |
| Boosts: status and level progress, boost link, apply boosts with slot choice and confirmation, my boost slots, boosters list (gifts filter, paging) | `boost_status`, `my_boosts`, `apply_boost`, `boosters`, `boost_link_chat`, `parse_boost_link` | `boost_status`, `my_boosts`, `apply_boost`, `list_boosters`, `boost_link_chat` | Chat menu → Boosts…; `t.me/boost/…` and `tg://boost` links open the boost page |
| Giveaways (view): announcement and results, prizes, channels, countries, winners, your status (`payments.getGiveawayInfo`) | `giveaway`, `giveaway_media` (card marker in message conversion) | `giveaway_info` | Giveaway messages show a 🎁 card instead of "not supported"; tap for details |
| Welcome messages (tdesktop 7.1) via layer 233 `ephemeral.*` (`getWelcomeMessages`, `sendMessage` with `welcome`, `editMessage`, `deleteWelcomeMessage`, `deleteAllWelcomeMessages`) | `welcome_messages`, `add/edit/delete_welcome_message` | same | Chat menu → Welcome messages… (admins only; delete asks first) |
| News feed (tdesktop 7.5) | `news_feed`, `channel_recommendations`, `merge_posts` | `news_feed`, `channel_recommendations` | 📰 header button (in the drawer on phones); per-channel hide; "Similar channels…" in channel menus |

## Decisions and caveats (read before trusting it)

- **News feed has no API in layer 233.** The schema only has a `channel.in_news`
  flag, no method to fetch a feed. The feed is therefore built on the client:
  the latest 4 posts of your 25 most recently active channels (fetched 5 at a
  time), merged newest first, one post per album, plus 2 posts each from up to
  6 channels from `channels.getChannelRecommendations`. Hidden channels are
  kept in local storage. `in_news` is not used.
- **Welcome message templates need a `receiver_id`** (`InputUser`) in
  `ephemeral.sendMessage`/`editMessage`; the schema doesn't say what to pass for
  a template. MelloGram sends `inputUserEmpty`. This is a guess that needs a
  live check; if Telegram rejects it the UI shows Telegram's error.
- **New members don't see welcome messages in MelloGram yet.** Showing them
  needs `updateNewEphemeralMessage` handling in the shared update loop
  (`lib.rs`), which this area did not touch.
- Statistics in another DC use `auth.exportAuthorization`/`importAuthorization`
  on `AUTH_KEY_UNREGISTERED`, repeated whenever needed (no memo; harmless extra
  calls). Unverified live.
- Story video: the UI accepts `video/mp4` only and reads duration and size from
  the file; longer than 60 s is refused before upload. Telegram also expects
  H.264, which isn't checked.
- Close friends list editing and creating paid giveaways are out of scope.
- `delete_story` (old, own profile only) is kept for compatibility; the UI now
  uses `delete_stories`.

## Tests

Unit tests: privacy rules per audience and limits, video/period limits, UI
privacy JSON parsing, stats chart JSON parsing (colour sanitising, unknown
kinds, nulls), boost progress, boost link parsing (including look-alike hosts),
feed merging (order, duplicates, albums), giveaway card text.

## Files

New: `crates/mellogram-telegram/src/channels.rs`,
`app/src-tauri/src/{channels,stories}.rs`, `app/ui/channels.{js,css}`.
Extended: `crates/mellogram-telegram/src/stories.rs`, `app/ui/stories.js`.
Shared, small additive edits: `crates/mellogram-telegram/src/lib.rs` (module +
one `channels::decorate` call in `convert`), `crates/mellogram-telegram/Cargo.toml`
(serde_json), `app/src-tauri/src/lib.rs` (modules + handlers),
`app/ui/index.html` (one script, one stylesheet), `scripts/ui-preview.mjs`
(fake answers), `Cargo.lock`.
