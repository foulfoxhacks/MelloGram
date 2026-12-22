// The secret-chat TL subset (decryptedMessage* and friends), ported from
// MelloGram's crates/mellogram-secret/src/tl.rs. 64-bit values are BigInt.
// test/secret.test.js mirrors the crate's tests.

export const id = {
  VECTOR: 0x1cb5c415, BOOL_TRUE: 0x997275b5, BOOL_FALSE: 0xbc799737,
  LAYER: 0x1be31789, MESSAGE_8: 0x1f814f1f, MESSAGE_17: 0x204d3878, MESSAGE_45: 0x36b091de, MESSAGE_73: 0x91cc4674,
  SERVICE_8: 0xaa48327d, SERVICE_17: 0x73164160,
  MEDIA_EMPTY: 0x089f5c4a, MEDIA_PHOTO_8: 0x32798a8c, MEDIA_PHOTO_45: 0xf1fa8d78, MEDIA_VIDEO_8: 0x4cee6ef3, MEDIA_VIDEO_17: 0x524a415d, MEDIA_VIDEO_45: 0x970c8c0e,
  MEDIA_GEO: 0x35480a59, MEDIA_CONTACT: 0x588a0a97, MEDIA_DOCUMENT_8: 0xb095434b, MEDIA_DOCUMENT_45: 0x7afe8ae2, MEDIA_DOCUMENT_143: 0x6abd9782,
  MEDIA_AUDIO_8: 0x6080758f, MEDIA_AUDIO_17: 0x57e0a9cb, MEDIA_EXTERNAL_DOCUMENT: 0xfa95b0dd, MEDIA_VENUE: 0x8a0df56f, MEDIA_WEBPAGE: 0xe50511d8,
  ACTION_SET_TTL: 0xa1733aec, ACTION_READ: 0x0c4f40be, ACTION_DELETE: 0x65614304, ACTION_SCREENSHOT: 0x8ac1f475, ACTION_FLUSH: 0x6719e45c,
  ACTION_RESEND: 0x511110b0, ACTION_NOTIFY_LAYER: 0xf3048883, ACTION_TYPING: 0xccb27641, ACTION_REQUEST_KEY: 0xf3c9611b,
  ACTION_ACCEPT_KEY: 0x6fe1735b, ACTION_ABORT_KEY: 0xdd05ec6b, ACTION_COMMIT_KEY: 0xec2e0b9b, ACTION_NOOP: 0xa82fdd63,
  ATTR_IMAGE_SIZE: 0x6c37c15c, ATTR_ANIMATED: 0x11b58939, ATTR_STICKER_23: 0xfb0a5727, ATTR_STICKER_45: 0x3a556302, ATTR_VIDEO_23: 0x5910cccb,
  ATTR_VIDEO_66: 0x0ef02ce6, ATTR_AUDIO_23: 0x051448e5, ATTR_AUDIO_45: 0xded218e0, ATTR_AUDIO_46: 0x9852f9c6, ATTR_FILENAME: 0x15590068,
  STICKERSET_SHORT_NAME: 0x861cc8a0, STICKERSET_EMPTY: 0xffb62b95,
  PHOTO_SIZE_EMPTY: 0x0e17e23c, PHOTO_SIZE: 0x77bfb61b, PHOTO_CACHED_SIZE: 0xe9a734fa, FILE_LOCATION_UNAVAILABLE: 0x7c596b46, FILE_LOCATION: 0x53d69076,
};

const ENTITY = {
  unknown: 0xbb92ba95, mention: 0xfa04579d, hashtag: 0x6f635b0d, botCommand: 0x6cef8ac7, url: 0x6ed02538, email: 0x64e475c2,
  bold: 0xbd610bc9, italic: 0x826f8b60, code: 0x28a20571, pre: 0x73924be0, textUrl: 0x76a6d327, underline: 0x9c4e7e8b,
  strike: 0xbf0693d4, blockquote: 0x020df5d0, spoiler: 0x32ca960f, customEmoji: 0xc8cf05f8,
};
const ENTITY_BY_ID = new Map(Object.entries(ENTITY).map(([k, v]) => [v, k]));

export const TYPING = {
  typing: 0x16bf744e, cancel: 0xfd5ec8f5, recordVideo: 0xa187d66f, uploadVideo: 0x92042ff7, recordAudio: 0xd52f73f7, uploadAudio: 0xe6ac8a6f,
  uploadPhoto: 0x990a3c1a, uploadDocument: 0x8faee98e, geoLocation: 0x176f8ba1, chooseContact: 0x628cbc6f, recordRound: 0x88f27fbc, uploadRound: 0xbb718624,
};
const TYPING_BY_ID = new Map(Object.entries(TYPING).map(([k, v]) => [v, k]));

const MAX_VECTOR = 4096;
const MAX_DEPTH = 8;
export const LAYER_RANDOM_BYTES = 15;

export class DecodeError extends Error {}
const short = () => new DecodeError("message ended early");
const enc = new TextEncoder();
const dec = new TextDecoder();

export class Writer {
  constructor() { this.parts = []; this.length = 0; }
  push(b) { this.parts.push(b); this.length += b.length; }
  u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); this.push(b); }
  i32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v | 0, true); this.push(b); }
  i64(v) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt.asIntN(64, BigInt(v)), true); this.push(b); }
  f64(v) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); this.push(b); }
  bytes(b) {
    const head = b.length < 254 ? Uint8Array.of(b.length) : Uint8Array.of(254, b.length & 255, (b.length >> 8) & 255, (b.length >> 16) & 255);
    this.push(head);
    this.push(Uint8Array.from(b));
    const pad = (4 - ((head.length + b.length) % 4)) % 4;
    if (pad) this.push(new Uint8Array(pad));
  }
  string(s) { this.bytes(enc.encode(s)); }
  vecI64(list) { this.u32(id.VECTOR); this.i32(list.length); for (const x of list) this.i64(x); }
  get buf() {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const p of this.parts) { out.set(p, at); at += p.length; }
    return out;
  }
}

export class Reader {
  constructor(data) { this.data = data; this.view = new DataView(data.buffer, data.byteOffset, data.byteLength); this.pos = 0; this.depth = 0; }
  get remaining() { return this.data.length - this.pos; }
  take(n) { if (this.remaining < n) throw short(); const s = this.data.subarray(this.pos, this.pos + n); this.pos += n; return s; }
  u32() { if (this.remaining < 4) throw short(); const v = this.view.getUint32(this.pos, true); this.pos += 4; return v; }
  i32() { if (this.remaining < 4) throw short(); const v = this.view.getInt32(this.pos, true); this.pos += 4; return v; }
  i64() { if (this.remaining < 8) throw short(); const v = this.view.getBigInt64(this.pos, true); this.pos += 8; return v; }
  f64() { if (this.remaining < 8) throw short(); const v = this.view.getFloat64(this.pos, true); this.pos += 8; return v; }
  bytes() {
    const first = this.take(1)[0];
    let len; let header;
    if (first < 254) { len = first; header = 1; } else if (first === 254) { const b = this.take(3); len = b[0] | (b[1] << 8) | (b[2] << 16); header = 4; } else throw new DecodeError("bad byte string length");
    const out = this.take(len).slice();
    this.take((4 - ((header + len) % 4)) % 4);
    return out;
  }
  string() { return dec.decode(this.bytes()); }
  vecLen(minItem) {
    if (this.u32() !== id.VECTOR) throw new DecodeError("expected a vector");
    const n = this.i32();
    if (n < 0 || n > MAX_VECTOR || n * minItem > this.remaining) throw new DecodeError("vector length out of range");
    return n;
  }
  vecI64() { const n = this.vecLen(8); return Array.from({ length: n }, () => this.i64()); }
  enter() { if (++this.depth > MAX_DEPTH) throw new DecodeError("nested too deeply"); }
  leave() { this.depth--; }
}

// ---- entities ----

/** The layer each entity first appeared in; older peers do not get them. */
export function entityMinLayer(type) {
  if (type === "underline" || type === "strike" || type === "blockquote") return 101;
  if (type === "spoiler" || type === "customEmoji") return 144;
  return 45;
}

function writeEntity(w, e) {
  w.u32(ENTITY[e.type]);
  w.i32(e.offset);
  w.i32(e.length);
  if (e.type === "pre") w.string(e.language || "");
  else if (e.type === "textUrl") w.string(e.url);
  else if (e.type === "customEmoji") w.i64(e.documentId);
}

function readEntity(r) {
  const cid = r.u32();
  const offset = r.i32();
  const length = r.i32();
  const type = ENTITY_BY_ID.get(cid);
  if (!type) throw new DecodeError(`unknown entity 0x${cid.toString(16)}`);
  const e = { type, offset, length };
  if (type === "pre") e.language = r.string();
  else if (type === "textUrl") e.url = r.string();
  else if (type === "customEmoji") e.documentId = r.i64();
  return e;
}

// ---- document attributes, photo sizes, media ----

function writeAttr(w, a) {
  switch (a.type) {
    case "imageSize": w.u32(id.ATTR_IMAGE_SIZE); w.i32(a.w); w.i32(a.h); break;
    case "animated": w.u32(id.ATTR_ANIMATED); break;
    case "sticker": w.u32(id.ATTR_STICKER_45); w.string(a.alt); if (a.setShortName != null) { w.u32(id.STICKERSET_SHORT_NAME); w.string(a.setShortName); } else w.u32(id.STICKERSET_EMPTY); break;
    case "video": w.u32(id.ATTR_VIDEO_66); w.u32(a.round ? 1 : 0); w.i32(a.duration); w.i32(a.w); w.i32(a.h); break;
    case "audio": {
      w.u32(id.ATTR_AUDIO_46);
      w.u32((a.voice ? 1 << 10 : 0) | (a.title != null ? 1 : 0) | (a.performer != null ? 2 : 0) | (a.waveform != null ? 4 : 0));
      w.i32(a.duration);
      if (a.title != null) w.string(a.title);
      if (a.performer != null) w.string(a.performer);
      if (a.waveform != null) w.bytes(a.waveform);
      break;
    }
    case "filename": w.u32(id.ATTR_FILENAME); w.string(a.name); break;
    default: throw new Error(`cannot encode attribute ${a.type}`);
  }
}

function readAttr(r) {
  const cid = r.u32();
  switch (cid) {
    case id.ATTR_IMAGE_SIZE: return { type: "imageSize", w: r.i32(), h: r.i32() };
    case id.ATTR_ANIMATED: return { type: "animated" };
    case id.ATTR_STICKER_23: return { type: "sticker", alt: "", setShortName: null };
    case id.ATTR_STICKER_45: {
      const alt = r.string();
      const set = r.u32();
      if (set === id.STICKERSET_SHORT_NAME) return { type: "sticker", alt, setShortName: r.string() };
      if (set === id.STICKERSET_EMPTY) return { type: "sticker", alt, setShortName: null };
      throw new DecodeError("unknown sticker set");
    }
    case id.ATTR_VIDEO_23: return { type: "video", round: false, duration: r.i32(), w: r.i32(), h: r.i32() };
    case id.ATTR_VIDEO_66: { const flags = r.u32(); return { type: "video", round: (flags & 1) !== 0, duration: r.i32(), w: r.i32(), h: r.i32() }; }
    case id.ATTR_AUDIO_23: return { type: "audio", voice: false, duration: r.i32(), title: null, performer: null, waveform: null };
    case id.ATTR_AUDIO_45: return { type: "audio", voice: false, duration: r.i32(), title: r.string(), performer: r.string(), waveform: null };
    case id.ATTR_AUDIO_46: {
      const flags = r.u32();
      const duration = r.i32();
      const title = flags & 1 ? r.string() : null;
      const performer = flags & 2 ? r.string() : null;
      const waveform = flags & 4 ? r.bytes() : null;
      return { type: "audio", voice: (flags & (1 << 10)) !== 0, duration, title, performer, waveform };
    }
    case id.ATTR_FILENAME: return { type: "filename", name: r.string() };
    default: throw new DecodeError(`unknown document attribute 0x${cid.toString(16)}`);
  }
}

const readAttrs = (r) => Array.from({ length: r.vecLen(4) }, () => readAttr(r));
function writeAttrs(w, list) { w.u32(id.VECTOR); w.i32(list.length); for (const a of list) writeAttr(w, a); }

function readPhotoSize(r) {
  const cid = r.u32();
  const kind = r.string();
  if (cid === id.PHOTO_SIZE_EMPTY) return { kind, w: 0, h: 0, bytes: null };
  const loc = r.u32();
  if (loc === id.FILE_LOCATION_UNAVAILABLE) { r.i64(); r.i32(); r.i64(); } else if (loc === id.FILE_LOCATION) { r.i32(); r.i64(); r.i32(); r.i64(); } else throw new DecodeError("unknown file location");
  const w = r.i32();
  const h = r.i32();
  if (cid === id.PHOTO_SIZE) { r.i32(); return { kind, w, h, bytes: null }; }
  if (cid === id.PHOTO_CACHED_SIZE) return { kind, w, h, bytes: r.bytes() };
  throw new DecodeError("unknown photo size");
}
function writePhotoSize(w, s) {
  if (s?.bytes && s.w > 0) { w.u32(id.PHOTO_CACHED_SIZE); w.string(s.kind); w.u32(id.FILE_LOCATION_UNAVAILABLE); w.i64(0n); w.i32(0); w.i64(0n); w.i32(s.w); w.i32(s.h); w.bytes(s.bytes); } else { w.u32(id.PHOTO_SIZE_EMPTY); w.string(s?.kind || ""); }
}

const fileKey = (r) => ({ key: r.bytes(), iv: r.bytes() });
const i32Size = (n, what) => { if (n > 0x7fffffff) throw new Error(`${what} too large`); return Number(n); };

function writeMedia(w, m, layer) {
  switch (m.type) {
    case "empty": w.u32(id.MEDIA_EMPTY); break;
    case "photo": w.u32(id.MEDIA_PHOTO_45); w.bytes(m.thumb); w.i32(m.thumbW); w.i32(m.thumbH); w.i32(m.w); w.i32(m.h); w.i32(i32Size(m.size, "photo")); w.bytes(m.file.key); w.bytes(m.file.iv); w.string(m.caption || ""); break;
    case "video": w.u32(id.MEDIA_VIDEO_45); w.bytes(m.thumb); w.i32(m.thumbW); w.i32(m.thumbH); w.i32(m.duration); w.string(m.mime); w.i32(m.w); w.i32(m.h); w.i32(i32Size(m.size, "video")); w.bytes(m.file.key); w.bytes(m.file.iv); w.string(m.caption || ""); break;
    case "document": {
      const big = layer >= 143;
      w.u32(big ? id.MEDIA_DOCUMENT_143 : id.MEDIA_DOCUMENT_45);
      w.bytes(m.thumb); w.i32(m.thumbW); w.i32(m.thumbH); w.string(m.mime);
      if (big) w.i64(m.size); else w.i32(i32Size(m.size, "the other side's app cannot receive files over 2 GB; file"));
      w.bytes(m.file.key); w.bytes(m.file.iv); writeAttrs(w, m.attributes); w.string(m.caption || "");
      break;
    }
    case "audio": w.u32(id.MEDIA_AUDIO_17); w.i32(m.duration); w.string(m.mime); w.i32(i32Size(m.size, "audio")); w.bytes(m.file.key); w.bytes(m.file.iv); break;
    case "geo": w.u32(id.MEDIA_GEO); w.f64(m.lat); w.f64(m.long); break;
    case "contact": w.u32(id.MEDIA_CONTACT); w.string(m.phone); w.string(m.firstName); w.string(m.lastName); w.i32(m.userId); break;
    case "externalDocument": w.u32(id.MEDIA_EXTERNAL_DOCUMENT); w.i64(m.id); w.i64(m.accessHash); w.i32(m.date); w.string(m.mime); w.i32(m.size); writePhotoSize(w, m.thumb); w.i32(m.dcId); writeAttrs(w, m.attributes); break;
    case "venue": w.u32(id.MEDIA_VENUE); w.f64(m.lat); w.f64(m.long); w.string(m.title); w.string(m.address); w.string(m.provider); w.string(m.venueId); break;
    case "webPage": w.u32(id.MEDIA_WEBPAGE); w.string(m.url); break;
    default: throw new Error(`cannot encode media ${m.type}`);
  }
}

function readMedia(r) {
  r.enter();
  try {
    const cid = r.u32();
    switch (cid) {
      case id.MEDIA_EMPTY: return { type: "empty" };
      case id.MEDIA_PHOTO_8: case id.MEDIA_PHOTO_45: {
        const m = { type: "photo", thumb: r.bytes(), thumbW: r.i32(), thumbH: r.i32(), w: r.i32(), h: r.i32(), size: BigInt(r.i32()), file: fileKey(r) };
        m.caption = cid === id.MEDIA_PHOTO_45 ? r.string() : "";
        return m;
      }
      case id.MEDIA_VIDEO_8: case id.MEDIA_VIDEO_17: case id.MEDIA_VIDEO_45: {
        const m = { type: "video", thumb: r.bytes(), thumbW: r.i32(), thumbH: r.i32(), duration: r.i32() };
        m.mime = cid === id.MEDIA_VIDEO_8 ? "video/mp4" : r.string();
        Object.assign(m, { w: r.i32(), h: r.i32(), size: BigInt(r.i32()), file: fileKey(r) });
        m.caption = cid === id.MEDIA_VIDEO_45 ? r.string() : "";
        return m;
      }
      case id.MEDIA_GEO: return { type: "geo", lat: r.f64(), long: r.f64() };
      case id.MEDIA_CONTACT: return { type: "contact", phone: r.string(), firstName: r.string(), lastName: r.string(), userId: r.i32() };
      case id.MEDIA_DOCUMENT_8: {
        const m = { type: "document", thumb: r.bytes(), thumbW: r.i32(), thumbH: r.i32() };
        const name = r.string();
        return Object.assign(m, { mime: r.string(), size: BigInt(r.i32()), file: fileKey(r), attributes: [{ type: "filename", name }], caption: "" });
      }
      case id.MEDIA_DOCUMENT_45: case id.MEDIA_DOCUMENT_143: {
        const m = { type: "document", thumb: r.bytes(), thumbW: r.i32(), thumbH: r.i32(), mime: r.string() };
        m.size = cid === id.MEDIA_DOCUMENT_143 ? r.i64() : BigInt(r.i32());
        return Object.assign(m, { file: fileKey(r), attributes: readAttrs(r), caption: r.string() });
      }
      case id.MEDIA_AUDIO_8: case id.MEDIA_AUDIO_17: {
        const duration = r.i32();
        const mime = cid === id.MEDIA_AUDIO_17 ? r.string() : "audio/ogg";
        return { type: "audio", duration, mime, size: BigInt(r.i32()), file: fileKey(r) };
      }
      case id.MEDIA_EXTERNAL_DOCUMENT: return { type: "externalDocument", id: r.i64(), accessHash: r.i64(), date: r.i32(), mime: r.string(), size: r.i32(), thumb: readPhotoSize(r), dcId: r.i32(), attributes: readAttrs(r) };
      case id.MEDIA_VENUE: return { type: "venue", lat: r.f64(), long: r.f64(), title: r.string(), address: r.string(), provider: r.string(), venueId: r.string() };
      case id.MEDIA_WEBPAGE: return { type: "webPage", url: r.string() };
      default: throw new DecodeError(`unknown media 0x${cid.toString(16)}`);
    }
  } finally { r.leave(); }
}

// ---- service actions ----

function writeAction(w, a) {
  switch (a.type) {
    case "setTtl": w.u32(id.ACTION_SET_TTL); w.i32(a.seconds); break;
    case "readMessages": w.u32(id.ACTION_READ); w.vecI64(a.randomIds); break;
    case "deleteMessages": w.u32(id.ACTION_DELETE); w.vecI64(a.randomIds); break;
    case "screenshot": w.u32(id.ACTION_SCREENSHOT); w.vecI64(a.randomIds); break;
    case "flushHistory": w.u32(id.ACTION_FLUSH); break;
    case "resend": w.u32(id.ACTION_RESEND); w.i32(a.startSeqNo); w.i32(a.endSeqNo); break;
    case "notifyLayer": w.u32(id.ACTION_NOTIFY_LAYER); w.i32(a.layer); break;
    case "typing": w.u32(id.ACTION_TYPING); w.u32(TYPING[a.action]); break;
    case "requestKey": w.u32(id.ACTION_REQUEST_KEY); w.i64(a.exchangeId); w.bytes(a.gA); break;
    case "acceptKey": w.u32(id.ACTION_ACCEPT_KEY); w.i64(a.exchangeId); w.bytes(a.gB); w.i64(a.keyFingerprint); break;
    case "abortKey": w.u32(id.ACTION_ABORT_KEY); w.i64(a.exchangeId); break;
    case "commitKey": w.u32(id.ACTION_COMMIT_KEY); w.i64(a.exchangeId); w.i64(a.keyFingerprint); break;
    case "noop": w.u32(id.ACTION_NOOP); break;
    default: throw new Error(`cannot encode action ${a.type}`);
  }
}

function readAction(r) {
  const cid = r.u32();
  switch (cid) {
    case id.ACTION_SET_TTL: return { type: "setTtl", seconds: r.i32() };
    case id.ACTION_READ: return { type: "readMessages", randomIds: r.vecI64() };
    case id.ACTION_DELETE: return { type: "deleteMessages", randomIds: r.vecI64() };
    case id.ACTION_SCREENSHOT: return { type: "screenshot", randomIds: r.vecI64() };
    case id.ACTION_FLUSH: return { type: "flushHistory" };
    case id.ACTION_RESEND: return { type: "resend", startSeqNo: r.i32(), endSeqNo: r.i32() };
    case id.ACTION_NOTIFY_LAYER: return { type: "notifyLayer", layer: r.i32() };
    case id.ACTION_TYPING: {
      const t = r.u32();
      const action = TYPING_BY_ID.get(t);
      if (!action) throw new DecodeError(`unknown typing action 0x${t.toString(16)}`);
      return { type: "typing", action };
    }
    case id.ACTION_REQUEST_KEY: return { type: "requestKey", exchangeId: r.i64(), gA: r.bytes() };
    case id.ACTION_ACCEPT_KEY: return { type: "acceptKey", exchangeId: r.i64(), gB: r.bytes(), keyFingerprint: r.i64() };
    case id.ACTION_ABORT_KEY: return { type: "abortKey", exchangeId: r.i64() };
    case id.ACTION_COMMIT_KEY: return { type: "commitKey", exchangeId: r.i64(), keyFingerprint: r.i64() };
    case id.ACTION_NOOP: return { type: "noop" };
    default: throw new DecodeError(`unknown service action 0x${cid.toString(16)}`);
  }
}

// ---- messages ----
// A message is { kind: "message", randomId, ttl, message, media, entities, viaBotName,
// replyToRandomId, groupedId, noWebpage, silent } or { kind: "service", randomId, action }.

export const textMessage = (randomId, message, extra = {}) => ({ kind: "message", randomId: BigInt(randomId), ttl: 0, message, media: null, entities: [], viaBotName: null, replyToRandomId: null, groupedId: null, noWebpage: false, silent: false, ...extra });
export const serviceMessage = (randomId, action) => ({ kind: "service", randomId: BigInt(randomId), action });

/** Serialises for a peer on `layer` (≥ 73): entities it does not know are dropped. */
export function writeMessage(w, m, layer) {
  if (m.kind === "service") { w.u32(id.SERVICE_17); w.i64(m.randomId); writeAction(w, m.action); return; }
  const entities = (m.entities || []).filter((e) => entityMinLayer(e.type) <= layer);
  const media = m.media && m.media.type !== "empty" ? m.media : null;
  let flags = 0;
  if (m.noWebpage) flags |= 1 << 1;
  if (m.replyToRandomId != null) flags |= 1 << 3;
  if (m.silent) flags |= 1 << 5;
  if (entities.length) flags |= 1 << 7;
  if (media) flags |= 1 << 9;
  if (m.viaBotName != null) flags |= 1 << 11;
  if (m.groupedId != null) flags |= 1 << 17;
  w.u32(id.MESSAGE_73);
  w.u32(flags);
  w.i64(m.randomId);
  w.i32(m.ttl || 0);
  w.string(m.message);
  if (media) writeMedia(w, media, layer);
  if (entities.length) { w.u32(id.VECTOR); w.i32(entities.length); for (const e of entities) writeEntity(w, e); }
  if (m.viaBotName != null) w.string(m.viaBotName);
  if (m.replyToRandomId != null) w.i64(m.replyToRandomId);
  if (m.groupedId != null) w.i64(m.groupedId);
}

export function readMessage(r) {
  r.enter();
  try {
    const cid = r.u32();
    switch (cid) {
      case id.SERVICE_17: return serviceMessage(r.i64(), readAction(r));
      case id.SERVICE_8: { const randomId = r.i64(); r.bytes(); return serviceMessage(randomId, readAction(r)); }
      case id.MESSAGE_8: {
        const randomId = r.i64();
        r.bytes();
        const message = r.string();
        const media = readMedia(r);
        return textMessage(randomId, message, { media: media.type === "empty" ? null : media });
      }
      case id.MESSAGE_17: {
        const randomId = r.i64();
        const ttl = r.i32();
        const message = r.string();
        const media = readMedia(r);
        return textMessage(randomId, message, { ttl, media: media.type === "empty" ? null : media });
      }
      case id.MESSAGE_45: case id.MESSAGE_73: {
        const flags = r.u32();
        const randomId = r.i64();
        const ttl = r.i32();
        const message = r.string();
        let media = null;
        if (flags & (1 << 9)) { const m = readMedia(r); media = m.type === "empty" ? null : m; }
        const entities = flags & (1 << 7) ? Array.from({ length: r.vecLen(12) }, () => readEntity(r)) : [];
        const viaBotName = flags & (1 << 11) ? r.string() : null;
        const replyToRandomId = flags & (1 << 3) ? r.i64() : null;
        const groupedId = cid === id.MESSAGE_73 && flags & (1 << 17) ? r.i64() : null;
        return textMessage(randomId, message, { ttl, media, entities, viaBotName, replyToRandomId, groupedId, noWebpage: (flags & 2) !== 0, silent: (flags & 32) !== 0 });
      }
      default: throw new DecodeError(`unknown message 0x${cid.toString(16)}`);
    }
  } finally { r.leave(); }
}

/** decryptedMessageLayer; `bodyLayer` is the layer the inner message is written in. */
export function writeLayer(header, bodyLayer, message, random) {
  const w = new Writer();
  w.u32(id.LAYER);
  w.bytes(random);
  w.i32(header.layer);
  w.i32(header.inSeqNo);
  w.i32(header.outSeqNo);
  writeMessage(w, message, bodyLayer);
  return w.buf;
}

/** { layered: true, header, message | error } or { layered: false, message }. */
export function readPayload(data) {
  if (data.length < 4) throw short();
  const r = new Reader(data);
  if (new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true) !== id.LAYER) return { layered: false, message: readMessage(r) };
  r.u32();
  if (r.bytes().length < LAYER_RANDOM_BYTES) throw new DecodeError("layer wrapper has too few random bytes");
  const header = { layer: r.i32(), inSeqNo: r.i32(), outSeqNo: r.i32() };
  try { return { layered: true, header, message: readMessage(r) }; } catch (e) { return { layered: true, header, error: String(e?.message || e) }; }
}
