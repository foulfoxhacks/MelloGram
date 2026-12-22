# Rich text and Telegram Communities (tdesktop 7.0–7.1, API layer 233)

Branch `worktree-agent-a5668a5b2b2218c07`. Written from the TL schema (grammers
0.12, layer 233) and from how the official apps behave for a user. No Telegram
Desktop or Android code was copied.

## What was built

### Formatting model (core + UI)
- `mellogram-core/src/format.rs`: the composer markup now covers everything a
  Telegram message can carry: `**bold**`, `__italic__`, `++underline++`,
  `~~strike~~`, `||spoiler||`, `` `code` ``, ```` ```lang ```` blocks,
  `[label](url)` (the label can hold formatting), `![👍](tg://emoji?id=…)`
  custom emoji, `> ` quote lines, `>^ ` expandable quotes, and `\` escapes.
  The new `to_markup` is the exact inverse, so editing a message keeps all of
  its formatting (before, underline, quotes and custom emoji were lost on edit).
- `app/ui/richtext-core.js`: a JavaScript copy of the same parser and
  `to_markup`, plus Markdown to entities (paste) and a splice helper.
- `parity.rs`: blockquote `collapsed` and custom emoji ids survive in both
  directions.

### WYSIWYG message field (`app/ui/richtext.js`)
- The composer shows formatting as you type it. The original `#composer`
  textarea is hidden but stays the source of truth: it holds the markers, so
  sending, drafts, plugins, inline bots and the command popup all work as
  before.
- Telegram Desktop's shortcuts: Ctrl+B, Ctrl+I, Ctrl+U, Ctrl+Shift+X (strike),
  Ctrl+Shift+M (monospace, or a code block over several lines), Ctrl+Shift+P
  (spoiler), Ctrl+K (link dialog; edits the link under the caret),
  Ctrl+Shift+N (plain text). Also Ctrl+Shift+. for a quote; pressing it again
  makes the quote expandable, then plain. When the markers view is on, the
  same shortcuts wrap the selection in markers.
- A formatting bar floats over any selection, with bold, italic, underline,
  strike, mono, spoiler, link, quote, code block with language, and plain.
- Paste: formatted HTML (only text and known formatting are kept; links must
  be http, https, tg or mailto) and Markdown become entities. Ctrl+Shift+V
  pastes plain text.
- The edit-message dialog uses the same editor.
- Right-click the ¶ button to switch to showing the raw markers.
- Phones: Enter inserts a new line and the send button sends (as before), and
  tapping send keeps the keyboard up.

### Rich messages (layer 233)
- Receiving (`telegram/src/richtext.rs`): `message.rich_message` page blocks
  become `RichDoc` (core `rich.rs`). This covers headings, paragraphs, lists
  (ordered/checkbox, nested), tables (header/align/colspan/rowspan), quotes
  (collapsed), code, button rows, files, photos, details, math, dividers and
  media placeholders. Plain text is the fallback.
- Viewing: these render in the chat. Link buttons open (non-Telegram links
  ask first), copy buttons copy, and callback buttons call
  `messages.getBotCallbackAnswer`. File blocks save to Downloads/MelloGram,
  with a warning for executable types. Expandable quotes stay collapsed until
  tapped, in both ordinary and rich messages.
- Sending and editing: the ¶ button opens the rich message editor. It starts
  from what is in the field, can reply to the message you are replying to,
  and supports headings, paragraphs, bulleted/numbered/check lists with
  indent, tables, quotes, code with language, link/copy button rows, files
  (streamed into the staged upload area, discarded if you cancel), collapsible
  sections, dividers, RTL and a preview. It sends `messages.sendMessage
  {rich_message}`. "Edit" on your own rich message reopens it in this editor
  (`messages.editMessage {rich_message}`). The backend validates limits and
  refuses E2E chats.

### Communities (`telegram/src/communities.rs`, `app/ui/communities.js`)
- Dialogs: `Dialog::Community` and `Chat::Community/CommunityForbidden` are
  handled without panics. Chat rows carry `community_id`; community rows carry
  `collapsed`.
- Chat list: a community row shows the unread count of all its chats. Its
  chats sit indented under it, or fold into the row (with "Workshop, News…" as
  the preview) via the ⌄/› button, which calls
  `communities.toggleCommunityCollapsedInDialogs`. Search still finds folded
  chats.
- Community page (click the row, or "Open community" in a chat's menu): about
  text and linked chats (open them; joining asks first unless members can read
  without joining). You can join, leave (with confirmation), mute (1 h, 8 h,
  2 days, forever) or unmute, pin, and fold or show its chats.
- Admin tools: edit name and description. Link a chat from your groups and
  channels (shown or hidden). Per chat, show or hide it, or remove it (with
  confirmation). Link requests have approve/decline per request, plus approve
  all and decline all (both confirmed). "Members…" shows which of the
  community's chats a user created or joined, and bans or unbans them
  community-wide (ban confirmed). In a community chat, a message's menu has
  "Member's chats in this community". "Add to a community…" and creating a
  community from a group or channel are in the chat menu.
- Service messages: `messageActionChangeCommunity` and
  `ChatJoinedViaCommunity` show as centred service lines with the community's
  name when it is known, and open the community when clicked.
- The CSS classes are `mg-tgc-*`, so they don't clash with the "Community
  layout" (`community.js`).

### Plumbing
- Tauri commands (`app/src-tauri/src/richtext.rs`, `communities.rs`):
  send_rich_message, edit_rich_message, save_rich_file, press_rich_button,
  to_markup, list_communities, community_info, mute_community,
  create_community, community_link, collapse_community, pin_community,
  join_community, leave_community, edit_community, community_link_requests,
  answer_link_request, community_ban, community_member_chats.
- The fake backend (`scripts/ui-preview.mjs`) answers all of them and seeds a
  community with two linked chats, a rich message, an expandable quote and a
  community service message.

## Verified
- Rust unit tests: format (12, including 20k fuzzed markup round trips), rich
  (4, including the exact JSON the editor sends), telegram richtext (6) and
  communities (3).
- `node --test scripts/richtext.test.mjs`: 5 tests, including 5k fuzzed round
  trips that mirror the Rust ones, Markdown paste and splicing.
- In the browser preview against the fake backend, on desktop and in the phone
  layout (375×812):
  - Typing and Ctrl+B mirror `hello **world**` into the textarea, and
    Enter sends it.
  - The Ctrl+K link dialog works and doesn't open chat search.
  - Markdown and HTML paste work (a `javascript:` link is dropped).
  - The caret is placed correctly around quotes.
  - Enter on a phone inserts a new line.
  - The rich editor sends a list, a table and a button row.
  - Rich messages, expandable quotes and service messages render.
  - The community row folds and unfolds.
  - The community page and the link requests dialog open.

## Not verified / not done
- **Nothing was tested against live Telegram.** The layer 233 calls
  (rich_message send/edit, every `communities.*` call) are written from the
  schema only. In particular, it is not known exactly what
  `communities.togglePeerLink` returning `false` means; the UI says "Telegram
  made no change (already linked, or waiting for approval)".
- Searching messages across a community (`messages.searchGlobal{community}`)
  is not implemented.
- Custom emoji are shown as their fallback emoji with a dotted underline; the
  animated sticker is not drawn. In the composer they can be pasted or kept
  through edits, but there is no picker for them here.
- The photo blocks of rich messages show a placeholder rather than the image,
  and the editor can't add photo blocks (files only).
- Rich messages and communities are desktop/Android (Tauri) only; the web
  client was not changed.
- Banning takes a numeric user id (or comes from a message's menu); there is
  no member picker.
