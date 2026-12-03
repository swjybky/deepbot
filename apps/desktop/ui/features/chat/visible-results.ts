import { computed, lifecycle, type ScrollRef } from "nsh";
import { createVisibleResultsWatcher } from "../../../../shared/visible-results";
import { currentBot, currentMessages } from "../../state/bots";
import { modalCoversChat } from "../../state/ui";
import { markDoneWorksSeen, unseenDoneWorkIds } from "../../state/work-seen";

/** Reuse native page coordinates (including scroll offset). Only unseen result bubbles
 * are measured, at most once per frame, with no per-message subscription to scroll. */
export function watchVisibleResults(scroll: () => ScrollRef | undefined) {
  // The native host exposes lifecycle; older hosts (including verify's web runtime) may not.
  const eligible = computed(() => !modalCoversChat() && (typeof lifecycle !== "function" || lifecycle() !== "background"));
  const candidates = computed(() => {
    const result = new Map<string, string>();
    if (!eligible()) return result;
    const unseen = unseenDoneWorkIds(currentBot().id);
    if (unseen.size) for (const message of currentMessages()) {
      if (message.resultWorkId && unseen.has(message.resultWorkId)) {
        // Only the most recent loaded result counts when a work was reopened and delivered again.
        result.set(message.resultWorkId, message.id);
      }
    }
    return result;
  });
  return createVisibleResultsWatcher({
    scroll,
    eligible,
    candidates,
    contextKey: () => JSON.stringify([eligible(), currentBot().id, currentBot().threadId]),
    captureContext: () => ({ id: currentBot().id, threadId: currentBot().threadId }),
    isSameContext: (captured) => currentBot().id === captured.id && currentBot().threadId === captured.threadId,
    onSeen: (captured, seen) => markDoneWorksSeen(captured.id, seen),
  });
}
