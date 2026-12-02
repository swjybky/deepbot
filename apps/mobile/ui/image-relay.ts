import { PREVIEW_CHUNK } from "../../../packages/agent/src/preview.ts";
import type { PreviewReceiver } from "../../../packages/agent/src/multihost/preview-receiver.ts";
import { CHAT_IMAGE_BYTES, type ChatImage } from "../../../packages/agent/src/protocol.ts";
import type { ControlPacket } from "../../../packages/agent/src/multihost/types.ts";
import { base64, ReplayGuard, splitBinaryFrame } from "../../../packages/agent/src/multihost/control-wire.ts";
import { matchesPeer, openImageChunk, sha256Hex, type RelayPeer, type Session } from "./crypto.ts";

type Download = {
  host: string; image: ChatImage; requestId: string; parts: Uint8Array[]; bytes: number; count?: number;
  meta?: Extract<ControlPacket, { kind: "image.meta" }>; timer: ReturnType<typeof setTimeout>;
  resolve: (url: string) => void; reject: (error: Error) => void;
};

/** Metadata arrives on control and image bytes on bulk. Either lane can arrive first. */
export class ImageRelay {
  private readonly session: Session;
  private readonly peer: (id: string) => RelayPeer | undefined;
  private readonly send: (host: string, packet: ControlPacket) => Promise<void>;
  private readonly connect: () => Promise<WebSocket>;
  private readonly downloads = new Map<string, Download>();
  readonly previews = new Map<string, PreviewReceiver>();
  private readonly guard = new ReplayGuard();
  private lane?: Promise<WebSocket>;
  private socket?: WebSocket;

  constructor(session: Session, peer: (id: string) => RelayPeer | undefined,
    send: (host: string, packet: ControlPacket) => Promise<void>, connect: () => Promise<WebSocket>) {
    this.session = session; this.peer = peer; this.send = send; this.connect = connect;
  }
  close() {
    const ws = this.socket;
    this.socket = undefined; this.lane = undefined;
    ws?.close();
    this.retain(() => false, "数据连接已断开");
  }
  retain(online: (id: string) => boolean, message = "归属电脑不可用") {
    for (const receiver of this.previews.values()) {
      if (online(receiver.peer)) continue;
      this.previews.delete(receiver.id);
      receiver.close(message);
    }
    for (const [id, download] of this.downloads) if (!online(download.host)) this.fail(id, message);
  }
  private fail(id: string, message: string) {
    const d = this.downloads.get(id);
    if (!d) return;
    clearTimeout(d.timer); this.downloads.delete(id); d.reject(new Error(message));
  }
  control(host: string, packet: Extract<ControlPacket, { kind: "image.meta" | "image.err" }>) {
    const d = this.downloads.get(packet.streamId);
    if (!d || d.host !== host || d.requestId !== packet.requestId) return;
    if (packet.kind === "image.err") return this.fail(packet.streamId, packet.message);
    if (packet.totalBytes > CHAT_IMAGE_BYTES || packet.totalBytes < 1 || packet.sha256 !== d.image.id ||
      !["image/png", "image/webp", "image/jpeg"].includes(packet.mimeType)) return this.fail(packet.streamId, "图片信息无效");
    d.meta = packet;
    void this.finish(packet.streamId, d).catch(() => this.fail(packet.streamId, "图片校验失败"));
  }
  private async finish(stream: string, d: Download) {
    if (!d.meta || d.count !== d.parts.length) return;
    if (d.meta.totalBytes !== d.bytes) return this.fail(stream, "图片长度不匹配");
    const bytes = new Uint8Array(d.bytes);
    let offset = 0;
    for (const part of d.parts) { bytes.set(part, offset); offset += part.length; }
    if (await sha256Hex(bytes) !== d.image.id) return this.fail(stream, "图片校验失败");
    if (this.downloads.get(stream) !== d) return;
    const data = "data:" + d.meta.mimeType + ";base64," + base64(bytes);
    this.downloads.delete(stream); clearTimeout(d.timer); d.resolve(data);
  }
  private async receive(bytes: ArrayBuffer) {
    const frame = new Uint8Array(bytes), { header: h, offset } = splitBinaryFrame(frame);
    if (h.channel === "preview") {
      const r = this.previews.get(h.streamId);
      const pc = r && this.peer(r.peer);
      if (!r || r.closed || !pc?.online || !matchesPeer(pc, h)) return;
      try {
        if (frame.length - offset > PREVIEW_CHUNK) throw new Error("文件分块过大");
        const part = await openImageChunk(this.session, pc, h, frame.subarray(offset), this.guard, "preview");
        r.chunk(r.peer, h.streamId, h.chunkIndex, h.totalChunks, part);
      } catch {
        this.previews.delete(r.id);
        r.close("文件分块校验失败");
      }
      return;
    }
    const d = this.downloads.get(h.streamId);
    const pc = d && this.peer(d.host);
    if (!d || !pc?.online || !matchesPeer(pc, h)) return;
    try {
      if (h.chunkIndex !== d.parts.length || !Number.isInteger(h.totalChunks) || h.totalChunks < 1 || h.totalChunks > 4096 ||
        h.chunkIndex >= h.totalChunks || (d.count !== undefined && d.count !== h.totalChunks) ||
        d.bytes + frame.length - offset > CHAT_IMAGE_BYTES) throw new Error("图片分块无效");
      const part = await openImageChunk(this.session, pc, h, frame.subarray(offset), this.guard);
      if (this.downloads.get(h.streamId) !== d) return;
      d.parts.push(part); d.bytes += part.length; d.count = h.totalChunks;
      await this.finish(h.streamId, d);
    } catch { this.fail(h.streamId, "图片传输校验失败"); }
  }
  ensureLane(): Promise<WebSocket> {
    if (this.lane) return this.lane;
    const lane = this.connect().then(ws => {
      if (this.lane !== lane) { ws.close(); throw new Error("连接已变更"); }
      this.socket = ws; ws.binaryType = "arraybuffer";
      let queue = Promise.resolve();
      ws.onmessage = e => {
        const data = e.data;
        if (data instanceof ArrayBuffer) queue = queue.then(() => this.receive(data)).catch(() => {});
      };
      ws.onclose = () => { if (this.socket === ws) this.close(); };
      return ws;
    }).catch(e => { if (this.lane === lane) this.lane = undefined; throw e; });
    this.lane = lane;
    return lane;
  }
  async load(host: string, messageId: string, image: ChatImage) {
    await this.ensureLane();
    const requestId = crypto.randomUUID(), streamId = "img:" + crypto.randomUUID();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(streamId, "拉取远端图片超时"), 18000);
      this.downloads.set(streamId, { requestId, image, host, timer, parts: [], bytes: 0, resolve, reject });
      void this.send(host, { kind: "image.req", requestId, streamId, imageId: image.id, messageId }).catch(e => this.fail(streamId, e.message));
    });
  }
}
