import { createHash, createPublicKey, randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual, verify } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import { CoordinatorDb, CoordinatorError } from "./db.ts";
import type { DeviceInfo, LaneName } from "./types.ts";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const TICKET_TTL_MS = 30_000;
const TOUCH_PERSIST_INTERVAL_MS = 30_000;
export const AUTH_CHALLENGE_TTL_MS = 60_000;

export type AuthChallengePurpose = "login" | "register";

export type AuthChallengeTranscript = {
  purpose: AuthChallengePurpose;
  challengeId: string;
  nonce: string;
  accountId: string;
  email: string;
  hostId: string;
  deviceId: string;
  label: string;
  platform: string;
  signPubKey: string;
  boxPubKey: string;
  pubKeyFingerprint: string;
  issuedAt: number;
  expiresAt: number;
  inviteCodeHash?: string;
};

export type DeviceIdentityInput = {
  email: string;
  password: string;
  hostId: string;
  deviceId: string;
  label: string;
  platform: string;
  signPubKey: string;
  boxPubKey: string;
  pubKeyFingerprint: string;
};

export type DeviceRegistrationInput = DeviceIdentityInput & {
  challengeId: string;
  signature: string;
};

export type AuthenticatedSession = {
  accountId: string;
  email: string;
  hostId: string;
  deviceId: string;
  tokenHash: string;
};

type WsTicketEntry = {
  tokenHash: string;
  accountId: string;
  hostId: string;
  deviceId: string;
  lane: LaneName;
  expiresAt: number;
};

function normalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!normalized || !normalized.includes("@") || normalized.length > 254) {
    throw new CoordinatorError(400, "INVALID_EMAIL", "邮箱格式无效");
  }
  return normalized;
}

function assertPasswordPolicy(password: string) {
  if (typeof password !== "string" || password.length < 8 || password.length > 256) {
    throw new CoordinatorError(400, "INVALID_PASSWORD", "口令长度须在 8 到 256 个字符之间");
  }
}

export function hashPassword(password: string): string {
  assertPasswordPolicy(password);
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

function scryptAsync(password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

export async function hashPasswordAsync(password: string): Promise<string> {
  assertPasswordPolicy(password);
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export async function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const expectedHex = parts[5];
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p) || !saltHex || !expectedHex) {
    return false;
  }
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(expectedHex, "hex");
  if (!salt.length || !expected.length) return false;
  const actual = await scryptAsync(password, salt, expected.length, { N: n, r, p });
  return timingSafeEqual(actual, expected);
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const expectedHex = parts[5];
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p) || !saltHex || !expectedHex) {
    return false;
  }
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(expectedHex, "hex");
  if (!salt.length || !expected.length) return false;
  const actual = scryptSync(password, salt, expected.length, { N: n, r, p });
  return timingSafeEqual(actual, expected);
}

export function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function computePubKeyFingerprint(signPubKey: string): string {
  return createHash("sha256").update(Buffer.from(signPubKey, "base64")).digest("hex").slice(0, 16);
}

export function buildAuthChallengeMessage(transcript: AuthChallengeTranscript): Buffer {
  return Buffer.from(
    JSON.stringify([
      "deepbot-auth-challenge-v1",
      transcript.purpose,
      transcript.challengeId,
      transcript.nonce,
      transcript.accountId,
      transcript.email,
      transcript.hostId,
      transcript.deviceId,
      transcript.label,
      transcript.platform,
      transcript.signPubKey,
      transcript.boxPubKey,
      transcript.pubKeyFingerprint,
      transcript.issuedAt,
      transcript.expiresAt,
      transcript.inviteCodeHash ?? "",
    ]),
    "utf8",
  );
}

function assertValidDeviceKeys(signPubKey: string, boxPubKey: string, pubKeyFingerprint: string): string {
  try {
    const signDer = Buffer.from(signPubKey, "base64");
    const boxDer = Buffer.from(boxPubKey, "base64");
    if (!signDer.length || !boxDer.length || signDer.toString("base64") !== signPubKey || boxDer.toString("base64") !== boxPubKey) {
      throw new Error("Non-canonical SPKI DER base64");
    }
    const signKey = createPublicKey({ key: signDer, format: "der", type: "spki" });
    const boxKey = createPublicKey({ key: boxDer, format: "der", type: "spki" });
    if (signKey.asymmetricKeyType !== "ed25519" || boxKey.asymmetricKeyType !== "x25519") {
      throw new Error("Unexpected key algorithm");
    }
    if (
      signKey.export({ type: "spki", format: "der" }).toString("base64") !== signPubKey ||
      boxKey.export({ type: "spki", format: "der" }).toString("base64") !== boxPubKey
    ) {
      throw new Error("Non-canonical SPKI encoding");
    }
  } catch {
    throw new CoordinatorError(400, "INVALID_DEVICE_KEY", "设备公钥格式无效");
  }
  const expectedFingerprint = computePubKeyFingerprint(signPubKey);
  if (pubKeyFingerprint !== expectedFingerprint) {
    throw new CoordinatorError(400, "INVALID_KEY_FINGERPRINT", "设备公钥指纹与签名公钥不匹配");
  }
  return expectedFingerprint;
}

function assertRequiredDeviceIdentityFields(input: DeviceIdentityInput): { cleanLabel: string; cleanPlatform: string } {
  const cleanLabel = input.label.trim();
  const cleanPlatform = input.platform.trim();
  if (
    !input.hostId.trim() ||
    !input.deviceId.trim() ||
    !cleanLabel ||
    !cleanPlatform ||
    !input.signPubKey.trim() ||
    !input.boxPubKey.trim() ||
    !input.pubKeyFingerprint.trim()
  ) {
    throw new CoordinatorError(400, "INVALID_DEVICE_INFO", "设备身份信息不完整");
  }
  return { cleanLabel, cleanPlatform };
}

function rowToDevice(row: Record<string, unknown>): DeviceInfo {
  const revokedAt = typeof row.revoked_at === "number" ? row.revoked_at : undefined;
  return {
    hostId: String(row.host_id),
    accountId: String(row.account_id),
    deviceId: String(row.device_id),
    label: String(row.label),
    platform: String(row.platform),
    signPubKey: String(row.sign_pub_key),
    boxPubKey: String(row.box_pub_key),
    pubKeyFingerprint: String(row.pub_key_fingerprint),
    online: Number(row.online) === 1 && revokedAt === undefined,
    lastSeenAt: Number(row.last_seen_at),
    createdAt: Number(row.created_at),
    ...(row.share_version === 1 ? { shareVersion: 1 as const } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
  };
}

export class AuthService {
  private readonly db: CoordinatorDb;
  private readonly singleAccount: boolean;
  private readonly challengeTtlMs: number;
  private readonly now: () => number;
  private readonly tickets = new Map<string, WsTicketEntry>();
  private readonly devicesByHost = new Map<string, DeviceInfo>();
  private readonly devicesByAccount = new Map<string, Map<string, DeviceInfo>>();
  private readonly lastTouchPersisted = new Map<string, number>();
  private readonly stmtAuthBearer: StatementSync;
  private readonly stmtSetOnline: StatementSync;
  private readonly stmtTouchDevice: StatementSync;
  private readonly stmtSetShareVersion: StatementSync;

  constructor(
    db: CoordinatorDb,
    options: { singleAccount?: boolean; challengeTtlMs?: number; now?: () => number } = {},
  ) {
    this.db = db;
    this.singleAccount = options.singleAccount ?? true;
    this.challengeTtlMs = Math.max(100, options.challengeTtlMs ?? AUTH_CHALLENGE_TTL_MS);
    this.now = options.now ?? Date.now;
    this.stmtAuthBearer = this.db.sqlite.prepare(
      `SELECT s.account_id, a.email, s.host_id, s.device_id, s.revoked_at AS session_revoked, d.revoked_at AS device_revoked
       FROM device_sessions s
       JOIN accounts a ON a.id = s.account_id
       JOIN devices d ON d.host_id = s.host_id
       WHERE s.token_hash = ?`,
    );
    this.stmtSetOnline = this.db.sqlite.prepare(
      "UPDATE devices SET online = ?, last_seen_at = ? WHERE account_id = ? AND host_id = ? AND revoked_at IS NULL",
    );
    this.stmtTouchDevice = this.db.sqlite.prepare(
      "UPDATE devices SET last_seen_at = ? WHERE account_id = ? AND host_id = ? AND revoked_at IS NULL",
    );
    this.stmtSetShareVersion = this.db.sqlite.prepare(
      "UPDATE devices SET share_version = ? WHERE host_id = ? AND account_id = ? AND revoked_at IS NULL",
    );
    this.hydrateDeviceCache();
  }

  private hydrateDeviceCache(): void {
    const rows = this.db.sqlite
      .prepare("SELECT * FROM devices ORDER BY created_at ASC")
      .all() as Record<string, unknown>[];
    for (const row of rows) {
      this.cacheDevice(rowToDevice(row));
    }
  }

  private cacheDevice(device: DeviceInfo): void {
    this.devicesByHost.set(device.hostId, device);
    let bucket = this.devicesByAccount.get(device.accountId);
    if (!bucket) {
      bucket = new Map();
      this.devicesByAccount.set(device.accountId, bucket);
    }
    bucket.set(device.hostId, device);
  }

  assertExistingDeviceIdentityImmutable(
    existingDevice: {
      account_id: string;
      device_id: string;
      sign_pub_key: string;
      box_pub_key: string;
      pub_key_fingerprint: string;
      revoked_at: number | null;
    },
    accountId: string,
    input: Pick<DeviceIdentityInput, "deviceId" | "signPubKey" | "boxPubKey">,
    expectedFingerprint: string,
  ): void {
    if (existingDevice.account_id !== accountId) {
      throw new CoordinatorError(403, "HOST_OWNED_BY_OTHER_ACCOUNT", "该设备编号已绑定其他账号");
    }
    if (existingDevice.revoked_at !== null) {
      throw new CoordinatorError(403, "DEVICE_REVOKED", "该设备已被撤销，请重新生成设备身份后登录");
    }
    if (existingDevice.device_id !== input.deviceId) {
      throw new CoordinatorError(403, "DEVICE_IDENTITY_MISMATCH", "设备硬件编号与已注册身份不一致");
    }
    if (existingDevice.sign_pub_key !== input.signPubKey) {
      throw new CoordinatorError(403, "DEVICE_KEY_MISMATCH", "设备签名公钥与已注册身份不一致");
    }
    if (existingDevice.box_pub_key !== input.boxPubKey) {
      throw new CoordinatorError(403, "DEVICE_KEY_MISMATCH", "设备加密公钥与已注册身份不一致，禁止未授权替换");
    }
    if (existingDevice.pub_key_fingerprint !== expectedFingerprint) {
      throw new CoordinatorError(403, "DEVICE_KEY_MISMATCH", "设备公钥指纹与已注册身份不一致");
    }
  }

  private burnAuthChallenge(challengeId: string): void {
    const now = this.now();
    this.db.immediate(() => {
      this.db.sqlite
        .prepare("UPDATE auth_challenges SET consumed_at = COALESCE(consumed_at, ?) WHERE challenge_id = ?")
        .run(now, challengeId);
    });
  }

  async issueAuthChallenge(
    input: DeviceIdentityInput & { purpose: AuthChallengePurpose; inviteCode?: string },
  ): Promise<AuthChallengeTranscript> {
    if (input.purpose !== "login" && input.purpose !== "register") {
      throw new CoordinatorError(400, "INVALID_CHALLENGE_PURPOSE", "无效的认证挑战用途");
    }
    const cleanEmail = normalizeEmail(input.email);
    const { cleanLabel, cleanPlatform } = assertRequiredDeviceIdentityFields(input);
    const expectedFingerprint = assertValidDeviceKeys(input.signPubKey, input.boxPubKey, input.pubKeyFingerprint);

    let verifiedAccountId: string | undefined;
    if (input.purpose === "login") {
      if (!input.password) {
        throw new CoordinatorError(401, "INVALID_CREDENTIALS", "账号或口令错误");
      }
      const account = this.db.sqlite
        .prepare("SELECT id, email, password_hash FROM accounts WHERE email = ?")
        .get(cleanEmail) as { id: string; email: string; password_hash: string } | undefined;
      if (!account || !(await verifyPasswordAsync(input.password, account.password_hash))) {
        throw new CoordinatorError(401, "INVALID_CREDENTIALS", "账号或口令错误");
      }
      verifiedAccountId = account.id;
    }

    const now = this.now();

    return this.db.immediate(() => {
      this.db.sqlite.prepare("DELETE FROM auth_challenges WHERE expires_at < ?").run(now);

      let accountId = "pending";
      let inviteCodeHash: string | undefined;

      if (input.purpose === "login") {
        accountId = verifiedAccountId!;
        const existingDevice = this.db.sqlite
          .prepare(
            "SELECT host_id, account_id, device_id, sign_pub_key, box_pub_key, pub_key_fingerprint, revoked_at FROM devices WHERE host_id = ?",
          )
          .get(input.hostId) as
          | {
              host_id: string;
              account_id: string;
              device_id: string;
              sign_pub_key: string;
              box_pub_key: string;
              pub_key_fingerprint: string;
              revoked_at: number | null;
            }
          | undefined;
        if (existingDevice) {
          this.assertExistingDeviceIdentityImmutable(existingDevice, accountId, input, expectedFingerprint);
        }
      } else {
        assertPasswordPolicy(input.password);
        const cleanInvite = input.inviteCode?.trim() ?? "";
        if (!cleanInvite) {
          throw new CoordinatorError(403, "INVITE_REQUIRED", "仅支持预置账号或邀请码注册");
        }
        inviteCodeHash = sha256Hex(cleanInvite);
        const invite = this.db.sqlite
          .prepare("SELECT code_hash, email, expires_at, consumed_at FROM invites WHERE code_hash = ?")
          .get(inviteCodeHash) as
          | { code_hash: string; email: string | null; expires_at: number; consumed_at: number | null }
          | undefined;
        if (!invite) throw new CoordinatorError(403, "INVITE_INVALID", "邀请码无效");
        if (invite.consumed_at !== null) throw new CoordinatorError(403, "INVITE_CONSUMED", "邀请码已被使用");
        if (invite.expires_at < now) throw new CoordinatorError(403, "INVITE_EXPIRED", "邀请码已过期");
        if (invite.email && invite.email !== cleanEmail) {
          throw new CoordinatorError(403, "INVITE_EMAIL_MISMATCH", "邀请码与注册邮箱不匹配");
        }
        if (this.singleAccount) {
          const count = this.db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM accounts").get() as { cnt: number };
          if (count.cnt > 0) {
            throw new CoordinatorError(403, "SINGLE_ACCOUNT_MODE", "当前服务处于单账号模式，不能新增账号");
          }
        }
        const existingAcc = this.db.sqlite.prepare("SELECT id FROM accounts WHERE email = ?").get(cleanEmail);
        if (existingAcc) {
          throw new CoordinatorError(409, "ACCOUNT_EXISTS", "账号已存在，请直接登录");
        }
        const existingDevice = this.db.sqlite.prepare("SELECT host_id FROM devices WHERE host_id = ?").get(input.hostId);
        if (existingDevice) {
          throw new CoordinatorError(403, "HOST_OWNED_BY_OTHER_ACCOUNT", "该设备编号已绑定其他账号");
        }
      }

      const challengeId = `dbch_${randomBytes(24).toString("base64url")}`;
      const nonce = randomBytes(32).toString("base64url");
      const issuedAt = now;
      const expiresAt = now + this.challengeTtlMs;

      this.db.sqlite
        .prepare(
          `INSERT INTO auth_challenges (
             challenge_id, nonce, purpose, account_id, email, host_id, device_id,
             label, platform, sign_pub_key, box_pub_key, pub_key_fingerprint,
             invite_code_hash, issued_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          challengeId,
          nonce,
          input.purpose,
          accountId,
          cleanEmail,
          input.hostId,
          input.deviceId,
          cleanLabel,
          cleanPlatform,
          input.signPubKey,
          input.boxPubKey,
          expectedFingerprint,
          inviteCodeHash ?? null,
          issuedAt,
          expiresAt,
        );

      return {
        purpose: input.purpose,
        challengeId,
        nonce,
        accountId,
        email: cleanEmail,
        hostId: input.hostId,
        deviceId: input.deviceId,
        label: cleanLabel,
        platform: cleanPlatform,
        signPubKey: input.signPubKey,
        boxPubKey: input.boxPubKey,
        pubKeyFingerprint: expectedFingerprint,
        issuedAt,
        expiresAt,
        ...(inviteCodeHash ? { inviteCodeHash } : {}),
      };
    });
  }

  provisionAccount(email: string, password: string): { accountId: string; email: string } {
    const cleanEmail = normalizeEmail(email);
    const passwordHash = hashPassword(password);
    return this.db.immediate(() => {
      const existing = this.db.sqlite.prepare("SELECT id, email FROM accounts WHERE email = ?").get(cleanEmail) as
        | { id: string; email: string }
        | undefined;
      if (existing) {
        throw new CoordinatorError(409, "ACCOUNT_EXISTS", "该账号已预置");
      }
      if (this.singleAccount) {
        const count = this.db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM accounts").get() as { cnt: number };
        if (count.cnt > 0) {
          throw new CoordinatorError(403, "SINGLE_ACCOUNT_MODE", "当前服务处于单账号模式，禁止创建第二个账号");
        }
      }
      const accountId = `acc-${randomUUID()}`;
      this.db.sqlite
        .prepare("INSERT INTO accounts (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)")
        .run(accountId, cleanEmail, passwordHash, this.now());
      return { accountId, email: cleanEmail };
    });
  }

  createInvite(options: { email?: string; ttlMs?: number } = {}): { inviteCode: string; expiresAt: number } {
    const cleanEmail = options.email !== undefined ? normalizeEmail(options.email) : undefined;
    const now = this.now();
    const expiresAt = now + Math.max(60_000, options.ttlMs ?? 24 * 3600_000);
    const inviteCode = `dbinv_${randomBytes(18).toString("base64url")}`;
    const codeHash = sha256Hex(inviteCode);
    this.db.immediate(() => {
      if (this.singleAccount) {
        const count = this.db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM accounts").get() as { cnt: number };
        if (count.cnt > 0) {
          throw new CoordinatorError(403, "SINGLE_ACCOUNT_MODE", "当前服务已存在唯一账号，禁止签发新注册邀请");
        }
      }
      this.db.sqlite
        .prepare("INSERT INTO invites (code_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)")
        .run(codeHash, cleanEmail ?? null, now, expiresAt);
    });
    return { inviteCode, expiresAt };
  }

  async registerWithInvite(
    input: DeviceRegistrationInput & { inviteCode: string },
  ): Promise<{ accountId: string; email: string; hostId: string; deviceToken: string }> {
    const cleanEmail = normalizeEmail(input.email);
    if (!input.inviteCode.trim()) {
      throw new CoordinatorError(403, "INVITE_REQUIRED", "仅支持预置账号或邀请码注册");
    }
    if (!input.challengeId?.trim() || !input.signature?.trim()) {
      throw new CoordinatorError(401, "AUTH_CHALLENGE_REQUIRED", "注册必须完成设备私钥挑战签名");
    }
    assertRequiredDeviceIdentityFields(input);
    const passwordHash = await hashPasswordAsync(input.password);
    const codeHash = sha256Hex(input.inviteCode.trim());
    const now = this.now();

    let burnChallengeId: string | undefined;
    try {
      return this.db.immediate(() => {
        const invite = this.db.sqlite
          .prepare("SELECT code_hash, email, expires_at, consumed_at FROM invites WHERE code_hash = ?")
          .get(codeHash) as
          | { code_hash: string; email: string | null; expires_at: number; consumed_at: number | null }
          | undefined;
        if (!invite) {
          throw new CoordinatorError(403, "INVITE_INVALID", "邀请码无效");
        }
        if (invite.consumed_at !== null) {
          throw new CoordinatorError(403, "INVITE_CONSUMED", "邀请码已被使用");
        }
        if (invite.expires_at < now) {
          throw new CoordinatorError(403, "INVITE_EXPIRED", "邀请码已过期");
        }
        if (invite.email && invite.email !== cleanEmail) {
          throw new CoordinatorError(403, "INVITE_EMAIL_MISMATCH", "邀请码与注册邮箱不匹配");
        }
        if (this.singleAccount) {
          const count = this.db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM accounts").get() as { cnt: number };
          if (count.cnt > 0) {
            throw new CoordinatorError(403, "SINGLE_ACCOUNT_MODE", "当前服务处于单账号模式，不能新增账号");
          }
        }
        const existing = this.db.sqlite.prepare("SELECT id FROM accounts WHERE email = ?").get(cleanEmail);
        if (existing) {
          throw new CoordinatorError(409, "ACCOUNT_EXISTS", "账号已存在，请直接登录");
        }

        const accountId = `acc-${randomUUID()}`;
        this.db.sqlite
          .prepare("INSERT INTO accounts (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)")
          .run(accountId, cleanEmail, passwordHash, now);
        this.db.sqlite
          .prepare("UPDATE invites SET consumed_at = ?, consumed_by_account_id = ? WHERE code_hash = ?")
          .run(now, accountId, codeHash);

        const deviceToken = this.upsertDeviceAndSession(
          accountId,
          cleanEmail,
          "register",
          "pending",
          codeHash,
          input,
          now,
          (id) => {
            burnChallengeId = id;
          },
        );
        return { accountId, email: cleanEmail, hostId: input.hostId, deviceToken };
      });
    } finally {
      if (burnChallengeId) this.burnAuthChallenge(burnChallengeId);
    }
  }

  async loginDevice(input: DeviceRegistrationInput): Promise<{ accountId: string; email: string; hostId: string; deviceToken: string }> {
    const cleanEmail = normalizeEmail(input.email);
    if (!input.password) {
      throw new CoordinatorError(401, "INVALID_CREDENTIALS", "账号或口令错误");
    }
    if (!input.challengeId?.trim() || !input.signature?.trim()) {
      throw new CoordinatorError(401, "AUTH_CHALLENGE_REQUIRED", "登录必须完成设备私钥挑战签名");
    }
    assertRequiredDeviceIdentityFields(input);
    const account = this.db.sqlite
      .prepare("SELECT id, email, password_hash FROM accounts WHERE email = ?")
      .get(cleanEmail) as { id: string; email: string; password_hash: string } | undefined;
    if (!account || !(await verifyPasswordAsync(input.password, account.password_hash))) {
      throw new CoordinatorError(401, "INVALID_CREDENTIALS", "账号或口令错误");
    }
    const now = this.now();

    let burnChallengeId: string | undefined;
    try {
      return this.db.immediate(() => {
        const deviceToken = this.upsertDeviceAndSession(
          account.id,
          account.email,
          "login",
          account.id,
          undefined,
          input,
          now,
          (id) => {
            burnChallengeId = id;
          },
        );
        return { accountId: account.id, email: account.email, hostId: input.hostId, deviceToken };
      });
    } finally {
      if (burnChallengeId) this.burnAuthChallenge(burnChallengeId);
    }
  }

  private upsertDeviceAndSession(
    accountId: string,
    cleanEmail: string,
    purpose: AuthChallengePurpose,
    challengeAccountId: string,
    inviteCodeHash: string | undefined,
    input: DeviceRegistrationInput,
    now: number,
    onBurnChallenge: (challengeId: string) => void,
  ): string {
    const { cleanLabel, cleanPlatform } = assertRequiredDeviceIdentityFields(input);
    const expectedFingerprint = assertValidDeviceKeys(input.signPubKey, input.boxPubKey, input.pubKeyFingerprint);
    const challengeId = input.challengeId.trim();
    const signature = input.signature.trim();

    const challengeRow = this.db.sqlite
      .prepare("SELECT * FROM auth_challenges WHERE challenge_id = ?")
      .get(challengeId) as
      | {
          challenge_id: string;
          nonce: string;
          purpose: string;
          account_id: string;
          email: string;
          host_id: string;
          device_id: string;
          label: string;
          platform: string;
          sign_pub_key: string;
          box_pub_key: string;
          pub_key_fingerprint: string;
          invite_code_hash: string | null;
          issued_at: number;
          expires_at: number;
          consumed_at: number | null;
        }
      | undefined;

    if (!challengeRow) {
      throw new CoordinatorError(401, "AUTH_CHALLENGE_INVALID", "登录挑战不存在或已失效");
    }
    if (challengeRow.consumed_at !== null) {
      throw new CoordinatorError(401, "AUTH_CHALLENGE_REPLAYED", "登录挑战已被使用，禁止重放");
    }
    if (challengeRow.expires_at < now) {
      onBurnChallenge(challengeRow.challenge_id);
      throw new CoordinatorError(401, "AUTH_CHALLENGE_EXPIRED", "登录挑战已过期，请重新发起登录");
    }

    if (challengeRow.purpose !== purpose || challengeRow.account_id !== challengeAccountId) {
      onBurnChallenge(challengeRow.challenge_id);
      throw new CoordinatorError(403, "AUTH_CHALLENGE_MISMATCH", "登录挑战与账号或操作类型不匹配");
    }

    const existingDevice = this.db.sqlite
      .prepare(
        "SELECT host_id, account_id, device_id, sign_pub_key, box_pub_key, pub_key_fingerprint, revoked_at FROM devices WHERE host_id = ?",
      )
      .get(input.hostId) as
      | {
          host_id: string;
          account_id: string;
          device_id: string;
          sign_pub_key: string;
          box_pub_key: string;
          pub_key_fingerprint: string;
          revoked_at: number | null;
        }
      | undefined;

    if (existingDevice) {
      try {
        if (purpose === "register") {
          throw new CoordinatorError(403, "HOST_OWNED_BY_OTHER_ACCOUNT", "该设备编号已注册");
        }
        this.assertExistingDeviceIdentityImmutable(existingDevice, accountId, input, expectedFingerprint);
      } catch (error) {
        onBurnChallenge(challengeRow.challenge_id);
        throw error;
      }
    }

    if (
      challengeRow.email !== cleanEmail ||
      challengeRow.host_id !== input.hostId ||
      challengeRow.device_id !== input.deviceId ||
      challengeRow.label !== cleanLabel ||
      challengeRow.platform !== cleanPlatform ||
      challengeRow.sign_pub_key !== input.signPubKey ||
      challengeRow.box_pub_key !== input.boxPubKey ||
      challengeRow.pub_key_fingerprint !== expectedFingerprint ||
      (challengeRow.invite_code_hash ?? null) !== (inviteCodeHash ?? null)
    ) {
      onBurnChallenge(challengeRow.challenge_id);
      throw new CoordinatorError(403, "AUTH_CHALLENGE_MISMATCH", "登录请求与已签发挑战绑定的设备身份材料不一致");
    }

    const transcript: AuthChallengeTranscript = {
      purpose,
      challengeId: challengeRow.challenge_id,
      nonce: challengeRow.nonce,
      accountId: challengeRow.account_id,
      email: challengeRow.email,
      hostId: challengeRow.host_id,
      deviceId: challengeRow.device_id,
      label: challengeRow.label,
      platform: challengeRow.platform,
      signPubKey: challengeRow.sign_pub_key,
      boxPubKey: challengeRow.box_pub_key,
      pubKeyFingerprint: challengeRow.pub_key_fingerprint,
      issuedAt: challengeRow.issued_at,
      expiresAt: challengeRow.expires_at,
      ...(challengeRow.invite_code_hash ? { inviteCodeHash: challengeRow.invite_code_hash } : {}),
    };

    const verifyPubKey = existingDevice ? existingDevice.sign_pub_key : input.signPubKey;
    let sigOk = false;
    try {
      const sigBuf = Buffer.from(signature, "base64");
      sigOk =
        sigBuf.length > 0 &&
        verify(
          null,
          buildAuthChallengeMessage(transcript),
          createPublicKey({ key: Buffer.from(verifyPubKey, "base64"), format: "der", type: "spki" }),
          sigBuf,
        );
    } catch {
      sigOk = false;
    }
    if (!sigOk) {
      onBurnChallenge(challengeRow.challenge_id);
      throw new CoordinatorError(401, "DEVICE_PROOF_INVALID", "设备签名验证失败，无法证明持有该设备私钥");
    }

    const consumeRes = this.db.sqlite
      .prepare("UPDATE auth_challenges SET consumed_at = ? WHERE challenge_id = ? AND consumed_at IS NULL")
      .run(now, challengeRow.challenge_id);
    if (consumeRes.changes !== 1) {
      throw new CoordinatorError(401, "AUTH_CHALLENGE_REPLAYED", "登录挑战已被使用，禁止重放");
    }

    if (existingDevice) {
      // Never overwrite registered public keys or deviceId on relogin; update display metadata & activity only.
      this.db.sqlite
        .prepare("UPDATE devices SET label = ?, platform = ?, last_seen_at = ? WHERE host_id = ?")
        .run(cleanLabel, cleanPlatform, now, input.hostId);
    } else {
      this.db.sqlite
        .prepare(
          `INSERT INTO devices
           (host_id, account_id, device_id, label, platform, sign_pub_key, box_pub_key, pub_key_fingerprint, online, last_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          input.hostId,
          accountId,
          input.deviceId,
          cleanLabel,
          cleanPlatform,
          input.signPubKey,
          input.boxPubKey,
          expectedFingerprint,
          now,
          now,
        );
    }
    const freshDeviceRow = this.db.sqlite.prepare("SELECT * FROM devices WHERE host_id = ?").get(input.hostId) as Record<string, unknown> | undefined;
    if (freshDeviceRow) {
      this.cacheDevice(rowToDevice(freshDeviceRow));
      this.lastTouchPersisted.set(input.hostId, now);
    }

    const deviceToken = `dbdev_${randomBytes(32).toString("base64url")}`;
    const tokenHash = sha256Hex(deviceToken);
    this.db.sqlite
      .prepare(
        `INSERT INTO device_sessions (token_hash, account_id, host_id, device_id, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(tokenHash, accountId, input.hostId, input.deviceId, now, now);
    return deviceToken;
  }

  authenticateBearer(authHeader: string | undefined): AuthenticatedSession {
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new CoordinatorError(401, "UNAUTHORIZED", "缺少设备凭证");
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) throw new CoordinatorError(401, "UNAUTHORIZED", "缺少设备凭证");
    const tokenHash = sha256Hex(token);
    const row = this.stmtAuthBearer.get(tokenHash) as
      | {
          account_id: string;
          email: string;
          host_id: string;
          device_id: string;
          session_revoked: number | null;
          device_revoked: number | null;
        }
      | undefined;

    if (!row) {
      throw new CoordinatorError(401, "INVALID_TOKEN", "设备凭证无效");
    }
    if (row.session_revoked !== null || row.device_revoked !== null) {
      throw new CoordinatorError(401, "TOKEN_REVOKED", "设备凭证已被撤销");
    }
    return {
      accountId: row.account_id,
      email: row.email,
      hostId: row.host_id,
      deviceId: row.device_id,
      tokenHash,
    };
  }

  logoutSession(tokenHash: string) {
    const now = this.now();
    this.db.immediate(() => {
      this.db.sqlite
        .prepare("UPDATE device_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
        .run(now, tokenHash);
    });
    for (const [ticket, entry] of this.tickets) if (entry.tokenHash === tokenHash) this.tickets.delete(ticket);
  }

  revokeDevice(accountId: string, targetHostId: string): DeviceInfo {
    const now = this.now();
    const device = this.db.immediate(() => {
      const existing = this.db.sqlite
        .prepare("SELECT * FROM devices WHERE host_id = ?")
        .get(targetHostId) as Record<string, unknown> | undefined;
      if (!existing) {
        throw new CoordinatorError(404, "DEVICE_NOT_FOUND", "目标设备不存在");
      }
      if (existing.account_id !== accountId) {
        throw new CoordinatorError(403, "CROSS_ACCOUNT_FORBIDDEN", "无权操作其他账号的设备");
      }
      this.db.sqlite
        .prepare("UPDATE devices SET revoked_at = COALESCE(revoked_at, ?), online = 0 WHERE host_id = ? AND account_id = ?")
        .run(now, targetHostId, accountId);
      this.db.sqlite
        .prepare("UPDATE device_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE host_id = ? AND account_id = ?")
        .run(now, targetHostId, accountId);
      this.db.sqlite
        .prepare("DELETE FROM auth_challenges WHERE host_id = ? AND account_id = ?")
        .run(targetHostId, accountId);
      const updated = this.db.sqlite.prepare("SELECT * FROM devices WHERE host_id = ?").get(targetHostId) as Record<string, unknown>;
      const info = rowToDevice(updated);
      this.cacheDevice(info);
      return info;
    });
    for (const [ticket, entry] of this.tickets) {
      if (entry.hostId === targetHostId) this.tickets.delete(ticket);
    }
    return device;
  }

  renameDevice(accountId: string, targetHostId: string, label: string): DeviceInfo {
    const clean = label.trim();
    if (!clean || clean.length > 64) {
      throw new CoordinatorError(400, "INVALID_LABEL", "设备名称须为 1-64 个字符");
    }
    return this.db.immediate(() => {
      const existing = this.db.sqlite
        .prepare("SELECT * FROM devices WHERE host_id = ?")
        .get(targetHostId) as Record<string, unknown> | undefined;
      if (!existing) throw new CoordinatorError(404, "DEVICE_NOT_FOUND", "设备不存在");
      if (existing.account_id !== accountId) throw new CoordinatorError(403, "CROSS_ACCOUNT_FORBIDDEN", "无权修改其他账号设备");
      if (existing.revoked_at !== null) throw new CoordinatorError(403, "DEVICE_REVOKED", "已撤销设备不能改名");
      this.db.sqlite.prepare("UPDATE devices SET label = ? WHERE host_id = ?").run(clean, targetHostId);
      const updated = this.db.sqlite.prepare("SELECT * FROM devices WHERE host_id = ?").get(targetHostId) as Record<string, unknown>;
      const info = rowToDevice(updated);
      this.cacheDevice(info);
      return info;
    });
  }

  listDevices(accountId: string): DeviceInfo[] {
    const bucket = this.devicesByAccount.get(accountId);
    return bucket ? [...bucket.values()] : [];
  }

  getDevice(accountId: string, hostId: string): DeviceInfo | undefined {
    const dev = this.devicesByHost.get(hostId);
    return dev && dev.accountId === accountId ? dev : undefined;
  }

  setDeviceOnline(accountId: string, hostId: string, online: boolean) {
    const now = this.now();
    this.stmtSetOnline.run(online ? 1 : 0, now, accountId, hostId);
    const dev = this.devicesByHost.get(hostId);
    if (dev && dev.accountId === accountId && dev.revokedAt === undefined) {
      this.cacheDevice({ ...dev, online, lastSeenAt: now });
      this.lastTouchPersisted.set(hostId, now);
    }
  }

  touchDevice(accountId: string, hostId: string) {
    const now = this.now();
    const dev = this.devicesByHost.get(hostId);
    if (dev && dev.accountId === accountId && dev.revokedAt === undefined) {
      dev.lastSeenAt = now;
    }
    const lastPersisted = this.lastTouchPersisted.get(hostId) ?? 0;
    if (now - lastPersisted >= TOUCH_PERSIST_INTERVAL_MS) {
      this.stmtTouchDevice.run(now, accountId, hostId);
      this.lastTouchPersisted.set(hostId, now);
    }
  }

  setShareVersion(session: AuthenticatedSession, version: 0 | 1): void {
    this.stmtSetShareVersion.run(version, session.hostId, session.accountId);
    const dev = this.devicesByHost.get(session.hostId);
    if (dev && dev.accountId === session.accountId && dev.revokedAt === undefined) {
      const next = { ...dev };
      if (version === 1) next.shareVersion = 1;
      else delete next.shareVersion;
      this.cacheDevice(next);
    }
  }

  issueWsTicket(session: AuthenticatedSession, lane: LaneName): { ticket: string; expiresAt: number } {
    this.pruneExpiredTickets();
    const ticket = `dbws_${randomBytes(24).toString("base64url")}`;
    const expiresAt = this.now() + TICKET_TTL_MS;
    this.tickets.set(ticket, {
      tokenHash: session.tokenHash,
      accountId: session.accountId,
      hostId: session.hostId,
      deviceId: session.deviceId,
      lane,
      expiresAt,
    });
    return { ticket, expiresAt };
  }

  consumeWsTicket(ticket: string, lane: LaneName): WsTicketEntry {
    this.pruneExpiredTickets();
    const entry = this.tickets.get(ticket);
    if (!entry) {
      throw new CoordinatorError(401, "WS_TICKET_INVALID", "WebSocket 票据无效或已过期");
    }
    this.tickets.delete(ticket);
    if (entry.lane !== lane || entry.expiresAt < this.now()) {
      throw new CoordinatorError(401, "WS_TICKET_INVALID", "WebSocket 票据类型或有效期不匹配");
    }
    const device = this.getDevice(entry.accountId, entry.hostId);
    if (!device || device.revokedAt !== undefined) {
      throw new CoordinatorError(401, "TOKEN_REVOKED", "设备凭证已被撤销");
    }
    return entry;
  }

  private pruneExpiredTickets() {
    const now = this.now();
    for (const [key, value] of this.tickets) {
      if (value.expiresAt < now) this.tickets.delete(key);
    }
  }
}
