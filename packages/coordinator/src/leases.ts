import type { StatementSync } from "node:sqlite";
import { CoordinatorDb, CoordinatorError } from "./db.ts";
import type {
  AbortReceipt,
  BotLeaseRecord,
  CutoverReceipt,
  FreezeReceipt,
  LeaseRegistrationItem,
  LeaseVerificationOutcome,
  MigrationRecord,
  MigrationStatus,
} from "./types.ts";

function rowToLease(row: Record<string, unknown>): BotLeaseRecord {
  const activeMigrationId = typeof row.active_migration_id === "string" ? row.active_migration_id : undefined;
  return {
    accountId: String(row.account_id),
    botId: String(row.bot_id),
    homeHostId: String(row.home_host_id),
    ownerEpoch: Number(row.owner_epoch),
    migratable: Number(row.migratable) === 1,
    placement: row.placement as BotLeaseRecord["placement"],
    ...(activeMigrationId ? { activeMigrationId } : {}),
    updatedAt: Number(row.updated_at),
  };
}

function rowToMigration(row: Record<string, unknown>): MigrationRecord {
  const freezeReceipt = typeof row.freeze_receipt_json === "string"
    ? (JSON.parse(row.freeze_receipt_json) as FreezeReceipt)
    : undefined;
  const cutoverReceipt = typeof row.cutover_receipt_json === "string"
    ? (JSON.parse(row.cutover_receipt_json) as CutoverReceipt)
    : undefined;
  const abortReceipt = typeof row.abort_receipt_json === "string"
    ? (JSON.parse(row.abort_receipt_json) as AbortReceipt)
    : undefined;
  return {
    migrationId: String(row.migration_id),
    accountId: String(row.account_id),
    botId: String(row.bot_id),
    fromHostId: String(row.from_host_id),
    toHostId: String(row.to_host_id),
    expectedEpoch: Number(row.expected_epoch),
    status: row.status as MigrationStatus,
    ...(freezeReceipt ? { freezeReceipt } : {}),
    ...(cutoverReceipt ? { cutoverReceipt } : {}),
    ...(abortReceipt ? { abortReceipt } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class LeaseService {
  private readonly db: CoordinatorDb;
  private readonly stmtQueryLease: StatementSync;
  private readonly stmtQueryLeases: StatementSync;
  private readonly leaseCache = new Map<string, BotLeaseRecord | null>();
  private readonly accountLeasesCache = new Map<string, BotLeaseRecord[]>();

  constructor(db: CoordinatorDb) {
    this.db = db;
    this.stmtQueryLease = this.db.sqlite.prepare("SELECT * FROM bot_leases WHERE account_id = ? AND bot_id = ?");
    this.stmtQueryLeases = this.db.sqlite.prepare(
      "SELECT * FROM bot_leases WHERE account_id = ? AND bot_id NOT GLOB 'share-local:*' ORDER BY updated_at ASC",
    );
  }

  invalidate(accountId: string, botId?: string): void {
    this.accountLeasesCache.delete(accountId);
    if (botId !== undefined) {
      this.leaseCache.delete(`${accountId}\0${botId}`);
    } else {
      const prefix = `${accountId}\0`;
      for (const key of this.leaseCache.keys()) {
        if (key.startsWith(prefix)) this.leaseCache.delete(key);
      }
    }
  }

  registerBotLeases(
    accountId: string,
    hostId: string,
    items: readonly LeaseRegistrationItem[],
  ): Record<string, LeaseVerificationOutcome> {
    const now = Date.now();
    return this.db.immediate(() => {
      const results: Record<string, LeaseVerificationOutcome> = {};
      for (const item of items) {
        if (!item.botId.trim() || item.botId.startsWith("share-local:") || !Number.isInteger(item.ownerEpoch) || item.ownerEpoch < 1) {
          throw new CoordinatorError(400, "INVALID_LEASE_ITEM", `Bot 租约参数无效：${item.botId}`);
        }
        const existingRow = this.db.sqlite
          .prepare("SELECT * FROM bot_leases WHERE account_id = ? AND bot_id = ?")
          .get(accountId, item.botId) as Record<string, unknown> | undefined;

        if (!item.migratable) {
          if (existingRow) {
            const auth = rowToLease(existingRow);
            if (auth.migratable) {
              // Lineage rule: once a botId is migratable in the account, a tampered/rolled-back local flag cannot downgrade it.
              results[item.botId] = { status: "FENCED_OUT", reason: "IMMUTABLE_MIGRATABLE_MISMATCH", authoritative: auth };
              continue;
            }
            results[item.botId] = {
              status: "NOT_MIGRATABLE",
              homeHostId: auth.homeHostId,
              ownerEpoch: auth.ownerEpoch,
              migratable: false,
            };
            continue;
          }
          results[item.botId] = {
            status: "NOT_MIGRATABLE",
            homeHostId: hostId,
            ownerEpoch: item.ownerEpoch,
            migratable: false,
          };
          continue;
        }

        if (!existingRow) {
          this.db.sqlite
            .prepare(
              `INSERT INTO bot_leases (account_id, bot_id, home_host_id, owner_epoch, migratable, placement, active_migration_id, updated_at)
               VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
            )
            .run(
              accountId,
              item.botId,
              hostId,
              item.ownerEpoch,
              item.placement === "migrating_out" ? "migrating_out" : "active",
              item.activeMigrationId ?? null,
              now,
            );
          results[item.botId] = item.placement === "migrating_out"
            ? {
                status: "MIGRATING_FROZEN",
                ...(item.activeMigrationId ? { migrationId: item.activeMigrationId } : {}),
                authoritative: {
                  accountId,
                  botId: item.botId,
                  homeHostId: hostId,
                  ownerEpoch: item.ownerEpoch,
                  migratable: true,
                  placement: "migrating_out",
                  ...(item.activeMigrationId ? { activeMigrationId: item.activeMigrationId } : {}),
                  updatedAt: now,
                },
              }
            : { status: "ACTIVE", homeHostId: hostId, ownerEpoch: item.ownerEpoch, migratable: true };
          continue;
        }

        const auth = rowToLease(existingRow);
        if (auth.homeHostId !== hostId || auth.ownerEpoch !== item.ownerEpoch) {
          results[item.botId] = {
            status: "FENCED_OUT",
            reason: auth.homeHostId !== hostId ? "HOME_HOST_CHANGED" : "EPOCH_SUPERSEDED",
            authoritative: auth,
          };
          continue;
        }

        if (auth.placement === "migrating_out" || item.placement === "migrating_out") {
          const migrationId = auth.activeMigrationId ?? item.activeMigrationId;
          results[item.botId] = {
            status: "MIGRATING_FROZEN",
            ...(migrationId ? { migrationId } : {}),
            authoritative: auth,
          };
          continue;
        }

        results[item.botId] = {
          status: "ACTIVE",
          homeHostId: auth.homeHostId,
          ownerEpoch: auth.ownerEpoch,
          migratable: auth.migratable,
        };
      }
      this.invalidate(accountId);
      return results;
    });
  }

  queryLease(accountId: string, botId: string): BotLeaseRecord | null {
    const key = `${accountId}\0${botId}`;
    const cached = this.leaseCache.get(key);
    if (cached !== undefined) return cached;
    const row = this.stmtQueryLease.get(accountId, botId) as Record<string, unknown> | undefined;
    const result = row ? rowToLease(row) : null;
    this.leaseCache.set(key, result);
    return result;
  }

  queryLeases(accountId: string): BotLeaseRecord[] {
    const cached = this.accountLeasesCache.get(accountId);
    if (cached) return cached;
    const rows = this.stmtQueryLeases.all(accountId) as Record<string, unknown>[];
    const result = rows.map(rowToLease);
    this.accountLeasesCache.set(accountId, result);
    return result;
  }

  registerFreeze(params: {
    accountId: string;
    callerHostId: string;
    migrationId: string;
    botId: string;
    fromHostId: string;
    toHostId: string;
    expectedEpoch: number;
    inFlightCount: number;
  }): { ok: true; freezeReceipt: FreezeReceipt; idempotentReplay: boolean } | { ok: false; code: string; detail?: Record<string, unknown> } {
    const now = Date.now();
    return this.db.immediate(() => {
      if (params.callerHostId !== params.fromHostId) {
        return { ok: false, code: "SPOOFED_SOURCE_HOST" };
      }
      if (params.fromHostId === params.toHostId) {
        return { ok: false, code: "SAME_SOURCE_AND_TARGET" };
      }
      if (!Number.isInteger(params.inFlightCount) || params.inFlightCount !== 0) {
        return { ok: false, code: "SOURCE_NOT_QUIESCED", detail: { inFlightCount: params.inFlightCount } };
      }

      const sourceDevice = this.db.sqlite
        .prepare("SELECT host_id, online, revoked_at FROM devices WHERE account_id = ? AND host_id = ?")
        .get(params.accountId, params.fromHostId) as { host_id: string; online: number; revoked_at: number | null } | undefined;
      const targetDevice = this.db.sqlite
        .prepare("SELECT host_id, online, revoked_at FROM devices WHERE account_id = ? AND host_id = ?")
        .get(params.accountId, params.toHostId) as { host_id: string; online: number; revoked_at: number | null } | undefined;
      if (!sourceDevice || sourceDevice.revoked_at !== null || sourceDevice.online !== 1) {
        return { ok: false, code: "SOURCE_HOST_OFFLINE" };
      }
      if (!targetDevice || targetDevice.revoked_at !== null || targetDevice.online !== 1) {
        return { ok: false, code: "TARGET_HOST_OFFLINE" };
      }

      const existingMig = this.db.sqlite
        .prepare("SELECT * FROM migrations WHERE migration_id = ?")
        .get(params.migrationId) as Record<string, unknown> | undefined;
      if (existingMig) {
        const record = rowToMigration(existingMig);
        if (record.accountId !== params.accountId || record.botId !== params.botId) {
          return { ok: false, code: "MIGRATION_ID_CONFLICT" };
        }
        if (record.status === "COMMITTED" && record.cutoverReceipt) {
          return { ok: false, code: "ALREADY_COMMITTED", detail: { cutoverReceipt: record.cutoverReceipt } };
        }
        if (record.status === "ABORTED" && record.abortReceipt) {
          return { ok: false, code: "MIGRATION_ABORTED", detail: { abortReceipt: record.abortReceipt } };
        }
        if (record.status === "FROZEN" && record.freezeReceipt) {
          return { ok: true, freezeReceipt: record.freezeReceipt, idempotentReplay: true };
        }
      }

      const leaseRow = this.db.sqlite
        .prepare("SELECT * FROM bot_leases WHERE account_id = ? AND bot_id = ?")
        .get(params.accountId, params.botId) as Record<string, unknown> | undefined;
      if (!leaseRow) {
        return { ok: false, code: "NOT_MIGRATABLE" };
      }
      const lease = rowToLease(leaseRow);
      if (!lease.migratable) {
        return { ok: false, code: "NOT_MIGRATABLE" };
      }
      if (lease.homeHostId !== params.fromHostId || lease.ownerEpoch !== params.expectedEpoch) {
        return { ok: false, code: "CAS_CONFLICT", detail: { current: lease } };
      }
      if (lease.activeMigrationId && lease.activeMigrationId !== params.migrationId) {
        return { ok: false, code: "MIGRATION_IN_PROGRESS", detail: { activeMigrationId: lease.activeMigrationId } };
      }

      const freezeReceipt: FreezeReceipt = {
        migrationId: params.migrationId,
        botId: params.botId,
        fromHostId: params.fromHostId,
        toHostId: params.toHostId,
        expectedEpoch: params.expectedEpoch,
        inFlightCount: 0,
        frozenAt: now,
      };

      this.db.sqlite
        .prepare(
          `INSERT INTO migrations
           (migration_id, account_id, bot_id, from_host_id, to_host_id, expected_epoch, status, freeze_receipt_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'FROZEN', ?, ?, ?)`,
        )
        .run(
          params.migrationId,
          params.accountId,
          params.botId,
          params.fromHostId,
          params.toHostId,
          params.expectedEpoch,
          JSON.stringify(freezeReceipt),
          now,
          now,
        );

      this.db.sqlite
        .prepare(
          "UPDATE bot_leases SET placement = 'migrating_out', active_migration_id = ?, updated_at = ? WHERE account_id = ? AND bot_id = ?",
        )
        .run(params.migrationId, now, params.accountId, params.botId);
      this.invalidate(params.accountId, params.botId);

      return { ok: true, freezeReceipt, idempotentReplay: false };
    });
  }

  commitCutover(params: {
    accountId: string;
    callerHostId: string;
    migrationId: string;
    botId: string;
    fromHostId: string;
    toHostId: string;
    expectedEpoch: number;
  }):
    | { ok: true; idempotentReplay: boolean; status: "COMMITTED"; cutoverReceipt: CutoverReceipt; lease: BotLeaseRecord }
    | { ok: false; status?: MigrationStatus; code: string; detail?: Record<string, unknown> } {
    const now = Date.now();
    return this.db.immediate(() => {
      if (params.callerHostId !== params.toHostId) {
        return { ok: false, code: "UNAUTHORIZED_TARGET_HOST" };
      }
      const migRow = this.db.sqlite
        .prepare("SELECT * FROM migrations WHERE migration_id = ?")
        .get(params.migrationId) as Record<string, unknown> | undefined;
      if (!migRow) {
        return { ok: false, code: "SOURCE_NOT_FROZEN" };
      }
      const mig = rowToMigration(migRow);
      if (mig.accountId !== params.accountId || mig.botId !== params.botId) {
        return { ok: false, code: "MIGRATION_ID_CONFLICT" };
      }
      if (mig.status === "COMMITTED" && mig.cutoverReceipt) {
        const leaseRow = this.db.sqlite
          .prepare("SELECT * FROM bot_leases WHERE account_id = ? AND bot_id = ?")
          .get(params.accountId, params.botId) as Record<string, unknown>;
        return {
          ok: true,
          idempotentReplay: true,
          status: "COMMITTED",
          cutoverReceipt: mig.cutoverReceipt,
          lease: rowToLease(leaseRow),
        };
      }
      if (mig.status === "ABORTED") {
        return {
          ok: false,
          status: "ABORTED",
          code: "MIGRATION_ABORTED",
          ...(mig.abortReceipt ? { detail: { abortReceipt: mig.abortReceipt } } : {}),
        };
      }
      if (
        mig.status !== "FROZEN" ||
        !mig.freezeReceipt ||
        mig.freezeReceipt.inFlightCount !== 0 ||
        mig.fromHostId !== params.fromHostId ||
        mig.toHostId !== params.toHostId ||
        mig.expectedEpoch !== params.expectedEpoch
      ) {
        return { ok: false, code: "SOURCE_NOT_FROZEN" };
      }

      const leaseRow = this.db.sqlite
        .prepare("SELECT * FROM bot_leases WHERE account_id = ? AND bot_id = ?")
        .get(params.accountId, params.botId) as Record<string, unknown> | undefined;
      if (!leaseRow) {
        return { ok: false, code: "CAS_CONFLICT" };
      }
      const lease = rowToLease(leaseRow);
      if (
        !lease.migratable ||
        lease.homeHostId !== params.fromHostId ||
        lease.ownerEpoch !== params.expectedEpoch ||
        lease.activeMigrationId !== params.migrationId
      ) {
        return { ok: false, code: "CAS_CONFLICT", detail: { current: lease } };
      }

      const nextEpoch = params.expectedEpoch + 1;
      const cutoverReceipt: CutoverReceipt = {
        migrationId: params.migrationId,
        botId: params.botId,
        fromHostId: params.fromHostId,
        homeHostId: params.toHostId,
        ownerEpoch: nextEpoch,
        committedAt: now,
      };

      const updateResult = this.db.sqlite
        .prepare(
          `UPDATE bot_leases
           SET home_host_id = ?, owner_epoch = ?, placement = 'active', active_migration_id = NULL, updated_at = ?
           WHERE account_id = ? AND bot_id = ? AND home_host_id = ? AND owner_epoch = ?`,
        )
        .run(
          params.toHostId,
          nextEpoch,
          now,
          params.accountId,
          params.botId,
          params.fromHostId,
          params.expectedEpoch,
        );
      if (updateResult.changes !== 1) {
        return { ok: false, code: "CAS_CONFLICT" };
      }

      this.db.sqlite
        .prepare("UPDATE migrations SET status = 'COMMITTED', cutover_receipt_json = ?, updated_at = ? WHERE migration_id = ?")
        .run(JSON.stringify(cutoverReceipt), now, params.migrationId);

      const updatedLease = rowToLease(
        this.db.sqlite
          .prepare("SELECT * FROM bot_leases WHERE account_id = ? AND bot_id = ?")
          .get(params.accountId, params.botId) as Record<string, unknown>,
      );
      this.invalidate(params.accountId, params.botId);

      return {
        ok: true,
        idempotentReplay: false,
        status: "COMMITTED",
        cutoverReceipt,
        lease: updatedLease,
      };
    });
  }

  abortMigration(params: {
    accountId: string;
    callerHostId: string;
    migrationId: string;
    botId: string;
    fromHostId: string;
    expectedEpoch: number;
  }):
    | { ok: true; idempotentReplay: boolean; status: "ABORTED"; abortReceipt: AbortReceipt }
    | { ok: false; status?: MigrationStatus; code: string; cutoverReceipt?: CutoverReceipt; detail?: Record<string, unknown> } {
    const now = Date.now();
    return this.db.immediate(() => {
      if (params.callerHostId !== params.fromHostId) {
        return { ok: false, code: "SPOOFED_SOURCE_HOST" };
      }
      const existingRow = this.db.sqlite
        .prepare("SELECT * FROM migrations WHERE migration_id = ?")
        .get(params.migrationId) as Record<string, unknown> | undefined;
      const existing = existingRow ? rowToMigration(existingRow) : undefined;
      if (existing) {
        if (existing.accountId !== params.accountId || existing.botId !== params.botId) {
          return { ok: false, code: "MIGRATION_ID_CONFLICT" };
        }
        if (existing.status === "COMMITTED" && existing.cutoverReceipt) {
          // Terminal mutex: once CAS committed, abort MUST reject and return the authoritative cutoverReceipt.
          return {
            ok: false,
            status: "COMMITTED",
            code: "ALREADY_COMMITTED",
            cutoverReceipt: existing.cutoverReceipt,
          };
        }
        if (existing.status === "ABORTED" && existing.abortReceipt) {
          return {
            ok: true,
            idempotentReplay: true,
            status: "ABORTED",
            abortReceipt: existing.abortReceipt,
          };
        }
      }

      const leaseRow = this.db.sqlite
        .prepare("SELECT * FROM bot_leases WHERE account_id = ? AND bot_id = ?")
        .get(params.accountId, params.botId) as Record<string, unknown> | undefined;
      if (!leaseRow) {
        return { ok: false, code: "CAS_CONFLICT" };
      }
      const lease = rowToLease(leaseRow);
      if (lease.homeHostId !== params.fromHostId || lease.ownerEpoch !== params.expectedEpoch) {
        return { ok: false, code: "CAS_CONFLICT", detail: { current: lease } };
      }
      if (lease.activeMigrationId && lease.activeMigrationId !== params.migrationId) {
        return { ok: false, code: "CAS_CONFLICT", detail: { current: lease } };
      }

      const abortReceipt: AbortReceipt = {
        migrationId: params.migrationId,
        botId: params.botId,
        homeHostId: params.fromHostId,
        ownerEpoch: params.expectedEpoch,
        abortedAt: now,
      };

      if (existing) {
        this.db.sqlite
          .prepare("UPDATE migrations SET status = 'ABORTED', abort_receipt_json = ?, updated_at = ? WHERE migration_id = ?")
          .run(JSON.stringify(abortReceipt), now, params.migrationId);
      } else {
        this.db.sqlite
          .prepare(
            `INSERT INTO migrations
             (migration_id, account_id, bot_id, from_host_id, to_host_id, expected_epoch, status, abort_receipt_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', ?, 'ABORTED', ?, ?, ?)`,
          )
          .run(
            params.migrationId,
            params.accountId,
            params.botId,
            params.fromHostId,
            params.expectedEpoch,
            JSON.stringify(abortReceipt),
            now,
            now,
          );
      }

      this.db.sqlite
        .prepare(
          "UPDATE bot_leases SET placement = 'active', active_migration_id = NULL, updated_at = ? WHERE account_id = ? AND bot_id = ? AND home_host_id = ? AND owner_epoch = ?",
        )
        .run(now, params.accountId, params.botId, params.fromHostId, params.expectedEpoch);
      this.invalidate(params.accountId, params.botId);

      return {
        ok: true,
        idempotentReplay: false,
        status: "ABORTED",
        abortReceipt,
      };
    });
  }

  forceTakeoverOffline(accountId: string, botId: string): { ok: false; code: string; homeHostId?: string } {
    const lease = this.queryLease(accountId, botId);
    if (!lease) return { ok: false, code: "BOT_NOT_FOUND" };
    return {
      ok: false,
      code: "OFFLINE_FORCE_TAKEOVER_FORBIDDEN",
      homeHostId: lease.homeHostId,
    };
  }
}
