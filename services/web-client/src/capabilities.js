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
      detail: beta ? "Recent direct chats, groups and channels with unread counts, drafts, paged history, text, photos and files up to 4 MiB each way, scheduled messages and bot buttons. Forum topics are not shown yet." : "Available only when the messaging beta is enabled. The Worker does not store messages.",
    },
    {
      id: "voice",
      label: "Voice messages",
      ready: false,
      beta,
      detail: beta ? "Record in the browser; the shared Rust remuxer (WebAssembly) turns the recording into a Telegram voice note with its waveform, without re-encoding." : "Available with the messaging beta.",
    },
    {
      id: "extras",
      label: "Stickers, polls, search, groups, privacy",
      ready: false,
      beta,
      detail: beta ? "Emoji, sticker and GIF picker; vote in and create polls and quizzes; global search; contacts, new groups and Saved Messages; Telegram privacy settings and blocked users." : "Available with the messaging beta.",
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
