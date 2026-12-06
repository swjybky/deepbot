import { createHash } from "node:crypto";
import { PREVIEW_CHUNK, PREVIEW_OPEN_IN_SYSTEM, PREVIEW_WINDOW, previewChunks, SystemPreviewRequired, type FileInspectResult, type PreviewPacket, type PreviewRef } from "../preview.ts";
import type { PreviewReader } from "../runtime/preview-source.ts";
import { previewRef } from "../wire.ts";

type Hooks = {
  open(ref: PreviewRef, active: () => boolean): Promise<PreviewReader>;
  inspect?(ref: PreviewRef, active: () => boolean): Promise<FileInspectResult>;
  send(p: PreviewPacket): void;
  chunk(id: string, index: number, total: number, bytes: Buffer, active: () => boolean): Promise<void>;
  authorized(): boolean;
};
const MAX_SESSIONS_PER_PEER = 32;
type OwnerSession = { id: string; credit(next: number): void; stop(): void; ping(): void };

function formatOwnerError(e: unknown): string {
  return e instanceof Error
    ? (("code" in e && typeof e.code === "string") ? "文件不可读或已移动" : e.message.slice(0, 240))
    : "文件不可读";
}

/** Owner retains one checked fd per active stream; every credit window and every heartbeat rechecks current policy/version. */
export class PreviewOwner {
  private sessions = new Map<string, Map<string, OwnerSession>>();
  control(peer: string, p: PreviewPacket, hooks: Hooks) {
    if (typeof p.requestId !== "string" || !/^[a-zA-Z0-9_-]{8,160}$/.test(p.requestId)) return;
    if (p.kind === "preview.inspect.req") {
      if (!hooks.authorized()) return;
      if (!previewRef(p.ref)) {
        try { hooks.send({ kind: "preview.inspect.res", requestId: p.requestId, error: "文件识别请求无效，请更新对端应用" }); } catch { /* peer already disconnected */ }
        return;
      }
      if (!hooks.inspect) {
        try { hooks.send({ kind: "preview.inspect.res", requestId: p.requestId, error: "当前主机不支持文件识别" }); } catch { /* peer already disconnected */ }
        return;
      }
      void hooks.inspect(p.ref, hooks.authorized).then(
        info => {
          if (!hooks.authorized()) return;
          try { hooks.send({ kind: "preview.inspect.res", requestId: p.requestId, info }); } catch { /* peer already disconnected */ }
        },
        e => {
          if (!hooks.authorized()) return;
          try { hooks.send({ kind: "preview.inspect.res", requestId: p.requestId, error: formatOwnerError(e) }); } catch { /* peer already disconnected */ }
        },
      );
      return;
    }
    const peerMap = this.sessions.get(peer);
    if (p.kind === "preview.req") {
      if (!hooks.authorized()) return;
      if (!previewRef(p.ref)) {
        try { hooks.send({ kind: "preview.error", requestId: p.requestId, message: "预览请求无效，请更新对端应用" }); } catch { /* peer already disconnected */ }
        return;
      }
      if (peerMap?.has(p.requestId)) return;
      if (peerMap && peerMap.size >= MAX_SESSIONS_PER_PEER) {
        try { hooks.send({ kind: "preview.error", requestId: p.requestId, message: "同时读取的文件过多，请稍后重试" }); } catch { /* peer already disconnected */ }
        return;
      }
      this.serve(peer, p, hooks); return;
    }
    const existing = peerMap?.get(p.requestId);
    if (!existing) return;
    if (p.kind === "preview.cancel") existing.stop();
    if (p.kind === "preview.credit") existing.credit(p.next);
    if (p.kind === "preview.ping") existing.ping();
  }
  clear() {
    for (const peer of this.sessions.keys()) this.clearPeer(peer);
  }
  clearPeer(peer: string) {
    for (const session of this.sessions.get(peer)?.values() ?? []) session.stop();
  }
  private serve(peer: string, p: Extract<PreviewPacket, { kind: "preview.req" }>, h: Hooks) {
    const id = p.requestId, started = Date.now(), downloadMode = p.ref.mode === "download";
    let closed = false, done = false, last = started, sent = 0, ack = -1, wake: (() => void) | undefined;
    let reader: PreviewReader | undefined, checking = false;
    const stop = () => {
      if (closed) return; closed = true; clearInterval(timer); wake?.();
      const peerMap = this.sessions.get(peer);
      if (peerMap?.get(id)?.id === id) {
        peerMap.delete(id);
        if (peerMap.size === 0) this.sessions.delete(peer);
      }
      void reader?.close().catch(() => {});
    };
    const fail = (e: unknown) => {
      if (closed) return;
      try {
        if (h.authorized()) {
          h.send({
            kind: "preview.error",
            requestId: id,
            message: formatOwnerError(e),
            ...(e instanceof SystemPreviewRequired ? { code: PREVIEW_OPEN_IN_SYSTEM } : {}),
          });
        }
      } catch { /* peer already disconnected */ } finally { stop(); }
    };
    const guard = () => { if (closed || !h.authorized()) throw new Error("设备查看授权已变化"); };
    const check = async () => { guard(); await reader!.check(); guard(); };
    const timer = setInterval(() => {
      const idleTimeoutMs = downloadMode && !reader ? 60_000 : 15_000;
      const totalTimeoutMs = downloadMode ? 300_000 : 180_000;
      if (!h.authorized() || Date.now() - last > idleTimeoutMs || (!done && Date.now() - started > totalTimeoutMs)) fail(new Error("预览租约已失效"));
      else if (done && !checking) {
        checking = true;
        void check().then(() => h.send({ kind: "preview.lease", requestId: id })).catch(fail).finally(() => { checking = false; });
      }
    }, 1500).unref();
    let peerMap = this.sessions.get(peer);
    if (!peerMap) { peerMap = new Map(); this.sessions.set(peer, peerMap); }
    peerMap.set(id, {
      id,
      stop,
      credit: next => {
        if (!reader || done || !Number.isInteger(next) || next !== ack + 1 || next > sent) { fail(new Error("文件接收额度无效")); return; }
        ack = next; last = Date.now(); wake?.();
      },
      ping: () => { if (done) last = Date.now(); },
    });
    const waitFor = async (test: () => boolean) => {
      while (!test()) { guard(); await new Promise<void>(resolve => { wake = resolve; }); wake = undefined; }
      guard();
    };
    void (async () => {
      const active = () => !closed && h.authorized();
      reader = await h.open(p.ref, active);
      if (closed) { await reader.close(); return; }
      last = Date.now();
      const isDownloadMeta = reader.meta.kind === "file" || reader.meta.kind === "archive";
      if (downloadMode !== isDownloadMeta) throw new Error("文件元数据与请求模式不匹配");
      await check(); h.send({ kind: "preview.meta", requestId: id, meta: reader.meta });
      await waitFor(() => ack >= 0);
      const total = previewChunks(reader.meta), hash = createHash("sha256");
      for (let n = 0; n < total; n++) {
        await waitFor(() => sent - ack < PREVIEW_WINDOW);
        if (n % PREVIEW_WINDOW === 0) await check();
        const offset = n * PREVIEW_CHUNK, bytes = await reader.read(offset, Math.min(PREVIEW_CHUNK, reader.meta.bytes - offset));
        guard(); hash.update(bytes); ++sent; await h.chunk(id, n, total, bytes, active);
      }
      await waitFor(() => ack === total); await check();
      const sha256 = hash.digest("hex");
      if (reader.expected && reader.expected !== sha256) throw new Error("交付后文件已变化，校验未通过");
      done = true; h.send({ kind: "preview.done", requestId: id, sha256 });
      if (reader.oneShot) stop();
    })().catch(fail);
  }
}
