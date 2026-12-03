import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Bot, BotOwnershipStatus, MigrationJobView } from "../protocol.ts";
import { readJson, writePrivateJson } from "../runtime/private-json.ts";
import { atomicWriteBytes, sha256Buffer, sha256Json } from "./bundle.ts";
import { coordinatorRequest, CoordinatorHttpError } from "./http-client.ts";
import type { HostIdentityStore } from "./identity.ts";
import type { AppMultihostBridge, MultiHostOptions } from "./manager.ts";
import type { RelayClient } from "./relay-client.ts";
import { basenameSafe, safeJoinedPath } from "./thread-sync.ts";
import type {
  AbortReceipt,
  AccountCredentials,
  BootGateStatus,
  BotLeaseInfo,
  BotMigrationBundle,
  ControlPacket,
  CutoverReceipt,
  FreezeReceipt,
  HostIdentity,
  MigrationJobDisk,
} from "./types.ts";

const REMOTE_RPC_TIMEOUT_MS = 18_000;
const STAGED_MAX_CHUNKS_PER_STREAM = 8_192;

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

export type StagingSession = {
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

export type PendingImageDownload = {
  resolve: (value: { mimeType: string; bytes: Buffer }) => void;
  reject: (err: Error) => void;
  streamId: string;
  hostId: string;
  mimeType?: string;
  totalBytes?: number;
  expectedSha256?: string;
  timer: ReturnType<typeof setTimeout>;
};

export interface MigrationHost {
  readonly store: HostIdentityStore;
  readonly identity: HostIdentity;
  readonly bridge: AppMultihostBridge;
  readonly options: MultiHostOptions;
  credentials(): AccountCredentials | undefined;
  relay(): RelayClient | undefined;
  pendingImages(): Map<string, PendingImageDownload>;
  directoryLeases(): Map<string, BotLeaseInfo>;
  setBootGate(botId: string, gate: { status: BootGateStatus; ownershipStatus: BotOwnershipStatus; reason?: string }): void;
  hasRoutineV2Peer(hostId: string): boolean;
  assertBotExecutable(bot: Pick<Bot, "id" | "migratable">): void;
  sendRpc(targetHostId: string, requestId: string, packet: ControlPacket, timeoutMs?: number): Promise<ControlPacket>;
  resolvePendingRpc(requestId: string, packet: ControlPacket): void;
  syncLocalOwnershipToLedger(): Promise<void>;
  emitMergedSnapshotNow(bumpOffset?: boolean): void;
  syncPeerSnapshot(hostId: string): Promise<unknown>;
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

/** Coordinates Bot migration staging, bulk transfer, atomic CAS cutover, and recovery. */
export class MigrationCoordinator {
  private readonly host: MigrationHost;
  readonly jobs = new Map<string, MigrationJobDisk>();
  private readonly stagingByMigration = new Map<string, StagingSession>();
  private readonly bulkBuffers = new Map<string, BulkReceiveBuffer>();
  private readonly activeMigrationRequests = new Map<string, string>();

  constructor(host: MigrationHost) {
    this.host = host;
    for (const job of host.store.listMigrationJobs()) {
      this.jobs.set(job.migrationId, job);
    }
  }

  deleteBulkBuffer(streamId: string): void {
    this.bulkBuffers.delete(streamId);
  }

  jobViews(): MigrationJobView[] {
    return [...this.jobs.values()]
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
  }

  findActiveSourceJob(botId: string): MigrationJobDisk | undefined {
    return [...this.jobs.values()].find(
      (j) => j.role === "source" && j.botId === botId && j.state !== "COMPLETED",
    );
  }

  async recoverStagedTargets(): Promise<void> {
    const stagingRoot = join(this.host.bridge.dataDir, "staging");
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
      if (meta.toHostId !== this.host.identity.hostId || meta.freezeReceipt?.inFlightCount !== 0) continue;
      const lease = this.host.directoryLeases().get(meta.botId);
      if (!lease || lease.homeHostId !== this.host.identity.hostId || lease.ownerEpoch < meta.expectedEpoch + 1) continue;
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

  async reconcileInterruptedSourceJobs(): Promise<void> {
    for (const job of this.jobs.values()) {
      if (job.role !== "source") continue;
      if (
        job.state === "CUTOVER_UNKNOWN" ||
        job.state === "CUTOVER_PENDING" ||
        job.state === "SOURCE_ARCHIVING_AND_EVICTING"
      ) {
        const lease = this.host.directoryLeases().get(job.botId);
        if (lease && (lease.homeHostId !== this.host.identity.hostId || lease.ownerEpoch > job.expectedEpoch)) {
          await this.finalizeSourceEviction(job, {
            migrationId: job.migrationId,
            botId: job.botId,
            fromHostId: this.host.identity.hostId,
            homeHostId: lease.homeHostId,
            ownerEpoch: lease.ownerEpoch,
            committedAt: Date.now(),
          });
        } else if (job.state === "CUTOVER_UNKNOWN") {
          // Stay frozen while awaiting explicit abort or verify.
          this.host.store.upsertBotPlacement({
            botId: job.botId,
            homeHostId: this.host.identity.hostId,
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
  }

  async handleIncomingBulkChunk(chunkEvent: {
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

    const pendingImages = this.host.pendingImages();
    if (chunkEvent.channel === "image" && pendingImages.get(chunkEvent.streamId)?.hostId !== chunkEvent.fromHostId) return;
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
      this.host.relay()?.sendControlPacket(chunkEvent.fromHostId, {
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
      const waiter = pendingImages.get(chunkEvent.streamId);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      pendingImages.delete(chunkEvent.streamId);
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

  async handleStageInit(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "migrate.stage.init" }>,
  ): Promise<void> {
    const relay = this.host.relay();
    if (packet.toHostId !== this.host.identity.hostId || packet.fromHostId !== fromHostId) {
      relay?.sendControlPacket(fromHostId, {
        kind: "migrate.stage.ready",
        requestId: packet.requestId,
        migrationId: packet.migrationId,
        ok: false,
        error: "目标主机与当前设备身份不匹配",
      });
      return;
    }
    if (packet.freezeReceipt.inFlightCount !== 0 || packet.freezeReceipt.migrationId !== packet.migrationId) {
      relay?.sendControlPacket(fromHostId, {
        kind: "migrate.stage.ready",
        requestId: packet.requestId,
        migrationId: packet.migrationId,
        ok: false,
        error: "缺少有效停稳证明（inFlightCount 必须为 0）",
      });
      return;
    }
    await relay?.ensureBulkConnected();
    const stagedDir = join(this.host.bridge.dataDir, "staging", packet.migrationId);
    mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
    const session: StagingSession = {
      migrationId: packet.migrationId,
      botId: packet.botId,
      fromHostId,
      toHostId: this.host.identity.hostId,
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
    relay?.sendControlPacket(fromHostId, {
      kind: "migrate.stage.ready",
      requestId: packet.requestId,
      migrationId: packet.migrationId,
      ok: true,
    });
  }

  async handleStageVerify(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "migrate.verify.req" }>,
  ): Promise<void> {
    const relay = this.host.relay();
    const session = this.stagingByMigration.get(packet.migrationId);
    if (!session || session.fromHostId !== fromHostId) {
      relay?.sendControlPacket(fromHostId, {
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
    relay?.sendControlPacket(fromHostId, {
      kind: "migrate.verify.res",
      requestId: packet.requestId,
      migrationId: packet.migrationId,
      ok: check.ok,
      ...(check.error ? { error: check.error } : {}),
    });
  }

  async handleTargetCommitRequest(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "migrate.commit.req" }>,
  ): Promise<void> {
    const relay = this.host.relay();
    const credentials = this.host.credentials();
    const session = this.stagingByMigration.get(packet.migrationId);
    if (!session || session.fromHostId !== fromHostId) {
      relay?.sendControlPacket(fromHostId, {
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
        relay?.sendControlPacket(fromHostId, {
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
    if (session.freezeReceipt.inFlightCount !== 0 || !credentials) {
      relay?.sendControlPacket(fromHostId, {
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
      await this.host.options.beforeTargetCommitForMigration?.(session.migrationId);
      const commitRes = await coordinatorRequest<{ cutoverReceipt: CutoverReceipt; lease: BotLeaseInfo }>({
        baseUrl: credentials.coordinatorUrl,
        path: "/api/v1/migrations/commit",
        method: "POST",
        token: credentials.deviceToken,
        body: {
          migrationId: session.migrationId,
          botId: session.botId,
          fromHostId: session.fromHostId,
          toHostId: this.host.identity.hostId,
          expectedEpoch: session.expectedEpoch,
        },
      });
      this.host.directoryLeases().set(session.botId, commitRes.lease);
      await this.activateStagedOnTarget(session, commitRes.cutoverReceipt);
      if (this.host.options.dropCommitAckForMigration?.(session.migrationId)) {
        // Test hook: target committed CAS & activated cleanly, then simulated ACK frame loss on return.
        return;
      }
      relay?.sendControlPacket(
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
      relay?.sendControlPacket(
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

  async handleTargetCommitNotice(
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
      cutoverReceipt.homeHostId !== this.host.identity.hostId ||
      cutoverReceipt.ownerEpoch < session.bundle.targetEpoch
    ) {
      throw new Error("CUTOVER_RECEIPT_INVALID:缺少有效的权威接管提交结果");
    }

    const credentials = this.host.credentials();
    // Double-check against Coordinator lease authority before opening target execution.
    if (credentials) {
      const leaseRes = await coordinatorRequest<{ lease?: BotLeaseInfo }>({
        baseUrl: credentials.coordinatorUrl,
        path: `/api/v1/leases/${encodeURIComponent(session.botId)}`,
        method: "GET",
        token: credentials.deviceToken,
      });
      if (
        !leaseRes.lease ||
        leaseRes.lease.homeHostId !== this.host.identity.hostId ||
        leaseRes.lease.ownerEpoch < cutoverReceipt.ownerEpoch
      ) {
        throw new Error("AUTHORITATIVE_LEASE_MISMATCH:协调服务租约尚未确认本机接管");
      }
      this.host.directoryLeases().set(session.botId, leaseRes.lease);
    }

    this.host.store.upsertBotPlacement(
      {
        botId: session.botId,
        homeHostId: this.host.identity.hostId,
        ownerEpoch: cutoverReceipt.ownerEpoch,
        placement: "active",
        migratable: true,
        freezeReceipt: session.freezeReceipt,
        cutoverReceipt,
        updatedAt: Date.now(),
      },
      { bumpCounter: true },
    );
    this.host.setBootGate(session.botId, { status: "ACTIVE", ownershipStatus: "active" });

    const { seq } = await this.host.bridge.activateStagedBot({
      migrationId: session.migrationId,
      bundle: session.bundle,
      stagedDir: session.stagedDir,
      freezeReceipt: session.freezeReceipt,
      cutoverReceipt,
      localHostId: this.host.identity.hostId,
    });
    await this.host.syncLocalOwnershipToLedger();
    this.host.emitMergedSnapshotNow();
    void seq;
  }

  handleTargetAbortNotice(packet: Extract<ControlPacket, { kind: "migrate.abort.notice" }>): void {
    const session = this.stagingByMigration.get(packet.migrationId);
    if (!session) return;
    this.stagingByMigration.delete(packet.migrationId);
    if (existsSync(session.stagedDir)) {
      const discardedDir = join(this.host.bridge.dataDir, "archive", "aborted-staging", `${packet.migrationId}-${Date.now()}`);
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
    if (persist) this.host.store.saveMigrationJob(next);
    this.host.emitMergedSnapshotNow();
    return next;
  }

  async executeMigration(params: {
    botId: string;
    targetHostId: string;
    requestId: string;
  }): Promise<void> {
    const existingMigId = this.activeMigrationRequests.get(params.requestId);
    if (existingMigId) return;
    const credentials = this.host.credentials();
    const relay = this.host.relay();
    if (!credentials || !relay?.controlConnected) {
      throw new Error("必须连接协调服务才能发起迁移，禁止离线迁移");
    }
    if (params.targetHostId === this.host.identity.hostId) {
      throw new Error("不能将 Bot 迁移到当前同一台电脑");
    }
    const targetDev = relay.getDevice(params.targetHostId);
    if (!targetDev || !targetDev.online || targetDev.revokedAt !== undefined) {
      throw new Error("目标设备当前离线，请确认目标设备在线后再迁移");
    }
    if (targetDev.platform === "android") throw new Error("请选择可运行 Bot 的电脑");

    const local = await this.host.bridge.readLocalState();
    const bot = local.snapshot.bots.find((b) => b.id === params.botId);
    if (!bot) throw new Error("Bot 不存在或不在本机");
    if (!bot.migratable) {
      throw new Error("NOT_MIGRATABLE:该 Bot 当前为仅本机模式，请先右键选择「升级为可迁移 Bot」后再迁移");
    }
    this.host.assertBotExecutable(bot);
    if (local.snapshot.routines.some((r) => r.botId === bot.id) && !this.host.hasRoutineV2Peer(params.targetHostId)) {
      throw new Error("目标电脑的 DeepBot 版本过旧，不支持新版例行格式；请先升级目标电脑上的 DeepBot 再迁移");
    }
    const inFlight = await this.host.bridge.countBotInFlight(bot.id);
    if (inFlight > 0) {
      throw new Error("Bot 有正在进行中的对话或事项，请先停止后再迁移");
    }

    const migrationId = `mig-${randomUUID()}`;
    this.activeMigrationRequests.set(params.requestId, migrationId);
    const expectedEpoch = Math.max(1, bot.ownerEpoch ?? this.host.store.readPlacementState().bots[bot.id]?.ownerEpoch ?? 1);

    let job: MigrationJobDisk = {
      migrationId,
      botId: bot.id,
      botName: bot.name,
      role: "source",
      fromHostId: this.host.identity.hostId,
      toHostId: params.targetHostId,
      expectedEpoch,
      state: "QUIESCING",
      updatedAt: Date.now(),
    };
    job = this.updateJob(job, { state: "QUIESCING" });

    // Lock local execution synchronously before asking Coordinator to register freeze.
    this.host.setBootGate(bot.id, {
      status: "FROZEN_MIGRATING",
      ownershipStatus: "frozen_migrating",
      reason: "正在迁移冻结中，停止接收新消息与派工",
    });
    this.host.store.upsertBotPlacement(
      {
        botId: bot.id,
        homeHostId: this.host.identity.hostId,
        ownerEpoch: expectedEpoch,
        placement: "migrating_out",
        migratable: true,
        activeMigrationId: migrationId,
        updatedAt: Date.now(),
      },
      { bumpCounter: true },
    );
    await this.host.syncLocalOwnershipToLedger();

    // Confirm zero in-flight again after acquiring freeze lock to close TOCTOU window.
    const postFreezeInFlight = await this.host.bridge.countBotInFlight(bot.id);
    if (postFreezeInFlight > 0) {
      await this.revertPreFreezeAbort(job);
      throw new Error("冻结期间检测到新活动任务，已安全中止本次迁移");
    }

    let freezeReceipt: FreezeReceipt;
    try {
      const freezeRes = await coordinatorRequest<{ freezeReceipt: FreezeReceipt }>({
        baseUrl: credentials.coordinatorUrl,
        path: "/api/v1/migrations/freeze",
        method: "POST",
        token: credentials.deviceToken,
        body: {
          migrationId,
          botId: bot.id,
          fromHostId: this.host.identity.hostId,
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
    this.host.store.upsertBotPlacement({
      botId: bot.id,
      homeHostId: this.host.identity.hostId,
      ownerEpoch: expectedEpoch,
      placement: "migrating_out",
      migratable: true,
      activeMigrationId: migrationId,
      freezeReceipt,
      updatedAt: Date.now(),
    });

    try {
      const exported = await this.host.bridge.exportBotBundle({
        migrationId,
        botId: bot.id,
        fromHostId: this.host.identity.hostId,
        toHostId: params.targetHostId,
        expectedEpoch,
        targetEpoch: expectedEpoch + 1,
      });

      const bundleJson = Buffer.from(JSON.stringify(exported.bundle), "utf8");
      const bundleToSend = this.host.options.onCorruptOutgoingMigrationBundle
        ? this.host.options.onCorruptOutgoingMigrationBundle(bundleJson)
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

      const initRes = await this.host.sendRpc(
        params.targetHostId,
        `stage-init:${migrationId}`,
        {
          kind: "migrate.stage.init",
          requestId: `stage-init:${migrationId}`,
          migrationId,
          botId: bot.id,
          fromHostId: this.host.identity.hostId,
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
        await relay.sendBulkBuffer({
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
      const verifyRes = await this.host.sendRpc(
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
      const commitRpc = await this.host.sendRpc(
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
    this.host.store.upsertBotPlacement({
      botId: job.botId,
      homeHostId: this.host.identity.hostId,
      ownerEpoch: job.expectedEpoch,
      placement: "active",
      migratable: true,
      updatedAt: Date.now(),
    });
    this.host.setBootGate(job.botId, { status: "ACTIVE", ownershipStatus: "active" });
    await this.host.syncLocalOwnershipToLedger();
    this.updateJob(job, { state: "ABORTED_SAFE" });
  }

  private async abortAfterFreeze(job: MigrationJobDisk, reason: string): Promise<void> {
    this.updateJob(job, { state: "ABORT_CONFIRMING", error: reason });
    const credentials = this.host.credentials();
    if (!credentials) {
      // Cannot confirm atomic abort without Coordinator -> MUST stay frozen.
      this.updateJob(job, { state: "CUTOVER_UNKNOWN", error: `${reason}（离线无法确认中止，继续冻结）` });
      return;
    }
    try {
      const res = await coordinatorRequest<{ abortReceipt: AbortReceipt }>({
        baseUrl: credentials.coordinatorUrl,
        path: "/api/v1/migrations/abort",
        method: "POST",
        token: credentials.deviceToken,
        body: {
          migrationId: job.migrationId,
          botId: job.botId,
          fromHostId: this.host.identity.hostId,
          expectedEpoch: job.expectedEpoch,
        },
      });
      // Only atomic ABORTED receipt unfreezes the source Bot!
      this.host.store.upsertBotPlacement({
        botId: job.botId,
        homeHostId: this.host.identity.hostId,
        ownerEpoch: res.abortReceipt.ownerEpoch,
        placement: "active",
        migratable: true,
        updatedAt: Date.now(),
      });
      this.host.setBootGate(job.botId, { status: "ACTIVE", ownershipStatus: "active" });
      await this.host.syncLocalOwnershipToLedger();
      this.updateJob(job, { state: "ABORTED_SAFE", abortReceipt: res.abortReceipt, error: reason });
      try {
        this.host.relay()?.sendControlPacket(job.toHostId, {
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
            baseUrl: credentials.coordinatorUrl,
            path: `/api/v1/leases/${encodeURIComponent(job.botId)}`,
            method: "GET",
            token: credentials.deviceToken,
          }).catch(() => undefined);
          finalReceipt = {
            migrationId: job.migrationId,
            botId: job.botId,
            fromHostId: this.host.identity.hostId,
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

  async finalizeSourceEviction(job: MigrationJobDisk, cutoverReceipt: CutoverReceipt): Promise<void> {
    this.updateJob(job, { state: "SOURCE_ARCHIVING_AND_EVICTING", cutoverReceipt });

    const commitReqId = `commit-req:${job.migrationId}`;
    this.host.resolvePendingRpc(commitReqId, {
      kind: "migrate.commit.res",
      requestId: commitReqId,
      migrationId: job.migrationId,
      ok: true,
      cutoverReceipt,
    });

    // Deliver commit notice to target so it activates idempotently even if lease.changed hasn't arrived.
    try {
      this.host.relay()?.sendControlPacket(job.toHostId, {
        kind: "migrate.commit.notice",
        requestId: `commit-notice:${job.migrationId}`,
        migrationId: job.migrationId,
        cutoverReceipt,
      });
    } catch {
      // Target will also verify via Coordinator lease or reconnect.
    }

    this.host.store.upsertBotPlacement(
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
    this.host.setBootGate(job.botId, {
      status: "FENCED_OUT",
      ownershipStatus: "fenced_out",
      reason: `Bot 已迁往 ${cutoverReceipt.homeHostId}`,
    });

    await this.host.bridge.archiveAndEvictBot({
      botId: job.botId,
      migrationId: job.migrationId,
      targetHostId: cutoverReceipt.homeHostId,
      targetEpoch: cutoverReceipt.ownerEpoch,
    });

    await this.host.syncLocalOwnershipToLedger();
    this.updateJob(job, { state: "COMPLETED", cutoverReceipt });
    this.host.relay()?.requestDirectorySync();
    setTimeout(() => {
      void this.host.syncPeerSnapshot(job.toHostId).catch(() => {});
    }, 120);
  }
}
