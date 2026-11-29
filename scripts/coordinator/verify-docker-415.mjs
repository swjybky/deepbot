#!/usr/bin/env node
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "../..");
const PACKAGE_DOCKER_SCRIPT = join(SCRIPT_DIR, "package-docker.mjs");

const VM_ASSETS = [
  {
    name: "linux-image-unsigned-4.15.0-142-generic_4.15.0-142.146~16.04.1_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/l/linux-hwe/linux-image-unsigned-4.15.0-142-generic_4.15.0-142.146~16.04.1_amd64.deb",
    kind: "kernel",
  },
  {
    name: "linux-modules-4.15.0-142-generic_4.15.0-142.146~16.04.1_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/l/linux-hwe/linux-modules-4.15.0-142-generic_4.15.0-142.146~16.04.1_amd64.deb",
    kind: "deb",
  },
  {
    name: "iptables_1.6.0-2ubuntu3_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/i/iptables/iptables_1.6.0-2ubuntu3_amd64.deb",
    kind: "deb",
  },
  {
    name: "libxtables11_1.6.0-2ubuntu3_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/i/iptables/libxtables11_1.6.0-2ubuntu3_amd64.deb",
    kind: "deb",
  },
  {
    name: "libnfnetlink0_1.0.1-2_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/libn/libnfnetlink/libnfnetlink0_1.0.1-2_amd64.deb",
    kind: "deb",
  },
  {
    name: "iproute2_4.3.0-1ubuntu3.16.04.5_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/i/iproute2/iproute2_4.3.0-1ubuntu3.16.04.5_amd64.deb",
    kind: "deb",
  },
  {
    name: "libmnl0_1.0.3-5_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/libm/libmnl/libmnl0_1.0.3-5_amd64.deb",
    kind: "deb",
  },
  {
    name: "libdb5.3_5.3.28-11ubuntu0.2_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/d/db5.3/libdb5.3_5.3.28-11ubuntu0.2_amd64.deb",
    kind: "deb",
  },
  {
    name: "kmod_22-1ubuntu5.2_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/k/kmod/kmod_22-1ubuntu5.2_amd64.deb",
    kind: "deb",
  },
  {
    name: "libkmod2_22-1ubuntu5.2_amd64.deb",
    url: "http://archive.ubuntu.com/ubuntu/pool/main/k/kmod/libkmod2_22-1ubuntu5.2_amd64.deb",
    kind: "deb",
  },
  {
    name: "docker-26.0.1.tgz",
    url: "https://download.docker.com/linux/static/stable/x86_64/docker-26.0.1.tgz",
    fallbackUrl: "https://mirrors.aliyun.com/docker-ce/linux/static/stable/x86_64/docker-26.0.1.tgz",
    kind: "docker-tgz",
  },
];

const UBUNTU_1604_LAYERS = [
  { name: "ubuntu-1604-layer0.tar.gz", digest: "sha256:58690f9b18fca6469a14da4e212c96849469f9b1be6661d2342a4bf01774aa50" },
  { name: "ubuntu-1604-layer1.tar.gz", digest: "sha256:b51569e7c50720acf6860327847fe342a1afbe148d24c529fb81df105e3eed01" },
  { name: "ubuntu-1604-layer2.tar.gz", digest: "sha256:da8ef40b9ecabc2679fe2419957220c0272a965c5cf7e0269fa1aeeb8c56f2e1" },
  { name: "ubuntu-1604-layer3.tar.gz", digest: "sha256:fb15d46c38dcd1ea0b1990006c3366ecd10c79d374f341687eb2cb23a2c8672e" },
];

function argValue(args, name) {
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: "inherit", ...options });
}

function capture(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

function sha256FileSync(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function downloadWithFallback(url, destPath, fallbackUrl, headers = []) {
  const tmpPath = `${destPath}.tmp.${process.pid}`;
  const curlBase = ["--fail", "--location", "--silent", "--show-error", "--retry", "4", "--retry-delay", "2"];
  for (const h of headers) {
    curlBase.push("-H", h);
  }
  try {
    execFileSync("curl", [...curlBase, "--http1.1", "--output", tmpPath, url], { stdio: "inherit" });
  } catch (err) {
    if (!fallbackUrl) {
      rmSync(tmpPath, { force: true });
      throw err;
    }
    execFileSync("curl", [...curlBase, "--output", tmpPath, fallbackUrl], { stdio: "inherit" });
  }
  execFileSync("mv", ["-f", tmpPath, destPath]);
}

function ensureVmAssets(cacheDir) {
  const vmCache = join(cacheDir, "vm-415");
  mkdirSync(vmCache, { recursive: true });

  for (const asset of VM_ASSETS) {
    const dest = join(vmCache, asset.name);
    if (!existsSync(dest)) {
      downloadWithFallback(asset.url, dest, asset.fallbackUrl);
    }
  }

  let token = "";
  const missingLayers = UBUNTU_1604_LAYERS.filter((layer) => !existsSync(join(vmCache, layer.name)));
  if (missingLayers.length > 0) {
    const tokenOut = capture("curl", [
      "--fail",
      "--silent",
      "--show-error",
      "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/ubuntu:pull",
    ]);
    token = JSON.parse(tokenOut).token;
    for (const layer of missingLayers) {
      const dest = join(vmCache, layer.name);
      downloadWithFallback(
        `https://registry-1.docker.io/v2/library/ubuntu/blobs/${layer.digest}`,
        dest,
        undefined,
        [`Authorization: Bearer ${token}`],
      );
      const actual = `sha256:${sha256FileSync(dest)}`;
      assert.equal(actual, layer.digest, `Ubuntu 16.04 layer digest mismatch for ${layer.name}`);
    }
  }

  return vmCache;
}

function buildGuestClientChecksSource() {
  return `import { strict as assert } from "node:assert";
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";

const STATE_FILE = "/test-harness/state.json";
const RESULTS_DIR = "/test-harness/results";
mkdirSync(RESULTS_DIR, { recursive: true });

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
    deviceId: "dev-" + hostId,
    label,
    platform: "linux",
    signPubKey,
    signPrivKeyPemOrB64: ed.privateKey.toString("base64"),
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
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function jsonGet(baseUrl, path, token) {
  const res = await fetch(new URL(path, baseUrl), {
    method: "GET",
    headers: token ? { authorization: "Bearer " + token } : {},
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
    createPrivateKey({ key: Buffer.from(dev.signPrivKeyPemOrB64, "base64"), format: "der", type: "pkcs8" }),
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
  const wsUrl = new URL("/ws/v1/" + lane + "?ticket=" + encodeURIComponent(ticketRes.data.ticket), baseUrl);
  wsUrl.protocol = "ws:";
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  await new Promise((resolvePromise, reject) => {
    ws.onopen = () => resolvePromise();
    ws.onerror = () => reject(new Error("WebSocket open failed for " + lane));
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
      { host: upstreamHost, port: upstreamPort, method: req.method, path: req.url, headers },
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
        rawHeaders.push(req.rawHeaders[i] + ": " + req.rawHeaders[i + 1]);
      }
      rawHeaders.push("X-Forwarded-Proto: https");
      rawHeaders.push("X-Forwarded-For: 127.0.0.1");
      upstreamSocket.write(req.method + " " + req.url + " HTTP/" + req.httpVersion + "\\r\\n" + rawHeaders.join("\\r\\n") + "\\r\\n\\r\\n");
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
      assert(addr && typeof addr !== "string");
      resolvePromise({
        proxyBaseUrl: "http://127.0.0.1:" + addr.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const cmd = process.argv[2];
const args = process.argv.slice(3);

if (cmd === "phase1") {
  const [baseUrl1, inviteCode, baseUrl2] = args;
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
    { migrationId: mig1, botId: "bot-alpha", fromHostId: "host-a", toHostId: "host-b", expectedEpoch: 1, inFlightCount: 0 },
    tokenA,
  );
  assert.equal(freeze1.status, 200);
  const commit1 = await jsonPost(
    baseUrl1,
    "/api/v1/migrations/commit",
    { migrationId: mig1, botId: "bot-alpha", fromHostId: "host-a", toHostId: "host-b", expectedEpoch: 1 },
    tokenB,
  );
  assert.equal(commit1.status, 200);
  assert.equal(commit1.data.lease.ownerEpoch, 2);
  assert.equal(commit1.data.lease.homeHostId, "host-b");
  wsCtrlA1.close();
  wsCtrlB1.close();

  const provLogin = await popAuth(
    baseUrl2,
    "/api/v1/auth/login",
    createDeviceIdentity("host-prov", "Prov Host"),
    "admin@example.com",
    "bastion-provision-pass-789",
  );
  assert(provLogin.deviceToken.startsWith("dbdev_"));

  const proxy = await startLocalReverseProxy("127.0.0.1", Number(new URL(baseUrl1).port));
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

    const ctrlRecv = waitForWsMessage(pCtrlB, (msg) => msg && msg.type === "relay" && msg.envelope?.nonce === "docker-415-ctrl");
    pCtrlA.send(JSON.stringify({ type: "relay", fromHostId: "host-a", toHostId: "host-b", envelope: { nonce: "docker-415-ctrl" } }));
    const gotCtrl = await ctrlRecv;
    assert.equal(gotCtrl.fromHostId, "host-a");

    const bulkPayload = Buffer.from("docker-415-bulk-payload-0123456789", "utf8");
    const bulkRecv = waitForWsMessage(pBulkB, (msg) => msg instanceof ArrayBuffer && Buffer.from(msg).includes(bulkPayload));
    pBulkA.send(makeBulkFrame({ kind: "chunk", fromHostId: "host-a", toHostId: "host-b", streamId: "s1" }, bulkPayload));
    await bulkRecv;

    pCtrlA.close();
    pCtrlB.close();
    pBulkA.close();
    pBulkB.close();
  } finally {
    await proxy.close();
  }

  writeFileSync(STATE_FILE, JSON.stringify({ baseUrl1, tokenA, tokenB }, null, 2));
  writeFileSync(
    RESULTS_DIR + "/phase1.json",
    JSON.stringify({
      accountInitAndOwnership: {
        status: "passed",
        inviteFlowRegisteredHost: "host-a",
        provisionStdinVerified: true,
        cutoverResult: { botId: "bot-alpha", homeHostId: "host-b", ownerEpoch: 2 },
      },
      reverseProxyConvention: {
        status: "passed",
        coveredPaths: ["/health", "/api/v1/leases", "/ws/v1/control", "/ws/v1/bulk"],
        note: "Verified HTTP + WebSocket Upgrade through local HTTP proxy inside 4.15 VM; public TLS cert remains user-configured.",
      },
    }),
  );
} else if (cmd === "phase2-post-upgrade") {
  const { baseUrl1, tokenA, tokenB } = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  const postUpgradeLeases = await jsonGet(baseUrl1, "/api/v1/leases", tokenB);
  assert.equal(postUpgradeLeases.status, 200);
  assert.equal(postUpgradeLeases.data.devices.length, 2);
  assert.equal(postUpgradeLeases.data.leases[0].homeHostId, "host-b");
  assert.equal(postUpgradeLeases.data.leases[0].ownerEpoch, 2);

  // Advance authoritative DB to epoch 3 before testing broken upgrade rollback.
  const wsCtrlA2 = await openWs(baseUrl1, tokenA, "control");
  const wsCtrlB2 = await openWs(baseUrl1, tokenB, "control");
  const mig2 = "mig-011-2";
  const freeze2 = await jsonPost(
    baseUrl1,
    "/api/v1/migrations/freeze",
    { migrationId: mig2, botId: "bot-alpha", fromHostId: "host-b", toHostId: "host-a", expectedEpoch: 2, inFlightCount: 0 },
    tokenB,
  );
  assert.equal(freeze2.status, 200, JSON.stringify(freeze2));
  const commit2 = await jsonPost(
    baseUrl1,
    "/api/v1/migrations/commit",
    { migrationId: mig2, botId: "bot-alpha", fromHostId: "host-b", toHostId: "host-a", expectedEpoch: 2 },
    tokenA,
  );
  assert.equal(commit2.status, 200, JSON.stringify(commit2));
  assert.equal(commit2.data.lease.ownerEpoch, 3);
  assert.equal(commit2.data.lease.homeHostId, "host-a");
  wsCtrlA2.close();
  wsCtrlB2.close();

  writeFileSync(
    RESULTS_DIR + "/phase2.json",
    JSON.stringify({
      preservedDevices: postUpgradeLeases.data.devices.length,
      preservedLeaseAtUpgrade: postUpgradeLeases.data.leases[0],
      advancedLeaseEpoch3: commit2.data.lease,
    }),
  );
} else if (cmd === "phase3-check-epoch3") {
  const outName = args[0];
  const { baseUrl1, tokenA } = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  const res = await jsonGet(baseUrl1, "/api/v1/leases", tokenA);
  assert.equal(res.status, 200);
  assert.equal(res.data.leases[0].homeHostId, "host-a");
  assert.equal(res.data.leases[0].ownerEpoch, 3);
  writeFileSync(RESULTS_DIR + "/" + outName + ".json", JSON.stringify({ lease: res.data.leases[0] }));
} else if (cmd === "phase4-lan") {
  const [lanUrl, loopbackUrl] = args;
  const okRes = await jsonGet(lanUrl, "/health");
  assert.equal(okRes.status, 200);
  assert.equal(okRes.data.ok, true);
  assert.equal(okRes.data.releaseVersion, "0.1.0");
  let loopbackBlocked = false;
  try {
    await fetch(new URL("/health", loopbackUrl), { signal: AbortSignal.timeout(1500) });
  } catch {
    loopbackBlocked = true;
  }
  assert.equal(loopbackBlocked, true, "Loopback unexpectedly reached LAN-bound container port");
  writeFileSync(
    RESULTS_DIR + "/phase4.json",
    JSON.stringify({
      status: "passed",
      lanUrl,
      lanHealth: okRes.data,
      loopbackRejected: true,
    }),
  );
} else if (cmd === "assemble-report") {
  const hostInfo = JSON.parse(readFileSync(RESULTS_DIR + "/host-info.json", "utf8"));
  const p1 = JSON.parse(readFileSync(RESULTS_DIR + "/phase1.json", "utf8"));
  const p2 = JSON.parse(readFileSync(RESULTS_DIR + "/phase2.json", "utf8"));
  const p3auto = JSON.parse(readFileSync(RESULTS_DIR + "/phase3-auto.json", "utf8"));
  const p3manual = JSON.parse(readFileSync(RESULTS_DIR + "/phase3-manual.json", "utf8"));
  const p4 = JSON.parse(readFileSync(RESULTS_DIR + "/phase4.json", "utf8"));
  const shellChecks = JSON.parse(readFileSync(RESULTS_DIR + "/shell-checks.json", "utf8"));

  const report = {
    verifiedAt: new Date().toISOString(),
    guestEnvironment: hostInfo,
    checks: {
      nativePreflightRejectedOnGlibc223: shellChecks.nativePreflightRejectedOnGlibc223,
      dockerFirstInstall: shellChecks.dockerFirstInstall,
      accountInitAndOwnership: {
        ...p1.accountInitAndOwnership,
        secretAbsentFromDockerInspect: shellChecks.secretAbsentFromDockerInspect,
      },
      reverseProxyConvention: p1.reverseProxyConvention,
      liveUpgrade: {
        status: "passed",
        fromVersion: "0.1.0",
        toVersion: "0.1.1-verify",
        currentLink: shellChecks.upgradeCurrentLink,
        previousLink: shellChecks.upgradePreviousLink,
        backupVerified: true,
        preservedDevices: p2.preservedDevices,
        preservedLease: p2.preservedLeaseAtUpgrade,
      },
      upgradeFailureAutoRollback: {
        status: "passed",
        failedVersion: "0.1.2-broken",
        restoredVersion: "0.1.1-verify",
        currentLink: shellChecks.autoRollbackCurrentLink,
        previousLink: shellChecks.autoRollbackPreviousLink,
        authoritativeLeasePreservedAtEpoch3: true,
        leaseAfterAutoRollback: p3auto.lease,
      },
      manualRollback: {
        status: "passed",
        rolledBackTo: "0.1.0",
        currentLink: shellChecks.manualRollbackCurrentLink,
        authoritativeLeasePreservedAtEpoch3: true,
        leaseAfterManualRollback: p3manual.lease,
      },
      crossHostLanBindAndStop: {
        ...p4,
        cleanlyStopped: shellChecks.cleanlyStopped,
      },
    },
  };
  const jsonText = JSON.stringify(report, null, 2);
  writeFileSync("/test-harness/final-report.json", jsonText + "\\n");
  console.log("===VERIFY_DOCKER_415_JSON_BEGIN===");
  console.log(jsonText);
  console.log("===VERIFY_DOCKER_415_JSON_END===");
} else {
  throw new Error("Unknown command: " + cmd);
}
`;
}

function buildVerifyInitScript() {
  return `#!/bin/bash
set -euo pipefail

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export HOME=/root
export LANG=C.UTF-8
export LC_ALL=C.UTF-8

mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev 2>/dev/null || true
mkdir -p /dev/pts /dev/shm /dev/mqueue /run /tmp /sys/fs/cgroup
mount -t devpts devpts /dev/pts -o gid=5,mode=620 || mount -t devpts devpts /dev/pts
mount -t tmpfs -o mode=1777 tmpfs /dev/shm
mount -t tmpfs -o mode=1777 tmpfs /tmp
mount -t tmpfs tmpfs /run
ln -sfn /proc/self/fd /dev/fd
ln -sfn /proc/self/fd/0 /dev/stdin
ln -sfn /proc/self/fd/1 /dev/stdout
ln -sfn /proc/self/fd/2 /dev/stderr

poweroff_vm() {
  sync || true
  echo 1 > /proc/sys/kernel/sysrq 2>/dev/null || true
  echo o > /proc/sysrq-trigger 2>/dev/null || true
  sleep 2
}

on_error() {
  local rc=$?
  echo "===VERIFY_DOCKER_415_FAILED=== (exit=$rc, line=\${1:-unknown})"
  echo "--- /tmp/containerd.log ---"
  tail -n 40 /tmp/containerd.log 2>/dev/null || true
  echo "--- /tmp/dockerd.log ---"
  tail -n 60 /tmp/dockerd.log 2>/dev/null || true
  dmesg | tail -n 20 2>/dev/null || true
  poweroff_vm
  exit "$rc"
}
trap 'on_error $LINENO' ERR

mount -t tmpfs cgroup_root /sys/fs/cgroup
for sub in cpu,cpuacct memory blkio devices freezer net_cls,net_prio pids cpuset perf_event; do
  mkdir -p "/sys/fs/cgroup/$sub"
  mount -t cgroup -o "$sub" cgroup "/sys/fs/cgroup/$sub" || true
done

for mod in virtio-rng dummy overlay br_netfilter bridge veth nf_nat nf_nat_ipv4 nf_conntrack nf_conntrack_ipv4 iptable_filter iptable_mangle iptable_nat ipt_MASQUERADE nf_nat_masquerade_ipv4 xt_addrtype xt_conntrack xt_nat xt_tcpudp; do
  modprobe "$mod" 2>/dev/null || true
done

echo 1 > /proc/sys/net/ipv4/ip_forward
echo 1 > /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || true

ip link set lo up
ip addr add 127.0.0.1/8 dev lo 2>/dev/null || true
ip link add dummy0 type dummy 2>/dev/null || true
ip addr add 10.200.0.10/24 dev dummy0
ip link set dummy0 up

mkdir -p /etc/docker /run/containerd
cat > /etc/docker/daemon.json <<'EOF'
{
  "exec-opts": ["native.cgroupdriver=cgroupfs"],
  "storage-driver": "overlay2"
}
EOF

containerd >/tmp/containerd.log 2>&1 &
sleep 1
dockerd --containerd=/run/containerd/containerd.sock >/tmp/dockerd.log 2>&1 &

docker_ready=0
for i in $(seq 1 80); do
  if docker info >/dev/null 2>&1; then
    docker_ready=1
    break
  fi
  sleep 0.5
done
if [[ "$docker_ready" -ne 1 ]]; then
  echo "dockerd failed to start" >&2
  echo "--- lsmod ---" >&2
  cat /proc/modules >&2 || true
  echo "--- /tmp/containerd.log ---" >&2
  cat /tmp/containerd.log >&2 || true
  echo "--- /tmp/dockerd.log ---" >&2
  cat /tmp/dockerd.log >&2 || true
  false
fi

KERNEL_REL="$(uname -r)"
UNAME_M="$(uname -m)"
HOST_GLIBC="$(LC_ALL=C ldd --version 2>&1 | sed -n '1{s/.*[^0-9]\\([0-9][0-9]*\\.[0-9][0-9]*\\)[^0-9]*$/\\1/p;q;}')"
DOCKER_VER="$(docker version --format '{{.Server.Version}}')"
DOCKER_API="$(docker version --format '{{.Server.APIVersion}}')"
RUNC_VER="$(runc --version | sed -n '1{p;q;}')"
CONTAINERD_VER="$(containerd --version)"
SEC_OPTS="$(docker info --format '{{json .SecurityOptions}}')"

echo "[vm] kernel=$KERNEL_REL arch=$UNAME_M hostGlibc=$HOST_GLIBC docker=$DOCKER_VER api=$DOCKER_API secOpts=$SEC_OPTS"
[[ "$SEC_OPTS" == *seccomp* ]]

# 1. Confirm native tarball preflight rejects glibc 2.23 on this exact host.
mkdir -p /tmp/native-check
tar -xzf /root/upload/native/deepbot-coordinator-0.1.0-linux-x64.tar.gz -C /tmp/native-check
NATIVE_PREFLIGHT_RC=0
NATIVE_PREFLIGHT_OUT="$(cd /tmp/native-check/deepbot-coordinator-0.1.0-linux-x64 && ./deploy.sh preflight 2>&1)" || NATIVE_PREFLIGHT_RC=$?
echo "[vm] native preflight rc=$NATIVE_PREFLIGHT_RC: $NATIVE_PREFLIGHT_OUT"
if [[ "$NATIVE_PREFLIGHT_RC" -eq 0 ]]; then
  echo "Expected native preflight to fail on glibc $HOST_GLIBC" >&2
  exit 1
fi
[[ "$NATIVE_PREFLIGHT_OUT" == *"glibc 版本过低：当前为 2.23"* ]]

# 2. Offline Docker first install (0.1.0) + container security inspection.
mkdir -p /tmp/u010
cp /root/upload/0.1.0/* /tmp/u010/
(cd /tmp/u010 && sha256sum -c SHA256SUMS --ignore-missing)
tar -xzf /tmp/u010/deepbot-coordinator-0.1.0-docker-linux-amd64.tar.gz -C /tmp/u010
(cd /tmp/u010/deepbot-coordinator-0.1.0-docker-linux-amd64 && ./deploy-docker.sh install --dir /opt/deepbot-coordinator --host 127.0.0.1 --port 8787)

/opt/deepbot-coordinator/bin/coordctl health --expect-release 0.1.0
/opt/deepbot-coordinator/bin/coordctl status

INSPECT_USER="$(docker inspect --format '{{.Config.User}}' deepbot-coordinator)"
INSPECT_RO="$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' deepbot-coordinator)"
INSPECT_CAPDROP="$(docker inspect --format '{{json .HostConfig.CapDrop}}' deepbot-coordinator)"
INSPECT_SECOPT="$(docker inspect --format '{{json .HostConfig.SecurityOpt}}' deepbot-coordinator)"
INSPECT_ENV="$(docker inspect --format '{{json .Config.Env}}' deepbot-coordinator)"
[[ "$INSPECT_USER" == "10001:10001" ]]
[[ "$INSPECT_RO" == "true" ]]
[[ "$INSPECT_CAPDROP" == *'"ALL"'* ]]
[[ "$INSPECT_SECOPT" == *'no-new-privileges:true'* ]]
if [[ "$INSPECT_SECOPT" == *'seccomp=unconfined'* ]]; then
  echo "Unexpected seccomp=unconfined!" >&2
  exit 1
fi
ENV_MODE="$(stat -c '%a' /opt/deepbot-coordinator/config/coordinator.env)"
[[ "$ENV_MODE" == "600" ]]

# 3. Invite + secondary provision --password-stdin + reverse proxy check.
INVITE_JSON="$(/opt/deepbot-coordinator/bin/coordctl create-invite --email owner@example.com)"
INVITE_CODE="$(printf '%s' "$INVITE_JSON" | sed -n 's/.*"inviteCode"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')"
[[ "$INVITE_CODE" == dbinv_* ]]

(cd /tmp/u010/deepbot-coordinator-0.1.0-docker-linux-amd64 && ./deploy-docker.sh install --dir /opt/deepbot-coordinator-prov --host 127.0.0.1 --port 8788 --name deepbot-coordinator-prov)
printf '%s\\n' 'bastion-provision-pass-789' | /opt/deepbot-coordinator-prov/bin/coordctl provision --email admin@example.com --password-stdin
PROV_INSPECT="$(docker inspect deepbot-coordinator-prov)"
if printf '%s' "$PROV_INSPECT" | grep -q 'bastion-provision-pass-789'; then
  echo "Password leaked into docker inspect!" >&2
  exit 1
fi

run_harness() {
  docker run --rm --pull=never --network host \
    --user 0:0 \
    -v /test-harness:/test-harness:rw \
    --entrypoint /opt/deepbot-coordinator/runtime/bin/node \
    deepbot-coordinator:0.1.0 /test-harness/guest-client-checks.mjs "$@"
}

run_harness phase1 "http://127.0.0.1:8787" "$INVITE_CODE" "http://127.0.0.1:8788"
/opt/deepbot-coordinator-prov/bin/coordctl stop
docker rm -f deepbot-coordinator-prov >/dev/null

# 4. Live upgrade 0.1.0 -> 0.1.1-verify.
mkdir -p /tmp/u011
cp /root/upload/0.1.1-verify/* /tmp/u011/
(cd /tmp/u011 && sha256sum -c SHA256SUMS --ignore-missing)
tar -xzf /tmp/u011/deepbot-coordinator-0.1.1-verify-docker-linux-amd64.tar.gz -C /tmp/u011
ENV_BEFORE="$(cat /opt/deepbot-coordinator/config/coordinator.env)"
(cd /tmp/u011/deepbot-coordinator-0.1.1-verify-docker-linux-amd64 && ./deploy-docker.sh upgrade --dir /opt/deepbot-coordinator)
ENV_AFTER="$(cat /opt/deepbot-coordinator/config/coordinator.env)"
[[ "$ENV_BEFORE" == "$ENV_AFTER" ]]
UPGRADE_CUR="$(readlink /opt/deepbot-coordinator/current)"
UPGRADE_PREV="$(readlink /opt/deepbot-coordinator/previous)"
[[ "$UPGRADE_CUR" == "releases/0.1.1-verify" ]]
[[ "$UPGRADE_PREV" == "releases/0.1.0" ]]
(cd /opt/deepbot-coordinator/backups && sha256sum -c *.sha256)
for b in /opt/deepbot-coordinator/backups/coordinator-pre-upgrade-*.sqlite; do
  /opt/deepbot-coordinator/bin/coordctl verify-db --db "$b"
done
/opt/deepbot-coordinator/bin/coordctl health --expect-release 0.1.1-verify

run_harness phase2-post-upgrade

# 5. Broken 0.1.2-broken upgrade -> automatic image rollback WITHOUT rolling back epoch-3 DB.
mkdir -p /tmp/u012
cp /root/upload/0.1.2-broken/* /tmp/u012/
(cd /tmp/u012 && sha256sum -c SHA256SUMS --ignore-missing)
tar -xzf /tmp/u012/deepbot-coordinator-0.1.2-broken-docker-linux-amd64.tar.gz -C /tmp/u012
BROKEN_RC=0
BROKEN_OUT="$(cd /tmp/u012/deepbot-coordinator-0.1.2-broken-docker-linux-amd64 && ./deploy-docker.sh upgrade --dir /opt/deepbot-coordinator 2>&1)" || BROKEN_RC=$?
if [[ "$BROKEN_RC" -eq 0 ]]; then
  echo "Broken upgrade unexpectedly succeeded!" >&2
  exit 1
fi
[[ "$BROKEN_OUT" == *"严禁且不会自动回滚"* ]]
AUTO_RB_CUR="$(readlink /opt/deepbot-coordinator/current)"
AUTO_RB_PREV="$(readlink /opt/deepbot-coordinator/previous)"
[[ "$AUTO_RB_CUR" == "releases/0.1.1-verify" ]]
[[ "$AUTO_RB_PREV" == "releases/0.1.0" ]]
/opt/deepbot-coordinator/bin/coordctl health --expect-release 0.1.1-verify

run_harness phase3-check-epoch3 phase3-auto

# 6. Manual rollback 0.1.1-verify -> 0.1.0 preserving epoch-3 DB.
/opt/deepbot-coordinator/bin/coordctl rollback
MANUAL_RB_CUR="$(readlink /opt/deepbot-coordinator/current)"
[[ "$MANUAL_RB_CUR" == "releases/0.1.0" ]]
/opt/deepbot-coordinator/bin/coordctl health --expect-release 0.1.0

run_harness phase3-check-epoch3 phase3-manual

# 7. Cross-host explicit LAN IP binding check on 10.200.0.10:8789.
(cd /tmp/u010/deepbot-coordinator-0.1.0-docker-linux-amd64 && ./deploy-docker.sh install --dir /opt/deepbot-coordinator-lan --host 10.200.0.10 --port 8789 --name deepbot-coordinator-lan)
run_harness phase4-lan "http://10.200.0.10:8789" "http://127.0.0.1:8789"

/opt/deepbot-coordinator-lan/bin/coordctl stop
docker rm -f deepbot-coordinator-lan >/dev/null
/opt/deepbot-coordinator/bin/coordctl stop

cat > /test-harness/results/host-info.json <<EOF
{
  "kernel": "$KERNEL_REL",
  "arch": "$UNAME_M",
  "hostGlibc": "$HOST_GLIBC",
  "dockerServerVersion": "$DOCKER_VER",
  "dockerApiVersion": "$DOCKER_API",
  "runcVersion": "$RUNC_VER",
  "containerdVersion": "$CONTAINERD_VER",
  "dockerSecurityOptions": $SEC_OPTS
}
EOF

cat > /test-harness/results/shell-checks.json <<EOF
{
  "nativePreflightRejectedOnGlibc223": {
    "status": "passed",
    "exitCode": $NATIVE_PREFLIGHT_RC,
    "messageMatched": "glibc 版本过低：当前为 2.23，最低要求 2.28"
  },
  "dockerFirstInstall": {
    "status": "passed",
    "version": "0.1.0",
    "listen": "127.0.0.1:8787",
    "envMode": "$ENV_MODE",
    "user": "$INSPECT_USER",
    "readonlyRootfs": true,
    "capDrop": $INSPECT_CAPDROP,
    "securityOpt": $INSPECT_SECOPT
  },
  "secretAbsentFromDockerInspect": true,
  "upgradeCurrentLink": "$UPGRADE_CUR",
  "upgradePreviousLink": "$UPGRADE_PREV",
  "autoRollbackCurrentLink": "$AUTO_RB_CUR",
  "autoRollbackPreviousLink": "$AUTO_RB_PREV",
  "manualRollbackCurrentLink": "$MANUAL_RB_CUR",
  "cleanlyStopped": true
}
EOF

run_harness assemble-report
poweroff_vm
`;
}

function runQemuVm(kernelPath, diskPath, timeoutMs = 240_000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      "qemu-system-x86_64",
      [
        "-enable-kvm",
        "-m",
        "2048",
        "-smp",
        "2",
        "-cpu",
        "host",
        "-kernel",
        kernelPath,
        "-drive",
        `file=${diskPath},format=raw,if=ide`,
        "-append",
        "root=/dev/sda rw rootwait init=/verify-init.sh console=ttyS0 panic=-1",
        "-device",
        "virtio-rng-pci",
        "-net",
        "none",
        "-nographic",
        "-no-reboot",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let output = "";
    let finished = false;
    const finish = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolvePromise(output);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`QEMU 4.15 VM timed out after ${timeoutMs}ms.\nLast output:\n${output.slice(-4000)}`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
      if (output.includes("===VERIFY_DOCKER_415_FAILED===")) {
        setTimeout(() => child.kill("SIGTERM"), 1000);
      }
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    child.once("error", (err) => finish(err));
    child.once("close", (code) => {
      if (output.includes("===VERIFY_DOCKER_415_FAILED===")) {
        finish(new Error(`Guest verification failed inside 4.15 VM (qemu exit ${code}).`));
        return;
      }
      if (!output.includes("===VERIFY_DOCKER_415_JSON_END===")) {
        finish(new Error(`Guest exited without JSON report (qemu exit ${code}).`));
        return;
      }
      finish();
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const releaseDir = resolve(argValue(args, "--release-dir") ?? join(REPO_ROOT, "dist/coordinator-release/0.1.0/docker"));
  const nativeReleaseDir = resolve(argValue(args, "--native-release-dir") ?? join(REPO_ROOT, "dist/coordinator-release/0.1.0"));
  const outJsonPath = argValue(args, "--out-json") ? resolve(argValue(args, "--out-json")) : undefined;
  const cacheDir = resolve(argValue(args, "--cache-dir") ?? join(homedir(), ".cache/deepbot-coordinator-packager"));

  const shaCheck = capture("sha256sum", ["-c", "SHA256SUMS"], { cwd: releaseDir });
  assert(shaCheck.includes(": OK"), shaCheck);

  const vmCache = ensureVmAssets(cacheDir);
  const workDir = mkdtempSync(join(tmpdir(), "deepbot-docker-415-"));

  try {
    const out011 = join(workDir, "rel-011");
    run(
      process.execPath,
      [PACKAGE_DOCKER_SCRIPT, "--version", "0.1.1-verify", "--out", out011, "--node-cache", cacheDir],
      { cwd: REPO_ROOT },
    );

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
    assert(injectedCli !== origCli, "Failed to inject simulated failure into broken-src cli.ts");
    writeFileSync(brokenCliPath, injectedCli);

    const out012 = join(workDir, "rel-012");
    run(
      process.execPath,
      [
        PACKAGE_DOCKER_SCRIPT,
        "--version",
        "0.1.2-broken",
        "--source-dir",
        brokenSrc,
        "--out",
        out012,
        "--node-cache",
        cacheDir,
      ],
      { cwd: REPO_ROOT },
    );

    const kernelPkgDir = join(workDir, "kernel-pkg");
    mkdirSync(kernelPkgDir, { recursive: true });
    run("dpkg-deb", [
      "-x",
      join(vmCache, "linux-image-unsigned-4.15.0-142-generic_4.15.0-142.146~16.04.1_amd64.deb"),
      kernelPkgDir,
    ]);
    const kernelPath = join(kernelPkgDir, "boot/vmlinuz-4.15.0-142-generic");
    assert(existsSync(kernelPath), `Missing extracted kernel: ${kernelPath}`);

    const vmRoot = join(workDir, "vm-root");
    mkdirSync(vmRoot, { recursive: true });
    for (const layer of UBUNTU_1604_LAYERS) {
      run("tar", ["--exclude=dev/*", "--exclude=./dev/*", "-xzf", join(vmCache, layer.name), "-C", vmRoot]);
    }
    for (const dir of ["dev", "proc", "sys", "run", "tmp", "sys/fs/cgroup", "opt", "var/lib/docker", "var/lib/containerd", "test-harness"]) {
      mkdirSync(join(vmRoot, dir), { recursive: true });
    }
    chmodSync(join(vmRoot, "tmp"), 0o1777);

    for (const asset of VM_ASSETS) {
      if (asset.kind === "deb") {
        run("dpkg-deb", ["-x", join(vmCache, asset.name), vmRoot]);
      } else if (asset.kind === "docker-tgz") {
        mkdirSync(join(vmRoot, "usr/local/bin"), { recursive: true });
        run("tar", ["-xzf", join(vmCache, asset.name), "-C", join(vmRoot, "usr/local/bin"), "--strip-components=1"]);
      }
    }
    run("/sbin/depmod", ["-b", vmRoot, "4.15.0-142-generic"]);

    writeFileSync(join(vmRoot, "etc/hosts"), "127.0.0.1 localhost\n");
    writeFileSync(join(vmRoot, "etc/resolv.conf"), "nameserver 127.0.0.1\n");

    mkdirSync(join(vmRoot, "root/upload/native"), { recursive: true });
    mkdirSync(join(vmRoot, "root/upload/0.1.0"), { recursive: true });
    mkdirSync(join(vmRoot, "root/upload/0.1.1-verify"), { recursive: true });
    mkdirSync(join(vmRoot, "root/upload/0.1.2-broken"), { recursive: true });

    copyFileSync(
      join(nativeReleaseDir, "deepbot-coordinator-0.1.0-linux-x64.tar.gz"),
      join(vmRoot, "root/upload/native/deepbot-coordinator-0.1.0-linux-x64.tar.gz"),
    );
    copyFileSync(
      join(releaseDir, "deepbot-coordinator-0.1.0-docker-linux-amd64.tar.gz"),
      join(vmRoot, "root/upload/0.1.0/deepbot-coordinator-0.1.0-docker-linux-amd64.tar.gz"),
    );
    copyFileSync(join(releaseDir, "SHA256SUMS"), join(vmRoot, "root/upload/0.1.0/SHA256SUMS"));

    copyFileSync(
      join(out011, "deepbot-coordinator-0.1.1-verify-docker-linux-amd64.tar.gz"),
      join(vmRoot, "root/upload/0.1.1-verify/deepbot-coordinator-0.1.1-verify-docker-linux-amd64.tar.gz"),
    );
    copyFileSync(join(out011, "SHA256SUMS"), join(vmRoot, "root/upload/0.1.1-verify/SHA256SUMS"));

    copyFileSync(
      join(out012, "deepbot-coordinator-0.1.2-broken-docker-linux-amd64.tar.gz"),
      join(vmRoot, "root/upload/0.1.2-broken/deepbot-coordinator-0.1.2-broken-docker-linux-amd64.tar.gz"),
    );
    copyFileSync(join(out012, "SHA256SUMS"), join(vmRoot, "root/upload/0.1.2-broken/SHA256SUMS"));

    writeFileSync(join(vmRoot, "test-harness/guest-client-checks.mjs"), buildGuestClientChecksSource());
    writeFileSync(join(vmRoot, "verify-init.sh"), buildVerifyInitScript());
    chmodSync(join(vmRoot, "verify-init.sh"), 0o755);

    const diskPath = join(workDir, "rootfs.ext4");
    run("truncate", ["-s", "3G", diskPath]);
    run("fakeroot", ["/usr/sbin/mkfs.ext4", "-q", "-F", "-d", vmRoot, diskPath]);

    const vmOutput = await runQemuVm(kernelPath, diskPath, 240_000);
    const beginMarker = "===VERIFY_DOCKER_415_JSON_BEGIN===";
    const endMarker = "===VERIFY_DOCKER_415_JSON_END===";
    const startIdx = vmOutput.indexOf(beginMarker);
    const endIdx = vmOutput.indexOf(endMarker);
    assert(startIdx >= 0 && endIdx > startIdx, "Failed to locate JSON report markers in VM output");
    const jsonPayload = vmOutput.slice(startIdx + beginMarker.length, endIdx).trim();
    const report = JSON.parse(jsonPayload);

    assert.equal(report.guestEnvironment.kernel, "4.15.0-142-generic");
    assert.equal(report.guestEnvironment.hostGlibc, "2.23");
    assert.equal(report.guestEnvironment.dockerServerVersion, "26.0.1");
    for (const [checkName, val] of Object.entries(report.checks)) {
      assert.equal(val.status, "passed", `Check failed: ${checkName}`);
    }

    if (outJsonPath) {
      mkdirSync(dirname(outJsonPath), { recursive: true });
      writeFileSync(outJsonPath, JSON.stringify(report, null, 2) + "\n");
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
