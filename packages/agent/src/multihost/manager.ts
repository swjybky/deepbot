import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  PEER_SYNC_VERSION, REMOTE_HISTORY_PAGE_SIZE, REMOTE_THREAD_CACHE_LIMIT, REMOTE_THREAD_CACHE_TTL_MS, isAttachmentSend, isChatSend, isSyncDigest,
  type AgentMessage,
  type Attention,
  type Bot,
  type BotOwnershipStatus,
  type BotPlacement,
  type ChatFile,
  type ChatFileUpload,
  type EventPayload,
  type FileInspectResult,
  type FilePreview,
  type HostInfo,
  type HostMessage,
  type Message,
  type Report,
  type ShareAttentionPlaceholder,
  type Snapshot,
  type ThreadRunState,
} from "../protocol.ts";
import { coordinatorRequest, CoordinatorHttpError } from "./http-client.ts";
import { HostIdentityStore, validateCoordinatorUrl } from "./identity.ts";
import { signAuthChallenge } from "./crypto.ts";
import { loginDevice } from "./device-session.ts";
import { compactDirectory, expandDirectory, directoryBot, emptyDirectory, ownerId, peerAttention, peerId, peerMessage, receiveDirectory, runningCounts, doneCounts, isDoneWork } from "./peer-directory.ts";
import { PreviewReleasedError, sanitizeDownloadName, type PreviewPacket, type PreviewRef } from "../preview.ts";
import type { PreviewReader } from "../runtime/preview-source.ts";
import { FilePreviews } from "./file-previews.ts";
import { PanelHub } from "./panel.ts";
import { panelResult } from "../wire.ts";
import { RelayClient } from "./relay-client.ts";
import { guestPrincipal, guestViewerMayAnswer, isGuestCommand, ownerOnly, sharedPreviewMessageId, shareUnavailable, type GuestPrincipal, type GuestWriteCommand } from "./share-access.ts";
import { isShareCommand } from "./share-link.ts";
import {
  applyReplyTime,
  applyThreadDeltaToTarget,
  computeSnapshotDeltas,
  isPreviewReply,
  mergePeerAttentions,
  mergePlaceholders,
  type PeerThreadWindow,
  type ThreadDelta,
  type ThreadDeltaTarget,
} from "./thread-sync.ts";
import { MigrationCoordinator, type PendingImageDownload, type StagingSession } from "./migration-coordinator.ts";
import { ShareCoordinator } from "./share-coordinator.ts";
import { HostReconciler } from "./reconciler.ts";
import { PeerRpcCoordinator } from "./peer-rpc.ts";
import type {
  AccountCredentials,
  BotMigrationBundle,
  ControlPacket,
  CutoverReceipt,
  DeviceDirectoryEntry,
  FreezeReceipt,
  HostIdentity,
  PeerBotView,
  PendingShareDeletion,
} from "./types.ts";

const DEFAULT_BOOT_VERIFY_TIMEOUT_MS = 4_500;
const REMOTE_RPC_TIMEOUT_MS = 18_000;

type ThreadHistoryRead = {
  messages: Message[]; hasMore: boolean; nextCursor?: string; attentions?: Attention[]; seq: number; run?: ThreadRunState; runError?: string;
};
export type AppMultihostBridge = {
  readonly dataDir: string;
  readonly hostGuardEnv: NodeJS.ProcessEnv;
  emitRaw: (event: AgentMessage) => void;
  readLocalState: () => Promise<{
    seq: number;
    snapshot: Snapshot;
    localBootstrapped: boolean;
    knownRemoteBotIds: string[];
  }>;
  readPanelState?: () => Promise<Snapshot>;
  readPanelReports?: (owners: string[]) => Promise<Report[]>;
  readLocalSeq?: () => Promise<number>;
  hasLocalBot?: (botId: string) => Promise<boolean>;
  hasLocalMessage?: (messageId: string) => Promise<boolean>;
  findLocalBot?: (botId: string) => Promise<{ bot?: Bot; seq: number }>;
  localExecutorEnvironment?: () => Promise<string | undefined>;
  syncLocalBotsMetadata: (
    updates: ReadonlyMap<
      string,
      {
        homeHostId?: string;
        ownerEpoch?: number;
        placement?: BotPlacement;
        migratable?: boolean;
        ownershipStatus?: BotOwnershipStatus;
      }
    >,
    knownRemoteBotIds?: string[],
  ) => Promise<void>;
  executeLocalCommand: (cmd: HostMessage) => Promise<{ seq: number; events: EventPayload[] }>;
  executeGuestCommand?: (cmd: GuestWriteCommand, principal: GuestPrincipal) => Promise<{ seq: number }>;
  syncLocalShareCounts?: (counts: ReadonlyMap<string, number>) => Promise<void>;
  pendingShareDeletions?: () => Promise<PendingShareDeletion[]>;
  completeShareDeletion?: (deletion: PendingShareDeletion) => Promise<void>;
  readLocalThreadHistory: (
    threadId: string,
    beforeMessageId?: string,
    limit?: number,
  ) => Promise<ThreadHistoryRead>;
  readLocalPeerHistory?: (threadId: string, beforeMessageId: string | undefined, limit: number,
    authorize: (bot: Bot | undefined, seq: number) => void, guest?: GuestPrincipal) => Promise<ThreadHistoryRead>;
  openPreview: (ref: PreviewRef, active: () => boolean, options?: { local?: boolean; guest?: GuestPrincipal }) => Promise<PreviewReader>;
  inspectPreview: (ref: PreviewRef, active: () => boolean, options?: { local?: boolean; guest?: GuestPrincipal }) => Promise<FileInspectResult>;
  readLocalArtifactPreview: (artifactId: string) => Promise<{ file: FilePreview; seq: number }>;
  readLocalMessageImage: (
    messageId: string,
    imageId: string,
    guest?: GuestPrincipal,
  ) => Promise<{ mimeType: string; bytes: Buffer; sha256: string }>;
  countBotInFlight: (botId: string) => Promise<number>;
  exportBotBundle: (params: {
    migrationId: string;
    botId: string;
    fromHostId: string;
    toHostId: string;
    expectedEpoch: number;
    targetEpoch: number;
  }) => Promise<{
    bundle: BotMigrationBundle;
    imagePaths: Map<string, string>;
    workspaceDir: string;
  }>;
  activateStagedBot: (params: {
    migrationId: string;
    bundle: BotMigrationBundle;
    stagedDir: string;
    freezeReceipt: FreezeReceipt;
    cutoverReceipt: CutoverReceipt;
    localHostId: string;
  }) => Promise<{ seq: number }>;
  archiveAndEvictBot: (params: {
    botId: string;
    migrationId: string;
    targetHostId: string;
    targetEpoch: number;
  }) => Promise<{ seq: number }>;
  promoteLocalBot: (params: {
    oldBotId: string;
    newBotId: string;
    localHostId: string;
    migratable: boolean;
    ownerEpoch: number;
  }) => Promise<{ newBot: Bot; seq: number }>;
};

export type MultiHostOptions = {
  env?: NodeJS.ProcessEnv;
  bulkMaxBytesPerSec?: number;
  bulkChunkBytes?: number;
  maxInFlightChunks?: number;
  bootVerifyTimeoutMs?: number;
  onCorruptOutgoingMigrationBundle?: (bundleBytes: Buffer) => Buffer;
  beforeTargetCommitForMigration?: (migrationId: string) => void | Promise<void>;
  dropCommitAckForMigration?: (migrationId: string) => boolean;
};

export class MultiHostManager {
  readonly store: HostIdentityStore;
  readonly identity: HostIdentity;
  private readonly bridge: AppMultihostBridge;
  private readonly options: MultiHostOptions;
  private credentials: AccountCredentials | undefined;
  private relay: RelayClient | undefined;
  private lastAccountError: string | undefined;
  private directoryDevices: DeviceDirectoryEntry[] = [];
  /** When this process first saw each connected host. */
  private readonly onlineSince = new Map<string, number>();
  private peerViews = new Map<string, PeerBotView>();
  private readonly filePreviews: FilePreviews;
  private readonly panels = new PanelHub();
  // Values cache the last compact projection for peers that requested conversation previews.
  private readonly previewPeers = new Map<string, string>();
  private readonly panelPeers = new Set<string>();
  private readonly panelV2Peers = new Set<string>();
  private readonly routineV2Peers = new Set<string>();
  private syncedPeers = new Set<string>();
  private readonly directoryRequests = new Map<string, Promise<PeerBotView | undefined>>();
  private pendingRpc = new Map<
    string,
    {
      targetHostId: string;
      resolve: (packet: ControlPacket) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private pendingImages = new Map<string, PendingImageDownload>();
  private readonly peerSubscriptions = new Map<string, string>();
  private readonly outboundStreams = new Map<string, { requestId: string; ordinal: number }>();
  private readonly inboundOrdinals = new Map<string, number>();
  private readonly pendingHistory = new Map<string, { requestId: string; deltas: { seq: number; event: ThreadDelta }[] }>();
  private readonly recentRequests = new Map<string, string>();
  private readonly lastPeerDelta = new Map<string, number>();
  private readonly activePeerThreads = new Map<string, string>();
  private readonly directorySignatures = new Map<string, string>();
  // Incoming viewers and outgoing owners negotiate independently.
  private readonly syncViewers = new Set<string>();
  private readonly peerDirectoryProofs = new Map<string, string>();
  private readonly peerWindows = new Map<string, Map<string, PeerThreadWindow>>();
  private readonly peerWindowSeq = new Map<string, number>();
  private prevLocalSnapshot: Snapshot | undefined;
  private prevLocalSnapshotSeq = -1;
  private virtualSeqOffset = 0;
  private lastLocalSeq = 0;
  private closing = false;
  private previewPushTimer: ReturnType<typeof setTimeout> | undefined;
  private emitSnapshotInFlight = false;
  private emitSnapshotQueued = false;
  private emitSnapshotPendingBump = false;
  private readonly migrations: MigrationCoordinator;
  private readonly shares: ShareCoordinator;
  private readonly reconciler: HostReconciler;
  private readonly peerRpc: PeerRpcCoordinator;

  constructor(bridge: AppMultihostBridge, options: MultiHostOptions = {}) {
    this.bridge = bridge;
    this.options = options;
    this.store = new HostIdentityStore(bridge.dataDir, options.env ?? bridge.hostGuardEnv);
    this.identity = this.store.ensureIdentity();
    this.filePreviews = new FilePreviews({
      host: this.hostId, dataDir: bridge.dataDir, relay: () => this.relay,
      online: host => this.isConnected && this.relay?.isPeerOnline(host) === true,
      visible: ref => this.peerViews.get(ref.ownerHostId)?.bots.some(b => b.id === ref.botId && !b.hidden && (b.ownerEpoch ?? 0) === ref.ownerEpoch && this.isVisiblePeerBot(b, ref.ownerHostId)) ?? false,
      open: (ref, active, local) => bridge.openPreview(ref, active, { local }),
      inspect: (ref, active, local) => bridge.inspectPreview(ref, active, { local }),
    });
    this.credentials = this.store.readAccount();
    this.migrations = new MigrationCoordinator({
      store: this.store,
      identity: this.identity,
      bridge: this.bridge,
      options: this.options,
      credentials: () => this.credentials,
      relay: () => this.relay,
      pendingImages: () => this.pendingImages,
      directoryLeases: () => this.reconciler.directoryLeases,
      setBootGate: (botId, gate) => this.reconciler.bootGates.set(botId, gate),
      hasRoutineV2Peer: hostId => this.routineV2Peers.has(hostId),
      assertBotExecutable: bot => this.reconciler.assertBotExecutable(bot),
      sendRpc: (target, reqId, pkt, timeout = REMOTE_RPC_TIMEOUT_MS) => this.sendRpc(target, reqId, pkt, timeout),
      resolvePendingRpc: (reqId, pkt) => {
        const pending = this.pendingRpc.get(reqId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpc.delete(reqId);
        pending.resolve(pkt);
      },
      syncLocalOwnershipToLedger: () => this.reconciler.syncLocalOwnershipToLedger(),
      emitMergedSnapshotNow: bump => this.emitMergedSnapshotNow(bump),
      syncPeerSnapshot: hostId => this.syncPeerSnapshot(hostId),
    });
    this.reconciler = new HostReconciler({
      store: this.store,
      identity: this.identity,
      bridge: this.bridge,
      peerViews: this.peerViews,
      migrations: this.migrations,
      credentials: () => this.credentials,
      relay: () => this.relay,
      isConnected: () => this.isConnected,
      directoryDevices: () => this.directoryDevices,
      updateDirectoryDevices: devices => this.updateDirectoryDevices(devices),
      syncPeerSnapshot: hostId => this.syncPeerSnapshot(hostId),
      emitMergedSnapshotNow: bump => this.emitMergedSnapshotNow(bump),
    });
    this.shares = new ShareCoordinator({
      store: this.store,
      identity: this.identity,
      bridge: this.bridge,
      filePreviews: this.filePreviews,
      peerViews: this.peerViews,
      syncedPeers: this.syncedPeers,
      panelPeers: this.panelPeers,
      panelV2Peers: this.panelV2Peers,
      directoryRequests: this.directoryRequests,
      directorySignatures: this.directorySignatures,
      peerDirectoryProofs: this.peerDirectoryProofs,
      activePeerThreads: this.activePeerThreads,
      recentRequests: this.recentRequests,
      peerSubscriptions: this.peerSubscriptions,
      outboundStreams: this.outboundStreams,
      credentials: () => this.credentials,
      relay: () => this.relay,
      isConnected: () => this.isConnected,
      isClosing: () => this.closing,
      accountScope: () => this.accountScope(),
      lastLocalSeq: () => this.lastLocalSeq,
      prevLocalSnapshot: () => ({ snapshot: this.prevLocalSnapshot, seq: this.prevLocalSnapshotSeq }),
      nextEmitSeq: seq => this.nextEmitSeq(seq),
      clearPeerSession: (peer, err) => this.clearPeerSession(peer, err),
      assertLocalTarget: (bot, epoch, threadId) => this.assertLocalTarget(bot, epoch, threadId),
      sendRpc: (target, reqId, pkt, timeout = REMOTE_RPC_TIMEOUT_MS) => this.sendRpc(target, reqId, pkt, timeout),
      resumePeerThread: (hostId, view) => this.resumePeerThread(hostId, view),
      respondToPanel: (peer, pkt, active, guest) => this.peerRpc.respondToPanel(peer, pkt, active, guest),
      servePeerImage: (peer, pkt, guest) => this.peerRpc.servePeerImage(peer, pkt, guest),
      handlePeerHistory: (from, pkt, cmd, guest) => this.peerRpc.handlePeerHistory(from, pkt, cmd, guest),
      emitMergedSnapshotNow: bump => this.emitMergedSnapshotNow(bump),
    });
    this.peerRpc = new PeerRpcCoordinator({
      identity: this.identity,
      bridge: this.bridge,
      panels: this.panels,
      shares: this.shares,
      peerViews: this.peerViews,
      directoryLeases: this.reconciler.directoryLeases,
      pendingImages: this.pendingImages,
      peerSubscriptions: this.peerSubscriptions,
      outboundStreams: this.outboundStreams,
      syncViewers: this.syncViewers,
      credentials: () => this.credentials,
      relay: () => this.relay,
      isConnected: () => this.isConnected,
      directoryDevices: () => this.directoryDevices,
      lastLocalSeq: () => this.lastLocalSeq,
      nextEmitSeq: seq => this.nextEmitSeq(seq),
      prunePeerWindows: (host, view) => this.prunePeerWindows(host, view),
      authorizedSyncPeer: (host, session) => this.authorizedSyncPeer(host, session),
      assertLocalTarget: (bot, epoch, threadId) => this.assertLocalTarget(bot, epoch, threadId),
      sendRpc: (target, reqId, pkt, timeout) => this.sendRpc(target, reqId, pkt, timeout),
    });
    for (const cached of this.store.loadAllRemotePeerCaches()) {
      if (this.credentials && cached.accountScope === this.accountScope()) this.peerViews.set(cached.hostId, cached);
    }
  }

  private accountScope(): string {
    return JSON.stringify([this.credentials?.coordinatorUrl, this.credentials?.accountId]);
  }

  get hostId(): string {
    return this.identity.hostId;
  }

  get isLoggedIn(): boolean {
    return Boolean(this.credentials);
  }

  get isConnected(): boolean {
    return Boolean(this.relay?.controlConnected);
  }

  get bulkThrottleCount(): number {
    return this.relay?.bulkThrottleCount ?? 0;
  }

  disconnectRelayForTest(): void {
    this.relay?.close();
    this.relay = undefined;
    this.failPendingRpcForDisconnected("连接已断开");
    this.emitMergedSnapshotNow();
  }

  async initializeOnBoot(): Promise<void> {
    await this.reconciler.evaluateOfflineBootGates();
    if (!this.credentials) {
      await this.reconciler.syncLocalOwnershipToLedger();
      return;
    }
    await this.startRelayAndVerifyBoot();
  }

  private async startRelayAndVerifyBoot(): Promise<void> {
    if (!this.credentials) return;
    this.startRelayClient();
    const timeoutMs = this.options.bootVerifyTimeoutMs ?? DEFAULT_BOOT_VERIFY_TIMEOUT_MS;
    try {
      await Promise.race([
        (async () => {
          await this.relay?.connectControl();
          await this.reconcileWithCoordinator();
        })(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("BOOT_VERIFY_TIMEOUT")), timeoutMs)),
      ]);
      this.lastAccountError = undefined;
    } catch (error) {
      this.lastAccountError ??= error instanceof Error ? error.message : String(error);
      await this.reconciler.evaluateOfflineBootGates();
      this.reconciler.lockPendingBootGates("启动时无法连接协调服务核验权威归属，已进入只读锁定；联网后可点击「重新核验」。");
      await this.reconciler.syncLocalOwnershipToLedger();
    }
  }

  private startRelayClient(): void {
    if (!this.credentials) return;
    this.relay?.close();
    this.syncedPeers.clear();
    this.panelPeers.clear();
    this.panelV2Peers.clear();
    this.routineV2Peers.clear();
    this.previewPeers.clear();
    this.syncViewers.clear();
    this.filePreviews.clear();
    this.panels.forget();
    const session = this.credentials;
    this.relay = new RelayClient({
      identity: this.identity,
      credentials: this.credentials,
      ...(this.options.bulkMaxBytesPerSec !== undefined ? { bulkMaxBytesPerSec: this.options.bulkMaxBytesPerSec } : {}),
      ...(this.options.bulkChunkBytes !== undefined ? { bulkChunkBytes: this.options.bulkChunkBytes } : {}),
      ...(this.options.maxInFlightChunks !== undefined ? { maxInFlightChunks: this.options.maxInFlightChunks } : {}),
      callbacks: {
        onControlConnected: () => {
          this.lastAccountError = undefined;
          void this.reconcileWithCoordinator().catch(() => {});
          void this.flushShareDeletions().catch(() => {});
        },
        onControlDisconnected: (_code, reason) => {
          this.shares.freshShareDirectory = false;
          this.syncedPeers.clear();
          this.panelPeers.clear();
          this.panelV2Peers.clear();
          this.routineV2Peers.clear();
          this.previewPeers.clear();
          this.syncViewers.clear();
          this.filePreviews.clear();
          this.panels.forget();
          this.peerSubscriptions.clear();
          this.outboundStreams.clear();
          this.recentRequests.clear();
          this.failPendingRpcForDisconnected(reason || "连接已断开");
          this.emitMergedSnapshotNow();
        },
        onRevoked: () => {
          this.shares.clearShareSession();
          this.updateDirectoryDevices([]);
          this.peerViews.clear();
          this.peerDirectoryProofs.clear();
          this.peerWindows.clear();
          this.lastAccountError = "当前设备凭证已被撤销，请重新登录";
          this.failPendingRpcForDisconnected(this.lastAccountError);
          this.emitMergedSnapshotNow();
        },
        onDirectoryState: (update) => {
          this.updateDirectoryDevices(update.devices);
          this.reconciler.directoryLeases.clear();
          for (const lease of update.leases) {
            this.reconciler.directoryLeases.set(lease.botId, lease);
          }
          for (const d of update.devices) {
            if (d.hostId === this.identity.hostId || !d.online || d.revokedAt !== undefined) continue;
            const view = this.peerViews.get(d.hostId);
            const leasedToHost = update.leases.filter((l) => l.homeHostId === d.hostId && l.placement !== "archived_out");
            const missingLeased = leasedToHost.some((l) => !view?.bots.some((b) => b.id === l.botId));
            const staleInView = view?.bots.some((b) => {
              const auth = this.reconciler.directoryLeases.get(b.id);
              return auth && auth.homeHostId !== d.hostId;
            }) ?? false;
            if (missingLeased || staleInView) this.syncedPeers.delete(d.hostId);
            if (!this.syncedPeers.has(d.hostId)) {
              void this.syncPeerSnapshot(d.hostId).catch(() => {});
            }
          }
          this.emitMergedSnapshotNow();
        },
        onLeaseChanged: ({ botId, lease }) => {
          this.reconciler.directoryLeases.set(botId, lease);
          void this.reconciler.handleLeaseChanged(botId, lease).catch(() => {});
        },
        onShareDirectory: update => {
          if (this.credentials === session && !this.closing) this.shares.updateShareDirectory(update);
        },
        onShareRevoked: grant => {
          if (this.credentials === session && !this.closing) this.shares.removeShare(grant);
        },
        onRelayError: (requestId, error) => {
          const pending = this.pendingRpc.get(requestId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pendingRpc.delete(requestId);
          pending.reject(error);
        },
        onControlPacket: (fromHostId, packet, seq) => {
          if (this.credentials !== session || this.closing) return;
          void this.handleIncomingControlPacket(fromHostId, packet, seq).catch(() => {});
        },
        onBulkChunk: (chunkEvent) => {
          if (this.credentials !== session || this.closing) return;
          if (chunkEvent.channel === "preview") {
            this.filePreviews.chunk(chunkEvent.fromHostId, chunkEvent.streamId, chunkEvent.chunkIndex, chunkEvent.totalChunks, chunkEvent.chunk);
          } else if (chunkEvent.channel === "image" || chunkEvent.channel === "migration")
            void this.migrations.handleIncomingBulkChunk({ ...chunkEvent, channel: chunkEvent.channel }).catch(() => {});
        },
        onBulkError: ({ streamId, code, message }) => {
          if (this.credentials !== session || this.closing) return;
          this.filePreviews.bulkError(code, streamId, message);
          if (streamId) {
            const pendingImg = this.pendingImages.get(streamId);
            if (pendingImg) {
              clearTimeout(pendingImg.timer);
              this.pendingImages.delete(streamId);
              pendingImg.reject(new Error(message ?? `图片传输失败：${code}`));
            }
          }
        },
        onBulkDisconnected: (reason) => {
          if (this.credentials !== session || this.closing) return;
          this.filePreviews.bulkDisconnected(reason);
          for (const [streamId, waiter] of this.pendingImages) {
            clearTimeout(waiter.timer);
            this.pendingImages.delete(streamId);
            this.migrations.deleteBulkBuffer(streamId);
            waiter.reject(new Error(reason || "数据通道已断开"));
          }
        },
      },
    });
  }

  private updateDirectoryDevices(devices: DeviceDirectoryEntry[]): void {
    this.directoryDevices = devices.filter(d => d.accountId === this.credentials?.accountId);
    this.filePreviews.directory();
    for (const host of this.peerSubscriptions.keys()) if (!host.startsWith("share:") && !this.directoryDevices.some(d => d.hostId === host && d.online && !d.revokedAt)) this.peerSubscriptions.delete(host);
    const online = new Set(devices.filter(d => d.online && d.revokedAt === undefined).map(d => d.hostId));
    for (const hostId of this.previewPeers.keys()) if (!online.has(hostId)) this.previewPeers.delete(hostId);
    for (const hostId of this.syncViewers) if (!online.has(hostId)) this.syncViewers.delete(hostId);
    const authorized = new Set(this.directoryDevices.filter(d => d.revokedAt === undefined).map(d => d.hostId));
    for (const hostId of this.peerDirectoryProofs.keys()) if (!this.shares.receivedShares.has(hostId) && !authorized.has(hostId)) this.peerDirectoryProofs.delete(hostId);
    for (const hostId of this.peerWindows.keys()) if (!this.shares.receivedShares.has(hostId) && !authorized.has(hostId)) {
      this.peerWindows.delete(hostId);
      this.activePeerThreads.delete(hostId);
    }
    for (const hostId of this.syncedPeers) if (!hostId.startsWith("share:") && !online.has(hostId)) {
      this.syncedPeers.delete(hostId);
      this.panelPeers.delete(hostId);
      this.panelV2Peers.delete(hostId);
      this.routineV2Peers.delete(hostId);
      this.panels.forget(hostId);
      this.recentRequests.delete(hostId);
      this.outboundStreams.delete(hostId);
    }
  }

  private clearPeerSession(peer: string, rejectError?: Error): void {
    this.filePreviews.revoke(peer);
    this.panels.forget(peer);
    this.panelPeers.delete(peer);
    this.panelV2Peers.delete(peer);
    this.routineV2Peers.delete(peer);
    this.previewPeers.delete(peer);
    this.syncViewers.delete(peer);
    this.directorySignatures.delete(peer);
    this.peerViews.delete(peer);
    this.peerWindows.delete(peer);
    this.activePeerThreads.delete(peer);
    this.peerWindowSeq.delete(peer);
    this.inboundOrdinals.delete(peer);
    this.lastPeerDelta.delete(peer);
    this.syncedPeers.delete(peer);
    this.peerDirectoryProofs.delete(peer);
    this.directoryRequests.delete(peer);
    this.pendingHistory.delete(peer);
    this.recentRequests.delete(peer);
    this.peerSubscriptions.delete(peer);
    this.outboundStreams.delete(peer);
    if (!rejectError) return;
    for (const [id, pending] of this.pendingRpc) {
      if (pending.targetHostId !== peer) continue;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(id);
      pending.reject(rejectError);
    }
    for (const [id, pending] of this.pendingImages) {
      if (pending.hostId !== peer) continue;
      clearTimeout(pending.timer);
      this.pendingImages.delete(id);
      this.migrations.deleteBulkBuffer(id);
      pending.reject(rejectError);
    }
  }

  principalForGuestMessage(message: Message): GuestPrincipal | undefined {
    return this.shares.principalForGuestMessage(message);
  }

  pendingGuestApproval(grantId: string, attention: Attention): "pending-directory" | "revoked" | "active" {
    return this.shares.pendingGuestApproval(grantId, attention);
  }

  sharedOwnerName(botId: string): string | undefined {
    return this.shares.sharedOwnerName(botId);
  }

  shareDeletionFor(bot: Bot): PendingShareDeletion | undefined {
    return this.shares.shareDeletionFor(bot);
  }

  flushShareDeletions(): Promise<void> {
    return this.shares.flushShareDeletions();
  }

  private failPendingRpcForDisconnected(message: string): void {
    for (const [reqId, waiter] of this.pendingRpc) {
      clearTimeout(waiter.timer);
      this.pendingRpc.delete(reqId);
      waiter.reject(new Error(message));
    }
    for (const [streamId, waiter] of this.pendingImages) {
      clearTimeout(waiter.timer);
      this.pendingImages.delete(streamId);
      this.migrations.deleteBulkBuffer(streamId);
      waiter.reject(new Error(message));
    }
  }

  reconcileWithCoordinator(): Promise<void> {
    return this.reconciler.reconcileWithCoordinator();
  }

  assertBotExecutable(bot: Pick<Bot, "id" | "migratable">): void {
    return this.reconciler.assertBotExecutable(bot);
  }

  ensureNewBotLeaseOnCoordinator(botId: string): Promise<{
    migratable: boolean;
    ownerEpoch: number;
    homeHostId: string;
    placement: BotPlacement;
    ownershipStatus: BotOwnershipStatus;
  }> {
    return this.reconciler.ensureNewBotLeaseOnCoordinator(botId);
  }

  assertBotIdCanUpsert(botId: string, oldBot: Bot | undefined, requestedMigratable: boolean | undefined): void {
    return this.reconciler.assertBotIdCanUpsert(botId, oldBot, requestedMigratable);
  }

  resolveCommandOwner(cmd: HostMessage): Promise<
    | { location: "local" }
    | { location: "multihost" }
    | { location: "remote"; targetHostId: string; expectedEpoch?: number }
  > {
    return this.peerRpc.resolveCommandOwner(cmd);
  }

  async handleMultiHostCommand(cmd: HostMessage): Promise<void> {
    if (isShareCommand(cmd)) return this.shares.handleShareCommand(cmd);
    if (cmd.type === "preview.resolve" || cmd.type === "preview.release" ||
        cmd.type === "file.inspect" || cmd.type === "file.download" || cmd.type === "file.download.cancel") {
      const stamp = () => ({ seq: this.currentSeq(this.lastLocalSeq), requestId: cmd.requestId });
      const assertShareSource = (ref: PreviewRef) => {
        if (ref.ownerHostId.startsWith("share:") && !this.shares.receivedShares.has(ref.ownerHostId)) throw shareUnavailable();
        if (this.shares.receivedShares.has(ref.ownerHostId) && !sharedPreviewMessageId(ref.source)) throw ownerOnly();
      };
      if (cmd.type === "preview.release") {
        this.filePreviews.release(cmd.readId); this.bridge.emitRaw({ type: "ack", ...stamp() });
      } else if (cmd.type === "preview.resolve") {
        if (this.filePreviews.consumePreReleased(cmd.requestId)) return;
        assertShareSource(cmd.ref);
        try {
          const file = await this.filePreviews.resolve(cmd.requestId, cmd.ref,
            (received, total) => this.bridge.emitRaw({ type: "preview.progress", ...stamp(), received, total }),
            message => this.bridge.emitRaw({ type: "preview.invalidated", ...stamp(), message }),
            cmd.delivery);
          this.bridge.emitRaw({ type: "preview.ready", ...stamp(), file });
        } catch (error) {
          if (error instanceof PreviewReleasedError) return;
          throw error;
        }
      } else if (cmd.type === "file.inspect") {
        assertShareSource(cmd.ref);
        const info = await this.filePreviews.inspect(cmd.ref);
        this.bridge.emitRaw({ type: "file.inspected", ...stamp(), info });
      } else if (cmd.type === "file.download") {
        if (!cmd.destinationPath || cmd.destinationPath.includes("\0") || !isAbsolute(cmd.destinationPath)) {
          throw new Error("保存路径无效");
        }
        assertShareSource(cmd.ref);
        const file = await this.filePreviews.download(
          cmd.requestId,
          cmd.ref,
          cmd.destinationPath,
          (received, total) => this.bridge.emitRaw({ type: "file.download.progress", ...stamp(), received, total }),
        );
        this.bridge.emitRaw({
          type: "file.downloaded",
          ...stamp(),
          path: file.content,
          name: sanitizeDownloadName(file.meta.name, "download"),
          bytes: file.meta.bytes,
          entryType: file.meta.kind === "archive" ? "directory" : "file",
        });
      } else {
        this.filePreviews.cancelDownload(cmd.downloadId);
        this.bridge.emitRaw({ type: "ack", ...stamp() });
      }
      return;
    }
    if (cmd.type === "panel.query") {
      const owner = this.peerRpc.findRemoteHostForBot(cmd.botId);
      if (!owner && cmd.botId.startsWith("peer/share%3A")) throw shareUnavailable();
      if (!owner || !this.isConnected || !this.relay?.isPeerOnline(owner.hostId)) throw new Error("归属电脑离线");
      const shared = this.shares.receivedShares.get(owner.hostId);
      const currentShare = () => {
        const home = this.shares.receivedShares.get(owner.hostId)?.home;
        return this.shares.freshShareDirectory && home?.online && home.hostId === shared?.home.hostId && home.ownerEpoch === owner.ownerEpoch;
      };
      if (shared) {
        if (!currentShare()) throw shareUnavailable();
        if (!this.syncedPeers.has(owner.hostId)) await this.directoryRequests.get(owner.hostId);
        if (!currentShare()) throw shareUnavailable();
      }
      if (!this.panelPeers.has(owner.hostId)) throw new Error("请更新归属电脑以查看 Bot 详情");
      const requestId = "panel:" + randomUUID();
      const response = await this.sendRpc(owner.hostId, requestId, { kind: "panel.req", requestId, botId: ownerId(owner.hostId, cmd.botId),
        epoch: owner.ownerEpoch ?? 0, query: cmd.query, previewVersion: 1 }, 13000);
      if (shared && !currentShare()) throw shareUnavailable();
      if (response.kind !== "panel.res" || !panelResult(response.result)) throw new Error(response.kind === "panel.res" && response.error || "电脑返回了无效的详情");
      this.bridge.emitRaw({ type: "panel.result", requestId: cmd.requestId, seq: this.currentSeq(this.lastLocalSeq), panel: response.result });
      return;
    }
    if (cmd.type === "message.history.close") {
      for (const [host, thread] of this.activePeerThreads) {
        if (thread !== cmd.threadId) continue;
        this.markPeerThreadIdle(host);
        this.recentRequests.delete(host);
        this.pendingHistory.delete(host);
        if (this.isConnected && this.relay?.isPeerOnline(host)) this.relay.sendControlPacket(host, { kind: "thread.unwatch", threadId: ownerId(host, thread) });
      }
      this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.currentSeq(this.lastLocalSeq) });
      return;
    }
    const local = await this.bridge.readLocalState();
    switch (cmd.type) {
      case "account.login": {
        const coordinatorUrl = validateCoordinatorUrl(cmd.coordinatorUrl);
        if (cmd.deviceLabel?.trim()) {
          this.store.updateIdentityLabel(cmd.deviceLabel.trim());
          this.identity.label = cmd.deviceLabel.trim();
        }
        const creds = await loginDevice(this.identity, { ...cmd, coordinatorUrl },
          (path, body) => coordinatorRequest({ baseUrl: coordinatorUrl, path, method: "POST", body }),
          challenge => signAuthChallenge(challenge, this.identity.signPrivKey));
        if (this.credentials && (this.credentials.accountId !== creds.accountId || this.credentials.coordinatorUrl !== coordinatorUrl)) throw new Error("请先退出当前账号");
        this.store.writeAccount(creds);
        this.credentials = creds;
        this.lastAccountError = undefined;
        await this.startRelayAndVerifyBoot();
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(local.seq) });
        return;
      }
      case "account.logout": {
        this.shares.clearShareSession();
        this.filePreviews.clear();
        if (this.credentials) {
          await coordinatorRequest({
            baseUrl: this.credentials.coordinatorUrl,
            path: "/api/v1/auth/logout",
            method: "POST",
            token: this.credentials.deviceToken,
          }).catch(() => {});
        }
        this.relay?.close();
        this.relay = undefined;
        this.credentials = undefined;
        this.updateDirectoryDevices([]);
        this.reconciler.directoryLeases.clear();
        this.peerViews.clear();
        if (this.previewPushTimer) {
          clearTimeout(this.previewPushTimer);
          this.previewPushTimer = undefined;
        }
        this.directorySignatures.clear();
        this.peerDirectoryProofs.clear();
        this.peerWindows.clear();
        this.peerWindowSeq.clear();
        this.activePeerThreads.clear();
        this.peerSubscriptions.clear();
        this.lastAccountError = undefined;
        this.store.clearAccountCleanly();
        await this.reconciler.evaluateOfflineBootGates();
        this.reconciler.lockPendingBootGates("已退出账号登录；可迁移 Bot 在重新登录核验归属前仅可只读查看。");
        await this.reconciler.syncLocalOwnershipToLedger();
        this.emitMergedSnapshotNow();
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(local.seq) });
        return;
      }
      case "host.rename": {
        const targetHostId = cmd.hostId?.trim() || this.identity.hostId;
        const label = cmd.label.trim();
        if (!label) throw new Error("设备名称不能为空");
        if (targetHostId === this.identity.hostId) {
          this.store.updateIdentityLabel(label);
          this.identity.label = label;
        }
        if (this.credentials) {
          await coordinatorRequest({
            baseUrl: this.credentials.coordinatorUrl,
            path: `/api/v1/devices/${encodeURIComponent(targetHostId)}/rename`,
            method: "POST",
            token: this.credentials.deviceToken,
            body: { label },
          });
          this.relay?.requestDirectorySync();
        }
        this.emitMergedSnapshotNow();
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(local.seq) });
        return;
      }
      case "host.revoke": {
        if (!this.credentials) throw new Error("未登录账号");
        await coordinatorRequest({
          baseUrl: this.credentials.coordinatorUrl,
          path: `/api/v1/devices/${encodeURIComponent(cmd.hostId)}/revoke`,
          method: "POST",
          token: this.credentials.deviceToken,
        });
        if (cmd.hostId === this.identity.hostId) {
          this.lastAccountError = "已撤销当前设备登录";
          this.relay?.close();
          this.relay = undefined;
        } else {
          this.peerViews.delete(cmd.hostId);
          this.peerWindows.delete(cmd.hostId);
          this.activePeerThreads.delete(cmd.hostId);
          this.peerDirectoryProofs.delete(cmd.hostId);
          this.syncedPeers.delete(cmd.hostId);
          this.relay?.requestDirectorySync();
        }
        this.emitMergedSnapshotNow();
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(local.seq) });
        return;
      }
      case "bot.promote": {
        if (!this.credentials || !this.isConnected) {
          throw new Error("升级为可迁移 Bot 需要先登录并连接协调服务");
        }
        const bot = local.snapshot.bots.find((b) => b.id === cmd.botId);
        if (!bot) throw new Error("Bot 不存在或不在本机");
        if (bot.migratable) throw new Error("该 Bot 已是可迁移实例");
        const inFlight = await this.bridge.countBotInFlight(bot.id);
        if (inFlight > 0) {
          throw new Error("Bot 正在回复或有未结束事项，请先停止后再升级为可迁移 Bot");
        }
        const newBotId = `bot-${randomUUID()}`;
        await coordinatorRequest({
          baseUrl: this.credentials.coordinatorUrl,
          path: "/api/v1/leases/register",
          method: "POST",
          token: this.credentials.deviceToken,
          body: {
            bots: [{ botId: newBotId, ownerEpoch: 1, migratable: true, placement: "active" }],
          },
        });
        const promoted = await this.bridge.promoteLocalBot({
          oldBotId: bot.id,
          newBotId,
          localHostId: this.identity.hostId,
          migratable: true,
          ownerEpoch: 1,
        });
        this.store.recordPromotedSourceBot(bot.id, promoted.newBot.id, this.identity.hostId);
        this.store.upsertBotPlacement(
          {
            botId: promoted.newBot.id,
            homeHostId: this.identity.hostId,
            ownerEpoch: 1,
            placement: "active",
            migratable: true,
            updatedAt: Date.now(),
          },
          { bumpCounter: true },
        );
        this.reconciler.bootGates.delete(bot.id);
        this.reconciler.bootGates.set(promoted.newBot.id, { status: "ACTIVE", ownershipStatus: "active" });
        await this.reconciler.syncLocalOwnershipToLedger();
        this.relay?.requestDirectorySync();
        this.emitMergedSnapshotNow();
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(promoted.seq) });
        return;
      }
      case "bot.reverify": {
        if (!this.credentials) throw new Error("请先登录账号");
        if (!this.isConnected) {
          await this.startRelayAndVerifyBoot();
        } else {
          await this.reconcileWithCoordinator();
        }
        const refreshed = await this.bridge.readLocalState();
        if (cmd.botId) {
          const gate = this.reconciler.bootGates.get(cmd.botId);
          if (gate && gate.status !== "ACTIVE") {
            throw new Error(gate.reason ?? "核验未通过");
          }
        }
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(refreshed.seq) });
        return;
      }
      case "bot.migrate": {
        await this.migrations.executeMigration({
          botId: cmd.botId,
          targetHostId: cmd.targetHostId,
          requestId: cmd.requestId,
        });
        const refreshed = await this.bridge.readLocalState();
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(refreshed.seq) });
        return;
      }
      case "bot.migrate.cancel": {
        await this.cancelMigration(cmd.migrationId);
        const refreshed = await this.bridge.readLocalState();
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(refreshed.seq) });
        return;
      }
      default:
        throw new Error("不支持的多机命令");
    }
  }

  async forwardRemoteCommand(cmd: HostMessage, targetHostId: string, expectedEpoch?: number): Promise<void> {
    const shared = this.shares.receivedShares.get(targetHostId);
    if (targetHostId.startsWith("share:") && !shared) throw shareUnavailable();
    if (shared && cmd.type !== "message.image" && !isGuestCommand(cmd)) throw ownerOnly();
    if (!this.relay || !this.relay.controlConnected) {
      throw new Error("当前离线，无法操作远端 Bot");
    }
    if (!this.relay.isPeerOnline(targetHostId)) {
      throw new Error("目标主机当前离线，仅可只读查看");
    }
    if (cmd.type === "artifact.open" || cmd.type === "message.open-file" || cmd.type === "message.reveal-file") {
      throw new Error("远端主机上的文件不能在本机直接打开，请使用预览或在所属主机打开");
    }
    if (cmd.type === "work.open-herdr") {
      throw new Error("远端主机上的 Herdr 终端不能在本机直接打开，请在所属主机操作");
    }

    if (cmd.type === "message.image") {
      await this.peerRpc.fetchRemoteImageBinary({ ...cmd, messageId: ownerId(targetHostId, cmd.messageId) }, targetHostId);
      return;
    }

    const botId = this.peerRpc.targetBotIdForCommand(cmd);
    const peerView = this.peerViews.get(targetHostId);
    const bot = peerView?.bots.find(b => b.id === botId && this.isVisiblePeerBot(b, targetHostId));
    if (!peerView || !bot) throw new Error("远端 Bot 归属已变化，请重新连接");
    let remoteCommand: HostMessage = cmd;
    const rawBotId = ownerId(targetHostId, bot.id);
    const rawThreadId = ownerId(targetHostId, bot.threadId);
    let knownDigest: string | undefined;
    if (cmd.type === "message.history") {
      if (!this.isPeerWindowCurrent(targetHostId, bot)) throw new Error("远端 Bot 归属已变化，请重新连接");
      const limit = Math.min(cmd.limit ?? REMOTE_HISTORY_PAGE_SIZE, REMOTE_HISTORY_PAGE_SIZE);
      const { known: _known, ...history } = cmd; // Only use a digest issued for our own cached window.
      if (!cmd.beforeMessageId) {
        if (this.activePeerThreads.get(targetHostId) !== bot.threadId) this.markPeerThreadIdle(targetHostId);
        this.prunePeerWindows(targetHostId, peerView); // Check idle expiry before protecting the active thread.
        this.activePeerThreads.set(targetHostId, bot.threadId);
        const proof = this.touchPeerWindow(targetHostId, bot).proof;
        if (this.peerDirectoryProofs.has(targetHostId) && proof?.limit === limit) knownDigest = proof.digest;
        this.recentRequests.set(targetHostId, cmd.requestId);
        this.lastPeerDelta.delete(targetHostId);
        this.peerWindowSeq.delete(targetHostId);
        this.inboundOrdinals.set(targetHostId, 0);
        this.pendingHistory.set(targetHostId, { requestId: cmd.requestId, deltas: [] });
      }
      remoteCommand = { ...history, threadId: rawThreadId, limit,
        ...(cmd.beforeMessageId ? { beforeMessageId: ownerId(targetHostId, cmd.beforeMessageId) } : {}),
        ...(knownDigest ? { known: { digest: knownDigest } } : {}) };
    } else if (isChatSend(cmd)) {
      if (cmd.threadId !== bot.threadId) throw new Error("消息与 Bot 会话不匹配");
      remoteCommand = { ...cmd, botId: rawBotId, threadId: rawThreadId, ...(cmd.replyTo ? { replyTo: ownerId(targetHostId, cmd.replyTo) } : {}) };
    } else if (cmd.type === "attention.reply") {
      const attention = this.peerWindows.get(targetHostId)?.get(bot.threadId)?.attentions.find(a => a.id === cmd.attentionId);
      if (shared && !guestViewerMayAnswer(this.credentials?.accountId, attention)) throw ownerOnly();
      remoteCommand = { ...cmd, attentionId: ownerId(targetHostId, cmd.attentionId) };
    }
    else if (cmd.type === "bot.upsert") remoteCommand = { ...cmd, bot: { ...cmd.bot, id: rawBotId } };
    else if (cmd.type === "bot.delete" || cmd.type === "bot.skill.set" || cmd.type === "bot.approval-policy.set" || cmd.type === "bot.read" || cmd.type === "rule.delete" || cmd.type === "routine.delete") remoteCommand = { ...cmd, botId: rawBotId };
    else if (cmd.type === "rule.upsert") remoteCommand = { ...cmd, rule: { ...cmd.rule, botId: rawBotId } };
    else if (cmd.type === "routine.upsert") remoteCommand = {
      ...cmd,
      routine: {
        ...cmd.routine,
        botId: rawBotId,
        ...(cmd.routine.trigger.kind === "work_done"
          ? { trigger: { kind: "work_done" as const, workId: ownerId(targetHostId, cmd.routine.trigger.workId) } }
          : {}),
      },
    };
    else if (cmd.type === "memory.upsert") remoteCommand = { ...cmd, memory: { ...cmd.memory, botId: rawBotId } };
    const reqId = `rpc:${cmd.requestId}:${randomUUID().slice(0, 8)}`;
    const packet: ControlPacket = {
      kind: "command.fwd",
      requestId: reqId,
      ...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
      command: remoteCommand,
    };
    const res = await (async () => {
      try {
        const reply = await this.sendRpc(targetHostId, reqId, packet,
          isAttachmentSend(remoteCommand.type) ? 75_000 : REMOTE_RPC_TIMEOUT_MS);
        if (reply.kind !== "command.res") throw new Error("远端返回了无效的控制响应");
        if (!reply.ok) throw reply.code ? new CoordinatorHttpError(403, reply.code, reply.error ?? "远端执行失败") : new Error(reply.error ?? "远端执行失败");
        return reply;
      } catch (e) {
        if (this.pendingHistory.get(targetHostId)?.requestId === cmd.requestId) {
          this.pendingHistory.delete(targetHostId);
          this.recentRequests.delete(targetHostId);
        }
        throw e;
      }
    })();
    const localSeq = this.bridge.readLocalSeq
      ? await this.bridge.readLocalSeq()
      : (await this.bridge.readLocalState()).seq;
    if (shared && this.shares.receivedShares.get(targetHostId)?.home.ownerEpoch !== shared.home.ownerEpoch) throw shareUnavailable();
    const emitSeq = this.nextEmitSeq(localSeq);
    if (cmd.type === "message.history") {
      const event = res.event;
      const latest = !cmd.beforeMessageId;
      try {
        if (event?.type !== "message.history.loaded" || event.threadId !== rawThreadId || event.requestId !== cmd.requestId ||
          (event.mode !== "unchanged" && event.messages.some(m => m.threadId !== rawThreadId))) throw new Error("远端历史会话不匹配");
        const view = this.peerViews.get(targetHostId);
        const current = view?.bots.find(b => b.id === bot.id && b.threadId === bot.threadId && b.ownerEpoch === bot.ownerEpoch && this.isPeerWindowCurrent(targetHostId, b));
        if (!view || !current || (latest && this.recentRequests.get(targetHostId) !== cmd.requestId)) throw new Error("会话订阅已变更");
        const cached = this.prunePeerWindows(targetHostId, view)?.get(bot.threadId);
        const unchanged = event.mode === "unchanged";
        if (unchanged && (!cached || !knownDigest || !latest || cached.proof?.digest !== knownDigest || knownDigest !== event.windowDigest)) {
          throw new Error("远端没有返回可复用的会话");
        }
        const messages = unchanged ? [] : event.messages.slice(-REMOTE_HISTORY_PAGE_SIZE).map(m => peerMessage(targetHostId, bot, m));
        const attentions = unchanged ? [] : (event.attentions ?? []).map(a => peerAttention(targetHostId, bot, a));
        const attentionPlaceholders = unchanged ? [] : (event.attentionPlaceholders ?? []).map(a => ({ ...a, id: peerId(targetHostId, a.id) }));
        const hasMore = unchanged ? Boolean(cached?.threadHistory?.[bot.threadId]?.hasMore) : event.hasMore || event.messages.length > messages.length;
        const first = messages[0]?.id;
        if (latest) {
          const pending = this.pendingHistory.get(targetHostId);
          this.pendingHistory.delete(targetHostId);
          this.peerWindowSeq.set(targetHostId, res.seq);
          const newer = pending?.requestId === cmd.requestId ? pending.deltas.filter(d => d.seq > res.seq) : [];
          const window = this.touchPeerWindow(targetHostId, bot);
          if (!unchanged) {
            const olderIds = new Set(attentions.map(a => a.id));
            const retained = messages.some(m => window.messages.some(old => old.id === m.id))
              ? window.attentions.filter(a => !olderIds.has(a.id) && a.state !== "open" && a.createdAt < (messages[0]?.createdAt ?? 0)) : [];
            window.messages = messages;
            window.attentions = mergePeerAttentions(retained, attentions);
            window.attentionPlaceholders = mergePlaceholders(window.attentionPlaceholders, attentionPlaceholders);
            window.threadHistory = { [bot.threadId]: { hasMore, archivedCount: Number(hasMore), ...(first ? { oldestMessageId: first } : {}) } };
            if (event.mode === "window" && isSyncDigest(event.windowDigest) && remoteCommand.type === "message.history") {
              window.proof = { limit: remoteCommand.limit!, digest: event.windowDigest };
            } else delete window.proof;
          }
          const runChanged = this.updatePeerRun(window, bot.threadId, event);
          for (const d of newer) this.applyPeerDelta(targetHostId, view, window, d.event, d.seq, false);
          this.lastPeerDelta.set(targetHostId, Math.max(res.seq, this.lastPeerDelta.get(targetHostId) ?? -1));
          if (!unchanged || runChanged || newer.length) this.emitMergedSnapshotNow();
        } else if (attentions.length || attentionPlaceholders.length) {
          const window = this.touchPeerWindow(targetHostId, bot);
          window.attentions = mergePeerAttentions(window.attentions, attentions);
          window.attentionPlaceholders = mergePlaceholders(window.attentionPlaceholders, attentionPlaceholders);
          this.emitMergedSnapshotNow();
        }
        // The UI consumes an empty completion for an unchanged recent read; no messages are projected or retransmitted.
        this.bridge.emitRaw({ type: "message.history.loaded", seq: emitSeq, requestId: cmd.requestId, threadId: bot.threadId,
          messages, hasMore, ...(first ? { nextCursor: first } : {}), ...(attentions.length ? { attentions } : {}),
          ...(attentionPlaceholders.length ? { attentionPlaceholders } : {}) });
      } catch (error) {
        if (this.pendingHistory.get(targetHostId)?.requestId === cmd.requestId) {
          this.pendingHistory.delete(targetHostId);
          this.recentRequests.delete(targetHostId);
        }
        throw error;
      }
    } else if (res.event?.type === "artifact.previewed") {
      this.bridge.emitRaw({ ...res.event, requestId: cmd.requestId, seq: emitSeq });
    }
    this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: emitSeq });
  }

  private markPeerThreadIdle(hostId: string) {
    const threadId = this.activePeerThreads.get(hostId);
    if (threadId) {
      const old = this.peerWindows.get(hostId)?.get(threadId);
      if (old) old.lastUsed = Date.now();
      this.activePeerThreads.delete(hostId);
    }
  }

  private isPeerWindowCurrent(host: string, bot: Bot) {
    const lease = bot.migratable && this.reconciler.directoryLeases.get(ownerId(host, bot.id));
    return this.isVisiblePeerBot(bot, host) &&
      (!lease || (lease.placement === "active" && lease.ownerEpoch === (bot.ownerEpoch ?? 0)));
  }

  private prunePeerWindows(host: string, view: PeerBotView) {
    const windows = this.peerWindows.get(host), active = this.activePeerThreads.get(host);
    if (!windows) return;
    const now = Date.now();
    for (const [threadId, window] of windows) {
      const bot = view.bots.find(b => b.id === window.botId && b.threadId === threadId && (b.ownerEpoch ?? 0) === window.epoch);
      if (!bot || !this.isPeerWindowCurrent(host, bot)) {
        windows.delete(threadId);
        if (active === threadId) {
          this.activePeerThreads.delete(host);
          this.recentRequests.delete(host);
          this.pendingHistory.delete(host);
        }
      } else if (active !== threadId && now - window.lastUsed >= REMOTE_THREAD_CACHE_TTL_MS) windows.delete(threadId);
    }
    return windows;
  }

  private touchPeerWindow(host: string, bot: Bot) {
    let windows = this.peerWindows.get(host);
    if (!windows) this.peerWindows.set(host, windows = new Map());
    const saved = windows.get(bot.threadId), epoch = bot.ownerEpoch ?? 0;
    const window: PeerThreadWindow = saved?.botId === bot.id && saved.epoch === epoch ? saved
      : { botId: bot.id, epoch, messages: [], attentions: [], typing: {}, errors: {}, lastUsed: 0 };
    window.lastUsed = Date.now();
    windows.delete(bot.threadId);
    windows.set(bot.threadId, window);
    if (windows.size > REMOTE_THREAD_CACHE_LIMIT) {
      const active = this.activePeerThreads.get(host);
      for (const threadId of windows.keys()) {
        if (threadId === active) continue;
        windows.delete(threadId);
        break;
      }
    }
    return window;
  }

  private resumePeerThread(hostId: string, view: PeerBotView) {
    const threadId = this.activePeerThreads.get(hostId);
    const bot = view.bots.find(b => b.threadId === threadId && this.isPeerWindowCurrent(hostId, b));
    if (bot && this.isConnected && !this.recentRequests.has(hostId)) {
      void this.forwardRemoteCommand({ type: "message.history", threadId: bot.threadId, requestId: `resync:${randomUUID()}` }, hostId, bot.ownerEpoch ?? 0).catch(() => {});
    }
  }

  private sendRpc(
    targetHostId: string,
    requestId: string,
    packet: ControlPacket,
    timeoutMs: number,
  ): Promise<ControlPacket> {
    if (!this.relay || !this.relay.controlConnected) {
      return Promise.reject(new Error("协调服务未连接"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(requestId);
        reject(new Error("远端设备响应超时"));
      }, timeoutMs);
      this.pendingRpc.set(requestId, { targetHostId, resolve, reject, timer });
      try {
        this.relay!.sendControlPacket(targetHostId, packet, requestId);
      } catch (error) {
        clearTimeout(timer);
        this.pendingRpc.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  transferDispatchFiles(environmentId: string, botId: string, files: readonly ChatFile[], read: (file: ChatFile) => ChatFileUpload) {
    return this.peerRpc.transferDispatchFiles(environmentId, botId, files, read);
  }

  private async handleIncomingControlPacket(fromHostId: string, packet: ControlPacket, _seq: number): Promise<void> {
    if (fromHostId.startsWith("share:")) {
      const scope = this.shares.guestPeers.get(fromHostId), entry = scope && this.shares.ownedShares.get(scope.grantId);
      if (scope && entry) {
        const relay = this.relay;
        const principal = guestPrincipal(entry.grant, () => this.shares.freshShareDirectory && this.isConnected && relay === this.relay &&
          relay?.isPeerOnline(fromHostId) === true &&
          this.shares.guestPeers.get(fromHostId)?.epoch === scope.epoch);
        await this.shares.handleGuestPacket(fromHostId, scope.epoch, principal, packet);
        return;
      }
      if (!this.shares.receivedShares.has(fromHostId)) return;
      if (packet.kind === "share.directory.res") {
        const pending = this.pendingRpc.get(packet.requestId);
        if (pending?.targetHostId === fromHostId) {
          this.shares.applySharedDirectory(fromHostId, packet);
          clearTimeout(pending.timer);
          this.pendingRpc.delete(packet.requestId);
          pending.resolve(packet);
        } else if ((packet.panelVersion === 1 || packet.panelVersion === 2) && this.panelPeers.has(fromHostId)) {
          this.shares.applySharedDirectory(fromHostId, packet);
        }
        return;
      }
      if (packet.kind !== "command.res" && packet.kind !== "panel.res" && packet.kind !== "event.push" && packet.kind !== "image.meta" && packet.kind !== "image.err" &&
          !isPreviewReply(packet)) return;
    }
    if (packet.kind.startsWith("preview.")) {
      if (fromHostId !== this.hostId) this.filePreviews.receive(fromHostId, packet as PreviewPacket);
      return;
    }
    if (packet.kind === "dispatch.files.locate" || packet.kind === "dispatch.files.put") {
      await this.peerRpc.receiveDispatchFile(fromHostId, packet);
      return;
    }
    if (packet.kind === "directory.unchanged") {
      const view = this.peerViews.get(fromHostId), pending = this.pendingRpc.get(packet.requestId);
      if (!view || view.accountScope !== this.accountScope() || pending?.targetHostId !== fromHostId ||
        packet.syncVersion !== PEER_SYNC_VERSION || this.peerDirectoryProofs.get(fromHostId) !== packet.signature ||
        !this.authorizedSyncPeer(fromHostId, this.credentials)) return;
      this.syncedPeers.add(fromHostId);
      this.panelPeers.add(fromHostId);
      if (packet.panelVersion === 2) this.panelV2Peers.add(fromHostId);
      if (packet.routineVersion === 2) this.routineV2Peers.add(fromHostId);
      this.filePreviews.capable.add(fromHostId);
      if (packet.fileTransferVersion === 1) this.filePreviews.downloadCapable.add(fromHostId);
      else this.filePreviews.downloadCapable.delete(fromHostId);
      this.resumePeerThread(fromHostId, view);
      this.emitMergedSnapshotNow();
      clearTimeout(pending.timer);
      this.pendingRpc.delete(packet.requestId);
      pending.resolve(packet);
      return;
    }
    const proof = packet.kind === "directory.page" && packet.syncVersion === PEER_SYNC_VERSION && isSyncDigest(packet.signature) ? packet.signature : undefined;
    if (packet.kind === "directory.page") {
      packet = { kind: "snapshot.sync.res", requestId: packet.requestId, directoryVersion: 2, panelVersion: packet.panelVersion ?? 1,
        ...(packet.previewVersion === 1 ? { previewVersion: 1 } : {}),
        ...(packet.fileTransferVersion === 1 ? { fileTransferVersion: 1 } : {}),
        ...(packet.routineVersion === 2 ? { routineVersion: 2 } : {}),
        snapshot: expandDirectory(fromHostId, packet.label, packet.seq, packet.bots) };
    }
    if (
      packet.kind === "snapshot.sync.res" ||
      packet.kind === "command.res" || packet.kind === "panel.res" || packet.kind === "dispatch.files.res" ||
      packet.kind === "migrate.stage.ready" ||
      packet.kind === "migrate.verify.res" ||
      packet.kind === "migrate.commit.res"
    ) {
      if (packet.kind === "snapshot.sync.res") {
        if (!proof && this.peerDirectoryProofs.has(fromHostId) && this.directoryRequests.has(fromHostId) &&
          this.pendingRpc.get(packet.requestId)?.targetHostId !== fromHostId) return;
        const session = this.credentials;
        if (!session || packet.snapshot.hostId !== fromHostId) return;
        if (this.isConnected && this.directoryDevices.some(d => d.hostId === fromHostId && d.online && d.revokedAt === undefined)) {
          this.syncedPeers.add(fromHostId);
        }
        const local = this.prevLocalSnapshot ?? (await this.bridge.readLocalState()).snapshot;
        if (session !== this.credentials || !this.directoryDevices.some(d => d.hostId === fromHostId && d.revokedAt === undefined)) return;
        if (proof) this.peerDirectoryProofs.set(fromHostId, proof);
        else {
          this.peerDirectoryProofs.delete(fromHostId);
          for (const window of this.peerWindows.get(fromHostId)?.values() ?? []) delete window.proof;
        }
        const localLegacy = new Set(local.bots.filter(b => !b.migratable).flatMap(b => [b.id, b.threadId]));
        if (packet.previewVersion === 1) this.filePreviews.capable.add(fromHostId); else this.filePreviews.capable.delete(fromHostId);
        if (packet.fileTransferVersion === 1) this.filePreviews.downloadCapable.add(fromHostId); else this.filePreviews.downloadCapable.delete(fromHostId);
        if (packet.panelVersion === 1 || packet.panelVersion === 2) this.panelPeers.add(fromHostId);
        else this.panelPeers.delete(fromHostId);
        if (packet.panelVersion === 2) this.panelV2Peers.add(fromHostId);
        else this.panelV2Peers.delete(fromHostId);
        if (packet.routineVersion === 2) this.routineV2Peers.add(fromHostId);
        else this.routineV2Peers.delete(fromHostId);
        const view = receiveDirectory(fromHostId, packet.snapshot, localLegacy);
        view.accountScope = this.accountScope();
        const previous = this.peerViews.get(fromHostId);
        if (previous && previous.accountScope === view.accountScope) {
          const prevById = new Map(previous.bots.map(b => [b.id, b]));
          view.bots = view.bots.map(b => {
            const old = prevById.get(b.id);
            if (!old || old.ownerEpoch !== b.ownerEpoch) return b;
            const keepReply = old.lastReplyAt !== undefined && old.lastReplyAt > (b.lastReplyAt ?? 0);
            const keepPreview = old.preview && (!b.preview ? !proof : old.preview.time > b.preview.time);
            return keepReply || keepPreview
              ? {
                  ...b,
                  ...(keepReply ? { lastReplyAt: old.lastReplyAt, ...(old.unreadCount !== undefined ? { unreadCount: old.unreadCount } : {}) } : {}),
                  ...(keepPreview ? { preview: old.preview } : {}),
                }
              : b;
          });
        }
        const signature = JSON.stringify([view.accountScope, view.hostLabel, view.bots]);
        if (this.directorySignatures.get(fromHostId) !== signature) {
          this.store.saveRemotePeerCache(view);
          this.directorySignatures.set(fromHostId, signature);
        }
        if (previous && previous.accountScope !== view.accountScope) this.peerWindows.delete(fromHostId);
        this.prunePeerWindows(fromHostId, view);
        this.peerViews.set(fromHostId, view);
        this.resumePeerThread(fromHostId, view);
        this.emitMergedSnapshotNow();
      }
      const pending = this.pendingRpc.get(packet.requestId);
      if (pending?.targetHostId === fromHostId) {
        clearTimeout(pending.timer);
        this.pendingRpc.delete(packet.requestId);
        pending.resolve(packet);
      }
      return;
    }

    if (packet.kind === "panel.req") {
      const relay = this.relay, session = this.credentials;
      const authorized = () => Boolean(session && this.credentials === session && relay === this.relay && this.isConnected &&
        this.directoryDevices.some(d => d.hostId === fromHostId && d.accountId === session.accountId && d.online && !d.revokedAt));
      await this.peerRpc.respondToPanel(fromHostId, packet, authorized);
      return;
    }
    if (packet.kind === "thread.unwatch") {
      if (this.peerSubscriptions.get(fromHostId) === packet.threadId) this.peerSubscriptions.delete(fromHostId);
      return;
    }
    if (packet.kind === "image.meta") {
      const waiter = this.pendingImages.get(packet.streamId);
      if (waiter?.hostId === fromHostId) {
        waiter.mimeType = packet.mimeType;
        waiter.totalBytes = packet.totalBytes;
        waiter.expectedSha256 = packet.sha256;
      }
      return;
    }

    if (packet.kind === "image.err") {
      const waiter = this.pendingImages.get(packet.streamId);
      if (waiter?.hostId === fromHostId) {
        clearTimeout(waiter.timer);
        this.pendingImages.delete(packet.streamId);
        waiter.reject(new Error(packet.message));
      }
      return;
    }

    if (packet.kind === "directory.sync.req" || packet.kind === "snapshot.sync.req") {
      if (packet.previewVersion === 1) this.filePreviews.capable.add(fromHostId);
      if (packet.routineVersion === 2) this.routineV2Peers.add(fromHostId);
      if (packet.previews) this.previewPeers.set(fromHostId, "");
      else this.previewPeers.delete(fromHostId);
      const sync = packet.kind === "directory.sync.req" && packet.syncVersion === PEER_SYNC_VERSION;
      const relay = this.relay, session = this.credentials;
      if (sync && !this.authorizedSyncPeer(fromHostId, session)) return;
      const { view: peerView, messages } = await this.readLocalPeerView();
      if (sync && (relay !== this.relay || !this.authorizedSyncPeer(fromHostId, session))) return;
      if (sync) this.syncViewers.add(fromHostId); else this.syncViewers.delete(fromHostId);
      const peerHasPanel = packet.panelVersion === 1 || packet.panelVersion === 2;
      if (peerHasPanel || sync) this.panelPeers.add(fromHostId);
      if (packet.panelVersion === 2) this.panelV2Peers.add(fromHostId);
      this.sendPeerDirectory(fromHostId, peerView, packet.requestId, peerHasPanel || sync, true, sync ? packet.known?.signature : undefined, undefined, messages);
      return;
    }

    if (packet.kind === "event.push") {
      if (packet.fromHostId === (this.shares.receivedShares.get(fromHostId)?.home.hostId ?? fromHostId)) this.applyRemoteDeltaEvent(fromHostId, packet);
      return;
    }

    if (packet.kind === "image.req") {
      await this.peerRpc.servePeerImage(fromHostId, packet);
      return;
    }

    if (packet.kind === "command.fwd") {
      await this.peerRpc.handleForwardedCommand(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.stage.init") {
      await this.migrations.handleStageInit(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.verify.req") {
      await this.migrations.handleStageVerify(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.commit.req") {
      await this.migrations.handleTargetCommitRequest(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.commit.notice") {
      await this.migrations.handleTargetCommitNotice(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.abort.notice") {
      this.migrations.handleTargetAbortNotice(packet);
    }
  }

  private handleForwardedCommand(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "command.fwd" }>,
  ): Promise<void> {
    return this.peerRpc.handleForwardedCommand(fromHostId, packet);
  }

  private assertLocalTarget(bot: Bot | undefined, expectedEpoch: number | undefined, threadId?: string) {
    if (!bot || (bot.homeHostId && bot.homeHostId !== this.hostId) || (bot.placement && bot.placement !== "active") ||
      (threadId !== undefined && threadId !== bot.threadId)) throw new Error("Bot 不再归属当前主机");
    if (expectedEpoch !== undefined && (bot.ownerEpoch ?? 0) !== expectedEpoch) throw new Error("EPOCH_STALE");
    this.assertBotExecutable(bot);
  }

  private authorizedSyncPeer(host: string, session: AccountCredentials | undefined) {
    return Boolean(session && session === this.credentials && this.directoryDevices.some(d =>
      d.hostId === host && d.accountId === session.accountId && d.online && d.revokedAt === undefined));
  }

  activateStagedOnTarget(session: StagingSession, cutoverReceipt: CutoverReceipt): Promise<void> {
    return this.migrations.activateStagedOnTarget(session, cutoverReceipt);
  }

  cancelMigration(migrationId: string): Promise<void> {
    return this.migrations.cancelMigration(migrationId);
  }

  async syncPeerSnapshot(hostId: string): Promise<PeerBotView | undefined> {
    if (!this.relay || !this.relay.controlConnected) return undefined;
    const existing = this.directoryRequests.get(hostId);
    if (existing) return existing;
    const relay = this.relay;
    const reqId = `sync:${randomUUID()}`;
    const signature = this.peerDirectoryProofs.get(hostId);
    const request = this.sendRpc(hostId, reqId, { kind: "directory.sync.req", requestId: reqId, directoryVersion: 2, panelVersion: 2, previewVersion: 1, previews: true, routineVersion: 2,
      syncVersion: PEER_SYNC_VERSION, ...(signature ? { known: { signature } } : {}) }, 8_000)
      .then(() => this.peerViews.get(hostId)).catch(error => {
        if (relay === this.relay && relay.controlConnected && relay.getDevice(hostId)?.online) relay.requestDirectorySync();
        throw error;
      });
    this.directoryRequests.set(hostId, request);
    try { return await request; } finally {
      if (this.directoryRequests.get(hostId) === request) this.directoryRequests.delete(hostId);
    }
  }

  private async readLocalPeerView(): Promise<{ view: PeerBotView; messages: Message[] }> {
    if (this.prevLocalSnapshot) {
      return {
        view: this.projectLocalPeerView(this.prevLocalSnapshot, this.prevLocalSnapshotSeq),
        messages: this.prevLocalSnapshot.messages,
      };
    }
    const { snapshot, seq } = await this.bridge.readLocalState();
    return {
      view: this.projectLocalPeerView(snapshot, seq),
      messages: snapshot.messages,
    };
  }

  async buildLocalPeerView(): Promise<PeerBotView> {
    return (await this.readLocalPeerView()).view;
  }

  private projectLocalPeerView(snapshot: Snapshot, seq: number): PeerBotView {
    const placements = this.store.readPlacementState().bots;
    const counts = runningCounts(snapshot.works);
    const completions = doneCounts(snapshot.works);
    const bots = snapshot.bots.filter(b => {
      const p = placements[b.id];
      const status = this.reconciler.bootGates.get(b.id)?.ownershipStatus ?? b.ownershipStatus;
      return (p?.homeHostId ?? b.homeHostId ?? this.hostId) === this.hostId &&
        (p?.placement ?? b.placement ?? "active") === "active" && (!status || status === "active");
    }).map(b => {
      const done = completions.get(b.id) ?? { doneWorkCount: 0, recentDoneWorkIds: [] };
      const recentIds = new Set(done.recentDoneWorkIds.map(w => w.id));
      return {
        ...directoryBot(b),
        homeHostId: this.hostId,
        runningWorkCount: counts.get(b.id) ?? 0,
        ...done,
        ...(b.seenDoneWorkIds !== undefined ? { seenDoneWorkIds: b.seenDoneWorkIds.filter(id => recentIds.has(id)) } : {}),
      };
    });
    const directory = emptyDirectory(this.hostId, this.identity.label, seq, bots);
    // Older clients open their history reader only if this marker exists. A missing cursor requests the tail.
    const hasMessages = new Set(snapshot.messages.map(m => m.threadId));
    directory.threadHistory = Object.fromEntries(bots.filter(b => hasMessages.has(b.threadId) || snapshot.threadHistory?.[b.threadId]?.hasMore)
      .map(b => [b.threadId, { hasMore: true, archivedCount: 0 }]));
    return directory;
  }

  currentSeq(localSeq: number): number {
    return localSeq + this.virtualSeqOffset;
  }

  private isSingleHostIdle(): boolean {
    return !this.credentials && !this.relay && this.directoryDevices.length === 0 &&
      this.peerViews.size === 0 && this.shares.receivedShares.size === 0 && this.shares.guestPeers.size === 0 && this.peerSubscriptions.size === 0;
  }

  private schedulePreviewPush(): void {
    if (this.previewPushTimer || this.closing || !this.previewPeers.size) return;
    this.previewPushTimer = setTimeout(() => {
      this.previewPushTimer = undefined;
      if (!this.closing && this.previewPeers.size) void this.pushPeerViewToOnlinePeers(true);
    }, 350);
    this.previewPushTimer.unref();
  }

  onLocalAgentEvent(msg: AgentMessage): void {
    if (msg.type === "snapshot") this.panels.notify();
    else if (msg.type === "work.updated") this.panels.notify(msg.work.ownerBotId);
    this.lastLocalSeq = Math.max(this.lastLocalSeq, msg.seq);
    if (msg.type !== "snapshot" && msg.type !== "ready") {
      if (this.isSingleHostIdle()) {
        if (msg.type === "thread.delta" || msg.type === "work.updated") {
          this.prevLocalSnapshot = undefined;
          this.prevLocalSnapshotSeq = -1;
        }
        this.bridge.emitRaw({ ...msg, seq: this.nextEmitSeq(msg.seq) });
        return;
      }
      let replied = false;
      const projectionCurrent = this.prevLocalSnapshot && msg.seq >= this.prevLocalSnapshotSeq;
      if (projectionCurrent && msg.type === "thread.delta" && this.prevLocalSnapshot) {
        const nextPrev: Snapshot = { ...this.prevLocalSnapshot };
        replied = applyReplyTime(nextPrev, msg.threadId, msg.lastReplyAt, msg.unreadCount);
        applyThreadDeltaToTarget(nextPrev, msg);
        this.prevLocalSnapshot = nextPrev;
        this.prevLocalSnapshotSeq = msg.seq;
      }
      if (projectionCurrent && msg.type === "work.updated" && this.prevLocalSnapshot) {
        this.prevLocalSnapshotSeq = msg.seq;
        const previous = this.prevLocalSnapshot.works.find(w => w.id === msg.work.id);
        this.prevLocalSnapshot = { ...this.prevLocalSnapshot, works: previous
          ? this.prevLocalSnapshot.works.map(w => w.id === msg.work.id ? msg.work : w)
          : [...this.prevLocalSnapshot.works, msg.work] };
        // Publish when running or completed summaries may change, not for progress-only updates.
        if (!previous || previous.state !== msg.work.state || (previous.phase === "running") !== (msg.work.phase === "running") ||
            previous.ownerBotId !== msg.work.ownerBotId || isDoneWork(previous) !== isDoneWork(msg.work) ||
            (isDoneWork(msg.work) && previous.updatedAt !== msg.work.updatedAt)) {
          this.pushPeerViewToOnlinePeers();
          this.shares.pushSharedDirectories(previous && previous.ownerBotId !== msg.work.ownerBotId ? undefined : msg.work.ownerBotId);
          this.shares.broadcastGuestDelta(msg.seq, { type: "thread.delta", threadId: msg.work.threadId, messages: [],
            typing: Boolean(this.prevLocalSnapshot.typing[msg.work.threadId]) });
        }
      }
      if (msg.type === "thread.delta") {
        this.broadcastDeltaToPeers(msg.seq, msg);
        // Peers watching another thread learn about the reply from the directory.
        if (replied) void this.pushPeerViewToOnlinePeers();
        else if (msg.messages.length && this.previewPeers.size) this.schedulePreviewPush();
      }
      this.bridge.emitRaw({ ...msg, seq: this.nextEmitSeq(msg.seq) });
      return;
    }

    if (msg.type === "snapshot") {
      if (this.isSingleHostIdle()) {
        this.prevLocalSnapshot = msg.snapshot;
        this.prevLocalSnapshotSeq = msg.seq;
        const merged = this.mergeSnapshot(msg.snapshot);
        this.bridge.emitRaw({
          type: "snapshot",
          snapshot: merged,
          seq: this.nextEmitSeq(msg.seq),
        });
        return;
      }
      const botSignature = (s?: Snapshot): string =>
        s
          ? JSON.stringify({
              bots: s.bots.map((b) => [
                b.id,
                b.name,
                b.homeHostId ?? "",
                b.ownerEpoch ?? 0,
                b.ownershipStatus ?? "",
                b.migratable ?? false,
                b.shape, b.color, b.supervisor, b.hidden, b.pinned, b.pinnedAt, b.lastReplyAt,
                b.readAt, b.markedUnread, b.unreadCount, b.seenDoneWorkIds,
              ]),
              running: [...runningCounts(s.works)],
              done: [...doneCounts(s.works)],
            })
          : "";
      const prevBotSig = botSignature(this.prevLocalSnapshot);
      const nextBotSig = botSignature(msg.snapshot);
      const deltas = computeSnapshotDeltas(this.prevLocalSnapshot, msg.snapshot, new Set(this.peerSubscriptions.values()));
      this.prevLocalSnapshot = msg.snapshot;
      this.prevLocalSnapshotSeq = msg.seq;
      for (const delta of deltas) {
        this.broadcastDeltaToPeers(msg.seq, delta);
      }
      if (prevBotSig !== nextBotSig) {
        this.pushPeerViewToOnlinePeers();
        this.shares.pushSharedDirectories();
      }
      else if (this.previewPeers.size) this.schedulePreviewPush();
      const merged = this.mergeSnapshot(msg.snapshot);
      this.bridge.emitRaw({
        type: "snapshot",
        snapshot: merged,
        seq: this.nextEmitSeq(msg.seq),
      });
      return;
    }

    this.bridge.emitRaw({ ...msg, seq: this.nextEmitSeq(msg.seq) });
  }

  private sendPeerDirectory(
    host: string,
    view: PeerBotView,
    requestId: string,
    compact: boolean,
    requested = false,
    known?: string,
    precomputed?: Map<boolean, { packet: ReturnType<typeof compactDirectory>; signature: string }>,
    messages?: Message[],
  ) {
    if (!compact) {
      const panelVer = this.panelV2Peers.has(host) ? 2 : 1;
      this.relay?.sendControlPacket(host, { kind: "snapshot.sync.res", requestId, snapshot: view, directoryVersion: 2, panelVersion: panelVer, previewVersion: 1, routineVersion: 2, fileTransferVersion: 1 }, requestId);
      return;
    }
    const previews = this.previewPeers.has(host);
    const sync = this.syncViewers.has(host);
    let packet: ReturnType<typeof compactDirectory>;
    let signature: string | undefined;
    const cached = precomputed?.get(previews);
    if (cached) {
      packet = { ...cached.packet, requestId };
      signature = previews || sync ? cached.signature : undefined;
    } else {
      packet = compactDirectory(view, requestId, previews ? (messages ?? this.prevLocalSnapshot?.messages) : undefined);
      signature = previews || sync ? createHash("sha256").update(JSON.stringify([packet.label, packet.bots])).digest("hex") : undefined;
      if (precomputed && signature !== undefined) precomputed.set(previews, { packet, signature });
    }
    if (!requested && previews && this.previewPeers.get(host) === signature) return;
    if (sync && signature) {
      this.relay?.sendControlPacket(host, known === signature ? {
        kind: "directory.unchanged", requestId, seq: packet.seq, syncVersion: PEER_SYNC_VERSION, signature, panelVersion: 2, routineVersion: 2, fileTransferVersion: 1,
      } : { ...packet, syncVersion: PEER_SYNC_VERSION, signature }, requestId);
    } else this.relay?.sendControlPacket(host, packet, requestId);
    if (previews && signature !== undefined) this.previewPeers.set(host, signature);
  }

  private pushPeerViewToOnlinePeers(previewsOnly = false): void {
    if (!this.relay?.controlConnected || this.closing || !this.prevLocalSnapshot) return;
    const onlinePeers = this.directoryDevices.filter(
      (dev) => dev.hostId !== this.identity.hostId && dev.online && dev.revokedAt === undefined && (!previewsOnly || this.previewPeers.has(dev.hostId)),
    );
    if (onlinePeers.length === 0) return;
    const peerView = this.projectLocalPeerView(this.prevLocalSnapshot, this.prevLocalSnapshotSeq);
    const precomputed = new Map<boolean, { packet: ReturnType<typeof compactDirectory>; signature: string }>();
    for (const dev of onlinePeers) {
      try {
        const requestId = `push:${randomUUID()}`;
        this.sendPeerDirectory(dev.hostId, peerView, requestId, this.panelPeers.has(dev.hostId), false, undefined, precomputed);
      } catch {
        // Peer went offline mid-broadcast.
      }
    }
  }

  private broadcastDeltaToPeers(seq: number, event: EventPayload): void {
    if (!this.relay || !this.relay.controlConnected) return;
    if (event.type !== "thread.delta") return;
    this.shares.broadcastGuestDelta(seq, event);
    for (const dev of this.directoryDevices) {
      if (dev.hostId !== this.identity.hostId && dev.online && dev.revokedAt === undefined && this.peerSubscriptions.get(dev.hostId) === event.threadId) {
        try {
          const owner = this.prevLocalSnapshot?.bots.find(bot => bot.threadId === event.threadId);
          if (!owner) continue;
          this.assertBotExecutable(owner);
          const stream = this.outboundStreams.get(dev.hostId);
          if (stream) stream.ordinal++;
          this.relay.sendControlPacket(dev.hostId, {
            kind: "event.push",
            ...(stream ? { stream: { ...stream, ...(owner.ownerEpoch === undefined ? {} : { ownerEpoch: owner.ownerEpoch }) } } : {}),
            fromHostId: this.identity.hostId,
            seq,
            event,
          });
        } catch {
          // Peer went offline mid-broadcast.
        }
      }
    }
  }

  private isVisiblePeerBot(bot: Bot, hostId: string): boolean {
    if (bot.share?.role === "guest") return this.shares.receivedShares.get(hostId)?.home.ownerEpoch === bot.ownerEpoch;
    const lease = bot.migratable ? this.reconciler.directoryLeases.get(ownerId(hostId, bot.id)) : undefined;
    return bot.placement !== "archived_out" && (!lease || lease.homeHostId === hostId);
  }

  private applyRemoteDeltaEvent(fromHostId: string, packet: Extract<ControlPacket, { kind: "event.push" }>): void {
    const { event, stream, seq } = packet;
    const view = this.peerViews.get(fromHostId);
    if (!view || event.type !== "thread.delta") return;
    const bot = view.bots.find(b => ownerId(fromHostId, b.threadId) === event.threadId && this.isPeerWindowCurrent(fromHostId, b));
    if (!bot || this.activePeerThreads.get(fromHostId) !== bot.threadId) return;
    const windowSeq = this.peerWindowSeq.get(fromHostId) ?? -1;
    if (stream) {
      if (this.recentRequests.get(fromHostId) !== stream.requestId) return;
      const last = this.inboundOrdinals.get(fromHostId) ?? 0;
      if (stream.ordinal <= last) return;
      const lease = bot.migratable ? this.reconciler.directoryLeases.get(ownerId(fromHostId, bot.id)) : undefined;
      if (stream.ordinal !== last + 1 || (seq > windowSeq && seq < (this.lastPeerDelta.get(fromHostId) ?? -1)) ||
        (stream.ownerEpoch ?? 0) !== (bot.ownerEpoch ?? 0) || (lease && lease.ownerEpoch !== (stream.ownerEpoch ?? 0))) {
        this.recentRequests.delete(fromHostId);
        this.resumePeerThread(fromHostId, view);
        return;
      }
      this.inboundOrdinals.set(fromHostId, stream.ordinal);
    } else if (seq < (this.lastPeerDelta.get(fromHostId) ?? -1)) return;
    if (seq <= windowSeq) return;
    const attentions = event.attentions?.map(a => peerAttention(fromHostId, bot, a));
    const placeholders = event.attentionPlaceholders?.map(a => ({ ...a, id: peerId(fromHostId, a.id) }));
    const delta = { ...event, threadId: bot.threadId, messages: event.messages.filter(m => m.threadId === event.threadId).map(m => peerMessage(fromHostId, bot, m)),
      ...(attentions ? { attentions } : {}), ...(placeholders ? { attentionPlaceholders: placeholders } : {}) };
    const pending = this.pendingHistory.get(fromHostId);
    if (pending && pending.requestId === this.recentRequests.get(fromHostId)) {
      pending.deltas.push({ seq, event: delta });
      this.lastPeerDelta.set(fromHostId, seq);
      return;
    }
    this.applyPeerDelta(fromHostId, view, this.touchPeerWindow(fromHostId, bot), delta, seq, true);
  }

  private updatePeerRun(view: ThreadDeltaTarget, threadId: string, run: Partial<ThreadRunState> & { error?: string }) {
    const typing = run.typing ?? false;
    if (Boolean(view.typing[threadId]) === typing && view.chatActivity?.[threadId] === run.chatActivity &&
      JSON.stringify(view.chatTools?.[threadId]) === JSON.stringify(run.chatTools) && view.errors[threadId] === run.error) return false;
    view.typing[threadId] = typing;
    if (run.chatActivity) (view.chatActivity ??= {})[threadId] = run.chatActivity;
    else if (view.chatActivity) delete view.chatActivity[threadId];
    if (run.chatTools) (view.chatTools ??= {})[threadId] = run.chatTools;
    else if (view.chatTools) delete view.chatTools[threadId];
    if (run.error) view.errors[threadId] = run.error; else delete view.errors[threadId];
    return true;
  }

  private applyPeerDelta(fromHostId: string, view: PeerBotView, window: PeerThreadWindow, delta: ThreadDelta, seq: number, emit: boolean) {
    const { threadId } = delta;
    this.lastPeerDelta.set(fromHostId, seq);
    delete window.proof;
    const hadMore = window.threadHistory?.[threadId]?.hasMore;
    applyReplyTime(view, threadId, delta.lastReplyAt, delta.unreadCount);
    if (delta.runningWorkCount !== undefined) view.bots = view.bots.map(bot => bot.threadId === threadId ? { ...bot, runningWorkCount: delta.runningWorkCount! } : bot);
    applyThreadDeltaToTarget(window, delta);
    const hasMore = Boolean(hadMore || delta.threadHistory?.hasMore || window.messages.length > REMOTE_HISTORY_PAGE_SIZE);
    window.messages = window.messages.slice(-REMOTE_HISTORY_PAGE_SIZE);
    const first = window.messages[0]?.id;
    const summary = { hasMore, archivedCount: Number(hasMore), ...(first ? { oldestMessageId: first } : {}) };
    window.threadHistory = { [threadId]: summary };
    if (!emit) return;
    this.virtualSeqOffset++;
    this.bridge.emitRaw({ ...delta, threadHistory: summary, seq: this.nextEmitSeq(this.lastLocalSeq) });
  }

  emitMergedSnapshotNow(bumpOffset = true): void {
    if (this.closing) return;
    if (bumpOffset) this.emitSnapshotPendingBump = true;
    if (this.emitSnapshotInFlight) {
      this.emitSnapshotQueued = true;
      return;
    }
    this.emitSnapshotInFlight = true;
    const shouldBump = this.emitSnapshotPendingBump;
    this.emitSnapshotPendingBump = false;
    void this.bridge
      .readLocalState()
      .then((local) => {
        if (this.closing) return;
        this.lastLocalSeq = Math.max(this.lastLocalSeq, local.seq);
        if (shouldBump) this.virtualSeqOffset += 1;
        this.bridge.emitRaw({
          type: "snapshot",
          snapshot: this.mergeSnapshot(local.snapshot),
          seq: this.nextEmitSeq(local.seq),
        });
      })
      .catch(() => {})
      .finally(() => {
        this.emitSnapshotInFlight = false;
        if (this.emitSnapshotQueued && !this.closing) {
          this.emitSnapshotQueued = false;
          this.emitMergedSnapshotNow(false);
        }
      });
  }

  /** A connected host keeps one time. Moving it with every heartbeat would make unchanged snapshots differ. */
  private seenAt(hostId: string, online: boolean, lastSeenAt: number): number {
    if (!online) {
      this.onlineSince.delete(hostId);
      return lastSeenAt;
    }
    const since = this.onlineSince.get(hostId) ?? lastSeenAt;
    this.onlineSince.set(hostId, since);
    return since;
  }

  private nextEmitSeq(localSeq: number): number {
    this.lastLocalSeq = Math.max(this.lastLocalSeq, localSeq);
    return this.currentSeq(localSeq);
  }

  mergeSnapshot(localSnapshot: Snapshot): Snapshot {
    const placementFile = this.store.readPlacementState();
    const localBots: Bot[] = localSnapshot.bots.map((b) => {
      const gate = this.reconciler.bootGates.get(b.id);
      const p = placementFile.bots[b.id];
      return {
        ...b,
        homeHostId: b.homeHostId ?? this.identity.hostId,
        ownerEpoch: b.ownerEpoch ?? p?.ownerEpoch ?? 0,
        placement: b.placement ?? p?.placement ?? "active",
        migratable: b.migratable ?? p?.migratable ?? false,
        ownershipStatus: gate?.ownershipStatus ?? b.ownershipStatus ?? "active",
      };
    });
    const selfHost: HostInfo = {
      hostId: this.identity.hostId,
      label: this.identity.label,
      platform: this.identity.platform,
      online: true,
      transport: "local",
      lastSeenAt: this.seenAt(this.identity.hostId, true, Date.now()),
      self: true,
      botCount: localBots.length,
      shareVersion: 1,
      panelVersion: 2,
      routineVersion: 2,
    };

    if (!this.credentials && this.directoryDevices.length === 0 && this.shares.receivedShares.size === 0 && this.migrations.jobs.size === 0) {
      return {
        ...localSnapshot,
        bots: localBots,
        localHost: {
          hostId: this.identity.hostId,
          label: this.identity.label,
          platform: this.identity.platform,
        },
        account: {
          loggedIn: false,
          connected: false,
          ...(this.lastAccountError ? { lastError: this.lastAccountError } : {}),
        },
        hosts: [selfHost],
        migrations: [],
      };
    }

    const localBotIds = new Set(localBots.map((b) => b.id));
    const localThreadIds = new Set(localBots.map((b) => b.threadId));

    const remoteBots: Bot[] = [];
    const remoteThreads = [...localSnapshot.threads];
    const remoteMessages = [...localSnapshot.messages];
    const remoteWorks = [...localSnapshot.works];
    const remoteAssignments = [...localSnapshot.assignments];
    const remoteAttentions = [...localSnapshot.attentions];
    const attentionPlaceholders: ShareAttentionPlaceholder[] = [];
    const remoteArtifacts = [...localSnapshot.artifacts];
    const remoteRules = [...localSnapshot.rules];
    const remoteRoutines = [...localSnapshot.routines];
    const remoteMemories = [...localSnapshot.memories];
    const typing = { ...localSnapshot.typing };
    const chatActivity = { ...localSnapshot.chatActivity };
    const chatTools = { ...localSnapshot.chatTools };
    const threadHistory = { ...localSnapshot.threadHistory };
    const errors = { ...localSnapshot.errors };

    const visibleDevices: { hostId: string; online: boolean; revokedAt?: number }[] = [...this.directoryDevices,
      ...[...this.shares.receivedShares].map(([hostId, { home }]) => ({ hostId, online: home.online && this.relay?.isPeerOnline(hostId) === true }))];
    for (const dev of visibleDevices) {
      if (dev.hostId === this.identity.hostId || dev.revokedAt !== undefined) continue;
      const view = this.peerViews.get(dev.hostId);
      if (!view || view.accountScope !== this.accountScope()) continue;
      const peerOnline = dev.online && this.isConnected;
      const windows = this.prunePeerWindows(dev.hostId, view);
      for (const b of view.bots) {
        if (localBotIds.has(b.id) || !this.isVisiblePeerBot(b, dev.hostId)) continue;
        remoteBots.push({
          ...b,
          homeHostId: dev.hostId,
          ownershipStatus: peerOnline ? "remote_online" : "remote_offline",
        });
        localBotIds.add(b.id);
        if (!localThreadIds.has(b.threadId)) {
          localThreadIds.add(b.threadId);
          for (const t of view.threads) if (t.id === b.threadId) remoteThreads.push(t);
          const window = windows?.get(b.threadId);
          if (window) {
            for (const m of window.messages) remoteMessages.push(m);
            for (const a of window.attentions) remoteAttentions.push(a);
            if (window.attentionPlaceholders) attentionPlaceholders.push(...window.attentionPlaceholders);
            if (b.threadId in window.typing) typing[b.threadId] = window.typing[b.threadId]!;
            if (window.chatActivity && b.threadId in window.chatActivity) chatActivity[b.threadId] = window.chatActivity[b.threadId]!;
            if (window.chatTools && b.threadId in window.chatTools) chatTools[b.threadId] = window.chatTools[b.threadId]!;
            if (window.threadHistory && b.threadId in window.threadHistory) threadHistory[b.threadId] = window.threadHistory[b.threadId]!;
            if (b.threadId in window.errors) errors[b.threadId] = window.errors[b.threadId]!;
          }
        }
        for (const w of view.works) if (w.ownerBotId === b.id) remoteWorks.push(w);
        for (const a of view.assignments) if (a.brief.botId === b.id) remoteAssignments.push(a);
        const peerWorkIds = new Set(view.works.filter((w) => w.ownerBotId === b.id).map((w) => w.id));
        for (const art of view.artifacts) if (peerWorkIds.has(art.workId)) remoteArtifacts.push(art);
        for (const r of view.rules) if (r.botId === b.id) remoteRules.push(r);
        for (const r of view.routines) if (r.botId === b.id) remoteRoutines.push(r);
        for (const m of view.memories) if (m.botId === b.id) remoteMemories.push(m);
      }
    }

    const hosts: HostInfo[] = [
      selfHost,
      ...this.directoryDevices
        .filter((d) => d.hostId !== this.identity.hostId && d.revokedAt === undefined)
        .map((d): HostInfo => ({
          hostId: d.hostId,
          label: d.label,
          platform: d.platform,
          online: d.online && this.isConnected,
          transport: "relay",
          lastSeenAt: this.seenAt(d.hostId, d.online && this.isConnected, d.lastSeenAt),
          self: false,
          botCount: this.peerViews.get(d.hostId)?.bots.length ?? 0,
          ...(d.shareVersion ? { shareVersion: d.shareVersion } : {}),
          ...(this.panelV2Peers.has(d.hostId)
            ? { panelVersion: 2 as const }
            : this.panelPeers.has(d.hostId)
              ? { panelVersion: 1 as const }
              : {}),
          ...(this.routineV2Peers.has(d.hostId) ? { routineVersion: 2 as const } : {}),
          ...(this.syncedPeers.has(d.hostId) ? {} : { snapshotPending: true }),
        })),
    ];

    const migrations = this.migrations.jobViews();

    return {
      ...localSnapshot,
      bots: [...localBots, ...remoteBots],
      threads: remoteThreads,
      messages: remoteMessages,
      works: remoteWorks,
      assignments: remoteAssignments,
      attentions: remoteAttentions,
      ...(attentionPlaceholders.length ? { attentionPlaceholders } : {}),
      artifacts: remoteArtifacts,
      rules: remoteRules,
      routines: remoteRoutines,
      memories: remoteMemories,
      typing,
      chatActivity,
      chatTools,
      threadHistory,
      errors,
      localHost: {
        hostId: this.identity.hostId,
        label: this.identity.label,
        platform: this.identity.platform,
      },
      account: {
        loggedIn: Boolean(this.credentials),
        ...(this.credentials ? {
          coordinatorUrl: this.credentials.coordinatorUrl,
          email: this.credentials.email,
          accountId: this.credentials.accountId,
          shareVersion: 1,
        } : {}),
        connected: this.isConnected,
        ...(this.relay?.reconnecting ? { reconnecting: true } : {}),
        ...(this.lastAccountError ? { lastError: this.lastAccountError } : {}),
      },
      hosts,
      migrations,
    };
  }

  close(): void {
    if (this.previewPushTimer) {
      clearTimeout(this.previewPushTimer);
      this.previewPushTimer = undefined;
    }
    this.filePreviews.clear();
    this.closing = true;
    this.failPendingRpcForDisconnected("主机服务正在关闭");
    for (const [id, waiter] of this.pendingImages) {
      clearTimeout(waiter.timer);
      this.pendingImages.delete(id);
      waiter.reject(new Error("主机服务正在关闭"));
    }
    this.relay?.close();
    this.relay = undefined;
  }
}
