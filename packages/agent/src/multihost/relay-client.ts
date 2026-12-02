import { randomUUID } from "node:crypto";
import { openBinaryChunk, openJsonEnvelope, ReplayGuard, sealBinaryChunk, sealJsonEnvelope } from "./crypto.ts";
import { CONTROL_FRAME_BYTES, chunkAttachmentPacket, controlFrame, ControlChunks, splitBinaryFrame, splitControl } from "./control-wire.ts";
import { relayEndpoint } from "./device-session.ts";
import { CoordinatorHttpError, coordinatorRequest } from "./http-client.ts";
import type { ShareGrant } from "../protocol.ts";
import { grantPeer, shareUnavailable } from "./share-access.ts";
import type {
  AccountCredentials,
  BotLeaseInfo,
  ControlPacket,
  DeviceDirectoryEntry,
  EncryptedEnvelope,
  HostIdentity,
  RelayShareDirectory,
  RelayShareHome,
  ShareDeviceKey,
} from "./types.ts";

const CONTROL_PING_INTERVAL_MS = 15_000;
const CONTROL_PONG_TIMEOUT_MS = CONTROL_PING_INTERVAL_MS * 3;
const CONTROL_OPEN_TIMEOUT_MS = 6_000;
const RECONNECT_MIN_DELAY_MS = 350;
const RECONNECT_MAX_DELAY_MS = 8_000;
const DEFAULT_BULK_RATE_BYTES_PER_SEC = 4 * 1024 * 1024;
const BULK_LOW_WATER_BYTES = 512 * 1024;
const BULK_CHUNK_DEFAULT_BYTES = 64 * 1024;
const DEFAULT_MAX_INFLIGHT_CHUNKS = 4;

export type RelayDirectoryUpdate = {
  devices: DeviceDirectoryEntry[];
  leases: BotLeaseInfo[];
};

export type RelayLeaseChange = {
  botId: string;
  lease: BotLeaseInfo;
};

export type RelayClientCallbacks = {
  onControlConnected?: () => void;
  onControlDisconnected?: (code: number, reason: string) => void;
  onRevoked?: () => void;
  onDirectoryState?: (update: RelayDirectoryUpdate) => void;
  onLeaseChanged?: (change: RelayLeaseChange) => void;
  onShareDirectory?: (update: RelayShareDirectory) => void;
  onShareRevoked?: (grant: ShareGrant) => void;
  onRelayError?: (requestId: string, error: CoordinatorHttpError) => void;
  onControlPacket?: (fromHostId: string, packet: ControlPacket, seq: number) => void;
  onBulkChunk?: (params: {
    fromHostId: string;
    streamId: string;
    channel: "image" | "migration" | "preview";
    assetKind?: "bundle" | "image" | "workspace";
    assetName?: string;
    chunkIndex: number;
    totalChunks: number;
    chunk: Buffer;
  }) => void;
  onBulkError?: (payload: { code: string; streamId?: string; message?: string }) => void;
};

type ShareEndpoint = ShareDeviceKey & { grantId: string; accountId: string; online: boolean; epoch: number };

class TokenBucket {
  private readonly rateBytesPerSec: number;
  private readonly capacity: number;
  private tokens: number;
  private lastRefillAt = Date.now();
  throttleCount = 0;

  constructor(rateBytesPerSec: number) {
    this.rateBytesPerSec = Math.max(16 * 1024, rateBytesPerSec);
    this.capacity = Math.max(256 * 1024, this.rateBytesPerSec);
    this.tokens = this.capacity;
  }

  async acquire(bytes: number): Promise<void> {
    if (this.rateBytesPerSec <= 0) return;
    const needed = Math.min(bytes, this.capacity);
    for (;;) {
      const now = Date.now();
      const elapsed = Math.max(0, now - this.lastRefillAt);
      if (elapsed > 0) {
        this.tokens = Math.min(this.capacity, this.tokens + (elapsed / 1000) * this.rateBytesPerSec);
        this.lastRefillAt = now;
      }
      if (this.tokens >= needed) {
        this.tokens -= needed;
        return;
      }
      this.throttleCount += 1;
      const deficit = needed - this.tokens;
      const waitMs = Math.max(5, Math.ceil((deficit / this.rateBytesPerSec) * 1000));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

export class RelayClient {
  private readonly identity: HostIdentity;
  private readonly credentials: AccountCredentials;
  private readonly callbacks: RelayClientCallbacks;
  private readonly replayGuard = new ReplayGuard();
  private readonly bucket: TokenBucket;
  private readonly maxInFlightChunks: number;
  private readonly bulkChunkBytes: number;
  private readonly chunkPeers = new Set<string>();
  private readonly partialPackets = new ControlChunks();
  private devices = new Map<string, DeviceDirectoryEntry>();
  private shareEndpoints = new Map<string, ShareEndpoint>();
  private readonly sharePins = new Map<string, RelayShareHome>();
  private readonly unconfirmedSharePins = new Set<string>();
  private lastShareDirectory?: RelayShareDirectory;
  private redeeming = 0;
  private controlWs: WebSocket | undefined;
  private bulkWs: WebSocket | undefined;
  private controlTimer: ReturnType<typeof setInterval> | undefined;
  private bulkTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private controlConnectPromise: Promise<void> | undefined;
  private lastPongAt = 0;
  private lastBulkPongAt = 0;
  private bulkGeneration = 0;
  private abortBulkConnect: ((err: Error) => void) | undefined;
  private stopped = false;
  private revoked = false;
  private txSeq = 0;
  private bulkConnectPromise: Promise<WebSocket> | undefined;
  private readonly inflightCreditWaiters = new Map<string, () => void>();
  private readonly inflightCounts = new Map<string, number>();

  constructor(params: {
    identity: HostIdentity;
    credentials: AccountCredentials;
    callbacks: RelayClientCallbacks;
    bulkMaxBytesPerSec?: number;
    maxInFlightChunks?: number;
    bulkChunkBytes?: number;
  }) {
    this.identity = params.identity;
    this.credentials = params.credentials;
    this.callbacks = params.callbacks;
    this.bucket = new TokenBucket(params.bulkMaxBytesPerSec ?? DEFAULT_BULK_RATE_BYTES_PER_SEC);
    this.maxInFlightChunks = Math.max(1, params.maxInFlightChunks ?? DEFAULT_MAX_INFLIGHT_CHUNKS);
    this.bulkChunkBytes = Math.max(4 * 1024, Math.min(256 * 1024, params.bulkChunkBytes ?? BULK_CHUNK_DEFAULT_BYTES));
  }

  get controlConnected(): boolean {
    return this.controlWs?.readyState === WebSocket.OPEN;
  }

  get bulkConnected(): boolean {
    return this.bulkWs?.readyState === WebSocket.OPEN;
  }

  get bulkThrottleCount(): number {
    return this.bucket.throttleCount;
  }

  get chunkSizeBytes(): number {
    return this.bulkChunkBytes;
  }

  updateDevices(devices: DeviceDirectoryEntry[]): void {
    this.devices.clear();
    for (const d of devices) if (d.accountId === this.credentials.accountId && d.revokedAt === undefined) this.devices.set(d.hostId, d);
    this.partialPackets.retain(host => this.isPeerOnline(host));
  }

  isPeerOnline(peer: string): boolean {
    return (this.devices.get(peer) ?? this.shareEndpoints.get(peer))?.online === true;
  }

  shareHostId(peer: string): string | undefined { return this.shareEndpoints.get(peer)?.hostId; }

  beginShareRedeem(): void { this.redeeming++; }

  finishShareRedeem(grantId?: string, home?: RelayShareHome): void {
    if (grantId && home) {
      this.sharePins.set(grantId, home);
      this.unconfirmedSharePins.add(grantId);
    }
    this.redeeming--;
    if (this.lastShareDirectory) this.updateShareDirectory(this.lastShareDirectory);
    this.requestDirectorySync();
  }

  forgetShare(grantId: string): void {
    for (const [peer, endpoint] of this.shareEndpoints) if (endpoint.grantId === grantId) this.shareEndpoints.delete(peer);
    this.partialPackets.retain(peer => this.isPeerOnline(peer));
    if (this.lastShareDirectory) this.lastShareDirectory = {
      owned: this.lastShareDirectory.owned.filter(entry => entry.grant.grantId !== grantId),
      received: this.lastShareDirectory.received.filter(entry => entry.grant.grantId !== grantId),
    };
  }

  private updateShareDirectory(update: RelayShareDirectory): void {
    this.lastShareDirectory = update;
    const endpoints = new Map<string, ShareEndpoint>();
    const owned = update.owned.filter(entry => entry.grant?.ownerAccountId === this.credentials.accountId && Array.isArray(entry.devices));
    for (const { grant, devices, homeHostId, ownerEpoch } of owned) {
      if (homeHostId !== this.identity.hostId) continue;
      for (const device of devices) endpoints.set(grantPeer(grant.grantId, device.hostId), {
        ...device, grantId: grant.grantId, accountId: grant.guestAccountId, online: true, epoch: ownerEpoch,
      });
    }
    const received = update.received.filter(({ grant, home }) => {
      if (!grant || !home || grant.guestAccountId !== this.credentials.accountId || grant.revokedAt !== undefined) return false;
      const peer = grantPeer(grant.grantId), pin = this.sharePins.get(grant.grantId);
      if (this.redeeming && !pin && !this.shareEndpoints.has(peer)) return false;
      if (pin) {
        const sameKeys = home.hostId === pin.hostId && home.boxPubKey === pin.boxPubKey && home.signPubKey === pin.signPubKey;
        if (home.ownerEpoch < pin.ownerEpoch || home.ownerEpoch === pin.ownerEpoch && !sameKeys ||
          this.unconfirmedSharePins.has(grant.grantId) && (home.ownerEpoch !== pin.ownerEpoch || !sameKeys)) return false;
      }
      this.unconfirmedSharePins.delete(grant.grantId);
      this.sharePins.set(grant.grantId, home);
      endpoints.set(peer, { ...home, accountId: grant.ownerAccountId, grantId: grant.grantId, epoch: home.ownerEpoch });
      return true;
    });
    this.partialPackets.retain(peer => {
      const previous = this.shareEndpoints.get(peer), next = endpoints.get(peer);
      return this.devices.get(peer)?.online === true || Boolean(previous && next?.online && next.hostId === previous.hostId && next.epoch === previous.epoch);
    });
    this.shareEndpoints = endpoints;
    this.callbacks.onShareDirectory?.({ owned, received });
  }

  private incomingShare(hostId: string, accountId: unknown, grantId: unknown) {
    if (typeof accountId !== "string" || typeof grantId !== "string") return;
    for (const peer of [grantPeer(grantId), grantPeer(grantId, hostId)]) {
      const endpoint = this.shareEndpoints.get(peer);
      if (endpoint?.online && endpoint.accountId === accountId && endpoint.hostId === hostId) return { peer, endpoint };
    }
    return undefined;
  }

  getDevice(hostId: string): DeviceDirectoryEntry | undefined {
    return this.devices.get(hostId);
  }

  listDevices(): DeviceDirectoryEntry[] {
    return [...this.devices.values()];
  }

  private endpoint(lane: "control" | "bulk") {
    return relayEndpoint(this.credentials, lane, (path, body, token) => coordinatorRequest({
      baseUrl: this.credentials.coordinatorUrl, path, method: "POST", body, ...(token ? { token } : {}), timeoutMs: CONTROL_OPEN_TIMEOUT_MS,
    }), 1);
  }

  get reconnecting(): boolean {
    return !this.stopped && !this.revoked && !this.controlConnected;
  }

  private dropBulk(): void {
    this.bulkGeneration += 1;
    clearInterval(this.bulkTimer);
    this.bulkTimer = undefined;
    const ws = this.bulkWs;
    this.bulkWs = undefined;
    this.bulkConnectPromise = undefined;
    this.abortBulkConnect?.(new Error("数据通道已重置"));
    if (ws) {
      try { ws.close(); } catch {}
    }
  }

  connectControl(): Promise<void> {
    if (!this.reconnecting) return Promise.resolve();
    if (!this.controlConnectPromise) {
      this.controlConnectPromise = this.openControl().catch((error) => {
        if (!this.stopped && !this.revoked) {
          if (error instanceof CoordinatorHttpError && error.status === 401 &&
              (error.code === "TOKEN_REVOKED" || error.code === "INVALID_TOKEN")) {
            this.revoked = true;
            this.callbacks.onRevoked?.();
          } else {
            this.scheduleReconnect();
          }
        }
        throw error;
      }).finally(() => { this.controlConnectPromise = undefined; });
    }
    return this.controlConnectPromise;
  }

  private async openControl(): Promise<void> {
    const wsUrl = await this.endpoint("control");
    if (this.stopped || this.revoked) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.controlWs = ws;
      let opened = false;
      const disconnect = (code: number, reason: string) => {
        clearTimeout(openDeadline);
        if (!opened) reject(new Error(reason || `控制通道已关闭（${code}）`));
        if (this.controlWs !== ws) return;
        this.controlWs = undefined;
        this.partialPackets.clear();
        this.chunkPeers.clear();
        this.shareEndpoints.clear();
        delete this.lastShareDirectory;
        clearInterval(this.controlTimer);
        this.controlTimer = undefined;
        this.dropBulk();
        if (this.stopped) return;
        if (code === 4401 || reason === "TOKEN_REVOKED") {
          this.revoked = true;
          this.callbacks.onRevoked?.();
        }
        this.callbacks.onControlDisconnected?.(code, reason);
        // A failed handshake is retried by connectControl's catch. An open socket has already resolved it.
        if (opened) this.scheduleReconnect();
      };
      const abandon = (reason: string) => {
        // Waiting for a close event can hang on the same silent connection.
        disconnect(1006, reason);
        try { ws.close(); } catch {}
      };
      const openDeadline = setTimeout(() => abandon("控制通道连接超时"), CONTROL_OPEN_TIMEOUT_MS);
      openDeadline.unref();
      ws.addEventListener("open", () => {
        clearTimeout(openDeadline);
        if (this.controlWs !== ws || this.stopped) {
          try { ws.close(1000, "CLIENT_STOP"); } catch {}
          if (!opened) reject(new Error("控制通道已关闭"));
          return;
        }
        opened = true;
        this.reconnectAttempt = 0;
        this.lastPongAt = Date.now();
        clearInterval(this.controlTimer);
        this.controlTimer = setInterval(() => {
          if (Date.now() - this.lastPongAt >= CONTROL_PONG_TIMEOUT_MS) {
            abandon("控制通道心跳超时");
          } else if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          }
        }, CONTROL_PING_INTERVAL_MS);
        this.controlTimer.unref();
        this.callbacks.onControlConnected?.();
        resolve();
      });
      ws.addEventListener("error", () => {
        if (!opened && this.controlWs === ws) abandon("控制通道连接失败");
      });
      ws.addEventListener("close", (event) => disconnect(event.code, event.reason || ""));
      ws.addEventListener("message", (event) => {
        if (this.controlWs === ws && typeof event.data === "string") this.handleControlText(event.data);
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revoked || this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_MIN_DELAY_MS * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connectControl().catch(() => {});
    }, delay);
    this.reconnectTimer.unref();
  }

  private handleControlText(raw: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (parsed.type === "pong") {
      this.lastPongAt = Date.now();
      return;
    }
    if (parsed.type === "directory.state" && Array.isArray(parsed.devices) && Array.isArray(parsed.leases)) {
      const devices = parsed.devices as DeviceDirectoryEntry[];
      const leases = parsed.leases as BotLeaseInfo[];
      this.updateDevices(devices);
      this.callbacks.onDirectoryState?.({ devices, leases });
      return;
    }
    if (parsed.type === "lease.changed" && typeof parsed.botId === "string" && parsed.lease && typeof parsed.lease === "object") {
      this.callbacks.onLeaseChanged?.({
        botId: parsed.botId,
        lease: parsed.lease as BotLeaseInfo,
      });
      return;
    }
    if (parsed.type === "share.directory" && Array.isArray(parsed.owned) && Array.isArray(parsed.received)) {
      this.updateShareDirectory({ owned: parsed.owned as RelayShareDirectory["owned"], received: parsed.received as RelayShareDirectory["received"] });
      return;
    }
    if (parsed.type === "share.revoked" && parsed.grant && typeof parsed.grant === "object") {
      const grant = parsed.grant as ShareGrant;
      if (typeof grant.grantId !== "string" || (grant.ownerAccountId !== this.credentials.accountId && grant.guestAccountId !== this.credentials.accountId)) return;
      this.forgetShare(grant.grantId);
      this.sharePins.delete(grant.grantId);
      this.unconfirmedSharePins.delete(grant.grantId);
      this.callbacks.onShareRevoked?.(grant);
      return;
    }
    if (parsed.type === "relay.error" && typeof parsed.requestId === "string" && typeof parsed.code === "string") {
      const message = typeof parsed.message === "string" ? parsed.message : "远端设备当前不可用";
      this.callbacks.onRelayError?.(parsed.requestId, new CoordinatorHttpError(403, parsed.code, message));
      return;
    }
    if (parsed.type === "bulk.error" && typeof parsed.code === "string") {
      this.callbacks.onBulkError?.({
        code: parsed.code,
        ...(typeof parsed.streamId === "string" ? { streamId: parsed.streamId } : {}),
        ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
      });
      return;
    }
    if (parsed.type === "relay" && typeof parsed.fromHostId === "string" && parsed.envelope && typeof parsed.envelope === "object") {
      const share = this.incomingShare(parsed.fromHostId, parsed.fromAccountId, parsed.grantId);
      if ((parsed.grantId !== undefined || parsed.fromAccountId !== undefined) && !share) return;
      const sender = share?.endpoint ?? this.devices.get(parsed.fromHostId);
      if (!sender) return;
      const peer = share?.peer ?? parsed.fromHostId;
      try {
        const envelope = parsed.envelope as EncryptedEnvelope;
        let packet = openJsonEnvelope<ControlPacket>({
          envelope,
          expectedAccountId: sender.accountId,
          ...(share ? { expectedGrantId: share.endpoint.grantId } : {}),
          expectedFromHostId: parsed.fromHostId,
          expectedToHostId: this.identity.hostId,
          senderSignPubKey: sender.signPubKey,
          recipientBoxPrivKey: this.identity.boxPrivKey,
          replayGuard: this.replayGuard,
        });
        if (packet.kind === "control.chunk") {
          const assembled = this.partialPackets.receive(peer, packet);
          if (!assembled) return;
          packet = assembled;
        }
        if (packet.kind === "directory.page" || packet.kind === "dispatch.files.locate" || packet.kind === "dispatch.files.res" ||
          (packet.kind === "directory.sync.req" || packet.kind === "snapshot.sync.req" || packet.kind === "snapshot.sync.res") && packet.directoryVersion === 2) {
          this.chunkPeers.add(peer);
        }
        if (!share && packet.kind === "migrate.chunk.ack") {
          const prev = this.inflightCounts.get(packet.streamId) ?? 0;
          this.inflightCounts.set(packet.streamId, Math.max(0, prev - 1));
          const waiter = this.inflightCreditWaiters.get(packet.streamId);
          if (waiter) {
            this.inflightCreditWaiters.delete(packet.streamId);
            waiter();
          }
        }
        this.callbacks.onControlPacket?.(peer, packet, envelope.seq);
      } catch {
        // Drop tampered or replayed control envelopes.
      }
    }
  }

  async ensureBulkConnected(): Promise<WebSocket> {
    if (this.stopped || this.revoked) {
      throw new Error("设备通道已停用");
    }
    if (this.bulkWs && this.bulkWs.readyState === WebSocket.OPEN) {
      return this.bulkWs;
    }
    if (this.bulkConnectPromise) return this.bulkConnectPromise;

    const generation = this.bulkGeneration;
    const pending = (async () => {
      let wsUrl: string;
      try {
        wsUrl = await this.endpoint("bulk");
      } catch (error) {
        if (!this.stopped && !this.revoked && error instanceof CoordinatorHttpError && error.status === 401 &&
            (error.code === "TOKEN_REVOKED" || error.code === "INVALID_TOKEN")) {
          this.revoked = true;
          this.callbacks.onRevoked?.();
        }
        throw error;
      }
      if (this.stopped || this.revoked || generation !== this.bulkGeneration) {
        throw new Error("设备通道已停用");
      }
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const sock = new WebSocket(wsUrl);
        sock.binaryType = "arraybuffer";
        let settled = false;
        const fail = (err: Error) => {
          clearTimeout(openDeadline);
          if (this.abortBulkConnect === fail) this.abortBulkConnect = undefined;
          if (this.bulkWs === sock) {
            this.bulkWs = undefined;
            clearInterval(this.bulkTimer);
            this.bulkTimer = undefined;
          }
          if (!settled) {
            settled = true;
            try { sock.close(); } catch {}
            reject(err);
          }
        };
        this.abortBulkConnect = fail;
        const openDeadline = setTimeout(() => fail(new Error("数据通道连接超时")), CONTROL_OPEN_TIMEOUT_MS);
        openDeadline.unref();
        sock.addEventListener("open", () => {
          clearTimeout(openDeadline);
          if (this.abortBulkConnect === fail) this.abortBulkConnect = undefined;
          if (settled || this.stopped || this.revoked || generation !== this.bulkGeneration) {
            try { sock.close(1000, "CLIENT_STOP"); } catch {}
            if (!settled) {
              settled = true;
              reject(new Error("数据通道已重置"));
            }
            return;
          }
          settled = true;
          this.bulkWs = sock;
          this.lastBulkPongAt = Date.now();
          clearInterval(this.bulkTimer);
          this.bulkTimer = setInterval(() => {
            if (this.bulkWs !== sock) {
              clearInterval(this.bulkTimer);
              return;
            }
            if (Date.now() - this.lastBulkPongAt >= CONTROL_PONG_TIMEOUT_MS) {
              this.dropBulk();
            } else if (sock.readyState === WebSocket.OPEN) {
              sock.send(JSON.stringify({ type: "ping", ts: Date.now() }));
            }
          }, CONTROL_PING_INTERVAL_MS);
          this.bulkTimer.unref();
          resolve(sock);
        });
        sock.addEventListener("error", () => {
          if (!settled) fail(new Error("数据通道连接失败"));
        });
        sock.addEventListener("close", (event: CloseEvent) => {
          clearTimeout(openDeadline);
          if (this.abortBulkConnect === fail) this.abortBulkConnect = undefined;
          if (this.bulkWs === sock) {
            this.bulkWs = undefined;
            clearInterval(this.bulkTimer);
            this.bulkTimer = undefined;
          }
          if (!this.stopped && (event.code === 4401 || event.reason === "TOKEN_REVOKED")) {
            this.revoked = true;
            this.callbacks.onRevoked?.();
          }
          if (!settled) {
            settled = true;
            reject(new Error(`数据通道关闭（${event.code}）`));
          }
        });
        sock.addEventListener("message", (event: MessageEvent) => {
          if (this.bulkWs !== sock) return;
          if (typeof event.data === "string") {
            try {
              const parsed = JSON.parse(event.data) as Record<string, unknown>;
              if (parsed.type === "pong") {
                this.lastBulkPongAt = Date.now();
              }
            } catch {}
            return;
          }
          const raw = event.data instanceof ArrayBuffer
            ? Buffer.from(event.data)
            : Buffer.isBuffer(event.data)
              ? event.data
              : undefined;
          if (!raw) return;
          try {
            const route = splitBinaryFrame(raw).header;
            const share = this.incomingShare(route.fromHostId, route.fromAccountId, route.grantId);
            if ((route.grantId !== undefined || route.fromAccountId !== undefined) && !share || share && route.channel === "migration") return;
            const { header, chunk } = openBinaryChunk({
              frame: raw,
              expectedAccountId: share?.endpoint.accountId ?? this.credentials.accountId,
              ...(share ? { expectedGrantId: share.endpoint.grantId } : {}),
              expectedToHostId: this.identity.hostId,
              resolveSender: (fromHostId) => share?.endpoint ?? this.devices.get(fromHostId),
              recipientBoxPrivKey: this.identity.boxPrivKey,
              replayGuard: this.replayGuard,
            });
            this.callbacks.onBulkChunk?.({
              fromHostId: share?.peer ?? header.fromHostId,
              streamId: header.streamId,
              channel: header.channel,
              ...(header.assetKind ? { assetKind: header.assetKind } : {}),
              ...(header.assetName ? { assetName: header.assetName } : {}),
              chunkIndex: header.chunkIndex,
              totalChunks: header.totalChunks,
              chunk,
            });
          } catch {
            // Drop invalid or tampered binary chunk.
          }
        });
      });
      return ws;
    })();
    this.bulkConnectPromise = pending;

    try {
      return await pending;
    } finally {
      if (this.bulkConnectPromise === pending) this.bulkConnectPromise = undefined;
    }
  }

  requestDirectorySync(): void {
    if (this.controlWs?.readyState === WebSocket.OPEN) {
      this.controlWs.send(JSON.stringify({ type: "directory.sync" }));
    }
  }

  sendControlPacket(toHostId: string, packet: ControlPacket, requestId?: string): void {
    const ws = this.controlWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("当前未连接到协调服务");
    }
    const share = this.shareEndpoints.get(toHostId);
    const target = share ?? this.devices.get(toHostId);
    if (!target) {
      throw new Error("目标设备不可用或已撤销");
    }
    if (chunkAttachmentPacket(packet)) {
      this.sendControlChunks(toHostId, packet, requestId);
      return;
    }
    this.txSeq += 1;
    const envelope = sealJsonEnvelope({
      payload: packet,
      accountId: this.credentials.accountId,
      fromHostId: this.identity.hostId,
      toHostId: target.hostId,
      ...(share ? { grantId: share.grantId } : {}),
      seq: this.txSeq,
      purpose: `ctrl:${packet.kind}`,
      senderSignPrivKey: this.identity.signPrivKey,
      recipientBoxPubKey: target.boxPubKey,
    });
    const frame = controlFrame(envelope, requestId);
    if (Buffer.byteLength(frame) <= CONTROL_FRAME_BYTES) {
      ws.send(frame);
      return;
    }
    this.sendControlChunks(toHostId, packet, requestId);
  }

  private sendControlChunks(toHostId: string, packet: ControlPacket, requestId?: string) {
    if (!this.shareEndpoints.has(toHostId) && !this.chunkPeers.has(toHostId)) throw new Error("对端版本不支持大消息分块，请更新对端应用");
    for (const chunk of splitControl(packet)) this.sendControlPacket(toHostId, chunk, requestId);
  }

  async sendPreviewChunk(toHostId: string, streamId: string, chunkIndex: number, totalChunks: number, chunk: Buffer, authorized: () => boolean) {
    const ws = await this.ensureBulkConnected(), share = this.shareEndpoints.get(toHostId), peer = share ?? this.devices.get(toHostId);
    if (!peer || !authorized()) throw new Error("设备查看授权已变化");
    const frame = sealBinaryChunk({ chunk, accountId: this.credentials.accountId, fromHostId: this.identity.hostId,
      toHostId: peer.hostId, ...(share ? { grantId: share.grantId } : {}), streamId, channel: "preview", seq: ++this.txSeq, chunkIndex, totalChunks,
      senderSignPrivKey: this.identity.signPrivKey, recipientBoxPubKey: peer.boxPubKey });
    await this.bucket.acquire(frame.length);
    if (!authorized() || ws.readyState !== WebSocket.OPEN || (share && !this.sameShareEndpoint(toHostId, share))) throw new Error("文件连接已断开");
    ws.send(frame);
  }

  async sendBulkBuffer(params: {
    toHostId: string;
    streamId?: string;
    channel: "image" | "migration";
    assetKind?: "bundle" | "image" | "workspace";
    assetName?: string;
    data: Buffer;
    useCreditWindow?: boolean;
    onProgress?: (sentBytes: number, totalBytes: number) => void;
    signal?: AbortSignal;
  }): Promise<{ streamId: string; totalChunks: number; sentBytes: number }> {
    const ws = await this.ensureBulkConnected();
    const share = this.shareEndpoints.get(params.toHostId);
    const target = share ?? this.devices.get(params.toHostId);
    if (!target || share && params.channel === "migration") {
      throw new Error("目标设备不可用或已撤销");
    }
    const streamId = params.streamId ?? randomUUID();
    const chunkSize = this.bulkChunkBytes;
    const totalChunks = Math.max(1, Math.ceil(params.data.length / chunkSize));
    let sentBytes = 0;

    if (params.useCreditWindow) {
      this.inflightCounts.set(streamId, 0);
    }

    try {
      for (let i = 0; i < totalChunks; i += 1) {
        if (params.signal?.aborted) {
          throw new Error("TRANSFER_ABORTED");
        }
        if (ws.readyState !== WebSocket.OPEN) {
          throw new Error("数据通道已断开");
        }
        if (params.useCreditWindow) {
          while ((this.inflightCounts.get(streamId) ?? 0) >= this.maxInFlightChunks) {
            if (params.signal?.aborted) throw new Error("TRANSFER_ABORTED");
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 40);
              this.inflightCreditWaiters.set(streamId, () => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        }
        while (ws.bufferedAmount > BULK_LOW_WATER_BYTES) {
          if (params.signal?.aborted) throw new Error("TRANSFER_ABORTED");
          if (ws.readyState !== WebSocket.OPEN) throw new Error("数据通道已断开");
          await new Promise((r) => setTimeout(r, 15));
        }

        const slice = params.data.subarray(i * chunkSize, Math.min(params.data.length, (i + 1) * chunkSize));
        this.txSeq += 1;
        const frame = sealBinaryChunk({
          chunk: slice,
          accountId: this.credentials.accountId,
          fromHostId: this.identity.hostId,
          toHostId: target.hostId,
          ...(share ? { grantId: share.grantId } : {}),
          streamId,
          channel: params.channel,
          ...(params.assetKind ? { assetKind: params.assetKind } : {}),
          ...(params.assetName ? { assetName: params.assetName } : {}),
          seq: this.txSeq,
          chunkIndex: i,
          totalChunks,
          senderSignPrivKey: this.identity.signPrivKey,
          recipientBoxPubKey: target.boxPubKey,
        });

        await this.bucket.acquire(frame.length);
        if (share && !this.sameShareEndpoint(params.toHostId, share)) throw shareUnavailable();
        ws.send(frame);
        if (params.useCreditWindow) {
          this.inflightCounts.set(streamId, (this.inflightCounts.get(streamId) ?? 0) + 1);
        }
        sentBytes += slice.length;
        params.onProgress?.(sentBytes, params.data.length);
      }
      return { streamId, totalChunks, sentBytes };
    } finally {
      this.inflightCounts.delete(streamId);
      const waiter = this.inflightCreditWaiters.get(streamId);
      if (waiter) {
        this.inflightCreditWaiters.delete(streamId);
        waiter();
      }
    }
  }

  private sameShareEndpoint(peer: string, previous: ShareEndpoint): boolean {
    const current = this.shareEndpoints.get(peer);
    return current?.hostId === previous.hostId && current?.epoch === previous.epoch && current.online;
  }

  close(): void {
    this.stopped = true;
    this.bulkGeneration += 1;
    this.abortBulkConnect?.(new Error("设备通道已停用"));
    if (this.controlTimer) {
      clearInterval(this.controlTimer);
      this.controlTimer = undefined;
    }
    if (this.bulkTimer) {
      clearInterval(this.bulkTimer);
      this.bulkTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    try {
      this.controlWs?.close(1000, "CLIENT_STOP");
    } catch {}
    try {
      this.bulkWs?.close(1000, "CLIENT_STOP");
    } catch {}
    this.controlWs = undefined;
    this.bulkWs = undefined;
    this.bulkConnectPromise = undefined;
  }
}
