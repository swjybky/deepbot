import { computed, effect, signal, untracked } from "nsh";
import { boolean, number, recordOf, shape } from "../../../../packages/agent/src/wire-values";
import { bots, currentBot } from "./bots";
import { connected, hydrated, rtMessagesByThread, silentCommand } from "./runtime";
import type { Bot } from "./types";
import { readLocalJson, writeLocalJson } from "./local-json";

/**
 * Sidebar read state. Upgraded owners sync `readAt` and `markedUnread` via `bot.read`;
 * older owners and shared guest Bots fall back to local NSH Storage (`readState`).
 */
type ReadState = { readAt: Record<string, number>; marked: Record<string, boolean> };
type PendingMark = { value: boolean; base: boolean };
const empty: ReadState = { readAt: {}, marked: {} };
/** null until Storage has loaded, so nothing is seeded over saved state. */
const readState = signal<ReadState | null>(null);
const pendingReadAt = signal<Record<string, number>>({});
const pendingMarked = signal<Record<string, PendingMark>>({});
const savedReadState = shape({}, { readAt: recordOf(number), marked: recordOf(boolean) });
void readLocalJson("readState", savedReadState).then(saved => {
  readState.set({ readAt: saved?.readAt ?? empty.readAt, marked: saved?.marked ?? empty.marked });
});

function save(next: ReadState) {
  readState.set(next);
  writeLocalJson("readState", next);
}

/** Latest message from the Bot side (not the user) per thread. */
const lastIncoming = computed(() => {
  const times: Record<string, number> = {};
  for (const [threadId, list] of rtMessagesByThread()) {
    let max = 0;
    for (const m of list) if (m.author.kind !== "person" && m.createdAt > max) max = m.createdAt;
    if (max > 0) times[threadId] = max;
  }
  return times;
});
const latest = (bot: Bot) => Math.max(lastIncoming()[bot.threadId ?? ""] ?? 0, bot.lastReplyAt ?? 0);
const isSynced = (bot: Bot) => bot.readAt !== undefined;
const canSync = (bot: Bot) => isSynced(bot) && bot.share?.role !== "guest" && !bot.readOnlyReason && connected();

function effectiveSyncedReadAt(bot: Bot, pending = pendingReadAt()): number {
  return Math.max(bot.readAt ?? 0, pending[bot.id] ?? 0);
}
function effectiveSyncedMarked(bot: Bot, pending = pendingMarked()): boolean {
  const base = Boolean(bot.markedUnread);
  const override = pending[bot.id];
  return override && override.base === base ? override.value : base;
}

function sameRecord<T>(a: Record<string, T>, b: Record<string, T>): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const k of keysA) if (a[k] !== b[k]) return false;
  return true;
}

function samePendingMarks(a: Record<string, PendingMark>, b: Record<string, PendingMark>): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const k of keysA) if (a[k]?.value !== b[k]?.value || a[k]?.base !== b[k]?.base) return false;
  return true;
}

// Reconcile synced pending overrides, auto-read the currently open Bot, and maintain local fallback for unsynced Bots.
effect(() => {
  if (!connected()) {
    if (Object.keys(untracked(pendingReadAt)).length) pendingReadAt.set({});
    if (Object.keys(untracked(pendingMarked)).length) pendingMarked.set({});
  }
  const state = readState();
  if (!state || !hydrated()) return;
  const list = bots();
  const current = currentBot();
  const currentId = current.id;
  const byId = new Map(list.map((b) => [b.id, b]));

  const curPendingRead = untracked(pendingReadAt);
  const nextPendingRead: Record<string, number> = {};
  for (const [id, at] of Object.entries(curPendingRead)) {
    const bot = byId.get(id);
    if (bot && isSynced(bot) && at > bot.readAt!) nextPendingRead[id] = at;
  }
  if (isSynced(current)) {
    const l = latest(current);
    const eff = Math.max(current.readAt!, nextPendingRead[currentId] ?? 0);
    if (l > eff) {
      nextPendingRead[currentId] = l;
      if (canSync(current)) silentCommand({ type: "bot.read", botId: currentId, readAt: l });
    }
  }
  if (!sameRecord(nextPendingRead, curPendingRead)) pendingReadAt.set(nextPendingRead);

  const curPendingMark = untracked(pendingMarked);
  const nextPendingMark: Record<string, PendingMark> = {};
  for (const [id, entry] of Object.entries(curPendingMark)) {
    const bot = byId.get(id);
    if (bot && isSynced(bot) && Boolean(bot.markedUnread) === entry.base && entry.value !== entry.base) {
      nextPendingMark[id] = entry;
    }
  }
  if (!samePendingMarks(nextPendingMark, curPendingMark)) pendingMarked.set(nextPendingMark);

  const localIds = new Set(list.filter((b) => !isSynced(b)).map((b) => b.id));
  const readAt: Record<string, number> = {};
  for (const bot of list) {
    if (isSynced(bot)) continue;
    readAt[bot.id] = state.readAt[bot.id] === undefined || bot.id === currentId
      ? Math.max(state.readAt[bot.id] ?? 0, latest(bot))
      : state.readAt[bot.id]!;
  }
  const marked: Record<string, boolean> = {};
  for (const [id, v] of Object.entries(state.marked)) if (localIds.has(id)) marked[id] = v;
  if (!sameRecord(readAt, state.readAt) || !sameRecord(marked, state.marked)) save({ readAt, marked });
});

function countIncomingSince(threadId: string | undefined, since: number): number {
  if (!threadId || !Number.isFinite(since)) return 0;
  const list = rtMessagesByThread().get(threadId);
  if (!list?.length) return 0;
  let count = 0;
  for (const m of list) {
    if (m.author.kind !== "person" && m.createdAt > since) count++;
  }
  return count;
}

export function unreadCount(bot: Bot): number {
  if (isSynced(bot)) {
    const effRead = effectiveSyncedReadAt(bot);
    const effMarked = effectiveSyncedMarked(bot);
    if (latest(bot) <= effRead) return effMarked ? 1 : 0;
    const loaded = countIncomingSince(bot.threadId, effRead);
    const ownerCount =
      effRead <= (bot.readAt ?? 0) && typeof bot.unreadCount === "number" && bot.unreadCount > 0
        ? bot.unreadCount
        : 0;
    return Math.max(ownerCount, loaded, 1);
  }
  const state = readState();
  if (!state) return 0;
  const localReadAt = state.readAt[bot.id] ?? Infinity;
  const marked = !!state.marked[bot.id];
  if (latest(bot) > localReadAt) {
    const loaded = countIncomingSince(bot.threadId, localReadAt);
    return Math.max(loaded, 1);
  }
  return marked ? 1 : 0;
}

export function isUnread(bot: Bot) {
  return unreadCount(bot) > 0;
}
export function markUnread(id: string) {
  const bot = bots().find((b) => b.id === id);
  if (bot && isSynced(bot)) {
    const base = Boolean(bot.markedUnread);
    const cur = untracked(pendingMarked);
    if (!base) pendingMarked.set({ ...cur, [id]: { value: true, base } });
    else if (id in cur) { const { [id]: _, ...rest } = cur; pendingMarked.set(rest); }
    if (canSync(bot)) silentCommand({ type: "bot.read", botId: id, markedUnread: true });
    return;
  }
  const state = readState();
  if (state) save({ ...state, marked: { ...state.marked, [id]: true } });
}
export function markRead(id: string) {
  const bot = bots().find((b) => b.id === id);
  if (!bot) return;
  if (isSynced(bot)) {
    const curRead = untracked(pendingReadAt);
    const curMark = untracked(pendingMarked);
    const effRead = effectiveSyncedReadAt(bot, curRead);
    const targetReadAt = Math.max(effRead, latest(bot));
    const baseMarked = Boolean(bot.markedUnread);
    const effMarked = effectiveSyncedMarked(bot, curMark);
    if (targetReadAt > bot.readAt!) pendingReadAt.set({ ...curRead, [id]: targetReadAt });
    if (baseMarked) pendingMarked.set({ ...curMark, [id]: { value: false, base: true } });
    else if (id in curMark) { const { [id]: _, ...rest } = curMark; pendingMarked.set(rest); }
    if ((targetReadAt > effRead || effMarked) && canSync(bot)) {
      silentCommand({ type: "bot.read", botId: id, readAt: targetReadAt, markedUnread: false });
    }
    return;
  }
  const state = readState();
  if (!state) return;
  const { [id]: _, ...marked } = state.marked;
  save({ readAt: { ...state.readAt, [id]: Math.max(state.readAt[id] ?? 0, latest(bot)) }, marked });
}
