import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Message as ModelMessage, Model, StreamOptions, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Brief, ConnectorStatus, DispatchCapabilities, Report, SessionRef } from "../src/protocol.ts";
import type { Connector, DispatchPort } from "../src/connectors/port.ts";
import { emptySnapshot } from "../src/defaults.ts";
import { PanelHub } from "../src/multihost/panel.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { changed, queueInput } from "../src/work/ledger.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function eventually(check: () => unknown | Promise<unknown>, label: string, timeout = 7000) {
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
  !m
    ? ""
    : typeof m.content === "string"
      ? m.content
      : m.content.filter((x) => x.type === "text").map((x) => x.text).join("");
const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];
const call = (name: string, args: ToolCall["arguments"] = {}): AssistantMessage["content"] => [
  { type: "toolCall", id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args },
];

type Script = (messages: ModelMessage[], signal?: AbortSignal) => AssistantMessage["content"] | Promise<AssistantMessage["content"]>;

function createMockModels(script: Script) {
  const requests: ModelMessage[][] = [];
  const model: Model<Api> = {
    id: "test-model",
    name: "Test Model",
    api: "test",
    provider: "test",
    baseUrl: "http://test.invalid",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = (_m: Model<Api>, context: TranscriptContext, options?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    const messages = structuredClone(context.messages);
    requests.push(messages);
    const result: AssistantMessage = {
      role: "assistant",
      content: [],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(async () => {
      events.push({ type: "start", partial: result });
      try {
        result.content = await script(messages, options?.signal);
        if (options?.signal?.aborted) throw new Error("aborted");
        const reason = result.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop";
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
  models.setProvider(
    createProvider({
      id: "test",
      models: [model],
      api: { stream, streamSimple: stream },
      auth: { apiKey: { name: "test", login: async () => ({ type: "api_key", key: "test" }), resolve: async () => ({ auth: { apiKey: "test" } }) } },
    }),
  );
  return { models, requests };
}

class StubDispatchConnector implements Connector, DispatchPort {
  readonly id: string;
  readonly name: string;
  readonly transport = "acp" as const;
  readonly dispatch: DispatchPort = this;
  private readonly caps: DispatchCapabilities = {
    steer: false,
    cancel: true,
    reattach: false,
    permissionRelay: false,
    stream: false,
  };
  dispatched: Brief[] = [];
  constructor(id: string, name: string) {
    this.id = id;
    this.name = name;
  }
  async available(): Promise<{ available: boolean; reason?: string }> {
    return { available: true };
  }
  capabilities(): DispatchCapabilities {
    return this.caps;
  }
  async status(): Promise<ConnectorStatus> {
    return {
      id: this.id,
      name: this.name,
      transport: "acp",
      builtin: false,
      description: "stub",
      available: true,
      dispatch: this.caps,
    };
  }
  async start(input: { assignmentId: string; brief: Brief }): Promise<SessionRef> {
    this.dispatched.push(input.brief);
    return { assignee: this.id, id: `stub-${input.brief.workId}` };
  }
  async cancel(): Promise<void> {}
  async send(): Promise<void> {}
  async respond(): Promise<void> {}
  async reattach(): Promise<"alive" | "lost"> {
    return "alive";
  }
  async *events(): AsyncGenerator<Report> {}
}

test("non-batch routine wakeup stays persisted in l.inbox while a foreground user turn is active, then runs after it settles", async () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-stage2-queue-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const env = { DEEPBOT_HOST_GUARD_DIR: guardDir };

  let releaseUserTurn!: () => void;
  const userTurnStarted = new Promise<void>((resolve) => {
    // resolved inside script when user message arrives
    void resolve;
  });
  let markUserTurnStarted!: () => void;
  const startedGate = new Promise<void>((resolve) => { markUserTurnStarted = resolve; });
  const releaseGate = new Promise<void>((resolve) => { releaseUserTurn = resolve; });
  void userTurnStarted;

  const { models } = createMockModels(async (messages) => {
    const prompt = content(messages.findLast((m) => m.role === "user"));
    if (prompt.includes("正在聊天的用户问题")) {
      markUserTurnStarted();
      await releaseGate;
      return text("用户问题已完整回答");
    }
    if (prompt.includes("后台接力例行正文")) {
      return text("例行唤醒已独立执行");
    }
    return text("默认回复");
  });

  const app = await DeepBotApp.open({
    storage: new MemoryStorage(),
    dataDir,
    models,
    provider: "test",
    modelId: "test-model",
    debounceMs: 10,
    tickMs: 40,
    hostGuardEnv: env,
    multihost: { env },
    emit() {},
  });

  try {
    await app.command({
      type: "message.send",
      requestId: "user-msg-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "正在聊天的用户问题",
    });
    await startedGate;

    const beforeInject = await app.ledger();
    const activeSourcesDuringUserTurn = [...(beforeInject.activeSources?.["dm:xiaocai"] ?? [])];
    assert.equal(activeSourcesDuringUserTurn.length, 1);

    // Enqueue a due routine wakeup while the foreground user turn is still running.
    await app.mutateState((l) => {
      queueInput(l, {
        id: "routine:r-concurrent:1",
        threadId: "dm:xiaocai",
        text: "后台接力例行正文",
        messageIds: [],
        due: Date.now() - 10,
      });
      changed(l);
    });

    await app.tick();
    await app.tick();

    // Must remain persisted in l.inbox and not clobber activeSources while user turn is running.
    const duringRun = await app.ledger();
    assert.equal(
      duringRun.inbox.some((i) => i.id === "routine:r-concurrent:1"),
      true,
      "routine wakeup should stay in l.inbox while user turn is active",
    );
    assert.deepEqual(duringRun.activeSources?.["dm:xiaocai"], activeSourcesDuringUserTurn);

    // Release the foreground user turn; both user reply and queued routine turn should complete cleanly in order.
    releaseUserTurn();
    await eventually(
      async () => (await app.ledger()).data.messages.some((m) => m.text === "用户问题已完整回答"),
      "user turn reply delivered",
    );
    await eventually(
      async () => (await app.ledger()).data.messages.some((m) => m.text === "例行唤醒已独立执行"),
      "queued routine turn executed after user turn",
    );
    const afterAll = await app.ledger();
    assert.equal(afterAll.inbox.length, 0);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("routine-triggered work_start skips fallbackSources so unrelated recent chat naming another executor cannot hijack routing", async () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-stage2-route-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const env = { DEEPBOT_HOST_GUARD_DIR: guardDir };
  const stubT3 = new StubDispatchConnector("t3code", "T3 Code");

  const { models } = createMockModels((messages) => {
    const last = messages.at(-1);
    const prompt = content(messages.findLast((m) => m.role === "user"));
    if (last?.role === "toolResult") return call("pass");
    if (prompt.includes("例行到点：巡检接力")) {
      return call("work_start", {
        reply: "已发起例行巡检事项",
        title: "例行巡检事项",
        goal: "检查本地日志并总结",
        criteria: ["输出总结"],
      });
    }
    return text("好的，记住了");
  });

  const app = await DeepBotApp.open({
    storage: new MemoryStorage(),
    dataDir,
    models,
    provider: "test",
    modelId: "test-model",
    connectors: [stubT3],
    debounceMs: 10,
    tickMs: 40,
    hostGuardEnv: env,
    multihost: { env },
    emit() {},
  });

  try {
    // Latest user chat message explicitly names T3 Code (unrelated casual chat).
    await app.command({
      type: "message.send",
      requestId: "chat-names-t3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "顺便提一下，等会儿用 T3 Code 帮我看看别的仓库",
    });
    await eventually(
      async () => (await app.ledger()).data.messages.some((m) => m.text === "好的，记住了"),
      "casual chat settled",
    );
    const conv = await app.frontConversation("xiaocai");
    await eventually(async () => !(await app.sessionLive(String(conv.id)))?.run, "front idle before routine");

    // Fire a scheduled routine; Bot calls work_start without assignee or sourceMessageIds.
    await app.command({
      type: "routine.upsert",
      requestId: "due-routine-route",
      routine: {
        id: "r-route",
        botId: "xiaocai",
        name: "巡检接力",
        prompt: "巡检本地日志",
        enabled: true,
        trigger: { kind: "schedule", nextRunAt: Date.now() },
      },
    });

    await eventually(
      async () => (await app.ledger()).data.works.some((w) => w.title === "例行巡检事项"),
      "routine work created",
    );
    const l = await app.ledger();
    const work = l.data.works.find((w) => w.title === "例行巡检事项")!;
    const assignment = l.data.assignments.find((a) => a.id === work.assignmentId)!;
    assert.deepEqual(work.sourceMessageIds, [], "routine work should not attach unrelated casual chat via fallbackSources");
    assert.equal(assignment.assignee, "self", "routine work routing must not be hijacked to T3 Code by unrelated chat");
    assert.equal(stubT3.dispatched.length, 0);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("work_done routine completes two-stage relay with bounded wake context and routine_list upstreamWork", async () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-stage3-relay-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const env = { DEEPBOT_HOST_GUARD_DIR: guardDir };

  let stage1WorkId = "";
  let listedRoutinesJson = "";
  let wakePromptCaptured = "";
  let reviewedStage1 = false;
  let stage2Started = false;

  const { models } = createMockModels((messages) => {
    const isWorker = messages.some((m) => m.role === "system" && JSON.stringify(m).includes("你是 DeepBot 的后台分身 self"));
    const last = messages.at(-1);
    const prompt = content(messages.findLast((m) => m.role === "user"));

    if (isWorker) {
      if (last?.role === "toolResult") return text("阶段执行完成，已提交真实产物。");
      if (prompt.includes("产出阶段一报告")) {
        return call("record_artifact", {
          text: "阶段一核心结论：已完成数据核对，建议直接进入阶段二发布。",
        });
      }
      return text("阶段二发布已完成");
    }

    if (last?.role === "toolResult" && last.toolName === "work_start") {
      const parsed = JSON.parse(content(last)) as { id: string; title: string };
      if (parsed.title === "阶段一：数据核对") {
        stage1WorkId = parsed.id;
        return call("routine_set", {
          id: "relay-stage2",
          name: "阶段二自动接力",
          prompt: "根据阶段一分析报告直接发起阶段二发布事项",
          enabled: true,
          triggerType: "work_done",
          workId: stage1WorkId,
        });
      }
      return call("pass");
    }

    if (last?.role === "toolResult" && last.toolName === "routine_set") {
      return call("routine_list", {});
    }

    if (last?.role === "toolResult" && last.toolName === "routine_list") {
      listedRoutinesJson = content(last);
      return call("pass");
    }

    if (last?.role === "toolResult" && last.toolName === "work_detail") {
      reviewedStage1 = true;
      return call("work_review", {
        workId: stage1WorkId,
        accepted: true,
        checks: ["阶段一分析报告产物完整"],
        reply: "阶段一数据核对已验收完成，关键结论已确认可以进入阶段二。",
      });
    }

    if (last?.role === "toolResult") return call("pass");

    if (prompt.includes("派活结构化汇报") && prompt.includes('"kind":"ready"') && prompt.includes(stage1WorkId) && !reviewedStage1) {
      return call("work_detail", { workId: stage1WorkId });
    }

    if (prompt.includes("事件例行触发") && !stage2Started) {
      wakePromptCaptured = prompt;
      stage2Started = true;
      return call("work_start", {
        reply: "阶段一已验收，现已自动接力发起阶段二发布。",
        title: "阶段二：正式发布",
        goal: "依据阶段一结论执行发布",
        criteria: ["发布完成"],
        context: "上游阶段一已完成数据核对并产出阶段一分析报告.md",
      });
    }

    if (prompt.includes("先做阶段一，完成后自动接力阶段二")) {
      return call("work_start", {
        reply: "已发起阶段一：数据核对，完成后会自动接力。",
        title: "阶段一：数据核对",
        goal: "产出阶段一报告",
        criteria: ["产出分析报告"],
      });
    }

    return call("pass");
  });

  const app = await DeepBotApp.open({
    storage: new MemoryStorage(),
    dataDir,
    models,
    provider: "test",
    modelId: "test-model",
    debounceMs: 10,
    tickMs: 30,
    hostGuardEnv: env,
    multihost: { env },
    emit() {},
  });

  try {
    await app.command({
      type: "message.send",
      requestId: "req-two-stage",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "先做阶段一，完成后自动接力阶段二",
    });

    await eventually(
      async () => (await app.ledger()).data.works.some((w) => w.title === "阶段二：正式发布"),
      "stage 2 work started by relay wakeup",
      10_000,
    );

    const l = await app.ledger();
    const relay = l.data.routines.find((r) => r.id === "relay-stage2")!;
    assert.equal(relay.enabled, false);
    assert.equal(relay.settlement?.reason, "triggered");
    assert.equal(typeof relay.settlement?.at, "number");
    assert.equal(typeof relay.lastRunAt, "number");

    const listed = JSON.parse(listedRoutinesJson) as Array<{ id: string; upstreamWork?: { id: string; title: string; state: string } }>;
    assert.equal(listed[0]?.id, "relay-stage2");
    assert.equal(listed[0]?.upstreamWork?.id, stage1WorkId);
    assert.equal(listed[0]?.upstreamWork?.title, "阶段一：数据核对");

    assert.match(wakePromptCaptured, /阶段一数据核对已验收完成/);
    assert.match(wakePromptCaptured, /已完成数据核对，建议直接进入阶段二发布/);
    assert.ok(Buffer.byteLength(wakePromptCaptured, "utf8") <= 6144 + 1024, "wake prompt stays bounded");

    // Stage 2 work initiated from routine wakeup must not attach user's earlier message via fallbackSources.
    const stage2 = l.data.works.find((w) => w.title === "阶段二：正式发布")!;
    assert.deepEqual(stage2.sourceMessageIds, []);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

const waitAssigned = async (app: DeepBotApp, workId: string) => {
  await eventually(
    async () => (await app.ledger()).data.works.find((w) => w.id === workId)?.phase === "running",
    `work ${workId} running`,
  );
};

test("work_done routines auto-disable with merged notice across all failure, cancellation, cascade, and missing paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-stage3-aborts-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const env = { DEEPBOT_HOST_GUARD_DIR: guardDir };
  const stubExt = new StubDispatchConnector("ext-acp", "Ext ACP");

  const { models } = createMockModels(() => text("ok"));
  const app = await DeepBotApp.open({
    storage: new MemoryStorage(),
    dataDir,
    models,
    provider: "test",
    modelId: "test-model",
    connectors: [stubExt],
    debounceMs: 10,
    tickMs: 40,
    hostGuardEnv: env,
    multihost: { env },
    emit() {},
  });

  try {
    // 1) Parent + child cancelWork cascade + 1-to-many merged notice on parent.
    const parent = await app.createWork("xiaocai", {
      title: "父事项",
      goal: "父目标",
      criteria: ["完成"],
      assignee: "ext-acp",
    }, "parent-cancel");
    const child = await app.createWork("xiaocai", {
      title: "子事项",
      goal: "子目标",
      criteria: ["完成"],
      parentWorkId: parent.id,
      assignee: "ext-acp",
    }, "child-cancel");
    await app.command({
      type: "routine.upsert",
      requestId: "r-p1",
      routine: { id: "r-p1", botId: "xiaocai", name: "父接力一", prompt: "继续一", enabled: true, trigger: { kind: "work_done", workId: parent.id } },
    });
    await app.command({
      type: "routine.upsert",
      requestId: "r-p2",
      routine: { id: "r-p2", botId: "xiaocai", name: "父接力二", prompt: "继续二", enabled: true, trigger: { kind: "work_done", workId: parent.id } },
    });
    await app.command({
      type: "routine.upsert",
      requestId: "r-c1",
      routine: { id: "r-c1", botId: "xiaocai", name: "子接力", prompt: "继续子", enabled: true, trigger: { kind: "work_done", workId: child.id } },
    });

    await app.command({ type: "work.cancel", requestId: "do-cancel-parent", workId: parent.id });
    let l = await app.ledger();
    assert.equal(l.data.routines.find((r) => r.id === "r-p1")?.settlement?.reason, "work_cancelled");
    assert.equal(l.data.routines.find((r) => r.id === "r-p2")?.settlement?.reason, "work_cancelled");
    assert.equal(l.data.routines.find((r) => r.id === "r-c1")?.settlement?.reason, "work_cancelled");
    const parentNotices = l.data.messages.filter((m) => m.kind === "notice" && m.workId === parent.id);
    assert.equal(parentNotices.length, 1, "multiple routines on one aborted work must merge into one notice");
    assert.match(parentNotices[0]!.text, /2 条例行/);
    assert.match(parentNotices[0]!.text, /父接力一/);
    assert.match(parentNotices[0]!.text, /父接力二/);
    const childNotices = l.data.messages.filter((m) => m.kind === "notice" && m.workId === child.id);
    assert.equal(childNotices.length, 1);
    assert.match(childNotices[0]!.text, /子接力/);

    // 2) acceptReport(failed)
    const failReportWork = await app.createWork("xiaocai", {
      title: "汇报失败事项",
      goal: "测试失败",
      criteria: ["完成"],
      assignee: "ext-acp",
    }, "fail-report");
    await app.command({
      type: "routine.upsert",
      requestId: "r-fail-report",
      routine: { id: "r-fail-report", botId: "xiaocai", name: "失败接力", prompt: "继续", enabled: true, trigger: { kind: "work_done", workId: failReportWork.id } },
    });
    await app.acceptReport({
      id: "rep-fail-1",
      assignmentId: failReportWork.assignmentId!,
      kind: "failed",
      text: "执行器报错",
      createdAt: Date.now(),
    });
    l = await app.ledger();
    assert.equal(l.data.routines.find((r) => r.id === "r-fail-report")?.enabled, false);
    assert.equal(l.data.routines.find((r) => r.id === "r-fail-report")?.settlement?.reason, "work_failed");
    assert.ok(l.data.messages.some((m) => m.kind === "notice" && m.workId === failReportWork.id && m.text.includes("已失败")));

    // 3) reviewWork fails after 2 rework attempts
    const reviewFailWork = await app.createWork("xiaocai", {
      title: "验收失败事项",
      goal: "测试三次验收失败",
      criteria: ["完成"],
      assignee: "ext-acp",
    }, "review-fail");
    await app.command({
      type: "routine.upsert",
      requestId: "r-review-fail",
      routine: { id: "r-review-fail", botId: "xiaocai", name: "验收失败接力", prompt: "继续", enabled: true, trigger: { kind: "work_done", workId: reviewFailWork.id } },
    });
    await waitAssigned(app, reviewFailWork.id);
    await app.acceptReport({
      id: "rep-review-fail-ready",
      assignmentId: reviewFailWork.assignmentId!,
      kind: "ready",
      text: "第三次提交结果",
      createdAt: Date.now(),
    });
    await app.mutateState((ledger) => {
      const w = ledger.data.works.find((x) => x.id === reviewFailWork.id)!;
      w.reviewAttempts = 2;
      changed(ledger);
    });
    await app.reviewWork(reviewFailWork.id, false, ["不达标"], "第三次仍未通过", "rev-fail-3");
    l = await app.ledger();
    assert.equal(l.data.routines.find((r) => r.id === "r-review-fail")?.settlement?.reason, "work_failed");
    assert.ok(l.data.messages.some((m) => m.kind === "notice" && m.workId === reviewFailWork.id && m.text.includes("验收失败接力")));

    // 4) recoverAssignment >= 3 attempts gives up -> failed
    const lostWork = await app.createWork("xiaocai", {
      title: "失联事项",
      goal: "测试失联",
      criteria: ["完成"],
      assignee: "ext-acp",
    }, "lost-work");
    await app.command({
      type: "routine.upsert",
      requestId: "r-lost",
      routine: { id: "r-lost", botId: "xiaocai", name: "失联接力", prompt: "继续", enabled: true, trigger: { kind: "work_done", workId: lostWork.id } },
    });
    await app.mutateState((ledger) => {
      const a = ledger.data.assignments.find((x) => x.id === lostWork.assignmentId)!;
      a.attempt = 3;
      changed(ledger);
    });
    await app.recoverAssignment(lostWork.assignmentId!);
    l = await app.ledger();
    assert.equal(l.data.routines.find((r) => r.id === "r-lost")?.settlement?.reason, "work_failed");
    assert.ok(l.data.messages.some((m) => m.kind === "notice" && m.workId === lostWork.id && m.text.includes("失联接力")));

    // 5) removeExecutorBindings -> cancelled
    const removedExecWork = await app.createWork("xiaocai", {
      title: "删连接器事项",
      goal: "测试删除连接器",
      criteria: ["完成"],
      assignee: "ext-acp",
    }, "rm-exec-work");
    await app.command({
      type: "routine.upsert",
      requestId: "r-rm-exec",
      routine: { id: "r-rm-exec", botId: "xiaocai", name: "删连接器接力", prompt: "继续", enabled: true, trigger: { kind: "work_done", workId: removedExecWork.id } },
    });
    await app.mutateState(async (ledger, tx) => {
      await (app as unknown as { removeExecutorBindings: (l: typeof ledger, tx: unknown, id: string, reason: string) => Promise<void> })
        .removeExecutorBindings(ledger, tx, "ext-acp", "已移除连接器");
    });
    l = await app.ledger();
    assert.equal(l.data.routines.find((r) => r.id === "r-rm-exec")?.settlement?.reason, "work_cancelled");
    assert.ok(l.data.messages.some((m) => m.kind === "notice" && m.workId === removedExecWork.id && m.text.includes("删连接器接力")));

    // 6) runTick missing work reconciliation -> work_missing
    await app.mutateState((ledger) => {
      ledger.data.routines.push({
        id: "r-missing",
        botId: "xiaocai",
        name: "丢失事项接力",
        prompt: "继续",
        enabled: true,
        trigger: { kind: "work_done", workId: "work:does-not-exist" },
      });
      changed(ledger);
    });
    await app.tick();
    l = await app.ledger();
    assert.equal(l.data.routines.find((r) => r.id === "r-missing")?.enabled, false);
    assert.equal(l.data.routines.find((r) => r.id === "r-missing")?.settlement?.reason, "work_missing");
    assert.ok(l.data.messages.some((m) => m.kind === "notice" && m.text.includes("丢失事项接力")));
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("work_done validation (Option A), pause/delete silence, 1-to-many sequential wakeups, reopen & restart recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-stage3-edges-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const env = { DEEPBOT_HOST_GUARD_DIR: guardDir };
  const stubExt = new StubDispatchConnector("ext-acp", "Ext ACP");
  const wakeOrder: string[] = [];

  const createApp = () => {
    const { models } = createMockModels((messages) => {
      const last = messages.at(-1);
      const prompt = content(messages.findLast((m) => m.role === "user"));
      if (last?.role === "toolResult") return call("pass");
      if (prompt.includes("事件例行触发")) {
        if (prompt.includes("接力甲")) wakeOrder.push("甲");
        if (prompt.includes("接力乙")) wakeOrder.push("乙");
        if (prompt.includes("重开后接力")) wakeOrder.push("重开");
        return text(`已处理唤醒:${wakeOrder.at(-1) ?? "other"}`);
      }
      if (prompt.includes("互斥测试")) {
        return call("routine_set", {
          name: "非法混合",
          prompt: "混用",
          enabled: true,
          triggerType: "work_done",
          workId: "w-any",
          nextRunAt: String(Date.now() + 60_000),
        });
      }
      return call("pass");
    });
    return DeepBotApp.open({
      dataDir,
      models,
      provider: "test",
      modelId: "test-model",
      connectors: [stubExt],
      debounceMs: 10,
      tickMs: 30,
      hostGuardEnv: env,
      multihost: { env },
      emit() {},
    });
  };

  let app = await createApp();
  try {
    await app.command({ type: "bot.upsert", requestId: "add-b2", bot: { id: "bot2", name: "二号" } });
    const doneWork = await app.createWork("xiaocai", { title: "已完成事项", goal: "目标", criteria: ["完成"], assignee: "ext-acp" }, "done-w");
    await waitAssigned(app, doneWork.id);
    await app.acceptReport({
      id: "rep-done-w",
      assignmentId: doneWork.assignmentId!,
      kind: "ready",
      text: "已完成结果",
      createdAt: Date.now(),
    });
    await app.reviewWork(doneWork.id, true, ["通过"], "已完成交付", "rev-done-1");

    // Option A: creating/enabling work_done on an already-done work rejects with work_detail guidance.
    await assert.rejects(
      app.command({
        type: "routine.upsert",
        requestId: "reject-done",
        routine: { id: "r-done", botId: "xiaocai", name: "迟到接力", prompt: "继续", enabled: true, trigger: { kind: "work_done", workId: doneWork.id } },
      }),
      /已验收完成.*work_detail/,
    );
    // Cross-bot work binding rejected.
    await assert.rejects(
      app.command({
        type: "routine.upsert",
        requestId: "reject-cross-bot",
        routine: { id: "r-cross", botId: "bot2", name: "跨Bot", prompt: "继续", enabled: true, trigger: { kind: "work_done", workId: doneWork.id } },
      }),
      /不属于当前 Bot/,
    );
    // Mutual exclusion via routine_set tool rejected.
    await app.command({
      type: "message.send",
      requestId: "test-mutex",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "互斥测试",
    });
    await eventually(
      async () => (await app.ledger()).data.messages.some((m) => m.text.includes("不支持定时时间或重复间隔")),
      "mutex error surfaced",
    );

    // 1-to-many + paused + deleted + restart before trigger.
    const relayWork = await app.createWork("xiaocai", { title: "多路接力事项", goal: "目标", criteria: ["完成"], assignee: "ext-acp" }, "multi-w");
    await app.command({
      type: "routine.upsert",
      requestId: "r-m1",
      routine: { id: "r-m1", botId: "xiaocai", name: "接力甲", prompt: "步骤甲", enabled: true, trigger: { kind: "work_done", workId: relayWork.id } },
    });
    await app.command({
      type: "routine.upsert",
      requestId: "r-m2",
      routine: { id: "r-m2", botId: "xiaocai", name: "接力乙", prompt: "步骤乙", enabled: true, trigger: { kind: "work_done", workId: relayWork.id } },
    });
    await app.command({
      type: "routine.upsert",
      requestId: "r-paused",
      routine: { id: "r-paused", botId: "xiaocai", name: "已暂停接力", prompt: "不该触发", enabled: false, trigger: { kind: "work_done", workId: relayWork.id } },
    });
    await app.command({
      type: "routine.upsert",
      requestId: "r-del",
      routine: { id: "r-del", botId: "xiaocai", name: "已删除接力", prompt: "不该触发", enabled: true, trigger: { kind: "work_done", workId: relayWork.id } },
    });
    await app.command({ type: "routine.delete", requestId: "del-r-del", botId: "xiaocai", routineId: "r-del" });

    // Restart BEFORE trigger to verify persistence.
    await app.close();
    app = await createApp();

    await waitAssigned(app, relayWork.id);
    await app.acceptReport({
      id: "rep-multi-1",
      assignmentId: relayWork.assignmentId!,
      kind: "ready",
      text: "多路执行结果",
      createdAt: Date.now(),
    });
    await app.reviewWork(relayWork.id, true, ["OK"], "多路交付完成", "rev-multi-1");

    await eventually(() => wakeOrder.includes("甲") && wakeOrder.includes("乙"), "both 1-to-many routines woke sequentially");
    assert.deepEqual(wakeOrder, ["甲", "乙"]);
    const afterMulti = await app.ledger();
    const paused = afterMulti.data.routines.find((r) => r.id === "r-paused")!;
    assert.equal(paused.enabled, false);
    assert.equal(paused.settlement, undefined, "manually paused routine stays untouched without settlement");

    // Reopen work via assign(reopen): old settled routines must NOT auto-revive; explicit re-enable clears settlement and triggers again on new revision.
    let reopenAssignmentId = "";
    await app.mutateState(async (l, tx) => {
      const w = l.data.works.find((x) => x.id === relayWork.id)!;
      w.state = "open";
      delete w.outcome;
      await app.assign(l, tx, w, "ext-acp", "reopen-1", { kind: "reopen", goal: "补充一轮" });
      reopenAssignmentId = w.assignmentId!;
      changed(l);
    });
    await waitAssigned(app, relayWork.id);
    await app.acceptReport({
      id: "rep-multi-2",
      assignmentId: reopenAssignmentId,
      kind: "ready",
      text: "重开补充结果",
      createdAt: Date.now(),
    });
    assert.equal((await app.ledger()).data.routines.find((r) => r.id === "r-m1")?.enabled, false);
    await app.command({
      type: "routine.upsert",
      requestId: "reenable-m1",
      updateOnly: true,
      routine: { id: "r-m1", botId: "xiaocai", name: "重开后接力", prompt: "再接力一次", enabled: true, trigger: { kind: "work_done", workId: relayWork.id } },
    });
    assert.equal((await app.ledger()).data.routines.find((r) => r.id === "r-m1")?.settlement, undefined);

    // Review done -> close BEFORE tick consumes wakeup -> reopen and verify single consumption without duplicates.
    await app.reviewWork(relayWork.id, true, ["二次通过"], "二次交付", "rev-multi-2");
    await eventually(() => wakeOrder.includes("重开"), "re-enabled routine fired on new revision");
    await app.tick();
    await app.tick();
    assert.equal(wakeOrder.filter((x) => x === "重开").length, 1, "must never fire twice for the same revision");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Stage 3 perf benchmark: settling 20 work_done routines with 20 large artifacts stays <= 6KB per payload and < 20ms overhead", async () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-stage3-perf-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const env = { DEEPBOT_HOST_GUARD_DIR: guardDir };
  const stubExt = new StubDispatchConnector("ext-acp", "Ext ACP");
  const { models } = createMockModels(() => call("pass"));
  const app = await DeepBotApp.open({
    storage: new MemoryStorage(),
    dataDir,
    models,
    provider: "test",
    modelId: "test-model",
    connectors: [stubExt],
    debounceMs: 60_000,
    tickMs: 60_000,
    hostGuardEnv: env,
    multihost: { env },
    emit() {},
  });
  try {
    const seedArtifacts = async (workId: string, assignmentId: string) => {
      await waitAssigned(app, workId);
      await app.acceptReport({
        id: `rep-perf-${workId}`,
        assignmentId,
        kind: "ready",
        text: "压测结果提交",
        createdAt: Date.now(),
      });
      await app.mutateState((l) => {
        const w = l.data.works.find((x) => x.id === workId)!;
        for (let i = 0; i < 20; i++) {
          const aid = `art:${workId}:${i}`;
          l.data.artifacts.push({
            id: aid,
            workId,
            name: `产物_${i}.txt`,
            text: `产物内容_${i}_`.repeat(400),
            createdAt: Date.now() + i,
          });
          w.artifactIds.push(aid);
        }
        changed(l);
      });
    };

    // Baseline: reviewWork with 0 routines
    const baseWork = await app.createWork("xiaocai", { title: "性能基线事项", goal: "g", criteria: ["c"], assignee: "ext-acp" }, "perf-base");
    await seedArtifacts(baseWork.id, baseWork.assignmentId!);
    const t0 = performance.now();
    await app.reviewWork(baseWork.id, true, ["ok"], "基线交付".repeat(300), "perf-rev-base");
    const baseMs = performance.now() - t0;

    // Target: reviewWork with 20 work_done routines + 20 large artifacts
    const heavyWork = await app.createWork("xiaocai", { title: "性能压测事项", goal: "g", criteria: ["c"], assignee: "ext-acp" }, "perf-heavy");
    await seedArtifacts(heavyWork.id, heavyWork.assignmentId!);
    await app.mutateState((l) => {
      for (let i = 0; i < 20; i++) {
        l.data.routines.push({
          id: `perf-r-${i}`,
          botId: "xiaocai",
          name: `批量接力_${i}`,
          prompt: `请核对所有产物并执行第 ${i} 路后续任务。`.repeat(10),
          enabled: true,
          trigger: { kind: "work_done", workId: heavyWork.id },
        });
      }
      changed(l);
    });
    const t1 = performance.now();
    await app.reviewWork(heavyWork.id, true, ["ok"], "压测交付摘要".repeat(300), "perf-rev-heavy");
    const heavyMs = performance.now() - t1;
    const overheadMs = heavyMs - baseMs;

    const l = await app.ledger();
    const wakeItems = l.inbox.filter((item) => item.id.startsWith("routine:perf-r-"));
    assert.equal(wakeItems.length, 20);
    const maxBytes = Math.max(...wakeItems.map((item) => Buffer.byteLength(item.text, "utf8")));
    console.log(`[perf] Stage 3 settlement: baseMs=${baseMs.toFixed(2)}ms heavyMs=${heavyMs.toFixed(2)}ms overheadMs=${overheadMs.toFixed(2)}ms maxPayloadBytes=${maxBytes}`);
    assert.ok(maxBytes <= 6144, `expected payload <= 6144 bytes, got ${maxBytes}`);
    assert.ok(overheadMs < 20, `expected settlement overhead < 20ms, got ${overheadMs.toFixed(2)}ms`);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("PanelHub serves owner routine details, filters settled routines from activity, and blocks guest topic routine", async () => {
  const snap = emptySnapshot();
  const bot = {
    id: "xiaocai",
    threadId: "dm:xiaocai",
    name: "小菜",
    color: "coral",
    shape: "flower",
    instructions: "",
    folders: [],
    workspace: "/tmp/ws",
    modelConfigId: "",
    ownerEpoch: 1,
    placement: "active" as const,
    ownershipStatus: "active" as const,
  };
  snap.bots = [bot];
  snap.works = [
    {
      id: "w-open",
      ownerBotId: "xiaocai",
      threadId: "dm:xiaocai",
      title: "阶段一整理",
      goal: "整理资料",
      criteria: ["完成"],
      scope: "/tmp/ws",
      cwd: "/tmp/ws",
      state: "open",
      phase: "running",
      revision: 1,
      artifactIds: [],
      progress: "进行中",
      createdAt: 100,
      updatedAt: 100,
      reviewAttempts: 0,
      sourceMessageIds: [],
    },
    {
      id: "w-done",
      ownerBotId: "xiaocai",
      threadId: "dm:xiaocai",
      title: "已完成上游",
      goal: "已完成",
      criteria: ["完成"],
      scope: "/tmp/ws",
      cwd: "/tmp/ws",
      state: "ended",
      phase: "done",
      outcome: "done",
      revision: 2,
      artifactIds: [],
      progress: "通过",
      createdAt: 50,
      updatedAt: 90,
      reviewAttempts: 0,
      sourceMessageIds: [],
    },
  ];
  snap.routines = [
    {
      id: "r-active",
      botId: "xiaocai",
      name: "自动接力",
      prompt: "OWNER_SECRET_RELAY_PROMPT",
      enabled: true,
      trigger: { kind: "work_done", workId: "w-open" },
    },
    {
      id: "r-settled",
      botId: "xiaocai",
      name: "历史已触发",
      prompt: "HISTORY_SECRET_PROMPT",
      enabled: false,
      trigger: { kind: "work_done", workId: "w-done" },
      lastRunAt: 91,
      settlement: { reason: "triggered", at: 91 },
    },
  ];

  const hub = new PanelHub();
  const bridge = {
    readLocalState: async () => ({ snapshot: snap, seq: 1, localBootstrapped: true, knownRemoteBotIds: [] }),
    readLocalArtifactPreview: async () => { throw new Error("unused"); },
  };
  const ownerAccess = { kind: "account" as const, active: () => true, fileRefs: true };
  const guestAccess = { kind: "guest" as const, active: () => true, assertOwner: () => {} };

  // Activity filters out settled one-shots and sets moreRoutines=true so user can still reach All Routines.
  const activity = await hub.read(bridge, "owner-1", "h1", "本机", "xiaocai", 1, { topic: "activity", watch: "watch-act-1" }, ownerAccess);
  const upcoming = activity.sections?.find((s) => s.title === "即将进行")?.rows ?? [];
  assert.deepEqual(upcoming, ["自动接力 · 等待「阶段一整理」完成"]);
  assert.equal(activity.moreRoutines, true);

  // All routines includes both active and settled with precise state labels and no prompt.
  const routines = await hub.read(bridge, "owner-1", "h1", "本机", "xiaocai", 1, { topic: "routines", watch: "watch-rt-1" }, ownerAccess);
  assert.deepEqual(routines.rows, [
    { id: "r-active", kind: "routine", title: "自动接力", state: "等待「阶段一整理」完成" },
    { id: "r-settled", kind: "routine", title: "历史已触发", state: "已触发" },
  ]);
  assert.doesNotMatch(JSON.stringify(routines), /OWNER_SECRET_RELAY_PROMPT|HISTORY_SECRET_PROMPT/);

  // Owner can inspect routine detail with full prompt and trigger/history info.
  const detail = await hub.read(bridge, "owner-1", "h1", "本机", "xiaocai", 1, { topic: "routine", item: "r-active", watch: "watch-rd-1" }, ownerAccess);
  assert.match(JSON.stringify(detail), /OWNER_SECRET_RELAY_PROMPT/);
  assert.match(JSON.stringify(detail), /事项完成后（一次）/);
  assert.match(JSON.stringify(detail), /上游事项：阶段一整理（进行中）/);

  // Owner work detail includes "完成后接力".
  const ownerWorkDetail = await hub.read(bridge, "owner-1", "h1", "本机", "xiaocai", 1, { topic: "work", item: "w-open", watch: "watch-wd-1" }, ownerAccess);
  assert.match(JSON.stringify(ownerWorkDetail), /完成后接力/);
  assert.match(JSON.stringify(ownerWorkDetail), /自动接力 · 等待中/);

  // Guest is strictly blocked from reading topic "routine".
  await assert.rejects(
    hub.read(bridge, "guest-1", "h1", "本机", "xiaocai", 1, { topic: "routine", item: "r-active", watch: "watch-gd-1" }, guestAccess),
    /仅限所有者/,
  );

  // Guest work detail shows sanitized relay name/status without leaking prompt.
  const guestWorkDetail = await hub.read(bridge, "guest-1", "h1", "本机", "xiaocai", 1, { topic: "work", item: "w-open", watch: "watch-gwd-1" }, guestAccess);
  assert.match(JSON.stringify(guestWorkDetail), /完成后接力/);
  assert.match(JSON.stringify(guestWorkDetail), /自动接力 · 等待中/);
  assert.doesNotMatch(JSON.stringify(guestWorkDetail), /OWNER_SECRET_RELAY_PROMPT/);

  hub.forget();
});
