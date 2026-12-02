import { randomUUID } from "node:crypto";
import type { PreviewPacket, PreviewParentSource, PreviewRef, PreviewSource } from "../preview.ts";
import { PreviewCache } from "../runtime/preview-cache.ts";
import type { PreviewReader } from "../runtime/preview-source.ts";
import { PreviewOwner } from "./preview-owner.ts";
import { PreviewReceiver } from "./preview-receiver.ts";
import type { RelayClient } from "./relay-client.ts";
import { ownerId } from "./peer-directory.ts";

type Hooks = { host: string; dataDir: string; relay(): RelayClient | undefined;
  online(peer: string): boolean; visible(ref: PreviewRef): boolean;
  open(ref: PreviewRef, active: () => boolean, local: boolean): Promise<PreviewReader> };
type GuestPreview = { authorized: () => boolean; open(ref: PreviewRef, active: () => boolean): Promise<PreviewReader> };
const MAX_INLINE_RECEIVERS = 64;
function isInlineSource(source: PreviewSource): boolean {
  return source.kind === "messageImage" || source.kind === "markdownImage";
}
function remapParentSource(peer: string, parent: PreviewParentSource): PreviewParentSource {
  return parent.kind === "artifact"
    ? { ...parent, artifactId: ownerId(peer, parent.artifactId) }
    : { ...parent, messageId: ownerId(peer, parent.messageId) };
}
function remapPreviewSource(peer: string, source: PreviewSource): PreviewSource {
  if (source.kind === "artifact" || source.kind === "messageLink") return remapParentSource(peer, source);
  if (source.kind === "chatImage" || source.kind === "messageImage") return { ...source, messageId: ownerId(peer, source.messageId) };
  return { ...source, parent: remapParentSource(peer, source.parent) };
}
export class FilePreviews {
  private h: Hooks; private cache: PreviewCache; private owner = new PreviewOwner();
  readonly capable = new Set<string>();
  private viewer?: { receiver: PreviewReceiver; ui: string };
  private inlineReceivers = new Map<string, { receiver: PreviewReceiver; ui: string; peer: string }>();
  private inlineByUi = new Map<string, string>();
  constructor(h: Hooks) { this.h = h; this.cache = new PreviewCache(h.dataDir); }
  clear() {
    this.viewer?.receiver.close("预览连接已结束"); delete this.viewer;
    for (const entry of [...this.inlineReceivers.values()]) entry.receiver.close("预览连接已结束");
    this.inlineReceivers.clear(); this.inlineByUi.clear();
    this.owner.clear(); this.capable.clear();
  }
  revoke(peer: string) {
    this.capable.delete(peer);
    this.owner.clearPeer(peer);
    if (this.viewer?.receiver.peer === peer) {
      this.viewer.receiver.close("共享查看授权已结束");
      delete this.viewer;
    }
    for (const entry of this.inlineReceivers.values()) if (entry.peer === peer) this.release(entry.ui);
  }
  release(ui: string) {
    if (this.viewer?.ui === ui) { this.viewer.receiver.close(); delete this.viewer; }
    const streamId = this.inlineByUi.get(ui);
    if (streamId) {
      this.inlineByUi.delete(ui);
      const entry = this.inlineReceivers.get(streamId);
      if (entry) { this.inlineReceivers.delete(streamId); entry.receiver.close(); }
    }
  }
  directory() {
    for (const peer of this.capable) if (!this.h.online(peer)) this.capable.delete(peer);
    const r = this.viewer?.receiver;
    if (r && r.peer !== this.h.host && !this.h.online(r.peer)) r.close("归属电脑离线");
    for (const [streamId, entry] of [...this.inlineReceivers.entries()]) {
      if (!entry.receiver.isReady && entry.peer !== this.h.host && !this.h.online(entry.peer)) {
        this.inlineReceivers.delete(streamId);
        if (this.inlineByUi.get(entry.ui) === streamId) this.inlineByUi.delete(entry.ui);
        entry.receiver.close("归属电脑离线");
      }
    }
  }
  private routeReply(peer: string, p: PreviewPacket) {
    if (this.viewer?.receiver.id === p.requestId) { void this.viewer.receiver.control(peer, p); return; }
    const inline = this.inlineReceivers.get(p.requestId);
    if (inline) void inline.receiver.control(peer, p);
  }
  receive(peer: string, p: PreviewPacket, guest?: GuestPreview) {
    const h = this.h, relay = h.relay(), local = peer === h.host;
    const authorized = () => local || (!!relay && relay === h.relay() && h.online(peer) && (!guest || guest.authorized()));
    if (!authorized()) return;
    if (p.kind === "preview.req" || p.kind === "preview.credit" || p.kind === "preview.ping" || p.kind === "preview.cancel") {
      this.owner.control(peer, p, { authorized, open: (ref, active) => guest ? guest.open(ref, active) : h.open(ref, active, local),
        send: reply => local ? this.routeReply(peer, reply) : relay!.sendControlPacket(peer, reply),
        chunk: async (id, index, total, bytes, active) => {
          if (local) this.chunk(peer, id, index, total, bytes);
          else await relay!.sendPreviewChunk(peer, id, index, total, bytes, active);
        } });
    } else this.routeReply(peer, p);
  }
  chunk(peer: string, id: string, index: number, total: number, bytes: Buffer) {
    if (peer !== this.h.host && !this.h.online(peer)) return;
    if (this.viewer?.receiver.id === id) { this.viewer.receiver.chunk(peer, id, index, total, bytes); return; }
    this.inlineReceivers.get(id)?.receiver.chunk(peer, id, index, total, bytes);
  }
  async resolve(ui: string, input: PreviewRef, progress: (bytes: number, total: number) => void, invalidated: (message: string) => void, delivery: "file" | "data" = "file") {
    const h = this.h, peer = input.ownerHostId, local = peer === h.host, relay = h.relay();
    if (!local && (!relay || !h.online(peer))) throw new Error("归属电脑离线");
    if (!local && !this.capable.has(peer)) throw new Error("请更新归属电脑以预览文件");
    if (!local && !h.visible(input)) throw new Error("Bot 归属或查看授权已变化");
    const shareHostId = relay?.shareHostId(peer);
    const ref: PreviewRef = local ? input : { ...input, ownerHostId: shareHostId ?? peer, botId: ownerId(peer, input.botId), source: remapPreviewSource(peer, input.source) };
    if (shareHostId) delivery = "data";
    const inline = isInlineSource(input.source);
    if (inline) {
      this.release(ui);
      while (this.inlineReceivers.size >= MAX_INLINE_RECEIVERS) {
        let victim: [string, { receiver: PreviewReceiver; ui: string; peer: string }] | undefined;
        for (const entry of this.inlineReceivers.entries()) {
          if (entry[1].receiver.isReady) { victim = entry; break; }
        }
        victim ??= this.inlineReceivers.entries().next().value;
        if (!victim) break;
        this.inlineReceivers.delete(victim[0]);
        if (this.inlineByUi.get(victim[1].ui) === victim[0]) this.inlineByUi.delete(victim[1].ui);
        victim[1].receiver.close();
      }
    } else {
      this.viewer?.receiver.close();
    }
    let lastProgress = 0;
    const id = randomUUID();
    const receiver = new PreviewReceiver(peer, id, {
      oneShot: inline,
      localFileLink: local && ref.source.kind === "messageLink",
      sink: m => shareHostId && m.kind !== "video" ? this.cache.beginMemory(m) : this.cache.begin(m, delivery), invalidated,
      progress: (n, total) => { if (!n || n === total || Date.now() - lastProgress >= 100) { lastProgress = Date.now(); progress(n, total); } },
      send: async (_, p) => {
        if (local) { this.receive(peer, p); return; }
        if (p.kind === "preview.req") { await relay!.ensureBulkConnected(); if (receiver.closed) return; }
        if (h.relay() !== relay || !h.online(peer)) throw new Error("设备查看授权已变化");
        relay!.sendControlPacket(peer, p);
      },
    });
    if (inline) {
      this.inlineReceivers.set(id, { receiver, ui, peer });
      this.inlineByUi.set(ui, id);
      try {
        const result = await receiver.start(ref);
        if (delivery === "data") {
          this.inlineReceivers.delete(id);
          if (this.inlineByUi.get(ui) === id) this.inlineByUi.delete(ui);
        }
        return result;
      } catch (e) {
        this.inlineReceivers.delete(id);
        if (this.inlineByUi.get(ui) === id) this.inlineByUi.delete(ui);
        throw e;
      }
    }
    this.viewer = { ui, receiver }; return receiver.start(ref);
  }
}
