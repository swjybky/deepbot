import { cleanup, computed, effect, lifecycle, untracked, type ScrollRef, type ViewRef } from "nsh";
import { currentBot, currentMessages } from "../../state/bots";
import { modalCoversChat } from "../../state/ui";
import { markDoneWorksSeen, unseenDoneWorkIds } from "../../state/work-seen";

type Measurement = NonNullable<Awaited<ReturnType<ViewRef["measure"]>>>;
function isVisible(viewport: Measurement, bubble: Measurement) {
  const { width, height } = bubble.bounds.size;
  if (width <= 0 || height <= 0) return false;
  const x = bubble.pagePosition.x;
  const y = bubble.pagePosition.y;
  const left = viewport.pagePosition.x;
  const top = viewport.pagePosition.y;
  const right = left + viewport.bounds.size.width;
  const bottom = top + viewport.bounds.size.height;
  return x < right && x + width > left && Math.min(y + height, bottom) - Math.max(y, top) >= Math.min(height / 2, 48);
}

/** Reuse native page coordinates (including scroll offset). Only unseen result bubbles
 * are measured, at most once per frame, with no per-message subscription to scroll. */
export function watchVisibleResults(scroll: () => ScrollRef | undefined) {
  const bubbles = new Map<string, ViewRef>();
  // The native host exposes lifecycle; older hosts (including verify's web runtime) may not.
  const eligible = computed(() => !modalCoversChat() && (typeof lifecycle !== "function" || lifecycle() !== "background"));
  const candidates = computed(() => {
    const result = new Map<string, string>();
    if (!eligible()) return result;
    const unseen = unseenDoneWorkIds(currentBot().id);
    if (unseen.size) for (const message of currentMessages()) {
      if (message.kind === "text" && message.resultWorkId && unseen.has(message.resultWorkId)) {
        // Only the most recent loaded result counts when a work was reopened and delivered again.
        result.set(message.resultWorkId, message.id);
      }
    }
    return result;
  });
  let frame = 0;
  let measuring = false;
  let dirty = false;
  let disposed = false;
  let viewEpoch = 0;
  const schedule = () => {
    if (disposed) return;
    dirty = true;
    if (!frame && !measuring && untracked(() => candidates().size > 0)) {
      frame = requestAnimationFrame(() => { frame = 0; void scan(); });
    }
  };
  async function scan() {
    const viewport = scroll();
    if (!viewport || !eligible()) return;
    const { id, threadId } = currentBot();
    const epoch = viewEpoch;
    const pending = [...candidates()].flatMap(([workId, messageId]) => {
      const ref = bubbles.get(messageId);
      return ref ? [{ workId, messageId, ref }] : [];
    });
    if (!pending.length) return;
    dirty = false;
    measuring = true;
    try {
      const [clip, boxes] = await Promise.all([viewport.measure(), Promise.all(pending.map(row => row.ref.measure()))]);
      if (!clip || disposed || epoch !== viewEpoch || !eligible() || scroll() !== viewport || currentBot().id !== id || currentBot().threadId !== threadId) return;
      const latest = candidates();
      const seen = new Set<string>();
      for (let i = 0; i < pending.length; i++) {
        const { workId, messageId, ref } = pending[i]!;
        const box = boxes[i];
        if (box && latest.get(workId) === messageId && bubbles.get(messageId) === ref && isVisible(clip, box)) seen.add(workId);
      }
      markDoneWorksSeen(id, seen);
    } finally {
      measuring = false;
      if (dirty) schedule();
    }
  }
  // Invalidate an async measurement even if the user switches away and back before it returns.
  const view = computed(() => JSON.stringify([eligible(), currentBot().id, currentBot().threadId]));
  effect(() => { view(); viewEpoch++; });
  effect(() => { if (candidates().size) schedule(); });
  cleanup(() => {
    disposed = true;
    if (frame) cancelAnimationFrame(frame);
  });
  return {
    schedule,
    register: (messageId: () => string) => {
      let id = "";
      let ref: ViewRef | undefined;
      cleanup(() => { if (bubbles.get(id) === ref) bubbles.delete(id); });
      return (node: ViewRef) => {
        id = messageId();
        ref = node;
        bubbles.set(id, node);
        schedule();
      };
    },
  };
}
