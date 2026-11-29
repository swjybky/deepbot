import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildAuthChallengeMessage, computePubKeyFingerprint, type AuthChallengeTranscript } from "../src/auth.ts";
import { CoordinatorDb } from "../src/db.ts";
import { LeaseService } from "../src/leases.ts";
import { CoordinatorServer } from "../src/server.ts";

const CLI_PATH = resolve(import.meta.dirname, "../src/cli.ts");

function runCli(
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, 15_000);
    child.once("close", (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
    if (options.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}

function sha256Hex(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

test("coordinator CLI: --help, provision --password-stdin, PoP login, and create-invite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-coord-cli-prov-"));
  const dbPath = join(dir, "coordinator.sqlite");
  try {
    const helpRes = await runCli(["--help"]);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--password-stdin/);
    assert.match(helpRes.stdout, /verify-db/);

    const shortPw = await runCli(["provision", "--db", dbPath, "--email", "owner@example.com", "--password-stdin"], {
      input: "short\n",
    });
    assert.notEqual(shortPw.status, 0);

    const provRes = await runCli(["provision", "--db", dbPath, "--email", "owner@example.com", "--password-stdin"], {
      input: "cli-strong-pass-123\n",
    });
    assert.equal(provRes.status, 0, provRes.stderr);
    const provJson = JSON.parse(provRes.stdout) as { ok: boolean; accountId: string; email: string };
    assert.equal(provJson.ok, true);
    assert.equal(provJson.email, "owner@example.com");

    // Verify provisioned password works with real Ed25519 challenge-response login.
    const server = new CoordinatorServer({ dbPath, singleAccount: true });
    try {
      const { baseUrl } = await server.start();
      const ed = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "der" },
        privateKeyEncoding: { type: "pkcs8", format: "der" },
      });
      const x = generateKeyPairSync("x25519", {
        publicKeyEncoding: { type: "spki", format: "der" },
        privateKeyEncoding: { type: "pkcs8", format: "der" },
      });
      const signPubKey = ed.publicKey.toString("base64");
      const boxPubKey = x.publicKey.toString("base64");
      const baseIdentity = {
        email: "owner@example.com",
        password: "cli-strong-pass-123",
        hostId: "cli-host-1",
        deviceId: "dev-cli-1",
        label: "CLI Test Host",
        platform: "linux",
        signPubKey,
        boxPubKey,
        pubKeyFingerprint: computePubKeyFingerprint(signPubKey),
      };
      const chRes = await fetch(new URL("/api/v1/auth/challenge", baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...baseIdentity, purpose: "login" }),
      });
      assert.equal(chRes.status, 200);
      const challenge = (await chRes.json()) as AuthChallengeTranscript & { ok: boolean };
      const signature = sign(
        null,
        buildAuthChallengeMessage(challenge),
        createPrivateKey({ key: ed.privateKey, format: "der", type: "pkcs8" }),
      ).toString("base64");
      const loginRes = await fetch(new URL("/api/v1/auth/login", baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...baseIdentity, challengeId: challenge.challengeId, signature }),
      });
      assert.equal(loginRes.status, 200);
      const loginJson = (await loginRes.json()) as { ok: boolean; deviceToken: string };
      assert.equal(loginJson.ok, true);
      assert.match(loginJson.deviceToken, /^dbdev_/);
    } finally {
      await server.close();
    }

    // Separate empty DB for create-invite in single-account mode.
    const inviteDbPath = join(dir, "invite.sqlite");
    const invRes = await runCli(["create-invite", "--db", inviteDbPath, "--email", "first@example.com", "--ttl-hours", "12"]);
    assert.equal(invRes.status, 0, invRes.stderr);
    const invJson = JSON.parse(invRes.stdout) as { ok: boolean; inviteCode: string };
    assert.equal(invJson.ok, true);
    assert.match(invJson.inviteCode, /^dbinv_/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coordinator CLI: backup and verify-db preserve WAL state, check integrity, and reject corruption/missing DB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-coord-cli-db-"));
  const dbPath = join(dir, "coordinator.sqlite");
  const backupPath = join(dir, "backups", "snap.sqlite");
  const badPath = join(dir, "corrupt.sqlite");
  try {
    // Missing DB must fail cleanly without creating a file.
    const missingVerify = await runCli(["verify-db", "--db", dbPath]);
    assert.equal(missingVerify.status, 1);
    const missingBackup = await runCli(["backup", "--db", dbPath, "--out", backupPath]);
    assert.equal(missingBackup.status, 1);

    // Populate WAL DB with account, device, lease, and migration metadata.
    const db = new CoordinatorDb(dbPath);
    try {
      db.sqlite
        .prepare("INSERT INTO accounts (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)")
        .run("acc-1", "owner@example.com", "scrypt$16384$8$1$aa$bb", 1000);
      const ed = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "der" },
        privateKeyEncoding: { type: "pkcs8", format: "der" },
      });
      const x = generateKeyPairSync("x25519", {
        publicKeyEncoding: { type: "spki", format: "der" },
        privateKeyEncoding: { type: "pkcs8", format: "der" },
      });
      const signPubKey = ed.publicKey.toString("base64");
      const boxPubKey = x.publicKey.toString("base64");
      db.sqlite
        .prepare(
          `INSERT INTO devices
           (host_id, account_id, device_id, label, platform, sign_pub_key, box_pub_key, pub_key_fingerprint, online, last_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run("host-1", "acc-1", "dev-1", "Host 1", "linux", signPubKey, boxPubKey, computePubKeyFingerprint(signPubKey), 1000, 1000);
      const leases = new LeaseService(db);
      leases.registerBotLeases("acc-1", "host-1", [
        { botId: "bot-alpha", ownerEpoch: 3, migratable: true, placement: "active" },
      ]);
    } finally {
      db.close();
    }

    const verifyRes = await runCli(["verify-db", "--db", dbPath]);
    assert.equal(verifyRes.status, 0, verifyRes.stderr);
    const verifyJson = JSON.parse(verifyRes.stdout) as {
      ok: boolean;
      integrity: string;
      foreignKeyErrors: number;
      missingTables: string[];
      counts: Record<string, number>;
    };
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.integrity, "ok");
    assert.equal(verifyJson.foreignKeyErrors, 0);
    assert.deepEqual(verifyJson.missingTables, []);
    assert.equal(verifyJson.counts.accounts, 1);
    assert.equal(verifyJson.counts.devices, 1);
    assert.equal(verifyJson.counts.bot_leases, 1);

    const backupRes = await runCli(["backup", "--db", dbPath, "--out", backupPath]);
    assert.equal(backupRes.status, 0, backupRes.stderr);
    const backupJson = JSON.parse(backupRes.stdout) as {
      ok: boolean;
      backupPath: string;
      sha256: string;
      integrity: string;
      foreignKeyErrors: number;
      counts: Record<string, number>;
    };
    assert.equal(backupJson.ok, true);
    assert.equal(backupJson.integrity, "ok");
    assert.equal(backupJson.foreignKeyErrors, 0);
    assert.equal(backupJson.counts.bot_leases, 1);
    assert.equal(backupJson.sha256, sha256Hex(backupPath));
    assert.equal(statSync(backupPath).mode & 0o777, 0o600);

    const verifyBackupRes = await runCli(["verify-db", "--db", backupPath]);
    assert.equal(verifyBackupRes.status, 0, verifyBackupRes.stderr);

    writeFileSync(badPath, "not a sqlite file at all");
    const badVerify = await runCli(["verify-db", "--db", badPath]);
    assert.equal(badVerify.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coordinator CLI: healthcheck reports /health and verifies optional releaseVersion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-coord-cli-health-"));
  const dbPath = join(dir, "coordinator.sqlite");
  const prevRelease = process.env.DEEPBOT_COORDINATOR_RELEASE_VERSION;
  process.env.DEEPBOT_COORDINATOR_RELEASE_VERSION = "0.1.0-test";
  const server = new CoordinatorServer({ dbPath, host: "127.0.0.1", port: 0, singleAccount: true });
  try {
    const { port } = await server.start();
    const okRes = await runCli(["healthcheck", "--host", "0.0.0.0", "--port", String(port), "--expect-release", "0.1.0-test"]);
    assert.equal(okRes.status, 0, okRes.stderr);
    const okJson = JSON.parse(okRes.stdout) as {
      ok: boolean;
      health: { ok: boolean; status: string; version: number; releaseVersion: string };
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.health.releaseVersion, "0.1.0-test");

    const mismatchRes = await runCli([
      "healthcheck",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--expect-release",
      "9.9.9",
    ]);
    assert.equal(mismatchRes.status, 1);
  } finally {
    if (prevRelease === undefined) delete process.env.DEEPBOT_COORDINATOR_RELEASE_VERSION;
    else process.env.DEEPBOT_COORDINATOR_RELEASE_VERSION = prevRelease;
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const downRes = await runCli(["healthcheck", "--url", "http://127.0.0.1:1/health", "--timeout-ms", "400"]);
  assert.equal(downRes.status, 1);
});
