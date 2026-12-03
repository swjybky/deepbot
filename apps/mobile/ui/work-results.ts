import { computed, type ScrollRef } from "nsh";
import { createVisibleResultsWatcher } from "../../shared/visible-results";
import { markWorkResultsSeen, messages, unseenWorkResults, type BotItem } from "./client";

export function watchWorkResults(options: {
  bot: () => BotItem;
  visible: () => boolean;
  scroll: () => ScrollRef | undefined;
  headerHeight: () => number;
}) {
  const eligible = computed(options.visible);
  const candidates = computed(() => {
    const latest = new Map<string, string>();
    if (!eligible()) return latest;
    const unseen = unseenWorkResults(options.bot());
    if (unseen.size) for (const msg of messages()) {
      if (msg.kind === "result" && msg.workId && unseen.has(msg.workId)) latest.set(msg.workId, msg.id);
    }
    return latest;
  });
  return createVisibleResultsWatcher({
    scroll: options.scroll,
    eligible,
    candidates,
    topInset: options.headerHeight,
    abortOnDirty: true,
    contextKey: () => String(eligible()),
    captureContext: () => options.bot(),
    isSameContext: () => true,
    onSeen: (bot, seen) => markWorkResultsSeen(bot, seen),
  });
}
