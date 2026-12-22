// Large media in the browser: Range-style paging for downloads and part
// planning for uploads. DOM-free and mtcute-free so `node --test` covers it.
//
// The relay moves opaque MTProto bytes with a byte budget per connection, so a
// big file cannot be one long request. Downloads are fetched as 1 MiB pages
// (`upload.getFile` with explicit offset and limit); a page that fails because
// the connection closed is asked for again on the next connection, so a reset
// costs one page, not the whole file. Pages are written to the sink strictly
// in order even when several are in flight.

export const KiB = 1024;
export const MiB = 1024 * KiB;

/** One download page. Telegram's rules: a multiple of 4 KiB that divides 1 MiB. */
export const PAGE_SIZE = MiB;
/** Pages in flight at once. */
export const PAGE_CONCURRENCY = 2;
/** Attempts per page before the download gives up. */
export const PAGE_RETRIES = 4;

/** Telegram's file size ceilings (2000 MiB; Premium 4000 MiB). */
export const MAX_FILE = 2000 * MiB;
export const MAX_FILE_PREMIUM = 4000 * MiB;
/** Above this Telegram wants upload.saveBigFilePart. */
export const BIG_FILE = 10 * MiB;
/** Up to this, a download may be kept in memory when the browser cannot stream to disk. */
export const MAX_IN_MEMORY = 512 * MiB;
/** Inline previews (photos, GIFs, short videos) stay small. */
export const MAX_PREVIEW = 32 * MiB;

/**
 * True when (offset, limit) is a request `upload.getFile` accepts: both
 * multiples of 4 KiB, the limit divides 1 MiB, and the page does not cross a
 * 1 MiB boundary.
 */
export function validPage(offset, limit) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(limit)) return false;
  if (offset < 0 || limit <= 0 || limit > MiB) return false;
  if (offset % (4 * KiB) || limit % (4 * KiB) || MiB % limit) return false;
  return Math.floor(offset / MiB) === Math.floor((offset + limit - 1) / MiB);
}

/** The pages covering `size` bytes. */
export function planPages(size, page = PAGE_SIZE) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("file size must be a non-negative integer");
  if (!validPage(0, page)) throw new Error("invalid page size");
  const pages = [];
  for (let offset = 0; offset < size; offset += page) pages.push({ offset, limit: page, index: pages.length });
  return pages;
}

/**
 * How an upload is split: part size, part count and whether Telegram needs the
 * "big file" method. Part sizes follow Telegram's rules (a multiple of 1 KiB
 * that divides 512 KiB, at most 4000 parts; 8000 with Premium).
 */
export function planUpload(size, { premium = false } = {}) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("nothing to upload");
  const max = premium ? MAX_FILE_PREMIUM : MAX_FILE;
  if (size > max) throw new Error(`files are limited to ${formatBytes(max)}`);
  const partSize = size <= 100 * MiB ? 128 * KiB : size <= 750 * MiB ? 256 * KiB : 512 * KiB;
  const parts = Math.ceil(size / partSize);
  if (parts > (premium ? 8000 : 4000)) throw new Error("too many parts");
  return { partSize, parts, big: size > BIG_FILE };
}

/** The largest file this account may send or receive. */
export const fileLimit = (premium) => (premium ? MAX_FILE_PREMIUM : MAX_FILE);

export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < KiB) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let value = n / KiB;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function progressLabel(done, total) {
  if (!total) return formatBytes(done);
  const pct = Math.min(100, Math.floor((done / total) * 100));
  return `${pct}% · ${formatBytes(done)} of ${formatBytes(total)}`;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

/**
 * Fetches `size` bytes page by page and hands them to `write(bytes, page)` in
 * order. `fetchPage(offset, limit, signal)` returns the page's bytes; the last
 * page may be short. Each page is retried up to `retries` times with a short
 * back-off. `onProgress(done, total)` reports bytes written.
 */
export async function fetchPages({ size, fetchPage, write, onProgress, signal, page = PAGE_SIZE, concurrency = PAGE_CONCURRENCY, retries = PAGE_RETRIES, backoff = 400 }) {
  const pages = planPages(size, page);
  const results = new Map();
  let next = 0;
  let written = 0;
  let done = 0;
  let failure = null;
  let wake = null;

  const fetchOne = async (p) => {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      try {
        const bytes = await fetchPage(p.offset, p.limit, signal);
        const expected = Math.min(p.limit, size - p.offset);
        if (!bytes || bytes.byteLength !== expected) throw new Error("short page");
        return bytes;
      } catch (error) {
        if (signal?.aborted || attempt >= retries) throw error;
        await sleep(backoff * attempt, signal);
      }
    }
  };

  const worker = async () => {
    while (!failure && next < pages.length) {
      const p = pages[next++];
      try {
        results.set(p.index, await fetchOne(p));
      } catch (error) {
        failure ||= error;
      }
      wake?.();
    }
  };

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, pages.length)) }, worker);
  const all = Promise.all(workers).then(() => wake?.());
  while (written < pages.length) {
    if (failure) break;
    if (results.has(written)) {
      const bytes = results.get(written);
      results.delete(written);
      await write(bytes, pages[written]);
      done += bytes.byteLength;
      written++;
      onProgress?.(done, size);
      continue;
    }
    await new Promise((resolve) => { wake = resolve; });
    wake = null;
  }
  await all;
  if (failure) throw failure;
  return done;
}

/** Keeps pages in memory and returns them as one Blob. */
export function memorySink(type = "application/octet-stream", limit = MAX_IN_MEMORY) {
  const parts = [];
  let size = 0;
  return {
    async write(bytes) {
      size += bytes.byteLength;
      if (size > limit) throw new Error("too large to keep in memory");
      parts.push(bytes);
    },
    async close() { return new Blob(parts, { type }); },
    async abort() { parts.length = 0; },
  };
}
