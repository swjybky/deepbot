import { computed, effect, signal, untracked } from "nsh";
import { arrayOf, recordOf, shape, string, type Guard } from "../../../../packages/agent/src/wire-values";
import { hasCurrentSnapshot, rtAccount, rtBots, rtHosts, rtLocalHost, rtWorks, silentCommand, type RuntimeBot } from "./runtime";
import { readLocalJson, writeLocalJson } from "./local-json";
import { showsDeviceBots } from "./preferences";

export const unavailableOwnership = (bot: RuntimeBot) =>
  bot.ownershipStatus === "remote_offline" || bot.ownershipStatus === "offline_unverified" ||
  bot.ownershipStatus === "frozen_migrating" || (!!bot.placement && bot.placement !== "active");
export const excludedOwnership = (bot: { readonly placement?: RuntimeBot["placement"] | undefined; readonly ownershipStatus?: RuntimeBot["ownershipStatus"] | undefined }) =>
  bot.placement === "archived_out" || bot.ownershipStatus === "fenced_out" || bot.ownershipStatus === "promoted_superseded";

export const workHosts = computed(() => {
  const hosts = rtHosts();
  const account = rtAccount();
  return {
    hostById: new Map(hosts?.map(host => [host.hostId, host])),
    unavailable: new Set(hosts?.filter(host => !host.self && (!host.online || host.snapshotPending)).map(host => host.hostId)),
    accountOffline: account?.loggedIn === true && !account.connected,
  };
});

// Keep hidden devices in doneWorkByBot so their saved and pending read state survives hiding.
// The list and its bulk action must nevertheless operate on the same visible set.
export const workOverviewBots = computed(() => {
  const { unavailable, accountOffline } = workHosts();
  const localHostId = rtLocalHost()?.hostId;
  let partial = accountOffline || unavailable.size > 0;
  const bots = rtBots().filter(bot => {
    if (excludedOwnership(bot)) return false;
    const guest = bot.share?.role === "guest";
    if (unavailableOwnership(bot) || (bot.homeHostId && unavailable.has(bot.homeHostId)) ||
        (guest && bot.runningWorkCount === undefined)) {
      partial = true;
      return false;
    }
    return guest || !bot.homeHostId || bot.homeHostId === localHostId || showsDeviceBots(bot.homeHostId);
  });
  return { bots, partial };
});

type DoneList = { total: number; items: ReadonlyMap<string, number>; host?: string; syncedSeen?: ReadonlySet<string> };
export const doneWorkByBot = computed(() => {
  const result = new Map<string, DoneList>();
  if (!hasCurrentSnapshot()) return result;
  const bots = rtBots();
  const localHost = rtLocalHost();
  const works = rtWorks();
  const { unavailable, accountOffline } = workHosts();
  const localItems = new Map<string, Map<string, number>>();
  for (const work of works) if (work.state === "ended" && work.outcome === "done") {
    const items = localItems.get(work.ownerBotId) ?? new Map<string, number>();
    items.set(work.id, work.updatedAt);
    localItems.set(work.ownerBotId, items);
  }
  for (const bot of bots) {
    if (excludedOwnership(bot) || unavailableOwnership(bot) || (bot.homeHostId && unavailable.has(bot.homeHostId))) continue;
    const host = bot.homeHostId;
    const remote = host && (host !== localHost?.hostId);
    const syncedSeen = bot.seenDoneWorkIds !== undefined && bot.share?.role !== "guest" ? new Set(bot.seenDoneWorkIds) : undefined;
    if (remote || bot.ownershipStatus === "remote_online") {
      if (accountOffline || bot.doneWorkCount === undefined || bot.recentDoneWorkIds === undefined) continue;
      result.set(bot.id, {
        total: bot.doneWorkCount,
        items: new Map(bot.recentDoneWorkIds.map(({ id, at }) => [id, at])),
        ...(host ? { host } : {}),
        ...(syncedSeen ? { syncedSeen } : {}),
      });
    } else {
      const items = localItems.get(bot.id) ?? new Map<string, number>();
      result.set(bot.id, { total: items.size, items, ...(syncedSeen ? { syncedSeen } : {}) });
    }
  }
  return result;
});

// Keeping a Bot entry even with no completions distinguishes a baseline from a new result.
// Only IDs still in the owner's list are persisted (at most 50 per remote Bot).
type Saved = Record<string, { seen: string[]; host?: string }>;
const savedShape: Guard<Saved> = recordOf(shape({ seen: arrayOf(string) }, { host: string }));
const saved = signal<Saved | null>(null);
const pendingSeen = signal<Record<string, readonly string[]>>({});
const key = "workSeen";
void readLocalJson(key, savedShape).then(value => saved.set(value ?? {}));

function save(next: Saved) {
  saved.set(next);
  writeLocalJson(key, next);
}

effect(() => {
  if (!hasCurrentSnapshot()) {
    if (Object.keys(untracked(pendingSeen)).length) pendingSeen.set({});
    return;
  }
  const lists = doneWorkByBot();
  const curPending = untracked(pendingSeen);
  const nextPending: Record<string, readonly string[]> = {};
  let pendingChanged = false;
  for (const [id, ids] of Object.entries(curPending)) {
    const list = lists.get(id);
    if (!list?.syncedSeen) { pendingChanged = true; continue; }
    const remaining = ids.filter(workId => list.items.has(workId) && !list.syncedSeen!.has(workId));
    if (remaining.length) nextPending[id] = remaining;
    if (remaining.length !== ids.length) pendingChanged = true;
  }
  if (pendingChanged) pendingSeen.set(nextPending);

  const previous = saved();
  if (!previous) return;
  const { unavailable, accountOffline } = workHosts();
  const knownLocalBots = new Set(rtBots().filter(bot => !excludedOwnership(bot) && bot.seenDoneWorkIds === undefined).map(bot => bot.id));
  const next: Saved = Object.create(null);
  for (const [id, old] of Object.entries(previous)) {
    if (!lists.has(id) && (knownLocalBots.has(id) || (old.host && (unavailable.has(old.host) || accountOffline)))) next[id] = old;
  }
  for (const [id, { items, host, syncedSeen }] of lists) {
    if (syncedSeen !== undefined) continue;
    const old = Object.hasOwn(previous, id) ? previous[id] : undefined;
    const seen = old ? old.seen.filter(workId => items.has(workId)) : [...items.keys()];
    next[id] = { seen, ...(host ? { host } : {}) };
  }
  if (Object.keys(previous).length !== Object.keys(next).length ||
      Object.entries(next).some(([id, entry]) => {
        const old = Object.hasOwn(previous, id) ? previous[id] : undefined;
        return !old || old.host !== entry.host || old.seen.length !== entry.seen.length;
      })) save(next);
});

export function unseenDoneWorkIds(botId: string): ReadonlyMap<string, number> {
  const list = doneWorkByBot().get(botId);
  if (!list) return new Map();
  if (list.syncedSeen !== undefined) {
    const pending = pendingSeen()[botId];
    return new Map([...list.items].filter(([id]) => !list.syncedSeen!.has(id) && !pending?.includes(id)));
  }
  const state = saved();
  const entry = state && Object.hasOwn(state, botId) ? state[botId] : undefined;
  if (!entry) return new Map();
  const seen = new Set(entry.seen);
  return new Map([...list.items].filter(([id]) => !seen.has(id)));
}

export function markDoneWorksSeen(botId: string, ids: ReadonlySet<string>) {
  if (!ids.size) return;
  untracked(() => {
    const list = doneWorkByBot().get(botId);
    if (list?.syncedSeen !== undefined) {
      const unseen = unseenDoneWorkIds(botId);
      const newlySeen = [...ids].filter(id => unseen.has(id));
      if (!newlySeen.length) return;
      const cur = pendingSeen();
      pendingSeen.set({ ...cur, [botId]: [...new Set([...(cur[botId] ?? []), ...newlySeen])] });
      silentCommand({ type: "bot.read", botId, seenDoneWorkIds: newlySeen });
      return;
    }
    const state = saved();
    if (!state || !Object.hasOwn(state, botId)) return;
    const entry = state[botId]!;
    const unseen = unseenDoneWorkIds(botId);
    const newlySeen = [...ids].filter(id => unseen.has(id));
    if (newlySeen.length) save({ ...state, [botId]: { ...entry, seen: [...entry.seen, ...newlySeen] } });
  });
}

/** Marks only unseen completions counted by the current overview (synced & local). */
export function markAllDoneWorksSeen(): number {
  let cleared = 0;
  untracked(() => {
    for (const { id: botId } of workOverviewBots().bots) {
      const unseen = unseenDoneWorkIds(botId);
      if (unseen.size === 0) continue;
      cleared += unseen.size;
      markDoneWorksSeen(botId, new Set(unseen.keys()));
    }
  });
  return cleared;
}
