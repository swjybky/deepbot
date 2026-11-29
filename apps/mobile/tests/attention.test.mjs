import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CoordinatorServer } from "../../../packages/coordinator/src/server.ts";
import { DeepBotApp } from "../../../packages/agent/src/runtime/app.ts";
import { T3CodeConnector } from "../../../packages/agent/src/connectors/t3code.ts";
import { startT3Fixture } from "../../../packages/agent/test/fixtures/t3-mcp.mjs";
import { createDeterministicTestModels } from "../../../packages/agent/test/multihost-models.ts";
import { loginDevice } from "../../../packages/agent/src/multihost/device-session.ts";
import { deviceIdentity, signChallenge } from "../ui/crypto.ts";
import { coordinatorPost, DeviceRelay } from "../ui/relay.ts";
import {
  attentionSourceNote,
  buildMobileTimeline,
  disambiguatedOptions,
  formatQuestionSelectionSummary,
  isQuestionFormValid,
  mergeAttentions,
} from "../ui/attentions.ts";

async function until(fn, label = "condition") {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test("mobile attention helpers merge timelines, fallback on legacy PCs, disambiguate options and validate forms", () => {
  const askAtt = {
    id: "att-1",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    kind: "decision",
    question: "选哪个分支？",
    options: ["开发分支"],
    state: "open",
    createdAt: 100,
    remoteRequest: {
      kind: "question",
      questions: [{ id: "branch", question: "选哪个分支？", options: [{ label: "开发分支", value: "dev" }], allowCustomAnswer: false }],
    },
  };
  const resolvedByBot = {
    id: "att-old",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    kind: "decision",
    question: "旧问题？",
    options: ["是"],
    state: "resolved",
    value: "是",
    answeredVia: { kind: "bot", messageIds: ["m1"] },
    createdAt: 50,
  };
  const outOfWindowOpen = {
    id: "att-oow",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    kind: "decision",
    question: "窗口外待答问题？",
    options: ["继续", "暂停"],
    state: "open",
    createdAt: 20,
  };
  const lines = [
    { id: "m-ask", mine: false, kind: "ask", text: "选哪个分支？", time: 100, attentionId: "att-1" },
    { id: "m-ask-dup", mine: false, kind: "ask", text: "选哪个分支？", time: 105, attentionId: "att-1" },
    { id: "m-text", mine: true, kind: "text", text: "补充说明", time: 110 },
  ];

  // Replaces matching ask message with interactive card once and surfaces out-of-window open cards.
  const timeline = buildMobileTimeline(lines, mergeAttentions([outOfWindowOpen, resolvedByBot], [askAtt]));
  assert.deepEqual(timeline.map(i => i.id), ["attention:att-oow", "attention:att-1", "message:m-text"]);
  assert.equal(timeline[1].attention?.id, "att-1");

  // Legacy PC compatibility: when PC omits attentions, ask message still shows as a message bubble.
  const legacyTimeline = buildMobileTimeline(lines, []);
  assert.equal(legacyTimeline.filter(i => Boolean(i.line)).length, 3);
  assert.equal(legacyTimeline[0].line?.text, "选哪个分支？");

  // Option label disambiguation & multi-question form validation.
  const qDup = {
    id: "q1",
    question: "重复项",
    options: [
      { label: "同名", value: "v1", description: "说明一" },
      { label: "同名", value: "v2" },
    ],
  };
  assert.deepEqual(
    disambiguatedOptions(qDup).map(o => o.label),
    ["同名（1）", "同名（2）"],
  );
  const questions = [
    { id: "q1", question: "必选", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], multiSelect: true, required: true },
    { id: "q2", question: "可选", options: [{ label: "C", value: "c" }], required: false },
    { id: "q3", question: "带默认", options: [{ label: "D", value: "d" }], initialAnswer: "d", required: true },
  ];
  assert.equal(isQuestionFormValid(questions, {}), false);
  assert.equal(isQuestionFormValid(questions, { q1: ["a", "b"] }), true);
  assert.equal(formatQuestionSelectionSummary(questions, { q1: ["a", "b"], q3: ["d"] }), "A / B / D");
  assert.equal(attentionSourceNote(resolvedByBot), "由 Bot 按你的消息代选");
  assert.equal(attentionSourceNote({ ...resolvedByBot, answeredVia: { kind: "card" } }), undefined);
});

test("Android DeviceRelay receives T3 question options via delta & history and submits structured answers end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-att-"));
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  const t3Fixture = await startT3Fixture({ root: dir });
  let pc, link;
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "phone@example.test", password = "isolated-account";
    server.auth.provisionAccount(email, password);
    const id = await deviceIdentity("Android 手机");
    const post = coordinatorPost(coordinatorUrl);
    const credentials = await loginDevice(id, { coordinatorUrl, email, password }, post, challenge => signChallenge(id, challenge));
    let online = [], connected = false;
    const packets = [];
    link = new DeviceRelay({ identity: id, credentials }, {
      directory(list) { online = list; connected = true; },
      disconnected() { connected = false; },
      packet(from, packet) { packets.push({ from, packet }); },
      revoked() {},
    });
    link.start();
    await until(() => connected, "phone relay connected");

    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
    const t3 = new T3CodeConnector({ dataDir: join(dir, "t3"), url: t3Fixture.url, token: "secret", pollMs: 0 });
    pc = await DeepBotApp.open({
      dataDir: join(dir, "pc"),
      provider: "test",
      modelId: "test-model",
      tickMs: 20,
      debounceMs: 10,
      hostGuardEnv: env,
      multihost: { env },
      connectors: [t3],
      models: createDeterministicTestModels("PC").models,
      emit() {},
    });
    await pc.command({ type: "account.login", requestId: "pc-login", coordinatorUrl, email, password, deviceLabel: "PC" });
    const host = (await until(() => online.find(h => h.online), "PC host online")).hostId;
    const listing = await link.request(host, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previews: true });
    assert.equal(listing.kind, "directory.page");
    const bot = listing.bots.find(b => b.id === "xiaocai");
    assert.ok(bot);

    const forward = (command, epoch = bot.ownerEpoch) =>
      link.request(host, { kind: "command.fwd", requestId: randomUUID(), command, expectedEpoch: epoch });
    const watchId = randomUUID();
    const initial = await forward({ type: "message.history", requestId: watchId, threadId: bot.threadId, limit: 10 });
    assert.equal(initial.ok, true);

    // Launch real T3 WAIT_QUESTION work on PC -> Android should receive structured question card in thread.delta AND message.history.
    const work = await pc.createWork("xiaocai", {
      title: "手机端选分支",
      goal: "WAIT_QUESTION 请让用户选择分支",
      criteria: ["完成选择"],
      assignee: "t3code",
    }, "mob-t3-q");

    const pushedDelta = await until(
      () => packets.find(({ packet: p }) =>
        p.kind === "event.push" &&
        p.stream?.requestId === watchId &&
        p.event.attentions?.some(a => a.workId === work.id && a.remoteRequest?.kind === "question" && a.state === "open"),
      ),
      "thread.delta with open T3 question options",
    );
    const qDelta = pushedDelta.packet.event.attentions.find(a => a.workId === work.id && a.remoteRequest?.kind === "question");
    assert.equal(qDelta.remoteRequest.questions[0].options[0].label, "开发分支");

    const reloaded = await forward({ type: "message.history", requestId: randomUUID(), threadId: bot.threadId, limit: 10 });
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.event.type, "message.history.loaded");
    const qHistory = reloaded.event.attentions?.find(a => a.id === qDelta.id);
    assert.ok(qHistory);
    assert.equal(qHistory.remoteRequest?.kind, "question");

    // Stale expectedEpoch fails safely before reaching ledger.
    const staleRes = await forward({
      type: "attention.reply",
      requestId: "mob-stale",
      attentionId: qDelta.id,
      value: "开发分支",
      answers: { branch: ["dev"] },
    }, bot.ownerEpoch + 1);
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.error, "EPOCH_STALE");

    // Valid attention.reply resolves card & forwards structured answer to T3 fixture.
    const replyRes = await forward({
      type: "attention.reply",
      requestId: "mob-ans-1",
      attentionId: qDelta.id,
      value: "开发分支",
      answers: { branch: ["dev"] },
    });
    assert.equal(replyRes.ok, true);

    await until(() => t3Fixture.state.replies.length === 1, "T3 fixture receives mobile answer");
    assert.deepEqual(t3Fixture.state.replies[0].answers, { branch: ["dev"] });
    await until(async () => {
      const snap = await pc.ledgerSnapshot();
      const att = snap.data.attentions.find(a => a.id === qDelta.id);
      const curWork = snap.data.works.find(w => w.id === work.id);
      return att?.state === "resolved" && curWork?.phase === "running";
    }, "attention resolved and work resumed");

    const after = await pc.ledgerSnapshot();
    const resolvedAtt = after.data.attentions.find(a => a.id === qDelta.id);
    assert.equal(resolvedAtt.value, "开发分支");
    assert.deepEqual(resolvedAtt.answeredVia, { kind: "card" });

    // Duplicate mobile click on resolved card is rejected cleanly.
    const dupRes = await forward({
      type: "attention.reply",
      requestId: "mob-ans-dup",
      attentionId: qDelta.id,
      value: "开发分支",
      answers: { branch: ["dev"] },
    });
    assert.equal(dupRes.ok, false);

    // Approval & external cards sync with accurate kinds and safe boundaries over mobile protocol.
    await pc.acceptReport({
      id: "mob-apr",
      assignmentId: work.assignmentId,
      kind: "permission",
      text: "允许运行命令？",
      createdAt: Date.now(),
      remoteRequest: { kind: "approval", options: ["批准", "拒绝"] },
    });
    await pc.acceptReport({
      id: "mob-ext",
      assignmentId: work.assignmentId,
      kind: "permission",
      text: "请在 T3 Code 处理",
      createdAt: Date.now(),
      remoteRequest: { kind: "external" },
    });
    const hist2 = await forward({ type: "message.history", requestId: randomUUID(), threadId: bot.threadId, limit: 10 });
    const aprCard = hist2.event.attentions?.find(a => a.id === "report-attention:mob-apr");
    const extCard = hist2.event.attentions?.find(a => a.id === "report-attention:mob-ext");
    assert.equal(aprCard?.remoteRequest?.kind, "approval");
    assert.deepEqual(aprCard?.remoteRequest?.options, ["批准", "拒绝"]);
    assert.equal(extCard?.remoteRequest?.kind, "external");

    const extReply = await forward({
      type: "attention.reply",
      requestId: "mob-ext-bad",
      attentionId: extCard.id,
      value: "批准",
    });
    assert.equal(extReply.ok, false);
    assert.match(extReply.error ?? "", /T3 Code 处理/);

    const badAprReply = await forward({
      type: "attention.reply",
      requestId: "mob-apr-bad",
      attentionId: aprCard.id,
      value: "随便选",
    });
    assert.equal(badAprReply.ok, false);
    assert.match(badAprReply.error ?? "", /批准或拒绝/);
  } finally {
    link?.stop();
    await pc?.close();
    await t3Fixture.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
