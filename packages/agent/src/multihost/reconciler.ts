import type { Bot, BotOwnershipStatus, BotPlacement } from "../protocol.ts";
import { coordinatorRequest } from "./http-client.ts";
import { resolveBootDecision, type HostIdentityStore } from "./identity.ts";
import type { AppMultihostBridge } from "./manager.ts";
import type { MigrationCoordinator } from "./migration-coordinator.ts";
import type { RelayClient } from "./relay-client.ts";
import type {
  AccountCredentials,
  BootGateStatus,
  BotLeaseInfo,
  DeviceDirectoryEntry,
  HostIdentity,
  PeerBotView,
} from "./types.ts";

type LeaseRegisterOutcome =
  | { status: "ACTIVE"; homeHostId: string; ownerEpoch: number; migratable: boolean }
  | { status: "NOT_MIGRATABLE"; homeHostId: string; ownerEpoch: number; migratable: false }
  | { status: "MIGRATING_FROZEN"; migrationId?: string; authoritative: BotLeaseInfo }
  | { status: "FENCED_OUT"; reason: string; authoritative: BotLeaseInfo };

export type BootGateEntry = {
  status: BootGateStatus;
  ownershipStatus: BotOwnershipStatus;
  reason?: string;
};

export interface ReconcilerHost {
  readonly store: HostIdentityStore;
  readonly identity: HostIdentity;
  readonly bridge: AppMultihostBridge;
  readonly peerViews: Map<string, PeerBotView>;
  readonly migrations: MigrationCoordinator;
  credentials(): AccountCredentials | undefined;
  relay(): RelayClient | undefined;
  isConnected(): boolean;
  directoryDevices(): DeviceDirectoryEntry[];
  updateDirectoryDevices(devices: DeviceDirectoryEntry[]): void;
  syncPeerSnapshot(hostId: string): Promise<PeerBotView | undefined>;
  emitMergedSnapshotNow(bumpOffset?: boolean): void;
}

/** Manages boot gates, authoritative lease reconciliation, ownership ledger sync, and execution fencing. */
export class HostReconciler {
  private readonly host: ReconcilerHost;
  readonly bootGates = new Map<string, BootGateEntry>();
  readonly directoryLeases = new Map<string, BotLeaseInfo>();
  private reconcileInFlight: Promise<void> | undefined;

  constructor(host: ReconcilerHost) {
    this.host = host;
  }

  async evaluateOfflineBootGates(): Promise<void> {
    const local = await this.host.bridge.readLocalState();
    const placementFile = this.host.store.readPlacementState();
    const guard = this.host.store.readHostGuard();
    const localStateCounter = placementFile.stateCounter ?? 0;
    this.bootGates.clear();

    for (const bot of local.snapshot.bots) {
      const placement = placementFile.bots[bot.id];
      const decision = resolveBootDecision({
        bot,
        localHostId: this.host.identity.hostId,
        placement,
        guard,
        localStateCounter,
        hasAccountCredentials: Boolean(this.host.credentials()),
      });
      this.bootGates.set(bot.id, {
        status: decision.bootGate,
        ownershipStatus: decision.ownershipStatus,
        ...(decision.reason ? { reason: decision.reason } : {}),
      });
    }
  }

  lockPendingBootGates(reason: string): void {
    for (const [botId, gate] of this.bootGates) {
      if (gate.status === "PENDING_LEASE_VERIFY") {
        this.bootGates.set(botId, {
          status: "OFFLINE_UNVERIFIED_LOCKED",
          ownershipStatus: "offline_unverified",
          reason,
        });
      }
    }
  }

  async syncLocalOwnershipToLedger(): Promise<void> {
    const local = await this.host.bridge.readLocalState();
    const placementFile = this.host.store.readPlacementState();
    const guard = this.host.store.readHostGuard();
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
    for (const view of this.host.peerViews.values()) {
      for (const b of view.bots) if (b.migratable) knownRemote.add(b.id);
    }
    for (const lease of this.directoryLeases.values()) {
      if (lease.homeHostId !== this.host.identity.hostId) knownRemote.add(lease.botId);
    }
    for (const job of this.host.migrations.jobs.values()) {
      if (job.role === "source" && job.state === "COMPLETED") knownRemote.add(job.botId);
    }

    for (const bot of local.snapshot.bots) {
      const gate = this.bootGates.get(bot.id);
      const placement = placementFile.bots[bot.id];
      const guarded = guard.migratableBots[bot.id];
      const migratable = Boolean(bot.migratable || placement?.migratable || guarded?.migratable);
      updates.set(bot.id, {
        homeHostId: placement?.homeHostId || bot.homeHostId || this.host.identity.hostId,
        ownerEpoch: Math.max(placement?.ownerEpoch ?? 0, bot.ownerEpoch ?? 0, guarded?.maxEpochSeen ?? 0),
        placement: placement?.placement ?? bot.placement ?? "active",
        migratable,
        ownershipStatus: gate?.ownershipStatus ?? (migratable ? "offline_unverified" : "active"),
      });
    }
    await this.host.bridge.syncLocalBotsMetadata(updates, [...knownRemote]);
  }

  async reconcileWithCoordinator(): Promise<void> {
    if (this.reconcileInFlight) return this.reconcileInFlight;
    this.reconcileInFlight = (async () => {
      const credentials = this.host.credentials();
      if (!credentials) return;
      const leaseRes = await coordinatorRequest<{ leases: BotLeaseInfo[]; devices: DeviceDirectoryEntry[] }>({
        baseUrl: credentials.coordinatorUrl,
        path: "/api/v1/leases",
        method: "GET",
        token: credentials.deviceToken,
      });
      this.host.updateDirectoryDevices(leaseRes.devices);
      this.host.relay()?.updateDevices(leaseRes.devices);
      this.directoryLeases.clear();
      for (const lease of leaseRes.leases) {
        this.directoryLeases.set(lease.botId, lease);
      }

      await this.host.migrations.recoverStagedTargets();
      const placementFile = this.host.store.readPlacementState();
      const guard = this.host.store.readHostGuard();

      // Reconcile any interrupted source migration jobs (including CUTOVER_UNKNOWN).
      await this.host.migrations.reconcileInterruptedSourceJobs();

      const registerItems: {
        botId: string;
        ownerEpoch: number;
        migratable: boolean;
        placement: "active" | "migrating_out" | "archived_out";
        activeMigrationId?: string;
      }[] = [];

      const evictedAfterFence: { botId: string; migrationId: string; homeHostId: string; ownerEpoch: number }[] = [];

      const reloaded = await this.host.bridge.readLocalState();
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
            homeHostId: this.host.identity.hostId,
            ownerEpoch: 0,
          });
          continue;
        }

        const isMigratable = Boolean(bot.migratable || placement?.migratable || guardBot?.migratable || authoritative?.migratable);
        const localEpoch = Math.max(bot.ownerEpoch ?? 0, placement?.ownerEpoch ?? 0, guardBot?.maxEpochSeen ?? 0);

        if (authoritative) {
          if (authoritative.homeHostId !== this.host.identity.hostId || authoritative.ownerEpoch > localEpoch) {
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
            this.host.store.upsertBotPlacement({
              botId: bot.id,
              homeHostId: this.host.identity.hostId,
              ownerEpoch: authoritative.ownerEpoch,
              placement: "migrating_out",
              migratable: true,
              ...(authoritative.activeMigrationId ? { activeMigrationId: authoritative.activeMigrationId } : {}),
              updatedAt: Date.now(),
            });
            continue;
          }
          this.bootGates.set(bot.id, { status: "ACTIVE", ownershipStatus: "active" });
          this.host.store.upsertBotPlacement({
            botId: bot.id,
            homeHostId: this.host.identity.hostId,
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
          const rollbackDetected = (placementFile.stateCounter ?? 0) < guard.minStateCounter;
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
        this.host.store.upsertBotPlacement({
          botId: item.botId,
          homeHostId: item.homeHostId,
          ownerEpoch: item.ownerEpoch,
          placement: "archived_out",
          migratable: true,
          updatedAt: Date.now(),
        });
        await this.host.bridge.archiveAndEvictBot({
          botId: item.botId,
          migrationId: item.migrationId,
          targetHostId: item.homeHostId,
          targetEpoch: item.ownerEpoch,
        });
      }

      const activeCreds = this.host.credentials();
      if (registerItems.length > 0 && activeCreds) {
        const regRes = await coordinatorRequest<{
          results: Record<string, LeaseRegisterOutcome>;
        }>({
          baseUrl: activeCreds.coordinatorUrl,
          path: "/api/v1/leases/register",
          method: "POST",
          token: activeCreds.deviceToken,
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
            await this.host.bridge.archiveAndEvictBot({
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
            this.host.store.upsertBotPlacement({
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
              accountId: activeCreds.accountId,
              botId,
              homeHostId: outcome.homeHostId,
              ownerEpoch: outcome.ownerEpoch,
              migratable: outcome.migratable,
              placement: "active",
              updatedAt: Date.now(),
            });
            this.bootGates.set(botId, { status: "ACTIVE", ownershipStatus: "active" });
            this.host.store.upsertBotPlacement({
              botId,
              homeHostId: this.host.identity.hostId,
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
      for (const dev of this.host.directoryDevices()) {
        if (dev.hostId !== this.host.identity.hostId && dev.online && dev.revokedAt === undefined) {
          void this.host.syncPeerSnapshot(dev.hostId).catch(() => {});
        }
      }

      this.host.emitMergedSnapshotNow();
    })();
    try {
      await this.reconcileInFlight;
    } finally {
      this.reconcileInFlight = undefined;
    }
  }

  async handleLeaseChanged(botId: string, lease: BotLeaseInfo): Promise<void> {
    const local = await this.host.bridge.readLocalState();
    const localBot = local.snapshot.bots.find((b) => b.id === botId);
    if (localBot && (localBot.migratable || this.host.store.readHostGuard().migratableBots[botId]) && lease.homeHostId !== this.host.identity.hostId) {
      const sourceJob = this.host.migrations.findActiveSourceJob(botId);
      if (sourceJob) {
        await this.host.migrations.finalizeSourceEviction(sourceJob, {
          migrationId: sourceJob.migrationId,
          botId,
          fromHostId: this.host.identity.hostId,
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
        await this.host.bridge.archiveAndEvictBot({
          botId,
          migrationId: lease.activeMigrationId ?? `fenced-${botId}-${Date.now()}`,
          targetHostId: lease.homeHostId,
          targetEpoch: lease.ownerEpoch,
        });
        await this.syncLocalOwnershipToLedger();
      }
    }
    this.host.emitMergedSnapshotNow();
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
    const placement = this.host.store.readPlacementState().bots[bot.id];
    if (placement?.placement === "migrating_out") {
      throw new Error("BOT_FROZEN_MIGRATING:Bot 正在迁移冻结中");
    }
    if (placement?.placement === "archived_out" || (placement?.homeHostId && placement.homeHostId !== this.host.identity.hostId)) {
      throw new Error("BOT_FENCED_OUT:Bot 已迁离本机");
    }
    if (bot.migratable && !this.directoryLeases.has(bot.id) && this.host.credentials()) {
      // Online verified lease may still be syncing unless already cleared once.
      const guard = this.host.store.readHostGuard();
      if (guard.migratableBots[bot.id] && !this.host.isConnected() && !placement?.homeHostId) {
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
    const credentials = this.host.credentials();
    if (!credentials || !this.host.isConnected()) {
      return {
        migratable: false,
        ownerEpoch: 0,
        homeHostId: this.host.identity.hostId,
        placement: "active",
        ownershipStatus: "active",
      };
    }
    const res = await coordinatorRequest<{
      results: Record<string, LeaseRegisterOutcome>;
    }>({
      baseUrl: credentials.coordinatorUrl,
      path: "/api/v1/leases/register",
      method: "POST",
      token: credentials.deviceToken,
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
    if (!outcome || outcome.status !== "ACTIVE" || outcome.homeHostId !== this.host.identity.hostId) {
      throw new Error("Bot 编号已被同一账号下的其他设备持有");
    }
    const lease: BotLeaseInfo = {
      accountId: credentials.accountId,
      botId,
      homeHostId: outcome.homeHostId,
      ownerEpoch: outcome.ownerEpoch,
      migratable: true,
      placement: "active",
      updatedAt: Date.now(),
    };
    this.directoryLeases.set(botId, lease);
    this.bootGates.set(botId, { status: "ACTIVE", ownershipStatus: "active" });
    this.host.store.upsertBotPlacement(
      {
        botId,
        homeHostId: this.host.identity.hostId,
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
      homeHostId: this.host.identity.hostId,
      placement: "active",
      ownershipStatus: "active",
    };
  }

  assertBotIdCanUpsert(botId: string, oldBot: Bot | undefined, requestedMigratable: boolean | undefined): void {
    const guard = this.host.store.readHostGuard();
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
}
