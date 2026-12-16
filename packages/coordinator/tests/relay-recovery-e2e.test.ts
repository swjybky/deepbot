import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { CoordinatorServer } from "../src/server.ts";
import { DeepBotApp } from "../../agent/src/runtime/app.ts";
import { previewImageKey, previewLinkKey, type AgentMessage, type PreviewRef, type Snapshot } from "../../agent/src/protocol.ts";
import { createDeterministicTestModels } from "../../agent/test/multihost-models.ts";
import { seedPreview } from "../../agent/test/preview-fixture.ts";

async function eventually(check: () => unknown | Promise<unknown>, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (err) {
      lastErr = err;
    }
    await delay(25);
  }
  throw new Error(`Timeout waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

type ProxyLink = {
  client: Socket;
  upstream: Socket;
  lane: "http" | "control" | "bulk";
  detached: boolean;
  bytesFromUpstreamAfterDetach: number;
};

test("isolated relay E2E: cold-start outage, hard drop recovery across control & bulk, and overlapping socket handoff", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-relay-e2e-"));
  const coordDir = join(root, "coord");
  const peerDir = join(root, "peer");
  const viewerDir = join(root, "viewer");
  const peerGuard = join(root, "peer-guard");
  const viewerGuard = join(root, "viewer-guard");
  mkdirSync(coordDir, { recursive: true });
  mkdirSync(peerDir, { recursive: true });
  mkdirSync(viewerDir, { recursive: true });

  const coord = new CoordinatorServer({ dbPath: join(coordDir, "coordinator.sqlite"), singleAccount: true });
  await coord.start();

  let blocked = false;
  const links = new Set<ProxyLink>();
  const staleUpstreams: ProxyLink[] = [];
  const gate = createServer((client) => {
    if (blocked) {
      client.on("error", () => {});
      client.end("HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = connect(coord.port, "127.0.0.1");
    const link: ProxyLink = { client, upstream, lane: "http", detached: false, bytesFromUpstreamAfterDetach: 0 };
    links.add(link);
    client.on("data", (buf) => {
      if (link.lane === "http") {
        const head = buf.subarray(0, 32).toString("utf8");
        if (head.startsWith("GET /ws/v1/control")) link.lane = "control";
        else if (head.startsWith("GET /ws/v1/bulk")) link.lane = "bulk";
      }
      if (!link.detached && !upstream.destroyed) upstream.write(buf);
    });
    upstream.on("data", (buf) => {
      if (link.detached) {
        link.bytesFromUpstreamAfterDetach += buf.length;
        return;
      }
      if (!client.destroyed) client.write(buf);
    });
    const finishClient = () => {
      if (link.detached) {
        client.destroy();
        return;
      }
      links.delete(link);
      client.destroy();
      upstream.destroy();
    };
    const finishUpstream = () => {
      links.delete(link);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", finishClient).on("close", finishClient);
    upstream.on("error", finishUpstream).on("close", finishUpstream);
  });
  gate.listen(0, "127.0.0.1");
  await once(gate, "listening");
  const addr = gate.address();
  assert.ok(addr && typeof addr !== "string");
  const proxyUrl = `http://127.0.0.1:${addr.port}`;

  const peerEnv = { DEEPBOT_HOST_GUARD_DIR: peerGuard };
  const viewerEnv = { DEEPBOT_HOST_GUARD_DIR: viewerGuard };
  const viewerEvents: AgentMessage[] = [];
  let peer: DeepBotApp | undefined;
  let viewer: DeepBotApp | undefined;

  t.after(async () => {
    for (const s of staleUpstreams) s.upstream.destroy();
    for (const l of links) { l.client.destroy(); l.upstream.destroy(); }
    gate.close();
    await viewer?.close().catch(() => {});
    await peer?.close().catch(() => {});
    await coord.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  const latestViewerSnapshot = (): Snapshot | undefined => {
    for (let i = viewerEvents.length - 1; i >= 0; i -= 1) {
      const ev = viewerEvents[i];
      if (ev?.type === "snapshot") return ev.snapshot;
    }
    return undefined;
  };

  peer = await DeepBotApp.open({
    dataDir: peerDir,
    models: createDeterministicTestModels("PEER").models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: peerEnv,
    multihost: { env: peerEnv },
    emit: () => {},
  });
  const email = "relay-e2e@example.test";
  const password = "strong-e2e-password";
  const invite = coord.auth.createInvite({ email });
  await peer.command({
    type: "account.login",
    requestId: "peer-login",
    coordinatorUrl: coord.baseUrl,
    email,
    password,
    inviteCode: invite.inviteCode,
    deviceLabel: "归属电脑 B",
  });
  await peer.command({ type: "bot.upsert", requestId: "peer-name-1", bot: { id: "xiaocai", name: "小菜初版" } });
  const previewFixture = await seedPreview(peer);

  // Seed viewer credentials once while unblocked, then reboot viewer under 503 outage.
  const viewerInitEvents: AgentMessage[] = [];
  viewer = await DeepBotApp.open({
    dataDir: viewerDir,
    models: createDeterministicTestModels("VIEWER").models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: viewerEnv,
    multihost: { env: viewerEnv },
    emit: (e) => viewerInitEvents.push(e),
  });
  await viewer.command({
    type: "account.login",
    requestId: "viewer-login",
    coordinatorUrl: proxyUrl,
    email,
    password,
    deviceLabel: "查看电脑 A",
  });
  await eventually(() => {
    const snap = viewerInitEvents.filter((e) => e.type === "snapshot").at(-1);
    return snap?.type === "snapshot" && snap.snapshot.bots.some((b) => b.id === `peer/${peer!.multihost.hostId}/xiaocai`);
  }, "initial viewer synced peer directory");
  await viewer.close();

  // 1. Cold-start outage -> automatic recovery when coordinator proxy unblocks.
  blocked = true;
  viewerEvents.length = 0;
  viewer = await DeepBotApp.open({
    dataDir: viewerDir,
    models: createDeterministicTestModels("VIEWER").models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: viewerEnv,
    multihost: { env: viewerEnv },
    emit: (e) => viewerEvents.push(e),
  });
  await viewer.command({ type: "sync", requestId: "cold-sync" });
  await eventually(() => {
    const snap = latestViewerSnapshot();
    return snap?.account?.loggedIn === true &&
      snap.account.connected === false &&
      snap.account.reconnecting === true;
  }, "cold outage shows reconnecting");

  blocked = false;
  await eventually(() => {
    const snap = latestViewerSnapshot();
    const remote = snap?.bots.find((b) => b.id === `peer/${peer!.multihost.hostId}/xiaocai`);
    return snap?.account?.connected === true &&
      snap.account.reconnecting === undefined &&
      remote?.ownershipStatus === "remote_online" &&
      remote.name === "小菜初版";
  }, "viewer auto-recovers from cold-start outage");

  const peerHostId = peer.multihost.hostId;
  const remoteBotId = `peer/${peerHostId}/xiaocai`;
  const remoteThreadId = `peer/${peerHostId}/dm:xiaocai`;

  // 2. Open subscription + fetch image #1 over bulk + resolve preview #1.
  const png1 = makeSolidPng(24, 24, [20, 140, 220]);
  const png1Sha = createHash("sha256").update(png1).digest("hex");
  await peer.command({
    type: "message.send-images",
    requestId: "peer-img-1",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    text: "图片一",
    images: [{ name: "one.png", data: png1.toString("base64") }],
  });
  await viewer.command({ type: "message.history", requestId: "watch-init", threadId: remoteThreadId, limit: 10 });
  await eventually(() => latestViewerSnapshot()?.messages.some((m) => m.threadId === remoteThreadId && m.text === "图片一"), "initial image message pushed");

  const fetchRemoteImage = async (textMarker: string, expectedSha: string) => {
    const msg = latestViewerSnapshot()?.messages.find((m) => m.threadId === remoteThreadId && m.text === textMarker && m.images?.length);
    assert.ok(msg?.images?.[0], `missing remote image message for ${textMarker}`);
    const reqId = `img-${randomUUID()}`;
    await viewer!.command({
      type: "message.image",
      requestId: reqId,
      messageId: msg.id,
      imageId: msg.images[0].id,
      delivery: "data",
    });
    const loaded = viewerEvents.find((e) => e.type === "message.image.loaded" && e.requestId === reqId);
    assert.ok(loaded?.type === "message.image.loaded");
    const b64 = loaded.file.image.split(",")[1] ?? "";
    assert.equal(createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex"), expectedSha);
  };

  await fetchRemoteImage("图片一", png1Sha);
  const epoch = (await peer.ledgerSnapshot()).data.bots.find((b) => b.id === "xiaocai")!.ownerEpoch ?? 0;
  const resolveRemotePreview = async (ref: PreviewRef) => {
    const requestId = `prv-${randomUUID()}`;
    await viewer!.command({ type: "preview.resolve", ref, requestId });
    const ready = viewerEvents.find((e) => e.type === "preview.ready" && e.requestId === requestId);
    assert.ok(ready?.type === "preview.ready");
    return { id: requestId, file: ready.file };
  };
  const prev1 = await resolveRemotePreview({
    ownerHostId: peerHostId,
    botId: remoteBotId,
    ownerEpoch: epoch,
    source: { kind: "artifact", artifactId: "preview-file-0" },
  });
  assert.ok(prev1.file.content.length > 0);
  assert.ok(coord.getMetrics().bulkConnections >= 2, "both hosts have active bulk lanes");

  // 3. Hard disconnect: abruptly kill viewer proxy links and block temporarily.
  blocked = true;
  for (const l of [...links]) {
    l.client.destroy();
    l.upstream.destroy();
  }
  await eventually(() => {
    const snap = latestViewerSnapshot();
    return snap?.account?.connected === false && snap.account.reconnecting === true;
  }, "viewer detects hard drop and enters reconnecting");

  const png2 = makeSolidPng(24, 24, [210, 80, 40]);
  const png2Sha = createHash("sha256").update(png2).digest("hex");
  await peer.command({ type: "bot.upsert", requestId: "peer-name-2", bot: { id: "xiaocai", name: "小菜已更新" } });
  await peer.command({
    type: "message.send-images",
    requestId: "peer-img-2",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    text: "断线后图片二",
    images: [{ name: "two.png", data: png2.toString("base64") }],
  });

  // Unblock and verify automatic control resync + live subscription + fresh bulk recovery.
  blocked = false;
  await eventually(() => {
    const snap = latestViewerSnapshot();
    const remote = snap?.bots.find((b) => b.id === remoteBotId);
    return snap?.account?.connected === true &&
      !snap.account.reconnecting &&
      remote?.name === "小菜已更新" &&
      snap.messages.some((m) => m.threadId === remoteThreadId && m.text === "断线后图片二");
  }, "viewer auto-reconnected, synced renamed bot, and resynced recent thread window");

  // Live subscription continues receiving thread.delta after reconnect without clicking again.
  await peer.command({
    type: "message.send",
    requestId: "live-after-hard-drop",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    text: "重连后实时推送",
  });
  await eventually(() => latestViewerSnapshot()?.messages.some((m) => m.threadId === remoteThreadId && m.text === "重连后实时推送"), "live thread.delta push restored");

  // Bulk image + file preview transparently re-open after dropBulk().
  await fetchRemoteImage("断线后图片二", png2Sha);
  const movieRef: PreviewRef = {
    ownerHostId: peerHostId,
    botId: remoteBotId,
    ownerEpoch: epoch,
    source: {
      kind: "messageLink",
      messageId: `peer/${peerHostId}/preview-msg`,
      linkKey: await previewLinkKey(previewFixture.href(1)),
    },
  };
  const moviePreview = await resolveRemotePreview(movieRef);
  assert.equal(moviePreview.file.meta.kind, "video");
  await viewer.command({ type: "preview.release", requestId: randomUUID(), readId: moviePreview.id });

  // 4. Overlapping old+new control & bulk sockets: sever only client side so Coordinator STILL holds old sockets open!
  const beforeDetachControls = coord.getMetrics().controlConnections;
  const beforeDetachBulks = coord.getMetrics().bulkConnections;
  assert.ok(beforeDetachControls >= 2 && beforeDetachBulks >= 2);
  const detachedControlLinks: ProxyLink[] = [];
  const detachedBulkLinks: ProxyLink[] = [];
  for (const l of [...links]) {
    if (l.lane === "control" || l.lane === "bulk") {
      l.detached = true;
      l.client.destroy();
      staleUpstreams.push(l);
      if (l.lane === "control") detachedControlLinks.push(l);
      else detachedBulkLinks.push(l);
    }
  }
  assert.ok(detachedControlLinks.length >= 1 && detachedBulkLinks.length >= 1);

  // Viewer reconnects replacement control socket while old socket remains open on Coordinator (controlConnections >= before + 1).
  await eventually(() => viewer!.multihost.isConnected && coord.getMetrics().controlConnections >= beforeDetachControls + 1, "replacement control connected while stale socket still open");
  // Wait for directory resync and confirm subsequent control push delivers to replacement without hitting stale control socket.
  const staleCtrlBytesBefore = detachedControlLinks.reduce((s, l) => s + l.bytesFromUpstreamAfterDetach, 0);
  await peer.command({
    type: "message.send",
    requestId: "overlap-live-push",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    text: "重叠连接控制路由命中新通道",
  });
  await eventually(() => latestViewerSnapshot()?.messages.some((m) => m.threadId === remoteThreadId && m.text === "重叠连接控制路由命中新通道"), "replacement control socket receives live thread push");
  assert.equal(
    detachedControlLinks.reduce((s, l) => s + l.bytesFromUpstreamAfterDetach, 0),
    staleCtrlBytesBefore,
    "directed control frames do not go to stale overlapping socket",
  );

  // Now send PNG #3 and have viewer fetch it over replacement bulk socket while stale bulk socket is STILL open!
  const png3 = makeSolidPng(24, 24, [40, 180, 90]);
  const png3Sha = createHash("sha256").update(png3).digest("hex");
  await peer.command({
    type: "message.send-images",
    requestId: "peer-img-3",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    text: "重叠连接图片三",
    images: [{ name: "three.png", data: png3.toString("base64") }],
  });
  await eventually(() => latestViewerSnapshot()?.messages.some((m) => m.text === "重叠连接图片三"), "viewer synced image 3 metadata");
  const staleBulkBytesBefore = detachedBulkLinks.reduce((s, l) => s + l.bytesFromUpstreamAfterDetach, 0);
  await fetchRemoteImage("重叠连接图片三", png3Sha);
  assert.ok(coord.getMetrics().bulkConnections >= beforeDetachBulks + 1, "replacement bulk opened while stale bulk still open");
  assert.equal(
    detachedBulkLinks.reduce((s, l) => s + l.bytesFromUpstreamAfterDetach, 0),
    staleBulkBytesBefore,
    "bulk frames route to replacement bulk socket rather than stale socket",
  );

  // 5. Delayed teardown of stale overlapping sockets leaves replacement online & functional.
  for (const l of staleUpstreams.splice(0)) l.upstream.destroy();
  await eventually(
    () => coord.getMetrics().controlConnections === beforeDetachControls && coord.getMetrics().bulkConnections === beforeDetachBulks,
    "stale overlapping sockets closed cleanly on coordinator",
  );
  assert.equal(viewer.multihost.isConnected, true);

  const png4 = makeSolidPng(24, 24, [180, 50, 190]);
  const png4Sha = createHash("sha256").update(png4).digest("hex");
  await peer.command({
    type: "message.send-images",
    requestId: "peer-img-4",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    text: "旧连接关闭后图片四",
    images: [{ name: "four.png", data: png4.toString("base64") }],
  });
  await eventually(() => latestViewerSnapshot()?.messages.some((m) => m.text === "旧连接关闭后图片四"), "viewer still receives after stale teardown");
  await fetchRemoteImage("旧连接关闭后图片四", png4Sha);
});

test("coordinator server heartbeat sweeps half-open zombie control and bulk sockets while keeping live sockets open", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-coord-heartbeat-"));
  const coordDir = join(root, "coord");
  const peerDir = join(root, "peer");
  const viewerDir = join(root, "viewer");
  const peerGuard = join(root, "peer-guard");
  const viewerGuard = join(root, "viewer-guard");
  mkdirSync(coordDir, { recursive: true });
  mkdirSync(peerDir, { recursive: true });
  mkdirSync(viewerDir, { recursive: true });

  const coord = new CoordinatorServer({
    dbPath: join(coordDir, "coordinator.sqlite"),
    singleAccount: true,
    wsHeartbeatIntervalMs: 120,
  });
  await coord.start();

  const links = new Set<ProxyLink>();
  const zombieUpstreams: Socket[] = [];
  const gate = createServer((client) => {
    const upstream = connect(coord.port, "127.0.0.1");
    const link: ProxyLink = { client, upstream, lane: "http", detached: false, bytesFromUpstreamAfterDetach: 0 };
    links.add(link);
    client.on("data", (buf) => {
      if (link.lane === "http") {
        const head = buf.subarray(0, 32).toString("utf8");
        if (head.startsWith("GET /ws/v1/control")) link.lane = "control";
        else if (head.startsWith("GET /ws/v1/bulk")) link.lane = "bulk";
      }
      if (!link.detached && !upstream.destroyed) upstream.write(buf);
    });
    upstream.on("data", (buf) => {
      if (link.detached) return;
      if (!client.destroyed) client.write(buf);
    });
    const onClientClose = () => {
      if (link.detached) {
        client.destroy();
        return;
      }
      links.delete(link);
      client.destroy();
      upstream.destroy();
    };
    const onUpstreamClose = () => {
      links.delete(link);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", onClientClose).on("close", onClientClose);
    upstream.on("error", onUpstreamClose).on("close", onUpstreamClose);
  });
  gate.listen(0, "127.0.0.1");
  await once(gate, "listening");
  const addr = gate.address();
  assert.ok(addr && typeof addr !== "string");
  const proxyUrl = `http://127.0.0.1:${addr.port}`;

  let peer: DeepBotApp | undefined;
  let viewer: DeepBotApp | undefined;
  t.after(async () => {
    for (const s of zombieUpstreams) s.destroy();
    for (const l of links) { l.client.destroy(); l.upstream.destroy(); }
    gate.close();
    await viewer?.close().catch(() => {});
    await peer?.close().catch(() => {});
    await coord.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  const peerEnv = { DEEPBOT_HOST_GUARD_DIR: peerGuard };
  const viewerEnv = { DEEPBOT_HOST_GUARD_DIR: viewerGuard };
  peer = await DeepBotApp.open({
    dataDir: peerDir,
    models: createDeterministicTestModels("PEER").models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: peerEnv,
    multihost: { env: peerEnv },
    emit: () => {},
  });
  viewer = await DeepBotApp.open({
    dataDir: viewerDir,
    models: createDeterministicTestModels("VIEWER").models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: viewerEnv,
    multihost: { env: viewerEnv },
    emit: () => {},
  });

  const email = "zombie@example.test";
  const password = "strong-zombie-password";
  const invite = coord.auth.createInvite({ email });
  await peer.command({
    type: "account.login",
    requestId: "p-login",
    coordinatorUrl: coord.baseUrl,
    email,
    password,
    inviteCode: invite.inviteCode,
    deviceLabel: "Peer",
  });
  await viewer.command({
    type: "account.login",
    requestId: "v-login",
    coordinatorUrl: proxyUrl,
    email,
    password,
    deviceLabel: "Viewer",
  });
  await viewer.multihost["relay"]!.ensureBulkConnected();
  await peer.multihost["relay"]!.ensureBulkConnected();
  await eventually(
    () => coord.getMetrics().controlConnections === 2 && coord.getMetrics().bulkConnections === 2,
    "both control and bulk lanes connected",
  );

  // Detach viewer's TCP sockets into half-open zombies (upstream stays open, stops answering ws ping/pong) and close viewer so it does not reconnect.
  for (const l of [...links]) {
    if (l.lane === "control" || l.lane === "bulk") {
      l.detached = true;
      zombieUpstreams.push(l.upstream);
      l.client.destroy();
    }
  }
  await viewer.close();
  viewer = undefined;

  // Coordinator server heartbeat must detect and terminate the zombie control + bulk sockets while keeping peer alive!
  await eventually(
    () => coord.getMetrics().controlConnections === 1 && coord.getMetrics().bulkConnections === 1,
    "coordinator swept zombie control and bulk sockets",
    5_000,
  );
  // Wait several more heartbeat cycles to prove live peer sockets reply to server ping and stay connected.
  await delay(400);
  assert.equal(coord.getMetrics().controlConnections, 1, "live peer control socket remains open");
  assert.equal(coord.getMetrics().bulkConnections, 1, "live peer bulk socket remains open");
  assert.equal(peer.multihost.isConnected, true);
});

test("throttled relay E2E: concurrent multi-image preview, half-open bulk recovery, and large image send without control heartbeat timeout", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-relay-weaknet-"));
  const coordDir = join(root, "coord");
  const peerDir = join(root, "peer");
  const viewerDir = join(root, "viewer");
  const peerGuard = join(root, "peer-guard");
  const viewerGuard = join(root, "viewer-guard");
  mkdirSync(coordDir, { recursive: true });
  mkdirSync(peerDir, { recursive: true });
  mkdirSync(viewerDir, { recursive: true });

  const coord = new CoordinatorServer({ dbPath: join(coordDir, "coordinator.sqlite"), singleAccount: true });
  await coord.start();

  // Bandwidth-throttled TCP proxy between viewer and coordinator (~400 KB/s per direction).
  const links = new Set<ProxyLink>();
  let throttleBytesPerChunk = 16 * 1024;
  let throttleDelayMs = 25;
  const gate = createServer((client) => {
    const upstream = connect(coord.port, "127.0.0.1");
    const link: ProxyLink = { client, upstream, lane: "http", detached: false, bytesFromUpstreamAfterDetach: 0 };
    links.add(link);
    const pipeThrottled = (src: Socket, dst: Socket, isClientToUpstream: boolean) => {
      let queue: Buffer[] = [];
      let pumping = false;
      const pump = () => {
        if (pumping) return;
        pumping = true;
        const step = () => {
          if (link.detached || dst.destroyed || queue.length === 0) {
            pumping = false;
            return;
          }
          const buf = queue[0]!;
          if (buf.length <= throttleBytesPerChunk) {
            queue.shift();
            dst.write(buf);
          } else {
            queue[0] = buf.subarray(throttleBytesPerChunk);
            dst.write(buf.subarray(0, throttleBytesPerChunk));
          }
          setTimeout(step, throttleDelayMs);
        };
        step();
      };
      src.on("data", (buf) => {
        if (isClientToUpstream && link.lane === "http") {
          const head = buf.subarray(0, 32).toString("utf8");
          if (head.startsWith("GET /ws/v1/control")) link.lane = "control";
          else if (head.startsWith("GET /ws/v1/bulk")) link.lane = "bulk";
        }
        if (link.detached) return;
        if (link.lane === "http") {
          if (!dst.destroyed) dst.write(buf);
          return;
        }
        queue.push(buf);
        pump();
      });
    };
    pipeThrottled(client, upstream, true);
    pipeThrottled(upstream, client, false);
    const closeBoth = () => {
      links.delete(link);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", closeBoth).on("close", closeBoth);
    upstream.on("error", closeBoth).on("close", closeBoth);
  });
  gate.listen(0, "127.0.0.1");
  await once(gate, "listening");
  const addr = gate.address();
  assert.ok(addr && typeof addr !== "string");
  const proxyUrl = `http://127.0.0.1:${addr.port}`;

  const peerEnv = { DEEPBOT_HOST_GUARD_DIR: peerGuard };
  const viewerEnv = { DEEPBOT_HOST_GUARD_DIR: viewerGuard };
  const viewerEvents: AgentMessage[] = [];
  let peer: DeepBotApp | undefined;
  let viewer: DeepBotApp | undefined;
  t.after(async () => {
    for (const l of links) { l.client.destroy(); l.upstream.destroy(); }
    gate.close();
    await viewer?.close().catch(() => {});
    await peer?.close().catch(() => {});
    await coord.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  peer = await DeepBotApp.open({
    dataDir: peerDir,
    models: createDeterministicTestModels("PEER").models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: peerEnv,
    multihost: { env: peerEnv, bulkMaxBytesPerSec: 512 * 1024 },
    emit: () => {},
  });
  viewer = await DeepBotApp.open({
    dataDir: viewerDir,
    models: createDeterministicTestModels("VIEWER").models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: viewerEnv,
    multihost: { env: viewerEnv, bulkMaxBytesPerSec: 512 * 1024 },
    emit: (e) => viewerEvents.push(e),
  });

  const email = "weaknet@example.test";
  const password = "strong-weaknet-password";
  const invite = coord.auth.createInvite({ email });
  await peer.command({
    type: "account.login",
    requestId: "wn-p-login",
    coordinatorUrl: coord.baseUrl,
    email,
    password,
    inviteCode: invite.inviteCode,
    deviceLabel: "Owner Mac",
  });
  await peer.command({ type: "bot.upsert", requestId: "wn-bot", bot: { id: "xiaocai", name: "小波" } });
  await viewer.command({
    type: "account.login",
    requestId: "wn-v-login",
    coordinatorUrl: proxyUrl,
    email,
    password,
    deviceLabel: "Viewer Linux",
  });

  const peerHostId = peer.multihost.hostId;
  const remoteBotId = `peer/${peerHostId}/xiaocai`;
  const remoteThreadId = `peer/${peerHostId}/dm:xiaocai`;
  await eventually(() => {
    const snap = viewerEvents.filter((e) => e.type === "snapshot").at(-1);
    return snap?.type === "snapshot" && snap.snapshot.bots.some((b) => b.id === remoteBotId);
  }, "viewer synced xiaobo bot");

  // Seed 6 hosted Markdown images (~60 KB PNG each) on peer.
  const chatImagesDir = join(peerDir, "chat-images");
  mkdirSync(chatImagesDir, { recursive: true });
  const hostedImages: Record<string, { id: string; mimeType: "image/png"; name: string; source: "roots" }> = {};
  const imageRefs: Array<{ key: string; sha: string }> = [];
  const mdLines: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    // Non-trivial PNG (~100x100 with varying bytes so compressed size is substantial).
    const png = makeSolidPng(96 + i * 4, 96 + i * 4, [(i * 40) % 255, (i * 70 + 30) % 255, (i * 90 + 60) % 255]);
    const sha = createHash("sha256").update(png).digest("hex");
    writeFileSync(join(chatImagesDir, sha), png);
    const name = `shot-${i}.png`;
    const key = await previewImageKey(name);
    hostedImages[key] = { id: sha, mimeType: "image/png", name, source: "roots" };
    imageRefs.push({ key, sha });
    mdLines.push(`![图${i}](${name})`);
  }
  const multiMsgId = "multi-img-msg";
  await peer.mutate((l) => {
    l.data.messages.push({
      id: multiMsgId,
      threadId: "dm:xiaocai",
      author: { kind: "bot", id: "xiaocai" },
      kind: "text",
      text: mdLines.join("\n\n"),
      hostedImages,
      createdAt: Date.now(),
      requestId: "multi-img-seed",
    });
  });

  const epoch = (await peer.ledgerSnapshot()).data.bots.find((b) => b.id === "xiaocai")!.ownerEpoch ?? 0;

  // 1. Concurrent multi-image remote preview under throttled network: all 6 succeed without timeout or lease error.
  const resolveInline = async (key: string) => {
    const requestId = `wn-prv-${randomUUID()}`;
    await viewer!.command({
      type: "preview.resolve",
      requestId,
      delivery: "data",
      ref: {
        ownerHostId: peerHostId,
        botId: remoteBotId,
        ownerEpoch: epoch,
        source: { kind: "messageImage", messageId: `peer/${peerHostId}/${multiMsgId}`, imageKey: key },
      },
    });
    const ready = viewerEvents.find((e) => e.type === "preview.ready" && e.requestId === requestId);
    assert.ok(ready?.type === "preview.ready", `preview.ready expected for ${requestId}`);
    const b64 = ready.file.content.split(",")[1] ?? "";
    return createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex");
  };

  const results = await Promise.all(imageRefs.map((item) => resolveInline(item.key)));
  for (let i = 0; i < imageRefs.length; i += 1) {
    assert.equal(results[i], imageRefs[i]!.sha, `concurrent inline image ${i} SHA mismatch`);
  }

  // 2. Half-open bulk drop recovery: sever viewer's bulk upstream so Coordinator sees TARGET_BULK_OFFLINE
  //    while viewer still believes its old bulk socket is open; inline image must recover transparently via single retry.
  let brokenBulk = 0;
  for (const l of [...links]) {
    if (l.lane === "bulk") {
      l.detached = true;
      l.upstream.destroy(); // Coordinator removes viewer's bulk socket -> Owner gets TARGET_BULK_OFFLINE!
      brokenBulk += 1;
    }
  }
  assert.ok(brokenBulk >= 1, "must break viewer's bulk upstream link");
  await eventually(() => coord.getMetrics().bulkConnections === 1, "coordinator dropped viewer bulk socket");

  const recoveredSha = await resolveInline(imageRefs[0]!.key);
  assert.equal(recoveredSha, imageRefs[0]!.sha, "inline image transparently rebuilt bulk lane and recovered");
  assert.equal(viewer.multihost.isConnected, true);

  // 3. Sending a large multi-image message over throttled control channel (~450 KB raw -> ~600 KB base64 -> ~7 control chunks)
  //    must complete cleanly without triggering control heartbeat timeout.
  const noisyPng = (seed: number) => {
    const w = 200, h = 200;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const stride = 1 + w * 3;
    const raw = Buffer.alloc(stride * h);
    let x = seed >>> 0;
    for (let y = 0; y < h; y += 1) {
      raw[y * stride] = 0;
      for (let i = 1; i < stride; i += 1) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        raw[y * stride + i] = (x >>> 24) & 0xff;
      }
    }
    return Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", deflateSync(raw)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
  };
  const bigImgs = [noisyPng(1), noisyPng(2), noisyPng(3)].map((buf, idx) => ({
    name: `upload-${idx}.png`,
    data: buf.toString("base64"),
  }));
  const totalBase64 = bigImgs.reduce((s, img) => s + img.data.length, 0);
  assert.ok(totalBase64 > 450_000, `expected chunked control upload (>450KB b64), got ${totalBase64}`);

  throttleBytesPerChunk = 32 * 1024;
  throttleDelayMs = 20;
  await viewer.command({
    type: "message.send-images",
    requestId: "wn-send-big-images",
    botId: remoteBotId,
    threadId: remoteThreadId,
    text: "弱网发大图测试",
    images: bigImgs,
  });
  assert.equal(viewer.multihost.isConnected, true, "control channel stays connected after large chunked upload");
  await eventually(async () => {
    const snap = await peer!.ledgerSnapshot();
    return snap.data.messages.some((m) => m.text === "弱网发大图测试" && m.images?.length === 3);
  }, "peer received all 3 uploaded images");
});
