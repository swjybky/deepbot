import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AuthService,
  buildAuthChallengeMessage,
  computePubKeyFingerprint,
  type AuthChallengeTranscript,
} from "../src/auth.ts";
import { CoordinatorDb, CoordinatorError } from "../src/db.ts";
import { CoordinatorServer } from "../src/server.ts";

type TestDeviceIdentity = {
  hostId: string;
  deviceId: string;
  label: string;
  platform: string;
  signPubKey: string;
  signPrivKey: string;
  boxPubKey: string;
  pubKeyFingerprint: string;
};

function createTestDeviceIdentity(hostId: string, label: string, platform = "linux"): TestDeviceIdentity {
  const ed = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const x = generateKeyPairSync("x25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const signPubKey = ed.publicKey.toString("base64");
  const signPrivKey = ed.privateKey.toString("base64");
  const boxPubKey = x.publicKey.toString("base64");
  return {
    hostId,
    deviceId: `dev-${hostId}`,
    label,
    platform,
    signPubKey,
    signPrivKey,
    boxPubKey,
    pubKeyFingerprint: computePubKeyFingerprint(signPubKey),
  };
}

function publicIdentityPayload(dev: TestDeviceIdentity, email: string, password: string, inviteCode?: string) {
  return {
    email,
    password,
    ...(inviteCode !== undefined ? { inviteCode } : {}),
    hostId: dev.hostId,
    deviceId: dev.deviceId,
    label: dev.label,
    platform: dev.platform,
    signPubKey: dev.signPubKey,
    boxPubKey: dev.boxPubKey,
    pubKeyFingerprint: dev.pubKeyFingerprint,
  };
}

function signAuthTranscript(transcript: AuthChallengeTranscript, signPrivKey: string): string {
  return sign(
    null,
    buildAuthChallengeMessage(transcript),
    createPrivateKey({ key: Buffer.from(signPrivKey, "base64"), format: "der", type: "pkcs8" }),
  ).toString("base64");
}

async function requestChallenge(
  baseUrl: string,
  dev: TestDeviceIdentity,
  email: string,
  password: string,
  purpose: "login" | "register",
  inviteCode?: string,
) {
  return jsonPost(baseUrl, "/api/v1/auth/challenge", {
    ...publicIdentityPayload(dev, email, password, inviteCode),
    purpose,
  });
}

async function authenticateDevice(
  baseUrl: string,
  path: "/api/v1/auth/login" | "/api/v1/auth/register",
  dev: TestDeviceIdentity,
  email: string,
  password: string,
  inviteCode?: string,
) {
  const purpose = path === "/api/v1/auth/register" ? "register" : "login";
  const chRes = await requestChallenge(baseUrl, dev, email, password, purpose, inviteCode);
  if (chRes.status !== 200) return chRes;
  const signature = signAuthTranscript(chRes.data as unknown as AuthChallengeTranscript, dev.signPrivKey);
  return jsonPost(baseUrl, path, {
    ...publicIdentityPayload(dev, email, password, inviteCode),
    challengeId: String(chRes.data.challengeId),
    signature,
  });
}

async function jsonPost(baseUrl: string, path: string, body: unknown, token?: string) {
  const res = await fetch(new URL(path, baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

async function jsonGet(baseUrl: string, path: string, token: string) {
  const res = await fetch(new URL(path, baseUrl), {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

function makeBulkFrame(header: Record<string, unknown>, payload: Buffer): Buffer {
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const out = Buffer.allocUnsafe(7 + headerBuf.length + payload.length);
  out[0] = 0x44;
  out[1] = 0x42;
  out[2] = 1;
  out.writeUInt32BE(headerBuf.length, 3);
  headerBuf.copy(out, 7);
  payload.copy(out, 7 + headerBuf.length);
  return out;
}

async function openWs(baseUrl: string, token: string, lane: "control" | "bulk"): Promise<WebSocket> {
  const ticketRes = await jsonPost(baseUrl, "/api/v1/ws-ticket", { lane }, token);
  assert.equal(ticketRes.status, 200);
  const ticket = String(ticketRes.data.ticket);
  const wsUrl = new URL(`/ws/v1/${lane}?ticket=${encodeURIComponent(ticket)}`, baseUrl);
  wsUrl.protocol = "ws:";
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error(`WS ${lane} open failed`));
  });
  return ws;
}

function waitForMessage(ws: WebSocket, predicate: (value: unknown) => boolean, timeoutMs = 4000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", handler);
      reject(new Error("Timed out waiting for WS message"));
    }, timeoutMs);
    const handler = (event: MessageEvent) => {
      let value: unknown = event.data;
      if (typeof event.data === "string") {
        try {
          value = JSON.parse(event.data);
        } catch {}
      }
      if (predicate(value)) {
        clearTimeout(timer);
        ws.removeEventListener("message", handler);
        resolve(value);
      }
    };
    ws.addEventListener("message", handler);
  });
}

test("coordinator auth: scrypt provisioning, single-use invites, single-account guard, and immediate revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-coord-auth-"));
  const dbPath = join(dir, "coordinator.sqlite");
  const server = new CoordinatorServer({ dbPath, singleAccount: true });
  try {
    const { baseUrl } = await server.start();
    const { inviteCode } = server.auth.createInvite({ email: "owner@example.com" });
    const devA = createTestDeviceIdentity("host-a", "Host A");
    const devB = createTestDeviceIdentity("host-b", "Host B");

    // Uninvited signup fails on challenge and direct submit without challenge fails.
    const badChallenge = await requestChallenge(baseUrl, devA, "owner@example.com", "strong-pass-123", "register", "dbinv_invalid");
    assert.equal(badChallenge.status, 403);
    assert.equal(badChallenge.data.code, "INVITE_INVALID");

    const badRegNoChallenge = await jsonPost(baseUrl, "/api/v1/auth/register", {
      ...publicIdentityPayload(devA, "owner@example.com", "strong-pass-123", "dbinv_invalid"),
    });
    assert.equal(badRegNoChallenge.status, 401);
    assert.equal(badRegNoChallenge.data.code, "AUTH_CHALLENGE_REQUIRED");

    // Valid invite signup works once via PoP challenge.
    const regA = await authenticateDevice(baseUrl, "/api/v1/auth/register", devA, "owner@example.com", "strong-pass-123", inviteCode);
    assert.equal(regA.status, 200);
    const tokenA = String(regA.data.deviceToken);
    assert.ok(tokenA.startsWith("dbdev_"));

    // Consumed invite cannot be replayed.
    const replayInvite = await authenticateDevice(baseUrl, "/api/v1/auth/register", devB, "other@example.com", "strong-pass-123", inviteCode);
    assert.equal(replayInvite.status, 403);

    // Second device login on same account succeeds via PoP challenge.
    const loginB = await authenticateDevice(baseUrl, "/api/v1/auth/login", devB, "owner@example.com", "strong-pass-123");
    assert.equal(loginB.status, 200);
    const tokenB = String(loginB.data.deviceToken);

    // Password stored as scrypt hash, token stored hashed (not plaintext).
    const accountRow = server.db.sqlite.prepare("SELECT password_hash FROM accounts").get() as { password_hash: string };
    assert.ok(accountRow.password_hash.startsWith("scrypt$16384$8$1$"));
    const dbBytes = readFileSync(dbPath, "utf8");
    assert.equal(dbBytes.includes("strong-pass-123"), false);
    assert.equal(dbBytes.includes(tokenA), false);
    assert.equal(dbBytes.includes(tokenB), false);

    // Open control + bulk WS on Host A, then revoke Host A from Host B.
    const wsCtrlA = await openWs(baseUrl, tokenA, "control");
    const wsBulkA = await openWs(baseUrl, tokenA, "bulk");
    const closedA = new Promise<number>((resolve) => {
      wsCtrlA.addEventListener("close", (ev) => resolve(ev.code), { once: true });
    });

    const revokeRes = await jsonPost(baseUrl, "/api/v1/devices/host-a/revoke", {}, tokenB);
    assert.equal(revokeRes.status, 200);
    assert.equal(await closedA, 4401);
    wsBulkA.close();

    // Revoked device token is immediately rejected.
    const afterRevoke = await jsonGet(baseUrl, "/api/v1/devices", tokenA);
    assert.equal(afterRevoke.status, 401);
    assert.equal(afterRevoke.data.code, "TOKEN_REVOKED");
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a replacement lane receives directed traffic and bulk errors while the old socket still appears open, and closing the old socket preserves online state", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-lane-recovery-"));
  const server = new CoordinatorServer({ dbPath: join(dir, "coordinator.sqlite") });
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const socket of sockets) socket.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { baseUrl } = await server.start();
  const email = "recovery@example.test";
  const password = "fixture-pass-1";
  server.auth.provisionAccount(email, password);
  const session = async (id: string) => {
    const login = await authenticateDevice(baseUrl, "/api/v1/auth/login", createTestDeviceIdentity(id, id), email, password);
    return String(login.data.deviceToken);
  };
  const viewer = await session("viewer");
  const peer = await session("peer");
  const pair = new Map<"control" | "bulk", { original: WebSocket; replacement: WebSocket; sender: WebSocket }>();
  const raceDelivery = (original: WebSocket, replacement: WebSocket, isDelivery: (m: unknown) => boolean) =>
    new Promise<"original" | "replacement">((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error("Timed out waiting for directed lane delivery")); }, 4000);
      const parse = (data: unknown) => {
        if (typeof data === "string") { try { return JSON.parse(data); } catch {} }
        return data;
      };
      const onOrig = (ev: MessageEvent) => { if (isDelivery(parse(ev.data))) { cleanup(); resolve("original"); } };
      const onRepl = (ev: MessageEvent) => { if (isDelivery(parse(ev.data))) { cleanup(); resolve("replacement"); } };
      const cleanup = () => {
        clearTimeout(timer);
        original.removeEventListener("message", onOrig);
        replacement.removeEventListener("message", onRepl);
      };
      original.addEventListener("message", onOrig);
      replacement.addEventListener("message", onRepl);
    });

  for (const lane of ["control", "bulk"] as const) {
    const original = await openWs(baseUrl, viewer, lane);
    const replacement = await openWs(baseUrl, viewer, lane);
    const sender = await openWs(baseUrl, peer, lane);
    sockets.push(original, replacement, sender);
    pair.set(lane, { original, replacement, sender });
    const isDelivery = (m: unknown) => lane === "control" ? (m as { type?: string }).type === "relay" : m instanceof ArrayBuffer;
    const delivery = raceDelivery(original, replacement, isDelivery);
    if (lane === "control") {
      sender.send(JSON.stringify({ type: "relay", fromHostId: "peer", toHostId: "viewer", envelope: { ciphertext: "fixture" } }));
    } else {
      sender.send(makeBulkFrame({ kind: "relay.bulk", fromHostId: "peer", toHostId: "viewer", streamId: "fixture" }, Buffer.from([1])));
    }
    assert.equal(await delivery, "replacement", lane);
  }

  const ctrlPair = pair.get("control")!;
  const bulkPair = pair.get("bulk")!;

  // Bulk errors sent back to a host with overlapping control sockets also route to the latest open control socket.
  const errDelivery = raceDelivery(
    ctrlPair.original,
    ctrlPair.replacement,
    (m) => typeof m === "object" && m !== null && (m as { type?: string; streamId?: string }).type === "bulk.error" &&
      (m as { streamId?: string }).streamId === "err-s1",
  );
  bulkPair.replacement.send(makeBulkFrame({ kind: "relay.bulk", fromHostId: "viewer", toHostId: "offline-peer", streamId: "err-s1" }, Buffer.from([2])));
  assert.equal(await errDelivery, "replacement", "bulk.error routes to replacement control lane");

  // Closing the stale original sockets preserves viewer online presence and replacement routing.
  const origCtrlClosed = new Promise<void>((resolve) => ctrlPair.original.addEventListener("close", () => resolve(), { once: true }));
  const origBulkClosed = new Promise<void>((resolve) => bulkPair.original.addEventListener("close", () => resolve(), { once: true }));
  ctrlPair.original.close(1000, "STALE_CLOSED");
  bulkPair.original.close(1000, "STALE_CLOSED");
  await Promise.all([origCtrlClosed, origBulkClosed]);

  const devicesAfterStaleClose = await jsonGet(baseUrl, "/api/v1/devices", peer);
  const viewerDev = (devicesAfterStaleClose.data.devices as { hostId: string; online: boolean }[]).find((d) => d.hostId === "viewer");
  assert.equal(viewerDev?.online, true, "closing stale original control socket keeps replacement online");

  const nextCtrl = waitForMessage(ctrlPair.replacement, (m) => (m as { type?: string }).type === "relay");
  ctrlPair.sender.send(JSON.stringify({ type: "relay", fromHostId: "peer", toHostId: "viewer", envelope: { ciphertext: "after-close" } }));
  assert.equal(((await nextCtrl) as { envelope: { ciphertext: string } }).envelope.ciphertext, "after-close");

  const nextBulk = waitForMessage(bulkPair.replacement, (m) => m instanceof ArrayBuffer);
  bulkPair.sender.send(makeBulkFrame({ kind: "relay.bulk", fromHostId: "peer", toHostId: "viewer", streamId: "after-close" }, Buffer.from([9])));
  assert.ok((await nextBulk) instanceof ArrayBuffer);

  // Closing the last remaining control socket marks viewer offline.
  const replCtrlClosed = new Promise<void>((resolve) => ctrlPair.replacement.addEventListener("close", () => resolve(), { once: true }));
  ctrlPair.replacement.close(1000, "REPL_CLOSED");
  await replCtrlClosed;
  const devicesAfterAllClosed = await jsonGet(baseUrl, "/api/v1/devices", peer);
  const viewerDevFinal = (devicesAfterAllClosed.data.devices as { hostId: string; online: boolean }[]).find((d) => d.hostId === "viewer");
  assert.equal(viewerDevFinal?.online, false, "closing final control socket marks device offline");
});

test("coordinator isolation and zero plaintext relay: blocks spoofing and cross-account routing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-coord-iso-"));
  const dbPath = join(dir, "coordinator.sqlite");
  const server = new CoordinatorServer({ dbPath, singleAccount: false });
  try {
    const { baseUrl } = await server.start();
    server.auth.provisionAccount("acc1@example.com", "password-one-1");
    server.auth.provisionAccount("acc2@example.com", "password-two-2");

    const devA1 = createTestDeviceIdentity("h-a1", "A1");
    const devA2 = createTestDeviceIdentity("h-a2", "A2");
    const devB1 = createTestDeviceIdentity("h-b1", "B1");

    const loginA1 = await authenticateDevice(baseUrl, "/api/v1/auth/login", devA1, "acc1@example.com", "password-one-1");
    const loginA2 = await authenticateDevice(baseUrl, "/api/v1/auth/login", devA2, "acc1@example.com", "password-one-1");
    const loginB1 = await authenticateDevice(baseUrl, "/api/v1/auth/login", devB1, "acc2@example.com", "password-two-2");

    const tokA1 = String(loginA1.data.deviceToken);
    const tokA2 = String(loginA2.data.deviceToken);
    const tokB1 = String(loginB1.data.deviceToken);

    const ctrlA1 = await openWs(baseUrl, tokA1, "control");
    const bulkA1 = await openWs(baseUrl, tokA1, "bulk");
    const ctrlA2 = await openWs(baseUrl, tokA2, "control");
    const bulkA2 = await openWs(baseUrl, tokA2, "bulk");
    const ctrlB1 = await openWs(baseUrl, tokB1, "control");

    try {
      // Spoofed source host on control is rejected.
      const spoofWait = waitForMessage(ctrlA1, (m) => (m as { type?: string }).type === "relay.error");
      ctrlA1.send(JSON.stringify({
        type: "relay",
        requestId: "r-spoof",
        fromHostId: "h-a2",
        toHostId: "h-a2",
        envelope: { secret: "x" },
      }));
      const spoofErr = (await spoofWait) as { code: string };
      assert.equal(spoofErr.code, "SPOOFED_SOURCE_HOST");

      // Cross-account relay on control is rejected.
      const crossWait = waitForMessage(ctrlA1, (m) => (m as { type?: string; requestId?: string }).requestId === "r-cross");
      ctrlA1.send(JSON.stringify({
        type: "relay",
        requestId: "r-cross",
        fromHostId: "h-a1",
        toHostId: "h-b1",
        envelope: { secret: "x" },
      }));
      const crossErr = (await crossWait) as { code: string };
      assert.equal(crossErr.code, "CROSS_ACCOUNT_FORBIDDEN");

      // Valid same-account control + bulk relay succeeds without persisting payload to SQLite.
      const secretText = "OPAQUE_E2EE_CIPHERTEXT_MARKER_9911";
      const ctrlRecv = waitForMessage(ctrlA2, (m) => (m as { type?: string }).type === "relay");
      ctrlA1.send(JSON.stringify({
        type: "relay",
        requestId: "r-ok",
        fromHostId: "h-a1",
        toHostId: "h-a2",
        envelope: { ciphertext: secretText },
      }));
      const deliveredCtrl = (await ctrlRecv) as { fromHostId: string; envelope: { ciphertext: string } };
      assert.equal(deliveredCtrl.fromHostId, "h-a1");
      assert.equal(deliveredCtrl.envelope.ciphertext, secretText);

      const bulkSecret = Buffer.from(`OPAQUE_BULK_${randomBytes(16).toString("hex")}`);
      const bulkFrame = makeBulkFrame({ kind: "relay.bulk", fromHostId: "h-a1", toHostId: "h-a2", streamId: "s1" }, bulkSecret);
      const bulkRecv = waitForMessage(bulkA2, (m) => m instanceof ArrayBuffer);
      bulkA1.send(bulkFrame);
      const recvBuf = Buffer.from((await bulkRecv) as ArrayBuffer);
      assert.equal(recvBuf.includes(bulkSecret), true);

      const dbRaw = readFileSync(dbPath);
      assert.equal(dbRaw.includes(secretText), false);
      assert.equal(dbRaw.includes(bulkSecret), false);
    } finally {
      ctrlA1.close();
      bulkA1.close();
      ctrlA2.close();
      bulkA2.close();
      ctrlB1.close();
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coordinator leases & CAS: freeze preconditions, terminal mutex, idempotent cutover, immutable migratable, and offline takeover ban", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-coord-lease-"));
  const dbPath = join(dir, "coordinator.sqlite");
  const server = new CoordinatorServer({ dbPath, singleAccount: true });
  try {
    const { baseUrl } = await server.start();
    server.auth.provisionAccount("user@example.com", "super-secret-pass");
    const devA = createTestDeviceIdentity("host-a", "A");
    const devB = createTestDeviceIdentity("host-b", "B");
    const tokA = String((await authenticateDevice(baseUrl, "/api/v1/auth/login", devA, "user@example.com", "super-secret-pass")).data.deviceToken);
    const tokB = String((await authenticateDevice(baseUrl, "/api/v1/auth/login", devB, "user@example.com", "super-secret-pass")).data.deviceToken);

    const ctrlA = await openWs(baseUrl, tokA, "control");
    const ctrlB = await openWs(baseUrl, tokB, "control");

    try {
      const regRes = await jsonPost(baseUrl, "/api/v1/leases/register", {
        bots: [
          { botId: "bot-mig", ownerEpoch: 1, migratable: true, placement: "active" },
          { botId: "bot-local", ownerEpoch: 1, migratable: false, placement: "active" },
        ],
      }, tokA);
      assert.equal(regRes.status, 200);
      const results = regRes.data.results as Record<string, { status: string }>;
      assert.equal(results["bot-mig"]?.status, "ACTIVE");
      assert.equal(results["bot-local"]?.status, "NOT_MIGRATABLE");

      // Tampered local migratable=false for a known migratable botId is fenced.
      const tamperRes = await jsonPost(baseUrl, "/api/v1/leases/register", {
        bots: [{ botId: "bot-mig", ownerEpoch: 1, migratable: false, placement: "active" }],
      }, tokA);
      assert.equal((tamperRes.data.results as Record<string, { status: string }>)["bot-mig"]?.status, "FENCED_OUT");

      // Cannot freeze a non-migratable local-only bot.
      const freezeLocal = await jsonPost(baseUrl, "/api/v1/migrations/freeze", {
        migrationId: "m-local",
        botId: "bot-local",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
        inFlightCount: 0,
      }, tokA);
      assert.equal(freezeLocal.status, 400);
      assert.equal(freezeLocal.data.code, "NOT_MIGRATABLE");

      // Cannot freeze with inFlightCount > 0.
      const freezeBusy = await jsonPost(baseUrl, "/api/v1/migrations/freeze", {
        migrationId: "m-busy",
        botId: "bot-mig",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
        inFlightCount: 2,
      }, tokA);
      assert.equal(freezeBusy.status, 400);
      assert.equal(freezeBusy.data.code, "SOURCE_NOT_QUIESCED");

      // Cannot commit without freeze.
      const commitNoFreeze = await jsonPost(baseUrl, "/api/v1/migrations/commit", {
        migrationId: "m-nofreeze",
        botId: "bot-mig",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
      }, tokB);
      assert.equal(commitNoFreeze.status, 400);
      assert.equal(commitNoFreeze.data.code, "SOURCE_NOT_FROZEN");

      // Freeze -> Abort -> Late commit rejected.
      const freeze1 = await jsonPost(baseUrl, "/api/v1/migrations/freeze", {
        migrationId: "m-abort",
        botId: "bot-mig",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
        inFlightCount: 0,
      }, tokA);
      assert.equal(freeze1.status, 200);

      const abort1 = await jsonPost(baseUrl, "/api/v1/migrations/abort", {
        migrationId: "m-abort",
        botId: "bot-mig",
        fromHostId: "host-a",
        expectedEpoch: 1,
      }, tokA);
      assert.equal(abort1.status, 200);
      assert.equal(abort1.data.status, "ABORTED");

      const lateCommit = await jsonPost(baseUrl, "/api/v1/migrations/commit", {
        migrationId: "m-abort",
        botId: "bot-mig",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
      }, tokB);
      assert.equal(lateCommit.status, 409);
      assert.equal(lateCommit.data.code, "MIGRATION_ABORTED");

      // Freeze -> Commit -> Idempotent replay -> Abort rejected with ALREADY_COMMITTED.
      const freeze2 = await jsonPost(baseUrl, "/api/v1/migrations/freeze", {
        migrationId: "m-commit",
        botId: "bot-mig",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
        inFlightCount: 0,
      }, tokA);
      assert.equal(freeze2.status, 200);

      const commit1 = await jsonPost(baseUrl, "/api/v1/migrations/commit", {
        migrationId: "m-commit",
        botId: "bot-mig",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
      }, tokB);
      assert.equal(commit1.status, 200);
      assert.equal(commit1.data.idempotentReplay, false);
      assert.equal((commit1.data.cutoverReceipt as { ownerEpoch: number; homeHostId: string }).ownerEpoch, 2);
      assert.equal((commit1.data.cutoverReceipt as { ownerEpoch: number; homeHostId: string }).homeHostId, "host-b");

      const commitReplay = await jsonPost(baseUrl, "/api/v1/migrations/commit", {
        migrationId: "m-commit",
        botId: "bot-mig",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
      }, tokB);
      assert.equal(commitReplay.status, 200);
      assert.equal(commitReplay.data.idempotentReplay, true);

      const abortAfterCommit = await jsonPost(baseUrl, "/api/v1/migrations/abort", {
        migrationId: "m-commit",
        botId: "bot-mig",
        fromHostId: "host-a",
        expectedEpoch: 1,
      }, tokA);
      assert.equal(abortAfterCommit.status, 409);
      assert.equal(abortAfterCommit.data.code, "ALREADY_COMMITTED");
      assert.equal((abortAfterCommit.data.cutoverReceipt as { homeHostId: string }).homeHostId, "host-b");

      // Offline force takeover is strictly forbidden.
      const force = await jsonPost(baseUrl, "/api/v1/migrations/force-takeover", { botId: "bot-mig" }, tokA);
      assert.equal(force.status, 409);
      assert.equal(force.data.code, "OFFLINE_FORCE_TAKEOVER_FORBIDDEN");
    } finally {
      ctrlA.close();
      ctrlB.close();
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coordinator auth PoP: rejects public-material replay, boxPubKey substitution, challenge replay/expiry/mismatch, and allows legitimate relogin/recovery & revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-coord-pop-"));
  const dbPath = join(dir, "coordinator.sqlite");
  const server = new CoordinatorServer({ dbPath, singleAccount: false });
  const expDir = mkdtempSync(join(tmpdir(), "deepbot-coord-exp-"));
  try {
    const { baseUrl } = await server.start();
    server.auth.provisionAccount("acc1@example.com", "acc1-pass-123");
    server.auth.provisionAccount("acc2@example.com", "acc2-pass-123");

    const devA = createTestDeviceIdentity("host-a", "Office Desktop");
    const devB = createTestDeviceIdentity("host-b", "Attacker Laptop");
    const attackerKeys = createTestDeviceIdentity("host-a", "Spoofed Office");

    // 1. Direct login without challenge is rejected.
    const noChRes = await jsonPost(baseUrl, "/api/v1/auth/login", publicIdentityPayload(devA, "acc1@example.com", "acc1-pass-123"));
    assert.equal(noChRes.status, 401);
    assert.equal(noChRes.data.code, "AUTH_CHALLENGE_REQUIRED");

    // Register real devA & devB legitimately.
    const chA1 = await requestChallenge(baseUrl, devA, "acc1@example.com", "acc1-pass-123", "login");
    assert.equal(chA1.status, 200);
    const sigA1 = signAuthTranscript(chA1.data as unknown as AuthChallengeTranscript, devA.signPrivKey);
    const loginA1 = await jsonPost(baseUrl, "/api/v1/auth/login", {
      ...publicIdentityPayload(devA, "acc1@example.com", "acc1-pass-123"),
      challengeId: String(chA1.data.challengeId),
      signature: sigA1,
    });
    assert.equal(loginA1.status, 200);
    const tokA1 = String(loginA1.data.deviceToken);

    const loginB = await authenticateDevice(baseUrl, "/api/v1/auth/login", devB, "acc1@example.com", "acc1-pass-123");
    assert.equal(loginB.status, 200);
    const tokB = String(loginB.data.deviceToken);

    // Replay of already-consumed (challengeId, signature) fails immediately.
    const replayConsumed = await jsonPost(baseUrl, "/api/v1/auth/login", {
      ...publicIdentityPayload(devA, "acc1@example.com", "acc1-pass-123"),
      challengeId: String(chA1.data.challengeId),
      signature: sigA1,
    });
    assert.equal(replayConsumed.status, 401);
    assert.equal(replayConsumed.data.code, "AUTH_CHALLENGE_REPLAYED");

    // Attacker reads host-a public fields from directory.
    const listRes = await jsonGet(baseUrl, "/api/v1/devices", tokB);
    assert.equal(listRes.status, 200);
    const leakedA = (listRes.data.devices as { hostId: string; deviceId: string; label: string; platform: string; signPubKey: string; boxPubKey: string; pubKeyFingerprint: string }[]).find((d) => d.hostId === "host-a")!;
    assert.ok(leakedA);

    // 2. Unauthorized boxPubKey substitution or deviceId tampering is blocked on BOTH /challenge and /login.
    const subBoxCh = await jsonPost(baseUrl, "/api/v1/auth/challenge", {
      email: "acc1@example.com",
      password: "acc1-pass-123",
      purpose: "login",
      hostId: leakedA.hostId,
      deviceId: leakedA.deviceId,
      label: leakedA.label,
      platform: leakedA.platform,
      signPubKey: leakedA.signPubKey,
      boxPubKey: attackerKeys.boxPubKey,
      pubKeyFingerprint: leakedA.pubKeyFingerprint,
    });
    assert.equal(subBoxCh.status, 403);
    assert.equal(subBoxCh.data.code, "DEVICE_KEY_MISMATCH");

    const swapDeviceIdCh = await jsonPost(baseUrl, "/api/v1/auth/challenge", {
      email: "acc1@example.com",
      password: "acc1-pass-123",
      purpose: "login",
      hostId: leakedA.hostId,
      deviceId: "dev-hijacked",
      label: leakedA.label,
      platform: leakedA.platform,
      signPubKey: leakedA.signPubKey,
      boxPubKey: leakedA.boxPubKey,
      pubKeyFingerprint: leakedA.pubKeyFingerprint,
    });
    assert.equal(swapDeviceIdCh.status, 403);
    assert.equal(swapDeviceIdCh.data.code, "DEVICE_IDENTITY_MISMATCH");

    // Even if attacker fetches a valid challenge for host-a's real keys, substituting boxPubKey on /login is rejected & burns challenge.
    const realChForSubTest = await requestChallenge(baseUrl, devA, "acc1@example.com", "acc1-pass-123", "login");
    assert.equal(realChForSubTest.status, 200);
    const badLoginSubBox = await jsonPost(baseUrl, "/api/v1/auth/login", {
      ...publicIdentityPayload(devA, "acc1@example.com", "acc1-pass-123"),
      boxPubKey: attackerKeys.boxPubKey,
      challengeId: String(realChForSubTest.data.challengeId),
      signature: signAuthTranscript(realChForSubTest.data as unknown as AuthChallengeTranscript, attackerKeys.signPrivKey),
    });
    assert.equal(badLoginSubBox.status, 403);
    assert.equal(badLoginSubBox.data.code, "DEVICE_KEY_MISMATCH");
    const dbRowAfterSub = server.db.sqlite.prepare("SELECT sign_pub_key, box_pub_key FROM devices WHERE host_id = 'host-a'").get() as { sign_pub_key: string; box_pub_key: string };
    assert.equal(dbRowAfterSub.sign_pub_key, devA.signPubKey);
    assert.equal(dbRowAfterSub.box_pub_key, devA.boxPubKey);

    // 3. Replaying host-a's exact public material with wrong private key fails DEVICE_PROOF_INVALID AND burns the challenge.
    const leakedChRes = await jsonPost(baseUrl, "/api/v1/auth/challenge", {
      email: "acc1@example.com",
      password: "acc1-pass-123",
      purpose: "login",
      hostId: leakedA.hostId,
      deviceId: leakedA.deviceId,
      label: leakedA.label,
      platform: leakedA.platform,
      signPubKey: leakedA.signPubKey,
      boxPubKey: leakedA.boxPubKey,
      pubKeyFingerprint: leakedA.pubKeyFingerprint,
    });
    assert.equal(leakedChRes.status, 200);
    const spoofedSig = signAuthTranscript(leakedChRes.data as unknown as AuthChallengeTranscript, attackerKeys.signPrivKey);
    const forgedProofRes = await jsonPost(baseUrl, "/api/v1/auth/login", {
      email: "acc1@example.com",
      password: "acc1-pass-123",
      hostId: leakedA.hostId,
      deviceId: leakedA.deviceId,
      label: leakedA.label,
      platform: leakedA.platform,
      signPubKey: leakedA.signPubKey,
      boxPubKey: leakedA.boxPubKey,
      pubKeyFingerprint: leakedA.pubKeyFingerprint,
      challengeId: String(leakedChRes.data.challengeId),
      signature: spoofedSig,
    });
    assert.equal(forgedProofRes.status, 401);
    assert.equal(forgedProofRes.data.code, "DEVICE_PROOF_INVALID");

    // Failed proof burned that challengeId so even real devA cannot reuse it.
    const retryBurned = await jsonPost(baseUrl, "/api/v1/auth/login", {
      ...publicIdentityPayload(devA, "acc1@example.com", "acc1-pass-123"),
      challengeId: String(leakedChRes.data.challengeId),
      signature: signAuthTranscript(leakedChRes.data as unknown as AuthChallengeTranscript, devA.signPrivKey),
    });
    assert.equal(retryBurned.status, 401);
    assert.equal(retryBurned.data.code, "AUTH_CHALLENGE_REPLAYED");

    // 4. Cross-host and bound-field tampering replays fail & burn challenge.
    const chB = await requestChallenge(baseUrl, devB, "acc1@example.com", "acc1-pass-123", "login");
    assert.equal(chB.status, 200);
    const crossHostAttempt = await jsonPost(baseUrl, "/api/v1/auth/login", {
      ...publicIdentityPayload(devA, "acc1@example.com", "acc1-pass-123"),
      challengeId: String(chB.data.challengeId),
      signature: signAuthTranscript(chB.data as unknown as AuthChallengeTranscript, devB.signPrivKey),
    });
    assert.equal(crossHostAttempt.status, 403);
    assert.equal(crossHostAttempt.data.code, "AUTH_CHALLENGE_MISMATCH");

    const freshUnreg = createTestDeviceIdentity("host-unreg", "Orig Label");
    const chUnreg = await requestChallenge(baseUrl, freshUnreg, "acc1@example.com", "acc1-pass-123", "login");
    assert.equal(chUnreg.status, 200);
    const tamperLabel = await jsonPost(baseUrl, "/api/v1/auth/login", {
      ...publicIdentityPayload({ ...freshUnreg, label: "Tampered Label" }, "acc1@example.com", "acc1-pass-123"),
      challengeId: String(chUnreg.data.challengeId),
      signature: signAuthTranscript(chUnreg.data as unknown as AuthChallengeTranscript, freshUnreg.signPrivKey),
    });
    assert.equal(tamperLabel.status, 403);
    assert.equal(tamperLabel.data.code, "AUTH_CHALLENGE_MISMATCH");

    // 5. Cross-account challenge replay fails AUTH_CHALLENGE_MISMATCH.
    const crossAccDev = createTestDeviceIdentity("host-cross-acc", "Cross Acc");
    const chAcc1 = await requestChallenge(baseUrl, crossAccDev, "acc1@example.com", "acc1-pass-123", "login");
    assert.equal(chAcc1.status, 200);
    const replayOnAcc2 = await jsonPost(baseUrl, "/api/v1/auth/login", {
      ...publicIdentityPayload(crossAccDev, "acc2@example.com", "acc2-pass-123"),
      challengeId: String(chAcc1.data.challengeId),
      signature: signAuthTranscript(chAcc1.data as unknown as AuthChallengeTranscript, crossAccDev.signPrivKey),
    });
    assert.equal(replayOnAcc2.status, 403);
    assert.equal(replayOnAcc2.data.code, "AUTH_CHALLENGE_MISMATCH");

    // 6. Challenge expiration via deterministic clock injection fails AUTH_CHALLENGE_EXPIRED.
    let nowMs = 1_700_000_000_000;
    const expDb = new CoordinatorDb(join(expDir, "exp.sqlite"));
    try {
      const expAuth = new AuthService(expDb, { singleAccount: true, challengeTtlMs: 1_000, now: () => nowMs });
      expAuth.provisionAccount("exp@example.com", "exp-pass-123");
      const expDev = createTestDeviceIdentity("host-exp", "Clock Host");
      const expCh = await expAuth.issueAuthChallenge({
        ...publicIdentityPayload(expDev, "exp@example.com", "exp-pass-123"),
        purpose: "login",
      });
      const expSig = signAuthTranscript(expCh, expDev.signPrivKey);
      nowMs += 1_500;
      await assert.rejects(
        () =>
          expAuth.loginDevice({
            ...publicIdentityPayload(expDev, "exp@example.com", "exp-pass-123"),
            challengeId: expCh.challengeId,
            signature: expSig,
          }),
        (err: unknown) => err instanceof CoordinatorError && err.status === 401 && err.code === "AUTH_CHALLENGE_EXPIRED",
      );
      // Even if clock rewinds, burned expired challenge cannot be reused.
      nowMs -= 1_000;
      await assert.rejects(
        () =>
          expAuth.loginDevice({
            ...publicIdentityPayload(expDev, "exp@example.com", "exp-pass-123"),
            challengeId: expCh.challengeId,
            signature: expSig,
          }),
        (err: unknown) => err instanceof CoordinatorError && err.status === 401 && err.code === "AUTH_CHALLENGE_REPLAYED",
      );
    } finally {
      expDb.close();
    }

    // 7. Legitimate relogin & recovery: host-a logs out, old token rejected, then relogs in with registered signPrivKey and updated label.
    const logoutA = await jsonPost(baseUrl, "/api/v1/auth/logout", {}, tokA1);
    assert.equal(logoutA.status, 200);
    const staleRes = await jsonGet(baseUrl, "/api/v1/devices", tokA1);
    assert.equal(staleRes.status, 401);
    assert.equal(staleRes.data.code, "TOKEN_REVOKED");

    const reloginA = await authenticateDevice(
      baseUrl,
      "/api/v1/auth/login",
      { ...devA, label: "Office Desktop Recovered" },
      "acc1@example.com",
      "acc1-pass-123",
    );
    assert.equal(reloginA.status, 200);
    const tokA2 = String(reloginA.data.deviceToken);
    const afterReloginDevices = await jsonGet(baseUrl, "/api/v1/devices", tokA2);
    assert.equal(afterReloginDevices.status, 200);
    const updatedA = (afterReloginDevices.data.devices as { hostId: string; label: string; signPubKey: string; boxPubKey: string }[]).find((d) => d.hostId === "host-a")!;
    assert.equal(updatedA.label, "Office Desktop Recovered");
    assert.equal(updatedA.signPubKey, devA.signPubKey);
    assert.equal(updatedA.boxPubKey, devA.boxPubKey);

    // 8. Device revocation purges pending challenges, rejects future challenge/relogin even with real signPrivKey, and new hostId recovery works.
    const pendingBeforeRevoke = await requestChallenge(baseUrl, { ...devA, label: "Office Desktop Recovered" }, "acc1@example.com", "acc1-pass-123", "login");
    assert.equal(pendingBeforeRevoke.status, 200);
    const pendingSig = signAuthTranscript(pendingBeforeRevoke.data as unknown as AuthChallengeTranscript, devA.signPrivKey);

    const revokeARes = await jsonPost(baseUrl, "/api/v1/devices/host-a/revoke", {}, tokB);
    assert.equal(revokeARes.status, 200);

    const usePendingAfterRevoke = await jsonPost(baseUrl, "/api/v1/auth/login", {
      ...publicIdentityPayload({ ...devA, label: "Office Desktop Recovered" }, "acc1@example.com", "acc1-pass-123"),
      challengeId: String(pendingBeforeRevoke.data.challengeId),
      signature: pendingSig,
    });
    assert.equal(usePendingAfterRevoke.status, 401);
    assert.equal(usePendingAfterRevoke.data.code, "AUTH_CHALLENGE_INVALID");

    const revokedReloginCh = await requestChallenge(baseUrl, devA, "acc1@example.com", "acc1-pass-123", "login");
    assert.equal(revokedReloginCh.status, 403);
    assert.equal(revokedReloginCh.data.code, "DEVICE_REVOKED");

    const devAReinstalled = createTestDeviceIdentity("host-a-reinstalled", "Reinstalled Desktop");
    const reinstallRes = await authenticateDevice(baseUrl, "/api/v1/auth/login", devAReinstalled, "acc1@example.com", "acc1-pass-123");
    assert.equal(reinstallRes.status, 200);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(expDir, { recursive: true, force: true });
  }
});

test("Android logs in as a device, uses both account relay lanes, and its registration survives logout", async () => {
  const server = new CoordinatorServer({ dbPath: ":memory:", singleAccount: false });
  const sockets: WebSocket[] = [];
  try {
    const { baseUrl } = await server.start();
    const password = "test-accounts-only", email = "devices@example.test";
    server.auth.provisionAccount(email, password);
    const phone = createTestDeviceIdentity("host-handset", "Phone", "android");
    const pc = createTestDeviceIdentity("host-desktop", "PC");
    assert.equal((await requestChallenge(baseUrl, phone, email, "wrong-password", "login")).status, 401);
    const login = async (device: TestDeviceIdentity) => {
      const res = await authenticateDevice(baseUrl, "/api/v1/auth/login", device, email, password);
      assert.equal(res.status, 200);
      return String(res.data.deviceToken);
    };
    const token = await login(phone);
    const pcToken = await login(pc);
    const control = await openWs(baseUrl, token, "control"); sockets.push(control);
    sockets.push(await openWs(baseUrl, token, "bulk"));
    const other = await openWs(baseUrl, pcToken, "control"); sockets.push(other);
    const directory = await jsonGet(baseUrl, "/api/v1/devices", pcToken);
    assert.ok((directory.data.devices as { platform: string; online: boolean }[]).some(d => d.platform === "android" && d.online));
    for (const [from, to, tx, rx] of [[phone, pc, control, other], [pc, phone, other, control]] as const) {
      const frame = waitForMessage(rx, m => typeof m === "object" && m !== null && "type" in m && m.type === "relay");
      tx.send(JSON.stringify({ type: "relay", fromHostId: from.hostId, toHostId: to.hostId, envelope: { opaque: true } }));
      assert.deepEqual(await frame, { type: "relay", fromHostId: from.hostId, toHostId: to.hostId, envelope: { opaque: true } });
    }
    const closed = new Promise<number>(resolve => control.addEventListener("close", e => resolve(e.code), { once: true }));
    const unused = await jsonPost(baseUrl, "/api/v1/ws-ticket", { lane: "control" }, token);
    assert.equal((await jsonPost(baseUrl, "/api/v1/auth/logout", {}, token)).status, 200);
    assert.equal(await closed, 4401);
    assert.throws(() => server.auth.consumeWsTicket(String(unused.data.ticket), "control"));
    assert.equal((await jsonPost(baseUrl, "/api/v1/ws-ticket", { lane: "control" }, token)).status, 401);
    const renewed = await login(phone);
    assert.equal((await jsonGet(baseUrl, "/api/v1/devices", renewed)).status, 200);
    assert.equal((await jsonPost(baseUrl, "/api/v1/devices/" + phone.hostId + "/revoke", {}, pcToken)).status, 200);
    assert.equal((await jsonPost(baseUrl, "/api/v1/ws-ticket", { lane: "control" }, renewed)).status, 401);
    assert.equal((await requestChallenge(baseUrl, phone, email, password, "login")).data.code, "DEVICE_REVOKED");
    assert.equal((await jsonPost(baseUrl, "/api/v1/mobile/authorize", {}, pcToken)).status, 404);
  } finally {
    for (const socket of sockets) socket.close();
    await server.close();
  }
});
