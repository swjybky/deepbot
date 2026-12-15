import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Message as ModelMessage, Model, StreamOptions, ToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";
import { T3CodeConnector } from "../src/connectors/t3code.ts";
import { startT3Fixture } from "./fixtures/t3-mcp.mjs";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function eventually(check: () => unknown | Promise<unknown>, label: string, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let error: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (e) {
      error = e;
    }
    await sleep(15);
  }
  throw new Error(`Timeout: ${label}${error ? ` (${String(error)})` : ""}`);
}

const content = (m: ModelMessage | undefined) =>
  !m ? "" : typeof m.content === "string" ? m.content : m.content.filter(x => x.type === "text").map(x => x.text).join("");
const call = (name: string, args: ToolCall["arguments"] = {}): AssistantMessage["content"] => [
  { type: "toolCall", id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args },
];
const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];

function mockModels(script: (messages: ModelMessage[]) => AssistantMessage["content"] | Promise<AssistantMessage["content"]>) {
  const model: Model<Api> = {
    id: "test-model", name: "Test model", api: "test", provider: "test", baseUrl: "http://test.invalid",
    reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = (_model: Model<Api>, context: { messages: ModelMessage[] }, options?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    const messages = structuredClone(context.messages);
    const result: AssistantMessage = {
      role: "assistant", content: [], api: "test", provider: "test", model: "test-model",
      stopReason: "stop", timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(async () => {
      events.push({ type: "start", partial: result });
      try {
        result.content = await script(messages);
        if (options?.signal?.aborted) throw new Error("aborted");
        const reason = result.content.some(c => c.type === "toolCall") ? "toolUse" : "stop";
        result.stopReason = reason;
        events.push({ type: "done", reason, message: result });
      } catch (e) {
        result.stopReason = options?.signal?.aborted ? "aborted" : "error";
        result.errorMessage = String(e);
        events.push({ type: "error", reason: result.stopReason, error: result });
      }
    });
    return events;
  };
  const models = createModels();
  models.setProvider(createProvider({
    id: "test", models: [model], api: { stream, streamSimple: stream },
    auth: { apiKey: { name: "test", login: async () => ({ type: "api_key", key: "test" }), resolve: async () => ({ auth: { apiKey: "test" } }) } },
  }));
  return models;
}

test("DeepBotApp keeps work running during T3 delegated subagent, waits on real question, and delivers ordinal:2 final result", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-subagent-rt-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const server = await startT3Fixture({ root: dataDir });
  t.after(() => server.close());

  const connector = new T3CodeConnector({ dataDir, url: server.url, token: "secret", pollMs: 0 });
  const reviewCalls: string[] = [];
  const models = mockModels(async messages => {
    const last = messages.at(-1);
    const prompt = content(messages.filter(m => m.role === "user").at(-1));
    const batch = prompt.split("\n\n当前事项看板")[0] ?? prompt;
    if (last?.role === "toolResult") return call("pass");
    if (batch.includes("派活结构化汇报")) {
      const wid = /"workId":"([^"]+)"/.exec(batch)?.[1];
      if (wid && batch.includes('"kind":"ready"')) {
        reviewCalls.push(batch);
        return call("work_review", { workId: wid, accepted: true, checks: ["子智能体运行期间保持 running", "完成后已回传最终结果并交付"], reply: "子智能体任务已验收交付：FINAL_FROM_ORDINAL_2" });
      }
      return call("pass");
    }
    return text("收到");
  });

  const app = await DeepBotApp.open({
    dataDir, models, provider: "test", modelId: "test-model", tickMs: 20, debounceMs: 10,
    storage: new MemoryStorage(), connectors: [connector], emit: () => {},
  });
  t.after(() => app.close());
  await app.command({ type: "settings.update", requestId: "folders", settings: { connectedFolders: [dataDir] } });

  const work = await app.createWork("xiaocai", {
    title: "T3 子智能体运行态与回传验收",
    goal: "LONG_RUNNING 启动子智能体并汇报结果",
    criteria: ["子智能体运行中显示 running", "完成后回传结果并交付"],
    assignee: "t3code",
  }, "subagent-rt-1");

  await eventually(async () => (await app.ledger()).data.assignments.find(a => a.workId === work.id)?.sessionRef, "T3 session attached");
  const threadId = (await app.ledger()).data.assignments.find(a => a.workId === work.id)!.sessionRef!.conversationId!;
  const run1 = server.state.threads[0]!.runs[0]!.runId;

  // 1. Parent turn 1 completes while child subagent runs -> work.phase stays "running", not "waiting" or "review".
  server.startDelegatedWait(threadId, run1, { assistantText: "已启动子智能体" });
  await eventually(
    async () => (await app.ledger()).data.works.find(w => w.id === work.id)?.progress.includes("已启动子智能体"),
    "parent turn 1 progress synced",
  );
  await sleep(120);
  assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "running");
  assert.equal(reviewCalls.length, 0, "Bot must not receive premature ready while subagent runs");

  // 2. Wakeup gap where pendingBackgroundTasks clears before ordinal:2 starts -> work.phase still stays "running".
  server.clearBackgroundTasksBeforeWakeup(threadId);
  await sleep(120);
  assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "running");
  assert.equal(reviewCalls.length, 0);

  // 3. Child completes -> T3 wakes ordinal:2 -> ordinal:2 raises a genuine user question -> work.phase becomes "waiting".
  server.wakeDelegatedRun(threadId, run1, "run-wake-2", {
    status: "running",
    questionId: "q-wake-2",
    questions: [{ id: "mode", question: "确认最终输出方式？", options: [{ label: "汇总输出", value: "summary" }], allowCustomAnswer: false }],
  });
  await eventually(
    async () => (await app.ledger()).data.attentions.some(att => att.workId === work.id && att.state === "open"),
    "question opened inside ordinal:2",
  );
  const att = (await app.ledger()).data.attentions.find(item => item.workId === work.id && item.state === "open")!;
  assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "waiting");

  // 4. User answers question -> work.phase returns to "running".
  await app.command({
    type: "attention.reply",
    requestId: "reply-q-wake-2",
    attentionId: att.id,
    value: "汇总输出",
    answers: { mode: ["summary"] },
  });
  await eventually(
    async () => (await app.ledger()).data.works.find(w => w.id === work.id)?.phase === "running",
    "work returns to running after user answers question",
  );

  // 5. ordinal:2 completes -> Bot receives ordinal:2 final text and delivers work ("done").
  server.finishDelegatedRun(threadId, "run-wake-2", { status: "completed", assistantText: "FINAL_FROM_ORDINAL_2" });
  await eventually(
    async () => (await app.ledger()).data.works.find(w => w.id === work.id)?.phase === "done",
    "work delivered after ordinal:2 completion",
  );
  assert.equal(reviewCalls.length, 1);
  assert.ok(reviewCalls[0]!.includes("FINAL_FROM_ORDINAL_2"));
  const finalMsgs = (await app.ledger()).data.messages.filter(m => m.workId === work.id && m.kind === "result");
  assert.equal(finalMsgs.length, 1);
  assert.ok(finalMsgs[0]!.text.includes("FINAL_FROM_ORDINAL_2"));
});

for (const partitioned of [true, false]) {
  test(`transient blocked waiting without open attention recovers to running on progress (partitioned=${partitioned})`, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), `deepbot-waiting-recover-${partitioned}-`));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const server = await startT3Fixture({ root: dataDir });
    t.after(() => server.close());
    const connector = new T3CodeConnector({ dataDir, url: server.url, token: "secret", pollMs: 0 });
    const app = await DeepBotApp.open({
      dataDir, partitioned, models: mockModels(async () => call("pass")),
      provider: "test", modelId: "test-model", tickMs: 20, debounceMs: 10,
      storage: new MemoryStorage(), connectors: [connector], emit: () => {},
    });
    t.after(() => app.close());

    const work = await app.createWork("xiaocai", {
      title: "瞬态阻塞恢复测试", goal: "LONG_RUNNING 恢复测试", criteria: ["恢复为 running"], assignee: "t3code",
    }, "recover-1");
    await eventually(async () => (await app.ledger()).data.assignments.find(a => a.workId === work.id)?.sessionRef, "attached");
    const assignmentId = (await app.ledger()).data.works.find(w => w.id === work.id)!.assignmentId!;

    // Transient poll-error -> blocked -> phase becomes waiting with NO open attentions.
    await app.acceptReport({
      id: `poll-error:${assignmentId}:1`,
      assignmentId,
      kind: "blocked",
      text: "The operation was aborted due to timeout",
      createdAt: Date.now(),
    });
    assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "waiting");

    // Subsequent simple progress report must restore phase to "running" when no attention is open.
    await app.acceptReport({
      id: `${assignmentId}:progress:recovered`,
      assignmentId,
      kind: "progress",
      text: "T3 Code：running",
      createdAt: Date.now(),
    });
    assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "running");

    // Genuine open attention must NOT be overwritten by a subsequent progress report.
    await app.acceptReport({
      id: `${assignmentId}:external-q`,
      assignmentId,
      kind: "question",
      text: "请确认外部步骤",
      externalUrl: "https://t3.example/thread/1",
      createdAt: Date.now(),
    });
    assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "waiting");
    await app.acceptReport({
      id: `${assignmentId}:progress:during-attention`,
      assignmentId,
      kind: "progress",
      text: "补充等待中",
      createdAt: Date.now(),
    });
    assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "waiting");
  });
}

for (const partitioned of [true, false]) {
  test(`acceptReport rejects blank ready consistently with reviewWork (partitioned=${partitioned})`, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), `deepbot-blank-ready-${partitioned}-`));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const server = await startT3Fixture({ root: dataDir });
    t.after(() => server.close());
    const connector = new T3CodeConnector({ dataDir, url: server.url, token: "secret", pollMs: 0 });
    const app = await DeepBotApp.open({
      dataDir, partitioned, models: mockModels(async () => call("pass")),
      provider: "test", modelId: "test-model", tickMs: 20, debounceMs: 10,
      storage: new MemoryStorage(), connectors: [connector], emit: () => {},
    });
    t.after(() => app.close());

    const work = await app.createWork("xiaocai", {
      title: "空白 ready 一致性测试", goal: "LONG_RUNNING 空白拦截", criteria: ["有完整结果"], assignee: "t3code",
    }, "blank-ready-1");
    await eventually(async () => (await app.ledger()).data.assignments.find(a => a.workId === work.id)?.sessionRef, "attached");
    const assignmentId = (await app.ledger()).data.works.find(w => w.id === work.id)!.assignmentId!;

    for (const blank of ["", "\n\n", "  \t\r\n "]) {
      await assert.rejects(
        () => app.acceptReport({
          id: `blank-ready:${Buffer.from(blank).toString("hex")}`,
          assignmentId,
          kind: "ready",
          text: blank,
          createdAt: Date.now(),
        }),
        /派活对象没有提交结果/,
      );
    }
    const afterBlank = (await app.ledger()).data.works.find(w => w.id === work.id)!;
    assert.equal(afterBlank.phase, "running", "blank ready must never push work into unreviewable review phase");

    // A non-blank ready report enters review and passes reviewWork cleanly.
    await app.acceptReport({
      id: "valid-ready",
      assignmentId,
      kind: "ready",
      text: "完整交付正文",
      createdAt: Date.now(),
    });
    assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "review");
    await app.reviewWork(work.id, true, ["已核对完整正文"], "验收通过：完整交付正文", "review-valid-1");
    assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "done");
  });
}

test("DeepBotApp delivers full T3 result and completes review after streaming blank first frame", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-stream-review-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const server = await startT3Fixture({ root: dataDir });
  t.after(() => server.close());

  const connector = new T3CodeConnector({ dataDir, url: server.url, token: "secret", pollMs: 0 });
  const reviewReports: string[] = [];
  const models = mockModels(async messages => {
    const last = messages.at(-1);
    const prompt = content(messages.filter(m => m.role === "user").at(-1));
    const batch = prompt.split("\n\n当前事项看板")[0] ?? prompt;
    if (last?.role === "toolResult") return call("pass");
    if (batch.includes("派活结构化汇报")) {
      const wid = /"workId":"([^"]+)"/.exec(batch)?.[1];
      if (wid && batch.includes('"kind":"ready"')) {
        reviewReports.push(batch);
        return call("work_review", {
          workId: wid,
          accepted: true,
          checks: ["已收到完整最终回复"],
          reply: "已验收通过：STREAMED_FULL_RESULT_OK",
        });
      }
      return call("pass");
    }
    return text("ok");
  });
  const app = await DeepBotApp.open({
    dataDir, partitioned: true, models, provider: "test", modelId: "test-model",
    tickMs: 20, debounceMs: 10, storage: new MemoryStorage(),
    connectors: [connector], emit: () => {},
  });
  t.after(() => app.close());

  const work = await app.createWork("xiaocai", {
    title: "T3 流式空白首帧端到端验收", goal: "LONG_RUNNING 流式首帧", criteria: ["完整交付并验收通过"], assignee: "t3code",
  }, "stream-review-1");
  await eventually(() => server.state.threads.length === 1, "t3 thread launched");
  const remote = server.state.threads[0]!;
  const run = remote.runs[0]!;
  remote.items.splice(1, 1, {
    type: "assistant_message",
    position: 59,
    itemId: "turn-item:e2e-stream:59",
    runId: run.runId,
    status: "streaming",
    text: "\n\n",
  });
  remote.thread.itemCount = 60;

  // Wait until DeepBot has polled at least twice while the item is streaming "\n\n".
  const baselineReads = server.state.readRequests.length;
  await eventually(() => server.state.readRequests.length >= baselineReads + 2, "polled while streaming blank frame");
  assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "running");

  // Complete the item in-place at the exact same position.
  remote.items[1]!.text = "STREAMED_FULL_RESULT_OK";
  remote.items[1]!.status = "completed";
  run.status = "completed";
  Object.assign(remote.thread, { status: "completed", activeRunId: null, itemCount: 61 });

  await eventually(
    async () => (await app.ledger()).data.works.find(w => w.id === work.id)?.phase === "done",
    "work reviewed and marked done with full streamed result",
  );
  assert.equal(reviewReports.length, 1);
  assert.ok(reviewReports[0]!.includes("STREAMED_FULL_RESULT_OK"));
});
