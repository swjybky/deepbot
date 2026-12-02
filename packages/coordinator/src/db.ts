import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class CoordinatorError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class CoordinatorDb {
  readonly sqlite: DatabaseSync;
  readonly path: string;

  constructor(dbPath: string) {
    this.path = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.sqlite = new DatabaseSync(dbPath);
    this.sqlite.exec("PRAGMA journal_mode = WAL;");
    this.sqlite.exec("PRAGMA synchronous = NORMAL;");
    this.sqlite.exec("PRAGMA foreign_keys = ON;");
    this.sqlite.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate() {
    // Metadata only: chat bodies, attachments, workspace files, and model credentials are NEVER persisted here.
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invites (
        code_hash TEXT PRIMARY KEY,
        email TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_by_account_id TEXT
      );

      CREATE TABLE IF NOT EXISTS devices (
        host_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        device_id TEXT NOT NULL,
        label TEXT NOT NULL,
        platform TEXT NOT NULL,
        sign_pub_key TEXT NOT NULL,
        box_pub_key TEXT NOT NULL,
        pub_key_fingerprint TEXT NOT NULL,
        online INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_devices_account ON devices(account_id);

      CREATE TABLE IF NOT EXISTS device_sessions (
        token_hash TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        host_id TEXT NOT NULL REFERENCES devices(host_id),
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_host ON device_sessions(host_id);

      CREATE TABLE IF NOT EXISTS bot_leases (
        account_id TEXT NOT NULL REFERENCES accounts(id),
        bot_id TEXT NOT NULL,
        home_host_id TEXT NOT NULL REFERENCES devices(host_id),
        owner_epoch INTEGER NOT NULL,
        migratable INTEGER NOT NULL DEFAULT 1,
        placement TEXT NOT NULL,
        active_migration_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, bot_id)
      );

      CREATE TABLE IF NOT EXISTS migrations (
        migration_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        bot_id TEXT NOT NULL,
        from_host_id TEXT NOT NULL,
        to_host_id TEXT NOT NULL,
        expected_epoch INTEGER NOT NULL,
        status TEXT NOT NULL,
        freeze_receipt_json TEXT,
        cutover_receipt_json TEXT,
        abort_receipt_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_migrations_account_bot ON migrations(account_id, bot_id);

      CREATE TABLE IF NOT EXISTS auth_challenges (
        challenge_id TEXT PRIMARY KEY,
        nonce TEXT NOT NULL,
        purpose TEXT NOT NULL,
        account_id TEXT NOT NULL,
        email TEXT NOT NULL,
        host_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        label TEXT NOT NULL,
        platform TEXT NOT NULL,
        sign_pub_key TEXT NOT NULL,
        box_pub_key TEXT NOT NULL,
        pub_key_fingerprint TEXT NOT NULL,
        invite_code_hash TEXT,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires ON auth_challenges(expires_at);
      CREATE INDEX IF NOT EXISTS idx_auth_challenges_host ON auth_challenges(host_id);

      CREATE TABLE IF NOT EXISTS bot_share_invites (
        invite_id TEXT PRIMARY KEY,
        secret_hash TEXT NOT NULL,
        owner_account_id TEXT NOT NULL REFERENCES accounts(id),
        bot_id TEXT NOT NULL,
        home_host_id TEXT NOT NULL REFERENCES devices(host_id),
        owner_epoch INTEGER NOT NULL,
        bot_card_json TEXT NOT NULL,
        card_signature TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        failed_checks INTEGER NOT NULL DEFAULT 0,
        redeemed_at INTEGER,
        redeemed_by_account_id TEXT REFERENCES accounts(id),
        cancelled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_share_invites_bot
        ON bot_share_invites(owner_account_id, bot_id);

      CREATE TABLE IF NOT EXISTS bot_share_grants (
        grant_id TEXT PRIMARY KEY,
        owner_account_id TEXT NOT NULL REFERENCES accounts(id),
        bot_id TEXT NOT NULL,
        guest_account_id TEXT NOT NULL REFERENCES accounts(id),
        scope TEXT NOT NULL DEFAULT 'chat' CHECK (scope = 'chat'),
        invite_id TEXT NOT NULL REFERENCES bot_share_invites(invite_id),
        created_at INTEGER NOT NULL,
        revoked_at INTEGER,
        revoked_by TEXT CHECK (revoked_by IN ('owner', 'guest', 'bot_deleted')),
        UNIQUE (owner_account_id, bot_id, guest_account_id)
      );
      CREATE INDEX IF NOT EXISTS idx_share_grants_guest ON bot_share_grants(guest_account_id);
    `);
    if (!(this.sqlite.prepare("PRAGMA table_info(devices)").all()).some(column => column.name === "share_version")) {
      this.sqlite.exec("ALTER TABLE devices ADD COLUMN share_version INTEGER NOT NULL DEFAULT 0;");
    }
  }

  immediate<T>(fn: () => T): T {
    this.sqlite.exec("BEGIN IMMEDIATE;");
    try {
      const value = fn();
      this.sqlite.exec("COMMIT;");
      return value;
    } catch (error) {
      try {
        this.sqlite.exec("ROLLBACK;");
      } catch {
        // Already rolled back by SQLite on error.
      }
      throw error;
    }
  }

  close() {
    this.sqlite.close();
  }
}
