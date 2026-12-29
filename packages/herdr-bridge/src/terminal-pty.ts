import type { HerdrCoreClient } from "./alma/electron/herdr/core-client";
import { fromCoreId, isCoreId } from "./alma/electron/herdr/core-snapshot";

interface TerminalSocket {
  readonly OPEN: number;
  readonly readyState: number;
  send(data: string | Buffer): void;
  pause(): void;
  resume(): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  once(event: "close", listener: () => void): void;
  on(event: "error", listener: () => void): void;
  on(event: "message", listener: (data: Buffer, binary: boolean) => void): void;
}

interface TerminalService {
  core: { client: HerdrCoreClient } | null;
  viewing(pane: string): () => void;
  viewingTerminal(pane: string): () => void;
}

const BATCH_BYTES = 64 * 1024;

function validCells(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 1000;
}

// One authenticated viewer owns one attachment, never the underlying program.
export function handleTerminalPty(ws: TerminalSocket, url: URL, service: TerminalService | null) {
  const pane = url.searchParams.get("pane");
  const send = (type: "ready" | "fallback" | "closed") => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type }));
  };
  ws.on("error", () => ws.terminate());
  if (!pane) return ws.close(4400, "pane required");
  if (!isCoreId(pane) || !service?.core) {
    send("fallback");
    return ws.close();
  }

  const cols = Number(url.searchParams.get("cols"));
  const rows = Number(url.searchParams.get("rows"));
  const grid = validCells(cols) && validCells(rows) ? { cols, rows } : { cols: 80, rows: 24 };
  const chunks: Buffer[] = [];
  let pending = 0;
  let outstanding = 0;
  let scheduled: NodeJS.Immediate | undefined;
  let ready = false;

  function flush() {
    clearImmediate(scheduled);
    scheduled = undefined;
    if (!pending || ws.readyState !== ws.OPEN) return;
    ws.send(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, pending));
    outstanding += pending;
    chunks.length = 0;
    pending = 0;
  }

  const stream = service.core.client.attach(fromCoreId(pane), grid, {
    history: 10_000,
    onReady() {
      ready = true;
      ws.once("close", service.viewing(pane));
      ws.once("close", service.viewingTerminal(pane));
      send("ready");
    },
    onData(bytes) {
      if (ws.readyState !== ws.OPEN) return;
      // Coalesce the many tiny DATA frames in a poll cycle, without delaying key echoes by a full display frame.
      for (let offset = 0; offset < bytes.length;) {
        const n = Math.min(bytes.length - offset, BATCH_BYTES - pending);
        chunks.push(bytes.subarray(offset, offset + n));
        pending += n;
        offset += n;
        if (pending === BATCH_BYTES) flush();
      }
      if (pending && !scheduled) scheduled = setImmediate(flush);
    },
    onDrain() {
      ws.resume();
    },
    onEnd(err) {
      ws.resume(); // A failed Core write may never emit drain. Let the peer close.
      flush();
      if (!ready) send("fallback");
      else if (err) return ws.close(1011, "core disconnected");
      else send("closed");
      ws.close();
    },
  });
  ws.once("close", () => {
    clearImmediate(scheduled);
    stream.close();
  });
  ws.on("message", (data, binary) => {
    if (stream.ended || ws.readyState !== ws.OPEN) return;
    if (binary) {
      if (!ready || data.length > BATCH_BYTES) return ws.close(1008, "invalid input");
      if (!stream.write(data)) ws.pause();
      return;
    }
    let control;
    try {
      control = JSON.parse(data.toString());
    } catch {
      return ws.close(1008, "invalid control");
    }
    if (control?.type === "size" && validCells(control.cols) && validCells(control.rows)) {
      return stream.resize(control.cols, control.rows);
    }
    // Core stops at its credit window. Only bytes already delivered to the viewer
    // can be credited, and only after xterm's write callback on that socket.
    if (control?.type !== "credit" || !Number.isSafeInteger(control.bytes) || control.bytes < 1 || control.bytes > outstanding) {
      return ws.close(1008, "invalid credit");
    }
    outstanding -= control.bytes;
    stream.credit(control.bytes);
  });
}
