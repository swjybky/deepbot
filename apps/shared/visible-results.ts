import { cleanup, computed, effect, untracked, type ScrollRef, type ViewRef } from "nsh";

type Measurement = NonNullable<Awaited<ReturnType<ViewRef["measure"]>>>;

function isResultBoxVisible(viewport: Measurement, box: Measurement, topInset: number): boolean {
  const { width, height } = box.bounds.size;
  if (width <= 0 || height <= 0) return false;
  const x = box.pagePosition.x;
  const y = box.pagePosition.y;
  const left = viewport.pagePosition.x;
  const top = viewport.pagePosition.y + topInset;
  const right = left + viewport.bounds.size.width;
  const bottom = viewport.pagePosition.y + viewport.bounds.size.height;
  return x < right && x + width > left && Math.min(y + height, bottom) - Math.max(y, top) >= Math.min(height / 2, 48);
}

/** Shared frame-batched result exposure tracker for Desktop and Mobile chat lists. */
export function createVisibleResultsWatcher<TCtx>(options: {
  scroll: () => ScrollRef | undefined;
  eligible: () => boolean;
  candidates: () => ReadonlyMap<string, string>;
  contextKey: () => string;
  captureContext: () => TCtx;
  isSameContext: (captured: TCtx) => boolean;
  topInset?: () => number;
  abortOnDirty?: boolean;
  onSeen: (captured: TCtx, seen: ReadonlySet<string>) => void;
}) {
  const refs = new Map<string, ViewRef>();
  let frame = 0;
  let measuring = false;
  let dirty = false;
  let disposed = false;
  let epoch = 0;

  const schedule = () => {
    if (disposed) return;
    dirty = true;
    if (!frame && !measuring && untracked(() => options.candidates().size > 0)) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        void scan();
      });
    }
  };

  async function scan() {
    const scroll = options.scroll();
    if (!scroll || !options.eligible()) return;
    const captured = options.captureContext();
    const viewEpoch = epoch;
    const pending = [...options.candidates()].flatMap(([workId, messageId]) => {
      const ref = refs.get(messageId);
      return ref ? [{ workId, messageId, ref }] : [];
    });
    if (!pending.length) return;
    dirty = false;
    measuring = true;
    try {
      const [clip, boxes] = await Promise.all([
        scroll.measure().catch(() => null),
        Promise.all(pending.map((row) => row.ref.measure().catch(() => null))),
      ]);
      if (
        !clip ||
        disposed ||
        (options.abortOnDirty && dirty) ||
        viewEpoch !== epoch ||
        !options.eligible() ||
        scroll !== options.scroll() ||
        !options.isSameContext(captured)
      ) {
        return;
      }
      const topInset = options.topInset?.() ?? 0;
      const latest = options.candidates();
      const seen = new Set<string>();
      for (let i = 0; i < pending.length; i++) {
        const { workId, messageId, ref } = pending[i]!;
        const box = boxes[i];
        if (box && latest.get(workId) === messageId && refs.get(messageId) === ref && isResultBoxVisible(clip, box, topInset)) {
          seen.add(workId);
        }
      }
      options.onSeen(captured, seen);
    } finally {
      measuring = false;
      if (dirty) schedule();
    }
  }

  const context = computed(options.contextKey);
  effect(() => {
    context();
    epoch++;
  });
  effect(() => {
    if (options.candidates().size) schedule();
  });
  cleanup(() => {
    disposed = true;
    if (frame) cancelAnimationFrame(frame);
  });

  return {
    schedule,
    register(messageId: () => string) {
      let id = "";
      let ref: ViewRef | undefined;
      cleanup(() => {
        if (refs.get(id) === ref) refs.delete(id);
      });
      return (node: ViewRef) => {
        id = messageId();
        ref = node;
        refs.set(id, node);
        schedule();
      };
    },
  };
}
