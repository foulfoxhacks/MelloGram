// Pure helpers for the web client's media features (web-media.js), ported
// from the desktop/Android app's app/ui/media_parity.js so both clients make
// the same choices: self-destruct timers, ID3 tags, crop and size math,
// recorder formats, trim ranges and playlist order. No DOM, so `node --test`
// covers all of it (test/media-tools.test.js).

/** Telegram's "view once" timer value. */
export const VIEW_ONCE = 0x7fffffff;
/** Timer choices in the send dialog, in the order the official apps list them. */
export const TTL_CHOICES = [0, VIEW_ONCE, 3, 5, 10, 15, 30, 60];
/** Round video messages: square, at most 60 s and 640 px (Telegram's limits). */
export const ROUND_MAX_SECONDS = 60;
export const ROUND_SIDE = 384;
export const ROUND_MAX_SIDE = 640;
/** Video profile photos: at most 10 s, square, 640 px is what the apps upload. */
export const PROFILE_VIDEO_SECONDS = 10;
export const PROFILE_VIDEO_SIDE = 640;
/** Thumbnails Telegram accepts: JPEG, at most 320 px and 200 KB. */
export const THUMB_SIDE = 320;
export const THUMB_MAX_BYTES = 200 * 1024;

export function ttlLabel(ttl) {
  if (!ttl) return "Off";
  if (ttl === VIEW_ONCE) return "View once";
  return `${ttl} s`;
}

/**
 * Whether a self-destruct timer may be used: private chats only (not with
 * yourself), not when scheduling, and round videos may only be view-once.
 * Returns the problem as text, or null when it is fine.
 */
export function ttlProblem(ttl, { kind = "photo", chatKind = "user", self = false, scheduled = false } = {}) {
  if (!ttl) return null;
  if (!TTL_CHOICES.includes(ttl)) return "Pick one of the listed timers.";
  if (chatKind !== "user" || self) return "Self-destructing media can only be sent in private chats.";
  if (scheduled) return "Self-destructing media can't be scheduled.";
  if (kind === "round" && ttl !== VIEW_ONCE) return "Round video messages can only be view-once.";
  if (!["photo", "video", "round", "voice"].includes(kind)) return "Only photos and videos can self-destruct.";
  return null;
}

/** "Artist - Title.mp3" → { performer, title }. */
export function splitFileName(name) {
  const base = String(name || "").replace(/\.[a-z0-9]{1,5}$/i, "").replace(/_/g, " ").trim();
  const m = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { performer: m[1].trim(), title: m[2].trim() } : { performer: "", title: base };
}

function syncsafe(b, i) {
  return ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f);
}

function decodeText(bytes) {
  if (!bytes.length) return "";
  const enc = bytes[0];
  let body = bytes.subarray(1);
  let text;
  if (enc === 1 || enc === 2) {
    let le = enc === 1;
    if (enc === 1 && body.length >= 2) {
      if (body[0] === 0xff && body[1] === 0xfe) { le = true; body = body.subarray(2); } else if (body[0] === 0xfe && body[1] === 0xff) { le = false; body = body.subarray(2); }
    }
    if (enc === 2) le = false;
    let s = "";
    for (let i = 0; i + 1 < body.length; i += 2) {
      const c = le ? body[i] | (body[i + 1] << 8) : (body[i] << 8) | body[i + 1];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    text = s;
  } else if (enc === 3) {
    text = new TextDecoder("utf-8").decode(body);
  } else {
    text = Array.from(body, (c) => String.fromCharCode(c)).join("");
  }
  return text.replace(/\u0000.*$/s, "").trim();
}

/** Title and performer from an ID3v2.2/2.3/2.4 tag at the start of `buf`. */
export function parseId3(buf) {
  const b = new Uint8Array(buf);
  const out = {};
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return out;
  const ver = b[3];
  const end = Math.min(b.length, 10 + syncsafe(b, 6));
  let i = 10;
  if (b[5] & 0x40 && ver >= 3) i += ver === 4 ? syncsafe(b, 10) : ((b[10] << 24) | (b[11] << 16) | (b[12] << 8) | b[13]) + 4;
  const want = ver === 2 ? { TT2: "title", TP1: "performer" } : { TIT2: "title", TPE1: "performer" };
  const idLen = ver === 2 ? 3 : 4;
  const hdr = ver === 2 ? 6 : 10;
  while (i + hdr <= end) {
    const id = String.fromCharCode(...b.subarray(i, i + idLen));
    if (!/^[A-Z0-9]+$/.test(id)) break;
    let size;
    if (ver === 2) size = (b[i + 3] << 16) | (b[i + 4] << 8) | b[i + 5];
    else if (ver === 4) size = syncsafe(b, i + 4);
    else size = ((b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7]) >>> 0;
    if (size <= 0 || i + hdr + size > end) break;
    if (want[id] && !out[want[id]]) out[want[id]] = decodeText(b.subarray(i + hdr, i + hdr + size)).slice(0, 256);
    i += hdr + size;
  }
  return out;
}

/** Title and performer for a music file: tags first, then the file name. */
export function musicMeta(name, headBytes) {
  const tags = headBytes ? parseId3(headBytes) : {};
  const guess = splitFileName(name);
  return { title: (tags.title || guess.title || "Unknown track").slice(0, 256), performer: (tags.performer || guess.performer || "").slice(0, 256) };
}

/** Scales w×h to fit within `max` on its longer side (even numbers, for encoders). */
export function fitSize(w, h, max) {
  if (!w || !h) return { width: 0, height: 0 };
  const s = Math.min(1, max / Math.max(w, h));
  const even = (n) => Math.max(2, Math.round((n * s) / 2) * 2);
  return { width: even(w), height: even(h) };
}

/** The centred square of a w×h frame. */
export function squareCrop(w, h) {
  const side = Math.min(w, h);
  return { sx: Math.round((w - side) / 2), sy: Math.round((h - side) / 2), side };
}

/** First recorder type the browser supports, preferring MP4 (what Telegram's apps expect). */
export function pickMime(isSupported) {
  const list = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
  return list.find((t) => { try { return isSupported(t); } catch { return false; } }) || null;
}

/** The container MIME of a recorder type ("video/mp4;codecs=…" → "video/mp4"). */
export const baseMime = (mime) => String(mime || "").split(";")[0].trim().toLowerCase();

/** Clamps a trim range to the clip and to `maxLen` seconds. */
export function clampTrim(start, end, duration, maxLen = Infinity) {
  const s = Math.max(0, Math.min(Number(start) || 0, duration));
  let e = Math.max(s, Math.min(Number(end) || duration, duration));
  if (e - s > maxLen) e = s + maxLen;
  return { start: s, end: e };
}

/** Next or previous track id in a playlist (message ids), or null. */
export function neighbour(ids, current, step) {
  const sorted = [...ids].sort((a, b) => a - b);
  const i = sorted.indexOf(current);
  if (i < 0) return null;
  const j = i + step;
  return j >= 0 && j < sorted.length ? sorted[j] : null;
}

/** "m:ss" (or "h:mm:ss") for a duration in seconds. */
export function clock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

/**
 * What a picked file should be sent as: "photo" (JPEG/PNG), "video"
 * (playable video, unless the user asked for a file), "audio" (music) or
 * "document".
 */
export function sendKind(file, { asFile = false } = {}) {
  const type = String(file?.type || "").toLowerCase();
  if (asFile) return "document";
  if (/^image\/(jpeg|png)$/.test(type)) return "photo";
  if (/^video\/(mp4|webm|quicktime)$/.test(type)) return "video";
  if (/^audio\/(mpeg|mp3|mp4|x-m4a|aac|flac|ogg|wav|x-wav)$/.test(type)) return "audio";
  return "document";
}

/**
 * The mtcute media object for a video: duration and size measured in the
 * page, streaming for MP4, an optional JPEG thumbnail, the timer and spoiler.
 */
export function videoMedia({ file, fileName, fileMime, duration, width, height, thumb, ttl = 0, spoiler = false, round = false, caption }) {
  const mime = baseMime(fileMime) || "video/mp4";
  const out = {
    type: "video",
    file,
    fileName: fileName || (round ? "round.mp4" : "video.mp4"),
    fileMime: mime,
    duration: Math.max(0, Math.round(Number(duration) || 0)),
    width: Math.max(0, Math.round(Number(width) || 0)),
    height: Math.max(0, Math.round(Number(height) || 0)),
    supportsStreaming: mime === "video/mp4",
  };
  if (thumb) out.thumb = thumb;
  if (round) out.isRound = true;
  if (ttl) out.ttlSeconds = ttl;
  if (spoiler && !round) out.spoiler = true;
  if (caption && !round) out.caption = caption;
  return out;
}

/** Checks a recorded round video before it is sent. */
export function roundProblem({ width, height, duration }) {
  if (!width || width !== height) return "A round video must be square.";
  if (width > ROUND_MAX_SIDE) return `A round video can be at most ${ROUND_MAX_SIDE} px.`;
  if (!(duration > 0)) return "The recording is empty.";
  if (duration > ROUND_MAX_SECONDS + 0.5) return `A round video can be at most ${ROUND_MAX_SECONDS} seconds.`;
  return null;
}

/** What a received self-destructing media message should show. */
export function ttlState(message, used = new Set()) {
  const media = message?.raw?.media;
  const ttl = media?.ttlSeconds || 0;
  if (!ttl) return null;
  const key = `${message.chat?.id}:${message.id}`;
  const kind = media._ === "messageMediaPhoto" ? "photo" : media.round ? "round" : media.voice ? "voice" : "video";
  const expired = !media.photo && !media.document;
  const viewOnce = ttl === VIEW_ONCE;
  if (message.isOutgoing) return { kind, ttl, viewOnce, state: "sent", key };
  if (expired || used.has(key)) return { kind, ttl, viewOnce, state: "expired", key };
  // Opened on another device: the timer is already running there.
  return { kind, ttl, viewOnce, state: message.raw.mediaUnread === false ? "opened" : "unopened", key };
}

/** The label a self-destructing media card shows. */
export function ttlCardText(s) {
  const what = { photo: "photo", video: "video", round: "video message", voice: "voice message" }[s.kind] || "media";
  const timer = s.viewOnce ? "view once" : `${s.ttl} s`;
  if (s.state === "sent") return `Self-destructing ${what} · ${timer}`;
  if (s.state === "expired" || s.state === "opened") return s.viewOnce ? `${what[0].toUpperCase()}${what.slice(1)} opened` : `${what[0].toUpperCase()}${what.slice(1)} expired`;
  return `Self-destructing ${what} · ${timer} · Tap to view`;
}

/** The music messages in a history, oldest first, as playlist tracks. */
export function playlistOf(history) {
  return (history || [])
    .filter((m) => m?.media?.type === "audio" && !m.raw?.media?.ttlSeconds)
    .map((m) => ({ id: m.id, title: m.media.title || m.media.fileName || "Unknown track", performer: m.media.performer || "", duration: m.media.duration || 0, message: m }))
    .sort((a, b) => a.id - b.id);
}
