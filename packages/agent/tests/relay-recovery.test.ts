import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush, setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { ControlChunks } from "../src/multihost/control-wire.ts";
import { sealBinaryChunk, sealJsonEnvelope } from "../src/multihost/crypto.ts";
import { HostIdentityStore } from "../src/multihost/identity.ts";
import { RelayClient, type RelayClientCallbacks } from "../src/multihost/relay-client.ts";
import type { ControlPacket, DeviceDirectoryEntry } from "../src/multihost/types.ts";

function fixtureRelay(t: TestContext, callbacks: RelayClientCallbacks) {
  const root = mkdtempSync(join(tmpdir(), "deepbot-relay-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const identity = new HostIdentityStore(root, { DEEPBOT_HOST_GUARD_DIR: root }).ensureIdentity();
  const relay = new RelayClient({
    identity,
    callbacks,
    credentials: {
      version: 1,
      coordinatorUrl: "http://127.0.0.1",
      accountId: "fixture",
      email: "test@example.test",
      hostId: identity.hostId,
      deviceId: identity.deviceId,
      deviceToken: "test-only",
      loggedInAt: 0,
    },
  });
  t.after(() => relay.close());
  return relay;
}

class FixtureSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  binaryType = "arraybuffer";
  bufferedAmount = 0;
  trackBuffered = false;
  sent: string[] = [];
  closedCount = 0;

  open() {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  send(data: string | ArrayBufferView | Blob | ArrayBufferLike) {
    if (typeof data === "string") {
      this.sent.push(data);
      if (this.trackBuffered) this.bufferedAmount += Buffer.byteLength(data);
    } else if (this.trackBuffered && "byteLength" in data) {
      this.bufferedAmount += data.byteLength;
    }
  }

  drain(bytes: number) {
    this.bufferedAmount = Math.max(0, this.bufferedAmount - bytes);
  }

  close() {
    this.closedCount += 1;
    this.readyState = WebSocket.CLOSING; // A silent path may never acknowledge close.
  }
}

test("first ticket failure retries automatically, coalesces concurrent callers, and stops on revocation", async (t) => {
  let requests = 0;
  let revoked = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests += 1;
    return requests === 1
      ? Response.json({ ok: false, code: "TEMPORARILY_UNAVAILABLE" }, { status: 503 })
      : Response.json({ ok: false, code: "TOKEN_REVOKED" }, { status: 401 });
  });
  const relay = fixtureRelay(t, { onRevoked: () => { revoked += 1; } });
  const results = await Promise.allSettled([relay.connectControl(), relay.connectControl()]);
  assert.ok(results.every((result) => result.status === "rejected"));
  assert.equal(requests, 1, "one ticket for a concurrent connection attempt");
  for (let n = 0; n < 100 && !revoked; n += 1) await delay(20);
  assert.equal(revoked, 1, "a failed first ticket must retry without a caller");
  await delay(850);
  assert.equal(requests, 2, "revocation stops further attempts");
});

test("missing pong or incomplete upgrade expires only the affected control connection", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1000 });
  const sockets: FixtureSocket[] = [];
  t.mock.method(globalThis, "WebSocket", function () {
    const s = new FixtureSocket();
    sockets.push(s);
    return s;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, ticket: "fixture" }));
  const disconnects: string[] = [];
  const relay = fixtureRelay(t, { onControlDisconnected: (_code, reason) => { disconnects.push(reason); } });

  const first = relay.connectControl();
  await flush();
  sockets[0]!.open();
  await first;
  t.mock.timers.tick(15_000);
  sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong" }) }));
  t.mock.timers.tick(30_000);
  assert.ok(relay.controlConnected, "a live heartbeat extends the deadline");
  t.mock.timers.tick(15_000);
  assert.deepEqual(disconnects, ["控制通道心跳超时"]);
  assert.ok(relay.reconnecting);

  t.mock.timers.tick(350);
  await flush();
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(6_000); // No upgrade response on the second socket.
  await flush();
  assert.deepEqual(disconnects, ["控制通道心跳超时", "控制通道连接超时"]);
  t.mock.timers.tick(700);
  await flush();
  sockets[2]!.open();
  await flush();
  sockets[0]!.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "" }));
  assert.ok(relay.controlConnected);
  assert.equal(disconnects.length, 2);
});

test("control disconnect drops bulk socket, bulk upgrade timeout does not wedge retries, and silent bulk heartbeat expires stale lane", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1000 });
  const sockets: FixtureSocket[] = [];
  t.mock.method(globalThis, "WebSocket", function () {
    const s = new FixtureSocket();
    sockets.push(s);
    return s;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, ticket: "fixture" }));
  const relay = fixtureRelay(t, {});

  // 1. Open control (sockets[0]) and bulk (sockets[1]).
  const ctrl1 = relay.connectControl();
  await flush();
  sockets[0]!.open();
  await ctrl1;

  const bulk1Promise = relay.ensureBulkConnected();
  await flush();
  sockets[1]!.open();
  const bulk1 = await bulk1Promise;
  assert.equal(bulk1, sockets[1]);
  assert.equal(relay.bulkConnected, true);

  // 2. Bulk pong extends bulk lifetime; missing bulk pong for 45s drops stale bulk socket without background loop.
  t.mock.timers.tick(15_000);
  assert.ok(sockets[1]!.sent.some((m) => JSON.parse(m).type === "ping"));
  sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong" }) }));
  sockets[1]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong" }) }));
  t.mock.timers.tick(30_000);
  sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong" }) }));
  assert.equal(relay.bulkConnected, true, "pong keeps bulk lane alive");
  t.mock.timers.tick(15_000);
  sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong" }) }));
  assert.equal(relay.bulkConnected, false, "silent bulk drops after 45s without pong");
  assert.ok(sockets[1]!.closedCount >= 1);
  const countBeforeIdle = sockets.length;
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(sockets.length, countBeforeIdle, "idle bulk does not spin background reconnects");

  // 3. Hanging bulk upgrade times out at 6s and does not wedge subsequent ensureBulkConnected.
  const bulkTimeout = assert.rejects(relay.ensureBulkConnected(), /数据通道连接超时/);
  await flush();
  assert.equal(sockets.length, countBeforeIdle + 1);
  t.mock.timers.tick(6_000);
  await bulkTimeout;
  assert.equal(relay.bulkConnected, false);

  const bulk2Promise = relay.ensureBulkConnected();
  await flush();
  const bulkSock2 = sockets.at(-1)!;
  bulkSock2.open();
  await bulk2Promise;
  assert.equal(relay.bulkConnected, true);

  // 4. Control heartbeat timeout also tears down the live bulk socket.
  t.mock.timers.tick(45_000);
  await flush();
  assert.equal(relay.controlConnected, false);
  assert.equal(relay.bulkConnected, false, "control disconnect clears existing bulk lane");
  assert.ok(bulkSock2.closedCount >= 1);
});

test("large control packet uses async backpressure, lets ping and small frames preempt, refreshes liveness on inbound frames, and allows 75s chunk reassembly", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1000 });
  const sockets: FixtureSocket[] = [];
  t.mock.method(globalThis, "WebSocket", function () {
    const s = new FixtureSocket();
    sockets.push(s);
    return s;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, ticket: "fixture" }));

  const peerRoot = mkdtempSync(join(tmpdir(), "deepbot-relay-peer-"));
  t.after(() => rmSync(peerRoot, { recursive: true, force: true }));
  const peerIdentity = new HostIdentityStore(peerRoot, { DEEPBOT_HOST_GUARD_DIR: peerRoot }).ensureIdentity();

  const disconnects: string[] = [];
  const relay = fixtureRelay(t, { onControlDisconnected: (_code, reason) => { disconnects.push(reason); } });
  const localIdentity = relay["identity"];

  const ctrl = relay.connectControl();
  await flush();
  const ws = sockets[0]!;
  ws.trackBuffered = true;
  ws.open();
  await ctrl;

  const peerDevice: DeviceDirectoryEntry = {
    hostId: peerIdentity.hostId,
    deviceId: peerIdentity.deviceId,
    accountId: "fixture",
    label: "Peer",
    platform: "darwin",
    signPubKey: peerIdentity.signPubKey,
    boxPubKey: peerIdentity.boxPubKey,
    pubKeyFingerprint: peerIdentity.pubKeyFingerprint,
    online: true,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  };
  ws.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ type: "directory.state", devices: [peerDevice], leases: [] }),
  }));
  // Mark peer as chunk-capable via a v2 directory.page packet.
  const capEnvelope = sealJsonEnvelope({
    payload: { kind: "directory.page", requestId: "dir-1", seq: 1, label: "Peer", bots: [] } satisfies ControlPacket,
    accountId: "fixture",
    fromHostId: peerIdentity.hostId,
    toHostId: localIdentity.hostId,
    seq: 1,
    purpose: "ctrl:directory.page",
    senderSignPrivKey: peerIdentity.signPrivKey,
    recipientBoxPubKey: localIdentity.boxPubKey,
  });
  ws.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ type: "relay", fromHostId: peerIdentity.hostId, toHostId: localIdentity.hostId, envelope: capEnvelope }),
  }));

  // 1. Send a ~600 KB attachment command that splits into ~7 chunks.
  const largeB64 = Buffer.alloc(450 * 1024, 0x61).toString("base64");
  const bigPacket: ControlPacket = {
    kind: "command.fwd",
    requestId: "req-big-img",
    command: {
      type: "message.send-images",
      requestId: "cmd-big-img",
      botId: "bot-1",
      threadId: "dm:bot-1",
      text: "大图测试",
      images: [{ name: "big.png", data: largeB64 }],
    },
  };
  relay.sendControlPacket(peerIdentity.hostId, bigPacket, "req-big-img");
  await flush();

  // Backpressure must hold back remaining chunks once bufferedAmount exceeds low-water mark.
  const initialSentCount = ws.sent.length;
  assert.ok(initialSentCount >= 1 && initialSentCount < 5, `expected backpressure to pause chunk flood, got ${initialSentCount} frames immediately`);

  // 2. While chunks are paused by backpressure, both lightweight control frames and heartbeat ping preempt remaining chunks.
  relay.sendControlPacket(peerIdentity.hostId, { kind: "preview.credit", requestId: "prv-1", next: 1 }, "prv-1");
  const afterSmall = JSON.parse(ws.sent.at(-1)!);
  assert.equal(afterSmall.requestId, "prv-1", "lightweight control frame must preempt queued chunks");

  t.mock.timers.tick(15_000);
  const pingIdx = ws.sent.findIndex((raw) => JSON.parse(raw).type === "ping");
  assert.ok(pingIdx > 0, "ping must be sent while chunked upload is paused");

  // 3. Slowly drain chunks across 50s without receiving a pong: active chunk drain must not false-kill heartbeat.
  for (let step = 0; step < 6; step += 1) {
    ws.drain(256 * 1024);
    t.mock.timers.tick(8_000);
    await flush();
  }
  assert.equal(relay.controlConnected, true, "slow chunk upload must not trigger false heartbeat timeout");
  assert.deepEqual(disconnects, []);

  // 4. Valid inbound control frames (non-pong, e.g. directory.state) refresh control liveness.
  ws.drain(1024 * 1024);
  await flush();
  ws.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ type: "directory.state", devices: [peerDevice], leases: [] }),
  }));
  t.mock.timers.tick(30_000);
  assert.equal(relay.controlConnected, true, "valid inbound directory.state refreshes control liveness");

  // 5. ControlChunks reassembly timeout is aligned with 75s attachment RPC timeout (> 60s).
  const chunks = new ControlChunks();
  const part0 = Buffer.from('{"kind":"command.res","requestId":"r1","seq":1,').toString("base64");
  const part1 = Buffer.from('"ok":true}').toString("base64");
  assert.equal(chunks.receive("peer-a", { kind: "control.chunk", streamId: "s-70s", index: 0, count: 2, data: part0 }), undefined);
  t.mock.timers.tick(70_000);
  const reassembled = chunks.receive("peer-a", { kind: "control.chunk", streamId: "s-70s", index: 1, count: 2, data: part1 });
  assert.deepEqual(reassembled, { kind: "command.res", requestId: "r1", seq: 1, ok: true });
});

test("ensureBulkConnected probes idle bulk socket before reuse and replaces unresponsive half-open lane", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1000 });
  const sockets: FixtureSocket[] = [];
  t.mock.method(globalThis, "WebSocket", function () {
    const s = new FixtureSocket();
    sockets.push(s);
    return s;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, ticket: "fixture" }));
  const relay = fixtureRelay(t, {});

  const ctrl = relay.connectControl();
  await flush();
  sockets[0]!.open();
  await ctrl;

  const bulk1Promise = relay.ensureBulkConnected();
  await flush();
  const bulk1 = sockets[1]!;
  bulk1.open();
  assert.equal(await bulk1Promise, bulk1);

  // Idle for 11s -> ensureBulkConnected probes with ping; pong lets it reuse bulk1.
  t.mock.timers.tick(11_000);
  const reusePromise = relay.ensureBulkConnected();
  await flush();
  assert.ok(bulk1.sent.some((m) => JSON.parse(m).type === "ping"), "idle bulk reuse must send liveness ping");
  bulk1.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong" }) }));
  assert.equal(await reusePromise, bulk1, "responsive bulk socket is reused");

  // Idle again for 11s -> half-open bulk1 ignores probe -> times out in 3s and opens bulk2.
  t.mock.timers.tick(11_000);
  const replacePromise = relay.ensureBulkConnected();
  await flush();
  t.mock.timers.tick(3_000);
  await flush();
  assert.ok(bulk1.closedCount >= 1, "unresponsive bulk socket must be closed");
  const bulk2 = sockets[2]!;
  assert.ok(bulk2, "replacement bulk socket must be opened");
  bulk2.open();
  assert.equal(await replacePromise, bulk2);
});

test("bulk channel notifies onBulkDisconnected, refreshes liveness on valid binary chunks, and applies backpressure in sendPreviewChunk", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1000 });
  const sockets: FixtureSocket[] = [];
  t.mock.method(globalThis, "WebSocket", function () {
    const s = new FixtureSocket();
    sockets.push(s);
    return s;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, ticket: "fixture" }));

  const peerRoot = mkdtempSync(join(tmpdir(), "deepbot-relay-bulk-peer-"));
  t.after(() => rmSync(peerRoot, { recursive: true, force: true }));
  const peerIdentity = new HostIdentityStore(peerRoot, { DEEPBOT_HOST_GUARD_DIR: peerRoot }).ensureIdentity();

  const bulkDisconnects: string[] = [];
  let receivedChunks = 0;
  const relay = fixtureRelay(t, {
    onBulkDisconnected: (reason) => { bulkDisconnects.push(reason); },
    onBulkChunk: () => { receivedChunks += 1; },
  });
  const localIdentity = relay["identity"];

  const ctrl = relay.connectControl();
  await flush();
  const ctrlSock = sockets[0]!;
  ctrlSock.open();
  await ctrl;

  ctrlSock.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({
      type: "directory.state",
      devices: [{
        hostId: peerIdentity.hostId,
        deviceId: peerIdentity.deviceId,
        accountId: "fixture",
        label: "Peer",
        platform: "darwin",
        signPubKey: peerIdentity.signPubKey,
        boxPubKey: peerIdentity.boxPubKey,
        pubKeyFingerprint: peerIdentity.pubKeyFingerprint,
        online: true,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
      }],
      leases: [],
    }),
  }));

  const bulkP = relay.ensureBulkConnected();
  await flush();
  const bulkSock = sockets[1]!;
  bulkSock.open();
  await bulkP;

  // 1. Valid inbound binary chunk refreshes bulk liveness (survives 50s without bulk pong while control stays alive).
  t.mock.timers.tick(30_000);
  ctrlSock.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong" }) }));
  const frame = sealBinaryChunk({
    chunk: Buffer.from("hello"),
    accountId: "fixture",
    fromHostId: peerIdentity.hostId,
    toHostId: localIdentity.hostId,
    streamId: "s-1",
    channel: "preview",
    seq: 1,
    chunkIndex: 0,
    totalChunks: 1,
    senderSignPrivKey: peerIdentity.signPrivKey,
    recipientBoxPubKey: localIdentity.boxPubKey,
  });
  bulkSock.dispatchEvent(new MessageEvent("message", {
    data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength),
  }));
  assert.equal(receivedChunks, 1);
  t.mock.timers.tick(20_000);
  assert.equal(relay.bulkConnected, true, "inbound binary chunk refreshed bulk activity");
  assert.deepEqual(bulkDisconnects, []);

  // 2. sendPreviewChunk respects bufferedAmount backpressure and fails if bulk socket drops while waiting.
  bulkSock.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong" }) }));
  bulkSock.bufferedAmount = 600 * 1024;
  const sendTask = relay.sendPreviewChunk(peerIdentity.hostId, "s-2", 0, 1, Buffer.from("chunk"), () => true);
  await flush();
  t.mock.timers.tick(15);
  await flush();
  // Drop bulk while sendPreviewChunk is waiting for backpressure to drain -> fails fast and fires onBulkDisconnected once.
  bulkSock.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "BULK_DROP" }));
  t.mock.timers.tick(15);
  await assert.rejects(sendTask, /文件连接已断开/);
  assert.deepEqual(bulkDisconnects, ["BULK_DROP"]);

  // 3. Internal resetBulk does not fire onBulkDisconnected.
  const bulk2P = relay.ensureBulkConnected();
  await flush();
  sockets[2]!.open();
  await bulk2P;
  const gen = relay.currentBulkGeneration;
  relay.resetBulk("retry-reset", gen);
  assert.equal(relay.bulkConnected, false);
  assert.deepEqual(bulkDisconnects, ["BULK_DROP"], "internal resetBulk does not emit external disconnect callback");
});
