import type { PreviewRef, PreviewUpdate } from "../preview.ts";
import { popHighestPriority } from "./priority-lru.ts";

export interface InlineMarkdownImageSource {
  readonly scopeKey: string;
  readonly persistentFileUrls?: boolean | undefined;
  load(imageKey: string, update: PreviewUpdate, options?: { delivery?: "file" | "data" }): () => void;
}

export interface MessageMarkdownImageTarget {
  ownerHostId: string;
  botId: string;
  ownerEpoch: number;
  messageId: string;
  priority?: number | undefined;
}

export interface MarkdownImageLoaderOptions {
  /** Concurrency for remote/default inline image fetches. Defaults to 3. */
  maxConcurrent?: number | undefined;
  /** Concurrency for local inline image fetches when `isLocal` is set. Defaults to `maxConcurrent`. */
  localMaxConcurrent?: number | undefined;
  /** Distinguishes local-host refs (higher concurrency, persistent direct file URLs) from remote refs. */
  isLocal?: ((ref: PreviewRef) => boolean) | undefined;
  /** Coalesces synchronous/microtask enqueues before draining so newest/highest-priority jobs start first. */
  deferDrain?: boolean | undefined;
}

interface InlineImageJob {
  priority: number;
  start: () => void;
  cancelled: boolean;
}

interface ConcurrencyPool {
  readonly maxConcurrent: number;
  readonly queue: InlineImageJob[];
  active: number;
  drainScheduled: boolean;
}

const DEFAULT_MAX_CONCURRENT = 3;

function createPool(maxConcurrent: number): ConcurrencyPool {
  return {
    maxConcurrent: Math.max(1, maxConcurrent),
    queue: [],
    active: 0,
    drainScheduled: false,
  };
}

/** Queues inline Markdown image fetches with priority ordering, separate local/remote pools, and bounded concurrency. */
export function createMarkdownImageLoader(
  viewInline: (ref: PreviewRef, update: PreviewUpdate, options?: { delivery?: "file" | "data" }) => () => void,
  config: number | MarkdownImageLoaderOptions = DEFAULT_MAX_CONCURRENT,
) {
  const opts: MarkdownImageLoaderOptions = typeof config === "number" ? { maxConcurrent: config } : config;
  const remoteLimit = opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const localLimit = opts.localMaxConcurrent ?? remoteLimit;
  const isLocalRef = opts.isLocal;
  const deferDrain = Boolean(opts.deferDrain);
  const remotePool = createPool(remoteLimit);
  const localPool = isLocalRef ? createPool(localLimit) : remotePool;

  function drain(pool: ConcurrencyPool) {
    while (pool.active < pool.maxConcurrent && pool.queue.length > 0) {
      const job = popHighestPriority(pool.queue);
      if (!job || job.cancelled) continue;
      pool.active++;
      job.start();
    }
  }

  function scheduleDrain(pool: ConcurrencyPool) {
    if (pool.drainScheduled) return;
    pool.drainScheduled = true;
    void Promise.resolve().then(() => {
      pool.drainScheduled = false;
      drain(pool);
    });
  }

  function enqueue(
    ref: PreviewRef,
    update: PreviewUpdate,
    options?: { delivery?: "file" | "data"; priority?: number },
  ): () => void {
    const local = Boolean(isLocalRef?.(ref));
    const pool = local ? localPool : remotePool;
    const viewOptions = options?.delivery ? { delivery: options.delivery } : undefined;
    let finished = false;
    let settled = false;
    let stopView: (() => void) | undefined;
    const releaseSlot = (defer = false) => {
      if (finished) return;
      finished = true;
      pool.active = Math.max(0, pool.active - 1);
      if (defer) scheduleDrain(pool);
      else drain(pool);
    };
    const job: InlineImageJob = {
      priority: options?.priority ?? 0,
      cancelled: false,
      start: () => {
        if (job.cancelled) {
          releaseSlot(true);
          return;
        }
        let startedStop: (() => void) | undefined;
        try {
          startedStop = viewInline(ref, (state) => {
            if (job.cancelled) return;
            if (state.status !== "loading") {
              settled = true;
              releaseSlot();
            }
            update(state);
          }, viewOptions);
        } catch (error) {
          settled = true;
          releaseSlot();
          if (!job.cancelled) {
            update({ status: "error", message: error instanceof Error ? error.message : "图片加载失败" });
          }
          return;
        }
        if (job.cancelled) {
          releaseSlot(true);
          startedStop();
          return;
        }
        stopView = startedStop;
      },
    };
    pool.queue.push(job);
    if (deferDrain) scheduleDrain(pool);
    else drain(pool);
    return () => {
      if (job.cancelled) return;
      job.cancelled = true;
      const idx = pool.queue.indexOf(job);
      if (idx >= 0) {
        pool.queue.splice(idx, 1);
        return;
      }
      releaseSlot(true);
      // Settled local inline images use persistent direct URLs or data URIs and have no sidecar temp file to release.
      if (local && settled) return;
      stopView?.();
    };
  }

  function sourceForParent(parentRef: PreviewRef): InlineMarkdownImageSource | undefined {
    const source = parentRef.source;
    if (source.kind !== "artifact" && source.kind !== "messageLink") return undefined;
    const scopeKey = `${parentRef.ownerHostId}:${parentRef.botId}:${parentRef.ownerEpoch}:${
      source.kind === "artifact" ? `artifact:${source.artifactId}` : `link:${source.messageId}:${source.linkKey}`
    }`;
    const persistentFileUrls = Boolean(isLocalRef?.(parentRef));
    return {
      scopeKey,
      ...(persistentFileUrls ? { persistentFileUrls } : {}),
      load(imageKey, update, options) {
        return enqueue(
          {
            ownerHostId: parentRef.ownerHostId,
            botId: parentRef.botId,
            ownerEpoch: parentRef.ownerEpoch,
            source: { kind: "markdownImage", parent: source, imageKey },
          },
          update,
          options,
        );
      },
    };
  }

  function sourceForMessage(target: MessageMarkdownImageTarget): InlineMarkdownImageSource {
    const scopeKey = `${target.ownerHostId}:${target.botId}:${target.ownerEpoch}:message:${target.messageId}`;
    const sampleRef: PreviewRef = {
      ownerHostId: target.ownerHostId,
      botId: target.botId,
      ownerEpoch: target.ownerEpoch,
      source: { kind: "messageImage", messageId: target.messageId, imageKey: "" },
    };
    const persistentFileUrls = Boolean(isLocalRef?.(sampleRef));
    const priority = target.priority;
    return {
      scopeKey,
      ...(persistentFileUrls ? { persistentFileUrls } : {}),
      load(imageKey, update, options) {
        return enqueue(
          {
            ownerHostId: target.ownerHostId,
            botId: target.botId,
            ownerEpoch: target.ownerEpoch,
            source: { kind: "messageImage", messageId: target.messageId, imageKey },
          },
          update,
          priority === undefined ? options : { ...options, priority },
        );
      },
    };
  }

  return { enqueue, sourceForParent, sourceForMessage };
}
