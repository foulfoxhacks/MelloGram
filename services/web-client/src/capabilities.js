// Shared metadata for the browser client. Kept free of Worker-only APIs so the
// same module runs under `node --test`.

import { telegramConfig } from "./telegram-config.js";

export const SERVICE = "mellogram-web-client";
export const VERSION = "0.2.0";

/**
 * What the browser client can honestly do today. Every entry says what is
 * missing rather than pretending a feature exists: an entry flips to true only
 * when the feature is implemented and tested in this service.
 */
export function capabilities(beta = false) {
  return [
    {
      id: "shell",
      label: "Web shell and status API",
      ready: true,
      detail: "This page, /api/health and /api/status.",
    },
    {
      id: "relay",
      label: "MTProto transport relay",
      ready: true,
      detail: "The Worker pipes the page's MTProto bytes to a fixed Telegram data centre over TCP (/relay/dc/1-5). Fixed destinations with a browser origin check, byte and time limits.",
    },
    {
      id: "login",
      label: "Telegram sign-in",
      ready: false,
      beta,
      detail: beta ? "QR and phone sign-in, including two-step verification, for beta testing." : "Sign-in is disabled on this deployment. Use MelloGram desktop or Android.",
    },
    {
      id: "session",
      label: "Session kept in this browser",
      ready: beta,
      detail: beta ? "The authorization key and peer cache live in this browser's own storage, so a reload keeps you signed in. Sign out revokes the session at Telegram; Forget this browser deletes the local copy. No server stores it." : "No session is kept while browser sign-in is disabled.",
    },
    {
      id: "messaging",
      label: "Chats, messages, media",
      ready: false,
      beta,
      detail: beta ? "Direct chats, groups, channels and forums with unread counts, drafts, paged history, quotes, multi-select, jump to any message, scheduled messages (edit, reschedule, send now) and bot buttons. Files up to Telegram's 2 GB limit each way: downloads are paged through the media relay, uploads use big-file parts." : "Available only when the messaging beta is enabled. The Worker does not store messages.",
    },
    {
      id: "media-relay",
      label: "Large files",
      ready: true,
      detail: "File pages travel over a separate media relay (/relay/media/1-5) to the same fixed data centres, with the same origin check and rate limit, a bounded byte budget per connection and its own connection cap.",
    },
    {
      id: "accounts",
      label: "Several accounts, profile, devices",
      ready: false,
      beta,
      detail: beta ? "Up to six accounts in one browser, each in its own storage; edit name, bio, username and photo; devices and website logins with confirmation before ending any; the account self-destruct timer." : "Available with the messaging beta.",
    },
    {
      id: "chat-list",
      label: "Folders, archive, mute",
      ready: false,
      beta,
      detail: beta ? "Telegram's chat folders as tabs with a folder editor (create, edit, reorder, delete), the Archive, mute for a while or forever, pin and mark as read or unread." : "Available with the messaging beta.",
    },
    {
      id: "message-details",
      label: "Reactions, readers, translation",
      ready: false,
      beta,
      detail: beta ? "Who reacted, who read a message in a group, when a private message was read, and translation into the browser's language." : "Available with the messaging beta.",
    },
    {
      id: "groups",
      label: "Group and channel administration",
      ready: false,
      beta,
      detail: beta ? "Admins and their rights, member permissions and restrictions, bans, slow mode, recent actions (admin log), invite links and join requests." : "Available with the messaging beta.",
    },
    {
      id: "threads",
      label: "Forum topics and comments",
      ready: false,
      beta,
      detail: beta ? "Forum topic lists; read and send in a topic; create, rename, close and reopen topics; channel post comments." : "Available with the messaging beta.",
    },
    {
      id: "bots",
      label: "Bots",
      ready: false,
      beta,
      detail: beta ? "Bot command menu, reply keyboards, inline bots (@bot query) and start links. Mini apps and buttons that share a phone number or location are not offered in the browser." : "Available with the messaging beta.",
    },
    {
      id: "stories",
      label: "Stories",
      ready: false,
      beta,
      detail: beta ? "The stories strip and viewer (watching marks stories as seen); posting photo and video stories as yourself or a channel with an audience, lifetime and protection; active, archived and profile stories; viewers with reactions; keep on profile, pin, copy link, delete." : "Available with the messaging beta.",
    },
    {
      id: "richtext",
      label: "Rich text and Telegram Communities",
      ready: false,
      beta,
      detail: beta ? "The message field shows formatting as you type (desktop shortcuts, formatting bar, Markdown and formatted paste, underline, quotes and custom emoji); rich messages with headings, lists, tables, quotes, code, collapsible sections and buttons are shown and can be written and edited; communities group their chats in the list and have a community page with admin tools." : "Available with the messaging beta.",
    },
    {
      id: "calls",
      label: "Voice and video calls",
      ready: false,
      beta,
      detail: beta ? "1:1 voice and video calls use the browser's WebRTC with the desktop app's key exchange: both sides see four emoji, and signalling is encrypted end to end. Media goes through Telegram's TURN relays unless the call allows direct connections. Voice chats in groups can be joined (audio only). Calls to apps that don't speak the WebRTC call protocol may not connect." : "Available with the messaging beta.",
    },
    {
      id: "secretChats",
      label: "Secret chats (experimental)",
      ready: false,
      beta,
      detail: beta ? "Off by default, behind the desktop app's warning. Telegram's end-to-end one-to-one chats, ported from the desktop app: key checks, MTProto 2.0, sequence numbers, layers, re-keying, timers, typing, read receipts and the key picture. Keys stay sealed in this browser and locked until unlocked. Attachments are listed but not downloaded or sent." : "Available with the messaging beta.",
    },
    {
      id: "miniApps",
      label: "Mini apps, games and bot logins",
      ready: false,
      beta,
      detail: beta ? "Mini apps open from buttons, a bot's menu button and its main app, and games from game buttons, in a sandboxed HTTPS frame that may talk to the client only through checked messages from its own origin. Links, popups, Stars invoices and message permission go through MelloGram's own dialogs; phone number and clipboard requests are refused. Login buttons ask before signing in to a site." : "Available with the messaging beta.",
    },
    {
      id: "moneyExtra",
      label: "Buying Stars, revenue, login email and passkeys",
      ready: false,
      beta,
      detail: beta ? "Stars are bought on the payment provider's own HTTPS page in a sandboxed frame; only its token is passed on (anything shaped like a card number is refused) and the price is checked again before paying. Stars revenue of channels and bots you manage, login email change by code, and passkeys can be listed and removed. Withdrawals and adding passkeys stay in the apps." : "Available with the messaging beta.",
    },
    {
      id: "channels",
      label: "Statistics, boosts, giveaways, welcome messages, news feed",
      ready: false,
      beta,
      detail: beta ? "Channel and group statistics with charts and post statistics, boost status and boosting, giveaway cards and your giveaway status, welcome messages for new members, a news feed of your channels and similar channels." : "Available with the messaging beta.",
    },
    {
      id: "links",
      label: "t.me links",
      ready: false,
      beta,
      detail: beta ? "Usernames, posts, topics, comments, invite links (with a preview), sticker sets, stories, phone numbers and bot start links open inside the client. Proxy and login-code links are never followed." : "Available with the messaging beta.",
    },
    {
      id: "voice",
      label: "Voice messages",
      ready: false,
      beta,
      detail: beta ? "Record in the browser; the shared Rust remuxer (WebAssembly) turns the recording into a Telegram voice note with its waveform, without re-encoding." : "Available with the messaging beta.",
    },
    {
      id: "media",
      label: "Video, round videos, music, self-destructing media",
      ready: false,
      beta,
      detail: beta ? "Videos sent as playable video (duration, size and thumbnail read in the browser), round video messages from the camera, music with title and performer and a playlist player, self-destructing and view-once photos and videos (send and view), and video profile photos." : "Available with the messaging beta.",
    },
    {
      id: "extras",
      label: "Stickers, polls, search, groups, privacy",
      ready: false,
      beta,
      detail: beta ? "Emoji, sticker and GIF picker; sticker set and saved GIF management; vote in and create polls and quizzes; global search; contacts, new groups and Saved Messages; Telegram privacy settings and blocked users." : "Available with the messaging beta.",
    },
    {
      id: "overlay-wasm",
      label: "Overlay protocol in the browser",
      ready: true,
      detail: "The Rust protocol runs as WebAssembly: identities, safety numbers, pairwise sessions, group sender keys and the same key envelopes the desktop app sends.",
    },
    {
      id: "overlay",
      label: "Overlay in chats",
      ready: false,
      detail: "This browser's own overlay key is sealed in its storage under a key page scripts cannot read, and stays locked until you unlock it. Pairing with the desktop app and encrypting chats come next.",
    },
  ];
}

export function status(env = {}) {
  const beta = Boolean(telegramConfig(env));
  return {
    service: SERVICE,
    version: VERSION,
    stage: beta ? "beta" : "transport",
    telegramBeta: beta,
    origin: env.PUBLIC_BASE_URL || null,
    api: env.API_BASE_URL || null,
    capabilities: capabilities(beta),
  };
}

export function json(data, statusCode = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

export function errorJson(message, statusCode) {
  return json({ error: message }, statusCode);
}
