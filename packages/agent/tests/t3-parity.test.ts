import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type {
  Api,
  AssistantMessage,
  Message as ModelMessage,
  Model,
  StreamOptions,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";
import { T3CodeConnector } from "../src/connectors/t3code.ts";
import { T3ApprovalClient } from "../src/connectors/t3-approvals.ts";
import { formatFrontT3Providers, parseT3Capabilities } from "../src/connectors/t3-models.ts";
import { startT3Fixture } from "../test/fixtures/t3-mcp.mjs";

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
  !m ? "" : typeof m.content === "string" ? m.content : m.content.filter((x) => x.type === "text").map((x) => x.text).join("");

const activeStateSection = (messages: ModelMessage[]) => {
  let value = "";
  for (const m of messages) {
    if (m.role === "system" && m.sections && "deepbot_state" in m.sections) {
      value = m.sections.deepbot_state ?? "";
    }
  }
  return value;
};

const call = (name: string, args: ToolCall["arguments"] = {}): AssistantMessage["content"] => [
  { type: "toolCall", id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args },
];

type ScriptResult = AssistantMessage["content"] | { content: AssistantMessage["content"]; stopReason?: "stop" | "length" | "toolUse" };
type Script = (messages: ModelMessage[], signal?: AbortSignal) => ScriptResult | Promise<ScriptResult>;

function mockModels(script: Script) {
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
  const stream = (_model: Model<Api>, context: TranscriptContext, options?: StreamOptions) => {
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
        const out = await script(messages, options?.signal);
        const reply = Array.isArray(out) ? { content: out } : out;
        result.content = reply.content;
        if (options?.signal?.aborted) throw new Error("aborted");
        const reason = reply.stopReason ?? (result.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop");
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

const SAMPLE_PROVIDERS = [
  {
    providerInstanceId: "claudeAgent",
    driverKind: "claudeAgent",
    displayName: "Claude",
    models: [
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        options: [
          { id: "effort", values: ["low", "medium", "high", "xhigh", "max", "ultrathink"], default: "medium" },
          { id: "fastMode", values: [false, true] },
        ],
      },
      {
        id: "claude-sonnet-5-5",
        label: "Claude Sonnet 5.5",
        options: [{ id: "effort", values: ["low", "medium", "high"], default: "high" }],
      },
    ],
    omittedModels: 2,
    constraints: [],
  },
  {
    providerInstanceId: "antigravity",
    driverKind: "antigravity",
    displayName: "Antigravity",
    models: [
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        options: [{ id: "thinkingLevel", values: ["low", "medium", "high"], default: "medium" }],
      },
      {
        id: "gemini-4-flash",
        label: "Gemini 4 Flash",
      },
    ],
    constraints: [],
  },
  {
    providerInstanceId: "codex",
    driverKind: "codex",
    displayName: "Codex",
    models: [
      {
        id: "gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh"], default: "high" }],
      },
      {
        id: "shared-model",
        label: "Shared Model",
      },
    ],
    constraints: [],
  },
  {
    providerInstanceId: "pi",
    driverKind: "pi",
    displayName: "Pi",
    models: [{ id: "default", label: "Pi default" }],
    constraints: ["Provider instance is disabled."],
  },
];

const EXTRA_SEARCH_MODELS = {
  claudeAgent: [
    {
      id: "claude-opus-4-6",
      label: "Claude Opus 4.6",
      options: [{ id: "effort", values: ["low", "medium", "high", "max"], default: "high" }],
    },
  ],
};

test("T3 dispatch resolves none, partial, and full provider/model/thinkingLevel combinations and rejects invalid ones honestly", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-models-"));
  const workDir = await mkdtemp(join(tmpdir(), "deepbot-t3-proj-"));
  const defaultSel = {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "medium" }, { id: "fastMode", value: true }],
  };
  const fixture = await startT3Fixture({
    root: workDir,
    projects: [
      { id: "p-default", workspaceRoot: workDir, title: "DefaultProj", defaultModelSelection: defaultSel },
      { id: "p-nodefault", workspaceRoot: "/tmp/no-default-proj", title: "NoDefault", defaultModelSelection: null },
    ],
    providers: SAMPLE_PROVIDERS,
    extraSearchModels: EXTRA_SEARCH_MODELS,
  });
  t.after(async () => {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  let appRef: DeepBotApp | undefined;
  const connector = new T3CodeConnector({
    dataDir,
    url: fixture.url,
    token: "secret",
    pollMs: 0,
    activePermissions: async (aid) => appRef?.activeAssignmentPermissions(aid),
    activeApprovalContext: async (aid) => appRef?.activeApprovalContext(aid),
  });
  const mock = mockModels(() => call("pass"));
  const app = await DeepBotApp.open({
    dataDir,
    ...mock,
    provider: "test",
    modelId: "test-model",
    tickMs: 20,
    debounceMs: 10,
    storage: new MemoryStorage(),
    connectors: [connector],
  });
  appRef = app;
  t.after(() => app.close());

  await app.setFolder("xiaocai", workDir, true);

  // Status publishes T3 provider catalog into Snapshot for Bot dynamic state.
  const t3Status = (await app.ledger()).data.connectors.find((c) => c.id === "t3code");
  assert.ok(t3Status?.t3?.providers?.some((p) => p.id === "antigravity" && p.enabled));
  assert.ok(t3Status?.t3?.providers?.some((p) => p.id === "pi" && !p.enabled));

  // 1. None specified -> uses project defaultModelSelection.
  await app.createWork(
    "xiaocai",
    { title: "无覆盖", goal: "使用默认", criteria: ["完成"], assignee: "t3code", folder: workDir },
    "case-none",
  );
  await eventually(() => fixture.state.launchRequests.length === 1, "launch 1");
  assert.deepEqual(fixture.state.launchRequests[0]?.modelSelection, defaultSel);

  // 2. Only provider specified (Chinese alias "反重力" / "Antigravity"), omitting assignee -> infers t3code + antigravity default model.
  await app.createWork(
    "xiaocai",
    { title: "仅提供商", goal: "反重力任务", criteria: ["完成"], folder: workDir, t3Provider: "反重力" },
    "case-provider",
  );
  await eventually(() => fixture.state.launchRequests.length === 2, "launch 2");
  assert.deepEqual(fixture.state.launchRequests[1]?.modelSelection, {
    instanceId: "antigravity",
    model: "gemini-4-neon",
  });

  // 3. Only model specified (omitted catalog model found via orchestrator_capabilities search).
  await app.createWork(
    "xiaocai",
    { title: "仅模型-搜索目录", goal: "用4.6", criteria: ["完成"], assignee: "t3code", folder: workDir, t3Model: "claude-opus-4-6" },
    "case-model-search",
  );
  await eventually(() => fixture.state.launchRequests.length === 3, "launch 3");
  assert.deepEqual(fixture.state.launchRequests[2]?.modelSelection, {
    instanceId: "claudeAgent",
    model: "claude-opus-4-6",
  });

  // 4. Only thinkingLevel specified -> overlays project default's effort while preserving fastMode.
  await app.createWork(
    "xiaocai",
    { title: "仅思考等级", goal: "调高思考等级", criteria: ["完成"], assignee: "t3code", folder: workDir, t3ThinkingLevel: "高" },
    "case-thinking",
  );
  await eventually(() => fixture.state.launchRequests.length === 4, "launch 4");
  assert.deepEqual(fixture.state.launchRequests[3]?.modelSelection, {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }, { id: "fastMode", value: true }],
  });

  // 5. Provider + thinkingLevel (codex uses reasoningEffort).
  await app.createWork(
    "xiaocai",
    { title: "提供商+思考等级", goal: "codex超高", criteria: ["完成"], assignee: "t3code", folder: workDir, t3Provider: "Codex", t3ThinkingLevel: "xhigh" },
    "case-prov-think",
  );
  await eventually(() => fixture.state.launchRequests.length === 5, "launch 5");
  assert.deepEqual(fixture.state.launchRequests[4]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [{ id: "reasoningEffort", value: "xhigh" }],
  });

  // 6. All three specified (Antigravity uses thinkingLevel).
  await app.createWork(
    "xiaocai",
    {
      title: "全部指定",
      goal: "全部指定测试",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3Provider: "Antigravity",
      t3Model: "gemini-4-neon",
      t3ThinkingLevel: "high",
    },
    "case-all",
  );
  await eventually(() => fixture.state.launchRequests.length === 6, "launch 6");
  assert.deepEqual(fixture.state.launchRequests[5]?.modelSelection, {
    instanceId: "antigravity",
    model: "gemini-4-neon",
    options: [{ id: "thinkingLevel", value: "high" }],
  });

  // 7. Invalid combinations fail fast BEFORE creating works and explain clearly.
  const worksBefore = (await app.ledger()).data.works.length;
  await assert.rejects(
    app.createWork("xiaocai", { title: "e1", goal: "g", criteria: ["c"], assignee: "t3code", folder: workDir, t3Provider: "unknown-prov" }, "bad-prov"),
    /找不到提供商「unknown-prov」.*可用提供商/,
  );
  await assert.rejects(
    app.createWork("xiaocai", { title: "e2", goal: "g", criteria: ["c"], assignee: "t3code", folder: workDir, t3Provider: "pi" }, "bad-disabled"),
    /提供商「Pi \(pi\)」当前不可用.*disabled/,
  );
  await assert.rejects(
    app.createWork("xiaocai", { title: "e3", goal: "g", criteria: ["c"], assignee: "t3code", folder: workDir, t3Provider: "antigravity", t3Model: "claude-opus-5-5" }, "bad-combo"),
    /提供商「Antigravity \(antigravity\)」下找不到模型「claude-opus-5-5」.*gemini-4-neon/,
  );
  await assert.rejects(
    app.createWork("xiaocai", { title: "e4", goal: "g", criteria: ["c"], assignee: "t3code", folder: workDir, t3Model: "does-not-exist" }, "bad-model"),
    /找不到模型「does-not-exist」/,
  );
  await assert.rejects(
    app.createWork("xiaocai", { title: "e5", goal: "g", criteria: ["c"], assignee: "t3code", folder: workDir, t3Provider: "antigravity", t3Model: "gemini-4-neon", t3ThinkingLevel: "ultrathink" }, "bad-think"),
    /不支持思考等级「ultrathink」.*low、medium、high/,
  );
  await assert.rejects(
    app.createWork("xiaocai", { title: "e6", goal: "g", criteria: ["c"], assignee: "t3code", folder: workDir, t3Provider: "antigravity", t3Model: "gemini-4-flash", t3ThinkingLevel: "high" }, "no-think-support"),
    /不支持设置思考等级/,
  );
  await assert.rejects(
    app.createWork("xiaocai", { title: "e7", goal: "g", criteria: ["c"], assignee: "t3code", t3ProjectId: "p-nodefault", t3ThinkingLevel: "high" }, "no-default-think"),
    /没有保存默认模型.*无法确定目标模型/,
  );
  assert.equal((await app.ledger()).data.works.length, worksBefore, "invalid combinations must not create dead works");
});

test("T3 live progress inspection and dual-mode work_send (queue, immediate, and explicit degradation notice)", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-send-"));
  const workDir = await mkdtemp(join(tmpdir(), "deepbot-t3-send-proj-"));
  const sendBehavior = { steerUnsupported: false, forceQueueOnAuto: false, rejectSteerWhenIdle: true };
  const fixture = await startT3Fixture({
    root: workDir,
    providers: SAMPLE_PROVIDERS,
    sendBehavior,
  });
  t.after(async () => {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  let workDetailOutput = "";
  let workIdRef = "";
  const mock = mockModels((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    if (last?.role === "toolResult") {
      if (last.toolName === "work_detail") workDetailOutput = content(last);
      return call("pass");
    }
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    if (prompt.includes("检查进度") && workIdRef) {
      return call("work_detail", { workId: workIdRef });
    }
    if (prompt.includes("排队补充") && workIdRef) {
      return call("work_send", { workId: workIdRef, text: "稍后处理这个排队补充", delivery: "queue" });
    }
    if (prompt.includes("立即插话正常") && workIdRef) {
      return call("work_send", { workId: workIdRef, text: "现在马上改用新方案", delivery: "immediate" });
    }
    if (prompt.includes("立即插话降级") && workIdRef) {
      return call("work_send", { workId: workIdRef, text: "强制插话测试降级", delivery: "immediate" });
    }
    return call("pass");
  });

  const connector = new T3CodeConnector({
    dataDir,
    url: fixture.url,
    token: "secret",
    pollMs: 0,
  });
  const app = await DeepBotApp.open({
    dataDir,
    ...mock,
    provider: "test",
    modelId: "test-model",
    tickMs: 20,
    debounceMs: 10,
    storage: new MemoryStorage(),
    connectors: [connector],
  });
  t.after(() => app.close());

  await app.setFolder("xiaocai", workDir, true);
  const work = await app.createWork(
    "xiaocai",
    {
      title: "T3长任务",
      goal: "LONG_RUNNING 持续执行",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3Provider: "antigravity",
      t3Model: "gemini-4-neon",
      t3ThinkingLevel: "high",
    },
    "t3-long",
  );
  workIdRef = work.id;
  await eventually(() => fixture.state.launches === 1, "t3 launched");

  // 1. work_send with delivery: "queue" -> sends mode: "queue" and appears in queuedMessages.
  await app.command({ type: "message.send", requestId: "u-q", botId: "xiaocai", threadId: "dm:xiaocai", workId: work.id, text: "排队补充" });
  await eventually(() => fixture.state.sendRequests.length === 1, "queue send delivered");
  assert.equal(fixture.state.sendRequests[0]?.mode, "queue");

  // 2. work_detail returns live t3Progress with status, modelSelection, queuedMessages, recentRuns.
  await app.command({ type: "message.send", requestId: "u-prog", botId: "xiaocai", threadId: "dm:xiaocai", workId: work.id, text: "检查进度" });
  await eventually(() => workDetailOutput.includes("t3Progress"), "work_detail returned t3Progress");
  const detail = JSON.parse(workDetailOutput);
  assert.equal(detail.t3Progress.status, "running");
  assert.equal(detail.t3Progress.modelSelection.instanceId, "antigravity");
  assert.equal(detail.t3Progress.modelSelection.model, "gemini-4-neon");
  assert.equal(detail.t3Progress.queuedMessages.length, 1);

  // 3. work_send with delivery: "immediate" -> sends mode: "steer".
  await app.command({ type: "message.send", requestId: "u-imm", botId: "xiaocai", threadId: "dm:xiaocai", workId: work.id, text: "立即插话正常" });
  await eventually(() => fixture.state.sendRequests.length === 2, "immediate steer delivered");
  assert.equal(fixture.state.sendRequests[1]?.mode, "steer");

  // 4. work_send with delivery: "immediate" when T3 rejects steer -> degrades to auto/queued AND posts chat notice!
  sendBehavior.steerUnsupported = true;
  sendBehavior.forceQueueOnAuto = true;
  await app.command({ type: "message.send", requestId: "u-deg", botId: "xiaocai", threadId: "dm:xiaocai", workId: work.id, text: "立即插话降级" });
  await eventually(
    async () => (await app.ledger()).data.messages.some((m) => m.requestId.startsWith("work-input-degraded:")),
    "degradation notice delivered to chat",
  );
  const degradeMsg = (await app.ledger()).data.messages.find((m) => m.requestId.startsWith("work-input-degraded:"))!;
  assert.match(degradeMsg.text, /不支持立即发送.*已降级为排队/);
  // Verify two send calls occurred for the degraded message: primary mode=steer, then fallback mode=auto.
  assert.equal(fixture.state.sendRequests[2]?.mode, "steer");
  assert.equal(fixture.state.sendRequests[3]?.mode, "auto");
});

test("T3 approval & question cards honor shared switch: off blocks Bot, on allows low-risk Bot approval, high-risk hard-blocks to user", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-approval-"));
  const workDir = await mkdtemp(join(tmpdir(), "deepbot-t3-approval-proj-"));
  const fixture = await startT3Fixture({
    root: workDir,
    providers: SAMPLE_PROVIDERS,
  });
  t.after(async () => {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  let botSawT3ApprovalPrompt = false;
  let stateSeenOnT3Wakeup = "";
  const mock = mockModels((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    if (last?.role === "toolResult") return call("pass");
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    if (prompt.includes("T3 Code 权限审批卡片需要你自主评审")) {
      botSawT3ApprovalPrompt = true;
      stateSeenOnT3Wakeup = activeStateSection(messages);
      const workId = /"workId":"([^"]+)"/.exec(prompt)![1]!;
      const attentionId = /"attentionId":"([^"]+)"/.exec(prompt)![1]!;
      return call("t3_permission_respond", {
        workId,
        attentionId,
        decision: "approve",
        reason: "只读 git status 检查安全且符合任务目标",
      });
    }
    return call("pass");
  });

  let appRef: DeepBotApp | undefined;
  const connector = new T3CodeConnector({
    dataDir,
    url: fixture.url,
    token: "secret",
    approvalToken: "approval-fixture",
    runtimeMode: "approval-required",
    pollMs: 0,
    activePermissions: async (aid) => appRef?.activeAssignmentPermissions(aid),
    activeApprovalContext: async (aid) => appRef?.activeApprovalContext(aid),
  });

  const app = await DeepBotApp.open({
    dataDir,
    ...mock,
    provider: "test",
    modelId: "test-model",
    tickMs: 20,
    debounceMs: 10,
    storage: new MemoryStorage(),
    connectors: [connector],
  });
  appRef = app;
  t.after(() => app.close());

  await app.setFolder("xiaocai", workDir, true);

  // Dynamic projection controlled per step.
  let currentProjection: {
    thread: { id: string; worktreePath?: string };
    runtimeRequests: { id: string; kind: string; status: string; responseCapability: { type: string } }[];
    turnItems: Record<string, unknown>[];
  } = { thread: { id: "" }, runtimeRequests: [], turnItems: [] };
  const respondCalls: { threadId: string; requestId: string; decision: string }[] = [];

  t.mock.method(T3ApprovalClient.prototype, "projection", async () => currentProjection);
  t.mock.method(T3ApprovalClient.prototype, "respond", async (threadId: string, requestId: string, _cmdId: string, decision: string) => {
    respondCalls.push({ threadId, requestId, decision });
    const req = currentProjection.runtimeRequests.find((r) => r.id === requestId);
    if (req) req.status = "resolved";
    const t3Thread = fixture.state.threads.find((entry) => entry.thread.threadId === threadId);
    if (t3Thread) t3Thread.thread.pendingRequestCount = 0;
  });

  const work = await app.createWork(
    "xiaocai",
    { title: "T3审批测试", goal: "WAIT_HUMAN 测试审批", criteria: ["完成"], assignee: "t3code", folder: workDir },
    "t3-perm-work",
  );
  await eventually(() => fixture.state.threads.length === 1, "t3 thread created");
  const t3Thread = fixture.state.threads[0]!;
  const threadId = t3Thread.thread.threadId;
  const runId = t3Thread.thread.activeRunId!;
  const nativeRef = { driver: "codex", nativeId: "tool-1" };

  // === Scenario A: Switch OFF (default) -> approval card opens, Bot is NOT woken up, Bot call is hard-rejected, user click succeeds. ===
  currentProjection = {
    thread: { id: threadId, worktreePath: workDir },
    runtimeRequests: [{ id: "req-off-1", kind: "command", status: "pending", responseCapability: { type: "live" } }],
    turnItems: [
      { id: "item-off-1", type: "approval_request", runId, requestId: "req-off-1", requestKind: "command", nativeItemRef: nativeRef, prompt: "Run git status" },
      { type: "command_execution", runId, nativeItemRef: nativeRef, input: "/bin/bash -lc 'git status --short'" },
    ],
  };
  await eventually(
    async () => (await app.ledger()).data.attentions.some((a) => a.workId === work.id && a.state === "open" && a.remoteRequest?.kind === "approval"),
    "switch-off approval card opened",
  );
  const offCard = (await app.ledger()).data.attentions.find((a) => a.workId === work.id && a.state === "open")!;
  await sleep(120);
  assert.equal(botSawT3ApprovalPrompt, false, "switch off must not wake Bot");
  await assert.rejects(
    app.respondT3PermissionAsBot("xiaocai", { workId: work.id, attentionId: offCard.id, decision: "approve", reason: "尝试代审" }, "t-off"),
    /开关已关闭/,
  );
  assert.equal(respondCalls.length, 0);
  // User clicks card to approve.
  await app.command({ type: "attention.reply", requestId: "user-approve-off", attentionId: offCard.id, value: "批准" });
  await eventually(
    async () => (await app.ledger()).data.attentions.find((a) => a.id === offCard.id)?.state === "resolved",
    "user clicked card resolved",
  );
  assert.deepEqual(respondCalls.at(-1), { threadId, requestId: "req-off-1", decision: "accept" });

  // === Scenario B: Turn shared switch ON -> low-risk approval wakes Bot and Bot approves card. ===
  const basePerms = (await app.ledger()).data.settings.permissions;
  await app.command({
    type: "settings.update",
    requestId: "enable-shared-approval",
    settings: { permissions: { ...basePerms, herdrBotApproval: true } },
  });
  t3Thread.thread.pendingRequestCount = 1;
  currentProjection = {
    thread: { id: threadId, worktreePath: workDir },
    runtimeRequests: [{ id: "req-low-2", kind: "command", status: "pending", responseCapability: { type: "live" } }],
    turnItems: [
      { id: "item-low-2", type: "approval_request", runId, requestId: "req-low-2", requestKind: "command", nativeItemRef: { driver: "codex", nativeId: "tool-2" }, prompt: "Check status" },
      { type: "command_execution", runId, nativeItemRef: { driver: "codex", nativeId: "tool-2" }, input: "/bin/bash -lc 'git status --short'" },
    ],
  };
  await eventually(
    async () => {
      const card = (await app.ledger()).data.attentions.find((a) => a.id.includes("req-low-2"));
      return card?.state === "resolved" && card.answeredVia?.kind === "bot";
    },
    "Bot auto-approved low-risk T3 approval card",
  );
  assert.equal(botSawT3ApprovalPrompt, true);
  assert.match(stateSeenOnT3Wakeup, /T3 Code 权限代审：已开启/);
  assert.deepEqual(respondCalls.at(-1), { threadId, requestId: "req-low-2", decision: "accept" });
  assert.ok((await app.ledger()).data.works.find((w) => w.id === work.id)?.botApprovals?.some((line) => line.includes("Bot 代审 T3 Code 权限")));

  // === Scenario C: Switch ON + HIGH-RISK approval (`rm -rf` / `git push`) -> stays open for user, Bot approve HARD-REJECTED! ===
  botSawT3ApprovalPrompt = false;
  t3Thread.thread.pendingRequestCount = 1;
  currentProjection = {
    thread: { id: threadId, worktreePath: workDir },
    runtimeRequests: [{ id: "req-high-3", kind: "command", status: "pending", responseCapability: { type: "live" } }],
    turnItems: [
      { id: "item-high-3", type: "approval_request", runId, requestId: "req-high-3", requestKind: "command", nativeItemRef: { driver: "codex", nativeId: "tool-3" }, prompt: "Push main" },
      { type: "command_execution", runId, nativeItemRef: { driver: "codex", nativeId: "tool-3" }, input: "git push origin main" },
    ],
  };
  await eventually(
    async () => (await app.ledger()).data.attentions.some((a) => a.id.includes("req-high-3") && a.state === "open"),
    "high-risk T3 card opened",
  );
  const highCard = (await app.ledger()).data.attentions.find((a) => a.id.includes("req-high-3"))!;
  assert.equal(highCard.remoteRequest?.kind, "approval");
  assert.equal(highCard.remoteRequest.risk?.hardBlocked, true);
  await sleep(120);
  assert.equal(botSawT3ApprovalPrompt, false, "high-risk card must NOT wake Bot for auto-approval");
  await assert.rejects(
    app.respondT3PermissionAsBot("xiaocai", { workId: work.id, attentionId: highCard.id, decision: "approve", reason: "误判放行" }, "t-high-approve"),
    /高风险操作.*禁止 Bot 自动批准/,
  );
  // Bot can still explicitly escalate if invoked, without responding to T3.
  const esc = await app.respondT3PermissionAsBot(
    "xiaocai",
    { workId: work.id, attentionId: highCard.id, decision: "escalate", reason: "涉及推送远端分支，需主人确认" },
    "t-high-escalate",
  );
  assert.equal(esc.status, "escalated");
  assert.equal(respondCalls.filter((c) => c.requestId === "req-high-3").length, 0);
  // User rejects high-risk card directly.
  await app.command({ type: "attention.reply", requestId: "user-reject-high", attentionId: highCard.id, value: "拒绝" });
  await eventually(
    async () => (await app.ledger()).data.attentions.find((a) => a.id === highCard.id)?.state === "resolved",
    "user rejected high-risk card",
  );
  assert.deepEqual(respondCalls.at(-1), { threadId, requestId: "req-high-3", decision: "decline" });

  // === Scenario D: T3 question becomes chat card and user click resolves it. ===
  const qWork = await app.createWork(
    "xiaocai",
    { title: "T3提问测试", goal: "WAIT_QUESTION 确认分支", criteria: ["完成"], assignee: "t3code", folder: workDir },
    "t3-q-work",
  );
  await eventually(
    async () => (await app.ledger()).data.attentions.some((a) => a.workId === qWork.id && a.state === "open" && a.remoteRequest?.kind === "question"),
    "T3 question card opened",
  );
  const qCard = (await app.ledger()).data.attentions.find((a) => a.workId === qWork.id && a.remoteRequest?.kind === "question")!;
  await app.command({
    type: "attention.reply",
    requestId: "user-answer-q",
    attentionId: qCard.id,
    value: "开发分支",
    answers: { branch: ["dev"] },
  });
  await eventually(
    async () => (await app.ledger()).data.attentions.find((a) => a.id === qCard.id)?.state === "resolved",
    "T3 question card resolved",
  );
  assert.equal(fixture.state.replies.length, 1);
  assert.deepEqual(fixture.state.replies[0]?.answers, { branch: ["dev"] });
});

test("T3 edge cases: ambiguous model, work_reassign with T3 options, idle steer fallback, queue degradation, t3RequireApproval & guest block", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-edge-"));
  const workDir = await mkdtemp(join(tmpdir(), "deepbot-t3-edge-proj-"));
  const providersWithShared = [
    ...SAMPLE_PROVIDERS,
    {
      providerInstanceId: "mirror",
      driverKind: "mirror",
      displayName: "Mirror",
      models: [{ id: "shared-model", label: "Shared Model" }],
      constraints: [],
    },
  ];
  const sendBehavior = { rejectSteerWhenIdle: true, queueUnsupported: false };
  const fixture = await startT3Fixture({
    root: workDir,
    projects: [{ id: "p-edge", workspaceRoot: workDir, defaultModelSelection: null }],
    providers: providersWithShared,
    sendBehavior,
  });
  t.after(async () => {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  let appRef: DeepBotApp | undefined;
  const connector = new T3CodeConnector({
    dataDir,
    url: fixture.url,
    token: "secret",
    approvalToken: "approval-fixture",
    runtimeMode: "approval-required",
    pollMs: 0,
    activePermissions: async (aid) => appRef?.activeAssignmentPermissions(aid),
    activeApprovalContext: async (aid) => appRef?.activeApprovalContext(aid),
  });
  let targetWorkId = "";
  const mock = mockModels((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    if (last?.role === "toolResult") return call("pass");
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    if (prompt.includes("改派到T3反重力") && targetWorkId) {
      return call("work_reassign", {
        workId: targetWorkId,
        assignee: "t3code",
        t3Provider: "Antigravity",
        t3Model: "gemini-4-neon",
        t3ThinkingLevel: "low",
      });
    }
    if (prompt.includes("空闲立即发送") && targetWorkId) {
      return call("work_send", { workId: targetWorkId, text: "空闲时立即发新轮", delivery: "immediate" });
    }
    if (prompt.includes("队列降级测试") && targetWorkId) {
      return call("work_send", { workId: targetWorkId, text: "不支持排队时降级", delivery: "queue" });
    }
    return call("pass");
  });
  const app = await DeepBotApp.open({
    dataDir,
    ...mock,
    provider: "test",
    modelId: "test-model",
    tickMs: 20,
    debounceMs: 10,
    storage: new MemoryStorage(),
    connectors: [connector],
  });
  appRef = app;
  t.after(() => app.close());

  await app.setFolder("xiaocai", workDir, true);

  // 1. Ambiguous model across codex & mirror -> honest error naming both.
  await assert.rejects(
    app.createWork("xiaocai", { title: "amb", goal: "g", criteria: ["c"], assignee: "t3code", folder: workDir, t3Model: "shared-model" }, "amb-1"),
    /多个 T3 Code 提供商都提供模型「shared-model」.*Codex.*Mirror/,
  );

  // 2. work_reassign to T3 Code with t3Provider + t3Model + t3ThinkingLevel.
  const selfWork = await app.createWork(
    "xiaocai",
    { title: "改派测试", goal: "初始任务", criteria: ["完成"], assignee: "self", folder: workDir },
    "reassign-src",
  );
  targetWorkId = selfWork.id;
  await app.command({ type: "message.send", requestId: "u-reassign", botId: "xiaocai", threadId: "dm:xiaocai", workId: selfWork.id, text: "改派到T3反重力" });
  await eventually(() => fixture.state.launchRequests.length === 1, "reassigned work launched on T3");
  assert.deepEqual(fixture.state.launchRequests[0]?.modelSelection, {
    instanceId: "antigravity",
    model: "gemini-4-neon",
    options: [{ id: "thinkingLevel", value: "low" }],
  });

  // 3. Idle thread + delivery: "immediate" where steer rejects when idle -> falls back to auto ("started") with NO false degradation notice.
  await eventually(() => fixture.state.threads[0]?.thread.status === "completed", "first turn completed");
  await app.command({ type: "message.send", requestId: "u-idle-imm", botId: "xiaocai", threadId: "dm:xiaocai", workId: selfWork.id, text: "空闲立即发送" });
  await eventually(() => fixture.state.sendRequests.length >= 2, "idle steer fell back to auto");
  assert.equal(fixture.state.sendRequests[0]?.mode, "steer");
  assert.equal(fixture.state.sendRequests[1]?.mode, "auto");
  await sleep(80);
  assert.equal(
    (await app.ledger()).data.messages.some((m) => m.requestId.startsWith("work-input-degraded:")),
    false,
    "idle fallback to started is immediate execution, not a degradation",
  );

  // 4. Busy thread + delivery: "queue" when queueUnsupported -> falls back to auto (steered) AND posts chat degradation notice.
  const t3Thread = fixture.state.threads[0]!;
  t3Thread.thread.status = "running";
  t3Thread.thread.activeRunId = t3Thread.thread.latestRunId;
  sendBehavior.queueUnsupported = true;
  await app.command({ type: "message.send", requestId: "u-q-deg", botId: "xiaocai", threadId: "dm:xiaocai", workId: selfWork.id, text: "队列降级测试" });
  await eventually(
    async () => (await app.ledger()).data.messages.some((m) => m.requestId.startsWith("work-input-degraded:")),
    "queue degradation notice delivered",
  );
  const qDeg = (await app.ledger()).data.messages.find((m) => m.requestId.startsWith("work-input-degraded:"))!;
  assert.match(qDeg.text, /不支持排队模式.*已降级为送达当前运行/);

  // 5. Switch ON + t3RequireApproval=true -> Bot approval hard-rejected even for low-risk command.
  const basePerms = (await app.ledger()).data.settings.permissions;
  await app.command({
    type: "settings.update",
    requestId: "edge-on",
    settings: { permissions: { ...basePerms, herdrBotApproval: true } },
  });
  let reqProj: Record<string, unknown> = { thread: { id: "" }, runtimeRequests: [], turnItems: [] };
  t.mock.method(T3ApprovalClient.prototype, "projection", async () => reqProj as never);
  const manualWork = await app.createWork(
    "xiaocai",
    {
      title: "强制人审",
      goal: "WAIT_HUMAN 强制人审",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3Provider: "antigravity",
      t3RequireApproval: true,
    },
    "manual-only",
  );
  await eventually(() => fixture.state.threads.length === 2, "manual work thread created");
  const manualThread = fixture.state.threads[1]!;
  reqProj = {
    thread: { id: manualThread.thread.threadId, worktreePath: workDir },
    runtimeRequests: [{ id: "req-man-1", kind: "command", status: "pending", responseCapability: { type: "live" } }],
    turnItems: [
      { id: "ap-man-1", type: "approval_request", runId: manualThread.thread.activeRunId!, requestId: "req-man-1", requestKind: "command", nativeItemRef: { driver: "codex", nativeId: "t-man" } },
      { type: "command_execution", runId: manualThread.thread.activeRunId!, nativeItemRef: { driver: "codex", nativeId: "t-man" }, input: "git status" },
    ],
  };
  await eventually(
    async () => (await app.ledger()).data.attentions.some((a) => a.workId === manualWork.id && a.state === "open"),
    "manual-only approval card opened",
  );
  const manualCard = (await app.ledger()).data.attentions.find((a) => a.workId === manualWork.id && a.state === "open")!;
  await assert.rejects(
    app.respondT3PermissionAsBot("xiaocai", { workId: manualWork.id, attentionId: manualCard.id, decision: "approve", reason: "低风险尝试" }, "t-man-try"),
    /要求全部 T3 Code 操作由用户本人审批/,
  );

  // 6. Guest-touched work with switch ON -> Bot approval hard-rejected.
  await app.mutateState((l) => {
    const w = l.data.works.find((item) => item.id === manualWork.id)!;
    delete w.t3RequireApproval;
    w.guestTouched = true;
  });
  await assert.rejects(
    app.respondT3PermissionAsBot("xiaocai", { workId: manualWork.id, attentionId: manualCard.id, decision: "approve", reason: "访客事项尝试" }, "t-guest-try"),
    /共享访客发起或参与的事项禁止 Bot 代审/,
  );
});

test("T3 thinking-level detection recognizes Antigravity thought_level, generic/renamed options, and preserves Codex/Claude/Pi without false positives", async (t) => {
  const realShapeProviders = [
    {
      providerInstanceId: "antigravity",
      driverKind: "antigravity",
      displayName: "Antigravity",
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"], default: "high" }],
        },
        {
          id: "gemini-4-carbon",
          label: "Gemini 4 Carbon",
          options: [{ id: "thought_level", values: ["low", "medium", "high"], default: "high" }],
        },
        {
          id: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          options: [{ id: "thought_level", values: ["low", "medium", "high"], default: "medium" }],
        },
        {
          id: "claude-sonnet-5-5",
          label: "Claude Sonnet 5.5",
          options: [{ id: "thought_level", values: ["low", "medium", "high"], default: "medium" }],
        },
        {
          id: "gemini-pro-orchestrator-neon",
          label: "Orchestrator (Neon)",
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "codex",
      driverKind: "codex",
      displayName: "Codex",
      models: [
        {
          id: "gpt-6.2-sol",
          options: [
            { id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max", "ultra"], default: "low" },
            { id: "serviceTier", values: ["default", "priority"], default: "priority" },
          ],
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "claudeAgent",
      driverKind: "claudeAgent",
      displayName: "Claude",
      models: [
        {
          id: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          options: [
            { id: "effort", values: ["low", "medium", "high", "xhigh", "max", "ultrathink"], default: "medium" },
            { id: "fastMode", values: [false, true] },
          ],
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "pi",
      driverKind: "pi",
      displayName: "Pi",
      models: [
        {
          id: "magpie/codex/gpt-6.2-sol",
          label: "GPT-6.2 Sol",
          options: [{ id: "thinking", values: ["low", "medium", "high", "xhigh", "max"], default: "max" }],
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "cursor",
      driverKind: "cursor",
      displayName: "Grok Build",
      models: [
        {
          id: "grok-4.7",
          label: "Grok 4.7",
          options: [
            { id: "contextWindow", values: ["256k", "500k"], default: "500k" },
            { id: "fastMode", values: [false, true], default: true },
            { id: "reasoning_effort", values: ["low", "medium", "high", "xhigh"], default: "high" },
          ],
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "opencode",
      driverKind: "opencode",
      displayName: "OpenCode",
      models: [
        {
          id: "opencode/muse-ember-1.1-free",
          label: "Muse Ember 1.1 Free",
          options: [{ id: "variant", values: ["t3:default", "minimal", "low", "medium", "high", "xhigh", "max"], default: "t3:default" }],
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "future",
      driverKind: "future",
      displayName: "Future Provider",
      models: [
        {
          id: "future-thinker",
          options: [
            { id: "reasoningSummary", values: ["auto", "concise", "detailed"], default: "auto" },
            { id: "deep_think_tier", values: ["off", "low", "medium", "high"], default: "medium" },
          ],
        },
        {
          id: "future-non-thinking",
          options: [
            { id: "verbosity", values: ["low", "medium", "high"], default: "medium" },
            { id: "reasoningSummary", values: ["auto", "concise", "detailed"], default: "auto" },
            { id: "serviceTier", values: ["default", "priority"], default: "default" },
          ],
        },
      ],
      constraints: [],
    },
  ];

  const caps = parseT3Capabilities({ runtimeMode: "full-access", providers: realShapeProviders });
  const front = formatFrontT3Providers(caps.providers);
  assert.ok(front);

  const findFrontModel = (providerId: string, modelId: string) =>
    front.find((p) => p.id === providerId)?.models.find((m) => m.id === modelId);

  assert.deepEqual(findFrontModel("antigravity", "gemini-4-neon"), {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    thinkingOptionId: "thought_level",
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    defaultThinkingLevel: "high",
  });
  assert.deepEqual(findFrontModel("antigravity", "gemini-4-carbon"), {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    thinkingOptionId: "thought_level",
    thinkingLevels: ["low", "medium", "high"],
    defaultThinkingLevel: "high",
  });
  assert.deepEqual(findFrontModel("antigravity", "claude-opus-5-5"), {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    thinkingOptionId: "thought_level",
    thinkingLevels: ["low", "medium", "high"],
    defaultThinkingLevel: "medium",
  });
  assert.deepEqual(findFrontModel("antigravity", "claude-sonnet-5-5"), {
    id: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    thinkingOptionId: "thought_level",
    thinkingLevels: ["low", "medium", "high"],
    defaultThinkingLevel: "medium",
  });
  assert.deepEqual(findFrontModel("antigravity", "gemini-pro-orchestrator-neon"), {
    id: "gemini-pro-orchestrator-neon",
    label: "Orchestrator (Neon)",
  });

  // Existing Codex / Claude / Pi and snake_case / generic providers
  assert.equal(findFrontModel("codex", "gpt-6.2-sol")?.thinkingOptionId, "reasoningEffort");
  assert.equal(findFrontModel("codex", "gpt-6.2-sol")?.defaultThinkingLevel, "low");
  assert.equal(findFrontModel("claudeAgent", "claude-opus-5-5")?.thinkingOptionId, "effort");
  assert.equal(findFrontModel("claudeAgent", "claude-opus-5-5")?.defaultThinkingLevel, "medium");
  assert.equal(findFrontModel("pi", "magpie/codex/gpt-6.2-sol")?.thinkingOptionId, "thinking");
  assert.equal(findFrontModel("pi", "magpie/codex/gpt-6.2-sol")?.defaultThinkingLevel, "max");
  assert.equal(findFrontModel("cursor", "grok-4.7")?.thinkingOptionId, "reasoning_effort");
  assert.equal(findFrontModel("cursor", "grok-4.7")?.defaultThinkingLevel, "high");
  assert.equal(findFrontModel("opencode", "opencode/muse-ember-1.1-free")?.thinkingOptionId, "variant");
  assert.equal(findFrontModel("opencode", "opencode/muse-ember-1.1-free")?.defaultThinkingLevel, "t3:default");
  assert.equal(findFrontModel("future", "future-thinker")?.thinkingOptionId, "deep_think_tier");
  assert.equal(findFrontModel("future", "future-thinker")?.defaultThinkingLevel, "medium");

  // Non-thinking options must NOT be misclassified as thinking levels
  assert.equal(findFrontModel("future", "future-non-thinking")?.thinkingOptionId, undefined);
  assert.equal(findFrontModel("future", "future-non-thinking")?.thinkingLevels, undefined);

  // End-to-end dispatch via T3CodeConnector + DeepBotApp
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-thought-"));
  const workDir = await mkdtemp(join(tmpdir(), "deepbot-t3-thought-proj-"));
  const fixture = await startT3Fixture({
    root: workDir,
    projects: [{ id: "p-agy", workspaceRoot: workDir, defaultModelSelection: null }],
    providers: realShapeProviders,
  });
  t.after(async () => {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  const connector = new T3CodeConnector({
    dataDir,
    url: fixture.url,
    token: "secret",
    pollMs: 0,
  });
  const mock = mockModels(() => call("pass"));
  const app = await DeepBotApp.open({
    dataDir,
    ...mock,
    provider: "test",
    modelId: "test-model",
    tickMs: 20,
    debounceMs: 10,
    storage: new MemoryStorage(),
    connectors: [connector],
  });
  t.after(() => app.close());

  await app.setFolder("xiaocai", workDir, true);

  // Connector status exposes Antigravity models with thought_level to the dispatcher list
  const liveT3Status = (await app.ledger()).data.connectors.find((c) => c.id === "t3code");
  const liveFront = formatFrontT3Providers(liveT3Status?.t3?.providers);
  assert.deepEqual(
    liveFront?.find((p) => p.id === "antigravity")?.models.find((m) => m.id === "gemini-4-neon"),
    {
      id: "gemini-4-neon",
      label: "Gemini 4 Neon",
      thinkingOptionId: "thought_level",
      thinkingLevels: ["low", "medium", "high", "xhigh"],
      defaultThinkingLevel: "high",
    },
  );

  // Antigravity Neon with thought_level + Chinese alias ("超高" -> "xhigh")
  await app.createWork(
    "xiaocai",
    {
      title: "反重力Neon超高",
      goal: "用反重力思考等级派活",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3Provider: "反重力",
      t3Model: "gemini-4-neon",
      t3ThinkingLevel: "超高",
    },
    "agy-neon-xhigh",
  );
  await eventually(() => fixture.state.launchRequests.length === 1, "antigravity neon launch");
  assert.deepEqual(fixture.state.launchRequests[0]?.modelSelection, {
    instanceId: "antigravity",
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "xhigh" }],
  });

  // Antigravity Claude Opus with thought_level
  await app.createWork(
    "xiaocai",
    {
      title: "反重力Opus高",
      goal: "反重力Opus测试",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3Provider: "antigravity",
      t3Model: "claude-opus-5-5",
      t3ThinkingLevel: "high",
    },
    "agy-opus-high",
  );
  await eventually(() => fixture.state.launchRequests.length === 2, "antigravity opus launch");
  assert.deepEqual(fixture.state.launchRequests[1]?.modelSelection, {
    instanceId: "antigravity",
    model: "claude-opus-5-5",
    options: [{ id: "thought_level", value: "high" }],
  });

  // Codex / Claude / Pi / Future provider keep their original option IDs
  await app.createWork(
    "xiaocai",
    {
      title: "Pi思考等级",
      goal: "Pi测试",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3Provider: "pi",
      t3ThinkingLevel: "max",
    },
    "pi-max",
  );
  await app.createWork(
    "xiaocai",
    {
      title: "Future思考等级",
      goal: "新提供商字段名测试",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3Provider: "future",
      t3Model: "future-thinker",
      t3ThinkingLevel: "high",
    },
    "future-high",
  );
  await eventually(() => fixture.state.launchRequests.length === 4, "pi and future launches");
  assert.deepEqual(fixture.state.launchRequests[2]?.modelSelection, {
    instanceId: "pi",
    model: "magpie/codex/gpt-6.2-sol",
    options: [{ id: "thinking", value: "max" }],
  });
  assert.deepEqual(fixture.state.launchRequests[3]?.modelSelection, {
    instanceId: "future",
    model: "future-thinker",
    options: [{ id: "deep_think_tier", value: "high" }],
  });

  // Unsupported level on Carbon and model without thinking option still fail cleanly
  await assert.rejects(
    app.createWork(
      "xiaocai",
      {
        title: "Carbon不支持xhigh",
        goal: "校验失败",
        criteria: ["完成"],
        assignee: "t3code",
        folder: workDir,
        t3Provider: "antigravity",
        t3Model: "gemini-4-carbon",
        t3ThinkingLevel: "xhigh",
      },
      "agy-carbon-bad",
    ),
    /不支持思考等级「xhigh」.*low、medium、high/,
  );
  await assert.rejects(
    app.createWork(
      "xiaocai",
      {
        title: "无思考等级模型",
        goal: "校验失败",
        criteria: ["完成"],
        assignee: "t3code",
        folder: workDir,
        t3Provider: "future",
        t3Model: "future-non-thinking",
        t3ThinkingLevel: "high",
      },
      "future-no-think",
    ),
    /不支持设置思考等级/,
  );
});

test("T3 dispatch sanitizes stale project default options across none, partial, and full model parameter modes", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-t3-stale-opts-"));
  const workDir = await mkdtemp(join(tmpdir(), "deepbot-t3-stale-proj-"));
  const allInvalidDir = await mkdtemp(join(tmpdir(), "deepbot-t3-all-invalid-proj-"));
  const omittedModelDir = await mkdtemp(join(tmpdir(), "deepbot-t3-omitted-proj-"));
  const providers = [
    {
      providerInstanceId: "codex",
      driverKind: "codex",
      displayName: "Codex",
      models: [
        {
          id: "gpt-6.2-sol",
          label: "GPT-6.2 Sol",
          options: [
            { id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max", "ultra"], default: "low" },
            { id: "serviceTier", values: ["default", "priority"], default: "priority" },
            { id: "cyberAccessProgram", values: ["standard"], default: "standard" },
          ],
        },
      ],
      omittedModels: 1,
      constraints: [],
    },
    {
      providerInstanceId: "antigravity",
      driverKind: "antigravity",
      displayName: "Antigravity",
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"], default: "high" }],
        },
      ],
      constraints: [],
    },
  ];
  const extraSearchModels = {
    codex: [
      {
        id: "gpt-6.1-archived",
        label: "GPT-6.1 Archived",
        options: [
          { id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" },
          { id: "serviceTier", values: ["default", "priority"], default: "priority" },
        ],
      },
    ],
  };
  const staleDefault = {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [
      { id: "reasoningEffort", value: "max" },
      { id: "serviceTier", value: "ultrafast" },
      { id: "cyberAccessProgram", value: "standard" },
      { id: "removedOption", value: true },
    ],
  };
  const fixture = await startT3Fixture({
    root: workDir,
    projects: [
      { id: "p-stale", workspaceRoot: workDir, title: "DeepBot", defaultModelSelection: staleDefault },
      {
        id: "p-all-stale",
        workspaceRoot: allInvalidDir,
        title: "AllStale",
        defaultModelSelection: {
          instanceId: "codex",
          model: "gpt-6.2-sol",
          options: [{ id: "serviceTier", value: "ultrafast" }],
        },
      },
      {
        id: "p-omitted",
        workspaceRoot: omittedModelDir,
        title: "OmittedDefault",
        defaultModelSelection: {
          instanceId: "codex",
          model: "gpt-6.1-archived",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "ultrafast" },
          ],
        },
      },
    ],
    providers,
    extraSearchModels,
  });
  t.after(async () => {
    await fixture.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
    await rm(allInvalidDir, { recursive: true, force: true });
    await rm(omittedModelDir, { recursive: true, force: true });
  });

  const connector = new T3CodeConnector({ dataDir, url: fixture.url, token: "secret", pollMs: 0 });
  const mock = mockModels(() => call("pass"));
  const app = await DeepBotApp.open({
    dataDir,
    ...mock,
    provider: "test",
    modelId: "test-model",
    tickMs: 20,
    debounceMs: 10,
    storage: new MemoryStorage(),
    connectors: [connector],
  });
  t.after(() => app.close());

  await app.setFolder("xiaocai", workDir, true);
  await app.setFolder("xiaocai", allInvalidDir, true);
  await app.setFolder("xiaocai", omittedModelDir, true);

  // 1. None specified -> drops stale serviceTier/removedOption, preserves valid project default options.
  await app.createWork(
    "xiaocai",
    { title: "不传模型", goal: "使用清理后的项目默认", criteria: ["完成"], assignee: "t3code", folder: workDir },
    "stale-none",
  );
  await eventually(() => fixture.state.launchRequests.length === 1, "launch stale-none");
  assert.deepEqual(fixture.state.launchRequests[0]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [
      { id: "reasoningEffort", value: "max" },
      { id: "cyberAccessProgram", value: "standard" },
    ],
  });

  // 1b. None specified when ALL default options are stale -> omits options completely.
  await app.createWork(
    "xiaocai",
    { title: "不传模型-全过期选项", goal: "清空过期选项", criteria: ["完成"], assignee: "t3code", folder: allInvalidDir },
    "stale-none-all-invalid",
  );
  await eventually(() => fixture.state.launchRequests.length === 2, "launch stale-none-all-invalid");
  assert.deepEqual(fixture.state.launchRequests[1]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
  });

  // 1c. None specified when default model is omitted from top catalog list -> resolves via search and sanitizes.
  await app.createWork(
    "xiaocai",
    { title: "不传模型-省略列表模型", goal: "搜索目录并清理选项", criteria: ["完成"], assignee: "t3code", folder: omittedModelDir },
    "stale-none-omitted",
  );
  await eventually(() => fixture.state.launchRequests.length === 3, "launch stale-none-omitted");
  assert.deepEqual(fixture.state.launchRequests[2]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.1-archived",
    options: [{ id: "reasoningEffort", value: "high" }],
  });

  // 2a. Partial: only thinkingLevel -> drops stale serviceTier, overrides reasoningEffort, keeps cyberAccessProgram.
  await app.createWork(
    "xiaocai",
    { title: "部分-仅思考等级", goal: "仅改思考等级", criteria: ["完成"], assignee: "t3code", folder: workDir, t3ThinkingLevel: "high" },
    "stale-partial-think",
  );
  await eventually(() => fixture.state.launchRequests.length === 4, "launch stale-partial-think");
  assert.deepEqual(fixture.state.launchRequests[3]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "cyberAccessProgram", value: "standard" },
    ],
  });

  // 2b. Partial: only provider matching project default -> strips stale serviceTier.
  await app.createWork(
    "xiaocai",
    { title: "部分-仅提供商", goal: "仅传提供商", criteria: ["完成"], assignee: "t3code", folder: workDir, t3Provider: "codex" },
    "stale-partial-provider",
  );
  await eventually(() => fixture.state.launchRequests.length === 5, "launch stale-partial-provider");
  assert.deepEqual(fixture.state.launchRequests[4]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [
      { id: "reasoningEffort", value: "max" },
      { id: "cyberAccessProgram", value: "standard" },
    ],
  });

  // 2c. Partial: only model matching project default -> strips stale serviceTier.
  await app.createWork(
    "xiaocai",
    { title: "部分-仅模型", goal: "仅传模型", criteria: ["完成"], assignee: "t3code", folder: workDir, t3Model: "gpt-6.2-sol" },
    "stale-partial-model",
  );
  await eventually(() => fixture.state.launchRequests.length === 6, "launch stale-partial-model");
  assert.deepEqual(fixture.state.launchRequests[5]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [
      { id: "reasoningEffort", value: "max" },
      { id: "cyberAccessProgram", value: "standard" },
    ],
  });

  // 3a. Full: provider + model + thinkingLevel matching project default -> strips stale serviceTier.
  await app.createWork(
    "xiaocai",
    {
      title: "全传-无options",
      goal: "全传提供商模型与思考等级",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3Provider: "codex",
      t3Model: "gpt-6.2-sol",
      t3ThinkingLevel: "xhigh",
    },
    "stale-full-params",
  );
  await eventually(() => fixture.state.launchRequests.length === 7, "launch stale-full-params");
  assert.deepEqual(fixture.state.launchRequests[6]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "cyberAccessProgram", value: "standard" },
    ],
  });

  // 3b. Full: explicit t3ModelSelection with valid options -> passes exact valid options.
  await app.createWork(
    "xiaocai",
    {
      title: "全传-带合法options",
      goal: "全传带合法选项",
      criteria: ["完成"],
      assignee: "t3code",
      folder: workDir,
      t3ModelSelection: {
        instanceId: "codex",
        model: "gpt-6.2-sol",
        options: [
          { id: "reasoningEffort", value: "medium" },
          { id: "serviceTier", value: "priority" },
        ],
      },
    },
    "stale-full-explicit-options",
  );
  await eventually(() => fixture.state.launchRequests.length === 8, "launch stale-full-explicit-options");
  assert.deepEqual(fixture.state.launchRequests[7]?.modelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [
      { id: "reasoningEffort", value: "medium" },
      { id: "serviceTier", value: "priority" },
    ],
  });

  // 3c. Explicit invalid option from caller is still rejected fast before dispatch.
  await assert.rejects(
    app.createWork(
      "xiaocai",
      {
        title: "显式非法选项",
        goal: "显式非法应被拒绝",
        criteria: ["完成"],
        assignee: "t3code",
        folder: workDir,
        t3ModelSelection: {
          instanceId: "codex",
          model: "gpt-6.2-sol",
          options: [{ id: "serviceTier", value: "ultrafast" }],
        },
      },
      "stale-explicit-invalid",
    ),
    /选项「serviceTier」不支持「ultrafast」.*default、priority/,
  );
});
