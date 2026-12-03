import { signal } from "nsh";
import { CHAT_HISTORY_PAGE_SIZE, REMOTE_HISTORY_PAGE_SIZE, type Message, type ReadonlyDeep, type Snapshot } from "../../../../packages/agent/src/protocol";
import { errorMessage } from "../../../../packages/agent/src/wire-values";
import { connected, readMessageHistory, rtBots, rtLocalHost, rtMessagesByThread, rtThreadHistory, runtime } from "./runtime";

type HistoryError = { request: "recent" | "older"; message: string };

type ThreadPageState = {
  olderMessages: readonly ReadonlyDeep<Message>[];
  hasMore: boolean;
  nextCursor?: string;
  loading: boolean;
  error: HistoryError | undefined;
  generation: number;
  initialized: boolean;
};

const emptyMessages: readonly ReadonlyDeep<Message>[] = [];
const threadPages = signal<Record<string, ThreadPageState>>({});
const scrolledUpThreads = new Set<string>();

/** Track whether a thread is currently scrolled above the bottom auto-follow threshold. */
export function setThreadScrolledUp(threadId: string, scrolledUp: boolean) {
  if (!threadId) return;
  if (scrolledUp) scrolledUpThreads.add(threadId);
  else scrolledUpThreads.delete(threadId);
}

/** Return paged older messages prepended before the thread's live recent window. */
export function threadOlderMessages(threadId: string): readonly ReadonlyDeep<Message>[] {
  return threadId ? (threadPages()[threadId]?.olderMessages ?? emptyMessages) : emptyMessages;
}

export function reconcileHistorySnapshot(
  prev: ReadonlyDeep<Snapshot>,
  next: ReadonlyDeep<Snapshot>,
  reconnected: boolean,
  changedThreadId?: string,
) {
  const current = threadPages();
  const threadSet = changedThreadId !== undefined
    ? (current[changedThreadId] || scrolledUpThreads.has(changedThreadId) ? new Set([changedThreadId]) : new Set<string>())
    : new Set([...Object.keys(current), ...scrolledUpThreads]);
  if (!threadSet.size) return;
  const activeThreads = new Set<string>();
  if (changedThreadId !== undefined) {
    if (
      next.threads.some(t => t.id === changedThreadId) ||
      next.bots.some(b => b.threadId === changedThreadId) ||
      next.messages.some(m => m.threadId === changedThreadId) ||
      (next.threadHistory && Object.hasOwn(next.threadHistory, changedThreadId))
    ) {
      activeThreads.add(changedThreadId);
    }
  } else {
    for (const t of next.threads) activeThreads.add(t.id);
    for (const b of next.bots) activeThreads.add(b.threadId);
    for (const m of next.messages) activeThreads.add(m.threadId);
    if (next.threadHistory) {
      for (const tid of Object.keys(next.threadHistory)) activeThreads.add(tid);
    }
  }
  const prevByThread = new Map<string, ReadonlyDeep<Message>[]>();
  for (const m of prev.messages) {
    if (!threadSet.has(m.threadId)) continue;
    let list = prevByThread.get(m.threadId);
    if (!list) {
      list = [];
      prevByThread.set(m.threadId, list);
    }
    list.push(m);
  }
  const nextByThread = new Map<string, ReadonlyDeep<Message>[]>();
  for (const m of next.messages) {
    if (!threadSet.has(m.threadId)) continue;
    let list = nextByThread.get(m.threadId);
    if (!list) {
      list = [];
      nextByThread.set(m.threadId, list);
    }
    list.push(m);
  }
  let changed = false;
  const updated: Record<string, ThreadPageState> = { ...current };
  for (const threadId of threadSet) {
    const page = current[threadId];
    if (!activeThreads.has(threadId)) {
      scrolledUpThreads.delete(threadId);
      if (page) {
        delete updated[threadId];
        changed = true;
      }
      continue;
    }
    const prevLive = prevByThread.get(threadId) ?? [];
    const nextLive = nextByThread.get(threadId) ?? [];
    const before = prev.bots.find(b => b.threadId === threadId), after = next.bots.find(b => b.threadId === threadId);
    const remote = !!after?.homeHostId && after.homeHostId !== next.localHost?.hostId;
    const firstNextId = nextLive[0]?.id;
    const overlapIdx = firstNextId !== undefined ? prevLive.findIndex(m => m.id === firstNextId) : -1;
    const intersects = overlapIdx >= 0 || nextLive.some(m => prevLive.some(old => old.id === m.id));
    if (page && ((remote && before && (before.homeHostId !== after.homeHostId || before.ownerEpoch !== after.ownerEpoch)) ||
        ((reconnected || remote) && page.olderMessages.length > 0 && !intersects && prevLive.length > 0))) {
      // A different owner or a disjoint recent window cannot prove the older slice is contiguous.
      delete updated[threadId];
      scrolledUpThreads.delete(threadId);
      changed = true;
      continue;
    }
    if (remote && page?.olderMessages.length && intersects && overlapIdx < 0 && firstNextId) {
      // A rollback can move the recent window into formerly paged rows. It now owns the
      // intersecting rows and anything after them, so do not retain a rolled-back suffix.
      const boundary = page.olderMessages.findIndex(m => m.id === firstNextId);
      const liveStart = nextLive[0]!;
      const retained = boundary >= 0 ? page.olderMessages.slice(0, boundary)
        : page.olderMessages.filter(m => m.createdAt < liveStart.createdAt);
      if (retained.length !== page.olderMessages.length) {
        updated[threadId] = retained.length ? { ...page, olderMessages: retained }
          : { ...page, olderMessages: [], hasMore: Boolean(next.threadHistory?.[threadId]?.hasMore), nextCursor: firstNextId };
        changed = true;
      }
    }
    if ((!reconnected || remote) && overlapIdx > 0 && (page?.olderMessages.length || scrolledUpThreads.has(threadId))) {
      const rolledOff = prevLive.slice(0, overlapIdx);
      if (page) {
        const knownIds = new Set(page.olderMessages.map((m) => m.id));
        const appended = rolledOff.filter((m) => !knownIds.has(m.id));
        if (appended.length > 0) {
          updated[threadId] = {
            ...page,
            olderMessages: [...page.olderMessages, ...appended],
          };
          changed = true;
        }
      } else if (rolledOff.length > 0) {
        // Keep top messages visible if a new reply arrives while the user is reading history.
        updated[threadId] = {
          olderMessages: rolledOff,
          hasMore: Boolean(next.threadHistory?.[threadId]?.hasMore),
          ...(rolledOff[0]?.id ? { nextCursor: rolledOff[0].id } : {}),
          loading: false,
          error: undefined,
          generation: 0,
          initialized: false,
        };
        changed = true;
      }
    }
  }
  if (changed) threadPages.set(updated);
}

export function threadMessages(threadId: string): readonly ReadonlyDeep<Message>[] {
  const live = threadId ? (rtMessagesByThread().get(threadId) ?? emptyMessages) : emptyMessages;
  if (!threadId) return live;
  const page = threadPages()[threadId];
  if (!page?.olderMessages.length) return live;
  const liveIds = new Set(live.map((m) => m.id));
  const older = page.olderMessages.filter((m) => !liveIds.has(m.id));
  return older.length ? [...older, ...live] : live;
}

export function threadHistoryState(threadId: string): { hasMore: boolean; loading: boolean; error: HistoryError | undefined } {
  if (!threadId) return { hasMore: false, loading: false, error: undefined };
  const page = threadPages()[threadId];
  const summary = rtThreadHistory()?.[threadId];
  return {
    hasMore: page?.initialized ? page.hasMore : Boolean(summary?.hasMore),
    loading: page?.loading ?? false,
    error: page?.error,
  };
}

let generationCounter = 0;

export async function loadRecentRemoteHistory(threadId: string) {
  const generation = ++generationCounter;
  const cached = threadPages()[threadId] ?? { olderMessages: [], hasMore: false, initialized: false };
  threadPages.set({ ...threadPages(), [threadId]: { ...cached, loading: true, error: undefined, generation } });
  try {
    await readMessageHistory(threadId, undefined, REMOTE_HISTORY_PAGE_SIZE);
    const page = threadPages()[threadId];
    if (page?.generation === generation) threadPages.set({ ...threadPages(), [threadId]: { ...page, loading: false } });
  } catch (error) {
    const page = threadPages()[threadId];
    if (page?.generation === generation) {
      threadPages.set({ ...threadPages(), [threadId]: {
        ...page, loading: false, error: { request: "recent", message: errorMessage(error, "读取远端消息失败") },
      } });
    }
  }
}

export async function loadMoreHistory(threadId: string): Promise<number> {
  if (!threadId || !connected()) return 0;
  const existing = threadPages()[threadId];
  if (existing?.loading) return 0;
  const summary = runtime().threadHistory?.[threadId];
  const hasMore = existing?.initialized ? existing.hasMore : Boolean(summary?.hasMore);
  if (!hasMore) return 0;
  const current = threadMessages(threadId);
  const beforeMessageId = existing?.nextCursor ?? current[0]?.id ?? summary?.oldestMessageId;
  const generation = existing?.generation ?? 0;
  const baseState: ThreadPageState = existing ?? {
    olderMessages: [],
    hasMore: true,
    loading: false,
    error: undefined,
    generation,
    initialized: false,
  };
  threadPages.set({
    ...threadPages(),
    [threadId]: { ...baseState, loading: true, error: undefined },
  });
  try {
    const remote = rtBots().some(b => b.threadId === threadId && b.homeHostId && b.homeHostId !== rtLocalHost()?.hostId);
    const result = await readMessageHistory(threadId, beforeMessageId, remote ? REMOTE_HISTORY_PAGE_SIZE : CHAT_HISTORY_PAGE_SIZE);
    const latest = threadPages()[threadId];
    if (!latest || latest.generation !== generation) return 0;
    if (result.threadId !== threadId) throw new Error("会话分页响应不匹配");
    const knownIds = new Set(threadMessages(threadId).map((m) => m.id));
    const fresh = result.messages.filter((m) => !knownIds.has(m.id));
    const nextCursor = result.nextCursor ?? fresh[0]?.id ?? latest.nextCursor;
    threadPages.set({
      ...threadPages(),
      [threadId]: {
        olderMessages: fresh.length ? [...fresh, ...latest.olderMessages] : latest.olderMessages,
        hasMore: result.hasMore,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        loading: false,
        error: undefined,
        generation,
        initialized: true,
      },
    });
    return fresh.length;
  } catch (error) {
    const latest = threadPages()[threadId];
    if (latest && latest.generation === generation) {
      threadPages.set({
        ...threadPages(),
        [threadId]: {
          ...latest,
          loading: false,
          error: { request: "older", message: errorMessage(error, "加载历史消息失败") },
        },
      });
    }
    throw error;
  }
}
