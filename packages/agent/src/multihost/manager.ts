import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  CHAT_RECENT_WINDOW, PEER_SYNC_VERSION, REMOTE_HISTORY_PAGE_SIZE, REMOTE_THREAD_CACHE_LIMIT, REMOTE_THREAD_CACHE_TTL_MS, isAttachmentSend, isChatSend, isSyncDigest,
  type AgentMessage,
  type Attention,
  type Bot,
  type BotOwnershipStatus,
  type BotPlacement,
  type ChatFile,
  type ChatFileUpload,
  type EventPayload,
  type FilePreview,
  type HostInfo,
  type HostMessage,
  type Message,
  type MigrationJobView,
  type Report,
  type ShareAttentionPlaceholder,
  type ShareGrant,
  type Snapshot,
  type ThreadHistorySummary,
  type ThreadRunState,
} from "../protocol.ts";
import { saveTransferredChatFile } from "../runtime/chat-files.ts";
import { readJson, writePrivateJson } from "../runtime/private-json.ts";
import { atomicWriteBytes, sha256Buffer, sha256Json } from "./bundle.ts";
import { coordinatorRequest, CoordinatorHttpError } from "./http-client.ts";
import { HostIdentityStore, resolveBootDecision, validateCoordinatorUrl } from "./identity.ts";
import { signAuthChallenge } from "./crypto.ts";
import { loginDevice } from "./device-session.ts";
import { compactDirectory, expandDirectory, directoryBot, emptyDirectory, ownerId, peerAttention, peerId, peerMessage, receiveDirectory, runningCounts, doneCounts, doneSummary, isDoneWork } from "./peer-directory.ts";
import type { PreviewPacket, PreviewRef } from "../preview.ts";
import type { PreviewReader } from "../runtime/preview-source.ts";
import { FilePreviews } from "./file-previews.ts";
import { PanelHub } from "./panel.ts";
import { decodeHostMessage, panelResult, previewRef } from "../wire.ts";
import { RelayClient } from "./relay-client.ts";
import { historyWindowDigest } from "./window-digest.ts";
import { assertGuestThread, grantPeer, guestMayAnswer, guestPrincipal, guestViewerMayAnswer, isGuestCommand, ownerOnly, projectShareHistory,
  sharedPreviewMessageId, shareUnavailable, shareWorkBelongsToBot, type GuestCommand, type GuestPrincipal, type GuestWriteCommand } from "./share-access.ts";
import { createShareProof, isShareCommand, parseShareLink, shareDisplayName, verifySharePreview, type ShareCommand } from "./share-link.ts";
import type {
  AbortReceipt,
  AccountCredentials,
  BootGateStatus,
  BotLeaseInfo,
  BotMigrationBundle,
  ControlPacket,
  CutoverReceipt,
  DeviceDirectoryEntry,
  DirectoryEntry,
  FreezeReceipt,
  HostIdentity,
  MigrationJobDisk,
  PeerBotView,
  PendingShareDeletion,
  RelayShareDirectory,
  RelaySharePreview,
} from "./types.ts";

const DEFAULT_BOOT_VERIFY_TIMEOUT_MS = 4_500;
const REMOTE_RPC_TIMEOUT_MS = 18_000;
const STAGED_MAX_CHUNKS_PER_STREAM = 8_192;

type ThreadDelta = Extract<EventPayload, { type: "thread.delta" }>;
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

type LeaseRegisterOutcome =
  | { status: "ACTIVE"; homeHostId: string; ownerEpoch: number; migratable: boolean }
  | { status: "NOT_MIGRATABLE"; homeHostId: string; ownerEpoch: number; migratable: false }
  | { status: "MIGRATING_FROZEN"; migrationId?: string; authoritative: BotLeaseInfo }
  | { status: "FENCED_OUT"; reason: string; authoritative: BotLeaseInfo };

type BulkReceiveBuffer = {
  streamId: string;
  fromHostId: string;
  channel: "image" | "migration";
  assetKind?: "bundle" | "image" | "workspace";
  assetName?: string;
  totalChunks: number;
  chunks: (Buffer | undefined)[];
  receivedCount: number;
};

type StagingSession = {
  migrationId: string;
  botId: string;
  fromHostId: string;
  toHostId: string;
  expectedEpoch: number;
  freezeReceipt: FreezeReceipt;
  totalAssets: number;
  totalBytes: number;
  bundleStreamId: string;
  stagedDir: string;
  verified: boolean;
  receivedAssets: number;
  bundle?: BotMigrationBundle;
  error?: string;
};

type PendingImageDownload = {
  resolve: (value: { mimeType: string; bytes: Buffer }) => void;
  reject: (err: Error) => void;
  streamId: string;
  hostId: string;
  mimeType?: string;
  totalBytes?: number;
  expectedSha256?: string;
  timer: ReturnType<typeof setTimeout>;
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
  private directoryLeases = new Map<string, BotLeaseInfo>();
  private ownedShares = new Map<string, RelayShareDirectory["owned"][number]>();
  private receivedShares = new Map<string, RelayShareDirectory["received"][number]>();
  private guestPeers = new Map<string, { grantId: string; epoch: number }>();
  private shareDeletions?: Promise<void>;
  private freshShareDirectory = false;
  private bootGates = new Map<string, { status: BootGateStatus; ownershipStatus: BotOwnershipStatus; reason?: string }>();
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
  private jobs = new Map<string, MigrationJobDisk>();
  private stagingByMigration = new Map<string, StagingSession>();
  private bulkBuffers = new Map<string, BulkReceiveBuffer>();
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
  private reconcileInFlight: Promise<void> | undefined;
  private previewPushTimer: ReturnType<typeof setTimeout> | undefined;
  private emitSnapshotInFlight = false;
  private emitSnapshotQueued = false;
  private emitSnapshotPendingBump = false;
  private readonly activeMigrationRequests = new Map<string, string>();

  constructor(bridge: AppMultihostBridge, options: MultiHostOptions = {}) {
    this.bridge = bridge;
    this.options = options;
    this.store = new HostIdentityStore(bridge.dataDir, options.env ?? bridge.hostGuardEnv);
    this.identity = this.store.ensureIdentity();
    this.filePreviews = new FilePreviews({ host: this.hostId, dataDir: bridge.dataDir, relay: () => this.relay,
      online: host => this.isConnected && this.relay?.isPeerOnline(host) === true,
      visible: ref => this.peerViews.get(ref.ownerHostId)?.bots.some(b => b.id === ref.botId && !b.hidden && (b.ownerEpoch ?? 0) === ref.ownerEpoch && this.isVisiblePeerBot(b, ref.ownerHostId)) ?? false,
      open: (ref, active, local) => bridge.openPreview(ref, active, { local }) });
    this.credentials = this.store.readAccount();
    for (const job of this.store.listMigrationJobs()) {
      this.jobs.set(job.migrationId, job);
    }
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
    await this.evaluateOfflineBootGates();
    if (!this.credentials) {
      await this.syncLocalOwnershipToLedger();
      return;
    }
    await this.startRelayAndVerifyBoot();
  }

  private async evaluateOfflineBootGates(): Promise<void> {
    const local = await this.bridge.readLocalState();
    const placementFile = this.store.readPlacementState();
    const guard = this.store.readHostGuard();
    const localStateCounter = placementFile.stateCounter ?? 0;
    this.bootGates.clear();

    for (const bot of local.snapshot.bots) {
      const placement = placementFile.bots[bot.id];
      const decision = resolveBootDecision({
        bot,
        localHostId: this.identity.hostId,
        placement,
        guard,
        localStateCounter,
        hasAccountCredentials: Boolean(this.credentials),
      });
      this.bootGates.set(bot.id, {
        status: decision.bootGate,
        ownershipStatus: decision.ownershipStatus,
        ...(decision.reason ? { reason: decision.reason } : {}),
      });
    }
  }

  private async syncLocalOwnershipToLedger(): Promise<void> {
    const local = await this.bridge.readLocalState();
    const placementFile = this.store.readPlacementState();
    const guard = this.store.readHostGuard();
    const updates = new Map<
      string,
      {
        homeHostId?: string;
        ownerEpoch?: number;
        placement?: BotPlacement;
        migratable?: boolean;
        ownershipStatus?: BotOwnershipStatus;
      }
    >();
    const knownRemote = new Set(local.knownRemoteBotIds);
    for (const view of this.peerViews.values()) {
      for (const b of view.bots) if (b.migratable) knownRemote.add(b.id);
    }
    for (const lease of this.directoryLeases.values()) {
      if (lease.homeHostId !== this.identity.hostId) knownRemote.add(lease.botId);
    }
    for (const job of this.jobs.values()) {
      if (job.role === "source" && job.state === "COMPLETED") knownRemote.add(job.botId);
    }

    for (const bot of local.snapshot.bots) {
      const gate = this.bootGates.get(bot.id);
      const placement = placementFile.bots[bot.id];
      const guarded = guard.migratableBots[bot.id];
      const migratable = Boolean(bot.migratable || placement?.migratable || guarded?.migratable);
      updates.set(bot.id, {
        homeHostId: placement?.homeHostId || bot.homeHostId || this.identity.hostId,
        ownerEpoch: Math.max(placement?.ownerEpoch ?? 0, bot.ownerEpoch ?? 0, guarded?.maxEpochSeen ?? 0),
        placement: placement?.placement ?? bot.placement ?? "active",
        migratable,
        ownershipStatus: gate?.ownershipStatus ?? (migratable ? "offline_unverified" : "active"),
      });
    }
    await this.bridge.syncLocalBotsMetadata(updates, [...knownRemote]);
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
      await this.evaluateOfflineBootGates();
      // Any bot left in PENDING_LEASE_VERIFY becomes OFFLINE_UNVERIFIED_LOCKED until online verify runs.
      for (const [botId, gate] of this.bootGates) {
        if (gate.status === "PENDING_LEASE_VERIFY") {
          this.bootGates.set(botId, {
            status: "OFFLINE_UNVERIFIED_LOCKED",
            ownershipStatus: "offline_unverified",
            reason: "启动时无法连接协调服务核验权威归属，已进入只读锁定；联网后可点击「重新核验」。",
          });
        }
      }
      await this.syncLocalOwnershipToLedger();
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
          this.freshShareDirectory = false;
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
          this.clearShareSession();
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
          this.directoryLeases.clear();
          for (const lease of update.leases) {
            this.directoryLeases.set(lease.botId, lease);
          }
          for (const d of update.devices) {
            if (d.hostId === this.identity.hostId || !d.online || d.revokedAt !== undefined) continue;
            const view = this.peerViews.get(d.hostId);
            const leasedToHost = update.leases.filter((l) => l.homeHostId === d.hostId && l.placement !== "archived_out");
            const missingLeased = leasedToHost.some((l) => !view?.bots.some((b) => b.id === l.botId));
            const staleInView = view?.bots.some((b) => {
              const auth = this.directoryLeases.get(b.id);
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
          this.directoryLeases.set(botId, lease);
          void this.handleLeaseChanged(botId, lease).catch(() => {});
        },
        onShareDirectory: update => {
          if (this.credentials === session && !this.closing) this.updateShareDirectory(update);
        },
        onShareRevoked: grant => {
          if (this.credentials === session && !this.closing) this.removeShare(grant);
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
            void this.handleIncomingBulkChunk({ ...chunkEvent, channel: chunkEvent.channel }).catch(() => {});
        },
        onBulkError: ({ streamId, code, message }) => {
          if (streamId) {
            const pendingImg = this.pendingImages.get(streamId);
            if (pendingImg) {
              clearTimeout(pendingImg.timer);
              this.pendingImages.delete(streamId);
              pendingImg.reject(new Error(message ?? `图片传输失败：${code}`));
            }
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
    for (const hostId of this.peerDirectoryProofs.keys()) if (!this.receivedShares.has(hostId) && !authorized.has(hostId)) this.peerDirectoryProofs.delete(hostId);
    for (const hostId of this.peerWindows.keys()) if (!this.receivedShares.has(hostId) && !authorized.has(hostId)) {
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

  private updateShareDirectory(directory: RelayShareDirectory): void {
    this.freshShareDirectory = true;
    const nextOwned = new Map(directory.owned.map(entry => [entry.grant.grantId, entry]));
    const nextReceived = new Map(directory.received.map(entry => [grantPeer(entry.grant.grantId), entry]));
    for (const [id, entry] of this.ownedShares) {
      if (!nextOwned.has(id)) this.removeShare({ ...entry.grant, revokedAt: Date.now(), revokedBy: "owner" });
    }
    for (const [peer, entry] of this.receivedShares) {
      if (!nextReceived.has(peer)) this.removeShare({ ...entry.grant, revokedAt: Date.now(), revokedBy: "owner" });
    }
    this.ownedShares = nextOwned;
    const nextGuests = new Map<string, { grantId: string; epoch: number }>();
    for (const { grant, homeHostId, ownerEpoch, devices } of nextOwned.values()) {
      if (homeHostId !== this.hostId) continue;
      for (const { hostId } of devices) nextGuests.set(grantPeer(grant.grantId, hostId), { grantId: grant.grantId, epoch: ownerEpoch });
    }
    for (const [peer, previous] of this.guestPeers) {
      if (nextGuests.get(peer)?.epoch !== previous.epoch) this.clearSharePeer(peer);
    }
    this.guestPeers = nextGuests;
    const previousReceived = this.receivedShares;
    this.receivedShares = nextReceived;
    for (const [peer, { card, home, grant }] of nextReceived) {
      const previous = previousReceived.get(peer);
      if (previous && (previous.home.hostId !== home.hostId || previous.home.ownerEpoch !== home.ownerEpoch)) {
        const selected = this.activePeerThreads.get(peer);
        this.clearSharePeer(peer);
        if (selected) this.activePeerThreads.set(peer, selected);
      }
      const botId = peerId(peer, grant.botId), threadId = peerId(peer, `dm:${grant.botId}`);
      const current = this.peerViews.get(peer);
      const bot: Bot = {
        id: botId, threadId, name: card.name, color: card.color, shape: card.shape,
        instructions: "", folders: [], workspace: "", modelConfigId: "", ownerEpoch: home.ownerEpoch, homeHostId: peer,
        ...(current?.bots[0] ? { ...current.bots[0], ownerEpoch: home.ownerEpoch } : {}),
        share: { role: "guest", grantId: grant.grantId, ownerAccountId: grant.ownerAccountId, ownerName: grant.ownerName, hostLabel: card.hostLabel },
      };
      if (!home.online) {
        this.syncedPeers.delete(peer);
        this.panelPeers.delete(peer);
      }
      if (!this.syncedPeers.has(peer)) {
        delete bot.runningWorkCount;
        delete bot.doneWorkCount;
        delete bot.recentDoneWorkIds;
      }
      const view = emptyDirectory(peer, card.hostLabel, current?.seq ?? 0, [bot]);
      view.accountScope = this.accountScope();
      this.peerViews.set(peer, view);
      if (home.online) {
        this.filePreviews.capable.add(peer);
        if (!this.syncedPeers.has(peer)) void this.syncSharedDirectory(peer, home.ownerEpoch).catch(() => {});
        this.resumePeerThread(peer, view);
      } else {
        this.recentRequests.delete(peer);
        this.filePreviews.revoke(peer);
      }
    }
    this.persistShareCounts();
    this.emitMergedSnapshotNow();
  }

  private async syncSharedDirectory(peer: string, epoch: number): Promise<void> {
    if (this.directoryRequests.has(peer)) return;
    const requestId = `share-dir:${randomUUID()}`;
    const pending = this.sendRpc(peer, requestId, { kind: "directory.sync.req", requestId, directoryVersion: 2,
      panelVersion: 1, previewVersion: 1, syncVersion: 1 }, 8_000).then(() => {
        const view = this.peerViews.get(peer);
        return view?.bots[0]?.ownerEpoch === epoch && this.syncedPeers.has(peer) ? view : undefined;
      });
    this.directoryRequests.set(peer, pending);
    try { await pending; } finally { if (this.directoryRequests.get(peer) === pending) this.directoryRequests.delete(peer); }
  }

  private applySharedDirectory(peer: string, packet: Extract<ControlPacket, { kind: "share.directory.res" }>): void {
    const entry = this.receivedShares.get(peer), view = this.peerViews.get(peer), current = view?.bots[0];
    const b = packet.bot;
    if (!this.freshShareDirectory || !entry || !view || !current || !b || !this.relay?.isPeerOnline(peer) ||
        b.id !== entry.grant.botId || b.threadId !== `dm:${b.id}` || b.ownerEpoch !== entry.home.ownerEpoch ||
        b.ownerEpoch !== current.ownerEpoch || !Number.isSafeInteger(packet.seq) || packet.seq < 0 ||
        this.syncedPeers.has(peer) && packet.seq < view.seq ||
        typeof b.name !== "string" || typeof b.color !== "string" || typeof b.shape !== "string") return;
    const { runningWorkCount: _running, doneWorkCount: _done, recentDoneWorkIds: _ids, ...bot } = current;
    const { name, color, shape, runningWorkCount, createdAt, lastReplyAt } = b;
    const replied = Math.max(bot.lastReplyAt ?? 0, Number.isFinite(lastReplyAt) ? lastReplyAt! : 0);
    this.peerViews.set(peer, { ...view, seq: packet.seq, bots: [{ ...bot, name, color, shape,
      ...(runningWorkCount !== undefined && Number.isSafeInteger(runningWorkCount) && runningWorkCount >= 0 ? { runningWorkCount } : {}),
      ...(createdAt !== undefined && Number.isFinite(createdAt) ? { createdAt } : {}), ...(replied ? { lastReplyAt: replied } : {}),
      ...(packet.panelVersion === 1 || packet.panelVersion === 2 ? doneSummary(b) : {}),
    }] });
    this.syncedPeers.add(peer);
    this.peerDirectoryProofs.set(peer, "share-v1");
    if (packet.panelVersion === 1 || packet.panelVersion === 2) this.panelPeers.add(peer);
    else this.panelPeers.delete(peer);
    if (packet.panelVersion === 2) this.panelV2Peers.add(peer);
    else this.panelV2Peers.delete(peer);
    this.emitMergedSnapshotNow();
  }

  private persistShareCounts(): void {
    const counts = new Map<string, number>();
    for (const { grant, homeHostId } of this.ownedShares.values()) {
      if (homeHostId === this.hostId) counts.set(grant.botId, (counts.get(grant.botId) ?? 0) + 1);
    }
    void this.bridge.syncLocalShareCounts?.(counts).catch(() => {});
  }

  private clearSharePeer(peer: string): void {
    this.filePreviews.revoke(peer);
    this.panels.forget(peer);
    this.panelPeers.delete(peer);
    this.panelV2Peers.delete(peer);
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
    for (const [id, pending] of this.pendingRpc) {
      if (pending.targetHostId !== peer) continue;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(id);
      pending.reject(shareUnavailable());
    }
    for (const [id, pending] of this.pendingImages) {
      if (pending.hostId !== peer) continue;
      clearTimeout(pending.timer);
      this.pendingImages.delete(id);
      this.bulkBuffers.delete(id);
      pending.reject(shareUnavailable());
    }
  }

  private clearShareSession(): void {
    this.freshShareDirectory = false;
    for (const peer of [...this.receivedShares.keys(), ...this.guestPeers.keys()]) this.clearSharePeer(peer);
    this.ownedShares.clear();
    this.receivedShares.clear();
    this.guestPeers.clear();
  }

  private removeShare(grant: ShareGrant, requestId?: string): void {
    this.relay?.forgetShare(grant.grantId);
    const wasOwned = this.ownedShares.delete(grant.grantId);
    const peer = grantPeer(grant.grantId), wasReceived = this.receivedShares.delete(peer);
    for (const [viewer, scope] of this.guestPeers) if (scope.grantId === grant.grantId) {
      this.guestPeers.delete(viewer);
      this.clearSharePeer(viewer);
    }
    if (wasReceived) this.clearSharePeer(peer);
    if (wasOwned) this.persistShareCounts();
    if (!wasOwned && !wasReceived && !requestId) return;
    const viewer = this.credentials?.accountId === grant.guestAccountId;
    const message = wasReceived && grant.revokedBy !== "guest" ? `${grant.ownerName} 已停止分享「${grant.botName}」` : undefined;
    this.bridge.emitRaw({ type: "share.revoked", seq: this.nextEmitSeq(this.lastLocalSeq), grant,
      botId: viewer ? peerId(peer, grant.botId) : grant.botId, threadId: viewer ? peerId(peer, `dm:${grant.botId}`) : `dm:${grant.botId}`,
      ...(requestId ? { requestId } : {}), ...(message ? { message } : {}) });
    this.emitMergedSnapshotNow();
  }

  principalForGuestMessage(message: Message): GuestPrincipal | undefined {
    const entry = message.shareGrantId ? this.ownedShares.get(message.shareGrantId) : undefined;
    if (!entry || message.author.kind !== "person" || message.author.id !== `acct:${entry.grant.guestAccountId}` ||
      message.threadId !== `dm:${entry.grant.botId}` || entry.homeHostId !== this.hostId) return undefined;
    return guestPrincipal(entry.grant, () => this.isConnected && this.ownedShares.get(entry.grant.grantId)?.homeHostId === this.hostId);
  }

  pendingGuestApproval(grantId: string, attention: Attention): "pending-directory" | "revoked" | "active" {
    if (!this.isConnected || !this.freshShareDirectory) return this.isLoggedIn ? "pending-directory" : "revoked";
    const entry = this.ownedShares.get(grantId);
    return entry && guestMayAnswer(guestPrincipal(entry.grant, () => entry.homeHostId === this.hostId), attention) ? "active" : "revoked";
  }

  sharedOwnerName(botId: string): string | undefined {
    const entry = [...this.ownedShares.values()].find(({ grant, homeHostId }) => grant.botId === botId && homeHostId === this.hostId);
    return entry?.grant.ownerName;
  }

  shareDeletionFor(bot: Bot): PendingShareDeletion | undefined {
    const guard = this.store.readHostGuard();
    const accountId = this.credentials?.accountId ?? guard.boundAccountId;
    const coordinatorUrl = this.credentials?.coordinatorUrl ?? guard.boundCoordinatorUrl;
    return accountId && coordinatorUrl ? { botId: bot.id, ownerEpoch: bot.ownerEpoch ?? 0, accountId, coordinatorUrl } : undefined;
  }

  async flushShareDeletions(): Promise<void> {
    if (this.shareDeletions) return this.shareDeletions;
    const credentials = this.credentials;
    if (!credentials || !this.isConnected || !this.bridge.pendingShareDeletions) return;
    this.shareDeletions = (async () => {
      for (const deletion of await this.bridge.pendingShareDeletions!()) {
        if (credentials !== this.credentials || !this.isConnected) return;
        if (deletion.accountId !== credentials.accountId || deletion.coordinatorUrl !== credentials.coordinatorUrl) continue;
        try {
          await coordinatorRequest({ baseUrl: credentials.coordinatorUrl, path: "/api/v1/shares/bot-deleted", method: "POST",
            token: credentials.deviceToken, body: { botId: deletion.botId, ownerEpoch: deletion.ownerEpoch } });
        } catch (e) {
          if (!(e instanceof CoordinatorHttpError) || e.code !== "SHARE_HOME_REQUIRED") throw e;
          // A migration moved this lease away before the old copy's deletion reached the coordinator.
        }
        await this.bridge.completeShareDeletion?.(deletion);
      }
    })();
    try { await this.shareDeletions; } finally { delete this.shareDeletions; }
  }

  private async handleShareCommand(cmd: ShareCommand): Promise<void> {
    const credentials = this.credentials, relay = this.relay;
    if (!credentials) throw new CoordinatorHttpError(401, "SHARE_LOGIN_REQUIRED", "登录账号后可以分享或导入 Bot");
    const request = <T extends Record<string, unknown>>(action: string, body?: Record<string, unknown>) => coordinatorRequest<T>({
      baseUrl: credentials.coordinatorUrl, path: `/api/v1/shares/${action}`, method: body ? "POST" : "GET",
      token: credentials.deviceToken, ...(body ? { body } : {}),
    });
    const { requestId } = cmd;
    let event: EventPayload | undefined;
    switch (cmd.type) {
      case "share.create": {
        const found = await this.bridge.findLocalBot?.(cmd.botId);
        if (!found?.bot || found.bot.threadId !== `dm:${cmd.botId}`) throw new CoordinatorHttpError(403, "SHARE_HOME_REQUIRED", "请在 Bot 的归属电脑上分享");
        const { id: botId, name, shape, color, ownerEpoch = 0 } = found.bot;
        this.assertLocalTarget(found.bot, ownerEpoch);
        await this.flushShareDeletions();
        const proof = createShareProof({ botId, name, shape, color, ownerName: shareDisplayName(credentials.email), hostLabel: this.identity.label }, ownerEpoch, credentials, this.identity);
        const { inviteId, expiresAt } = await request<{ inviteId: string; expiresAt: number }>("create", proof.body);
        event = { type: "share.created", requestId, botId, link: `deepbot://share/${inviteId}#${proof.secret}.${proof.hostKeyFp}`, expiresAt };
        break;
      }
      case "share.inspect":
      case "share.redeem": {
        const link = parseShareLink(cmd.link, credentials.coordinatorUrl);
        const { inviteId, secret, hostKeyFp } = link;
        const { preview } = await request<{ preview: RelaySharePreview }>("inspect", { inviteId, secret });
        verifySharePreview(preview, link);
        if (cmd.type === "share.inspect") {
          event = { type: "share.inspected", requestId, preview: { ownerAccountId: preview.ownerAccountId, card: preview.card,
            expiresAt: preview.expiresAt, remainingSeconds: preview.remainingSeconds, online: preview.home.online } };
          break;
        }
        if (!relay) throw shareUnavailable();
        relay.beginShareRedeem();
        let pin: { grantId: string; home: RelaySharePreview["home"] } | undefined;
        try {
          const result = await request<{ grant: ShareGrant; preview: RelaySharePreview; existing: boolean }>("redeem", { inviteId, secret, hostKeyFp });
          const { grant, existing } = result;
          if (grant.ownerAccountId !== preview.ownerAccountId || grant.botId !== preview.card.botId || grant.guestAccountId !== credentials.accountId) throw shareUnavailable();
          pin = { grantId: grant.grantId, home: preview.home };
          verifySharePreview(result.preview, link);
          event = { type: "share.redeemed", requestId, grant, existing, botId: peerId(grantPeer(grant.grantId), grant.botId) };
        } finally {
          relay.finishShareRedeem(pin?.grantId, pin?.home);
        }
        break;
      }
      case "share.revoke": {
        const { grant } = await request<{ grant: ShareGrant }>("revoke", { grantId: cmd.grantId });
        if (credentials !== this.credentials) throw shareUnavailable();
        this.removeShare(grant, requestId);
        break;
      }
      case "share.list": {
        const { owned, received } = await request<{ owned: ShareGrant[]; received: ShareGrant[] }>("list");
        const filtered = cmd.botId ? owned.filter(g => g.botId === cmd.botId && this.ownedShares.get(g.grantId)?.homeHostId === this.hostId) : owned;
        event = { type: "share.listed", requestId, owned: filtered, received: cmd.botId ? [] : received };
        break;
      }
    }
    if (credentials !== this.credentials) throw shareUnavailable();
    const seq = this.nextEmitSeq(this.lastLocalSeq);
    if (event) this.bridge.emitRaw({ ...event, seq });
    this.bridge.emitRaw({ type: "ack", requestId, seq });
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
      this.bulkBuffers.delete(streamId);
      waiter.reject(new Error(message));
    }
  }

  private async recoverStagedTargets(): Promise<void> {
    const stagingRoot = join(this.bridge.dataDir, "staging");
    if (!existsSync(stagingRoot)) return;
    for (const migId of readdirSync(stagingRoot)) {
      const stagedDir = join(stagingRoot, migId);
      const metaPath = join(stagedDir, "staging-meta.json");
      if (!existsSync(metaPath)) continue;
      let meta: Omit<StagingSession, "verified" | "receivedAssets" | "bundle" | "error">;
      try {
        const raw = readJson(metaPath);
        if (!raw || typeof raw !== "object") continue;
        meta = raw as Omit<StagingSession, "verified" | "receivedAssets" | "bundle" | "error">;
      } catch {
        continue;
      }
      if (meta.toHostId !== this.identity.hostId || meta.freezeReceipt?.inFlightCount !== 0) continue;
      const lease = this.directoryLeases.get(meta.botId);
      if (!lease || lease.homeHostId !== this.identity.hostId || lease.ownerEpoch < meta.expectedEpoch + 1) continue;
      const session: StagingSession = {
        ...meta,
        stagedDir,
        verified: false,
        receivedAssets: meta.totalAssets,
      };
      const check = verifyStagedSession(session);
      if (!check.ok || !session.bundle) continue;
      session.verified = true;
      this.stagingByMigration.set(migId, session);
      await this.activateStagedOnTarget(session, {
        migrationId: migId,
        botId: meta.botId,
        fromHostId: meta.fromHostId,
        homeHostId: lease.homeHostId,
        ownerEpoch: lease.ownerEpoch,
        committedAt: lease.updatedAt,
      }).catch(() => {});
    }
  }

  async reconcileWithCoordinator(): Promise<void> {
    if (this.reconcileInFlight) return this.reconcileInFlight;
    this.reconcileInFlight = (async () => {
      if (!this.credentials) return;
      const leaseRes = await coordinatorRequest<{ leases: BotLeaseInfo[]; devices: DeviceDirectoryEntry[] }>({
        baseUrl: this.credentials.coordinatorUrl,
        path: "/api/v1/leases",
        method: "GET",
        token: this.credentials.deviceToken,
      });
      this.updateDirectoryDevices(leaseRes.devices);
      this.relay?.updateDevices(leaseRes.devices);
      this.directoryLeases.clear();
      for (const lease of leaseRes.leases) {
        this.directoryLeases.set(lease.botId, lease);
      }

      await this.recoverStagedTargets();
      const local = await this.bridge.readLocalState();
      const placementFile = this.store.readPlacementState();
      const guard = this.store.readHostGuard();

      // Reconcile any interrupted source migration jobs (including CUTOVER_UNKNOWN).
      for (const job of this.jobs.values()) {
        if (job.role !== "source") continue;
        if (
          job.state === "CUTOVER_UNKNOWN" ||
          job.state === "CUTOVER_PENDING" ||
          job.state === "SOURCE_ARCHIVING_AND_EVICTING"
        ) {
          const lease = this.directoryLeases.get(job.botId);
          if (lease && (lease.homeHostId !== this.identity.hostId || lease.ownerEpoch > job.expectedEpoch)) {
            await this.finalizeSourceEviction(job, {
              migrationId: job.migrationId,
              botId: job.botId,
              fromHostId: this.identity.hostId,
              homeHostId: lease.homeHostId,
              ownerEpoch: lease.ownerEpoch,
              committedAt: Date.now(),
            });
          } else if (job.state === "CUTOVER_UNKNOWN") {
            // Stay frozen while awaiting explicit abort or verify.
            this.store.upsertBotPlacement({
              botId: job.botId,
              homeHostId: this.identity.hostId,
              ownerEpoch: job.expectedEpoch,
              placement: "migrating_out",
              migratable: true,
              activeMigrationId: job.migrationId,
              ...(job.freezeReceipt ? { freezeReceipt: job.freezeReceipt } : {}),
              updatedAt: Date.now(),
            });
          }
        }
      }

      const registerItems: {
        botId: string;
        ownerEpoch: number;
        migratable: boolean;
        placement: "active" | "migrating_out" | "archived_out";
        activeMigrationId?: string;
      }[] = [];

      const evictedAfterFence: { botId: string; migrationId: string; homeHostId: string; ownerEpoch: number }[] = [];

      const reloaded = await this.bridge.readLocalState();
      for (const bot of reloaded.snapshot.bots) {
        const placement = placementFile.bots[bot.id];
        const guardBot = guard.migratableBots[bot.id];
        const promoted = guard.promotedSourceBots[bot.id] ?? (placement?.promotedToBotId ? { newBotId: placement.promotedToBotId } : undefined);
        const authoritative = (bot.migratable || placement?.migratable || guardBot) ? this.directoryLeases.get(bot.id) : undefined;

        if (promoted) {
          this.bootGates.set(bot.id, {
            status: "PROMOTED_SUPERSEDED",
            ownershipStatus: "promoted_superseded",
            reason: `该 Bot 已升级为可迁移实例（${promoted.newBotId}），旧副本已封存。`,
          });
          evictedAfterFence.push({
            botId: bot.id,
            migrationId: `promote-fence-${bot.id}`,
            homeHostId: this.identity.hostId,
            ownerEpoch: 0,
          });
          continue;
        }

        const isMigratable = Boolean(bot.migratable || placement?.migratable || guardBot?.migratable || authoritative?.migratable);
        const localEpoch = Math.max(bot.ownerEpoch ?? 0, placement?.ownerEpoch ?? 0, guardBot?.maxEpochSeen ?? 0);

        if (authoritative) {
          if (authoritative.homeHostId !== this.identity.hostId || authoritative.ownerEpoch > localEpoch) {
            this.bootGates.set(bot.id, {
              status: "FENCED_OUT",
              ownershipStatus: "fenced_out",
              reason: `Bot 权威宿主已为 ${authoritative.homeHostId}（epoch ${authoritative.ownerEpoch}），本机旧副本已自动封存。`,
            });
            evictedAfterFence.push({
              botId: bot.id,
              migrationId: authoritative.activeMigrationId ?? `fenced-${bot.id}-${Date.now()}`,
              homeHostId: authoritative.homeHostId,
              ownerEpoch: authoritative.ownerEpoch,
            });
            continue;
          }
          if (authoritative.placement === "migrating_out" || placement?.placement === "migrating_out") {
            this.bootGates.set(bot.id, {
              status: "FROZEN_MIGRATING",
              ownershipStatus: "frozen_migrating",
              reason: "迁移切换尚未完成或结果待确认，保持持久冻结。",
            });
            this.store.upsertBotPlacement({
              botId: bot.id,
              homeHostId: this.identity.hostId,
              ownerEpoch: authoritative.ownerEpoch,
              placement: "migrating_out",
              migratable: true,
              ...(authoritative.activeMigrationId ? { activeMigrationId: authoritative.activeMigrationId } : {}),
              updatedAt: Date.now(),
            });
            continue;
          }
          this.bootGates.set(bot.id, { status: "ACTIVE", ownershipStatus: "active" });
          this.store.upsertBotPlacement({
            botId: bot.id,
            homeHostId: this.identity.hostId,
            ownerEpoch: authoritative.ownerEpoch,
            placement: "active",
            migratable: true,
            updatedAt: Date.now(),
          });
          continue;
        }

        if (isMigratable) {
          const effectiveEpoch = Math.max(1, localEpoch);
          registerItems.push({
            botId: bot.id,
            ownerEpoch: effectiveEpoch,
            migratable: true,
            placement: placement?.placement === "migrating_out" ? "migrating_out" : "active",
            ...(placement?.activeMigrationId ? { activeMigrationId: placement.activeMigrationId } : {}),
          });
        } else {
          // Non-migratable local-only Bot: verify if snapshot rollback happened before login.
          const rollbackDetected =
            (placementFile.stateCounter ?? 0) < guard.minStateCounter;
          if (rollbackDetected) {
            this.bootGates.set(bot.id, {
              status: "OFFLINE_UNVERIFIED_LOCKED",
              ownershipStatus: "offline_unverified",
              reason: "检测到旧目录快照回滚，已锁定执行；当前账号已联网，可点击「重新核验」确认是否继续使用。",
            });
          } else {
            this.bootGates.set(bot.id, { status: "ACTIVE", ownershipStatus: "active" });
          }
        }
      }

      // Evict fenced or promoted leftover copies from active zone safely.
      for (const item of evictedAfterFence) {
        this.store.upsertBotPlacement({
          botId: item.botId,
          homeHostId: item.homeHostId,
          ownerEpoch: item.ownerEpoch,
          placement: "archived_out",
          migratable: true,
          updatedAt: Date.now(),
        });
        await this.bridge.archiveAndEvictBot({
          botId: item.botId,
          migrationId: item.migrationId,
          targetHostId: item.homeHostId,
          targetEpoch: item.ownerEpoch,
        });
      }

      if (registerItems.length > 0 && this.credentials) {
        const regRes = await coordinatorRequest<{
          results: Record<string, LeaseRegisterOutcome>;
        }>({
          baseUrl: this.credentials.coordinatorUrl,
          path: "/api/v1/leases/register",
          method: "POST",
          token: this.credentials.deviceToken,
          body: { bots: registerItems },
        });
        for (const [botId, outcome] of Object.entries(regRes.results)) {
          if (outcome.status === "FENCED_OUT") {
            const auth = outcome.authoritative;
            this.directoryLeases.set(botId, auth);
            this.bootGates.set(botId, {
              status: "FENCED_OUT",
              ownershipStatus: "fenced_out",
              reason: `Bot 权威宿主为 ${auth.homeHostId}，本机旧副本已自动封存。`,
            });
            await this.bridge.archiveAndEvictBot({
              botId,
              migrationId: `fenced-reg-${botId}-${Date.now()}`,
              targetHostId: auth.homeHostId,
              targetEpoch: auth.ownerEpoch,
            });
          } else if (outcome.status === "MIGRATING_FROZEN") {
            const auth = outcome.authoritative;
            this.directoryLeases.set(botId, auth);
            this.bootGates.set(botId, {
              status: "FROZEN_MIGRATING",
              ownershipStatus: "frozen_migrating",
              reason: "Bot 正处于迁移冻结状态，等待提交确认或安全中止。",
            });
            this.store.upsertBotPlacement({
              botId,
              homeHostId: auth.homeHostId,
              ownerEpoch: auth.ownerEpoch,
              placement: "migrating_out",
              migratable: true,
              ...(outcome.migrationId ? { activeMigrationId: outcome.migrationId } : {}),
              updatedAt: Date.now(),
            });
          } else if (outcome.status === "ACTIVE") {
            this.directoryLeases.set(botId, {
              accountId: this.credentials.accountId,
              botId,
              homeHostId: outcome.homeHostId,
              ownerEpoch: outcome.ownerEpoch,
              migratable: outcome.migratable,
              placement: "active",
              updatedAt: Date.now(),
            });
            this.bootGates.set(botId, { status: "ACTIVE", ownershipStatus: "active" });
            this.store.upsertBotPlacement({
              botId,
              homeHostId: this.identity.hostId,
              ownerEpoch: outcome.ownerEpoch,
              placement: "active",
              migratable: outcome.migratable,
              updatedAt: Date.now(),
            });
          } else {
            // NOT_MIGRATABLE: local-only bot permitted to stay active.
            this.bootGates.set(botId, { status: "ACTIVE", ownershipStatus: "active" });
          }
        }
      }

      await this.syncLocalOwnershipToLedger();

      // Fetch PeerBotView for all currently online peers.
      for (const dev of this.directoryDevices) {
        if (dev.hostId !== this.identity.hostId && dev.online && dev.revokedAt === undefined) {
          void this.syncPeerSnapshot(dev.hostId).catch(() => {});
        }
      }

      this.emitMergedSnapshotNow();
    })();
    try {
      await this.reconcileInFlight;
    } finally {
      this.reconcileInFlight = undefined;
    }
  }

  private async handleLeaseChanged(botId: string, lease: BotLeaseInfo): Promise<void> {
    const local = await this.bridge.readLocalState();
    const localBot = local.snapshot.bots.find((b) => b.id === botId);
    if (localBot && (localBot.migratable || this.store.readHostGuard().migratableBots[botId]) && lease.homeHostId !== this.identity.hostId) {
      const sourceJob = [...this.jobs.values()].find(
        (j) => j.role === "source" && j.botId === botId && j.state !== "COMPLETED",
      );
      if (sourceJob) {
        await this.finalizeSourceEviction(sourceJob, {
          migrationId: sourceJob.migrationId,
          botId,
          fromHostId: this.identity.hostId,
          homeHostId: lease.homeHostId,
          ownerEpoch: lease.ownerEpoch,
          committedAt: Date.now(),
        });
      } else {
        this.bootGates.set(botId, {
          status: "FENCED_OUT",
          ownershipStatus: "fenced_out",
          reason: `Bot 权威宿主已切换为 ${lease.homeHostId}`,
        });
        await this.bridge.archiveAndEvictBot({
          botId,
          migrationId: lease.activeMigrationId ?? `fenced-${botId}-${Date.now()}`,
          targetHostId: lease.homeHostId,
          targetEpoch: lease.ownerEpoch,
        });
        await this.syncLocalOwnershipToLedger();
      }
    }
    this.emitMergedSnapshotNow();
  }

  assertBotExecutable(bot: Pick<Bot, "id" | "migratable">): void {
    const gate = this.bootGates.get(bot.id);
    if (gate) {
      if (gate.status === "ACTIVE") return;
      if (gate.status === "FROZEN_MIGRATING") {
        throw new Error(`BOT_FROZEN_MIGRATING:${gate.reason ?? "Bot 正在迁移或冻结确认中，禁止本地执行"}`);
      }
      if (gate.status === "FENCED_OUT" || gate.status === "PROMOTED_SUPERSEDED") {
        throw new Error(`BOT_FENCED_OUT:${gate.reason ?? "该 Bot 已迁走或被升级副本替代，本机禁止执行"}`);
      }
      throw new Error(`BOT_UNVERIFIED_READONLY:${gate.reason ?? "Bot 尚未通过权威宿主核验，当前仅可只读查看"}`);
    }
    const placement = this.store.readPlacementState().bots[bot.id];
    if (placement?.placement === "migrating_out") {
      throw new Error("BOT_FROZEN_MIGRATING:Bot 正在迁移冻结中");
    }
    if (placement?.placement === "archived_out" || (placement?.homeHostId && placement.homeHostId !== this.identity.hostId)) {
      throw new Error("BOT_FENCED_OUT:Bot 已迁离本机");
    }
    if (bot.migratable && !this.directoryLeases.has(bot.id) && this.credentials) {
      // Online verified lease may still be syncing unless already cleared once.
      const guard = this.store.readHostGuard();
      if (guard.migratableBots[bot.id] && !this.isConnected && !placement?.homeHostId) {
        throw new Error("BOT_UNVERIFIED_READONLY:可迁移 Bot 启动后尚未联网核验归属，当前仅只读");
      }
    }
  }

  async ensureNewBotLeaseOnCoordinator(botId: string): Promise<{
    migratable: boolean;
    ownerEpoch: number;
    homeHostId: string;
    placement: BotPlacement;
    ownershipStatus: BotOwnershipStatus;
  }> {
    if (!this.credentials || !this.isConnected) {
      return {
        migratable: false,
        ownerEpoch: 0,
        homeHostId: this.identity.hostId,
        placement: "active",
        ownershipStatus: "active",
      };
    }
    const res = await coordinatorRequest<{
      results: Record<string, LeaseRegisterOutcome>;
    }>({
      baseUrl: this.credentials.coordinatorUrl,
      path: "/api/v1/leases/register",
      method: "POST",
      token: this.credentials.deviceToken,
      body: {
        bots: [
          {
            botId,
            ownerEpoch: 1,
            migratable: true,
            placement: "active",
          },
        ],
      },
    });
    const outcome = res.results[botId];
    if (!outcome || outcome.status !== "ACTIVE" || outcome.homeHostId !== this.identity.hostId) {
      throw new Error("Bot 编号已被同一账号下的其他设备持有");
    }
    const lease: BotLeaseInfo = {
      accountId: this.credentials.accountId,
      botId,
      homeHostId: outcome.homeHostId,
      ownerEpoch: outcome.ownerEpoch,
      migratable: true,
      placement: "active",
      updatedAt: Date.now(),
    };
    this.directoryLeases.set(botId, lease);
    this.bootGates.set(botId, { status: "ACTIVE", ownershipStatus: "active" });
    this.store.upsertBotPlacement(
      {
        botId,
        homeHostId: this.identity.hostId,
        ownerEpoch: lease.ownerEpoch,
        placement: "active",
        migratable: true,
        updatedAt: Date.now(),
      },
      { bumpCounter: true },
    );
    return {
      migratable: true,
      ownerEpoch: lease.ownerEpoch,
      homeHostId: this.identity.hostId,
      placement: "active",
      ownershipStatus: "active",
    };
  }

  assertBotIdCanUpsert(botId: string, oldBot: Bot | undefined, requestedMigratable: boolean | undefined): void {
    const guard = this.store.readHostGuard();
    if (!oldBot && guard.promotedSourceBots[botId]) {
      throw new Error("该 Bot 编号曾升级为可迁移实例并替代停用，不能再次使用旧编号");
    }
    if (oldBot && !oldBot.migratable && requestedMigratable === true) {
      throw new Error("不能原地将仅本机 Bot 改为可迁移；请使用「升级为可迁移 Bot」创建新谱系");
    }
    if (oldBot && oldBot.migratable && requestedMigratable === false) {
      throw new Error("已具备可迁移资格的 Bot 不能降级为仅本机模式");
    }
  }

  async resolveCommandOwner(cmd: HostMessage): Promise<
    | { location: "local" }
    | { location: "multihost" }
    | { location: "remote"; targetHostId: string; expectedEpoch?: number }
  > {
    if (isShareCommand(cmd)) return { location: "multihost" };
    if (
      cmd.type === "preview.resolve" || cmd.type === "preview.release" || cmd.type === "panel.query" ||
      cmd.type === "account.login" ||
      cmd.type === "message.history.close" ||
      cmd.type === "account.logout" ||
      cmd.type === "host.rename" ||
      cmd.type === "host.revoke" ||
      cmd.type === "bot.promote" ||
      cmd.type === "bot.migrate" ||
      cmd.type === "bot.migrate.cancel" ||
      cmd.type === "bot.reverify"
    ) {
      return { location: "multihost" };
    }
    if (cmd.type === "message.image" || cmd.type === "message.open-file" || cmd.type === "message.reveal-file") {
      for (const peer of this.receivedShares.keys()) if (cmd.messageId.startsWith(peerId(peer, ""))) {
        return { location: "remote", targetHostId: peer };
      }
      if (cmd.messageId.startsWith("peer/share%3A")) throw shareUnavailable();
      const device = this.directoryDevices.find(d => d.hostId !== this.hostId && !d.revokedAt && cmd.messageId.startsWith(peerId(d.hostId, "")));
      if (device) return { location: "remote", targetHostId: device.hostId };
      const hasLocalMsg = this.bridge.hasLocalMessage
        ? await this.bridge.hasLocalMessage(cmd.messageId)
        : (await this.bridge.readLocalState()).snapshot.messages.some((m) => m.id === cmd.messageId);
      if (hasLocalMsg) {
        return { location: "local" };
      }
    }
    const botId = this.targetBotIdForCommand(cmd);
    if (cmd.type === "attention.reply" && !botId && cmd.attentionId.startsWith("peer/share%3A")) {
      for (const peer of this.receivedShares.keys()) if (cmd.attentionId.startsWith(peerId(peer, ""))) throw ownerOnly();
      throw shareUnavailable();
    }
    if (!botId) return { location: "local" };

    const hasBot = this.bridge.hasLocalBot
      ? await this.bridge.hasLocalBot(botId)
      : (await this.bridge.readLocalState()).snapshot.bots.some((b) => b.id === botId);
    if (hasBot) {
      return { location: "local" };
    }
    const remoteOwner = this.findRemoteHostForBot(botId);
    if (remoteOwner) {
      return {
        location: "remote",
        targetHostId: remoteOwner.hostId,
        ...(remoteOwner.ownerEpoch !== undefined ? { expectedEpoch: remoteOwner.ownerEpoch } : {}),
      };
    }
    if (botId.startsWith("peer/share%3A")) throw shareUnavailable();
    if (botId.startsWith("peer/")) throw new Error("远端设备不可用，请刷新后重试");
    return { location: "local" };
  }

  private targetBotIdForCommand(cmd: HostMessage): string | undefined {
    switch (cmd.type) {
      case "message.send":
      case "message.send-images":
      case "message.send-files":
        return cmd.botId;
      case "message.history":
        return this.findBotIdForThread(cmd.threadId);
      case "message.image":
      case "message.open-file":
      case "message.reveal-file":
        return this.findBotIdForMessage(cmd.messageId);
      case "attention.reply":
        return this.findBotIdForAttention(cmd.attentionId);
      case "work.cancel":
      case "work.reassign":
      case "work.open-herdr":
        return this.findBotIdForWork(cmd.workId);
      case "artifact.preview":
      case "artifact.open":
        return this.findBotIdForArtifact(cmd.artifactId);
      case "bot.upsert":
        return cmd.bot.id;
      case "bot.delete":
      case "bot.skill.set":
      case "bot.approval-policy.set":
        return cmd.botId;
      case "rule.upsert":
        return cmd.rule.botId;
      case "routine.upsert":
        return cmd.routine.botId;
      case "memory.upsert":
        return cmd.memory.botId;
      case "memory.delete":
        return this.findBotIdForMemory(cmd.memoryId);
      default:
        return undefined;
    }
  }

  private findBotIdForThread(threadId: string): string | undefined {
    for (const view of this.peerViews.values()) {
      const bot = view.bots.find((b) => b.threadId === threadId);
      if (bot) return bot.id;
    }
    return undefined;
  }

  private findBotIdForMessage(messageId: string): string | undefined {
    for (const [host, view] of this.peerViews) {
      for (const window of this.prunePeerWindows(host, view)?.values() ?? []) {
        if (window.messages.some(m => m.id === messageId)) return window.botId;
      }
    }
    return undefined;
  }

  private findBotIdForAttention(attentionId: string): string | undefined {
    for (const [host, view] of this.peerViews) {
      for (const window of this.prunePeerWindows(host, view)?.values() ?? []) {
        if (window.attentions.some(a => a.id === attentionId)) return window.botId;
      }
    }
    return undefined;
  }

  private findBotIdForWork(workId: string): string | undefined {
    for (const view of this.peerViews.values()) {
      const work = view.works.find((w) => w.id === workId);
      if (work) return work.ownerBotId;
    }
    return undefined;
  }

  private findBotIdForArtifact(artifactId: string): string | undefined {
    for (const view of this.peerViews.values()) {
      const art = view.artifacts.find((a) => a.id === artifactId);
      if (art) {
        const work = view.works.find((w) => w.id === art.workId);
        if (work) return work.ownerBotId;
      }
    }
    return undefined;
  }

  private findBotIdForMemory(memoryId: string): string | undefined {
    for (const view of this.peerViews.values()) {
      const mem = view.memories.find((m) => m.id === memoryId);
      if (mem) return mem.botId;
    }
    return undefined;
  }

  private findRemoteHostForBot(botId: string): { hostId: string; ownerEpoch?: number } | undefined {
    for (const [peer, entry] of this.receivedShares) if (botId === peerId(peer, entry.grant.botId)) {
      return { hostId: peer, ownerEpoch: entry.home.ownerEpoch };
    }
    const lease = this.directoryLeases.get(botId);
    if (lease && lease.homeHostId !== this.identity.hostId && this.peerViews.has(lease.homeHostId)) {
      return { hostId: lease.homeHostId, ownerEpoch: lease.ownerEpoch };
    }
    for (const dev of this.directoryDevices) {
      if (dev.hostId === this.identity.hostId || dev.revokedAt !== undefined) continue;
      const view = this.peerViews.get(dev.hostId);
      const hit = view?.bots.find((b) => b.id === botId && (!lease || lease.homeHostId === dev.hostId));
      if (hit) {
        return {
          hostId: dev.hostId,
          ...(lease?.ownerEpoch !== undefined ? { ownerEpoch: lease.ownerEpoch } : hit.ownerEpoch !== undefined ? { ownerEpoch: hit.ownerEpoch } : {}),
        };
      }
    }
    return undefined;
  }

  async handleMultiHostCommand(cmd: HostMessage): Promise<void> {
    if (isShareCommand(cmd)) return this.handleShareCommand(cmd);
    if (cmd.type === "preview.resolve" || cmd.type === "preview.release") {
      const stamp = () => ({ seq: this.currentSeq(this.lastLocalSeq), requestId: cmd.requestId });
      if (cmd.type === "preview.release") {
        this.filePreviews.release(cmd.readId); this.bridge.emitRaw({ type: "ack", ...stamp() });
      } else {
        if (cmd.ref.ownerHostId.startsWith("share:") && !this.receivedShares.has(cmd.ref.ownerHostId)) throw shareUnavailable();
        if (this.receivedShares.has(cmd.ref.ownerHostId) && !sharedPreviewMessageId(cmd.ref.source)) throw ownerOnly();
        const file = await this.filePreviews.resolve(cmd.requestId, cmd.ref,
          (received, total) => this.bridge.emitRaw({ type: "preview.progress", ...stamp(), received, total }),
          message => this.bridge.emitRaw({ type: "preview.invalidated", ...stamp(), message }),
          cmd.delivery);
        this.bridge.emitRaw({ type: "preview.ready", ...stamp(), file });
      }
      return;
    }
    if (cmd.type === "panel.query") {
      const owner = this.findRemoteHostForBot(cmd.botId);
      if (!owner && cmd.botId.startsWith("peer/share%3A")) throw shareUnavailable();
      if (!owner || !this.isConnected || !this.relay?.isPeerOnline(owner.hostId)) throw new Error("归属电脑离线");
      const shared = this.receivedShares.get(owner.hostId);
      const currentShare = () => {
        const home = this.receivedShares.get(owner.hostId)?.home;
        return this.freshShareDirectory && home?.online && home.hostId === shared?.home.hostId && home.ownerEpoch === owner.ownerEpoch;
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
        this.clearShareSession();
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
        this.directoryLeases.clear();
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
        await this.evaluateOfflineBootGates();
        for (const [botId, gate] of this.bootGates) {
          if (gate.status === "PENDING_LEASE_VERIFY") {
            this.bootGates.set(botId, {
              status: "OFFLINE_UNVERIFIED_LOCKED",
              ownershipStatus: "offline_unverified",
              reason: "已退出账号登录；可迁移 Bot 在重新登录核验归属前仅可只读查看。",
            });
          }
        }
        await this.syncLocalOwnershipToLedger();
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
        this.bootGates.delete(bot.id);
        this.bootGates.set(promoted.newBot.id, { status: "ACTIVE", ownershipStatus: "active" });
        await this.syncLocalOwnershipToLedger();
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
          const gate = this.bootGates.get(cmd.botId);
          if (gate && gate.status !== "ACTIVE") {
            throw new Error(gate.reason ?? "核验未通过");
          }
        }
        this.bridge.emitRaw({ type: "ack", requestId: cmd.requestId, seq: this.nextEmitSeq(refreshed.seq) });
        return;
      }
      case "bot.migrate": {
        await this.executeMigration({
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
    const shared = this.receivedShares.get(targetHostId);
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
      await this.fetchRemoteImageBinary({ ...cmd, messageId: ownerId(targetHostId, cmd.messageId) }, targetHostId);
      return;
    }

    const botId = this.targetBotIdForCommand(cmd);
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
    else if (cmd.type === "bot.delete" || cmd.type === "bot.skill.set" || cmd.type === "bot.approval-policy.set") remoteCommand = { ...cmd, botId: rawBotId };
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
    if (shared && this.receivedShares.get(targetHostId)?.home.ownerEpoch !== shared.home.ownerEpoch) throw shareUnavailable();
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
    const lease = bot.migratable && this.directoryLeases.get(ownerId(host, bot.id));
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

  private async fetchRemoteImageBinary(
    cmd: Extract<HostMessage, { type: "message.image" }>,
    targetHostId: string,
  ): Promise<void> {
    const shared = this.receivedShares.get(targetHostId);
    if (!this.relay) throw new Error("未连接到协调服务");
    await this.relay.ensureBulkConnected();
    const streamId = `img:${randomUUID()}`;
    const reqId = `imgreq:${cmd.requestId}`;

    const imageData = await new Promise<{ mimeType: string; bytes: Buffer }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingImages.delete(streamId);
        reject(new Error("拉取远端图片超时"));
      }, REMOTE_RPC_TIMEOUT_MS);
      this.pendingImages.set(streamId, { resolve, reject, streamId, timer, hostId: targetHostId });
      try {
        this.relay?.sendControlPacket(
          targetHostId,
          {
            kind: "image.req",
            requestId: reqId,
            messageId: cmd.messageId,
            imageId: cmd.imageId,
            streamId,
          },
          reqId,
        );
      } catch (error) {
        clearTimeout(timer);
        this.pendingImages.delete(streamId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

    const localSeq = this.bridge.readLocalSeq
      ? await this.bridge.readLocalSeq()
      : (await this.bridge.readLocalState()).seq;
    if (shared && this.receivedShares.get(targetHostId)?.home.ownerEpoch !== shared.home.ownerEpoch) throw shareUnavailable();
    const seq = this.nextEmitSeq(localSeq);
    let imagePayload: string;
    if (cmd.delivery === "file" && !shared) {
      if (!/^[a-f0-9]{64}$/.test(cmd.imageId)) throw new Error("远端图片标识无效");
      const ext = imageData.mimeType === "image/png" ? "png" : imageData.mimeType === "image/webp" ? "webp" : "jpg";
      const filePath = join(this.bridge.dataDir, "cache", "remote-images", `${cmd.imageId}.${ext}`);
      atomicWriteBytes(filePath, imageData.bytes, 0o600);
      imagePayload = filePath;
    } else {
      imagePayload = `data:${imageData.mimeType};base64,${imageData.bytes.toString("base64")}`;
    }
    this.bridge.emitRaw({
      type: "message.image.loaded",
      requestId: cmd.requestId,
      seq,
      file: { kind: "image", image: imagePayload },
    });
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

  async transferDispatchFiles(environmentId: string, botId: string, files: readonly ChatFile[], read: (file: ChatFile) => ChatFileUpload) {
    const session = this.credentials, relay = this.relay;
    const peers = this.directoryDevices.filter(device => device.hostId !== this.hostId && this.authorizedSyncPeer(device.hostId, session));
    const targets = (await Promise.all(peers.map(async peer => {
      const requestId = randomUUID();
      const result = await this.sendRpc(peer.hostId, requestId, { kind: "dispatch.files.locate", requestId }, 5000).catch(() => undefined);
      return result?.kind === "dispatch.files.res" && result.environmentId === environmentId ? peer.hostId : undefined;
    }))).filter((host): host is string => host !== undefined);
    const [target] = targets;
    if (!target || targets.length !== 1 || !this.authorizedSyncPeer(target, session) || relay !== this.relay)
      throw new Error("找不到与远端执行器对应的唯一在线 DeepBot 电脑，请确认两台电脑登录同一账号，且目标电脑已连接本机 T3 Code");
    const paths: string[] = [];
    for (const file of files) {
      if (relay !== this.relay || !this.authorizedSyncPeer(target, session)) throw new Error("远端附件连接已变化，请重试派工");
      const requestId = randomUUID();
      const result = await this.sendRpc(target, requestId, {
        kind: "dispatch.files.put", requestId, environmentId, botId, fileId: file.id, ...read(file),
      }, 75_000);
      if (result.kind !== "dispatch.files.res" || typeof result.path !== "string" || !/^(?:\/|[a-z]:[\\/])/i.test(result.path) ||
        /[\r\n\0]/.test(result.path)) {
        throw new Error(result.kind === "dispatch.files.res" && result.error || "归属电脑未确认附件保存");
      }
      paths.push(result.path);
    }
    return paths;
  }

  private async receiveDispatchFile(peer: string, packet: Extract<ControlPacket, { kind: "dispatch.files.locate" | "dispatch.files.put" }>) {
    const session = this.credentials, relay = this.relay, { requestId } = packet;
    const active = () => relay === this.relay && this.isConnected && this.authorizedSyncPeer(peer, session);
    if (peer === this.hostId || !active() || typeof requestId !== "string" || requestId.length > 256) return;
    let response: Extract<ControlPacket, { kind: "dispatch.files.res" }>;
    try {
      const local = await this.bridge.localExecutorEnvironment?.();
      if (!active()) return;
      if (packet.kind === "dispatch.files.locate") {
        response = { kind: "dispatch.files.res", requestId, ...(local ? { environmentId: local } : {}) };
      } else {
        if (!local || local !== packet.environmentId) throw new Error("远端执行器与附件保存电脑不匹配");
        if (typeof packet.botId !== "string" || !packet.botId || packet.botId.length > 256 ||
          typeof packet.fileId !== "string" || typeof packet.name !== "string" || typeof packet.data !== "string")
          throw new Error("远端附件参数无效");
        // A source Bot's files live in a private workspace, even if this host has a different Bot with the same id.
        const folderId = sha256Json([session!.accountId, peer, packet.botId]);
        const workspace = join(this.bridge.dataDir, "bots", `dispatch-${folderId}`, "workspace");
        const path = saveTransferredChatFile(workspace, packet.fileId, packet);
        response = { kind: "dispatch.files.res", requestId, path };
      }
    } catch (error) {
      response = { kind: "dispatch.files.res", requestId, error: error instanceof Error ? error.message : "无法保存远端附件" };
    }
    if (active()) relay?.sendControlPacket(peer, response, requestId);
  }

  private async handleIncomingControlPacket(fromHostId: string, packet: ControlPacket, _seq: number): Promise<void> {
    if (fromHostId.startsWith("share:")) {
      const scope = this.guestPeers.get(fromHostId), entry = scope && this.ownedShares.get(scope.grantId);
      if (scope && entry) {
        const relay = this.relay;
        const principal = guestPrincipal(entry.grant, () => this.freshShareDirectory && this.isConnected && relay === this.relay &&
          relay?.isPeerOnline(fromHostId) === true &&
          this.guestPeers.get(fromHostId)?.epoch === scope.epoch);
        await this.handleGuestPacket(fromHostId, scope.epoch, principal, packet);
        return;
      }
      if (!this.receivedShares.has(fromHostId)) return;
      if (packet.kind === "share.directory.res") {
        const pending = this.pendingRpc.get(packet.requestId);
        if (pending?.targetHostId === fromHostId) {
          this.applySharedDirectory(fromHostId, packet);
          clearTimeout(pending.timer);
          this.pendingRpc.delete(packet.requestId);
          pending.resolve(packet);
        } else if ((packet.panelVersion === 1 || packet.panelVersion === 2) && this.panelPeers.has(fromHostId)) {
          this.applySharedDirectory(fromHostId, packet);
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
      await this.receiveDispatchFile(fromHostId, packet);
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
            return old && old.ownerEpoch === b.ownerEpoch && old.lastReplyAt !== undefined && old.lastReplyAt > (b.lastReplyAt ?? 0)
              ? { ...b, lastReplyAt: old.lastReplyAt }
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
      await this.respondToPanel(fromHostId, packet, authorized);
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
      const peerView = await this.buildLocalPeerView();
      if (sync && (relay !== this.relay || !this.authorizedSyncPeer(fromHostId, session))) return;
      if (sync) this.syncViewers.add(fromHostId); else this.syncViewers.delete(fromHostId);
      const peerHasPanel = packet.panelVersion === 1 || packet.panelVersion === 2;
      if (peerHasPanel || sync) this.panelPeers.add(fromHostId);
      if (packet.panelVersion === 2) this.panelV2Peers.add(fromHostId);
      this.sendPeerDirectory(fromHostId, peerView, packet.requestId, peerHasPanel || sync, true, sync ? packet.known?.signature : undefined);
      return;
    }

    if (packet.kind === "event.push") {
      if (packet.fromHostId === (this.receivedShares.get(fromHostId)?.home.hostId ?? fromHostId)) this.applyRemoteDeltaEvent(fromHostId, packet);
      return;
    }

    if (packet.kind === "image.req") {
      await this.servePeerImage(fromHostId, packet);
      return;
    }

    if (packet.kind === "command.fwd") {
      await this.handleForwardedCommand(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.stage.init") {
      await this.handleStageInit(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.verify.req") {
      await this.handleStageVerify(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.commit.req") {
      await this.handleTargetCommitRequest(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.commit.notice") {
      await this.handleTargetCommitNotice(fromHostId, packet);
      return;
    }

    if (packet.kind === "migrate.abort.notice") {
      this.handleTargetAbortNotice(packet);
    }
  }

  private async respondToPanel(peer: string, packet: Extract<ControlPacket, { kind: "panel.req" }>, active: () => boolean,
    guest?: { principal: GuestPrincipal; epoch: number }) {
    const relay = this.relay, { requestId, botId, epoch, query } = packet;
    let response: Extract<ControlPacket, { kind: "panel.res" }>;
    try {
      if (guest && (botId !== guest.principal.botId || epoch !== guest.epoch)) throw ownerOnly();
      const access = guest ? { kind: "guest" as const, active,
        assertOwner: (bot: Bot) => this.assertLocalTarget(bot, guest.epoch, `dm:${guest.principal.botId}`) }
        : { kind: "account" as const, active, fileRefs: packet.previewVersion === 1 };
      const result = await this.panels.read(this.bridge, peer, this.hostId, this.identity.label, botId, epoch, query, access);
      response = { kind: "panel.res", requestId, result };
    } catch (error) {
      response = { kind: "panel.res", requestId, error: error instanceof Error ? error.message : "读取失败" };
    }
    if (active() && relay === this.relay) relay?.sendControlPacket(peer, response, requestId);
  }

  private async servePeerImage(peer: string, packet: Extract<ControlPacket, { kind: "image.req" }>, guest?: GuestPrincipal): Promise<void> {
    const relay = this.relay;
    const active = () => relay === this.relay && (!guest || guest.active());
    const { requestId, streamId, imageId, messageId } = packet;
    try {
      const { mimeType, bytes, sha256 } = await this.bridge.readLocalMessageImage(messageId, imageId, guest);
      if (!active()) return;
      relay?.sendControlPacket(peer, { kind: "image.meta", requestId, streamId, mimeType, totalBytes: bytes.length, sha256 });
      await relay?.sendBulkBuffer({ toHostId: peer, streamId, channel: "image", assetKind: "image", assetName: imageId, data: bytes });
    } catch (error) {
      if (active()) relay?.sendControlPacket(peer, { kind: "image.err", requestId, streamId, message: error instanceof Error ? error.message : String(error) });
    }
  }

  private async handleGuestPacket(peer: string, epoch: number, principal: GuestPrincipal, packet: ControlPacket): Promise<void> {
    const relay = this.relay;
    const send = (response: ControlPacket, requestId?: string) => {
      if (principal.active() && relay === this.relay) relay?.sendControlPacket(peer, response, requestId);
    };
    if (!principal.active()) return;
    switch (packet.kind) {
      case "directory.sync.req": {
        const { snapshot, seq } = await this.bridge.readLocalState();
        if (!principal.active() || relay !== this.relay) return;
        const bot = this.sharedDirectoryBot(snapshot, principal.botId, epoch);
        if (bot) {
          send({ kind: "share.directory.res", requestId: packet.requestId, seq, previewVersion: 1, shareVersion: 1, panelVersion: 1, bot }, packet.requestId);
          this.directorySignatures.set(peer, JSON.stringify(bot));
          if (packet.panelVersion === 1 || packet.panelVersion === 2) this.panelPeers.add(peer);
          else this.panelPeers.delete(peer);
          if (this.prevLocalSnapshot && this.prevLocalSnapshotSeq > seq) this.pushSharedDirectories(principal.botId);
        }
        return;
      }
      case "panel.req":
        await this.respondToPanel(peer, packet, principal.active, { principal, epoch });
        return;
      case "command.fwd": {
        const requestId = packet.requestId;
        try {
          if (!packet.command || !isGuestCommand(packet.command)) throw ownerOnly();
          const command = decodeHostMessage(packet.command);
          if (!isGuestCommand(command)) throw ownerOnly();
          if (packet.expectedEpoch !== epoch) throw shareUnavailable();
          await this.handleGuestCommand(peer, epoch, principal, requestId, command);
        } catch (error) {
          send({ kind: "command.res", requestId, seq: this.lastLocalSeq, ok: false, error: error instanceof Error ? error.message : String(error),
            ...(error instanceof CoordinatorHttpError ? { code: error.code } : {}) }, requestId);
        }
        return;
      }
      case "thread.unwatch":
        if (this.peerSubscriptions.get(peer) === packet.threadId) {
          this.peerSubscriptions.delete(peer);
          this.outboundStreams.delete(peer);
        }
        return;
      case "image.req":
        await this.servePeerImage(peer, packet, principal);
        return;
      case "preview.req":
      case "preview.ping":
      case "preview.credit":
      case "preview.cancel":
        if (packet.kind === "preview.req" && (!previewRef(packet.ref) || packet.ref.botId !== principal.botId ||
            packet.ref.ownerEpoch !== epoch || !sharedPreviewMessageId(packet.ref.source))) {
          send({ kind: "preview.error", requestId: packet.requestId, message: ownerOnly().message });
          return;
        }
        this.filePreviews.receive(peer, packet, { authorized: principal.active,
          open: (ref, active) => this.bridge.openPreview(ref, active, { guest: principal }) });
        return;
      default:
        if ("requestId" in packet && typeof packet.requestId === "string") {
          const { requestId } = packet;
          send({ kind: "command.res", requestId, seq: this.lastLocalSeq, ok: false, code: "SHARE_OWNER_ONLY", error: ownerOnly().message }, requestId);
        }
    }
  }

  private async handleGuestCommand(peer: string, epoch: number, principal: GuestPrincipal, requestId: string, cmd: GuestCommand): Promise<void> {
    if (cmd.type === "message.history") {
      assertGuestThread(principal, principal.botId, cmd.threadId);
      await this.handlePeerHistory(peer, { kind: "command.fwd", requestId, expectedEpoch: epoch, command: cmd }, cmd, principal);
      return;
    }
    if (isChatSend(cmd)) {
      assertGuestThread(principal, cmd.botId, cmd.threadId);
      if (cmd.workId !== undefined) throw ownerOnly();
    }
    const found = await this.bridge.findLocalBot?.(principal.botId);
    this.assertLocalTarget(found?.bot, epoch, `dm:${principal.botId}`);
    if (!principal.active() || !this.bridge.executeGuestCommand) throw shareUnavailable();
    const result = await this.bridge.executeGuestCommand(cmd, principal);
    if (principal.active()) this.relay?.sendControlPacket(peer, { kind: "command.res", requestId, seq: result.seq, ok: true }, requestId);
  }

  private async handleForwardedCommand(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "command.fwd" }>,
  ): Promise<void> {
    const cmd = packet.command;
    if (cmd.type === "bot.create") {
      const relay = this.relay;
      let response: Extract<ControlPacket, { kind: "command.res" }>;
      try {
        if (typeof cmd.requestId !== "string" || !cmd.requestId || cmd.requestId.length > 256 ||
          typeof cmd.name !== "string" || !cmd.name.trim() || cmd.name.trim().length > 24) throw new Error("Bot 名字须为 1 到 24 个字");
        const botId = "bot-" + createHash("sha256").update(cmd.requestId).digest("hex").slice(0, 32);
        const result = await this.bridge.executeLocalCommand({ type: "bot.upsert", requestId: cmd.requestId,
          bot: { id: botId, name: cmd.name.trim(), migratable: true } });
        response = { kind: "command.res", requestId: packet.requestId, seq: result.seq, ok: true, botId };
      } catch (e) {
        response = { kind: "command.res", requestId: packet.requestId, seq: this.lastLocalSeq, ok: false,
          error: e instanceof Error ? e.message : "创建失败" };
      }
      if (relay === this.relay) relay?.sendControlPacket(fromHostId, response, packet.requestId);
      return;
    }
    if (cmd.type === "artifact.open" || cmd.type === "message.open-file" || cmd.type === "message.reveal-file") {
      this.relay?.sendControlPacket(
        fromHostId,
        { kind: "command.res", requestId: packet.requestId, ok: false, seq: 0, error: "远端主机不支持直接打开本机文件" },
        packet.requestId,
      );
      return;
    }
    if (cmd.type === "work.open-herdr") {
      this.relay?.sendControlPacket(
        fromHostId,
        { kind: "command.res", requestId: packet.requestId, ok: false, seq: 0, error: "远端主机不支持直接打开本机 Herdr 终端" },
        packet.requestId,
      );
      return;
    }
    if (cmd.type === "message.history") {
      await this.handlePeerHistory(fromHostId, packet, cmd);
      return;
    }
    let bot: Bot | undefined;
    let localSeq: number;
    if (isChatSend(cmd) && this.bridge.findLocalBot) {
      const found = await this.bridge.findLocalBot(cmd.botId);
      bot = found.bot;
      localSeq = found.seq;
    } else {
      const localSnapshot = await this.bridge.readLocalState();
      localSeq = localSnapshot.seq;
      const targetBotId = this.targetBotIdForLocalCommand(cmd, localSnapshot.snapshot);
      bot = targetBotId ? localSnapshot.snapshot.bots.find((b) => b.id === targetBotId) : undefined;
    }
    {
      try {
        this.assertLocalTarget(bot, packet.expectedEpoch,
          isChatSend(cmd) ? cmd.threadId : undefined);
      } catch (error) {
        this.relay?.sendControlPacket(
          fromHostId,
          {
            kind: "command.res",
            requestId: packet.requestId,
            ok: false,
            seq: localSeq,
            error: error instanceof Error ? error.message : String(error),
          },
          packet.requestId,
        );
        return;
      }
    }

    try {
      if (cmd.type === "artifact.preview") {
        const res = await this.bridge.readLocalArtifactPreview(cmd.artifactId);
        this.relay?.sendControlPacket(
          fromHostId,
          {
            kind: "command.res",
            requestId: packet.requestId,
            ok: true,
            seq: res.seq,
            event: { type: "artifact.previewed", requestId: cmd.requestId, file: res.file },
          },
          packet.requestId,
        );
        return;
      }
      const res = await this.bridge.executeLocalCommand(cmd);
      this.relay?.sendControlPacket(
        fromHostId,
        {
          kind: "command.res",
          requestId: packet.requestId,
          ok: true,
          seq: res.seq,
          // Mutation events are delivered by the subscription, scoped to the owner thread.
        },
        packet.requestId,
      );
    } catch (error) {
      const errSeq = this.bridge.readLocalSeq
        ? await this.bridge.readLocalSeq()
        : (await this.bridge.readLocalState()).seq;
      this.relay?.sendControlPacket(
        fromHostId,
        {
          kind: "command.res",
          requestId: packet.requestId,
          ok: false,
          seq: errSeq,
          error: error instanceof Error ? error.message : String(error),
        },
        packet.requestId,
      );
    }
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

  private async handlePeerHistory(fromHostId: string, packet: Extract<ControlPacket, { kind: "command.fwd" }>,
    cmd: Extract<HostMessage, { type: "message.history" }>, guest?: GuestPrincipal) {
    const relay = this.relay, session = this.credentials;
    const sync = !cmd.beforeMessageId && (guest !== undefined || this.syncViewers.has(fromHostId));
    if (sync && !(guest ? guest.active() : this.authorizedSyncPeer(fromHostId, session))) return;
    const limit = Math.min(cmd.limit ?? REMOTE_HISTORY_PAGE_SIZE, REMOTE_HISTORY_PAGE_SIZE);
    let seq = this.lastLocalSeq, subscribed = false, owner: Bot | undefined;
    const current = () => relay === this.relay && (guest ? guest.active() : !sync || this.authorizedSyncPeer(fromHostId, session));
    const authorize = (bot: Bot | undefined, readSeq: number) => {
      if (!current()) throw new Error("连接已变更");
      seq = readSeq;
      this.assertLocalTarget(bot, packet.expectedEpoch, cmd.threadId);
      owner = bot;
      if (!cmd.beforeMessageId && !subscribed) {
        this.peerSubscriptions.set(fromHostId, cmd.threadId);
        this.outboundStreams.set(fromHostId, { requestId: cmd.requestId, ordinal: 0 });
        subscribed = true;
      }
    };
    try {
      let res: ThreadHistoryRead;
      if (this.bridge.readLocalPeerHistory) {
        res = await this.bridge.readLocalPeerHistory(cmd.threadId, cmd.beforeMessageId, limit, authorize, guest);
      } else {
        const local = await this.bridge.readLocalState();
        authorize(local.snapshot.bots.find(b => b.threadId === cmd.threadId), local.seq);
        res = await this.bridge.readLocalThreadHistory(cmd.threadId, cmd.beforeMessageId, limit);
      }
      if (!current()) throw new Error("连接已变更");
      // Re-check the in-memory lease gate after the async read before serving its result.
      this.assertLocalTarget(owner, packet.expectedEpoch, cmd.threadId);
      const projected = guest ? projectShareHistory(guest, res.messages, res.attentions ?? []) : { messages: res.messages, attentions: res.attentions };
      const placeholders = "attentionPlaceholders" in projected ? projected.attentionPlaceholders : undefined;
      const windowDigest = sync ? historyWindowDigest({ hostId: this.hostId, botId: owner!.id, threadId: cmd.threadId,
        ownerEpoch: owner!.ownerEpoch ?? 0, messages: projected.messages, hasMore: res.hasMore,
        ...(guest ? { viewer: guest.grantId } : {}), ...(placeholders?.length ? { attentionPlaceholders: placeholders } : {}),
        ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}), ...(projected.attentions ? { attentions: projected.attentions } : {}),
      }) : undefined;
      const base = { type: "message.history.loaded" as const, requestId: cmd.requestId, threadId: cmd.threadId };
      const run = guest ? { typing: res.run?.typing ?? false } : { ...res.run, ...(res.runError ? { error: res.runError } : {}) };
      relay?.sendControlPacket(fromHostId, {
        kind: "command.res", requestId: packet.requestId, ok: true, seq: res.seq,
        event: windowDigest && cmd.known?.digest === windowDigest ? {
          ...base, mode: "unchanged", windowDigest, ...run,
        } : {
          ...base, messages: projected.messages, hasMore: res.hasMore,
          ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
          ...(projected.attentions?.length ? { attentions: projected.attentions } : {}),
          ...(placeholders?.length ? { attentionPlaceholders: placeholders } : {}),
          ...(windowDigest ? { mode: "window" as const, windowDigest, ...run } : cmd.beforeMessageId ? {} : res.run),
        },
      }, packet.requestId);
    } catch (e) {
      if (subscribed && this.outboundStreams.get(fromHostId)?.requestId === cmd.requestId) {
        this.peerSubscriptions.delete(fromHostId);
        this.outboundStreams.delete(fromHostId);
      }
      if (current()) relay?.sendControlPacket(fromHostId, {
        kind: "command.res", requestId: packet.requestId, ok: false, seq, error: e instanceof Error ? e.message : String(e),
      }, packet.requestId);
    }
  }

  private targetBotIdForLocalCommand(cmd: HostMessage, snapshot: Snapshot): string | undefined {
    switch (cmd.type) {
      case "message.history": return snapshot.bots.find(b => b.threadId === cmd.threadId)?.id;
      case "artifact.preview": return snapshot.works.find(w => w.id === snapshot.artifacts.find(a => a.id === cmd.artifactId)?.workId)?.ownerBotId;
      case "message.send":
      case "message.send-images":
      case "message.send-files":
        return cmd.botId;
      case "rule.upsert":
        return cmd.rule.botId;
      case "routine.upsert":
        return cmd.routine.botId;
      case "memory.upsert":
        return cmd.memory.botId;
      case "memory.delete":
        return snapshot.memories.find((m) => m.id === cmd.memoryId)?.botId;
      case "attention.reply":
        return snapshot.attentions.find((a) => a.id === cmd.attentionId)?.botId;
      case "work.cancel":
      case "work.reassign":
        return snapshot.works.find((w) => w.id === cmd.workId)?.ownerBotId;
      case "bot.upsert":
        return cmd.bot.id;
      case "bot.delete":
      case "bot.skill.set":
      case "bot.approval-policy.set":
        return cmd.botId;
      default:
        return undefined;
    }
  }

  private async handleIncomingBulkChunk(chunkEvent: {
    fromHostId: string;
    streamId: string;
    channel: "image" | "migration";
    assetKind?: "bundle" | "image" | "workspace";
    assetName?: string;
    chunkIndex: number;
    totalChunks: number;
    chunk: Buffer;
  }): Promise<void> {
    if (chunkEvent.totalChunks < 1 || chunkEvent.totalChunks > STAGED_MAX_CHUNKS_PER_STREAM) return;
    if (chunkEvent.chunkIndex < 0 || chunkEvent.chunkIndex >= chunkEvent.totalChunks) return;

    if (chunkEvent.channel === "image" && this.pendingImages.get(chunkEvent.streamId)?.hostId !== chunkEvent.fromHostId) return;
    let buf = this.bulkBuffers.get(chunkEvent.streamId);
    if (buf && (buf.fromHostId !== chunkEvent.fromHostId || buf.totalChunks !== chunkEvent.totalChunks || buf.channel !== chunkEvent.channel)) return;
    if (!buf) {
      buf = {
        streamId: chunkEvent.streamId,
        fromHostId: chunkEvent.fromHostId,
        channel: chunkEvent.channel,
        ...(chunkEvent.assetKind ? { assetKind: chunkEvent.assetKind } : {}),
        ...(chunkEvent.assetName ? { assetName: chunkEvent.assetName } : {}),
        totalChunks: chunkEvent.totalChunks,
        chunks: new Array<Buffer | undefined>(chunkEvent.totalChunks),
        receivedCount: 0,
      };
      this.bulkBuffers.set(chunkEvent.streamId, buf);
    }

    if (!buf.chunks[chunkEvent.chunkIndex]) {
      buf.chunks[chunkEvent.chunkIndex] = chunkEvent.chunk;
      buf.receivedCount += 1;
    }

    if (chunkEvent.channel === "migration") {
      // Send credit ACK on control channel for sliding-window backpressure.
      const migrationId = chunkEvent.streamId.split(":")[0] ?? "";
      this.relay?.sendControlPacket(chunkEvent.fromHostId, {
        kind: "migrate.chunk.ack",
        migrationId,
        streamId: chunkEvent.streamId,
        chunkIndex: chunkEvent.chunkIndex,
        ok: true,
      });
    }

    if (buf.receivedCount < buf.totalChunks) return;

    this.bulkBuffers.delete(chunkEvent.streamId);
    const assembled = Buffer.concat(buf.chunks.map((c) => c ?? Buffer.alloc(0)));

    if (chunkEvent.channel === "image") {
      const waiter = this.pendingImages.get(chunkEvent.streamId);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pendingImages.delete(chunkEvent.streamId);
      if (waiter.expectedSha256 && sha256Buffer(assembled) !== waiter.expectedSha256) {
        waiter.reject(new Error("图片完整性校验失败"));
        return;
      }
      waiter.resolve({ mimeType: waiter.mimeType ?? "image/png", bytes: assembled });
      return;
    }

    // Migration chunk stream completed.
    const migrationId = chunkEvent.streamId.split(":")[0] ?? "";
    const session = this.stagingByMigration.get(migrationId);
    if (!session || session.fromHostId !== chunkEvent.fromHostId) return;

    if (chunkEvent.assetKind === "bundle") {
      atomicWriteBytes(join(session.stagedDir, "bundle.json"), assembled, 0o600);
      session.receivedAssets += 1;
      try {
        session.bundle = JSON.parse(assembled.toString("utf8")) as BotMigrationBundle;
      } catch {
        session.error = "迁移包 JSON 解析失败";
      }
    } else if (chunkEvent.assetKind === "image" && chunkEvent.assetName) {
      atomicWriteBytes(join(session.stagedDir, "images", basenameSafe(chunkEvent.assetName)), assembled, 0o600);
      session.receivedAssets += 1;
    } else if (chunkEvent.assetKind === "workspace" && chunkEvent.assetName) {
      const targetPath = safeJoinedPath(join(session.stagedDir, "workspace"), chunkEvent.assetName);
      if (targetPath) {
        atomicWriteBytes(targetPath, assembled, 0o600);
      }
      session.receivedAssets += 1;
    }
  }

  private async handleStageInit(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "migrate.stage.init" }>,
  ): Promise<void> {
    if (packet.toHostId !== this.identity.hostId || packet.fromHostId !== fromHostId) {
      this.relay?.sendControlPacket(fromHostId, {
        kind: "migrate.stage.ready",
        requestId: packet.requestId,
        migrationId: packet.migrationId,
        ok: false,
        error: "目标主机与当前设备身份不匹配",
      });
      return;
    }
    if (packet.freezeReceipt.inFlightCount !== 0 || packet.freezeReceipt.migrationId !== packet.migrationId) {
      this.relay?.sendControlPacket(fromHostId, {
        kind: "migrate.stage.ready",
        requestId: packet.requestId,
        migrationId: packet.migrationId,
        ok: false,
        error: "缺少有效停稳证明（inFlightCount 必须为 0）",
      });
      return;
    }
    await this.relay?.ensureBulkConnected();
    const stagedDir = join(this.bridge.dataDir, "staging", packet.migrationId);
    mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
    const session: StagingSession = {
      migrationId: packet.migrationId,
      botId: packet.botId,
      fromHostId,
      toHostId: this.identity.hostId,
      expectedEpoch: packet.expectedEpoch,
      freezeReceipt: packet.freezeReceipt,
      totalAssets: packet.totalAssets,
      totalBytes: packet.totalBytes,
      bundleStreamId: packet.bundleStreamId,
      stagedDir,
      verified: false,
      receivedAssets: 0,
    };
    this.stagingByMigration.set(packet.migrationId, session);
    writePrivateJson(join(stagedDir, "staging-meta.json"), {
      migrationId: session.migrationId,
      botId: session.botId,
      fromHostId: session.fromHostId,
      toHostId: session.toHostId,
      expectedEpoch: session.expectedEpoch,
      freezeReceipt: session.freezeReceipt,
      totalAssets: session.totalAssets,
      totalBytes: session.totalBytes,
      bundleStreamId: session.bundleStreamId,
    });
    this.relay?.sendControlPacket(fromHostId, {
      kind: "migrate.stage.ready",
      requestId: packet.requestId,
      migrationId: packet.migrationId,
      ok: true,
    });
  }

  private async handleStageVerify(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "migrate.verify.req" }>,
  ): Promise<void> {
    const session = this.stagingByMigration.get(packet.migrationId);
    if (!session || session.fromHostId !== fromHostId) {
      this.relay?.sendControlPacket(fromHostId, {
        kind: "migrate.verify.res",
        requestId: packet.requestId,
        migrationId: packet.migrationId,
        ok: false,
        error: "目标机找不到对应的迁移暂存区",
      });
      return;
    }
    // Give any in-flight microtasks a brief tick to finish assembling the last chunk.
    for (let i = 0; i < 40 && session.receivedAssets < session.totalAssets; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const check = verifyStagedSession(session);
    session.verified = check.ok;
    if (!check.ok) session.error = check.error ?? "迁移包校验失败";
    this.relay?.sendControlPacket(fromHostId, {
      kind: "migrate.verify.res",
      requestId: packet.requestId,
      migrationId: packet.migrationId,
      ok: check.ok,
      ...(check.error ? { error: check.error } : {}),
    });
  }

  private async handleTargetCommitRequest(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "migrate.commit.req" }>,
  ): Promise<void> {
    const session = this.stagingByMigration.get(packet.migrationId);
    if (!session || session.fromHostId !== fromHostId) {
      this.relay?.sendControlPacket(fromHostId, {
        kind: "migrate.commit.res",
        requestId: packet.requestId,
        migrationId: packet.migrationId,
        ok: false,
        code: "SOURCE_NOT_FROZEN",
        error: "目标机找不到已校验的迁移暂存会话",
      });
      return;
    }
    if (!session.verified || !session.bundle) {
      const check = verifyStagedSession(session);
      if (!check.ok || !session.bundle) {
        this.relay?.sendControlPacket(fromHostId, {
          kind: "migrate.commit.res",
          requestId: packet.requestId,
          migrationId: packet.migrationId,
          ok: false,
          code: "STAGING_NOT_VERIFIED",
          error: check.error ?? "迁移包未通过校验",
        });
        return;
      }
      session.verified = true;
    }
    if (session.freezeReceipt.inFlightCount !== 0 || !this.credentials) {
      this.relay?.sendControlPacket(fromHostId, {
        kind: "migrate.commit.res",
        requestId: packet.requestId,
        migrationId: packet.migrationId,
        ok: false,
        code: "SOURCE_NOT_FROZEN",
        error: "缺少有效停稳证明或未登录协调服务",
      });
      return;
    }

    try {
      await this.options.beforeTargetCommitForMigration?.(session.migrationId);
      const commitRes = await coordinatorRequest<{ cutoverReceipt: CutoverReceipt; lease: BotLeaseInfo }>({
        baseUrl: this.credentials.coordinatorUrl,
        path: "/api/v1/migrations/commit",
        method: "POST",
        token: this.credentials.deviceToken,
        body: {
          migrationId: session.migrationId,
          botId: session.botId,
          fromHostId: session.fromHostId,
          toHostId: this.identity.hostId,
          expectedEpoch: session.expectedEpoch,
        },
      });
      this.directoryLeases.set(session.botId, commitRes.lease);
      await this.activateStagedOnTarget(session, commitRes.cutoverReceipt);
      if (this.options.dropCommitAckForMigration?.(session.migrationId)) {
        // Test hook: target committed CAS & activated cleanly, then simulated ACK frame loss on return.
        return;
      }
      this.relay?.sendControlPacket(
        fromHostId,
        {
          kind: "migrate.commit.res",
          requestId: packet.requestId,
          migrationId: packet.migrationId,
          ok: true,
          cutoverReceipt: commitRes.cutoverReceipt,
        },
        packet.requestId,
      );
    } catch (error) {
      const code = error instanceof CoordinatorHttpError ? error.code : "COMMIT_FAILED";
      this.relay?.sendControlPacket(
        fromHostId,
        {
          kind: "migrate.commit.res",
          requestId: packet.requestId,
          migrationId: packet.migrationId,
          ok: false,
          code,
          error: error instanceof Error ? error.message : String(error),
        },
        packet.requestId,
      );
    }
  }

  private async handleTargetCommitNotice(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "migrate.commit.notice" }>,
  ): Promise<void> {
    const session = this.stagingByMigration.get(packet.migrationId);
    if (!session || session.fromHostId !== fromHostId) return;
    if (!session.verified || !session.bundle) {
      const check = verifyStagedSession(session);
      if (!check.ok || !session.bundle) return;
      session.verified = true;
    }
    await this.activateStagedOnTarget(session, packet.cutoverReceipt);
  }

  async activateStagedOnTarget(session: StagingSession, cutoverReceipt: CutoverReceipt): Promise<void> {
    if (!session.verified || !session.bundle) {
      throw new Error("STAGING_NOT_VERIFIED:迁移包未完成完整性校验");
    }
    if (session.freezeReceipt.inFlightCount !== 0 || session.freezeReceipt.migrationId !== session.migrationId) {
      throw new Error("FREEZE_RECEIPT_INVALID:缺少有效的停稳冻结证明");
    }
    if (
      cutoverReceipt.migrationId !== session.migrationId ||
      cutoverReceipt.homeHostId !== this.identity.hostId ||
      cutoverReceipt.ownerEpoch < session.bundle.targetEpoch
    ) {
      throw new Error("CUTOVER_RECEIPT_INVALID:缺少有效的权威接管提交结果");
    }

    // Double-check against Coordinator lease authority before opening target execution.
    if (this.credentials) {
      const leaseRes = await coordinatorRequest<{ lease?: BotLeaseInfo }>({
        baseUrl: this.credentials.coordinatorUrl,
        path: `/api/v1/leases/${encodeURIComponent(session.botId)}`,
        method: "GET",
        token: this.credentials.deviceToken,
      });
      if (
        !leaseRes.lease ||
        leaseRes.lease.homeHostId !== this.identity.hostId ||
        leaseRes.lease.ownerEpoch < cutoverReceipt.ownerEpoch
      ) {
        throw new Error("AUTHORITATIVE_LEASE_MISMATCH:协调服务租约尚未确认本机接管");
      }
      this.directoryLeases.set(session.botId, leaseRes.lease);
    }

    this.store.upsertBotPlacement(
      {
        botId: session.botId,
        homeHostId: this.identity.hostId,
        ownerEpoch: cutoverReceipt.ownerEpoch,
        placement: "active",
        migratable: true,
        freezeReceipt: session.freezeReceipt,
        cutoverReceipt,
        updatedAt: Date.now(),
      },
      { bumpCounter: true },
    );
    this.bootGates.set(session.botId, { status: "ACTIVE", ownershipStatus: "active" });

    const { seq } = await this.bridge.activateStagedBot({
      migrationId: session.migrationId,
      bundle: session.bundle,
      stagedDir: session.stagedDir,
      freezeReceipt: session.freezeReceipt,
      cutoverReceipt,
      localHostId: this.identity.hostId,
    });
    await this.syncLocalOwnershipToLedger();
    this.emitMergedSnapshotNow();
    void seq;
  }

  private handleTargetAbortNotice(packet: Extract<ControlPacket, { kind: "migrate.abort.notice" }>): void {
    const session = this.stagingByMigration.get(packet.migrationId);
    if (!session) return;
    this.stagingByMigration.delete(packet.migrationId);
    if (existsSync(session.stagedDir)) {
      const discardedDir = join(this.bridge.dataDir, "archive", "aborted-staging", `${packet.migrationId}-${Date.now()}`);
      mkdirSync(dirname(discardedDir), { recursive: true, mode: 0o700 });
      try {
        renameSync(session.stagedDir, discardedDir);
      } catch {
        // Best-effort archive of aborted staging bytes.
      }
    }
  }

  private updateJob(job: MigrationJobDisk, patch: Partial<MigrationJobDisk>, persist = true): MigrationJobDisk {
    const next: MigrationJobDisk = {
      ...job,
      ...patch,
      updatedAt: Date.now(),
    };
    this.jobs.set(next.migrationId, next);
    if (persist) this.store.saveMigrationJob(next);
    this.emitMergedSnapshotNow();
    return next;
  }

  private async executeMigration(params: {
    botId: string;
    targetHostId: string;
    requestId: string;
  }): Promise<void> {
    const existingMigId = this.activeMigrationRequests.get(params.requestId);
    if (existingMigId) return;
    if (!this.credentials || !this.relay?.controlConnected) {
      throw new Error("必须连接协调服务才能发起迁移，禁止离线迁移");
    }
    if (params.targetHostId === this.identity.hostId) {
      throw new Error("不能将 Bot 迁移到当前同一台电脑");
    }
    const targetDev = this.relay.getDevice(params.targetHostId);
    if (!targetDev || !targetDev.online || targetDev.revokedAt !== undefined) {
      throw new Error("目标设备当前离线，请确认目标设备在线后再迁移");
    }

    if (targetDev.platform === "android") throw new Error("请选择可运行 Bot 的电脑");

    const local = await this.bridge.readLocalState();
    const bot = local.snapshot.bots.find((b) => b.id === params.botId);
    if (!bot) throw new Error("Bot 不存在或不在本机");
    if (!bot.migratable) {
      throw new Error("NOT_MIGRATABLE:该 Bot 当前为仅本机模式，请先右键选择「升级为可迁移 Bot」后再迁移");
    }
    this.assertBotExecutable(bot);
    if (local.snapshot.routines.some((r) => r.botId === bot.id) && !this.routineV2Peers.has(params.targetHostId)) {
      throw new Error("目标电脑的 DeepBot 版本过旧，不支持新版例行格式；请先升级目标电脑上的 DeepBot 再迁移");
    }
    const inFlight = await this.bridge.countBotInFlight(bot.id);
    if (inFlight > 0) {
      throw new Error("Bot 有正在进行中的对话或事项，请先停止后再迁移");
    }

    const migrationId = `mig-${randomUUID()}`;
    this.activeMigrationRequests.set(params.requestId, migrationId);
    const expectedEpoch = Math.max(1, bot.ownerEpoch ?? this.store.readPlacementState().bots[bot.id]?.ownerEpoch ?? 1);

    let job: MigrationJobDisk = {
      migrationId,
      botId: bot.id,
      botName: bot.name,
      role: "source",
      fromHostId: this.identity.hostId,
      toHostId: params.targetHostId,
      expectedEpoch,
      state: "QUIESCING",
      updatedAt: Date.now(),
    };
    job = this.updateJob(job, { state: "QUIESCING" });

    // Lock local execution synchronously before asking Coordinator to register freeze.
    this.bootGates.set(bot.id, {
      status: "FROZEN_MIGRATING",
      ownershipStatus: "frozen_migrating",
      reason: "正在迁移冻结中，停止接收新消息与派工",
    });
    this.store.upsertBotPlacement(
      {
        botId: bot.id,
        homeHostId: this.identity.hostId,
        ownerEpoch: expectedEpoch,
        placement: "migrating_out",
        migratable: true,
        activeMigrationId: migrationId,
        updatedAt: Date.now(),
      },
      { bumpCounter: true },
    );
    await this.syncLocalOwnershipToLedger();

    // Confirm zero in-flight again after acquiring freeze lock to close TOCTOU window.
    const postFreezeInFlight = await this.bridge.countBotInFlight(bot.id);
    if (postFreezeInFlight > 0) {
      await this.revertPreFreezeAbort(job);
      throw new Error("冻结期间检测到新活动任务，已安全中止本次迁移");
    }

    let freezeReceipt: FreezeReceipt;
    try {
      const freezeRes = await coordinatorRequest<{ freezeReceipt: FreezeReceipt }>({
        baseUrl: this.credentials.coordinatorUrl,
        path: "/api/v1/migrations/freeze",
        method: "POST",
        token: this.credentials.deviceToken,
        body: {
          migrationId,
          botId: bot.id,
          fromHostId: this.identity.hostId,
          toHostId: params.targetHostId,
          expectedEpoch,
          inFlightCount: 0,
        },
      });
      freezeReceipt = freezeRes.freezeReceipt;
    } catch (error) {
      await this.revertPreFreezeAbort(job);
      throw error;
    }

    job = this.updateJob(job, { state: "FROZEN_EXPORTING", freezeReceipt });
    this.store.upsertBotPlacement({
      botId: bot.id,
      homeHostId: this.identity.hostId,
      ownerEpoch: expectedEpoch,
      placement: "migrating_out",
      migratable: true,
      activeMigrationId: migrationId,
      freezeReceipt,
      updatedAt: Date.now(),
    });

    try {
      const exported = await this.bridge.exportBotBundle({
        migrationId,
        botId: bot.id,
        fromHostId: this.identity.hostId,
        toHostId: params.targetHostId,
        expectedEpoch,
        targetEpoch: expectedEpoch + 1,
      });

      const bundleJson = Buffer.from(JSON.stringify(exported.bundle), "utf8");
      const bundleToSend = this.options.onCorruptOutgoingMigrationBundle
        ? this.options.onCorruptOutgoingMigrationBundle(bundleJson)
        : bundleJson;

      const assets: { kind: "bundle" | "image" | "workspace"; name: string; data: Buffer }[] = [
        { kind: "bundle", name: "bundle.json", data: bundleToSend },
      ];
      for (const [imgId, imgPath] of exported.imagePaths) {
        assets.push({ kind: "image", name: imgId, data: readFileSync(imgPath) });
      }
      for (const relPath of Object.keys(exported.bundle.workspaceChecksums)) {
        assets.push({ kind: "workspace", name: relPath, data: readFileSync(join(exported.workspaceDir, relPath)) });
      }
      const totalBytes = assets.reduce((acc, a) => acc + a.data.length, 0);
      job = this.updateJob(job, { state: "TRANSFERRING", progressBytes: 0, totalBytes });

      const initRes = await this.sendRpc(
        params.targetHostId,
        `stage-init:${migrationId}`,
        {
          kind: "migrate.stage.init",
          requestId: `stage-init:${migrationId}`,
          migrationId,
          botId: bot.id,
          fromHostId: this.identity.hostId,
          toHostId: params.targetHostId,
          expectedEpoch,
          freezeReceipt,
          totalAssets: assets.length,
          totalBytes,
          bundleStreamId: `${migrationId}:bundle`,
        },
        REMOTE_RPC_TIMEOUT_MS,
      );
      if (initRes.kind !== "migrate.stage.ready" || !initRes.ok) {
        throw new Error(initRes.kind === "migrate.stage.ready" ? (initRes.error ?? "目标机拒绝接收迁移") : "目标机阶段响应无效");
      }

      let transferred = 0;
      let lastProgressEmitAt = 0;
      for (let idx = 0; idx < assets.length; idx += 1) {
        const asset = assets[idx]!;
        const streamId = asset.kind === "bundle" ? `${migrationId}:bundle` : `${migrationId}:${asset.kind}:${idx}`;
        await this.relay.sendBulkBuffer({
          toHostId: params.targetHostId,
          streamId,
          channel: "migration",
          assetKind: asset.kind,
          assetName: asset.name,
          data: asset.data,
          useCreditWindow: true,
          onProgress: (sent) => {
            const now = Date.now();
            if (now - lastProgressEmitAt >= 250) {
              lastProgressEmitAt = now;
              job = this.updateJob(job, { progressBytes: transferred + sent }, false);
            }
          },
        });
        transferred += asset.data.length;
        job = this.updateJob(job, { progressBytes: transferred });
      }

      job = this.updateJob(job, { state: "STAGING_VERIFYING" });
      const verifyRes = await this.sendRpc(
        params.targetHostId,
        `stage-verify:${migrationId}`,
        { kind: "migrate.verify.req", requestId: `stage-verify:${migrationId}`, migrationId },
        REMOTE_RPC_TIMEOUT_MS,
      );
      if (verifyRes.kind !== "migrate.verify.res" || !verifyRes.ok) {
        throw new Error(verifyRes.kind === "migrate.verify.res" ? (verifyRes.error ?? "迁移包校验失败") : "迁移包校验响应无效");
      }
    } catch (error) {
      // Pre-commit transfer or verification failed: atomically abort with Coordinator before any unfreeze!
      await this.abortAfterFreeze(job, error instanceof Error ? error.message : String(error));
      throw error;
    }

    // Ask target host to execute authoritative CAS cutover (coordinator enforces callerHostId === toHostId) and activate.
    job = this.updateJob(job, { state: "CUTOVER_PENDING" });
    let cutoverReceipt: CutoverReceipt;
    try {
      const commitRpc = await this.sendRpc(
        params.targetHostId,
        `commit-req:${migrationId}`,
        {
          kind: "migrate.commit.req",
          requestId: `commit-req:${migrationId}`,
          migrationId,
        },
        REMOTE_RPC_TIMEOUT_MS,
      );
      if (commitRpc.kind !== "migrate.commit.res") {
        throw new Error("目标机返回了无效的切换响应");
      }
      if (!commitRpc.ok || !commitRpc.cutoverReceipt) {
        if (
          commitRpc.code === "CAS_CONFLICT" ||
          commitRpc.code === "MIGRATION_ABORTED" ||
          commitRpc.code === "SOURCE_NOT_FROZEN" ||
          commitRpc.code === "STAGING_NOT_VERIFIED"
        ) {
          await this.abortAfterFreeze(job, commitRpc.error ?? "切换前协调服务拒绝提交");
          throw new Error(commitRpc.error ?? "迁移切换被拒绝，已安全回退");
        }
        // Ambiguous response after target contacted coordinator: keep frozen persistently in CUTOVER_UNKNOWN!
        this.updateJob(job, {
          state: "CUTOVER_UNKNOWN",
          error: commitRpc.error ?? "切换确认结果未知，原机保持持久冻结，等待重新核验或中止。",
        });
        throw new Error(commitRpc.error ?? "切换确认结果未知，原机保持持久冻结");
      }
      cutoverReceipt = commitRpc.cutoverReceipt;
    } catch (error) {
      const refreshed = this.jobs.get(job.migrationId);
      if (refreshed?.state === "COMPLETED") {
        return;
      }
      if (refreshed?.state === "ABORTED_SAFE") {
        throw error;
      }
      // Ambiguous timeout / network / WS drop during commit: stay persistently frozen in CUTOVER_UNKNOWN!
      this.updateJob(job, {
        state: "CUTOVER_UNKNOWN",
        error: "协调服务提交确认状态未知，原机保持持久冻结，等待重新核验或中止。",
      });
      throw error;
    }

    await this.finalizeSourceEviction(job, cutoverReceipt);
  }

  private async revertPreFreezeAbort(job: MigrationJobDisk): Promise<void> {
    this.store.upsertBotPlacement({
      botId: job.botId,
      homeHostId: this.identity.hostId,
      ownerEpoch: job.expectedEpoch,
      placement: "active",
      migratable: true,
      updatedAt: Date.now(),
    });
    this.bootGates.set(job.botId, { status: "ACTIVE", ownershipStatus: "active" });
    await this.syncLocalOwnershipToLedger();
    this.updateJob(job, { state: "ABORTED_SAFE" });
  }

  private async abortAfterFreeze(job: MigrationJobDisk, reason: string): Promise<void> {
    this.updateJob(job, { state: "ABORT_CONFIRMING", error: reason });
    if (!this.credentials) {
      // Cannot confirm atomic abort without Coordinator -> MUST stay frozen.
      this.updateJob(job, { state: "CUTOVER_UNKNOWN", error: `${reason}（离线无法确认中止，继续冻结）` });
      return;
    }
    try {
      const res = await coordinatorRequest<{ abortReceipt: AbortReceipt }>({
        baseUrl: this.credentials.coordinatorUrl,
        path: "/api/v1/migrations/abort",
        method: "POST",
        token: this.credentials.deviceToken,
        body: {
          migrationId: job.migrationId,
          botId: job.botId,
          fromHostId: this.identity.hostId,
          expectedEpoch: job.expectedEpoch,
        },
      });
      // Only atomic ABORTED receipt unfreezes the source Bot!
      this.store.upsertBotPlacement({
        botId: job.botId,
        homeHostId: this.identity.hostId,
        ownerEpoch: res.abortReceipt.ownerEpoch,
        placement: "active",
        migratable: true,
        updatedAt: Date.now(),
      });
      this.bootGates.set(job.botId, { status: "ACTIVE", ownershipStatus: "active" });
      await this.syncLocalOwnershipToLedger();
      this.updateJob(job, { state: "ABORTED_SAFE", abortReceipt: res.abortReceipt, error: reason });
      try {
        this.relay?.sendControlPacket(job.toHostId, {
          kind: "migrate.abort.notice",
          requestId: `abort-notice:${job.migrationId}`,
          migrationId: job.migrationId,
          abortReceipt: res.abortReceipt,
        });
      } catch {
        // Best-effort staging discard notice.
      }
    } catch (error) {
      if (error instanceof CoordinatorHttpError && error.code === "ALREADY_COMMITTED") {
        // Coordinator already committed the cutover: source MUST evict, target MUST activate!
        const nestedDetail =
          error.details.detail !== null && typeof error.details.detail === "object" && !Array.isArray(error.details.detail)
            ? (error.details.detail as Record<string, unknown>)
            : undefined;
        const receipt = (nestedDetail?.cutoverReceipt ?? error.details.cutoverReceipt) as CutoverReceipt | undefined;
        let finalReceipt = receipt;
        if (!finalReceipt) {
          const leaseRes = await coordinatorRequest<{ lease?: BotLeaseInfo }>({
            baseUrl: this.credentials.coordinatorUrl,
            path: `/api/v1/leases/${encodeURIComponent(job.botId)}`,
            method: "GET",
            token: this.credentials.deviceToken,
          }).catch(() => undefined);
          finalReceipt = {
            migrationId: job.migrationId,
            botId: job.botId,
            fromHostId: this.identity.hostId,
            homeHostId: leaseRes?.lease?.homeHostId ?? job.toHostId,
            ownerEpoch: leaseRes?.lease?.ownerEpoch ?? job.expectedEpoch + 1,
            committedAt: Date.now(),
          };
        }
        await this.finalizeSourceEviction(job, finalReceipt);
        return;
      }
      // Any ambiguous error while aborting keeps source persistently frozen in CUTOVER_UNKNOWN.
      this.updateJob(job, {
        state: "CUTOVER_UNKNOWN",
        error: `${reason}；中止确认未完成，原机保持冻结`,
      });
    }
  }

  async cancelMigration(migrationId: string): Promise<void> {
    const job = this.jobs.get(migrationId);
    if (!job || job.role !== "source") {
      throw new Error("找不到可取消的迁移任务");
    }
    if (job.state === "COMPLETED" || job.state === "ABORTED_SAFE") return;
    await this.abortAfterFreeze(job, "用户请求中止迁移并核验权威状态");
  }

  private async finalizeSourceEviction(job: MigrationJobDisk, cutoverReceipt: CutoverReceipt): Promise<void> {
    this.updateJob(job, { state: "SOURCE_ARCHIVING_AND_EVICTING", cutoverReceipt });

    const commitReqId = `commit-req:${job.migrationId}`;
    const pendingCommitRpc = this.pendingRpc.get(commitReqId);
    if (pendingCommitRpc) {
      clearTimeout(pendingCommitRpc.timer);
      this.pendingRpc.delete(commitReqId);
      pendingCommitRpc.resolve({
        kind: "migrate.commit.res",
        requestId: commitReqId,
        migrationId: job.migrationId,
        ok: true,
        cutoverReceipt,
      });
    }

    // Deliver commit notice to target so it activates idempotently even if lease.changed hasn't arrived.
    try {
      this.relay?.sendControlPacket(job.toHostId, {
        kind: "migrate.commit.notice",
        requestId: `commit-notice:${job.migrationId}`,
        migrationId: job.migrationId,
        cutoverReceipt,
      });
    } catch {
      // Target will also verify via Coordinator lease or reconnect.
    }

    this.store.upsertBotPlacement(
      {
        botId: job.botId,
        homeHostId: cutoverReceipt.homeHostId,
        ownerEpoch: cutoverReceipt.ownerEpoch,
        placement: "archived_out",
        migratable: true,
        activeMigrationId: job.migrationId,
        ...(job.freezeReceipt ? { freezeReceipt: job.freezeReceipt } : {}),
        cutoverReceipt,
        updatedAt: Date.now(),
      },
      { bumpCounter: true },
    );
    this.bootGates.set(job.botId, {
      status: "FENCED_OUT",
      ownershipStatus: "fenced_out",
      reason: `Bot 已迁往 ${cutoverReceipt.homeHostId}`,
    });

    await this.bridge.archiveAndEvictBot({
      botId: job.botId,
      migrationId: job.migrationId,
      targetHostId: cutoverReceipt.homeHostId,
      targetEpoch: cutoverReceipt.ownerEpoch,
    });

    await this.syncLocalOwnershipToLedger();
    this.updateJob(job, { state: "COMPLETED", cutoverReceipt });
    this.relay?.requestDirectorySync();
    setTimeout(() => {
      void this.syncPeerSnapshot(job.toHostId).catch(() => {});
    }, 120);
  }

  async syncPeerSnapshot(hostId: string): Promise<PeerBotView | undefined> {
    if (!this.relay || !this.relay.controlConnected) return undefined;
    const existing = this.directoryRequests.get(hostId);
    if (existing) return existing;
    const relay = this.relay;
    const reqId = `sync:${randomUUID()}`;
    const signature = this.peerDirectoryProofs.get(hostId);
    const request = this.sendRpc(hostId, reqId, { kind: "directory.sync.req", requestId: reqId, directoryVersion: 2, panelVersion: 2, previewVersion: 1, routineVersion: 2,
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

  async buildLocalPeerView(): Promise<PeerBotView> {
    if (this.prevLocalSnapshot) return this.projectLocalPeerView(this.prevLocalSnapshot, this.prevLocalSnapshotSeq);
    const { snapshot, seq } = await this.bridge.readLocalState();
    return this.projectLocalPeerView(snapshot, seq);
  }

  private projectLocalPeerView(snapshot: Snapshot, seq: number): PeerBotView {
    const placements = this.store.readPlacementState().bots;
    const counts = runningCounts(snapshot.works);
    const completions = doneCounts(snapshot.works);
    const bots = snapshot.bots.filter(b => {
      const p = placements[b.id];
      const status = this.bootGates.get(b.id)?.ownershipStatus ?? b.ownershipStatus;
      return (p?.homeHostId ?? b.homeHostId ?? this.hostId) === this.hostId &&
        (p?.placement ?? b.placement ?? "active") === "active" && (!status || status === "active");
    }).map(b => ({ ...directoryBot(b), homeHostId: this.hostId, runningWorkCount: counts.get(b.id) ?? 0,
      ...(completions.get(b.id) ?? { doneWorkCount: 0, recentDoneWorkIds: [] }),
    }));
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
      this.peerViews.size === 0 && this.receivedShares.size === 0 && this.guestPeers.size === 0 && this.peerSubscriptions.size === 0;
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
        replied = applyReplyTime(nextPrev, msg.threadId, msg.lastReplyAt);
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
          this.pushSharedDirectories(previous && previous.ownerBotId !== msg.work.ownerBotId ? undefined : msg.work.ownerBotId);
          this.broadcastGuestDelta(msg.seq, { type: "thread.delta", threadId: msg.work.threadId, messages: [],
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
        this.pushSharedDirectories();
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
  ) {
    if (!compact) {
      const panelVer = this.panelV2Peers.has(host) ? 2 : 1;
      this.relay?.sendControlPacket(host, { kind: "snapshot.sync.res", requestId, snapshot: view, directoryVersion: 2, panelVersion: panelVer, previewVersion: 1, routineVersion: 2 }, requestId);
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
      packet = compactDirectory(view, requestId, previews ? this.prevLocalSnapshot?.messages : undefined);
      signature = previews || sync ? createHash("sha256").update(JSON.stringify([packet.label, packet.bots])).digest("hex") : undefined;
      if (precomputed && signature !== undefined) precomputed.set(previews, { packet, signature });
    }
    if (!requested && previews && this.previewPeers.get(host) === signature) return;
    if (sync && signature) {
      this.relay?.sendControlPacket(host, known === signature ? {
        kind: "directory.unchanged", requestId, seq: packet.seq, syncVersion: PEER_SYNC_VERSION, signature, panelVersion: 2, routineVersion: 2,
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

  private sharedDirectoryBot(snapshot: Snapshot, botId: string, epoch: number): DirectoryEntry | undefined {
    const bot = snapshot.bots.find(b => b.id === botId);
    if (!bot) return;
    this.assertLocalTarget(bot, epoch, `dm:${botId}`);
    const { id, threadId, name, color, shape, createdAt, lastReplyAt } = bot;
    const base = { id, threadId, name, color, shape, ownerEpoch: epoch,
      ...(createdAt !== undefined ? { createdAt } : {}), ...(lastReplyAt !== undefined ? { lastReplyAt } : {}) };
    if (bot.hidden) return base;
    const works = snapshot.works.filter(w => shareWorkBelongsToBot(w, bot));
    return { ...base, runningWorkCount: runningCounts(works).get(id) ?? 0,
      ...(doneCounts(works).get(id) ?? { doneWorkCount: 0, recentDoneWorkIds: [] }) };
  }

  private pushSharedDirectories(botId?: string): void {
    const relay = this.relay, snapshot = this.prevLocalSnapshot;
    if (!relay?.controlConnected || !this.freshShareDirectory || this.closing || !snapshot) return;
    for (const [peer, { grantId, epoch }] of this.guestPeers) {
      const owner = this.ownedShares.get(grantId)?.grant.botId;
      if (!owner || botId && owner !== botId || !this.panelPeers.has(peer) || !relay.isPeerOnline(peer)) continue;
      try {
        const bot = this.sharedDirectoryBot(snapshot, owner, epoch);
        if (!bot) continue;
        const signature = JSON.stringify(bot);
        if (signature === this.directorySignatures.get(peer)) continue;
        relay.sendControlPacket(peer, { kind: "share.directory.res", requestId: `share-dir-push:${randomUUID()}`,
          seq: this.prevLocalSnapshotSeq, previewVersion: 1, shareVersion: 1, panelVersion: 1, bot });
        this.directorySignatures.set(peer, signature);
      } catch {
        // The lease or connection changed while publishing.
      }
    }
  }

  private broadcastDeltaToPeers(seq: number, event: EventPayload): void {
    if (!this.relay || !this.relay.controlConnected) return;
    if (event.type !== "thread.delta") return;
    this.broadcastGuestDelta(seq, event);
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

  private broadcastGuestDelta(seq: number, event: ThreadDelta): void {
    const relay = this.relay, snapshot = this.prevLocalSnapshot;
    if (!relay?.controlConnected || !snapshot || !this.guestPeers.size) return;
    const bot = snapshot.bots.find(b => b.threadId === event.threadId);
    if (!bot) return;
    const count = runningCounts(snapshot.works).get(bot.id) ?? 0;
    const selectedCards = new Set([...(event.attentions ?? []).map(a => a.id), ...event.messages.flatMap(m => m.attentionId ? [m.attentionId] : [])]);
    const attentionById = new Map(snapshot.attentions.filter(a => a.threadId === event.threadId).map(a => [a.id, a]));
    for (const attention of event.attentions ?? []) attentionById.set(attention.id, attention);
    for (const [peer, { grantId, epoch }] of this.guestPeers) {
      const entry = this.ownedShares.get(grantId), stream = this.outboundStreams.get(peer);
      if (!entry || entry.grant.botId !== bot.id || this.peerSubscriptions.get(peer) !== event.threadId || !stream || !relay.isPeerOnline(peer)) continue;
      const principal = guestPrincipal(entry.grant, () => this.guestPeers.has(peer) && relay === this.relay && relay.isPeerOnline(peer));
      try {
        this.assertLocalTarget(bot, epoch, event.threadId);
        const projected = projectShareHistory(principal, event.messages, [...attentionById.values()]);
        const { threadId, typing, lastReplyAt } = event;
        relay.sendControlPacket(peer, { kind: "event.push", fromHostId: this.hostId, seq,
          stream: { requestId: stream.requestId, ordinal: ++stream.ordinal, ownerEpoch: epoch },
          event: { type: "thread.delta", threadId, typing, messages: projected.messages,
            ...(!this.panelPeers.has(peer) ? { runningWorkCount: count } : {}),
            attentions: projected.attentions.filter(a => selectedCards.has(a.id)),
            attentionPlaceholders: projected.attentionPlaceholders.filter(a => selectedCards.has(a.id)),
            ...(lastReplyAt !== undefined ? { lastReplyAt } : {}) },
        });
      } catch {
        // The authoritative lease or connection changed while publishing.
      }
    }
  }

  private isVisiblePeerBot(bot: Bot, hostId: string): boolean {
    if (bot.share?.role === "guest") return this.receivedShares.get(hostId)?.home.ownerEpoch === bot.ownerEpoch;
    const lease = bot.migratable ? this.directoryLeases.get(ownerId(hostId, bot.id)) : undefined;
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
      const lease = bot.migratable ? this.directoryLeases.get(ownerId(fromHostId, bot.id)) : undefined;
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
    applyReplyTime(view, threadId, delta.lastReplyAt);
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

  private nextEmitSeq(localSeq: number): number {
    this.lastLocalSeq = Math.max(this.lastLocalSeq, localSeq);
    return this.currentSeq(localSeq);
  }

  mergeSnapshot(localSnapshot: Snapshot): Snapshot {
    const placementFile = this.store.readPlacementState();
    const localBots: Bot[] = localSnapshot.bots.map((b) => {
      const gate = this.bootGates.get(b.id);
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
      lastSeenAt: Date.now(),
      self: true,
      botCount: localBots.length,
      shareVersion: 1,
      panelVersion: 2,
      routineVersion: 2,
    };

    if (!this.credentials && this.directoryDevices.length === 0 && this.receivedShares.size === 0 && this.jobs.size === 0) {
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
      ...[...this.receivedShares].map(([hostId, { home }]) => ({ hostId, online: home.online && this.relay?.isPeerOnline(hostId) === true }))];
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
          lastSeenAt: d.lastSeenAt,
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

    const migrations: MigrationJobView[] = [...this.jobs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 12)
      .map((j): MigrationJobView => ({
        migrationId: j.migrationId,
        botId: j.botId,
        botName: j.botName,
        fromHostId: j.fromHostId,
        toHostId: j.toHostId,
        state: j.state,
        ...(j.progressBytes !== undefined ? { progressBytes: j.progressBytes } : {}),
        ...(j.totalBytes !== undefined ? { totalBytes: j.totalBytes } : {}),
        ...(j.error ? { error: j.error } : {}),
        updatedAt: j.updatedAt,
      }));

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

function basenameSafe(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function isPreviewReply(packet: ControlPacket): boolean {
  return packet.kind === "preview.meta" || packet.kind === "preview.done" || packet.kind === "preview.lease" || packet.kind === "preview.error";
}

function safeJoinedPath(root: string, rel: string): string | undefined {
  const cleanRoot = resolve(root);
  const candidate = resolve(cleanRoot, rel);
  if (candidate === cleanRoot || !candidate.startsWith(`${cleanRoot}${sep}`)) {
    return undefined;
  }
  return candidate;
}

function verifyStagedSession(session: StagingSession): { ok: boolean; error?: string } {
  const bundlePath = join(session.stagedDir, "bundle.json");
  if (!existsSync(bundlePath)) {
    return { ok: false, error: "迁移暂存区缺少 bundle.json" };
  }
  let bundle: BotMigrationBundle;
  try {
    bundle = JSON.parse(readFileSync(bundlePath, "utf8")) as BotMigrationBundle;
    session.bundle = bundle;
  } catch {
    return { ok: false, error: "迁移暂存区 bundle.json 已损坏" };
  }
  const { manifestSha256: actualManifestSha, ...withoutSha } = bundle;
  const computedManifest = sha256Json(withoutSha);
  if (actualManifestSha !== computedManifest) {
    return { ok: false, error: "MIGRATION_BUNDLE_TAMPERED:迁移清单 SHA-256 校验不匹配" };
  }
  for (const [imgId, meta] of Object.entries(bundle.imageChecksums)) {
    const p = join(session.stagedDir, "images", basenameSafe(imgId));
    if (!existsSync(p)) return { ok: false, error: `缺少图片文件：${imgId}` };
    const buf = readFileSync(p);
    if (buf.length !== meta.bytes || sha256Buffer(buf) !== meta.sha256) {
      return { ok: false, error: `图片文件校验失败：${imgId}` };
    }
  }
  for (const [relPath, meta] of Object.entries(bundle.workspaceChecksums)) {
    const p = safeJoinedPath(join(session.stagedDir, "workspace"), relPath);
    if (!p || !existsSync(p)) return { ok: false, error: `缺少工作区文件：${relPath}` };
    const buf = readFileSync(p);
    if (buf.length !== meta.bytes || sha256Buffer(buf) !== meta.sha256) {
      return { ok: false, error: `工作区文件校验失败：${relPath}` };
    }
  }
  return { ok: true };
}

type ThreadDeltaTarget = {
  messages: Message[];
  attentions?: Attention[];
  attentionPlaceholders?: ShareAttentionPlaceholder[];
  typing: Record<string, boolean>;
  chatActivity?: Record<string, Snapshot["chatActivity"] extends Record<string, infer V> | undefined ? V : never>;
  chatTools?: Snapshot["chatTools"];
  errors: Record<string, string>;
  threadHistory?: Record<string, ThreadHistorySummary>;
};

type PeerThreadWindow = ThreadDeltaTarget & {
  botId: string;
  epoch: number;
  lastUsed: number;
  attentions: Attention[];
  proof?: { limit: number; digest: string };
};

function mergePeerAttentions(current: readonly Attention[], next: readonly Attention[]): Attention[] {
  const byId = new Map<string, Attention>();
  for (const a of current) byId.set(a.id, a);
  for (const a of next) byId.set(a.id, a);
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

function mergePlaceholders(current: readonly ShareAttentionPlaceholder[] = [], next: readonly ShareAttentionPlaceholder[]): ShareAttentionPlaceholder[] {
  const byId = new Map(current.map(card => [card.id, card]));
  for (const card of next) byId.set(card.id, card);
  return [...byId.values()];
}

/** Raises a Bot's reply time from an owner delta. Older or replayed deltas leave it unchanged. */
function applyReplyTime(target: { bots: Bot[] }, threadId: string, at: number | undefined): boolean {
  if (at === undefined) return false;
  const index = target.bots.findIndex((b) => b.threadId === threadId);
  if (index < 0 || (target.bots[index]!.lastReplyAt ?? 0) >= at) return false;
  target.bots = target.bots.map((b, i) => (i === index ? { ...b, lastReplyAt: at } : b));
  return true;
}

function applyThreadDeltaToTarget(
  target: ThreadDeltaTarget,
  event: Extract<EventPayload, { type: "thread.delta" }>,
): void {
  const existingIdx = new Map<string, number>();
  const mergedMessages = [...target.messages];
  for (let i = 0; i < mergedMessages.length; i++) existingIdx.set(mergedMessages[i]!.id, i);
  for (const m of event.messages) {
    const idx = existingIdx.get(m.id);
    if (idx === undefined) {
      existingIdx.set(m.id, mergedMessages.length);
      mergedMessages.push(m);
    } else {
      mergedMessages[idx] = m;
    }
  }
  const others: Message[] = [];
  const threadMsgs: Message[] = [];
  for (const m of mergedMessages) {
    if (m.threadId === event.threadId) threadMsgs.push(m);
    else others.push(m);
  }
  target.messages = others.concat(threadMsgs.slice(-CHAT_RECENT_WINDOW));
  if (event.attentions?.length && target.attentions) {
    target.attentions = mergePeerAttentions(target.attentions, event.attentions);
  }
  if (event.attentionPlaceholders?.length) target.attentionPlaceholders = mergePlaceholders(target.attentionPlaceholders, event.attentionPlaceholders);
  target.typing = { ...target.typing, [event.threadId]: event.typing };
  if (event.chatActivity) {
    target.chatActivity = { ...target.chatActivity, [event.threadId]: event.chatActivity };
  } else if (target.chatActivity) {
    const nextAct = { ...target.chatActivity };
    delete nextAct[event.threadId];
    target.chatActivity = nextAct;
  }
  if (event.chatTools) {
    target.chatTools = { ...target.chatTools, [event.threadId]: event.chatTools };
  } else if (target.chatTools?.[event.threadId]) {
    const nextTools = { ...target.chatTools };
    delete nextTools[event.threadId];
    target.chatTools = nextTools;
  }
  const nextErrors = { ...target.errors };
  if (event.error) nextErrors[event.threadId] = event.error;
  else delete nextErrors[event.threadId];
  target.errors = nextErrors;
  if (event.threadHistory) {
    target.threadHistory = { ...(target.threadHistory ?? {}), [event.threadId]: event.threadHistory };
  }
}

function computeSnapshotDeltas(prev: Snapshot | undefined, next: Snapshot, subscriptions: Set<string>): EventPayload[] {
  if (!prev || !subscriptions.size) return [];
  const deltas: EventPayload[] = [];

  for (const thread of next.threads) {
    if (!subscriptions.has(thread.id)) continue;
    const nextMsgs = next.messages.filter((m) => m.threadId === thread.id);
    const prevMsgs = prev.messages.filter((m) => m.threadId === thread.id);
    const prevAtts = prev.attentions.filter((a) => a.threadId === thread.id);
    const nextAtts = next.attentions.filter((a) => a.threadId === thread.id);
    const prevTyping = Boolean(prev.typing[thread.id]);
    const nextTyping = Boolean(next.typing[thread.id]);
    const prevAct = prev.chatActivity?.[thread.id];
    const nextAct = next.chatActivity?.[thread.id];
    const prevTools = prev.chatTools?.[thread.id];
    const nextTools = next.chatTools?.[thread.id];
    const prevErr = prev.errors[thread.id];
    const nextErr = next.errors[thread.id];
    const msgChanged =
      nextMsgs.length !== prevMsgs.length ||
      nextMsgs.at(-1)?.id !== prevMsgs.at(-1)?.id ||
      nextMsgs.at(-1)?.text !== prevMsgs.at(-1)?.text;
    const prevAttMap = new Map(prevAtts.map((a) => [a.id, JSON.stringify(a)]));
    const attChanged =
      nextAtts.length !== prevAtts.length ||
      nextAtts.some((a) => prevAttMap.get(a.id) !== JSON.stringify(a));
    const toolsChanged = JSON.stringify(prevTools ?? null) !== JSON.stringify(nextTools ?? null);
    const bot = next.bots.find((b) => b.threadId === thread.id);
    if (msgChanged || attChanged || prevTyping !== nextTyping || prevAct !== nextAct || toolsChanged || prevErr !== nextErr) {
      const recentMessages = nextMsgs.slice(-10);
      const recentAttIds = new Set(recentMessages.map((m) => m.attentionId).filter((id): id is string => Boolean(id)));
      const deltaAttentions = nextAtts.filter(
        (a) => a.state === "open" || prevAttMap.get(a.id) !== JSON.stringify(a) || recentAttIds.has(a.id),
      );
      deltas.push({
        type: "thread.delta",
        threadId: thread.id,
        messages: recentMessages,
        typing: nextTyping,
        ...(nextAct ? { chatActivity: nextAct } : {}),
        ...(nextTools ? { chatTools: nextTools } : {}),
        ...(nextErr ? { error: nextErr } : {}),
        ...(deltaAttentions.length ? { attentions: deltaAttentions } : {}),
        ...(bot?.lastReplyAt === undefined ? {} : { lastReplyAt: bot.lastReplyAt }),
      });
    }
  }

  return deltas;
}
