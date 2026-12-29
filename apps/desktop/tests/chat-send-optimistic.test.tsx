import { expect, open, test } from "nsh/test";
import type { HostMessage } from "../../../packages/agent/src/protocol";
import { guestRequestId } from "../../../packages/agent/src/shared/guest-request";
import {
  clientRequestId,
  clearThreadSendEntrances,
  consumeSendEntrance,
  consumedSendEntranceCount,
  discardPendingSend,
  failPendingSend,
  hasPendingEntrance,
  pendingSendsForThread,
  reconcilePendingSends,
  resetPendingSendsForTests,
  retryPendingSend,
  rowKeyForMessage,
  sendSeqForMessage,
  stageMessageSend,
} from "../ui/state/pending-sends";
import { setAgentTransport } from "../ui/services/agent";

const desktop = { width: 1200, height: 760, platform: "linux" } as const;

function sentCommands(app: Awaited<ReturnType<typeof open>>): HostMessage[] {
  const raw = app.storage().commands;
  return raw ? (JSON.parse(raw) as HostMessage[]) : [];
}

function sendRequests(app: Awaited<ReturnType<typeof open>>): Extract<HostMessage, { type: "message.send" }>[] {
  return sentCommands(app).filter((c): c is Extract<HostMessage, { type: "message.send" }> => c.type === "message.send");
}

async function readMetrics(app: Awaited<ReturnType<typeof open>>, rowKey = ""): Promise<{ entranceCount: number; hasPendingEntrance: boolean }> {
  await app.host.send("read-metrics", rowKey);
  const raw = app.storage().metrics;
  return raw ? (JSON.parse(raw) as { entranceCount: number; hasPendingEntrance: boolean }) : { entranceCount: -1, hasPendingEntrance: false };
}

test("pending-sends unit: unified text staging, one-shot entrance token, retry without re-animating, and reconcile", () => {
  const dispatched: HostMessage[] = [];
  setAgentTransport({
    start() {},
    send(line) { dispatched.push(JSON.parse(line) as HostMessage); },
    next: () => new Promise(() => {}),
  });
  resetPendingSendsForTests();

  const req1 = stageMessageSend({
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    text: "先上屏消息",
    minCreatedAt: Date.now() + 30_000,
  });

  const pending = pendingSendsForThread("dm:xiaocai");
  expect(pending).toHaveLength(1);
  expect(pending[0]?.requestId).toBe(req1);
  expect(pending[0]?.status).toBe("sending");
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]?.type).toBe("message.send");

  const rowKey = rowKeyForMessage({ id: "srv-1", requestId: req1 });
  expect(rowKey).toBe(`send:${pending[0]!.clientKey}`);
  expect(sendSeqForMessage({ requestId: req1 })).toBe(1);

  // Entrance token is strictly one-shot and does not fire for historical rows.
  expect(consumeSendEntrance("message:seed-1")).toBe(false);
  expect(hasPendingEntrance(rowKey)).toBe(true);
  expect(consumeSendEntrance(rowKey)).toBe(true);
  expect(consumeSendEntrance(rowKey)).toBe(false);
  expect(consumedSendEntranceCount()).toBe(1);

  // Failing and retrying keeps the same requestId and does not re-arm entrance animation.
  failPendingSend(req1, "发送失败");
  expect(pendingSendsForThread("dm:xiaocai")[0]?.status).toBe("failed");
  const retriedId = retryPendingSend(req1);
  expect(retriedId).toBe(req1);
  expect(pendingSendsForThread("dm:xiaocai")[0]?.status).toBe("sending");
  expect(hasPendingEntrance(rowKey)).toBe(false);
  expect(consumeSendEntrance(rowKey)).toBe(false);

  // Persisted message with same requestId reconciles cleanly and keeps the exact rowKey.
  reconcilePendingSends([
    { id: "srv-1", threadId: "dm:xiaocai", author: { kind: "person", id: "me" }, kind: "text", text: "先上屏消息", createdAt: Date.now() + 31_000, requestId: req1 },
  ]);
  expect(pendingSendsForThread("dm:xiaocai")).toHaveLength(0);
  expect(rowKeyForMessage({ id: "srv-1", requestId: req1 })).toBe(rowKey);

  // Clearing thread entrances drops any unconsumed tokens cleanly.
  const req2 = stageMessageSend({ botId: "xiaocai", threadId: "dm:xiaocai", text: "未消费即切换" });
  const key2 = rowKeyForMessage({ id: "srv-2", requestId: req2 });
  expect(hasPendingEntrance(key2)).toBe(true);
  clearThreadSendEntrances("dm:xiaocai");
  expect(hasPendingEntrance(key2)).toBe(false);
  discardPendingSend(req2);
  resetPendingSendsForTests();
});

test("guest retry keeps its original request and only its own grant echo clears the pending send", () => {
  const dispatched: HostMessage[] = [];
  setAgentTransport({
    start() {},
    send(line) { dispatched.push(JSON.parse(line) as HostMessage); },
    next: () => new Promise(() => {}),
  });
  resetPendingSendsForTests();
  const threadId = "peer/share%3Aguest/dm:test";
  const requestId = stageMessageSend({ botId: "peer/share%3Aguest/test", threadId, grantId: "guest", text: "你好" });
  const pending = pendingSendsForThread(threadId)[0]!;
  const echo = {
    id: "msg", threadId, author: { kind: "person", id: "acct:guest" }, kind: "text",
    text: "你好", createdAt: Date.now(), requestId: guestRequestId("guest", requestId),
  } as const;
  failPendingSend(requestId, "连接断开");
  reconcilePendingSends([{ ...echo, requestId: guestRequestId("other", requestId) }]);
  expect(retryPendingSend(requestId)).toBe(requestId);
  expect(dispatched.map(c => c.requestId)).toEqual([requestId, requestId]);
  reconcilePendingSends([echo]);
  expect(pendingSendsForThread(threadId)).toHaveLength(0);
  expect(rowKeyForMessage(echo)).toBe(`send:${pending.clientKey}`);
  expect(clientRequestId(echo)).toBe(requestId);
  resetPendingSendsForTests();
});

test("optimistic send renders immediately with clean bubble, clears composer, and deduplicates on delta/snapshot confirm", async () => {
  const app = await open("../ChatSendFixture.tsx", desktop);
  await app.waitFor("id:message-seed-2");

  // Initial history load must never trigger entrance animations.
  expect((await readMetrics(app)).entranceCount).toBe(0);

  // Send a plain text message; backend holds it without replying yet.
  await app.type("id:composer-input", "立即上屏测试");
  await app.press("id:composer-send");

  const [cmd] = sendRequests(app);
  if (!cmd) throw new Error("Expected message.send command");

  // Immediately visible in right-side bubble, input cleared, clean state (no spinner or "正在发送…").
  await app.waitFor(`id:message-pending-${cmd.requestId}`);
  expect(app.shows("text:立即上屏测试")).toBe(true);
  expect(app.value("id:composer-input")).toBe("");
  expect(app.shows("text:正在发送…")).toBe(false);
  expect(app.shows(`id:pending-failed-${cmd.requestId}`)).toBe(false);
  expect((await readMetrics(app)).entranceCount).toBe(1);

  // Confirm via thread.delta -> seamlessly reconciles to server id with zero duplicates and no re-animation.
  await app.host.send("confirm-send", { requestId: cmd.requestId, id: "srv-opt-1" });
  await app.waitFor("id:message-srv-opt-1");
  expect(app.count("text:立即上屏测试")).toBe(1);
  expect(app.shows(`id:message-pending-${cmd.requestId}`)).toBe(false);
  expect((await readMetrics(app)).entranceCount).toBe(1);

  // Subsequent snapshot refresh must neither duplicate nor re-trigger entrance animation.
  await app.host.send("refresh-snapshot");
  expect(app.count("text:立即上屏测试")).toBe(1);
  expect((await readMetrics(app)).entranceCount).toBe(1);
});

test("rapid consecutive sends preserve exact order across out-of-clock confirmation and clock-skewed history", async () => {
  const futureSeed = Date.now() + 60_000;
  const app = await open("../ChatSendFixture.tsx", {
    ...desktop,
    host: { params: { seedTimestamp: futureSeed } },
  });
  await app.waitFor("id:message-seed-2");

  // Rapidly send 3 messages before backend confirms any of them.
  for (const label of ["快发第一条", "快发第二条", "快发第三条"]) {
    await app.type("id:composer-input", label);
    await app.press("id:composer-send");
  }
  const cmds = sendRequests(app);
  expect(cmds).toHaveLength(3);
  const [c1, c2, c3] = cmds;

  const assertOrder = () => {
    const texts = app.texts();
    const iSeed = texts.indexOf("历史回复消息");
    const i1 = texts.indexOf("快发第一条");
    const i2 = texts.indexOf("快发第二条");
    const i3 = texts.indexOf("快发第三条");
    expect(iSeed).toBeGreaterThanOrEqual(0);
    expect(i1).toBeGreaterThan(iSeed);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
  };

  // Order is preserved immediately while all 3 are in-flight (even with future seed timestamp).
  await app.waitFor(`id:message-pending-${c3!.requestId}`);
  assertOrder();
  expect((await readMetrics(app)).entranceCount).toBe(3);

  // Confirm first message with a server timestamp LATER than c2 & c3's staged timestamps: c1 must stay BEFORE c2 & c3!
  await app.host.send("confirm-send", {
    requestId: c1!.requestId,
    id: "srv-rapid-1",
    createdAt: futureSeed + 5000,
  });
  await app.waitFor("id:message-srv-rapid-1");
  assertOrder();

  // Fail second message and confirm third message with an even later timestamp -> order remains [c1, c2(failed), c3].
  await app.host.send("fail-send", { requestId: c2!.requestId, message: "临时发送超时" });
  await app.waitFor(`id:pending-failed-${c2!.requestId}`);
  await app.host.send("confirm-send", {
    requestId: c3!.requestId,
    id: "srv-rapid-3",
    createdAt: futureSeed + 6000,
  });
  await app.waitFor("id:message-srv-rapid-3");
  assertOrder();

  // Retry second message -> confirm via snapshot -> zero duplicates.
  await app.press(`id:pending-retry-${c2!.requestId}`);
  await app.host.send("confirm-send", {
    requestId: c2!.requestId,
    id: "srv-rapid-2",
    createdAt: futureSeed + 5500,
    via: "snapshot",
  });
  await app.waitFor("id:message-srv-rapid-2");
  expect(app.count("text:快发第一条")).toBe(1);
  expect(app.count("text:快发第二条")).toBe(1);
  expect(app.count("text:快发第三条")).toBe(1);
  assertOrder();
  // Retrying and confirming must never replay entrance animations.
  expect((await readMetrics(app)).entranceCount).toBe(3);
});

test("failed text send shows beside-bubble prompt and one-click retry, preserves new draft, and supports discard", async () => {
  const app = await open("../ChatSendFixture.tsx", desktop);
  await app.waitFor("id:message-seed-2");

  await app.type("id:composer-input", "将会失败的消息");
  await app.press("id:composer-send");
  const [cmd] = sendRequests(app);
  if (!cmd) throw new Error("Expected initial send command");
  await app.waitFor(`id:message-pending-${cmd.requestId}`);

  // Backend rejects the send -> beside-bubble failure & retry button + error detail appear.
  await app.host.send("fail-send", { requestId: cmd.requestId, message: "后端连接超时，请重试" });
  await app.waitFor(`id:pending-failed-${cmd.requestId}`);
  expect(app.shows(`id:pending-retry-${cmd.requestId}`)).toBe(true);
  expect(app.shows(`id:pending-discard-${cmd.requestId}`)).toBe(true);
  expect(app.shows("text:后端连接超时，请重试")).toBe(true);

  // User types a new draft while the failed bubble sits above; switching bots preserves both without re-animating.
  await app.type("id:composer-input", "保留的草稿内容");
  await app.press("id:bot-other");
  await app.waitFor("id:message-other-1");
  await app.press("id:bot-xiaocai");
  await app.waitFor(`id:pending-failed-${cmd.requestId}`);
  expect(app.value("id:composer-input")).toBe("保留的草稿内容");
  expect((await readMetrics(app)).entranceCount).toBe(1);

  // One-click retry immediately hides failure UI, reuses the same requestId, and keeps draft untouched.
  await app.press(`id:pending-retry-${cmd.requestId}`);
  await app.waitFor(`id:pending-failed-${cmd.requestId}`, { state: "gone" });
  const retried = sendRequests(app).at(-1);
  expect(retried?.requestId).toBe(cmd.requestId);
  expect(app.value("id:composer-input")).toBe("保留的草稿内容");

  // Confirm retry -> aligns cleanly with zero duplicates.
  await app.host.send("confirm-send", { requestId: cmd.requestId, id: "srv-retried-1" });
  await app.waitFor("id:message-srv-retried-1");
  expect(app.count("text:将会失败的消息")).toBe(1);
  expect(app.value("id:composer-input")).toBe("保留的草稿内容");
  expect((await readMetrics(app)).entranceCount).toBe(1);

  // Another send fails and user clicks discard -> bubble disappears cleanly.
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "失败后移除的消息");
  await app.press("id:composer-send");
  const secondCmd = sendRequests(app).at(-1)!;
  await app.host.send("fail-send", { requestId: secondCmd.requestId, message: "发送被拒绝" });
  await app.waitFor(`id:pending-failed-${secondCmd.requestId}`);
  await app.press(`id:pending-discard-${secondCmd.requestId}`);
  await app.waitFor(`id:pending-failed-${secondCmd.requestId}`, { state: "gone" });
  expect(app.shows("text:失败后移除的消息")).toBe(false);
});

test("bot switching, snapshot refresh, and reducedMotion never falsely trigger or break entrance animation", async () => {
  for (const reducedMotion of [false, true]) {
    const app = await open("../ChatSendFixture.tsx", { ...desktop, reducedMotion });
    await app.waitFor("id:message-seed-2");

    // Switching bots and refreshing snapshots before any send keeps entrance count at 0.
    await app.press("id:bot-other");
    await app.waitFor("id:message-other-1");
    await app.press("id:bot-xiaocai");
    await app.waitFor("id:message-seed-2");
    await app.host.send("refresh-snapshot");
    expect((await readMetrics(app)).entranceCount).toBe(0);

    // Send one message, confirm it, switch away and back, refresh snapshot -> entrance consumed exactly once.
    await app.type("id:composer-input", `动效测试-${reducedMotion ? "reduced" : "normal"}`);
    await app.press("id:composer-send");
    const cmd = sendRequests(app).at(-1)!;
    await app.waitFor(`id:message-pending-${cmd.requestId}`);
    expect((await readMetrics(app)).entranceCount).toBe(1);

    await app.host.send("confirm-send", { requestId: cmd.requestId, id: "srv-anim-1" });
    await app.waitFor("id:message-srv-anim-1");
    await app.press("id:bot-other");
    await app.waitFor("id:message-other-1");
    await app.press("id:bot-xiaocai");
    await app.waitFor("id:message-srv-anim-1");
    await app.host.send("refresh-snapshot");
    expect((await readMetrics(app)).entranceCount).toBe(1);
    expect(app.count(`text:动效测试-${reducedMotion ? "reduced" : "normal"}`)).toBe(1);
  }
});
