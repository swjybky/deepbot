import { REMOTE_THREAD_CACHE_LIMIT, REMOTE_THREAD_CACHE_TTL_MS, type Attention } from "../../../packages/agent/src/protocol.ts";
import type { Line } from "./attentions.ts";
import type { ChatDraft } from "./drafts.ts";

export type ScrollAnchor = { firstId?: string; offset: number; follow: boolean };
export type ThreadPreviewStamp = { summary: string; time: number; lastReplyAt: number };
export type CachedThread = {
  draft: ChatDraft;
  messages: Line[];
  attentions: Attention[];
  cursor: string;
  olderLoaded: boolean;
  loaded: boolean;
  windowDigest?: string;
  scroll?: ScrollAnchor;
  syncedPreview?: ThreadPreviewStamp;
  stale?: boolean;
};

/** Entries are retained only in this process, and age from the last time the chat was left. */
export class ThreadCache {
  private readonly entries = new Map<string, { thread: CachedThread; expires: number }>();

  peek(key: string): CachedThread | undefined {
    this.expire();
    return this.entries.get(key)?.thread;
  }

  take(key: string): CachedThread | undefined {
    this.expire();
    const cached = this.entries.get(key);
    this.entries.delete(key); // The active chat is not an idle entry.
    return cached?.thread;
  }

  retain(thread: CachedThread) {
    this.expire();
    this.entries.delete(thread.draft.key);
    this.entries.set(thread.draft.key, { thread, expires: Date.now() + REMOTE_THREAD_CACHE_TTL_MS });
    while (this.entries.size > REMOTE_THREAD_CACHE_LIMIT) this.entries.delete(this.entries.keys().next().value!);
  }

  retainKeys(keys: Set<string>) {
    for (const key of this.entries.keys()) if (!keys.has(key)) this.entries.delete(key);
  }

  clear() { this.entries.clear(); }

  private expire() {
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.expires <= now) this.entries.delete(key);
  }
}
