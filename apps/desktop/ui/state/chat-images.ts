import { Image } from "nsh";
import { readMessageImage } from "./runtime";

export type ImageSizeReader = (src: string) => Promise<{ width: number; height: number }>;
let imageSizeReader: ImageSizeReader = (src) => Image.getSize(src);

export function setImageSizeReader(reader: ImageSizeReader) {
  imageSizeReader = reader;
}

export function readImageSize(src: string): Promise<{ width: number; height: number }> {
  return imageSizeReader(src);
}

const MAX_CACHE_ITEMS = 256;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;
const MAX_CONCURRENT = 4;

type CacheEntry = { src: string; bytes: number; threadId: string };
type QueueJob = {
  key: string;
  threadId: string;
  messageId: string;
  imageId: string;
  priority: number;
  forceData: boolean;
  waiters: { resolve: (src: string) => void; reject: (error: Error) => void }[];
};

const imageCache = new Map<string, CacheEntry>();
let cacheBytes = 0;
const inFlight = new Map<string, { state: "queued" | "running"; job: QueueJob }>();
const queue: QueueJob[] = [];
let activeCount = 0;

/** Short-lived optimistic preview data URLs keyed by `${requestId}:${index}` for zero-wait send handoff. */
const MAX_PENDING_PREVIEW_ITEMS = 16;
const MAX_PENDING_PREVIEW_BYTES = 24 * 1024 * 1024;
const pendingSendPreviews = new Map<string, string>();
let pendingPreviewBytes = 0;

function deletePendingPreviewKey(key: string) {
  const existing = pendingSendPreviews.get(key);
  if (existing === undefined) return;
  pendingSendPreviews.delete(key);
  pendingPreviewBytes = Math.max(0, pendingPreviewBytes - existing.length);
}

export function registerPendingImagePreviews(requestId: string, srcs: readonly string[]) {
  srcs.forEach((src, index) => {
    if (!src) return;
    const key = `${requestId}:${index}`;
    deletePendingPreviewKey(key);
    pendingSendPreviews.set(key, src);
    pendingPreviewBytes += src.length;
  });
  while (pendingSendPreviews.size > MAX_PENDING_PREVIEW_ITEMS || pendingPreviewBytes > MAX_PENDING_PREVIEW_BYTES) {
    const oldest = pendingSendPreviews.keys().next().value;
    if (oldest === undefined) break;
    deletePendingPreviewKey(oldest);
  }
}

export function getPendingImagePreview(requestId: string | undefined, index: number): string | undefined {
  if (!requestId) return undefined;
  return pendingSendPreviews.get(`${requestId}:${index}`);
}

export function clearPendingImagePreviews(requestId: string) {
  const prefix = `${requestId}:`;
  for (const key of [...pendingSendPreviews.keys()]) {
    if (key.startsWith(prefix)) deletePendingPreviewKey(key);
  }
}

export function getCachedChatImage(imageId: string): string | undefined {
  const hit = imageCache.get(imageId);
  if (!hit) return undefined;
  // Refresh LRU recency.
  imageCache.delete(imageId);
  imageCache.set(imageId, hit);
  return hit.src;
}

export function evictChatImage(imageId: string) {
  const existing = imageCache.get(imageId);
  if (!existing) return;
  cacheBytes = Math.max(0, cacheBytes - existing.bytes);
  imageCache.delete(imageId);
}

function storeCachedChatImage(imageId: string, src: string, threadId: string) {
  if (!src) return;
  evictChatImage(imageId);
  const bytes = src.length;
  imageCache.set(imageId, { src, bytes, threadId });
  cacheBytes += bytes;
  while (imageCache.size > MAX_CACHE_ITEMS || cacheBytes > MAX_CACHE_BYTES) {
    const oldest = imageCache.keys().next();
    if (oldest.done) break;
    evictChatImage(oldest.value);
  }
}

export function cancelThreadImageQueue(threadId: string) {
  if (!threadId) return;
  for (let i = queue.length - 1; i >= 0; i--) {
    const job = queue[i];
    if (!job || job.threadId !== threadId) continue;
    queue.splice(i, 1);
    inFlight.delete(job.key);
    const err = new Error("cancelled");
    for (const waiter of job.waiters) waiter.reject(err);
  }
}

export function clearThreadImages(threadId: string) {
  cancelThreadImageQueue(threadId);
  for (const [id, entry] of imageCache) if (entry.threadId === threadId) evictChatImage(id);
  for (const [key, { job }] of inFlight) {
    if (job.threadId !== threadId) continue;
    inFlight.delete(key);
    for (const waiter of job.waiters) waiter.reject(new Error("cancelled"));
  }
}

function nextHighestPriorityJob(): QueueJob | undefined {
  if (!queue.length) return undefined;
  let bestIdx = 0;
  let bestPriority = queue[0]!.priority;
  for (let i = 1; i < queue.length; i++) {
    const candidate = queue[i];
    if (candidate && candidate.priority > bestPriority) {
      bestPriority = candidate.priority;
      bestIdx = i;
    }
  }
  const [picked] = queue.splice(bestIdx, 1);
  return picked;
}

function drainQueue() {
  while (activeCount < MAX_CONCURRENT && queue.length > 0) {
    const job = nextHighestPriorityJob();
    if (!job) break;
    const entry = inFlight.get(job.key);
    if (!entry) continue;
    entry.state = "running";
    activeCount++;
    void readMessageImage(job.messageId, job.imageId, job.forceData ? { forceData: true } : undefined).then(
      (src) => {
        if (inFlight.get(job.key) !== entry) return;
        if (!src) {
          const error = new Error("无法读取消息图片");
          inFlight.delete(job.key);
          for (const waiter of job.waiters) waiter.reject(error);
          return;
        }
        storeCachedChatImage(job.imageId, src, job.threadId);
        inFlight.delete(job.key);
        for (const waiter of job.waiters) waiter.resolve(src);
      },
      (error: unknown) => {
        if (inFlight.get(job.key) !== entry) return;
        const err = error instanceof Error ? error : new Error(String(error));
        inFlight.delete(job.key);
        for (const waiter of job.waiters) waiter.reject(err);
      },
    ).finally(() => {
      activeCount = Math.max(0, activeCount - 1);
      drainQueue();
    });
  }
}

export function loadChatImage(params: {
  threadId: string;
  messageId: string;
  imageId: string;
  priority: number;
  forceData?: boolean;
}): Promise<string> {
  const forceData = Boolean(params.forceData);
  if (!forceData) {
    const cached = getCachedChatImage(params.imageId);
    if (cached) return Promise.resolve(cached);
  }
  const key = `${params.imageId}:${forceData ? "data" : "auto"}`;
  return new Promise<string>((resolve, reject) => {
    const existing = inFlight.get(key);
    if (existing) {
      if (params.priority > existing.job.priority) existing.job.priority = params.priority;
      if (existing.state === "queued" && params.threadId && existing.job.threadId !== params.threadId) {
        existing.job.threadId = params.threadId;
      }
      existing.job.waiters.push({ resolve, reject });
      return;
    }
    const job: QueueJob = {
      key,
      threadId: params.threadId,
      messageId: params.messageId,
      imageId: params.imageId,
      priority: params.priority,
      forceData,
      waiters: [{ resolve, reject }],
    };
    inFlight.set(key, { state: "queued", job });
    queue.push(job);
    drainQueue();
  });
}
