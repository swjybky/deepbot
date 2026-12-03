import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { Bot, BotOwnershipStatus, BotPlacement } from "../protocol.ts";
import { dataDirectory, hostGuardFilePath } from "../runtime/data-directory.ts";
export { validateCoordinatorUrl } from "./device-session.ts";
import { readJson, writePrivateJson } from "../runtime/private-json.ts";
import { isRecord } from "../wire-values.ts";
import { computePubKeyFingerprint, generateHostKeyPairs } from "./crypto.ts";
import type {
  AccountCredentials,
  BootGateStatus,
  CutoverReceipt,
  FreezeReceipt,
  HostGuardRecord,
  HostIdentity,
  LocalBotPlacement,
  MigrationJobDisk,
  PeerBotView,
  PlacementStateFile,
} from "./types.ts";

export type HostGuardSnapshot = HostGuardRecord & {
  boundAt?: number;
  loggedOutCleanly?: boolean;
  minStateCounter: number;
};

export type ExtendedPlacementFile = PlacementStateFile & {
  stateCounter?: number;
};

function readOptionalJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return readJson(path);
  } catch {
    return undefined;
  }
}

export function resolveBootDecision(params: {
  bot: Pick<Bot, "id" | "migratable">;
  localHostId: string;
  placement: LocalBotPlacement | undefined;
  guard: HostGuardSnapshot;
  localStateCounter: number;
  hasAccountCredentials: boolean;
}): {
  effectiveMigratable: boolean;
  bootGate: BootGateStatus;
  ownershipStatus: BotOwnershipStatus;
  placement: BotPlacement;
  ownerEpoch: number;
  homeHostId: string;
  reason?: string;
} {
  const { bot, localHostId, placement, guard, localStateCounter, hasAccountCredentials } = params;

  const promoted = guard.promotedSourceBots[bot.id];
  if (promoted || placement?.promotedToBotId) {
    return {
      effectiveMigratable: false,
      bootGate: "PROMOTED_SUPERSEDED",
      ownershipStatus: "fenced_out",
      placement: "archived_out",
      ownerEpoch: placement?.ownerEpoch ?? 0,
      homeHostId: localHostId,
      reason: `该 Bot 已升级为可迁移实例（${promoted?.newBotId ?? placement?.promotedToBotId}），旧副本已停止执行。`,
    };
  }

  const rollbackDetected =
    localStateCounter < guard.minStateCounter ||
    (Boolean(guard.boundAccountId) && !hasAccountCredentials && !guard.loggedOutCleanly);

  const guarded = guard.migratableBots[bot.id];
  const effectiveMigratable = Boolean(bot.migratable || placement?.migratable || guarded?.migratable);
  const ownerEpoch = Math.max(placement?.ownerEpoch ?? 0, guarded?.maxEpochSeen ?? 0);
  const homeHostId = placement?.homeHostId ?? guarded?.lastKnownHomeHostId ?? localHostId;
  const knownPlacement = placement?.placement ?? guarded?.lastKnownPlacement ?? "active";

  if (rollbackDetected) {
    return {
      effectiveMigratable: true,
      bootGate: "OFFLINE_UNVERIFIED_LOCKED",
      ownershipStatus: effectiveMigratable && knownPlacement === "migrating_out" ? "frozen_migrating" : "offline_unverified",
      placement: knownPlacement,
      ownerEpoch,
      homeHostId,
      reason: "检测到本机数据目录早于最近一次账号绑定、资格切换或迁移状态，为防止旧快照离线双跑已进入只读锁定；请联网核验归属。",
    };
  }

  if (!effectiveMigratable) {
    return {
      effectiveMigratable: false,
      bootGate: "ACTIVE",
      ownershipStatus: "active",
      placement: "active",
      ownerEpoch: 0,
      homeHostId: localHostId,
    };
  }

  if (knownPlacement === "archived_out" || (homeHostId && homeHostId !== localHostId)) {
    return {
      effectiveMigratable: true,
      bootGate: "FENCED_OUT",
      ownershipStatus: "fenced_out",
      placement: "archived_out",
      ownerEpoch,
      homeHostId,
      reason: "该 Bot 的权威宿主已迁移至其他设备，本机副本已封存。",
    };
  }

  if (knownPlacement === "migrating_out") {
    return {
      effectiveMigratable: true,
      bootGate: "FROZEN_MIGRATING",
      ownershipStatus: "frozen_migrating",
      placement: "migrating_out",
      ownerEpoch,
      homeHostId,
      reason: "迁移切换状态尚未确认或正在进行中，本机副本保持持久冻结，等待协调服务裁决。",
    };
  }

  return {
    effectiveMigratable: true,
    bootGate: "PENDING_LEASE_VERIFY",
    ownershipStatus: "offline_unverified",
    placement: "active",
    ownerEpoch,
    homeHostId,
    reason: "正在向协调服务核验 Bot 权威宿主归属；完成核验前仅可只读查看。",
  };
}

export class HostIdentityStore {
  readonly dataDir: string;
  readonly identityPath: string;
  readonly accountPath: string;
  readonly placementPath: string;
  readonly migrationsDir: string;
  readonly remoteCacheDir: string;
  readonly guardPath: string;
  private identityCache: HostIdentity | undefined;
  private accountCache: AccountCredentials | null | undefined;
  private placementCache: ExtendedPlacementFile | undefined;
  private guardCache: HostGuardSnapshot | undefined;

  constructor(dataDir = dataDirectory(), env: NodeJS.ProcessEnv = process.env) {
    this.dataDir = resolve(dataDir);
    this.identityPath = join(this.dataDir, "host-identity.json");
    this.accountPath = join(this.dataDir, "account.json");
    this.placementPath = join(this.dataDir, "placement-state.json");
    this.migrationsDir = join(this.dataDir, "migrations");
    this.remoteCacheDir = join(this.dataDir, "cache", "remote");
    this.guardPath = hostGuardFilePath(this.dataDir, env);
  }

  ensureIdentity(defaultLabel?: string): HostIdentity {
    if (this.identityCache) return this.identityCache;
    const existing = readOptionalJson(this.identityPath);
    if (
      isRecord(existing) &&
      existing.version === 1 &&
      typeof existing.hostId === "string" &&
      typeof existing.deviceId === "string" &&
      typeof existing.signPubKey === "string" &&
      typeof existing.signPrivKey === "string" &&
      typeof existing.boxPubKey === "string" &&
      typeof existing.boxPrivKey === "string"
    ) {
      const loaded: HostIdentity = {
        version: 1,
        hostId: existing.hostId,
        deviceId: existing.deviceId,
        label: typeof existing.label === "string" && existing.label.trim() ? existing.label : defaultLabel ?? hostname(),
        platform: typeof existing.platform === "string" ? existing.platform : `${process.platform}-${process.arch}`,
        signPubKey: existing.signPubKey,
        signPrivKey: existing.signPrivKey,
        boxPubKey: existing.boxPubKey,
        boxPrivKey: existing.boxPrivKey,
        pubKeyFingerprint:
          typeof existing.pubKeyFingerprint === "string" && existing.pubKeyFingerprint.trim()
            ? existing.pubKeyFingerprint
            : computePubKeyFingerprint(existing.signPubKey),
        createdAt: typeof existing.createdAt === "number" ? existing.createdAt : Date.now(),
      };
      this.identityCache = loaded;
      return loaded;
    }
    const keys = generateHostKeyPairs();
    const created: HostIdentity = {
      version: 1,
      hostId: `host-${randomUUID()}`,
      deviceId: `dev-${randomUUID()}`,
      label: (defaultLabel ?? hostname()).trim() || "DeepBot Host",
      platform: `${process.platform}-${process.arch}`,
      signPubKey: keys.signPubKey,
      signPrivKey: keys.signPrivKey,
      boxPubKey: keys.boxPubKey,
      boxPrivKey: keys.boxPrivKey,
      pubKeyFingerprint: keys.pubKeyFingerprint,
      createdAt: Date.now(),
    };
    writePrivateJson(this.identityPath, created);
    this.identityCache = created;
    return created;
  }

  updateIdentityLabel(label: string): HostIdentity {
    const current = this.ensureIdentity();
    const next: HostIdentity = {
      ...current,
      label: label.trim() || current.label,
    };
    writePrivateJson(this.identityPath, next);
    this.identityCache = next;
    return next;
  }

  readAccount(): AccountCredentials | undefined {
    if (this.accountCache !== undefined) return this.accountCache ?? undefined;
    const raw = readOptionalJson(this.accountPath);
    if (
      !isRecord(raw) ||
      raw.version !== 1 ||
      typeof raw.coordinatorUrl !== "string" ||
      typeof raw.accountId !== "string" ||
      typeof raw.email !== "string" ||
      typeof raw.hostId !== "string" ||
      typeof raw.deviceId !== "string" ||
      typeof raw.deviceToken !== "string"
    ) {
      this.accountCache = null;
      return undefined;
    }
    const creds: AccountCredentials = {
      version: 1,
      coordinatorUrl: raw.coordinatorUrl,
      accountId: raw.accountId,
      email: raw.email,
      hostId: raw.hostId,
      deviceId: raw.deviceId,
      deviceToken: raw.deviceToken,
      loggedInAt: typeof raw.loggedInAt === "number" ? raw.loggedInAt : Date.now(),
    };
    this.accountCache = creds;
    return creds;
  }

  writeAccount(creds: AccountCredentials): void {
    writePrivateJson(this.accountPath, creds);
    this.accountCache = creds;
    this.bumpMonotonicBinding({
      accountId: creds.accountId,
      coordinatorUrl: creds.coordinatorUrl,
      hostId: creds.hostId,
      loggedOutCleanly: false,
    });
  }

  clearAccountCleanly(): void {
    if (existsSync(this.accountPath)) {
      const archiveDir = join(this.dataDir, "archive", "logged-out-accounts");
      mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
      try {
        renameSync(this.accountPath, join(archiveDir, `account-${Date.now()}.json`));
      } catch {
        writePrivateJson(this.accountPath, { cleared: true, clearedAt: Date.now() });
      }
    }
    this.accountCache = null;
    this.bumpMonotonicBinding({ loggedOutCleanly: true });
  }

  readPlacementState(): ExtendedPlacementFile {
    if (this.placementCache) return this.placementCache;
    const raw = readOptionalJson(this.placementPath);
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.bots)) {
      this.placementCache = { version: 1, bots: {}, stateCounter: 0 };
      return this.placementCache;
    }
    const bots: Record<string, LocalBotPlacement> = {};
    for (const [botId, entry] of Object.entries(raw.bots)) {
      if (!isRecord(entry) || typeof entry.botId !== "string") continue;
      const placement: BotPlacement =
        entry.placement === "migrating_out" || entry.placement === "archived_out" ? entry.placement : "active";
      bots[botId] = {
        botId: entry.botId,
        homeHostId: typeof entry.homeHostId === "string" ? entry.homeHostId : "",
        ownerEpoch: typeof entry.ownerEpoch === "number" ? entry.ownerEpoch : 0,
        placement,
        migratable: entry.migratable === true,
        ...(typeof entry.activeMigrationId === "string" ? { activeMigrationId: entry.activeMigrationId } : {}),
        ...(isRecord(entry.freezeReceipt) ? { freezeReceipt: entry.freezeReceipt as FreezeReceipt } : {}),
        ...(isRecord(entry.cutoverReceipt) ? { cutoverReceipt: entry.cutoverReceipt as CutoverReceipt } : {}),
        ...(typeof entry.promotedToBotId === "string" ? { promotedToBotId: entry.promotedToBotId } : {}),
        updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
      };
    }
    this.placementCache = {
      version: 1,
      bots,
      stateCounter: typeof raw.stateCounter === "number" ? raw.stateCounter : 0,
    };
    return this.placementCache;
  }

  readHostGuard(): HostGuardSnapshot {
    if (this.guardCache) return this.guardCache;
    const raw = readOptionalJson(this.guardPath);
    if (!isRecord(raw) || raw.version !== 1) {
      this.guardCache = {
        version: 1,
        dataDir: this.dataDir,
        migratableBots: {},
        promotedSourceBots: {},
        minStateCounter: 0,
      };
      return this.guardCache;
    }
    const migratableBots: HostGuardSnapshot["migratableBots"] = {};
    if (isRecord(raw.migratableBots)) {
      for (const [botId, item] of Object.entries(raw.migratableBots)) {
        if (!isRecord(item) || item.migratable !== true) continue;
        const lastKnownPlacement: BotPlacement =
          item.lastKnownPlacement === "migrating_out" || item.lastKnownPlacement === "archived_out"
            ? item.lastKnownPlacement
            : "active";
        migratableBots[botId] = {
          migratable: true,
          maxEpochSeen: typeof item.maxEpochSeen === "number" ? item.maxEpochSeen : 0,
          lastKnownHomeHostId: typeof item.lastKnownHomeHostId === "string" ? item.lastKnownHomeHostId : "",
          lastKnownPlacement,
          ...(typeof item.activeMigrationId === "string" ? { activeMigrationId: item.activeMigrationId } : {}),
          updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
        };
      }
    }
    const promotedSourceBots: HostGuardSnapshot["promotedSourceBots"] = {};
    if (isRecord(raw.promotedSourceBots)) {
      for (const [botId, item] of Object.entries(raw.promotedSourceBots)) {
        if (!isRecord(item) || typeof item.newBotId !== "string") continue;
        promotedSourceBots[botId] = {
          newBotId: item.newBotId,
          promotedAt: typeof item.promotedAt === "number" ? item.promotedAt : Date.now(),
        };
      }
    }
    this.guardCache = {
      version: 1,
      dataDir: typeof raw.dataDir === "string" ? raw.dataDir : this.dataDir,
      ...(typeof raw.boundAccountId === "string" ? { boundAccountId: raw.boundAccountId } : {}),
      ...(typeof raw.boundCoordinatorUrl === "string" ? { boundCoordinatorUrl: raw.boundCoordinatorUrl } : {}),
      ...(typeof raw.boundHostId === "string" ? { boundHostId: raw.boundHostId } : {}),
      ...(typeof raw.boundAt === "number" ? { boundAt: raw.boundAt } : {}),
      ...(typeof raw.loggedOutCleanly === "boolean" ? { loggedOutCleanly: raw.loggedOutCleanly } : {}),
      migratableBots,
      promotedSourceBots,
      minStateCounter: typeof raw.minStateCounter === "number" ? raw.minStateCounter : 0,
    };
    return this.guardCache;
  }

  private bumpMonotonicBinding(patch: {
    accountId?: string;
    coordinatorUrl?: string;
    hostId?: string;
    loggedOutCleanly?: boolean;
  }): number {
    const prevPlacement = this.readPlacementState();
    const prevGuard = this.readHostGuard();
    const nextCounter = Math.max(prevPlacement.stateCounter ?? 0, prevGuard.minStateCounter) + 1;
    const nextPlacement: ExtendedPlacementFile = {
      ...prevPlacement,
      bots: { ...prevPlacement.bots },
      stateCounter: nextCounter,
    };
    writePrivateJson(this.placementPath, nextPlacement);
    this.placementCache = nextPlacement;
    const nextGuard: HostGuardSnapshot = {
      ...prevGuard,
      migratableBots: { ...prevGuard.migratableBots },
      promotedSourceBots: { ...prevGuard.promotedSourceBots },
      version: 1,
      dataDir: this.dataDir,
      ...(patch.accountId !== undefined ? { boundAccountId: patch.accountId, boundAt: prevGuard.boundAt ?? Date.now() } : {}),
      ...(patch.coordinatorUrl !== undefined ? { boundCoordinatorUrl: patch.coordinatorUrl } : {}),
      ...(patch.hostId !== undefined ? { boundHostId: patch.hostId } : {}),
      ...(patch.loggedOutCleanly !== undefined ? { loggedOutCleanly: patch.loggedOutCleanly } : {}),
      minStateCounter: nextCounter,
    };
    writePrivateJson(this.guardPath, nextGuard);
    this.guardCache = nextGuard;
    return nextCounter;
  }

  upsertBotPlacement(entry: LocalBotPlacement, options?: { bumpCounter?: boolean }): void {
    const prevPlacement = this.readPlacementState();
    const prevGuardDoc = this.readHostGuard();
    const prev = prevPlacement.bots[entry.botId];
    const prevGuard = prevGuardDoc.migratableBots[entry.botId];

    // Monotonicity: once migratable is true or epoch is raised, local metadata cannot regress it.
    const migratable = Boolean(entry.migratable || prev?.migratable || prevGuard?.migratable);
    const ownerEpoch = Math.max(entry.ownerEpoch, prev?.ownerEpoch ?? 0, prevGuard?.maxEpochSeen ?? 0);
    const nextEntry: LocalBotPlacement = {
      ...entry,
      migratable,
      ownerEpoch,
      updatedAt: Date.now(),
    };
    const nextPlacement: ExtendedPlacementFile = {
      ...prevPlacement,
      bots: { ...prevPlacement.bots, [entry.botId]: nextEntry },
    };
    const nextGuardDoc: HostGuardSnapshot = {
      ...prevGuardDoc,
      migratableBots: { ...prevGuardDoc.migratableBots },
      promotedSourceBots: { ...prevGuardDoc.promotedSourceBots },
    };

    if (options?.bumpCounter || migratable || prevGuard) {
      const nextCounter = Math.max(nextPlacement.stateCounter ?? 0, nextGuardDoc.minStateCounter) + (options?.bumpCounter ? 1 : 0);
      nextPlacement.stateCounter = nextCounter;
      nextGuardDoc.minStateCounter = Math.max(nextGuardDoc.minStateCounter, nextCounter);
    }

    writePrivateJson(this.placementPath, nextPlacement);
    this.placementCache = nextPlacement;

    if (migratable) {
      nextGuardDoc.migratableBots[entry.botId] = {
        migratable: true,
        maxEpochSeen: ownerEpoch,
        lastKnownHomeHostId: nextEntry.homeHostId,
        lastKnownPlacement: nextEntry.placement,
        ...(nextEntry.activeMigrationId ? { activeMigrationId: nextEntry.activeMigrationId } : {}),
        updatedAt: Date.now(),
      };
      writePrivateJson(this.guardPath, nextGuardDoc);
      this.guardCache = nextGuardDoc;
    }
  }

  recordPromotedSourceBot(oldBotId: string, newBotId: string, homeHostId: string): void {
    const prevPlacement = this.readPlacementState();
    const prevGuard = this.readHostGuard();
    const nextCounter = Math.max(prevPlacement.stateCounter ?? 0, prevGuard.minStateCounter) + 1;
    const nextPlacement: ExtendedPlacementFile = {
      ...prevPlacement,
      stateCounter: nextCounter,
      bots: {
        ...prevPlacement.bots,
        [oldBotId]: {
          botId: oldBotId,
          homeHostId,
          ownerEpoch: 0,
          placement: "archived_out",
          migratable: false,
          promotedToBotId: newBotId,
          updatedAt: Date.now(),
        },
      },
    };
    writePrivateJson(this.placementPath, nextPlacement);
    this.placementCache = nextPlacement;

    const nextGuard: HostGuardSnapshot = {
      ...prevGuard,
      minStateCounter: nextCounter,
      migratableBots: { ...prevGuard.migratableBots },
      promotedSourceBots: {
        ...prevGuard.promotedSourceBots,
        [oldBotId]: { newBotId, promotedAt: Date.now() },
      },
    };
    writePrivateJson(this.guardPath, nextGuard);
    this.guardCache = nextGuard;
  }

  listMigrationJobs(): MigrationJobDisk[] {
    if (!existsSync(this.migrationsDir)) return [];
    const items: MigrationJobDisk[] = [];
    for (const file of readdirSync(this.migrationsDir)) {
      if (!file.endsWith(".json")) continue;
      const raw = readOptionalJson(join(this.migrationsDir, file));
      if (isRecord(raw) && typeof raw.migrationId === "string" && typeof raw.botId === "string") {
        items.push(raw as MigrationJobDisk);
      }
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  saveMigrationJob(job: MigrationJobDisk): void {
    mkdirSync(this.migrationsDir, { recursive: true, mode: 0o700 });
    writePrivateJson(join(this.migrationsDir, `${job.migrationId}.json`), {
      ...job,
      updatedAt: Date.now(),
    });
  }

  saveRemotePeerCache(view: PeerBotView): void {
    mkdirSync(this.remoteCacheDir, { recursive: true, mode: 0o700 });
    const capped: PeerBotView = {
      ...view,
      messages: view.messages.slice(-40 * Math.max(1, view.threads.length)),
    };
    const parts = join(this.remoteCacheDir, "members");
    mkdirSync(parts, { recursive: true, mode: 0o700 });
    const members = capped.bots.map(bot => {
      const record = { hostId: view.hostId, accountScope: view.accountScope ?? "", epoch: bot.ownerEpoch ?? 0, bot };
      const key = createHash("sha256").update(JSON.stringify(record)).digest("hex");
      const path = join(parts, `${key}.json`);
      if (!existsSync(path)) writePrivateJson(path, record);
      return key;
    });
    // Publish the complete membership only after all referenced immutable objects exist.
    writePrivateJson(join(this.remoteCacheDir, `${encodeURIComponent(view.hostId)}.json`), { version: 3, base: { ...capped, bots: [] }, members });
    this.pruneOrphanMemberCaches(parts);
  }

  private pruneOrphanMemberCaches(partsDir: string): void {
    try {
      const referenced = new Set<string>();
      for (const file of readdirSync(this.remoteCacheDir)) {
        if (!file.endsWith(".json")) continue;
        const raw = readOptionalJson(join(this.remoteCacheDir, file));
        if (isRecord(raw) && raw.version === 3 && Array.isArray(raw.members)) {
          for (const key of raw.members) if (typeof key === "string") referenced.add(`${key}.json`);
        }
      }
      for (const file of readdirSync(partsDir)) {
        if (file.endsWith(".json") && !referenced.has(file)) {
          rmSync(join(partsDir, file), { force: true });
        }
      }
    } catch {
      // Best-effort garbage collection of unreferenced member cache objects.
    }
  }

  loadAllRemotePeerCaches(): PeerBotView[] {
    if (!existsSync(this.remoteCacheDir)) return [];
    const views: PeerBotView[] = [];
    for (const file of readdirSync(this.remoteCacheDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        let raw = readJson(join(this.remoteCacheDir, file));
        if (isRecord(raw) && raw.version === 3 && isRecord(raw.base) && Array.isArray(raw.members)) {
          const base = raw.base;
          const bots = raw.members.map(key => {
            if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) throw new Error("设备缓存索引损坏");
            const record = readJson(join(this.remoteCacheDir, "members", `${key}.json`));
            if (!isRecord(record) || !isRecord(record.bot) || record.hostId !== base.hostId || record.accountScope !== (base.accountScope ?? "") ||
                record.epoch !== (record.bot.ownerEpoch ?? 0) || createHash("sha256").update(JSON.stringify(record)).digest("hex") !== key) throw new Error("设备缓存版本不一致");
            return record.bot;
          });
          raw = { ...base, bots };
        }
        if (isRecord(raw) && typeof raw.hostId === "string" && Array.isArray(raw.bots)) {
          views.push(raw as PeerBotView);
        }
      } catch {
        // Ignore corrupt cache files.
      }
    }
    return views;
  }
}
