# Web client parity (services/web-client)

Branch `worktree-agent-ab2cb7f5fe0570bfc`. This continues the previous agent's
two WIP commits (merged from `worktree-agent-a6465848bbe468be8`). Their work was
checked, and the gaps found were fixed.

## How it is built

`public/chats.js` builds a context object (`ctx`). The feature modules listed in
`public/web-modules.js` attach to it through hooks: message menu, chat menu,
decorate, chosen, history and dispose. Each module is a new file. The logic
needs no DOM, so it lives in helper files that `node --test` covers:
`accounts-store.js`, `account-tools.js`, `admin-rights.js`, `folder-rules.js`,
`link-parse.js`, `media-paging.js`, `thread-tools.js` and `tl-peers.js`.

| Feature | Where | Notes |
|---|---|---|
| Several accounts | `web-account.js`, `accounts-store.js`, `signin.js` | Up to 6 accounts. Each has its own IndexedDB database. You switch from the avatar menu or add an account there; switching reloads the page. The registry holds only database names and display names. |
| Profile editing | `web-account.js` | Name, bio (70 characters, 140 with Premium), username with a live availability check, and photo. |
| Devices and website logins | `web-account.js` | You can end one session or all others, and disconnect one website or all. Each of these asks for confirmation first. |
| Account self-destruct | `web-account.js` | `account.get/setAccountTTL`. |
| Archive, mute, pin, read/unread | `web-chatlist.js` | Right-click or long-press a chat. There is an Archived tab. Mute for 1 h, 8 h, 2 days or forever. |
| Folders | `web-chatlist.js`, `folder-rules.js` | Folders appear as tabs with unread badges. The editor can create, edit (types, excludes, included and excluded chats), reorder and delete folders, and add or remove a chat from a folder. |
| Quotes | `chats.js`, `thread-tools.js` | Quoted replies are shown. "Quote selection" sends a quote with its offset. |
| Multi-select | `chats.js` | Forward, copy or delete the selected messages. It respects protected chats and your rights. |
| Media over 4 MiB | `browser/telegram.js`, `media-paging.js`, `src/relay.js` | Downloads use 1 MiB `upload.getFile` pages over `/relay/media/<dc>`, and a dropped page is retried. Large files are streamed to disk where the browser can do that. Uploads are checked with `planUpload`/`fileLimit` (2 GB, or 4 GB with Premium). mtcute sends `saveBigFilePart` above 10 MiB over the media relay. |
| Scheduled message editing | `web-actions.js` | Change the text and time, send now, or delete. |
| Who reacted, readers, read date | `web-messages.js` | `getMessageReactionsList`, `getMessageReadParticipants`, `getOutboxReadDate`. |
| Jump to any message | `chats.js`, `web-messages.js` | From replies, search, links and **Go to date…**. A "Latest ↓" button returns to the newest messages. |
| Translation | `web-messages.js` | `messages.translateText` into the browser's language. You can switch back to the original. |
| Sticker and GIF sets | `web-stickers.js` | Installed sets (reorder, archive, remove), archived sets, set search, saved GIFs, "Save GIF", and set previews from links. |
| Group and channel admin | `web-admin.js`, `admin-rights.js` | Members with filters; promote or edit admin rights with a title; restrict; ban for a period; remove; default permissions; slow mode; admin log with filters and search. |
| Invite links and join requests | `web-admin.js` | Create, **edit**, copy, revoke and delete links, and see **who joined** with a link. Approve or decline requests one at a time or all at once. |
| Forum topics | `web-threads.js` | Topic list, then read and send in a topic. Create, rename, close or reopen, **pin or unpin, and delete** (right-click or long-press a topic). |
| Channel comments | `chats.js` (`openComments`) | Opens the discussion thread, which has its own composer. |
| Bots | `web-bots.js` | Command menu, reply keyboards (single-use or hidden), inline bots with paging, and start links. |
| Stories | `web-stories.js` | A strip with unseen stories first, and a viewer that marks stories as read. Viewing only; posting is not included. |
| t.me links | `web-links.js`, `link-parse.js` | Usernames, posts, topics, comments, invites (with a preview), sticker sets, stories, phone numbers, start links and "Open a t.me link…". Proxy and login-code links are refused. |
| Phone layout | `web-parity.css` | Dialogs open as bottom sheets, and the rail holds the account and settings controls. Fixed in this pass: the folder tabs had widened the whole page on phones. |
| `/api/status` | `src/capabilities.js` | New entries: `accounts`, `chat-list`, `message-details`, `groups`, `threads`, `bots`, `stories`, `links` and `media-relay`. All of them are marked beta or not ready, except the relay. |

## Security

- The relay accepts only `/relay/dc/<1-5>` and `/relay/media/<1-5>`. Both go to
  fixed Telegram data centres and use the same Origin, method, upgrade and
  per-IP rate-limit checks. The media relay has its own connection cap and a
  bounded byte budget; `RELAY_MEDIA_MIB` is clamped to 8–512.
  `test/relay-media.test.js` covers this.
- No secret reaches the browser. The API hash still comes only from
  `/api/telegram-config`, as before.
- `forgetDevice` now deletes only this client's own session databases.
- Anything destructive asks first: ending a session, disconnecting a website,
  removing or banning a member, revoking a link, deleting a topic, deleting a
  folder, leaving a chat or clearing history.

## Verified

- `npm test`: 110 tests passed, 0 failed. New tests:
  - `test/tl-calls.test.js` checks every raw `{ _: ... }` call in `public/`
    and `browser/` against mtcute's API schema: names, argument keys and
    required arguments.
  - Tests for the capabilities list, premium-aware upload limits and go to date.
- `npm run build` (esbuild bundle) succeeds.
- UI preview: `node dev.mjs --preview` opens the signed-in UI with a fake
  client (`scripts/preview/boot.js`). It is not in `public/` and is never
  deployed. I clicked through these in the built-in browser:
  - desktop and 375 px phone layouts
  - message menu and translation
  - bot keyboard and the commands button
  - forum topic list, a topic, the topic menu and the delete confirmation
  - Manage group: members, recent actions and join requests
  - account menu, settings and Edit profile as a bottom sheet
  - channel comments
  - Go to date

## Not verified

- Nothing was run against Telegram's servers, because no account was available.
  Every flow that talks to Telegram is untested live: relay paging under real
  data-centre migrations, uploads near 2 GB, flood waits during big transfers,
  and so on.
- In the media relay, `pickRelayKind` guesses which pool a socket belongs to,
  because mtcute does not say. A real session should confirm that file traffic
  never takes the chat slot.
- Not built: posting stories, mini apps, buttons that share a phone number or
  location, secret chats, and calls.
