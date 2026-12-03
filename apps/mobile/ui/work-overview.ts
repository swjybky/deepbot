import { doneSummary, readSummary } from "../../../packages/agent/src/multihost/peer-directory.ts";
import type { DirectoryEntry } from "../../../packages/agent/src/multihost/types.ts";
import type { BotItem } from "./client.ts";

export type WorkList = "running" | "done";
export type WorkOverviewRow = { bot: BotItem; hostLabel: string; count: number; unseen: number };
type Source = { label: string; available: boolean };
type SeenEntry = { hostId: string; leasedBotId?: string; seen: string[] };
export type WorkSeen = Record<string, SeenEntry>;

export const workRowKey = (bot: BotItem) => JSON.stringify([bot.hostId, bot.id]);
export const seenKey = (bot: BotItem) => bot.migratable && !bot.share ? JSON.stringify([bot.id]) : workRowKey(bot);

export function workCounts(bot: DirectoryEntry, includeDone = true) {
  const count = bot.runningWorkCount;
  const done = includeDone ? doneSummary(bot) : {};
  const seen = includeDone && done.recentDoneWorkIds !== undefined ? readSummary(bot).seenDoneWorkIds : undefined;
  return {
    runningWorkCount: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined,
    doneWorkCount: done.doneWorkCount,
    recentDoneWorkIds: done.recentDoneWorkIds,
    ...(seen !== undefined ? { seenDoneWorkIds: seen } : {}),
  };
}

export function syncWorkSeen(
  previous: WorkSeen, bots: readonly BotItem[], source: (hostId: string) => Source | undefined,
  keepMissing: (entry: SeenEntry) => boolean,
): WorkSeen {
  const known = new Set(bots.filter(bot => bot.seenDoneWorkIds === undefined).map(seenKey));
  const next: WorkSeen = Object.create(null);
  let changed = false;
  for (const [key, entry] of Object.entries(previous)) {
    if (known.has(key) || keepMissing(entry)) next[key] = entry;
    else changed = true;
  }
  for (const bot of bots) {
    if (bot.seenDoneWorkIds !== undefined || !source(bot.hostId)?.available || !bot.recentDoneWorkIds) continue;
    const key = seenKey(bot), old = next[key];
    const ids = new Set(bot.recentDoneWorkIds.map(work => work.id));
    // Even an empty list establishes the baseline for subsequent completions.
    const seen = old ? old.seen.filter(id => ids.has(id)) : [...ids];
    if (old && old.hostId === bot.hostId && old.seen.length === seen.length) continue;
    next[key] = { hostId: bot.hostId, seen, ...(bot.migratable && !bot.share ? { leasedBotId: bot.id } : {}) };
    changed = true;
  }
  return changed ? next : previous;
}

export function unseenWorkIds(bot: BotItem, state: WorkSeen, pendingSeen?: readonly string[]): ReadonlySet<string> {
  if (!bot.recentDoneWorkIds) return new Set();
  if (bot.seenDoneWorkIds !== undefined) {
    const seen = new Set(bot.seenDoneWorkIds);
    if (pendingSeen) for (const id of pendingSeen) seen.add(id);
    return new Set(bot.recentDoneWorkIds.map(work => work.id).filter(id => !seen.has(id)));
  }
  const entry = state[seenKey(bot)];
  if (!entry) return new Set();
  const seen = new Set(entry.seen);
  return new Set(bot.recentDoneWorkIds.map(work => work.id).filter(id => !seen.has(id)));
}

export function markWorkSeen(bot: BotItem, ids: ReadonlySet<string>, state: WorkSeen): WorkSeen {
  if (!ids.size) return state;
  const unseen = unseenWorkIds(bot, state);
  const read = [...ids].filter(id => unseen.has(id));
  if (!read.length) return state;
  const key = seenKey(bot), entry = state[key]!;
  return { ...state, [key]: { ...entry, seen: [...entry.seen, ...read] } };
}

export function summarizeWork(
  bots: readonly BotItem[], source: (hostId: string) => Source | undefined, state: WorkSeen,
  available: boolean, partial: boolean, pendingSeenFor?: (bot: BotItem) => readonly string[] | undefined,
) {
  const running: WorkOverviewRow[] = [], done: WorkOverviewRow[] = [];
  let runningTotal = 0, doneTotal = 0, unseenTotal = 0;
  for (const bot of bots) {
    const host = source(bot.hostId);
    if (!host?.available || (bot.share && bot.runningWorkCount === undefined)) {
      partial = true;
      continue;
    }
    if (bot.share) available = true;
    const hostLabel = host.label;
    if (bot.runningWorkCount) {
      running.push({ bot, hostLabel, count: bot.runningWorkCount, unseen: 0 });
      runningTotal += bot.runningWorkCount;
    }
    if (bot.doneWorkCount) {
      const unseen = unseenWorkIds(bot, state, pendingSeenFor?.(bot)).size;
      done.push({ bot, hostLabel, count: bot.doneWorkCount, unseen });
      doneTotal += bot.doneWorkCount;
      unseenTotal += unseen;
    }
  }
  const order = (a: WorkOverviewRow, b: WorkOverviewRow) => (a.bot.createdAt ?? 0) - (b.bot.createdAt ?? 0) ||
    (a.bot.id < b.bot.id ? -1 : a.bot.id > b.bot.id ? 1 : 0);
  running.sort(order);
  done.sort(order);
  return { available, partial, running, done, runningTotal, doneTotal, unseenTotal };
}
