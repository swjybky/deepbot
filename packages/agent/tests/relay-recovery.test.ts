import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush, setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { HostIdentityStore } from "../src/multihost/identity.ts";
import { RelayClient, type RelayClientCallbacks } from "../src/multihost/relay-client.ts";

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
  sent: string[] = [];
  closedCount = 0;

  open() {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  send(data: string | ArrayBufferView | Blob | ArrayBufferLike) {
    if (typeof data === "string") this.sent.push(data);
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
