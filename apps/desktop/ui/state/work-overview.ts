import { computed } from "nsh";
import { showsDeviceBots } from "./preferences";
import { shapeOf } from "./bots";
import { hasCurrentSnapshot, rtBots, rtLocalHost, rtWorks } from "./runtime";
import { doneWorkByBot, excludedOwnership, unavailableOwnership, unseenDoneWorkIds, workHosts } from "./work-seen";

export type WorkOverviewRow = {
  id: string; name: string; shape: ReturnType<typeof shapeOf>; color: string; createdAt: number; hostLabel?: string;
  count: number; unseen: number;
};

export function useWorkOverview() {
  return computed(() => {
    const running: WorkOverviewRow[] = [], done: WorkOverviewRow[] = [];
    let runningTotal = 0, doneTotal = 0, unseenTotal = 0;
    const available = hasCurrentSnapshot();
    if (!available) return { available, partial: false, running, done, runningTotal, doneTotal, unseenTotal };

    const bots = rtBots();
    const localHost = rtLocalHost();
    const works = rtWorks();
    const { hostById, unavailable, accountOffline } = workHosts();
    let partial = accountOffline || unavailable.size > 0;
    const countByBot = new Map<string, number>();
    for (const work of works) {
      if (work.state === "open" && work.phase === "running") {
        countByBot.set(work.ownerBotId, (countByBot.get(work.ownerBotId) ?? 0) + 1);
      }
    }

    const completions = doneWorkByBot();
    for (const bot of bots) {
      if (excludedOwnership(bot)) continue;
      const guest = bot.share?.role === "guest" ? bot.share : undefined;
      if (unavailableOwnership(bot) || (bot.homeHostId && unavailable.has(bot.homeHostId)) ||
          (guest && bot.runningWorkCount === undefined)) {
        partial = true;
        continue;
      }
      const remote = bot.homeHostId && bot.homeHostId !== localHost?.hostId;
      if (remote && !guest && !showsDeviceBots(bot.homeHostId!)) continue;
      const hostLabel = guest?.hostLabel ?? (remote ? hostById.get(bot.homeHostId!)?.label ?? "远端电脑" : undefined);
      const base = { id: bot.id, name: bot.name, shape: shapeOf(bot.shape), color: bot.color, createdAt: bot.createdAt ?? 0,
        ...(hostLabel ? { hostLabel } : {}) };
      const count = bot.runningWorkCount ?? countByBot.get(bot.id) ?? 0;
      if (count) {
        running.push({ ...base, count, unseen: 0 });
        runningTotal += count;
      }
      const total = completions.get(bot.id)?.total ?? 0;
      if (total) {
        const unseen = unseenDoneWorkIds(bot.id).size;
        done.push({ ...base, count: total, unseen });
        doneTotal += total;
        unseenTotal += unseen;
      }
    }
    const order = (a: WorkOverviewRow, b: WorkOverviewRow) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
    running.sort(order);
    done.sort(order);
    return { available, partial, running, done, runningTotal, doneTotal, unseenTotal };
  });
}
