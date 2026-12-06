import { CONTROL_FRAME_BYTES, ControlChunks, ReplayGuard, chunkAttachmentPacket, controlFrame, grantPeer, splitControl } from "../../../packages/agent/src/multihost/control-wire.ts";
import { isLoopbackHost, relayEndpoint, type CoordinatorPost } from "../../../packages/agent/src/multihost/device-session.ts";
import type { BotLeaseInfo, ControlPacket, DeviceDirectoryEntry, RelayShareDirectory } from "../../../packages/agent/src/multihost/types.ts";
import { isAttachmentSend, type ShareGrant } from "../../../packages/agent/src/protocol.ts";
import { validFileInspectResult, type FileInspectResult, type PreviewRef, type PreviewUpdate, type ViewedFile } from "../../../packages/agent/src/preview.ts";
import { PreviewReceiver, type PreviewSinkFactory } from "../../../packages/agent/src/multihost/preview-receiver.ts";
import { ImageRelay } from "./image-relay.ts";
import { open, seal, type RelayPeer, type Session } from "./crypto.ts";
import { LOOPBACK_PROBE_MS, RECONNECT_BASE_MS, RECONNECT_CAP_MS, REMOTE_PROBE_MS } from "./sync-config.ts";

class CoordinatorError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export function coordinatorPost(origin: string): CoordinatorPost {
  return async (path, body, token) => {
    let response: Response;
    try {
      response = await fetch(new URL(path, origin).toString(), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
    } catch { throw new Error("连接失败，请检查协调服务地址和网络"); }
    let result;
    try { result = await response.json(); } catch { throw new Error("协调服务返回了无效响应，请检查地址"); }
    if (!response.ok || !result.ok) throw new CoordinatorError(result.code, result.message || "协调服务请求失败");
    return result;
  };
}

export type ReceivedShare = RelayShareDirectory["received"][number];
type ShareEndpoint = RelayPeer & { grantId: string; ownerEpoch: number };
type Handlers = {
  directory: (devices: DeviceDirectoryEntry[], leases: BotLeaseInfo[]) => void;
  shares: (received: ReceivedShare[]) => void;
  shareRevoked: (grant: ShareGrant) => void;
  packet: (peer: string, packet: ControlPacket) => void;
  disconnected: (message: string) => void;
  revoked: () => void;
};
type Waiter = { peer: string; resolve: (packet: ControlPacket) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

export class DeviceRelay {
  readonly images: ImageRelay;
  private readonly session: Session;
  private readonly handlers: Handlers;
  private readonly replay = new ReplayGuard();
  private readonly chunks = new ControlChunks();
  private readonly peers = new Map<string, DeviceDirectoryEntry>();
  private shares = new Map<string, ShareEndpoint>();
  private readonly waiters = new Map<string, Waiter>();
  private socket?: WebSocket;
  private mainPreview?: PreviewReceiver;
  private generation = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private delay = RECONNECT_BASE_MS;
  private probeSerial = 0;
  private pendingProbe?: { ts: number; result: Promise<boolean>; finish: (alive: boolean) => void };
  private active = false;
  private outbound: Promise<void> = Promise.resolve();

  constructor(session: Session, handlers: Handlers) {
    this.session = session; this.handlers = handlers;
    this.images = new ImageRelay(session, id => this.peer(id), (host, packet) => this.send(host, packet), async () => {
      const ws = await this.socketFor("bulk", this.generation);
      return new Promise<WebSocket>((resolve, reject) => {
        const timer = setTimeout(() => { ws.close(); reject(new Error("数据通道连接超时")); }, 10000);
        ws.onopen = () => { clearTimeout(timer); resolve(ws); };
        ws.onerror = ws.onclose = () => { clearTimeout(timer); reject(new Error("数据通道未连接")); };
      });
    });
  }

  private peer(id: string): RelayPeer | undefined {
    return id.startsWith("share:") ? this.shares.get(id) : this.peers.get(id);
  }

  private updateShares(received: ReceivedShare[]) {
    const next = new Map<string, ShareEndpoint>();
    const valid = received.filter(entry => {
      const grant = entry?.grant, home = entry?.home;
      if (grant?.guestAccountId !== this.session.credentials.accountId || grant.scope !== "chat" ||
        grant.revokedAt !== undefined || typeof grant.grantId !== "string" ||
        typeof grant.ownerAccountId !== "string" || entry.card?.botId !== grant.botId ||
        !home || !Number.isSafeInteger(home.ownerEpoch) || typeof home.hostId !== "string" ||
        typeof home.boxPubKey !== "string" || typeof home.signPubKey !== "string") return false;
      const id = grantPeer(grant.grantId), old = this.shares.get(id);
      const sameHome = old?.accountId === grant.ownerAccountId && old.hostId === home.hostId &&
        old.boxPubKey === home.boxPubKey && old.signPubKey === home.signPubKey;
      if (old && (home.ownerEpoch < old.ownerEpoch || home.ownerEpoch === old.ownerEpoch && !sameHome)) return false;
      const endpoint = sameHome && old.ownerEpoch === home.ownerEpoch && old.online === home.online
        ? old : { ...home, accountId: grant.ownerAccountId, grantId: grant.grantId };
      next.set(id, endpoint);
      return true;
    });
    const previous = this.shares;
    this.shares = next;
    this.prunePeerIO(id => !previous.has(id) || previous.get(id) === next.get(id));
    this.handlers.shares(valid);
  }

  private prunePeerIO(keep = (_id: string) => true) {
    const online = (id: string) => this.peer(id)?.online === true && keep(id);
    this.chunks.retain(online);
    this.images.retain(online);
    for (const [id, waiter] of this.waiters) if (!online(waiter.peer)) this.fail(id, "归属电脑不可用");
  }

  private async socketFor(lane: "control" | "bulk", generation: number) {
    const c = this.session.credentials;
    const url = await relayEndpoint(c, lane, coordinatorPost(c.coordinatorUrl), 1);
    if (!this.active || this.generation !== generation) throw new Error("连接已变更");
    return new WebSocket(url);
  }

  start() {
    if (this.active) return;
    this.active = true;
    void this.connect(++this.generation);
  }
  resetBackoff() {
    this.delay = RECONNECT_BASE_MS;
    if (this.active && this.retry !== undefined) {
      clearTimeout(this.retry);
      this.retry = undefined;
      void this.connect(this.generation);
    }
  }
  probe(): Promise<boolean> {
    if (this.pendingProbe) return this.pendingProbe.result;
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve(false);
    // Negative timestamps don't collide with periodic heartbeats. The relay echoes the value.
    const ts = --this.probeSerial;
    const wait = isLoopbackHost(new URL(this.session.credentials.coordinatorUrl).hostname) ? LOOPBACK_PROBE_MS : REMOTE_PROBE_MS;
    let resolve!: (alive: boolean) => void;
    const result = new Promise<boolean>(done => { resolve = done; });
    const timeout = setTimeout(() => {
      this.pendingProbe?.finish(false);
      if (ws === this.socket) ws.close();
    }, wait);
    this.pendingProbe = { ts, result, finish: alive => {
      clearTimeout(timeout);
      this.pendingProbe = undefined;
      resolve(alive);
    } };
    try { ws.send(JSON.stringify({ type: "ping", ts })); }
    catch { this.pendingProbe.finish(false); if (ws === this.socket) ws.close(); }
    return result;
  }
  stop() {
    this.active = false;
    ++this.generation;
    clearTimeout(this.retry);
    this.retry = undefined;
    const ws = this.socket;
    this.socket = undefined;
    ws?.close();
    this.reset("连接已断开");
  }
  private reset(message: string) {
    clearInterval(this.heartbeat);
    this.pendingProbe?.finish(false);
    this.peers.clear();
    this.shares.clear();
    this.mainPreview = undefined;
    this.images.close();
    this.chunks.clear();
    this.outbound = Promise.resolve();
    for (const [id] of this.waiters) this.fail(id, message);
    this.handlers.disconnected(message);
  }
  private async connect(generation: number) {
    const current = () => generation === this.generation && this.active;
    const reconnect = (message: string) => {
      if (!current()) return;
      const next = ++this.generation;
      this.socket = undefined;
      this.reset(message);
      this.retry = setTimeout(() => { this.retry = undefined; void this.connect(next); }, this.delay);
      this.delay = Math.min(RECONNECT_CAP_MS, this.delay * 2);
    };
    const revoke = () => { if (current()) { this.stop(); this.handlers.revoked(); } };
    try {
      const ws = await this.socketFor("control", generation);
      if (!current()) { ws.close(); return; }
      this.socket = ws;
      let incoming = Promise.resolve(), lastSeen = Date.now();
      const deadline = setTimeout(() => { if (current() && ws.readyState !== WebSocket.OPEN) ws.close(); }, 10000);
      ws.onopen = () => {
        clearTimeout(deadline);
        if (!current()) return;
        this.delay = RECONNECT_BASE_MS;
        this.heartbeat = setInterval(() => {
          if (!this.pendingProbe && Date.now() - lastSeen > 45_000) ws.close();
          else if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        }, 15000);
      };
      ws.onclose = e => {
        clearTimeout(deadline);
        if (e.code === 4401) revoke();
        else reconnect("中继连接已断开，正在重连");
      };
      ws.onerror = () => { clearTimeout(deadline); reconnect("无法连接中继，正在重连"); ws.close(); };
      ws.onmessage = e => {
        if (!current() || typeof e.data !== "string") return;
        lastSeen = Date.now();
        const raw = e.data;
        // Bypass the serialized decrypt queue for lightweight heartbeat/probe pongs.
        if (raw.length < 128 && raw.includes('"type":"pong"')) {
          try {
            const frame = JSON.parse(raw);
            if (frame?.type === "pong") {
              if (this.pendingProbe?.ts === frame.ts) this.pendingProbe?.finish(true);
              return;
            }
          } catch {}
        }
        // Decrypt in arrival order so chunks and pushed chat events keep their wire order.
        incoming = incoming.then(async () => { if (current()) await this.receive(raw, current); }).catch(() => {});
      };
    } catch (e) {
      if (e instanceof CoordinatorError && ["TOKEN_REVOKED", "INVALID_TOKEN", "UNAUTHORIZED"].includes(e.code)) revoke();
      else reconnect(e instanceof Error ? e.message : "正在重连协调服务");
    }
  }

  private async receive(raw: string, current: () => boolean) {
    const frame = JSON.parse(raw);
    if (frame.type === "pong") {
      if (this.pendingProbe?.ts === frame.ts) this.pendingProbe?.finish(true);
      return;
    }
    const c = this.session.credentials;
    if (frame.type === "directory.state" && Array.isArray(frame.devices) && Array.isArray(frame.leases)) {
      this.peers.clear();
      for (const d of frame.devices as DeviceDirectoryEntry[]) {
        if (d.accountId === c.accountId && d.hostId !== c.hostId && d.revokedAt === undefined) this.peers.set(d.hostId, d);
      }
      this.prunePeerIO();
      this.handlers.directory([...this.peers.values()], frame.leases);
      return;
    }
    if (frame.type === "share.directory" && Array.isArray(frame.received)) {
      this.updateShares(frame.received);
      return;
    }
    if (frame.type === "share.revoked") {
      const grant = frame.grant as ShareGrant | undefined;
      if (grant?.guestAccountId !== c.accountId || typeof grant.grantId !== "string") return;
      this.shares.delete(grantPeer(grant.grantId));
      this.prunePeerIO();
      this.handlers.shareRevoked(grant);
      return;
    }
    if (frame.type === "relay.error") {
      this.fail(frame.requestId, frame.message || "目标电脑不可用");
      if (typeof frame.requestId === "string") {
        const view = this.images.previews.get(frame.requestId);
        if (view) {
          this.images.previews.delete(view.id);
          if (this.mainPreview === view) this.mainPreview = undefined;
          view.close(frame.message || "目标电脑不可用");
        }
      }
      return;
    }
    if (frame.type !== "relay" || frame.toHostId !== c.hostId || typeof frame.fromHostId !== "string") return;
    const id = typeof frame.grantId === "string" ? grantPeer(frame.grantId) : frame.fromHostId;
    const peer = this.peer(id);
    if (!peer?.online || peer.hostId !== frame.fromHostId || peer.grantId !== frame.grantId ||
      (peer.grantId ? frame.fromAccountId !== peer.accountId : frame.fromAccountId !== undefined)) return;
    let packet = await open(this.session, peer, frame.envelope, this.replay);
    if (!current()) return;
    if (packet.kind === "control.chunk") {
      const complete = this.chunks.receive(id, packet);
      if (!complete) return;
      packet = complete;
    }
    if (packet.kind === "directory.sync.req" || packet.kind === "snapshot.sync.req") {
      if (!peer.grantId) void this.send(id, { kind: "directory.page", requestId: packet.requestId, label: this.session.identity.label, seq: 0, bots: [], previewVersion: 1 }).catch(() => {});
      return;
    }
    if (packet.kind === "preview.meta" || packet.kind === "preview.done" || packet.kind === "preview.error" || packet.kind === "preview.lease") {
      const receiver = this.images.previews.get(packet.requestId);
      if (receiver) await receiver.control(id, packet);
      return;
    }
    if (packet.kind === "image.meta" || packet.kind === "image.err") { this.images.control(id, packet); return; }
    if (packet.kind === "event.push") {
      if (packet.fromHostId !== peer.hostId) return;
      packet = { ...packet, fromHostId: id };
    }
    this.handlers.packet(id, packet);
    if (packet.kind !== "directory.page" && packet.kind !== "share.directory.res" && packet.kind !== "directory.unchanged" &&
      packet.kind !== "snapshot.sync.res" && packet.kind !== "command.res" && packet.kind !== "panel.res" &&
      packet.kind !== "preview.inspect.res") return;
    const waiter = this.waiters.get(packet.requestId);
    if (waiter && waiter.peer === id) {
      clearTimeout(waiter.timer);
      this.waiters.delete(packet.requestId);
      waiter.resolve(packet);
    }
  }

  send(host: string, packet: ControlPacket): Promise<void> {
    const ws = this.socket, peer = this.peer(host);
    if (!ws || ws.readyState !== WebSocket.OPEN || !peer?.online) return Promise.reject(new Error("归属电脑离线"));
    const write = async (p: ControlPacket) => {
      const envelope = await seal(this.session, peer, p);
      const frame = controlFrame(envelope, "requestId" in p ? p.requestId : undefined);
      if (new TextEncoder().encode(frame).length > CONTROL_FRAME_BYTES) return false;
      const deadline = Date.now() + 15000;
      while (ws === this.socket && ws.readyState === WebSocket.OPEN && ws.bufferedAmount > 4 * CONTROL_FRAME_BYTES) {
        if (Date.now() >= deadline) throw new Error("发送附件超时");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const current = this.peer(host);
      if (ws !== this.socket || ws.readyState !== WebSocket.OPEN || !current?.online ||
        (peer.grantId && current !== peer)) throw new Error("归属电脑不可用");
      ws.send(frame);
      return true;
    };
    const result = this.outbound.then(async () => {
      if (!chunkAttachmentPacket(packet) && await write(packet)) return;
      for (const chunk of splitControl(packet)) {
        if (!await write(chunk)) throw new Error("附件分块超过中继上限");
      }
    });
    this.outbound = result.catch(() => {});
    return result;
  }
  async inspectFile(ref: PreviewRef): Promise<FileInspectResult> {
    const ws = this.socket, peer = this.peer(ref.ownerHostId);
    if (!ws || ws.readyState !== WebSocket.OPEN || !peer?.online) throw new Error("归属电脑离线");
    const share = this.shares.get(ref.ownerHostId);
    const wireRef = share ? { ...ref, ownerHostId: share.hostId } : ref;
    const res = await this.request(ref.ownerHostId, { kind: "preview.inspect.req", requestId: crypto.randomUUID(), ref: wireRef });
    if (res.kind !== "preview.inspect.res") {
      throw new Error(res.kind === "command.res" && res.error ? res.error : "归属电脑未返回文件信息");
    }
    if (res.error) throw new Error(res.error);
    if (!validFileInspectResult(res.info)) throw new Error("归属电脑返回了无效的文件信息");
    return res.info;
  }
  downloadFile(
    ref: PreviewRef,
    sink: PreviewSinkFactory,
    onProgress: (received: number, total: number) => void,
  ): { promise: Promise<ViewedFile>; cancel: () => void } {
    const ws = this.socket, peer = this.peer(ref.ownerHostId);
    if (!ws || ws.readyState !== WebSocket.OPEN || !peer?.online) {
      return { promise: Promise.reject(new Error("归属电脑离线")), cancel: () => {} };
    }
    let stopped = false;
    const reader = new PreviewReceiver(ref.ownerHostId, crypto.randomUUID(), {
      oneShot: true,
      sink,
      progress: (received, total) => {
        if (!stopped) onProgress(received, total);
      },
      invalidated: () => {
        this.images.previews.delete(reader.id);
      },
      send: async (targetPeer, p) => {
        if (p.kind === "preview.req") {
          await this.images.ensureLane();
          if (reader.closed) return;
        }
        await this.send(targetPeer, p);
      },
    });
    this.images.previews.set(reader.id, reader);
    const share = this.shares.get(ref.ownerHostId);
    const wireRef: PreviewRef = { ...(share ? { ...ref, ownerHostId: share.hostId } : ref), mode: "download" };
    const promise = reader.start(wireRef).finally(() => {
      this.images.previews.delete(reader.id);
    });
    return {
      promise,
      cancel: () => {
        if (stopped || reader.isReady) return;
        stopped = true;
        this.images.previews.delete(reader.id);
        reader.close("已取消下载");
      },
    };
  }
  viewFile(ref: PreviewRef, sink: PreviewSinkFactory, update: PreviewUpdate) {
    const inline = ref.source.kind === "markdownImage" || ref.source.kind === "messageImage";
    if (!inline) {
      const prev = this.mainPreview;
      if (prev) {
        this.images.previews.delete(prev.id);
        this.mainPreview = undefined;
        prev.close();
      }
    }
    let stopped = false;
    const reader = new PreviewReceiver(ref.ownerHostId, crypto.randomUUID(), {
      oneShot: inline,
      sink,
      progress: (received, total) => {
        if (!stopped) update({ status: "loading", received, total });
      },
      invalidated: message => {
        this.images.previews.delete(reader.id);
        if (this.mainPreview === reader) this.mainPreview = undefined;
        if (!stopped) update({ status: "error", message });
      },
      send: async (peer, p) => {
        if (p.kind === "preview.req") {
          await this.images.ensureLane();
          if (reader.closed) return;
        }
        await this.send(peer, p);
      },
    });
    this.images.previews.set(reader.id, reader);
    if (!inline) this.mainPreview = reader;
    const share = this.shares.get(ref.ownerHostId);
    void reader.start(share ? { ...ref, ownerHostId: share.hostId } : ref).then(
      file => {
        if (inline) this.images.previews.delete(reader.id);
        if (!stopped && !reader.closed) update({ status: "ready", file });
      },
      e => {
        this.images.previews.delete(reader.id);
        if (this.mainPreview === reader) this.mainPreview = undefined;
        if (!stopped) update({ status: "error", message: e instanceof Error ? e.message : "文件读取失败" });
      },
    );
    return () => {
      stopped = true;
      reader.close();
      this.images.previews.delete(reader.id);
      if (this.mainPreview === reader) this.mainPreview = undefined;
    };
  }
  private fail(id: string, message: string) {
    const waiter = this.waiters.get(id);
    if (!waiter) return;
    this.waiters.delete(id);
    clearTimeout(waiter.timer);
    waiter.reject(new Error(message));
  }
  request(host: string, packet: ControlPacket & { requestId: string }): Promise<ControlPacket> {
    return new Promise((resolve, reject) => {
      const id = packet.requestId;
      const attachmentSend = packet.kind === "command.fwd" && isAttachmentSend(packet.command.type);
      const timer = setTimeout(() => this.fail(id, "归属电脑响应超时"), attachmentSend ? 75000 : 18000);
      this.waiters.set(id, { peer: host, resolve, reject, timer });
      void this.send(host, packet).catch(e => this.fail(id, String(e.message || e)));
    });
  }
}
