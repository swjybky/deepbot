#!/usr/bin/env node
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createNetServer, connect as netConnect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "../..");
const PACKAGE_SCRIPT = join(SCRIPT_DIR, "package.mjs");

function argValue(args, name) {
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function capture(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

function runAsync(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Command timed out: ${command} ${args.join(" ")}`));
    }, options.timeoutMs ?? 45_000);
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

function getFreePort() {
  return new Promise((resolvePromise, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate TCP port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePromise(port));
    });
  });
}

function createBarebonesBin(workDir) {
  const binDir = join(workDir, "bare-bin");
  mkdirSync(binDir, { recursive: true });
  const required = [
    "bash",
    "sh",
    "tar",
    "gzip",
    "mkdir",
    "cp",
    "mv",
    "ln",
    "chmod",
    "kill",
    "ps",
    "readlink",
    "rm",
    "date",
    "cat",
    "head",
    "tail",
    "sed",
    "grep",
    "tr",
    "sleep",
    "dirname",
    "basename",
    "pwd",
    "id",
    "ldd",
    "uname",
    "sha256sum",
    "nohup",
    "env",
    "printf",
    "touch",
    "wc",
    "cut",
    "sort",
    "uniq",
  ];
  for (const name of required) {
    let found = "";
    for (const candidate of [`/usr/bin/${name}`, `/bin/${name}`]) {
      if (existsSync(candidate)) {
        found = candidate;
        break;
      }
    }
    if (!found) {
      found = capture("which", [name]);
    }
    symlinkSync(found, join(binDir, name));
  }
  return binDir;
}

function makeBareEnv(bareBinDir, isoHome) {
  return {
    PATH: bareBinDir,
    HOME: isoHome,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "xterm-256color",
    TMPDIR: tmpdir(),
  };
}

function createDeviceIdentity(hostId, label) {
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
  const pubKeyFingerprint = createHash("sha256")
    .update(Buffer.from(signPubKey, "base64"))
    .digest("hex")
    .slice(0, 16);
  return {
    hostId,
    deviceId: `dev-${hostId}`,
    label,
    platform: "linux",
    signPubKey,
    signPrivKey: ed.privateKey,
    boxPubKey,
    pubKeyFingerprint,
  };
}

function buildAuthChallengeMessage(transcript) {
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

async function jsonPost(baseUrl, path, body, token) {
  const res = await fetch(new URL(path, baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function jsonGet(baseUrl, path, token) {
  const res = await fetch(new URL(path, baseUrl), {
    method: "GET",
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function popAuth(baseUrl, path, dev, email, password, inviteCode) {
  const purpose = path === "/api/v1/auth/register" ? "register" : "login";
  const basePayload = {
    email,
    password,
    ...(inviteCode ? { inviteCode } : {}),
    hostId: dev.hostId,
    deviceId: dev.deviceId,
    label: dev.label,
    platform: dev.platform,
    signPubKey: dev.signPubKey,
    boxPubKey: dev.boxPubKey,
    pubKeyFingerprint: dev.pubKeyFingerprint,
  };
  const ch = await jsonPost(baseUrl, "/api/v1/auth/challenge", { ...basePayload, purpose });
  assert.equal(ch.status, 200, JSON.stringify(ch));
  const signature = sign(
    null,
    buildAuthChallengeMessage(ch.data),
    createPrivateKey({ key: dev.signPrivKey, format: "der", type: "pkcs8" }),
  ).toString("base64");
  const auth = await jsonPost(baseUrl, path, {
    ...basePayload,
    challengeId: ch.data.challengeId,
    signature,
  });
  assert.equal(auth.status, 200, JSON.stringify(auth));
  return auth.data;
}

async function openWs(baseUrl, token, lane) {
  const ticketRes = await jsonPost(baseUrl, "/api/v1/ws-ticket", { lane }, token);
  assert.equal(ticketRes.status, 200, JSON.stringify(ticketRes));
  const wsUrl = new URL(`/ws/v1/${lane}?ticket=${encodeURIComponent(ticketRes.data.ticket)}`, baseUrl);
  wsUrl.protocol = "ws:";
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  await new Promise((resolvePromise, reject) => {
    ws.onopen = () => resolvePromise();
    ws.onerror = () => reject(new Error(`WebSocket open failed for ${lane}`));
  });
  return ws;
}

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMsg);
      reject(new Error("Timed out waiting for WebSocket message"));
    }, timeoutMs);
    const onMsg = (event) => {
      let val = event.data;
      if (typeof event.data === "string") {
        try {
          val = JSON.parse(event.data);
        } catch {}
      }
      if (predicate(val)) {
        clearTimeout(timer);
        ws.removeEventListener("message", onMsg);
        resolvePromise(val);
      }
    };
    ws.addEventListener("message", onMsg);
  });
}

function makeBulkFrame(header, payload) {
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

function startLocalReverseProxy(upstreamHost, upstreamPort) {
  const server = createHttpServer((req, res) => {
    const headers = { ...req.headers };
    headers["x-forwarded-proto"] = "https";
    headers["x-forwarded-for"] = "127.0.0.1";
    const proxyReq = httpRequest(
      {
        host: upstreamHost,
        port: upstreamPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(String(err));
    });
    req.pipe(proxyReq);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    const upstreamSocket = netConnect(upstreamPort, upstreamHost, () => {
      const rawHeaders = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        rawHeaders.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      rawHeaders.push("X-Forwarded-Proto: https");
      rawHeaders.push("X-Forwarded-For: 127.0.0.1");
      const reqHead = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${rawHeaders.join("\r\n")}\r\n\r\n`;
      upstreamSocket.write(reqHead);
      if (head.length > 0) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    upstreamSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstreamSocket.destroy());
  });

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Invalid proxy address"));
        return;
      }
      resolvePromise({
        server,
        proxyBaseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const releaseDir = resolve(argValue(args, "--release-dir") ?? join(REPO_ROOT, "dist/coordinator-release/0.1.0"));
  const outJsonPath = argValue(args, "--out-json") ? resolve(argValue(args, "--out-json")) : undefined;
  const nodeCacheDir = resolve(argValue(args, "--node-cache") ?? join(homedir(), ".cache/deepbot-coordinator-packager"));

  const workDir = mkdtempSync(join(tmpdir(), "deepbot-coord-verify-"));
  const bareBinDir = createBarebonesBin(workDir);
  const isoHome = join(workDir, "iso-home");
  const isoRoot = join(isoHome, "deepbot-coordinator");
  const isoRootProv = join(isoHome, "deepbot-coordinator-prov");
  mkdirSync(isoHome, { recursive: true });
  const bareEnv = makeBareEnv(bareBinDir, isoHome);

  const report = {
    verifiedAt: new Date().toISOString(),
    releaseDir,
    barebonesPath: bareBinDir,
    checks: {},
  };

  let primaryCoordctl = join(isoRoot, "bin/coordctl");
  let secondaryCoordctl = join(isoRootProv, "bin/coordctl");

  try {
    // Confirm barebones PATH truly lacks node/git/pnpm/curl/sqlite3.
    const missingToolsCheck = await runAsync("bash", ["-c", "for t in node git pnpm curl sqlite3 python3; do command -v $t && exit 1; done; exit 0"], {
      env: bareEnv,
    });
    assert.equal(missingToolsCheck.status, 0, "Barebones PATH leaked forbidden tools");

    // 1. Verify v0.1.0 artifacts, SHA256SUMS, hygiene, ELF headers, and arch-mismatch guard.
    const shaCheck = await runAsync("sha256sum", ["-c", "SHA256SUMS"], { cwd: releaseDir, env: bareEnv });
    assert.equal(shaCheck.status, 0, shaCheck.stderr);

    const manifest = JSON.parse(readFileSync(join(releaseDir, "build-manifest.json"), "utf8"));
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.artifacts.length, 2);

    const arm64Extract = join(workDir, "arm64-check");
    mkdirSync(arm64Extract, { recursive: true });
    execFileSync("tar", ["-xzf", join(releaseDir, "deepbot-coordinator-0.1.0-linux-arm64.tar.gz"), "-C", arm64Extract]);
    const arm64Folder = join(arm64Extract, "deepbot-coordinator-0.1.0-linux-arm64");
    const arm64Elf = capture("readelf", ["-h", join(arm64Folder, "release/runtime/bin/node")], {
      env: { ...process.env, LC_ALL: "C" },
    });
    assert(arm64Elf.includes("AArch64"), arm64Elf);
    const arm64Preflight = await runAsync("./deploy.sh", ["preflight"], { cwd: arm64Folder, env: bareEnv });
    assert.notEqual(arm64Preflight.status, 0);
    assert(arm64Preflight.stderr.includes("架构不匹配"), arm64Preflight.stderr);

    report.checks.artifactsAndHygiene = {
      status: "passed",
      sha256Verified: true,
      targets: manifest.artifacts.map((a) => ({
        target: a.target,
        file: a.file,
        sha256: a.sha256,
        sizeBytes: a.sizeBytes,
        minimumRequirements: a.compatibility.minimumRequirements,
        neededLibs: a.compatibility.neededLibs,
      })),
      crossArchPreflightRejected: true,
    };

    // 2. First install of 0.1.0 under barebones PATH.
    const port1 = await getFreePort();
    const upload010 = join(workDir, "upload-010");
    mkdirSync(upload010, { recursive: true });
    execFileSync("tar", ["-xzf", join(releaseDir, "deepbot-coordinator-0.1.0-linux-x64.tar.gz"), "-C", upload010]);
    const pkgDir010 = join(upload010, "deepbot-coordinator-0.1.0-linux-x64");
    const installRes = await runAsync("./deploy.sh", ["install", "--dir", isoRoot, "--host", "127.0.0.1", "--port", String(port1)], {
      cwd: pkgDir010,
      env: bareEnv,
    });
    assert.equal(installRes.status, 0, installRes.stderr + installRes.stdout);
    assert.equal(readlinkSync(join(isoRoot, "current")), "releases/0.1.0");
    assert.equal(statSync(join(isoRoot, "config/coordinator.env")).mode & 0o777, 0o600);

    const health010 = await runAsync(primaryCoordctl, ["health", "--expect-release", "0.1.0"], { env: bareEnv });
    assert.equal(health010.status, 0, health010.stderr);
    const health010Json = JSON.parse(health010.stdout);
    assert.equal(health010Json.health.releaseVersion, "0.1.0");

    report.checks.firstInstall = {
      status: "passed",
      version: "0.1.0",
      listen: `127.0.0.1:${port1}`,
      currentLink: readlinkSync(join(isoRoot, "current")),
      envMode: "0600",
      health: health010Json.health,
    };

    // 3. Account init: invite flow on primary + stdin provision flow on secondary.
    const inviteRes = await runAsync(primaryCoordctl, ["create-invite", "--email", "owner@example.com"], { env: bareEnv });
    assert.equal(inviteRes.status, 0, inviteRes.stderr);
    const inviteCode = JSON.parse(inviteRes.stdout).inviteCode;
    assert(inviteCode.startsWith("dbinv_"));

    const baseUrl1 = `http://127.0.0.1:${port1}`;
    const devA = createDeviceIdentity("host-a", "Workstation A");
    const devB = createDeviceIdentity("host-b", "Laptop B");
    const regA = await popAuth(baseUrl1, "/api/v1/auth/register", devA, "owner@example.com", "strong-owner-pass-123", inviteCode);
    const loginB = await popAuth(baseUrl1, "/api/v1/auth/login", devB, "owner@example.com", "strong-owner-pass-123");
    const tokenA = regA.deviceToken;
    const tokenB = loginB.deviceToken;

    const wsCtrlA1 = await openWs(baseUrl1, tokenA, "control");
    const wsCtrlB1 = await openWs(baseUrl1, tokenB, "control");

    const leaseReg = await jsonPost(
      baseUrl1,
      "/api/v1/leases/register",
      { bots: [{ botId: "bot-alpha", ownerEpoch: 1, migratable: true, placement: "active" }] },
      tokenA,
    );
    assert.equal(leaseReg.status, 200);
    assert.equal(leaseReg.data.results["bot-alpha"].status, "ACTIVE");

    const mig1 = "mig-010-1";
    const freeze1 = await jsonPost(
      baseUrl1,
      "/api/v1/migrations/freeze",
      {
        migrationId: mig1,
        botId: "bot-alpha",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
        inFlightCount: 0,
      },
      tokenA,
    );
    assert.equal(freeze1.status, 200);
    const commit1 = await jsonPost(
      baseUrl1,
      "/api/v1/migrations/commit",
      {
        migrationId: mig1,
        botId: "bot-alpha",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
      },
      tokenB,
    );
    assert.equal(commit1.status, 200);
    assert.equal(commit1.data.lease.ownerEpoch, 2);
    assert.equal(commit1.data.lease.homeHostId, "host-b");

    wsCtrlA1.close();
    wsCtrlB1.close();

    // Secondary instance: test provision --password-stdin + PoP login.
    const port2 = await getFreePort();
    const provInstall = await runAsync("./deploy.sh", ["install", "--dir", isoRootProv, "--host", "127.0.0.1", "--port", String(port2)], {
      cwd: pkgDir010,
      env: bareEnv,
    });
    assert.equal(provInstall.status, 0, provInstall.stderr);
    const provCmd = await runAsync(
      secondaryCoordctl,
      ["provision", "--email", "admin@example.com", "--password-stdin"],
      { env: bareEnv, input: "bastion-provision-pass-789\n" },
    );
    assert.equal(provCmd.status, 0, provCmd.stderr);
    const provLogin = await popAuth(
      `http://127.0.0.1:${port2}`,
      "/api/v1/auth/login",
      createDeviceIdentity("host-prov", "Prov Host"),
      "admin@example.com",
      "bastion-provision-pass-789",
    );
    assert(provLogin.deviceToken.startsWith("dbdev_"));
    const stopProv = await runAsync(secondaryCoordctl, ["stop"], { env: bareEnv });
    assert.equal(stopProv.status, 0, stopProv.stderr);

    report.checks.accountInitAndOwnership = {
      status: "passed",
      inviteFlowRegisteredHost: "host-a",
      provisionStdinVerified: true,
      cutoverResult: { botId: "bot-alpha", homeHostId: "host-b", ownerEpoch: 2 },
    };

    // 4. Reverse proxy mapping simulation (/health, /api/v1/*, /ws/v1/control, /ws/v1/bulk).
    const proxy = await startLocalReverseProxy("127.0.0.1", port1);
    try {
      const pHealth = await jsonGet(proxy.proxyBaseUrl, "/health");
      assert.equal(pHealth.status, 200);
      assert.equal(pHealth.data.releaseVersion, "0.1.0");

      const pLeases = await jsonGet(proxy.proxyBaseUrl, "/api/v1/leases", tokenB);
      assert.equal(pLeases.status, 200);
      assert.equal(pLeases.data.leases[0].homeHostId, "host-b");
      assert.equal(pLeases.data.leases[0].ownerEpoch, 2);

      const pCtrlA = await openWs(proxy.proxyBaseUrl, tokenA, "control");
      const pCtrlB = await openWs(proxy.proxyBaseUrl, tokenB, "control");
      const pBulkA = await openWs(proxy.proxyBaseUrl, tokenA, "bulk");
      const pBulkB = await openWs(proxy.proxyBaseUrl, tokenB, "bulk");

      const ctrlRecv = waitForWsMessage(pCtrlB, (msg) => msg && msg.type === "relay" && msg.envelope?.nonce === "proxy-ctrl-1");
      pCtrlA.send(JSON.stringify({ type: "relay", fromHostId: "host-a", toHostId: "host-b", envelope: { nonce: "proxy-ctrl-1" } }));
      const gotCtrl = await ctrlRecv;
      assert.equal(gotCtrl.fromHostId, "host-a");

      const bulkPayload = Buffer.from("proxied-bulk-binary-payload-0123456789", "utf8");
      const bulkRecv = waitForWsMessage(pBulkB, (msg) => msg instanceof ArrayBuffer && Buffer.from(msg).includes(bulkPayload));
      pBulkA.send(makeBulkFrame({ kind: "chunk", fromHostId: "host-a", toHostId: "host-b", streamId: "s1" }, bulkPayload));
      await bulkRecv;

      pCtrlA.close();
      pCtrlB.close();
      pBulkA.close();
      pBulkB.close();

      report.checks.reverseProxyConvention = {
        status: "passed",
        coveredPaths: ["/health", "/api/v1/leases", "/ws/v1/control", "/ws/v1/bulk"],
        note: "Verified HTTP + WebSocket Upgrade forwarding through local HTTP proxy; public TLS cert & DNS remain user-configured.",
      };
    } finally {
      await proxy.close();
    }

    // 5. Repeatable rebuild (0.1.1-verify) + upgrade preserving config, accounts, devices, and leases.
    const out011 = join(workDir, "rel-011");
    execFileSync(
      process.execPath,
      [PACKAGE_SCRIPT, "--version", "0.1.1-verify", "--targets", "linux-x64", "--out", out011, "--node-cache", nodeCacheDir],
      { cwd: REPO_ROOT, stdio: "pipe" },
    );
    const upload011 = join(workDir, "upload-011");
    mkdirSync(upload011, { recursive: true });
    execFileSync("tar", ["-xzf", join(out011, "deepbot-coordinator-0.1.1-verify-linux-x64.tar.gz"), "-C", upload011]);
    const pkgDir011 = join(upload011, "deepbot-coordinator-0.1.1-verify-linux-x64");

    const envBeforeUpgrade = readFileSync(join(isoRoot, "config/coordinator.env"), "utf8");
    const upgradeRes = await runAsync("./deploy.sh", ["upgrade", "--dir", isoRoot], { cwd: pkgDir011, env: bareEnv });
    assert.equal(upgradeRes.status, 0, upgradeRes.stderr + upgradeRes.stdout);
    assert.equal(readlinkSync(join(isoRoot, "current")), "releases/0.1.1-verify");
    assert.equal(readlinkSync(join(isoRoot, "previous")), "releases/0.1.0");
    assert.equal(readFileSync(join(isoRoot, "config/coordinator.env"), "utf8"), envBeforeUpgrade);

    const health011 = await runAsync(primaryCoordctl, ["health", "--expect-release", "0.1.1-verify"], { env: bareEnv });
    assert.equal(health011.status, 0, health011.stderr);

    const backupsDir = join(isoRoot, "backups");
    const shaVerifyBackup = await runAsync("bash", ["-c", "sha256sum -c *.sha256"], { cwd: backupsDir, env: bareEnv });
    assert.equal(shaVerifyBackup.status, 0, shaVerifyBackup.stderr);
    const verifyDbBackup = await runAsync("bash", ["-c", `"$1" verify-db --db "$2"/coordinator-pre-upgrade-*.sqlite`, "_", primaryCoordctl, backupsDir], {
      env: bareEnv,
    });
    assert.equal(verifyDbBackup.status, 0, verifyDbBackup.stderr);

    const postUpgradeLeases = await jsonGet(baseUrl1, "/api/v1/leases", tokenB);
    assert.equal(postUpgradeLeases.status, 200);
    assert.equal(postUpgradeLeases.data.devices.length, 2);
    assert.equal(postUpgradeLeases.data.leases[0].homeHostId, "host-b");
    assert.equal(postUpgradeLeases.data.leases[0].ownerEpoch, 2);

    report.checks.liveUpgrade = {
      status: "passed",
      fromVersion: "0.1.0",
      toVersion: "0.1.1-verify",
      currentLink: readlinkSync(join(isoRoot, "current")),
      previousLink: readlinkSync(join(isoRoot, "previous")),
      backupVerified: true,
      preservedDevices: postUpgradeLeases.data.devices.length,
      preservedLease: {
        botId: postUpgradeLeases.data.leases[0].botId,
        homeHostId: postUpgradeLeases.data.leases[0].homeHostId,
        ownerEpoch: postUpgradeLeases.data.leases[0].ownerEpoch,
      },
    };

    // 6. Advance DB to epoch 3, then simulate broken 0.1.2-broken upgrade -> automatic code rollback WITHOUT stale DB rollback.
    const wsCtrlA2 = await openWs(baseUrl1, tokenA, "control");
    const wsCtrlB2 = await openWs(baseUrl1, tokenB, "control");
    const mig2 = "mig-011-2";
    const freeze2 = await jsonPost(
      baseUrl1,
      "/api/v1/migrations/freeze",
      {
        migrationId: mig2,
        botId: "bot-alpha",
        fromHostId: "host-b",
        toHostId: "host-a",
        expectedEpoch: 2,
        inFlightCount: 0,
      },
      tokenB,
    );
    assert.equal(freeze2.status, 200, JSON.stringify(freeze2));
    const commit2 = await jsonPost(
      baseUrl1,
      "/api/v1/migrations/commit",
      {
        migrationId: mig2,
        botId: "bot-alpha",
        fromHostId: "host-b",
        toHostId: "host-a",
        expectedEpoch: 2,
      },
      tokenA,
    );
    assert.equal(commit2.status, 200, JSON.stringify(commit2));
    assert.equal(commit2.data.lease.ownerEpoch, 3);
    assert.equal(commit2.data.lease.homeHostId, "host-a");
    wsCtrlA2.close();
    wsCtrlB2.close();

    // Build deliberately broken 0.1.2-broken in isolated temp source dir.
    const brokenSrc = join(workDir, "broken-src");
    cpSync(join(REPO_ROOT, "packages/coordinator"), brokenSrc, {
      recursive: true,
      filter: (src) => !src.includes("node_modules"),
    });
    const brokenCliPath = join(brokenSrc, "src/cli.ts");
    const origCli = readFileSync(brokenCliPath, "utf8");
    const injectedCli = origCli.replace(
      'if (subcommand === "serve") {',
      'if (subcommand === "serve") { console.error("SIMULATED_BROKEN_RELEASE_EXIT"); process.exit(1);',
    );
    assert(injectedCli !== origCli, "Failed to inject simulated failure into temp cli.ts");
    writeFileSync(brokenCliPath, injectedCli);

    const out012 = join(workDir, "rel-012");
    execFileSync(
      process.execPath,
      [
        PACKAGE_SCRIPT,
        "--version",
        "0.1.2-broken",
        "--targets",
        "linux-x64",
        "--source-dir",
        brokenSrc,
        "--out",
        out012,
        "--node-cache",
        nodeCacheDir,
      ],
      { cwd: REPO_ROOT, stdio: "pipe" },
    );
    const upload012 = join(workDir, "upload-012");
    mkdirSync(upload012, { recursive: true });
    execFileSync("tar", ["-xzf", join(out012, "deepbot-coordinator-0.1.2-broken-linux-x64.tar.gz"), "-C", upload012]);
    const pkgDir012 = join(upload012, "deepbot-coordinator-0.1.2-broken-linux-x64");

    const brokenUpgradeRes = await runAsync("./deploy.sh", ["upgrade", "--dir", isoRoot], {
      cwd: pkgDir012,
      env: bareEnv,
    });
    assert.notEqual(brokenUpgradeRes.status, 0, "Broken upgrade unexpectedly exited 0");
    assert(brokenUpgradeRes.stderr.includes("严禁且不会自动回滚"), brokenUpgradeRes.stderr);
    assert.equal(readlinkSync(join(isoRoot, "current")), "releases/0.1.1-verify");

    const recoveredHealth = await runAsync(primaryCoordctl, ["health", "--expect-release", "0.1.1-verify"], { env: bareEnv });
    assert.equal(recoveredHealth.status, 0, recoveredHealth.stderr);

    const postBrokenLeases = await jsonGet(baseUrl1, "/api/v1/leases", tokenA);
    assert.equal(postBrokenLeases.status, 200);
    assert.equal(postBrokenLeases.data.leases[0].homeHostId, "host-a");
    assert.equal(postBrokenLeases.data.leases[0].ownerEpoch, 3);

    report.checks.upgradeFailureAutoRollback = {
      status: "passed",
      failedVersion: "0.1.2-broken",
      restoredVersion: "0.1.1-verify",
      authoritativeLeasePreservedAtEpoch3: true,
      leaseAfterAutoRollback: postBrokenLeases.data.leases[0],
    };

    // 7. Manual code rollback (0.1.1-verify -> 0.1.0) preserving epoch 3 DB.
    const rollbackRes = await runAsync(primaryCoordctl, ["rollback"], { env: bareEnv });
    assert.equal(rollbackRes.status, 0, rollbackRes.stderr);
    assert.equal(readlinkSync(join(isoRoot, "current")), "releases/0.1.0");
    const rolledHealth = await runAsync(primaryCoordctl, ["health", "--expect-release", "0.1.0"], { env: bareEnv });
    assert.equal(rolledHealth.status, 0, rolledHealth.stderr);

    const postManualRollbackLeases = await jsonGet(baseUrl1, "/api/v1/leases", tokenA);
    assert.equal(postManualRollbackLeases.status, 200);
    assert.equal(postManualRollbackLeases.data.leases[0].homeHostId, "host-a");
    assert.equal(postManualRollbackLeases.data.leases[0].ownerEpoch, 3);

    report.checks.manualRollback = {
      status: "passed",
      rolledBackTo: "0.1.0",
      authoritativeLeasePreservedAtEpoch3: true,
    };

    // 8. Systemd template rendering + clean stop.
    const userUnit = await runAsync(primaryCoordctl, ["render-systemd", "--mode", "user"], { env: bareEnv });
    assert.equal(userUnit.status, 0, userUnit.stderr);
    assert(userUnit.stdout.includes(`EnvironmentFile=${isoRoot}/config/coordinator.env`));
    assert(userUnit.stdout.includes(`ExecStart=${isoRoot}/bin/coordctl exec-serve`));

    const sysUnit = await runAsync(primaryCoordctl, ["render-systemd", "--mode", "system", "--user", "deepbot", "--group", "deepbot"], {
      env: bareEnv,
    });
    assert.equal(sysUnit.status, 0, sysUnit.stderr);
    assert(sysUnit.stdout.includes("User=deepbot"));
    assert(sysUnit.stdout.includes("ProtectSystem=strict"));
    assert(sysUnit.stdout.includes(`ReadWritePaths=${isoRoot}/data`));

    const stopPrimary = await runAsync(primaryCoordctl, ["stop"], { env: bareEnv });
    assert.equal(stopPrimary.status, 0, stopPrimary.stderr);
    assert(!existsSync(join(isoRoot, "run/coordinator.pid")));

    report.checks.systemdRenderAndStop = {
      status: "passed",
      userUnitRendered: true,
      systemUnitRendered: true,
      gracefulStopVerified: true,
    };

    if (outJsonPath) {
      mkdirSync(dirname(outJsonPath), { recursive: true });
      writeFileSync(outJsonPath, JSON.stringify(report, null, 2) + "\n");
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await runAsync(primaryCoordctl, ["stop", "--force"], { env: bareEnv }).catch(() => {});
    await runAsync(secondaryCoordctl, ["stop", "--force"], { env: bareEnv }).catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
