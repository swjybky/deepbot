import { cleanup, computed, effect, untracked, type ScrollRef, type ViewRef } from "nsh";
import { markWorkResultsSeen, messages, unseenWorkResults, type BotItem } from "./client";

export function watchWorkResults(options: {
  bot: () => BotItem;
  visible: () => boolean;
  scroll: () => ScrollRef | undefined;
  headerHeight: () => number;
}) {
  const refs = new Map<string, ViewRef>();
  const candidates = computed(() => {
    const latest = new Map<string, string>();
    if (!options.visible()) return latest;
    const unseen = unseenWorkResults(options.bot());
    if (unseen.size) for (const msg of messages()) {
      if (msg.kind === "result" && msg.workId && unseen.has(msg.workId)) latest.set(msg.workId, msg.id);
    }
    return latest;
  });
  let frame = 0, generation = 0;
  let measuring = false, dirty = false, disposed = false;
  const schedule = () => {
    if (disposed) return;
    dirty = true;
    if (!frame && !measuring && untracked(() => candidates().size > 0)) {
      frame = requestAnimationFrame(() => { frame = 0; void scan(); });
    }
  };
  async function scan() {
    const scroll = options.scroll();
    if (!scroll || !options.visible()) return;
    const bot = options.bot(), view = generation;
    const pending = [...candidates()].flatMap(([workId, messageId]) => {
      const ref = refs.get(messageId);
      return ref ? [{ workId, messageId, ref }] : [];
    });
    if (!pending.length) return;
    dirty = false; measuring = true;
    try {
      const [clip, boxes] = await Promise.all([
        scroll.measure().catch(() => null), Promise.all(pending.map(({ ref }) => ref.measure().catch(() => null))),
      ]);
      if (!clip || disposed || dirty || view !== generation || scroll !== options.scroll() || !options.visible()) return;
      const top = clip.pagePosition.y + options.headerHeight(), bottom = clip.pagePosition.y + clip.bounds.size.height;
      const left = clip.pagePosition.x, right = left + clip.bounds.size.width;
      const current = candidates(), seen = new Set<string>();
      for (const [i, { workId, messageId, ref }] of pending.entries()) {
        const box = boxes[i];
        if (!box || current.get(workId) !== messageId || refs.get(messageId) !== ref) continue;
        const { x, y } = box.pagePosition, { width, height } = box.bounds.size;
        // Use the same threshold as desktop, clipped below the floating chat header.
        if (width > 0 && height > 0 && x < right && x + width > left &&
          Math.min(y + height, bottom) - Math.max(y, top) >= Math.min(height / 2, 48)) seen.add(workId);
      }
      markWorkResultsSeen(bot, seen);
    } finally {
      measuring = false;
      if (dirty) schedule();
    }
  }
  const visible = computed(options.visible);
  effect(() => { visible(); generation++; });
  effect(() => { if (candidates().size) schedule(); });
  cleanup(() => { disposed = true; if (frame) cancelAnimationFrame(frame); });
  return {
    schedule,
    register(messageId: () => string) {
      let id = "", ref: ViewRef | undefined;
      cleanup(() => { if (refs.get(id) === ref) refs.delete(id); });
      return (node: ViewRef) => {
        id = messageId();
        ref = node;
        refs.set(id, node);
        schedule();
      };
    },
  };
}
