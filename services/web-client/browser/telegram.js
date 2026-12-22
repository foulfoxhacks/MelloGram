import { connectWs } from "@fuman/net";
import { Document, FileLocation, IdbStorage, IntermediatePacketCodec, Long, TelegramClient, networkMiddlewares, tl } from "@mtcute/web";
import qrcode from "qrcode-generator";
import { MAX_IN_MEMORY, MAX_PREVIEW, PAGE_SIZE, fetchPages, memorySink } from "../public/media-paging.js";

// Picker GIFs arrive as raw TL documents; the page wraps them to send by file id.
export { Document };
/** The empty hash for calls that can answer "not modified". */
export const longZero = Long.ZERO;
/** A 64-bit id from its decimal string (custom emoji ids in formatting). */
export const longFrom = (s) => Long.fromString(String(s));
/** A random 64-bit id for raw calls that need one (random_id). */
export function randomLong() {
  const [lo, hi] = crypto.getRandomValues(new Int32Array(2));
  return Long.fromBits(lo, hi);
}

// Inline previews are capped; full files are paged (see downloadPaged).
const MAX_MEDIA = MAX_PREVIEW;
// One IndexedDB database per account in this browser profile (the first one
// keeps the historic name). It holds the authorization key and the peer
// cache; "Forget this browser" deletes it.
export const SESSION_DB = "mellogram-web";
const SESSION_DB_NAME = /^mellogram-web(?:-[a-z0-9]{4,16})?$/;

export function relaySocketUrl(page, id, kind = "dc") {
  if (!Number.isInteger(id) || id < 1 || id > 5) throw new Error("Unsupported Telegram data centre");
  if (kind !== "dc" && kind !== "media") throw new Error("Unsupported relay");
  const url = new URL(`/relay/${kind}/${id}`, page);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

/**
 * Which relay a new connection to a data centre uses. mtcute does not tell
 * the transport which pool a socket is for, so: media-only addresses, and any
 * further socket while a chat socket to that data centre is already open, are
 * file traffic (download and upload pools) and use the media relay.
 */
export function pickRelayKind(dc, live) {
  if (dc?.mediaOnly) return "media";
  return (live.get(dc?.id) || 0) > 0 ? "media" : "dc";
}

export function createTelegram(config, page = location.href, db = SESSION_DB) {
  if (!SESSION_DB_NAME.test(db)) throw new Error("Unsupported session storage");
  const live = new Map(); // dc id -> open chat sockets
  const client = new TelegramClient({
    apiId: config.apiId,
    apiHash: config.apiHash,
    storage: new IdbStorage(db),
    logLevel: 0,
    // Wait out Telegram's flood limits (up to a minute, three times) instead of
    // failing the request; the default gives up after 10 seconds.
    network: { middlewares: networkMiddlewares.basic({ floodWaiter: { maxWait: 60_000, maxRetries: 3 } }) },
    transport: {
      connect: async (dc, signal) => {
        const kind = pickRelayKind(dc, live);
        // Reserve the chat slot before awaiting, so two sockets opened at once
        // cannot both take the chat relay.
        let released = kind !== "dc";
        if (kind === "dc") live.set(dc.id, (live.get(dc.id) || 0) + 1);
        const release = () => { if (!released) { released = true; live.set(dc.id, Math.max(0, (live.get(dc.id) || 1) - 1)); } };
        let conn;
        try {
          conn = await connectWs({ url: relaySocketUrl(page, dc.id, kind), implementation: WebSocket }, signal);
        } catch (error) {
          release();
          throw error;
        }
        if (kind === "dc") {
          // Freed when the socket closes, from either side.
          conn.socket?.addEventListener?.("close", release, { once: true });
          const close = conn.close.bind(conn);
          conn.close = (...args) => { release(); return close(...args); };
        }
        return conn;
      },
      packetCodec: () => new IntermediatePacketCodec(),
    },
  });
  // Never print library errors: they can include details from a Telegram request.
  client.onError.add(() => {});
  return client;
}

export function drawLoginCode(canvas, url) {
  const code = qrcode(0, "M");
  code.addData(url);
  code.make();
  const count = code.getModuleCount();
  const context = canvas.getContext("2d");
  const scale = 6;
  canvas.width = canvas.height = (count + 8) * scale;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#000";
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (code.isDark(row, col)) context.fillRect((col + 4) * scale, (row + 4) * scale, scale, scale);
    }
  }
}

// Returns the signed-in user when this browser still holds a valid session.
// A revoked or unregistered key reads as "nobody signed in", which is what the
// page shows; any other failure is the caller's to report.
export async function resumeSession(client, signal) {
  try {
    // `withParams` is how mtcute attaches a call-level abort; the plain client
    // is used when no signal is supplied (tests).
    const call = signal && typeof client.withParams === "function"
      ? client.withParams({ abortSignal: signal })
      : client;
    return await call.getMe();
  } catch (error) {
    for (const code of ["AUTH_KEY_UNREGISTERED", "SESSION_REVOKED", "USER_DEACTIVATED"]) {
      if (tl.RpcError.is(error, code)) return null;
    }
    throw error;
  }
}

// True when Telegram says the stored session no longer exists, so the page can
// drop it and ask for a fresh sign-in instead of retrying forever.
export function sessionExpired(error) {
  return ["AUTH_KEY_UNREGISTERED", "SESSION_REVOKED", "USER_DEACTIVATED"].some((code) => tl.RpcError.is(error, code));
}

// Removes this browser's session database. Call it after the client has been
// destroyed; a deletion blocked by an open connection completes once it closes.
export function forgetDevice(name = SESSION_DB) {
  // Only this client's own session databases can be deleted from here.
  if (!SESSION_DB_NAME.test(String(name))) return Promise.reject(new Error("Unsupported session storage"));
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

export function needsPassword(error) {
  return tl.RpcError.is(error, "SESSION_PASSWORD_NEEDED");
}

export function telegramError(error, fallback) {
  for (const [code, message] of [
    ["PHONE_NUMBER_INVALID", "Enter your phone number in international format."],
    ["PHONE_CODE_INVALID", "Telegram rejected that code. Try again."],
    ["PHONE_CODE_EXPIRED", "The code expired. Cancel and request a new code."],
    ["SEND_CODE_UNAVAILABLE", "Telegram did not offer another delivery method for this login. Use the code already sent to a signed-in Telegram app, or choose a different number."],
    ["PASSWORD_HASH_INVALID", "Telegram rejected that password. Try again."],
    ["AUTH_KEY_UNREGISTERED", "Your Telegram session ended. Sign out locally, then sign in again."],
  ]) {
    if (tl.RpcError.is(error, code)) return message;
  }
  if (tl.RpcError.is(error) && error.code === 420) {
    const seconds = Number(error.seconds ?? /_(\d+)$/.exec(error.text)?.[1]);
    const wait = Number.isFinite(seconds) && seconds > 0 ? ` Try again in ${seconds} seconds.` : " Try again later.";
    return `Telegram is limiting requests.${wait}`;
  }
  return fallback;
}

export async function listChats(client) {
  const chats = [];
  // Archived chats are listed too; the page shows them in their own view.
  for await (const dialog of client.iterDialogs({ limit: 200, archived: "keep" })) {
    const peer = dialog.peer;
    if (peer.type !== "user" && !["group", "supergroup", "channel", "gigagroup", "monoforum"].includes(peer.chatType)) continue;
    const channel = peer.chatType === "channel";
    const draft = dialog.raw?.draft;
    const last = dialog.lastMessage ?? null;
    chats.push({
      id: peer.id,
      displayName: peer.displayName,
      inputPeer: peer.inputPeer,
      unreadCount: dialog.unreadCount,
      // The extra fields mirror the desktop chat list: kind, pin, preview, time
      // and the header subtitle. All are optional so older peers still list.
      kind: peer.type === "user" ? "user" : channel ? "channel" : "group",
      // Supergroups and channels are Telegram "channels" (admin tools, topics).
      supergroup: peer.type !== "user" && peer.raw?._ === "channel",
      forum: Boolean(peer.raw?.forum),
      communityId: peer.raw?.linkedCommunityId != null ? String(peer.raw.linkedCommunityId) : null,
      creator: Boolean(peer.raw?.creator),
      adminRights: peer.raw?.adminRights ?? null,
      defaultBannedRights: peer.raw?.defaultBannedRights ?? null,
      slowmode: Boolean(peer.raw?.slowmodeEnabled),
      muted: Boolean(dialog.isMuted),
      archived: Boolean(dialog.isArchived),
      markedUnread: Boolean(dialog.isManuallyUnread),
      contact: peer.type === "user" && Boolean(peer.isContact),
      self: peer.type === "user" && Boolean(peer.isSelf),
      protected: Boolean(peer.raw?.noforwards),
      // Only the owner and admins allowed to post can write in a channel.
      canPost: !channel || Boolean(peer.raw?.creator || peer.raw?.adminRights?.postMessages),
      draft: draft?._ === "draftMessage" ? draft.message : "",
      pinned: Boolean(dialog.isPinned),
      username: peer.username ?? null,
      members: peer.type === "user" ? null : (peer.membersCount ?? null),
      status: peer.type === "user" ? (peer.status ?? null) : null,
      // Exact last-seen time when the user shares it ("offline" status).
      lastSeen: peer.type === "user" && peer.lastOnline instanceof Date ? peer.lastOnline.getTime() : null,
      bot: Boolean(peer.isBot),
      lastText: last ? (last.text || (last.media ? "Attachment" : "")).slice(0, 120) : "",
      lastOutgoing: Boolean(last?.isOutgoing),
      // ✓✓ once the other side has read up to our last message.
      lastRead: Boolean(last?.isOutgoing && last.id <= (dialog.raw?.readOutboxMaxId ?? 0)),
      // Small (160px) profile photo location, downloaded lazily by the page.
      photo: peer.photo?.small ?? null,
      lastDate: last?.date instanceof Date ? last.date.getTime() : null,
    });
  }
  return chats;
}

const MAX_AVATAR = 256 * 1024;
// A chat's small profile photo as an image Blob, or null.
export async function downloadAvatar(client, photo, signal) {
  if (!photo) return null;
  const bytes = await client.downloadAsBuffer(photo, { abortSignal: signal });
  if (!bytes?.byteLength || bytes.byteLength > MAX_AVATAR) return null;
  // Profile photos are always JPEG; a fixed type keeps the blob inert.
  return new Blob([bytes], { type: "image/jpeg" });
}

export function mediaFor(message) {
  // Skip ephemeral and protected content instead of making a copy.
  if (message.raw.noforwards || message.chat.raw.noforwards || message.ttlPeriod) return null;
  const media = message.media;
  if (!(media instanceof FileLocation) || message.raw.media?.ttlSeconds) return null;
  return media;
}

// What can be shown inside the conversation, or null. Self-destructing media
// is never previewed; protected chats are shown (as in Telegram) but the
// Download button stays hidden for them via mediaFor().
export function previewFor(message) {
  const media = message.media;
  if (!(media instanceof FileLocation) || message.ttlPeriod || message.raw.media?.ttlSeconds) return null;
  const thumb = pickThumb(media);
  const small = (media.fileSize ?? Infinity) <= MAX_MEDIA;
  switch (media.type) {
    case "photo":
      return { kind: "image", width: media.width, height: media.height, spoiler: media.hasSpoiler };
    case "sticker":
      if (media.mimeType === "image/webp" && small) return { kind: "image", width: media.width || 256, height: media.height || 256, sticker: true };
      if (media.mimeType === "video/webm" && small) return { kind: "video", loop: true, width: media.width || 256, height: media.height || 256, sticker: true };
      return thumb ? { kind: "thumb", width: 256, height: 256, sticker: true } : null;
    case "video": {
      const loop = media.isAnimation || media.isRound;
      if (loop && small) return { kind: "video", loop: true, width: media.width, height: media.height, round: media.isRound };
      return thumb ? { kind: "poster", width: media.width, height: media.height, playable: small, spoiler: media.hasSpoiler, duration: media.duration } : null;
    }
    default:
      return thumb && /^(image|video)\//.test(media.mimeType || "") ? { kind: "thumb", width: 320, height: 240 } : null;
  }
}

function pickThumb(media) {
  const list = media.thumbnails || [];
  return ["m", "x", "s", "y", "i"].map((t) => list.find((x) => x.type === t)).find(Boolean) || null;
}

const PREVIEW_TYPES = { image: "image/jpeg", webp: "image/webp", mp4: "video/mp4", webm: "video/webm" };

// Downloads what previewFor() described: "still" for the image or poster
// frame, "motion" for the playable video. Always a Blob with a fixed media type.
export async function downloadPreview(client, message, part, signal) {
  const media = message.media;
  let location = media;
  let type;
  if (part === "still") {
    if (media.type === "photo") {
      location = media.getThumbnail("x") || media.getThumbnail("y") || media.getThumbnail("m") || media;
      type = PREVIEW_TYPES.image;
    } else if (media.type === "sticker" && media.mimeType === "image/webp") {
      type = PREVIEW_TYPES.webp;
    } else {
      location = pickThumb(media);
      if (!location) return null;
      type = PREVIEW_TYPES.image;
    }
  } else {
    type = media.mimeType === "video/webm" ? PREVIEW_TYPES.webm : PREVIEW_TYPES.mp4;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of client.downloadAsIterable(location, { abortSignal: signal, limit: MAX_MEDIA + 1 })) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > MAX_MEDIA) throw new Error("Too large to preview");
    chunks.push(chunk);
  }
  return size ? new Blob(chunks, { type }) : null;
}

/** The raw input location and data centre of an mtcute file location. */
function rawLocation(media) {
  const location = typeof media.location === "function" ? media.location() : media.location;
  return { location, dcId: media.dcId };
}

/**
 * Downloads a file of any size as 1 MiB pages (upload.getFile with explicit
 * offset and limit), retrying a page whose connection dropped, and writes the
 * pages in order to `sink` ({ write, close, abort }). Returns `sink.close()`.
 */
export async function downloadPaged(client, media, { signal, onProgress, sink } = {}) {
  const size = media.fileSize;
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("Unknown file size");
  const { location } = rawLocation(media);
  if (ArrayBuffer.isView(location)) {
    await sink.write(location);
    onProgress?.(location.byteLength, location.byteLength);
    return sink.close();
  }
  if (!location || location._?.startsWith("inputWebFileLocation")) throw new Error("This file cannot be downloaded here");
  let dcId = media.dcId;
  const fetchPage = async (offset, limit, pageSignal) => {
    for (let hop = 0; hop < 3; hop++) {
      try {
        const result = await client.call({ _: "upload.getFile", location, offset, limit, precise: false, cdnSupported: false },
          { dcId, kind: "download", abortSignal: pageSignal, floodSleepThreshold: 60 });
        if (result._ !== "upload.file") throw new Error("Unsupported file redirect");
        return result.bytes.byteLength > Math.min(limit, size - offset) ? result.bytes.subarray(0, size - offset) : result.bytes;
      } catch (error) {
        const moved = tl.RpcError.is(error) ? Number(error.newDc ?? /^FILE_MIGRATE_(\d)$/.exec(error.text)?.[1]) : NaN;
        if (moved >= 1 && moved <= 5) { dcId = moved; continue; }
        throw error;
      }
    }
    throw new Error("Too many data centre redirects");
  };
  try {
    await fetchPages({ size, page: PAGE_SIZE, fetchPage, write: (bytes) => sink.write(bytes), onProgress, signal });
    return await sink.close();
  } catch (error) {
    await sink.abort?.().catch?.(() => {});
    throw error;
  }
}

/**
 * Downloads an attachment into memory (up to MAX_IN_MEMORY). Always an
 * opaque Blob so a sender-defined MIME type cannot execute.
 */
export async function downloadMedia(client, media, signal, onProgress) {
  if (!(media.fileSize > 0)) throw new Error("Incomplete download");
  if (media.fileSize > MAX_IN_MEMORY) throw new Error("File exceeds the browser download limit");
  const blob = await downloadPaged(client, media, { signal, onProgress, sink: memorySink("application/octet-stream") });
  if (blob.size !== media.fileSize) throw new Error("Incomplete download");
  return blob;
}

/** Plays a video larger than the preview limit: paged into memory with progress. */
export async function downloadVideo(client, media, signal, onProgress) {
  const type = media.mimeType === "video/webm" ? "video/webm" : "video/mp4";
  if (media.fileSize > MAX_IN_MEMORY) throw new Error("Too large to play in the browser");
  return downloadPaged(client, media, { signal, onProgress, sink: memorySink(type) });
}
