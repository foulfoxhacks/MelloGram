// DOM-free helpers for the web secret chats UI (test/secret-tools.test.js).

const TL_BY_TYPE = {
  unknown: "messageEntityUnknown", mention: "messageEntityMention", hashtag: "messageEntityHashtag", botCommand: "messageEntityBotCommand",
  url: "messageEntityUrl", email: "messageEntityEmail", bold: "messageEntityBold", italic: "messageEntityItalic", code: "messageEntityCode",
  pre: "messageEntityPre", textUrl: "messageEntityTextUrl", underline: "messageEntityUnderline", strike: "messageEntityStrike",
  blockquote: "messageEntityBlockquote", spoiler: "messageEntitySpoiler", customEmoji: "messageEntityCustomEmoji",
};
const TYPE_BY_TL = Object.fromEntries(Object.entries(TL_BY_TYPE).map(([k, v]) => [v, k]));

/** Secret-chat entities -> cloud TL entities (for the shared renderer). */
export function toTlEntities(list) {
  return (list || []).filter((e) => TL_BY_TYPE[e.type]).map((e) => {
    const t = { _: TL_BY_TYPE[e.type], offset: e.offset, length: e.length };
    if (e.type === "pre") t.language = e.language || "";
    if (e.type === "textUrl") t.url = e.url;
    if (e.type === "customEmoji") t.documentId = e.documentId;
    return t;
  });
}

/** Cloud TL entities (from the composer's formatting) -> secret-chat entities.
 *  Kinds a secret chat has no constructor for (mention names, dates…) are dropped. */
export function fromTlEntities(list) {
  return (list || []).filter((t) => TYPE_BY_TL[t?._] && t.length > 0).map((t) => {
    const e = { type: TYPE_BY_TL[t._], offset: t.offset, length: t.length };
    if (e.type === "pre") e.language = t.language || "";
    if (e.type === "textUrl") { if (!/^https?:\/\//i.test(t.url || "")) return null; e.url = t.url; }
    if (e.type === "customEmoji") e.documentId = BigInt(String(t.documentId));
    return e;
  }).filter(Boolean);
}

const fmtSize = (n) => { const v = Number(n); return v >= 1048576 ? `${(v / 1048576).toFixed(1)} MB` : v >= 1024 ? `${Math.round(v / 1024)} KB` : `${v} B`; };

/** A line describing media the web client does not download in secret chats. */
export function describeMedia(m) {
  if (!m) return "";
  const attr = (t) => m.attributes?.find((a) => a.type === t);
  switch (m.type) {
    case "photo": return `📷 Photo (${m.w}×${m.h})`;
    case "video": return `🎬 Video, ${m.duration}s`;
    case "audio": return `🎵 Audio, ${m.duration}s`;
    case "document": {
      if (attr("sticker")) return `${attr("sticker").alt || "🖼"} Sticker`;
      const audio = attr("audio");
      if (audio?.voice) return `🎤 Voice message, ${audio.duration}s`;
      if (attr("video")?.round) return "⏺ Video message";
      return `📄 ${attr("filename")?.name || "File"} (${fmtSize(m.size)})`;
    }
    case "externalDocument": return `${attr("sticker")?.alt || "🖼"} Sticker`;
    case "geo": return `📍 Location ${m.lat.toFixed(5)}, ${m.long.toFixed(5)}`;
    case "venue": return `📍 ${m.title}${m.address ? `, ${m.address}` : ""}`;
    case "contact": return `👤 ${[m.firstName, m.lastName].filter(Boolean).join(" ")}${m.phone ? ` · ${m.phone}` : ""}`;
    case "webPage": return `🔗 ${m.url}`;
    default: return "Unsupported attachment";
  }
}

export const TTLS = [[0, "Off"], [1, "1 second"], [2, "2 seconds"], [5, "5 seconds"], [10, "10 seconds"], [30, "30 seconds"], [60, "1 minute"], [3600, "1 hour"], [86400, "1 day"], [604800, "1 week"]];
export const ttlShort = (s) => (!s ? "" : s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);

const TYPING_TEXT = { typing: "typing…", recordAudio: "recording a voice message…", uploadAudio: "sending a voice message…", recordVideo: "recording a video…", uploadVideo: "sending a video…", uploadPhoto: "sending a photo…", uploadDocument: "sending a file…", recordRound: "recording a video message…", uploadRound: "sending a video message…", geoLocation: "choosing a location…", chooseContact: "choosing a contact…" };
export const typingLabel = (action) => TYPING_TEXT[action] || "";

/** Visualisation colours for the 12×12 key picture (as official apps use four). */
export const VIS_COLORS = ["#ffffff", "#d5e6f3", "#2d5775", "#2f99c9"];

/** A text that would carry the chat's self-destruct timer, or null when it is off. */
export const expiresAt = (readAt, ttl) => (ttl > 0 ? readAt + ttl * 1000 : null);
