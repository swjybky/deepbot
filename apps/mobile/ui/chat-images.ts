import type { ChatImage } from "../../../packages/agent/src/protocol.ts";

export type ImageDimensions = { width: number; height: number };

export type CachedChatImage = {
  uri: string;
  mimeType: string;
  bytes: number;
  dimensions: ImageDimensions | null;
};

export type ChatImageRequest = {
  scopeKey: string;
  hostId: string;
  botId: string;
  messageId: string;
  image: ChatImage;
  priority: number;
};

export type ChatImageState =
  | { status: "loading" }
  | { status: "ready"; entry: CachedChatImage }
  | { status: "error"; message: string };

export const INLINE_IMAGE_MAX_HEIGHT = 280;

const DEFAULT_MAX_ITEMS = 64;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT = 3;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

const DATA_IMAGE_PREFIXES: readonly { prefix: string; mimeType: "image/png" | "image/jpeg" | "image/webp" }[] = [
  { prefix: "data:image/png;base64,", mimeType: "image/png" },
  { prefix: "data:image/jpeg;base64,", mimeType: "image/jpeg" },
  { prefix: "data:image/webp;base64,", mimeType: "image/webp" },
];

function validDimensions(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0;
}

/** Decodes up to `maxBytes` from a base64 string without relying on Node `Buffer`. */
export function decodeBase64Prefix(b64: string, maxBytes: number): Uint8Array {
  if (!b64 || maxBytes <= 0) return new Uint8Array(0);
  const maxQuadChars = Math.min(b64.length - (b64.length % 4), Math.ceil(maxBytes / 3) * 4);
  if (maxQuadChars < 4) return new Uint8Array(0);
  const out = new Uint8Array(Math.min(maxBytes, Math.floor((maxQuadChars / 4) * 3)));
  let pos = 0;
  for (let i = 0; i < maxQuadChars && pos < out.length; i += 4) {
    const c0 = b64.charCodeAt(i);
    const c1 = b64.charCodeAt(i + 1);
    const c2 = b64.charCodeAt(i + 2);
    const c3 = b64.charCodeAt(i + 3);
    const v0 = c0 < 256 ? BASE64_LOOKUP[c0]! : -1;
    const v1 = c1 < 256 ? BASE64_LOOKUP[c1]! : -1;
    if (v0 < 0 || v1 < 0) return new Uint8Array(0);
    const pad2 = c2 === 61;
    const pad3 = c3 === 61;
    if (pad2 && !pad3) return new Uint8Array(0);
    const v2 = pad2 ? 0 : c2 < 256 ? BASE64_LOOKUP[c2]! : -1;
    const v3 = pad3 ? 0 : c3 < 256 ? BASE64_LOOKUP[c3]! : -1;
    if (v2 < 0 || v3 < 0) return new Uint8Array(0);
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[pos++] = (triple >>> 16) & 0xff;
    if (!pad2 && pos < out.length) out[pos++] = (triple >>> 8) & 0xff;
    if (!pad3 && pos < out.length) out[pos++] = triple & 0xff;
  }
  return pos === out.length ? out : out.subarray(0, pos);
}

/** Extracts pixel dimensions from PNG, WebP, or JPEG header bytes. */
export function parseImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const width = ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0;
    const height = ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0;
    return validDimensions(width, height) ? { width, height } : null;
  }

  if (
    bytes.length >= 25 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const c0 = bytes[12]!;
    const c1 = bytes[13]!;
    const c2 = bytes[14]!;
    const c3 = bytes[15]!;
    // VP8X
    if (bytes.length >= 30 && c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return validDimensions(width, height) ? { width, height } : null;
    }
    // VP8L
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c && bytes[20] === 0x2f) {
      const dims = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
      const width = 1 + (dims & 0x3fff);
      const height = 1 + ((dims >>> 14) & 0x3fff);
      return validDimensions(width, height) ? { width, height } : null;
    }
    // VP8 (lossy)
    if (bytes.length >= 30 && c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
      const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
      return validDimensions(width, height) ? { width, height } : null;
    }
    return null;
  }

  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    for (let offset = 2; offset + 8 < bytes.length && bytes[offset] === 0xff;) {
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      const marker = bytes[offset++]!;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xda || marker === 0xd9 || offset + 1 >= bytes.length) break;
      const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
      if (length < 2 || offset + length > bytes.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && length >= 8 && offset + 6 < bytes.length) {
        const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
        const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        return validDimensions(width, height) ? { width, height } : null;
      }
      offset += length;
    }
  }

  return null;
}

function isBase64Byte(code: number): boolean {
  return code < 256 && BASE64_LOOKUP[code]! >= 0;
}

function parseDataImageUri(dataUrl: string): { mimeType: "image/png" | "image/jpeg" | "image/webp"; payloadOffset: number; payloadLength: number; bytes: number } | null {
  let mimeType: "image/png" | "image/jpeg" | "image/webp" | undefined;
  let payloadOffset = 0;
  for (const entry of DATA_IMAGE_PREFIXES) {
    if (dataUrl.startsWith(entry.prefix)) {
      mimeType = entry.mimeType;
      payloadOffset = entry.prefix.length;
      break;
    }
  }
  if (!mimeType) return null;
  const payloadLength = dataUrl.length - payloadOffset;
  if (payloadLength < 4 || payloadLength % 4 !== 0) return null;
  const end = dataUrl.length;
  const pad = dataUrl.charCodeAt(end - 1) === 61 ? (dataUrl.charCodeAt(end - 2) === 61 ? 2 : 1) : 0;
  if (pad === 2 && !isBase64Byte(dataUrl.charCodeAt(end - 3))) return null;
  if (pad === 1 && !isBase64Byte(dataUrl.charCodeAt(end - 2))) return null;
  if (pad === 0 && !isBase64Byte(dataUrl.charCodeAt(end - 1))) return null;
  // Validate the first block and tail characters without scanning multi-MB strings with regex.
  const checkPrefixEnd = Math.min(end - pad, payloadOffset + 64);
  for (let i = payloadOffset; i < checkPrefixEnd; i++) {
    if (!isBase64Byte(dataUrl.charCodeAt(i))) return null;
  }
  const bytes = (payloadLength / 4) * 3 - pad;
  if (bytes < 1) return null;
  return { mimeType, payloadOffset, payloadLength, bytes };
}

function parseDimensionsFromParsedUri(dataUrl: string, parsed: { mimeType: "image/png" | "image/jpeg" | "image/webp"; payloadOffset: number }): ImageDimensions | null {
  const maxBytes = parsed.mimeType === "image/jpeg" ? 65536 : 32;
  const maxChars = Math.ceil(maxBytes / 3) * 4;
  const prefixSlice = dataUrl.slice(parsed.payloadOffset, parsed.payloadOffset + maxChars);
  return parseImageDimensions(decodeBase64Prefix(prefixSlice, maxBytes));
}

/** Parses natural dimensions from a `data:image/*;base64,...` URI by decoding only the header prefix. */
export function parseImageDimensionsFromBase64(dataUrl: string): ImageDimensions | null {
  const parsed = parseDataImageUri(dataUrl);
  if (!parsed) return null;
  return parseDimensionsFromParsedUri(dataUrl, parsed);
}

/** Computes the maximum inline image width inside a pure-image or image+text bubble. */
export function inlineImageMaxWidth(listWidth: number, imageOnly: boolean): number {
  const base = listWidth > 0 ? listWidth : 360;
  const bubbleMax = Math.floor(base * 0.85);
  return imageOnly ? Math.min(252, Math.max(160, bubbleMax - 2)) : Math.min(264, Math.max(160, bubbleMax - 16));
}

/** Fits an inline image container to the image aspect ratio within responsive mobile bubble bounds. */
export function fitChatImageBox(
  natural: ImageDimensions | null,
  options: {
    maxWidth: number;
    maxHeight: number;
    minWidth?: number;
    minHeight?: number;
    fallbackWidth?: number;
    fallbackHeight?: number;
  },
): { width: number; height: number } {
  const minWidth = options.minWidth ?? 88;
  const minHeight = options.minHeight ?? 64;
  const fallbackWidth = options.fallbackWidth ?? 200;
  const fallbackHeight = options.fallbackHeight ?? 150;
  const safeMaxW = Math.max(minWidth, Math.floor(options.maxWidth));
  const safeMaxH = Math.max(minHeight, Math.floor(options.maxHeight));
  if (!natural || !Number.isFinite(natural.width) || !Number.isFinite(natural.height) || natural.width <= 0 || natural.height <= 0) {
    return {
      width: Math.min(safeMaxW, fallbackWidth),
      height: Math.min(safeMaxH, fallbackHeight),
    };
  }
  const w = natural.width;
  const h = natural.height;
  const scale =
    w > safeMaxW || h > safeMaxH
      ? Math.min(safeMaxW / w, safeMaxH / h)
      : Math.max(w, h) < 120
        ? Math.min(120 / Math.max(w, h), safeMaxW / w, safeMaxH / h)
        : 1;
  return {
    width: Math.max(minWidth, Math.min(safeMaxW, Math.round(w * scale))),
    height: Math.max(minHeight, Math.min(safeMaxH, Math.round(h * scale))),
  };
}

type Waiter = { cancelled: boolean; onUpdate: (state: ChatImageState) => void };
type QueueJob = {
  key: string;
  req: ChatImageRequest;
  priority: number;
  generation: number;
  waiters: Waiter[];
};

/** Bounded priority-queued LRU store for automatic inline chat image loading. */
export function createChatImageStore(
  loader: (req: ChatImageRequest) => Promise<string>,
  options?: { maxItems?: number; maxBytes?: number; maxConcurrent?: number },
) {
  const maxItems = options?.maxItems ?? DEFAULT_MAX_ITEMS;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxConcurrent = options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;

  const cache = new Map<string, CachedChatImage>();
  let totalBytes = 0;
  let generation = 0;
  const inFlight = new Map<string, { state: "queued" | "running"; job: QueueJob }>();
  const queue: QueueJob[] = [];
  let active = 0;

  const keyFor = (scopeKey: string, imageId: string) => `${scopeKey}:${imageId}`;

  function deleteCacheKey(key: string) {
    const existing = cache.get(key);
    if (!existing) return;
    totalBytes = Math.max(0, totalBytes - existing.bytes);
    cache.delete(key);
  }

  function storeCache(key: string, entry: CachedChatImage) {
    deleteCacheKey(key);
    cache.set(key, entry);
    totalBytes += entry.bytes;
    while (cache.size > maxItems || totalBytes > maxBytes) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      deleteCacheKey(oldest.value);
    }
  }

  function get(scopeKey: string, imageId: string): CachedChatImage | undefined {
    const key = keyFor(scopeKey, imageId);
    const hit = cache.get(key);
    if (!hit) return undefined;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }

  function evict(scopeKey: string, imageId: string) {
    deleteCacheKey(keyFor(scopeKey, imageId));
  }

  function updateDimensions(scopeKey: string, imageId: string, dims: ImageDimensions) {
    if (!Number.isFinite(dims.width) || !Number.isFinite(dims.height) || dims.width <= 0 || dims.height <= 0) return;
    const hit = cache.get(keyFor(scopeKey, imageId));
    if (hit) hit.dimensions = { width: dims.width, height: dims.height };
  }

  function nextHighestPriorityJob(): QueueJob | undefined {
    if (queue.length === 0) return undefined;
    let bestIdx = 0;
    let bestPriority = queue[0]!.priority;
    for (let i = 1; i < queue.length; i++) {
      const candidate = queue[i]!;
      if (candidate.priority > bestPriority) {
        bestPriority = candidate.priority;
        bestIdx = i;
      }
    }
    return queue.splice(bestIdx, 1)[0];
  }

  function drain() {
    while (active < maxConcurrent && queue.length > 0) {
      const job = nextHighestPriorityJob();
      if (!job) break;
      const entry = inFlight.get(job.key);
      if (!entry || entry.job !== job) continue;
      entry.state = "running";
      active++;
      void loader(job.req).then(
        (uri) => {
          if (job.generation !== generation || inFlight.get(job.key)?.job !== job) return;
          inFlight.delete(job.key);
          const parsed = parseDataImageUri(uri);
          if (!parsed) {
            for (const waiter of job.waiters) {
              if (!waiter.cancelled) waiter.onUpdate({ status: "error", message: "图片数据无效" });
            }
            return;
          }
          const cached: CachedChatImage = {
            uri,
            mimeType: parsed.mimeType,
            bytes: parsed.bytes,
            dimensions: parseDimensionsFromParsedUri(uri, parsed),
          };
          storeCache(job.key, cached);
          for (const waiter of job.waiters) {
            if (!waiter.cancelled) waiter.onUpdate({ status: "ready", entry: cached });
          }
        },
        (error: unknown) => {
          if (inFlight.get(job.key)?.job === job) inFlight.delete(job.key);
          if (job.generation !== generation) return;
          const message = error instanceof Error && error.message ? error.message : "图片加载失败";
          for (const waiter of job.waiters) {
            if (!waiter.cancelled) waiter.onUpdate({ status: "error", message });
          }
        },
      ).finally(() => {
        active = Math.max(0, active - 1);
        drain();
      });
    }
  }

  function load(req: ChatImageRequest, onUpdate: (state: ChatImageState) => void): () => void {
    const cached = get(req.scopeKey, req.image.id);
    if (cached) {
      onUpdate({ status: "ready", entry: cached });
      return () => {};
    }
    onUpdate({ status: "loading" });
    const key = keyFor(req.scopeKey, req.image.id);
    const waiter: Waiter = { cancelled: false, onUpdate };
    const existing = inFlight.get(key);
    if (existing) {
      if (req.priority > existing.job.priority) existing.job.priority = req.priority;
      existing.job.waiters.push(waiter);
    } else {
      const job: QueueJob = {
        key,
        req,
        priority: req.priority,
        generation,
        waiters: [waiter],
      };
      inFlight.set(key, { state: "queued", job });
      queue.push(job);
      drain();
    }
    return () => {
      if (waiter.cancelled) return;
      waiter.cancelled = true;
      const entry = inFlight.get(key);
      if (!entry || entry.state !== "queued") return;
      if (entry.job.waiters.every((w) => w.cancelled)) {
        const idx = queue.indexOf(entry.job);
        if (idx >= 0) queue.splice(idx, 1);
        inFlight.delete(key);
      }
    };
  }

  function cancelScope(scopeKey: string) {
    for (let i = queue.length - 1; i >= 0; i--) {
      const job = queue[i]!;
      if (job.req.scopeKey !== scopeKey) continue;
      queue.splice(i, 1);
      if (inFlight.get(job.key)?.job === job) inFlight.delete(job.key);
      for (const waiter of job.waiters) waiter.cancelled = true;
    }
  }

  function clearScope(scopeKey: string) {
    cancelScope(scopeKey);
    for (const [key, { job }] of inFlight) {
      if (job.req.scopeKey !== scopeKey) continue;
      for (const waiter of job.waiters) waiter.cancelled = true;
      inFlight.delete(key);
    }
    for (const key of cache.keys()) if (key.startsWith(scopeKey + ":")) deleteCacheKey(key);
  }

  function clear() {
    generation++;
    cache.clear();
    totalBytes = 0;
    for (const job of queue) {
      for (const waiter of job.waiters) waiter.cancelled = true;
    }
    queue.length = 0;
    for (const entry of inFlight.values()) {
      for (const waiter of entry.job.waiters) waiter.cancelled = true;
    }
    inFlight.clear();
  }

  return { get, evict, updateDimensions, load, cancelScope, clearScope, clear };
}
