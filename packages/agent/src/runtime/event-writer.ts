import { createHash } from "node:crypto";
import type { AgentMessage } from "../protocol.ts";

const REPORT_MS = 60 * 60_000;
const megabytes = (bytes: number) => (bytes / 1e6).toFixed(1);

/**
 * Writes protocol events for the desktop. A full snapshot can be several megabytes, and background work such as
 * another device connecting asks for one even when nothing changed, so an exact repeat is skipped.
 */
export class EventWriter {
  private readonly write: (chunk: string | Uint8Array) => void;
  private readonly log: (line: string) => void;
  private readonly timer: NodeJS.Timeout;
  /** Digest of the last event when it was a snapshot. The desktop still shows exactly that state. */
  private shown: string | undefined;
  private sent = new Map<string, { count: number; bytes: number }>();
  private repeats = 0;
  private diskBlocks = process.resourceUsage().fsWrite;

  constructor(write: (chunk: string | Uint8Array) => void, log: (line: string) => void = line => console.error(line)) {
    this.write = write;
    this.log = log;
    this.timer = setInterval(() => this.report(), REPORT_MS);
    this.timer.unref();
  }

  /** The desktop may wait for a snapshot after a command, or show a pending change that one must replace. */
  commandReceived(): void {
    this.shown = undefined;
  }

  emit(event: AgentMessage): void {
    if (event.type !== "snapshot") {
      this.shown = undefined;
      const line = JSON.stringify(event) + "\n";
      this.write(line);
      this.count(event.type, Buffer.byteLength(line));
      return;
    }
    const { snapshot, ...envelope } = event;
    const body = Buffer.from(JSON.stringify(snapshot));
    const digest = createHash("sha256").update(body).digest("base64");
    if (digest === this.shown) {
      this.repeats++;
      return;
    }
    this.shown = digest;
    this.write(`{"snapshot":`);
    this.write(body);
    this.write(`,${JSON.stringify(envelope).slice(1)}\n`);
    this.count(event.type, body.length);
  }

  private count(type: string, bytes: number): void {
    const total = this.sent.get(type) ?? { count: 0, bytes: 0 };
    total.count++;
    total.bytes += bytes;
    this.sent.set(type, total);
  }

  /** One line per hour with counts and sizes only, never content. */
  report(): void {
    const events = [...this.sent].sort(([, a], [, b]) => b.bytes - a.bytes).slice(0, 5)
      .map(([type, { count, bytes }]) => `${type} ${count}× ${megabytes(bytes)} MB`);
    const blocks = process.resourceUsage().fsWrite;
    // Linux counts 512-byte blocks. Other systems count write operations.
    const disk = process.platform === "linux" ? `, disk ${megabytes((blocks - this.diskBlocks) * 512)} MB` : "";
    if (events.length) this.log(`deepbot io last hour: ${events.join(", ")}, repeated snapshots skipped ${this.repeats}${disk}`);
    this.diskBlocks = blocks;
    this.sent.clear();
    this.repeats = 0;
  }

  close(): void {
    clearInterval(this.timer);
  }
}
