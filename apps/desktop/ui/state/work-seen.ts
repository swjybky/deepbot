import { computed, effect, signal, untracked } from "nsh";
import { arrayOf, recordOf, shape, string, type Guard } from "../../../../packages/agent/src/wire-values";
import { hasCurrentSnapshot, rtAccount, rtBots, rtHosts, rtLocalHost, rtWorks, type RuntimeBot } from "./runtime";
import { readLocalJson, writeLocalJson } from "./local-json";

export const unavailableOwnership = (bot: RuntimeBot) =>
  bot.ownershipStatus === "remote_offline" || bot.ownershipStatus === "offline_unverified" ||
  bot.ownershipStatus === "frozen_migrating" || (!!bot.placement && bot.placement !== "active");
export const excludedOwnership = (bot: RuntimeBot) =>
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

type DoneList = { total: number; items: ReadonlyMap<string, number>; host?: string };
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
    if (remote || bot.ownershipStatus === "remote_online") {
      if (accountOffline || bot.doneWorkCount === undefined || bot.recentDoneWorkIds === undefined) continue;
      result.set(bot.id, { total: bot.doneWorkCount, items: new Map(bot.recentDoneWorkIds.map(({ id, at }) => [id, at])), ...(host ? { host } : {}) });
    } else {
      const items = localItems.get(bot.id) ?? new Map<string, number>();
      result.set(bot.id, { total: items.size, items });
    }
  }
  return result;
});

// Keeping a Bot entry even with no completions distinguishes a baseline from a new result.
// Only IDs still in the owner's list are persisted (at most 50 per remote Bot).
type Saved = Record<string, { seen: string[]; host?: string }>;
const savedShape: Guard<Saved> = recordOf(shape({ seen: arrayOf(string) }, { host: string }));
const saved = signal<Saved | null>(null);
const key = "workSeen";
void readLocalJson(key, savedShape).then(value => saved.set(value ?? {}));

function save(next: Saved) {
  saved.set(next);
  writeLocalJson(key, next);
}

effect(() => {
  const previous = saved();
  if (!previous || !hasCurrentSnapshot()) return;
  const lists = doneWorkByBot();
  const { unavailable, accountOffline } = workHosts();
  const knownBots = new Set(rtBots().filter(bot => !excludedOwnership(bot)).map(bot => bot.id));
  const next: Saved = Object.create(null);
  for (const [id, old] of Object.entries(previous)) {
    if (!lists.has(id) && (knownBots.has(id) || (old.host && (unavailable.has(old.host) || accountOffline)))) next[id] = old;
  }
  for (const [id, { items, host }] of lists) {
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
  const state = saved();
  const items = doneWorkByBot().get(botId)?.items;
  const entry = state && Object.hasOwn(state, botId) ? state[botId] : undefined;
  if (!items || !entry) return new Map();
  const seen = new Set(entry.seen);
  return new Map([...items].filter(([id]) => !seen.has(id)));
}

export function markDoneWorksSeen(botId: string, ids: ReadonlySet<string>) {
  if (!ids.size) return;
  untracked(() => {
    const state = saved();
    if (!state || !Object.hasOwn(state, botId)) return;
    const entry = state[botId]!;
    const unseen = unseenDoneWorkIds(botId);
    const newlySeen = [...ids].filter(id => unseen.has(id));
    if (newlySeen.length) save({ ...state, [botId]: { ...entry, seen: [...entry.seen, ...newlySeen] } });
  });
}
