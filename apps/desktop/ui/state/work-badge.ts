import { computed } from "nsh";
import { resolveWorkBadge, type WorkBadgeDisplay } from "../components/WorkBadge";
import { hasCurrentSnapshot, rtAttentions, rtBots, rtLocalHost, rtWorks, type Attention, type RuntimeBot, type Work } from "./runtime";
import { excludedOwnership, unavailableOwnership, workHosts } from "./work-seen";

const NONE: WorkBadgeDisplay = { kind: "none" };

export interface BotWorkBadgesInput {
  available: boolean;
  bots: readonly RuntimeBot[];
  works: readonly Work[];
  attentions: readonly Attention[];
  localHostId?: string | undefined;
  unavailableHostIds: ReadonlySet<string>;
  accountOffline: boolean;
}

/**
 * Pure derivation of every Bot's top-left active-work badge.
 *
 * - Local Bots: deduplicated count of open `running`, `waiting`, or open-attention-blocked works
 *   (excluding internal `review`, `failed`, and ended works). Switches to `"attention"` when any
 *   counted work is waiting or has an open attention card.
 * - Remote / shared guest Bots: falls back cleanly to green `runningWorkCount` (no protocol change).
 * - Disconnected / offline / unavailable Bots: returns empty so stale counts never mislead the user.
 */
export function computeBotWorkBadges(input: BotWorkBadgesInput): ReadonlyMap<string, WorkBadgeDisplay> {
  const result = new Map<string, WorkBadgeDisplay>();
  if (!input.available) return result;

  const openAttentionWorkIds = new Set<string>();
  for (const attention of input.attentions) {
    if (attention.state === "open" && attention.workId) {
      openAttentionWorkIds.add(attention.workId);
    }
  }

  const localCounts = new Map<string, { count: number; hasAttention: boolean; seenWorkIds: Set<string> }>();
  for (const work of input.works) {
    if (work.state !== "open") continue;
    if (work.phase === "review" || work.phase === "failed") continue;
    const blocked = work.phase === "waiting" || openAttentionWorkIds.has(work.id);
    if (work.phase !== "running" && !blocked) continue;
    let entry = localCounts.get(work.ownerBotId);
    if (!entry) {
      entry = { count: 0, hasAttention: false, seenWorkIds: new Set() };
      localCounts.set(work.ownerBotId, entry);
    }
    if (entry.seenWorkIds.has(work.id)) {
      if (blocked) entry.hasAttention = true;
      continue;
    }
    entry.seenWorkIds.add(work.id);
    entry.count += 1;
    if (blocked) entry.hasAttention = true;
  }

  for (const bot of input.bots) {
    if (excludedOwnership(bot) || unavailableOwnership(bot)) continue;
    if (bot.homeHostId && input.unavailableHostIds.has(bot.homeHostId)) continue;

    const isGuest = bot.share?.role === "guest";
    const isRemoteHost = Boolean(bot.homeHostId && input.localHostId && bot.homeHostId !== input.localHostId);
    const isPeer = isGuest || isRemoteHost || bot.ownershipStatus === "remote_online";

    if (isPeer) {
      if (input.accountOffline) continue;
      const display = resolveWorkBadge(bot.runningWorkCount ?? 0, "running");
      if (display.kind === "count") result.set(bot.id, display);
      continue;
    }

    const local = localCounts.get(bot.id);
    if (!local) continue;
    const display = resolveWorkBadge(local.count, local.hasAttention ? "attention" : "running");
    if (display.kind === "count") result.set(bot.id, display);
  }

  return result;
}

/** Reactive map of active-work badges keyed by Bot ID, decoupled from `bots()` memoization. */
export const workBadgeByBot = computed<ReadonlyMap<string, WorkBadgeDisplay>>(() => {
  const { unavailable, accountOffline } = workHosts();
  return computeBotWorkBadges({
    available: hasCurrentSnapshot(),
    bots: rtBots(),
    works: rtWorks(),
    attentions: rtAttentions(),
    localHostId: rtLocalHost()?.hostId,
    unavailableHostIds: unavailable,
    accountOffline,
  });
});

export function workBadgeForBot(botId: string): WorkBadgeDisplay {
  return workBadgeByBot().get(botId) ?? NONE;
}
