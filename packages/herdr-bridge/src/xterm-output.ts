// Feed a credit window in 16 KiB slices. Give rendering and input a turn
// after ~5ms of parsing. Nested timers are clamped on WebKit and can stall
// credit long enough that Core has to replace output with a redraw.
export function terminalOutput(
  write: (bytes: Uint8Array, parsed: () => void) => void,
  credit: (bytes: number) => void,
) {
  const queue: Uint8Array[] = [];
  let offset = 0;
  let pending = 0;
  let busy = false;

  const { port1, port2 } = new MessageChannel();
  port1.start();
  function drain(start = performance.now()) {
    const length = Math.min(16 * 1024, pending);
    const first = queue[0]!;
    const direct = first.length - offset >= length;
    const slice = direct ? first.subarray(offset, offset + length) : new Uint8Array(length);
    for (let i = 0; i < length;) {
      const next = queue[0]!;
      const count = Math.min(next.length - offset, length - i);
      if (!direct) slice.set(next.subarray(offset, offset + count), i);
      offset += count;
      i += count;
      if (offset === next.length) {
        queue.shift();
        offset = 0;
      }
    }
    pending -= length;
    write(slice, () => {
      credit(length);
      if (!pending) busy = false;
      else if (performance.now() - start < 5) drain(start);
      else {
        port1.addEventListener("message", () => drain(), { once: true });
        port2.postMessage(0);
      }
    });
  }

  return (data: Uint8Array) => {
    if (!data.length) return;
    queue.push(data);
    pending += data.length;
    if (!busy) {
      busy = true;
      drain();
    }
  };
}
