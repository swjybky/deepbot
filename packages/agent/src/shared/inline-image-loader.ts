import type { PreviewRef, PreviewUpdate } from "../preview.ts";

export interface InlineMarkdownImageSource {
  readonly scopeKey: string;
  load(imageKey: string, update: PreviewUpdate, options?: { delivery?: "file" | "data" }): () => void;
}

export interface MessageMarkdownImageTarget {
  ownerHostId: string;
  botId: string;
  ownerEpoch: number;
  messageId: string;
}

interface InlineImageJob {
  start: () => void;
  cancelled: boolean;
}

const DEFAULT_MAX_CONCURRENT = 3;

/** Queues inline Markdown image fetches with bounded concurrency and per-parent/per-message scoping. */
export function createMarkdownImageLoader(
  viewInline: (ref: PreviewRef, update: PreviewUpdate, options?: { delivery?: "file" | "data" }) => () => void,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
) {
  const queue: InlineImageJob[] = [];
  let active = 0;
  let drainScheduled = false;

  function drain() {
    while (active < maxConcurrent && queue.length > 0) {
      const job = queue.shift()!;
      if (job.cancelled) continue;
      active++;
      job.start();
    }
  }

  function scheduleDrain() {
    if (drainScheduled) return;
    drainScheduled = true;
    void Promise.resolve().then(() => {
      drainScheduled = false;
      drain();
    });
  }

  function enqueue(
    ref: PreviewRef,
    update: PreviewUpdate,
    options?: { delivery?: "file" | "data" },
  ): () => void {
    let finished = false;
    let stopView: (() => void) | undefined;
    const releaseSlot = (deferDrain = false) => {
      if (finished) return;
      finished = true;
      active = Math.max(0, active - 1);
      if (deferDrain) scheduleDrain();
      else drain();
    };
    const job: InlineImageJob = {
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
            if (state.status !== "loading") releaseSlot();
            update(state);
          }, options);
        } catch (error) {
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
    queue.push(job);
    drain();
    return () => {
      if (job.cancelled) return;
      job.cancelled = true;
      const idx = queue.indexOf(job);
      if (idx >= 0) {
        queue.splice(idx, 1);
        return;
      }
      releaseSlot(true);
      stopView?.();
    };
  }

  function sourceForParent(parentRef: PreviewRef): InlineMarkdownImageSource | undefined {
    const source = parentRef.source;
    if (source.kind !== "artifact" && source.kind !== "messageLink") return undefined;
    const scopeKey = `${parentRef.ownerHostId}:${parentRef.botId}:${parentRef.ownerEpoch}:${
      source.kind === "artifact" ? `artifact:${source.artifactId}` : `link:${source.messageId}:${source.linkKey}`
    }`;
    return {
      scopeKey,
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
    return {
      scopeKey,
      load(imageKey, update, options) {
        return enqueue(
          {
            ownerHostId: target.ownerHostId,
            botId: target.botId,
            ownerEpoch: target.ownerEpoch,
            source: { kind: "messageImage", messageId: target.messageId, imageKey },
          },
          update,
          options,
        );
      },
    };
  }

  return { enqueue, sourceForParent, sourceForMessage };
}
