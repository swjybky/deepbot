import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { PreviewReleasedError, validFileInspectResult, type FileInspectResult, type PreviewPacket, type PreviewParentSource, type PreviewRef, type PreviewSource, type ViewedFile } from "../preview.ts";
import { PreviewCache } from "../runtime/preview-cache.ts";
import type { PreviewReader } from "../runtime/preview-source.ts";
import { PreviewOwner } from "./preview-owner.ts";
import { PreviewReceiver } from "./preview-receiver.ts";
import type { RelayClient } from "./relay-client.ts";
import { ownerId } from "./peer-directory.ts";

type Hooks = {
  host: string;
  dataDir: string;
  relay(): RelayClient | undefined;
  online(peer: string): boolean;
  visible(ref: PreviewRef): boolean;
  open(ref: PreviewRef, active: () => boolean, local: boolean): Promise<PreviewReader>;
  inspect(ref: PreviewRef, active: () => boolean, local: boolean): Promise<FileInspectResult>;
};
type GuestPreview = {
  authorized: () => boolean;
  open(ref: PreviewRef, active: () => boolean): Promise<PreviewReader>;
  inspect(ref: PreviewRef, active: () => boolean): Promise<FileInspectResult>;
};
const MAX_INLINE_RECEIVERS = 64;
const MAX_DOWNLOAD_RECEIVERS = 8;
const INSPECT_TIMEOUT_MS = 18_000;
const PRE_RELEASED_TTL_MS = 30_000;
const MAX_PRE_RELEASED = 512;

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
  private h: Hooks;
  private cache: PreviewCache;
  private owner = new PreviewOwner();
  readonly capable = new Set<string>();
  readonly downloadCapable = new Set<string>();
  private viewer?: { receiver: PreviewReceiver; ui: string };
  private inlineReceivers = new Map<string, { receiver: PreviewReceiver; ui: string; peer: string }>();
  private inlineByUi = new Map<string, string>();
  private downloadReceivers = new Map<string, { receiver: PreviewReceiver; ui: string; peer: string }>();
  private downloadByUi = new Map<string, string>();
  private pendingInspects = new Map<string, { peer: string; resolve: (info: FileInspectResult) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private preReleased = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(h: Hooks) { this.h = h; this.cache = new PreviewCache(h.dataDir); }

  private rememberPreReleased(ui: string) {
    const existing = this.preReleased.get(ui);
    if (existing) clearTimeout(existing);
    else if (this.preReleased.size >= MAX_PRE_RELEASED) {
      const oldest = this.preReleased.entries().next().value;
      if (oldest) {
        clearTimeout(oldest[1]);
        this.preReleased.delete(oldest[0]);
      }
    }
    const timer = setTimeout(() => {
      if (this.preReleased.get(ui) === timer) this.preReleased.delete(ui);
    }, PRE_RELEASED_TTL_MS);
    timer.unref?.();
    this.preReleased.set(ui, timer);
  }

  consumePreReleased(ui: string): boolean {
    const timer = this.preReleased.get(ui);
    if (!timer) return false;
    clearTimeout(timer);
    this.preReleased.delete(ui);
    return true;
  }

  clear() {
    this.viewer?.receiver.close("预览连接已结束"); delete this.viewer;
    for (const entry of [...this.inlineReceivers.values()]) entry.receiver.close("预览连接已结束");
    this.inlineReceivers.clear(); this.inlineByUi.clear();
    for (const entry of [...this.downloadReceivers.values()]) entry.receiver.close("下载连接已结束");
    this.downloadReceivers.clear(); this.downloadByUi.clear();
    for (const [id, pending] of this.pendingInspects) {
      clearTimeout(pending.timer);
      this.pendingInspects.delete(id);
      pending.reject(new Error("预览连接已结束"));
    }
    for (const timer of this.preReleased.values()) clearTimeout(timer);
    this.preReleased.clear();
    this.owner.clear(); this.capable.clear(); this.downloadCapable.clear();
  }

  revoke(peer: string) {
    this.capable.delete(peer);
    this.downloadCapable.delete(peer);
    this.owner.clearPeer(peer);
    if (this.viewer?.receiver.peer === peer) {
      this.viewer.receiver.close("共享查看授权已结束");
      delete this.viewer;
    }
    for (const [streamId, entry] of [...this.inlineReceivers.entries()]) {
      if (entry.peer !== peer) continue;
      this.inlineReceivers.delete(streamId);
      if (this.inlineByUi.get(entry.ui) === streamId) this.inlineByUi.delete(entry.ui);
      entry.receiver.close("共享查看授权已结束");
    }
    for (const [streamId, entry] of [...this.downloadReceivers.entries()]) {
      if (entry.peer !== peer) continue;
      this.downloadReceivers.delete(streamId);
      if (this.downloadByUi.get(entry.ui) === streamId) this.downloadByUi.delete(entry.ui);
      entry.receiver.close("共享查看授权已结束");
    }
    for (const [id, pending] of this.pendingInspects) {
      if (pending.peer !== peer) continue;
      clearTimeout(pending.timer);
      this.pendingInspects.delete(id);
      pending.reject(new Error("共享查看授权已结束"));
    }
  }

  private releaseActive(ui: string): boolean {
    let released = false;
    if (this.viewer?.ui === ui) {
      this.viewer.receiver.close(new PreviewReleasedError());
      delete this.viewer;
      released = true;
    }
    const streamId = this.inlineByUi.get(ui);
    if (streamId) {
      this.inlineByUi.delete(ui);
      const entry = this.inlineReceivers.get(streamId);
      if (entry) {
        this.inlineReceivers.delete(streamId);
        entry.receiver.close(new PreviewReleasedError());
        released = true;
      }
    }
    return released;
  }

  release(ui: string) {
    if (!this.releaseActive(ui)) this.rememberPreReleased(ui);
  }

  cancelDownload(ui: string) {
    const streamId = this.downloadByUi.get(ui);
    if (!streamId) return;
    this.downloadByUi.delete(ui);
    const entry = this.downloadReceivers.get(streamId);
    if (entry) {
      this.downloadReceivers.delete(streamId);
      entry.receiver.close("下载已取消");
    }
  }

  directory() {
    for (const peer of this.capable) if (!this.h.online(peer)) this.capable.delete(peer);
    for (const peer of this.downloadCapable) if (!this.h.online(peer)) this.downloadCapable.delete(peer);
    const r = this.viewer?.receiver;
    if (r && r.peer !== this.h.host && !this.h.online(r.peer)) r.close("归属电脑离线");
    for (const [streamId, entry] of [...this.inlineReceivers.entries()]) {
      if (!entry.receiver.isReady && entry.peer !== this.h.host && !this.h.online(entry.peer)) {
        this.inlineReceivers.delete(streamId);
        if (this.inlineByUi.get(entry.ui) === streamId) this.inlineByUi.delete(entry.ui);
        entry.receiver.close("归属电脑离线");
      }
    }
    for (const [streamId, entry] of [...this.downloadReceivers.entries()]) {
      if (!entry.receiver.isReady && entry.peer !== this.h.host && !this.h.online(entry.peer)) {
        this.downloadReceivers.delete(streamId);
        if (this.downloadByUi.get(entry.ui) === streamId) this.downloadByUi.delete(entry.ui);
        entry.receiver.close("归属电脑离线");
      }
    }
    for (const [id, pending] of this.pendingInspects) {
      if (pending.peer !== this.h.host && !this.h.online(pending.peer)) {
        clearTimeout(pending.timer);
        this.pendingInspects.delete(id);
        pending.reject(new Error("归属电脑离线"));
      }
    }
  }

  private routeReply(peer: string, p: PreviewPacket) {
    if (p.kind === "preview.inspect.res") {
      const pending = this.pendingInspects.get(p.requestId);
      if (!pending || pending.peer !== peer) return;
      clearTimeout(pending.timer);
      this.pendingInspects.delete(p.requestId);
      if (p.error) pending.reject(new Error(p.error));
      else if (!validFileInspectResult(p.info)) pending.reject(new Error("归属电脑返回了无效的文件信息"));
      else pending.resolve(p.info);
      return;
    }
    if (p.kind === "preview.error") {
      const pending = this.pendingInspects.get(p.requestId);
      if (pending && pending.peer === peer) {
        clearTimeout(pending.timer);
        this.pendingInspects.delete(p.requestId);
        pending.reject(new Error(p.message));
        return;
      }
    }
    if (this.viewer?.receiver.id === p.requestId) { void this.viewer.receiver.control(peer, p); return; }
    const inline = this.inlineReceivers.get(p.requestId);
    if (inline) { void inline.receiver.control(peer, p); return; }
    const download = this.downloadReceivers.get(p.requestId);
    if (download) void download.receiver.control(peer, p);
  }

  receive(peer: string, p: PreviewPacket, guest?: GuestPreview) {
    const h = this.h, relay = h.relay(), local = peer === h.host;
    const authorized = () => local || (!!relay && relay === h.relay() && h.online(peer) && (!guest || guest.authorized()));
    if (!authorized()) return;
    if (p.kind === "preview.req" || p.kind === "preview.credit" || p.kind === "preview.ping" || p.kind === "preview.cancel" || p.kind === "preview.inspect.req") {
      this.owner.control(peer, p, {
        authorized,
        open: (ref, active) => guest ? guest.open(ref, active) : h.open(ref, active, local),
        inspect: (ref, active) => guest ? guest.inspect(ref, active) : h.inspect(ref, active, local),
        send: reply => local ? this.routeReply(peer, reply) : relay!.sendControlPacket(peer, reply, reply.requestId),
        chunk: async (id, index, total, bytes, active) => {
          if (local) this.chunk(peer, id, index, total, bytes);
          else await relay!.sendPreviewChunk(peer, id, index, total, bytes, active);
        },
      });
    } else this.routeReply(peer, p);
  }

  chunk(peer: string, id: string, index: number, total: number, bytes: Buffer) {
    if (peer !== this.h.host && !this.h.online(peer)) return;
    if (this.viewer?.receiver.id === id) { this.viewer.receiver.chunk(peer, id, index, total, bytes); return; }
    const inline = this.inlineReceivers.get(id);
    if (inline) { inline.receiver.chunk(peer, id, index, total, bytes); return; }
    this.downloadReceivers.get(id)?.receiver.chunk(peer, id, index, total, bytes);
  }

  private prepareRef(input: PreviewRef, forDownload: boolean): { peer: string; local: boolean; relay: RelayClient | undefined; shareHostId: string | undefined; ref: PreviewRef } {
    const h = this.h, peer = input.ownerHostId, local = peer === h.host, relay = h.relay();
    if (!local && (!relay || !h.online(peer))) throw new Error("归属电脑离线");
    if (!local && !(forDownload ? this.downloadCapable.has(peer) : this.capable.has(peer))) {
      throw new Error(forDownload ? "请更新归属电脑以支持文件下载" : "请更新归属电脑以预览文件");
    }
    if (!local && !h.visible(input)) throw new Error("Bot 归属或查看授权已变化");
    const shareHostId = relay?.shareHostId(peer);
    const ref: PreviewRef = local
      ? input
      : { ...input, ownerHostId: shareHostId ?? peer, botId: ownerId(peer, input.botId), source: remapPreviewSource(peer, input.source) };
    return { peer, local, relay, shareHostId, ref };
  }

  async inspect(input: PreviewRef): Promise<FileInspectResult> {
    const { peer, local, relay, ref } = this.prepareRef(input, true);
    if (local) return this.h.inspect(input, () => true, true);
    const id = randomUUID();
    return new Promise<FileInspectResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInspects.delete(id);
        reject(new Error("获取文件信息超时，请重试"));
      }, INSPECT_TIMEOUT_MS);
      this.pendingInspects.set(id, { peer, resolve, reject, timer });
      try {
        if (this.h.relay() !== relay || !this.h.online(peer)) throw new Error("设备查看授权已变化");
        relay!.sendControlPacket(peer, { kind: "preview.inspect.req", requestId: id, ref }, id);
      } catch (err) {
        clearTimeout(timer);
        this.pendingInspects.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async download(
    ui: string,
    input: PreviewRef,
    destinationPath: string,
    progress: (bytes: number, total: number) => void,
  ): Promise<ViewedFile> {
    if (!destinationPath || destinationPath.includes("\0") || !isAbsolute(destinationPath)) {
      throw new Error("保存路径无效");
    }
    const { peer, local, relay, ref } = this.prepareRef(input, true);
    if (this.downloadByUi.has(ui)) this.cancelDownload(ui);
    if (this.downloadReceivers.size >= MAX_DOWNLOAD_RECEIVERS) {
      throw new Error("同时下载的文件过多，请稍后重试");
    }
    let lastProgress = 0;
    const id = randomUUID();
    const downloadRef: PreviewRef = { ...ref, mode: "download" };
    const receiver = new PreviewReceiver(peer, id, {
      oneShot: true,
      sink: m => this.cache.beginFileTarget(m, destinationPath),
      invalidated: () => {},
      progress: (n, total) => { if (!n || n === total || Date.now() - lastProgress >= 100) { lastProgress = Date.now(); progress(n, total); } },
      send: async (_, p) => {
        if (local) { this.receive(peer, p); return; }
        if (p.kind === "preview.req") { await relay!.ensureBulkConnected(); if (receiver.closed) return; }
        if (this.h.relay() !== relay || !this.h.online(peer)) throw new Error("设备查看授权已变化");
        relay!.sendControlPacket(peer, p, p.requestId);
      },
    });
    this.downloadReceivers.set(id, { receiver, ui, peer });
    this.downloadByUi.set(ui, id);
    try {
      return await receiver.start(downloadRef);
    } finally {
      this.downloadReceivers.delete(id);
      if (this.downloadByUi.get(ui) === id) this.downloadByUi.delete(ui);
      receiver.close();
    }
  }

  async resolve(ui: string, input: PreviewRef, progress: (bytes: number, total: number) => void, invalidated: (message: string) => void, delivery: "file" | "data" = "file") {
    if (this.consumePreReleased(ui)) throw new PreviewReleasedError();
    if (input.mode === "download") throw new Error("预览模式不支持下载参数");
    const { peer, local, relay, shareHostId, ref } = this.prepareRef(input, false);
    if (shareHostId) delivery = "data";
    const inline = isInlineSource(input.source);
    if (inline) {
      this.releaseActive(ui);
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
      this.viewer?.receiver.close(new PreviewReleasedError());
    }
    let lastProgress = 0;
    const id = randomUUID();
    const receiver = new PreviewReceiver(peer, id, {
      oneShot: inline,
      localFileLink: local && ref.source.kind === "messageLink",
      sink: m => shareHostId && m.kind !== "video" ? this.cache.beginMemory(m) : this.cache.begin(m, delivery),
      invalidated,
      progress: (n, total) => { if (!n || n === total || Date.now() - lastProgress >= 100) { lastProgress = Date.now(); progress(n, total); } },
      send: async (_, p) => {
        if (local) { this.receive(peer, p); return; }
        if (p.kind === "preview.req") { await relay!.ensureBulkConnected(); if (receiver.closed) return; }
        if (this.h.relay() !== relay || !this.h.online(peer)) throw new Error("设备查看授权已变化");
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
