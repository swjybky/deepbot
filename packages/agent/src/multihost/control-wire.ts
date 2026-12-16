import type { BulkFrameHeader, ControlPacket, EncryptedEnvelope } from "./types.ts";

export type EnvelopeHeader = Pick<EncryptedEnvelope, "v" | "envelopeId" | "accountId" | "fromHostId" | "toHostId" | "seq" | "purpose" | "sentAt" | "grantId">;
const utf8 = new TextEncoder();

export function envelopeAad(h: EnvelopeHeader) {
  if (h.grantId) return utf8.encode(JSON.stringify([h.v, h.envelopeId, h.accountId, h.fromHostId, h.toHostId, h.seq, h.purpose, h.sentAt, h.grantId]));
  return utf8.encode(`v=${h.v}|id=${h.envelopeId}|acc=${h.accountId}|from=${h.fromHostId}|to=${h.toHostId}|seq=${h.seq}|purpose=${h.purpose}|ts=${h.sentAt}`);
}
export const envelopeKeyInfo = (purpose: string) => utf8.encode(`deepbot-e2ee-v1:${purpose}`);
export const bulkPurpose = (h: Pick<BulkFrameHeader, "channel" | "streamId" | "chunkIndex">) => `bulk:${h.channel}:${h.streamId}:${h.chunkIndex}`;

export function grantPeer(grantId: string, guestHostId?: string): string {
  return guestHostId ? `share:${grantId}:${guestHostId}` : `share:${grantId}`;
}

const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60_000;
const REPLAY_TTL_MS = 10 * 60_000;
const REPLAY_MAX_ENTRIES = 16_384;

export class ReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly maxSkewMs: number;

  constructor(maxSkewMs = DEFAULT_MAX_CLOCK_SKEW_MS) {
    this.maxSkewMs = maxSkewMs;
  }

  assertFresh(fromHostId: string, envelopeId: string, sentAt: number, now = Date.now()) {
    if (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > this.maxSkewMs) {
      throw new Error("E2EE_TIMESTAMP_SKEW");
    }
    const key = `${fromHostId}:${envelopeId}`;
    if (this.seen.has(key)) {
      throw new Error("E2EE_REPLAY_DETECTED");
    }
  }

  record(fromHostId: string, envelopeId: string, now = Date.now()) {
    const key = `${fromHostId}:${envelopeId}`;
    if (this.seen.has(key)) {
      throw new Error("E2EE_REPLAY_DETECTED");
    }
    this.seen.set(key, now);
    if (this.seen.size > REPLAY_MAX_ENTRIES) {
      const cutoff = now - REPLAY_TTL_MS;
      for (const [k, ts] of this.seen) {
        if (ts < cutoff || this.seen.size > REPLAY_MAX_ENTRIES) {
          this.seen.delete(k);
        } else {
          break;
        }
      }
    }
  }
}

export const CONTROL_FRAME_BYTES = 256 * 1024;
export const CONTROL_CHUNK_TIMEOUT_MS = 90_000;
const CHUNK_BYTES = 96 * 1024;
const MAX_CHUNKS = 512;

type NodeBufferCtor = {
  from(input: ArrayBufferLike, byteOffset?: number, length?: number): { toString(encoding: "base64"): string };
  from(input: string, encoding: "base64"): Uint8Array;
};
const nodeBuffer = (globalThis as { Buffer?: NodeBufferCtor }).Buffer;

export function base64(bytes: Uint8Array): string {
  if (nodeBuffer) {
    return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let text = "";
  for (let i = 0; i < bytes.length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return btoa(text);
}
export function unbase64(value: string): Uint8Array<ArrayBuffer> {
  if (nodeBuffer) {
    const buf = nodeBuffer.from(value, "base64");
    const out = new Uint8Array(buf.length);
    out.set(buf);
    return out;
  }
  return Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
}

export function controlFrame(envelope: EncryptedEnvelope, requestId?: string): string {
  return JSON.stringify({ type: "relay", fromHostId: envelope.fromHostId, toHostId: envelope.toHostId,
    ...(requestId ? { requestId } : {}), ...(envelope.grantId ? { grantId: envelope.grantId } : {}), envelope });
}

/** Skip constructing a whole encrypted frame for an attachment already too large for one frame. */
export function chunkAttachmentPacket(packet: ControlPacket): boolean {
  if (packet.kind === "dispatch.files.put") return typeof packet.data === "string" && packet.data.length >= CONTROL_FRAME_BYTES / 2;
  if (packet.kind !== "command.fwd") return false;
  const command = packet.command;
  const size = (items: readonly { data: string }[] = []) => items.reduce((total, item) => total + item.data.length, 0);
  if (command.type === "message.send-files") return size(command.files) + size(command.images) >= CONTROL_FRAME_BYTES / 2;
  return command.type === "message.send-images" && size(command.images) >= CONTROL_FRAME_BYTES / 2;
}

export function* splitControl(packet: ControlPacket): Generator<Extract<ControlPacket, { kind: "control.chunk" }>> {
  const bytes = new TextEncoder().encode(JSON.stringify(packet));
  const count = Math.ceil(bytes.length / CHUNK_BYTES);
  if (packet.kind === "control.chunk" || count > MAX_CHUNKS) throw new Error("消息超过单次传输上限");
  const streamId = crypto.randomUUID();
  for (let index = 0; index < count; index++) {
    yield { kind: "control.chunk", streamId, index, count, data: base64(bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)) };
  }
}

export class ControlChunks {
  private readonly packets = new Map<string, { id: string; count: number; parts: Uint8Array[]; size: number; started: number }>();

  clear() { this.packets.clear(); }
  retain(online: (hostId: string) => boolean) {
    for (const host of this.packets.keys()) if (!online(host)) this.packets.delete(host);
  }
  receive(host: string, chunk: Extract<ControlPacket, { kind: "control.chunk" }>): ControlPacket | undefined {
    if (!Number.isInteger(chunk.count) || chunk.count < 1 || chunk.count > MAX_CHUNKS || typeof chunk.data !== "string" || chunk.data.length > CHUNK_BYTES * 4 / 3) return;
    if (chunk.index === 0) this.packets.set(host, { id: chunk.streamId, count: chunk.count, parts: [], size: 0, started: Date.now() });
    const p = this.packets.get(host);
    if (!p || p.id !== chunk.streamId || p.count !== chunk.count || chunk.index !== p.parts.length || Date.now() - p.started > CONTROL_CHUNK_TIMEOUT_MS) {
      this.packets.delete(host);
      return;
    }
    const part = unbase64(chunk.data);
    p.parts.push(part);
    p.size += part.length;
    if (p.parts.length < p.count) return;
    this.packets.delete(host);
    const bytes = new Uint8Array(p.size);
    let offset = 0;
    for (const value of p.parts) { bytes.set(value, offset); offset += value.length; }
    return JSON.parse(new TextDecoder().decode(bytes)) as ControlPacket;
  }
}

export function splitBinaryFrame(bytes: Uint8Array) {
  if (bytes.length < 7 || bytes[0] !== 0x44 || bytes[1] !== 0x42 || bytes[2] !== 1) throw new Error("BULK_FRAME_INVALID");
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(3);
  if (size < 2 || size > 32 * 1024 || 7 + size > bytes.length) throw new Error("BULK_FRAME_HEADER_INVALID");
  const header: BulkFrameHeader = JSON.parse(new TextDecoder().decode(bytes.subarray(7, 7 + size)));
  return { header, offset: 7 + size };
}
