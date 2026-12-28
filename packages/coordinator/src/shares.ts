import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import { sha256Hex, type AuthenticatedSession, type AuthService } from "./auth.ts";
import { CoordinatorDb, CoordinatorError } from "./db.ts";
import type { LeaseService } from "./leases.ts";
import type { DeviceInfo, ShareCard, ShareDeviceKey, ShareDirectory, ShareGrant, SharePreview, ShareRevocation } from "./types.ts";

const INVITE_TTL_MS = 5 * 60_000;
const FAILED_CHECKS = 5;
const KEY_TAG = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
const LOCAL_LEASE_PREFIX = "share-local:";
const INVALID_INVITE = "这个链接已失效或已被使用，请让对方重新分享";

type InviteRow = {
  invite_id: string; secret_hash: string; owner_account_id: string; bot_id: string; home_host_id: string;
  owner_epoch: number; bot_card_json: string; card_signature: string; expires_at: number;
  failed_checks: number;
  redeemed_at: number | null; cancelled_at: number | null;
};
type GrantRow = {
  grant_id: string; owner_account_id: string; guest_account_id: string; bot_id: string; bot_card_json: string;
  guest_email: string; created_at: number; revoked_at: number | null; revoked_by: ShareRevocation | null;
};

const SELECT_GRANTS = `SELECT g.*, i.bot_card_json, guest.email AS guest_email
  FROM bot_share_grants g JOIN bot_share_invites i USING (invite_id)
  JOIN accounts guest ON guest.id = g.guest_account_id`;

function displayName(email: string): string {
  return email.split("@", 1)[0]?.slice(0, 64) || "DeepBot 用户";
}

function keyTag(key: string): string {
  return createHash("sha256").update(Buffer.from(key, "base64")).digest("base64url");
}

function deviceKey(device: DeviceInfo): ShareDeviceKey {
  const { hostId, signPubKey, boxPubKey } = device;
  return { hostId, signPubKey, boxPubKey };
}

function hasBloubCardFields(card: ShareCard): boolean {
  return card.avatarExpression !== undefined || card.avatarMaterial !== undefined || card.avatarView !== undefined;
}

function cardMessage(card: ShareCard, serviceTag: string, secretHash: string, accountId: string, host: ShareDeviceKey, epoch: number): Buffer {
  if (hasBloubCardFields(card)) {
    return Buffer.from(JSON.stringify([
      "deepbot-share-card-v2",
      serviceTag,
      secretHash,
      accountId,
      host.hostId,
      epoch,
      host.boxPubKey,
      card.botId,
      card.name,
      card.shape,
      card.color,
      card.avatarExpression ?? "",
      card.avatarMaterial ?? "",
      card.avatarView ?? "",
      card.ownerName,
      card.hostLabel,
    ]), "utf8");
  }
  return Buffer.from(JSON.stringify(["deepbot-share-card-v1", serviceTag, secretHash, accountId, host.hostId, epoch,
    host.boxPubKey, card.botId, card.name, card.shape, card.color, card.ownerName, card.hostLabel]), "utf8");
}

function publicGrant(row: GrantRow, card: ShareCard = JSON.parse(row.bot_card_json) as ShareCard): ShareGrant {
  return { grantId: row.grant_id, ownerAccountId: row.owner_account_id, guestAccountId: row.guest_account_id,
    ownerName: card.ownerName, guestName: displayName(row.guest_email), botId: card.botId, botName: card.name,
    scope: "chat", createdAt: row.created_at,
    ...(row.revoked_at !== null && row.revoked_by ? { revokedAt: row.revoked_at, revokedBy: row.revoked_by } : {}) };
}

function localLeaseId(hostId: string, botId: string): string {
  return LOCAL_LEASE_PREFIX + JSON.stringify([hostId, botId]);
}

export class ShareService {
  private readonly db: CoordinatorDb;
  private readonly auth: AuthService;
  private readonly leases: LeaseService;
  readonly singleAccount: boolean;
  private readonly now: () => number;
  private rateWindow = -1;
  private readonly attempts = new Map<string, number>();
  private readonly stmtGrantRoute: StatementSync;
  private readonly grantCache = new Map<string, { ownerAccountId: string; guestAccountId: string; botId: string } | null>();

  constructor(db: CoordinatorDb, auth: AuthService, leases: LeaseService, singleAccount: boolean, now = Date.now) {
    this.db = db;
    this.auth = auth;
    this.leases = leases;
    this.singleAccount = singleAccount;
    this.now = now;
    this.stmtGrantRoute = this.db.sqlite.prepare(
      "SELECT owner_account_id, guest_account_id, bot_id FROM bot_share_grants WHERE grant_id = ? AND revoked_at IS NULL",
    );
  }

  assertEnabled(): void {
    if (this.singleAccount) throw new CoordinatorError(403, "SINGLE_ACCOUNT_MODE", "当前协调服务处于单账号模式，跨账号共享需要以 --single-account 0 启动");
  }

  create(session: AuthenticatedSession, input: { card: ShareCard; cardSignature: string; ownerEpoch: number; serviceTag: string; secretHash: string }) {
    this.assertEnabled();
    const { card, cardSignature, ownerEpoch, serviceTag, secretHash } = input;
    return this.db.immediate(() => {
      const devices = this.auth.listDevices(session.accountId);
      const outdated = devices.filter(device => device.revokedAt === undefined && device.shareVersion !== 1).map(device => device.label);
      if (outdated.length) throw new CoordinatorError(409, "SHARE_OWNER_UPDATE_REQUIRED", `请先把这些设备更新到最新版：${outdated.join("、")}`, { deviceNames: outdated });
      const host = devices.find(device => device.hostId === session.hostId && device.revokedAt === undefined);
      if (!host || !KEY_TAG.test(serviceTag) || !HASH.test(secretHash) || !Number.isSafeInteger(ownerEpoch) || ownerEpoch < 0 ||
          card.botId.startsWith(LOCAL_LEASE_PREFIX) || card.ownerName !== displayName(session.email) || card.hostLabel !== host.label) {
        throw new CoordinatorError(400, "SHARE_CARD_INVALID", "Bot 分享卡片无效");
      }
      const signature = Buffer.from(cardSignature, "base64");
      const signKey = createPublicKey({ key: Buffer.from(host.signPubKey, "base64"), format: "der", type: "spki" });
      if (signature.length !== 64 || !verify(null, cardMessage(card, serviceTag, secretHash, session.accountId, host, ownerEpoch), signKey, signature)) {
        throw new CoordinatorError(400, "SHARE_CARD_INVALID", "Bot 分享卡片签名无效");
      }
      const lease = this.leases.queryLease(session.accountId, card.botId);
      if (!lease && ownerEpoch !== 0 || lease && (lease.homeHostId !== session.hostId || lease.ownerEpoch !== ownerEpoch || lease.placement !== "active")) {
        throw new CoordinatorError(403, "SHARE_HOME_REQUIRED", "请在 Bot 的归属电脑上分享");
      }
      // A local-only Bot can have the same ledger ID on several devices (e.g. 小菜).
      // Give it a share-only lease without changing same-account ownership or migration.
      const botId = lease ? lease.botId : localLeaseId(host.hostId, card.botId);
      const now = this.now();
      if (!lease) {
        this.db.sqlite.prepare(`INSERT OR IGNORE INTO bot_leases
          (account_id, bot_id, home_host_id, owner_epoch, migratable, placement, updated_at)
          VALUES (?, ?, ?, 0, 0, 'active', ?)`).run(session.accountId, botId, host.hostId, now);
        this.leases.invalidate(session.accountId, botId);
      }
      const inviteId = `${serviceTag}~${keyTag(host.signPubKey)}~${randomBytes(18).toString("base64url")}`;
      const expiresAt = now + INVITE_TTL_MS;
      this.cancelInvites(session.accountId, botId, now);
      this.db.sqlite.prepare(`INSERT INTO bot_share_invites
        (invite_id, secret_hash, owner_account_id, bot_id, home_host_id, owner_epoch, bot_card_json, card_signature, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(inviteId, secretHash, session.accountId, botId, host.hostId, ownerEpoch, JSON.stringify(card), cardSignature, now, expiresAt);
      return { inviteId, expiresAt };
    });
  }

  inspect(session: AuthenticatedSession, address: string, inviteId: string, secret: string): SharePreview {
    this.limitAttempt(session, address);
    const checked = this.db.immediate(() => this.checkInvite(session, inviteId, secret, this.now()));
    if (checked instanceof CoordinatorError) throw checked;
    return checked.preview;
  }

  redeem(session: AuthenticatedSession, address: string, inviteId: string, secret: string, hostKeyFp: string) {
    this.assertEnabled();
    if (this.auth.getDevice(session.accountId, session.hostId)?.shareVersion !== 1) {
      throw new CoordinatorError(409, "SHARE_GUEST_UPDATE_REQUIRED", "请更新 DeepBot 后导入");
    }
    this.limitAttempt(session, address);
    const result = this.db.immediate(() => {
      const now = this.now();
      const checked = this.checkInvite(session, inviteId, secret, now);
      if (checked instanceof CoordinatorError) return checked;
      const { invite, preview } = checked;
      if (keyTag(preview.home.boxPubKey) !== hostKeyFp) {
        return new CoordinatorError(409, "SHARE_HOST_KEY_MISMATCH", "无法验证归属电脑，请让对方重新分享");
      }
      const update = this.db.sqlite.prepare(`UPDATE bot_share_invites SET redeemed_at = ?, redeemed_by_account_id = ?
        WHERE invite_id = ? AND secret_hash = ? AND redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at > ?`)
        .run(now, session.accountId, inviteId, invite.secret_hash, now);
      if (update.changes !== 1) return new CoordinatorError(409, "SHARE_INVITE_USED", INVALID_INVITE);

      const existing = this.db.sqlite.prepare(`${SELECT_GRANTS}
        WHERE g.owner_account_id = ? AND g.bot_id = ? AND g.guest_account_id = ? AND g.revoked_at IS NULL`)
        .get(invite.owner_account_id, invite.bot_id, session.accountId) as GrantRow | undefined;
      if (existing) return { grant: publicGrant(existing), preview, existing: true };

      const grantId = randomUUID();
      this.db.sqlite.prepare(`INSERT INTO bot_share_grants (grant_id, owner_account_id, bot_id, guest_account_id, invite_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (owner_account_id, bot_id, guest_account_id) DO UPDATE SET
        grant_id = excluded.grant_id, invite_id = excluded.invite_id, created_at = excluded.created_at, revoked_at = NULL, revoked_by = NULL`)
        .run(grantId, invite.owner_account_id, invite.bot_id, session.accountId, inviteId, now);
      this.grantCache.set(grantId, { ownerAccountId: invite.owner_account_id, guestAccountId: session.accountId, botId: invite.bot_id });
      return { grant: publicGrant(this.findGrant(grantId)!), preview, existing: false };
    });
    if (result instanceof CoordinatorError) throw result;
    return result;
  }

  list(accountId: string): { owned: ShareGrant[]; received: ShareGrant[] } {
    this.assertEnabled();
    const rows = this.activeGrants(accountId);
    return { owned: rows.filter(row => row.owner_account_id === accountId).map(row => publicGrant(row)),
      received: rows.filter(row => row.guest_account_id === accountId).map(row => publicGrant(row)) };
  }

  revoke(accountId: string, grantId: string): { grant: ShareGrant; changed: boolean } {
    this.assertEnabled();
    return this.db.immediate(() => {
      const row = this.findGrant(grantId);
      if (!row || (row.owner_account_id !== accountId && row.guest_account_id !== accountId)) {
        throw new CoordinatorError(404, "SHARE_GRANT_NOT_FOUND", "没有找到共享授权");
      }
      if (row.revoked_at !== null) return { grant: publicGrant(row), changed: false };
      const reason = row.owner_account_id === accountId ? "owner" : "guest";
      return { grant: this.revokeRow(row, this.now(), reason), changed: true };
    });
  }

  botDeleted(session: AuthenticatedSession, botId: string, ownerEpoch: number): ShareGrant[] {
    this.assertEnabled();
    return this.db.immediate(() => {
      const lease = this.leases.queryLease(session.accountId, botId) ?? this.leases.queryLease(session.accountId, localLeaseId(session.hostId, botId));
      if (!lease) return [];
      if (lease.homeHostId !== session.hostId || lease.ownerEpoch !== ownerEpoch || lease.placement !== "active") {
        throw new CoordinatorError(403, "SHARE_HOME_REQUIRED", "请在 Bot 的归属电脑上停止分享");
      }
      const now = this.now();
      this.cancelInvites(session.accountId, lease.botId, now);
      const rows = this.db.sqlite.prepare(`${SELECT_GRANTS} WHERE g.owner_account_id = ? AND g.bot_id = ? AND g.revoked_at IS NULL`)
        .all(session.accountId, lease.botId) as GrantRow[];
      return rows.map(row => this.revokeRow(row, now, "bot_deleted"));
    });
  }

  directory(accountId: string, hostId: string): ShareDirectory {
    const directory: ShareDirectory = { owned: [], received: [] };
    if (this.singleAccount || this.auth.getDevice(accountId, hostId)?.shareVersion !== 1) return directory;
    for (const row of this.activeGrants(accountId)) {
      const lease = this.leases.queryLease(row.owner_account_id, row.bot_id);
      if (!lease) continue;
      const card = JSON.parse(row.bot_card_json) as ShareCard;
      const grant = publicGrant(row, card);
      if (accountId === row.owner_account_id) {
        const devices = hostId === lease.homeHostId && lease.placement === "active"
          ? this.auth.listDevices(row.guest_account_id).filter(device => device.revokedAt === undefined && device.shareVersion === 1).map(deviceKey) : [];
        directory.owned.push({ grant, homeHostId: lease.homeHostId, ownerEpoch: lease.ownerEpoch, devices });
      } else {
        const device = this.auth.getDevice(row.owner_account_id, lease.homeHostId);
        if (!device) continue;
        directory.received.push({ grant, card: { ...card, hostLabel: device.label }, home: { ...deviceKey(device), ownerEpoch: lease.ownerEpoch,
          online: lease.placement === "active" && device.shareVersion === 1 && device.online } });
      }
    }
    return directory;
  }

  relatedAccounts(accountId: string): string[] {
    return this.singleAccount ? [] : [...new Set(this.activeGrants(accountId).map(row =>
      row.owner_account_id === accountId ? row.guest_account_id : row.owner_account_id))];
  }

  route(grantId: string, source: DeviceInfo, targetHostId: string): DeviceInfo | undefined {
    if (this.singleAccount || source.shareVersion !== 1) return;
    let grant = this.grantCache.get(grantId);
    if (grant === undefined) {
      const row = this.stmtGrantRoute.get(grantId) as { owner_account_id: string; guest_account_id: string; bot_id: string } | undefined;
      grant = row ? { ownerAccountId: row.owner_account_id, guestAccountId: row.guest_account_id, botId: row.bot_id } : null;
      this.grantCache.set(grantId, grant);
    }
    if (!grant) return;
    const lease = this.leases.queryLease(grant.ownerAccountId, grant.botId);
    if (!lease || lease.placement !== "active") return;
    let target: DeviceInfo | undefined;
    if (source.accountId === grant.guestAccountId && targetHostId === lease.homeHostId) {
      target = this.auth.getDevice(grant.ownerAccountId, targetHostId);
    } else if (source.accountId === grant.ownerAccountId && source.hostId === lease.homeHostId) {
      target = this.auth.getDevice(grant.guestAccountId, targetHostId);
    }
    return target?.shareVersion === 1 ? target : undefined;
  }

  private checkInvite(session: AuthenticatedSession, inviteId: string, secret: string, now: number) {
    const invite = this.db.sqlite.prepare("SELECT * FROM bot_share_invites WHERE invite_id = ?").get(inviteId) as InviteRow | undefined;
    if (!invite || invite.cancelled_at !== null) return new CoordinatorError(404, "SHARE_INVITE_INVALID", INVALID_INVITE);
    if (invite.redeemed_at !== null) return new CoordinatorError(409, "SHARE_INVITE_USED", INVALID_INVITE);
    if (invite.expires_at <= now) return new CoordinatorError(410, "SHARE_INVITE_EXPIRED", INVALID_INVITE);
    if (!timingSafeEqual(Buffer.from(invite.secret_hash, "hex"), Buffer.from(sha256Hex(secret), "hex"))) {
      // Return the error after this transaction commits the failure count.
      this.db.sqlite.prepare(`UPDATE bot_share_invites SET failed_checks = failed_checks + 1,
        cancelled_at = CASE WHEN failed_checks + 1 >= ? THEN ? ELSE NULL END WHERE invite_id = ?`).run(FAILED_CHECKS, now, inviteId);
      return new CoordinatorError(404, "SHARE_INVITE_INVALID", INVALID_INVITE);
    }
    if (invite.owner_account_id === session.accountId) {
      return new CoordinatorError(403, "SHARE_SELF", "不能导入自己分享的 Bot");
    }
    const lease = this.leases.queryLease(invite.owner_account_id, invite.bot_id);
    const host = this.auth.getDevice(invite.owner_account_id, invite.home_host_id);
    if (!lease || lease.homeHostId !== invite.home_host_id || lease.ownerEpoch !== invite.owner_epoch ||
        lease.placement !== "active" || !host || host.revokedAt !== undefined || host.shareVersion !== 1) {
      return new CoordinatorError(409, "SHARE_INVITE_INVALID", INVALID_INVITE);
    }
    if (invite.failed_checks) this.db.sqlite.prepare("UPDATE bot_share_invites SET failed_checks = 0 WHERE invite_id = ?").run(inviteId);
    const preview: SharePreview = { ownerAccountId: invite.owner_account_id, card: JSON.parse(invite.bot_card_json) as ShareCard,
      cardSignature: invite.card_signature, home: { ...deviceKey(host), ownerEpoch: invite.owner_epoch, online: host.online },
      expiresAt: invite.expires_at, remainingSeconds: Math.ceil((invite.expires_at - now) / 1000) };
    return { invite, preview };
  }

  private limitAttempt(session: AuthenticatedSession, address: string): void {
    this.assertEnabled();
    const window = Math.floor(this.now() / 60_000);
    if (window !== this.rateWindow) {
      this.rateWindow = window;
      this.attempts.clear();
    }
    const accountKey = `account:${session.accountId}`, addressKey = `address:${address}`;
    const account = this.attempts.get(accountKey) ?? 0, ip = this.attempts.get(addressKey) ?? 0;
    if (account >= 30 || ip >= 120) throw new CoordinatorError(429, "SHARE_RATE_LIMIT", "操作太频繁，请稍后再试");
    this.attempts.set(accountKey, account + 1);
    this.attempts.set(addressKey, ip + 1);
  }

  private cancelInvites(accountId: string, botId: string, now: number): void {
    this.db.sqlite.prepare(`UPDATE bot_share_invites SET cancelled_at = ? WHERE owner_account_id = ? AND bot_id = ?
      AND redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at > ?`).run(now, accountId, botId, now);
  }

  private activeGrants(accountId: string): GrantRow[] {
    return this.db.sqlite.prepare(`${SELECT_GRANTS} WHERE (g.owner_account_id = ? OR g.guest_account_id = ?)
      AND g.revoked_at IS NULL ORDER BY g.created_at, g.grant_id`).all(accountId, accountId) as GrantRow[];
  }

  private findGrant(grantId: string): GrantRow | undefined {
    return this.db.sqlite.prepare(`${SELECT_GRANTS} WHERE g.grant_id = ?`).get(grantId) as GrantRow | undefined;
  }

  private revokeRow(row: GrantRow, now: number, reason: ShareRevocation): ShareGrant {
    this.db.sqlite.prepare("UPDATE bot_share_grants SET revoked_at = ?, revoked_by = ? WHERE grant_id = ?").run(now, reason, row.grant_id);
    this.grantCache.set(row.grant_id, null);
    return publicGrant({ ...row, revoked_at: now, revoked_by: reason });
  }
}
