import { computed } from "nsh";
import { showsDeviceBots } from "./preferences";
import { shapeOf } from "./bots";
import { hasCurrentSnapshot, runtime } from "./runtime";

export function useWorkOverview() {
  return computed(() => {
    if (!hasCurrentSnapshot()) return { available: false, partial: false, rows: [] };

    const { account, bots, hosts, localHost, works } = runtime();
    const hostById = new Map(hosts?.map(host => [host.hostId, host]));
    const unavailableHosts = new Set(hosts?.filter(host => !host.self && (!host.online || host.snapshotPending)).map(host => host.hostId));
    let partial = (account?.loggedIn === true && !account.connected) || unavailableHosts.size > 0;
    const countByBot = new Map<string, number>();
    for (const work of works) {
      if (work.state === "open" && work.phase === "running") {
        countByBot.set(work.ownerBotId, (countByBot.get(work.ownerBotId) ?? 0) + 1);
      }
    }

    const rows = [];
    for (const bot of bots) {
      const status = bot.ownershipStatus;
      if (bot.placement === "archived_out" || status === "fenced_out" || status === "promoted_superseded") continue;
      if (status === "remote_offline" || status === "offline_unverified" || status === "frozen_migrating" ||
          (bot.placement && bot.placement !== "active") || (bot.homeHostId && unavailableHosts.has(bot.homeHostId))) {
        partial = true;
        continue;
      }
      if (bot.homeHostId && bot.homeHostId !== localHost?.hostId && !showsDeviceBots(bot.homeHostId)) continue;
      const count = bot.runningWorkCount ?? countByBot.get(bot.id);
      if (!count) continue;
      const hostLabel = bot.homeHostId && bot.homeHostId !== localHost?.hostId
        ? hostById.get(bot.homeHostId)?.label
        : undefined;
      rows.push({ id: bot.id, name: bot.name, shape: shapeOf(bot.shape), color: bot.color, createdAt: bot.createdAt ?? 0, hostLabel, count });
    }
    rows.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
    return { available: true, partial, rows };
  });
}
