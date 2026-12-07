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
import { ctx } from "../src/runtime/conversation-values.ts";
import { LedgerDoc } from "../src/work/ledger.ts";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import type { HerdrConfig } from "../src/connectors/herdr-agents.ts";
import type { Connector, DispatchPort, HerdrPermissionInput, HerdrPermissionResponse } from "../src/connectors/port.ts";
import type {
  Brief,
  ConnectorStatus,
  DispatchCapabilities,
  RemoteAnswers,
  Report,
  SessionRef,
} from "../src/protocol.ts";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";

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

const herdrBin = process.execPath;
const herdrConfig: HerdrConfig = {
  hc: herdrBin,
  app: herdrBin,
  controlExisting: false,
  agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", models: ["opus"] }],
};

class StructuredHerdrConnector implements Connector, DispatchPort {
  readonly id = "herdr";
  readonly name = "Herdr";
  readonly dispatch = this;
  readonly records = new Map<string, { brief: Brief; reports: Report[]; cancelled: boolean }>();
  readonly requestReplies: { reportId: string; inputId: string; value: string; answers?: RemoteAnswers }[] = [];
  readonly terminalReplies: { sessionId: string; input: HerdrPermissionInput }[] = [];

  capabilities(): DispatchCapabilities {
    return { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: false };
  }
  async available() {
    return { available: true };
  }
  async status(): Promise<ConnectorStatus> {
    return {
      id: this.id,
      name: this.name,
      transport: "mcp",
      builtin: true,
      description: "Simulated Herdr with structured remoteRequest support",
      available: true,
      dispatch: this.capabilities(),
      herdr: {
        controlExisting: false,
        desktopAvailable: true,
        agents: [{ id: "claude", name: "Claude Code", models: ["opus"], installed: true }],
      },
    };
  }
  async start(input: { assignmentId: string; brief: Brief }): Promise<SessionRef> {
    if (!this.records.has(input.assignmentId)) {
      this.records.set(input.assignmentId, { brief: input.brief, reports: [], cancelled: false });
    }
    return { assignee: this.id, id: input.assignmentId, conversationId: "t9" };
  }
  async send() {}
  async cancel(ref: SessionRef) {
    const r = this.records.get(ref.id);
    if (r) r.cancelled = true;
  }
  async reattach(ref: SessionRef): Promise<"alive" | "lost"> {
    return this.records.has(ref.id) ? "alive" : "lost";
  }
  async *events(ref: SessionRef, cursor?: string) {
    const reports = this.records.get(ref.id)?.reports ?? [];
    const i = cursor ? reports.findIndex((r) => r.id === cursor) : -1;
    yield* reports.slice(i + 1);
  }
  async respondRequest(
    _session: SessionRef,
    reportId: string,
    input: { inputId: string; value: string; answers?: RemoteAnswers },
  ): Promise<{ value: string; resolvedBy?: "self" | "t3" } | { error: string }> {
    this.requestReplies.push({ reportId, ...input });
    return { value: input.value };
  }
  async respondHerdrPermission(session: SessionRef, input: HerdrPermissionInput): Promise<HerdrPermissionResponse> {
    this.terminalReplies.push({ sessionId: session.id, input });
    return { ok: true, status: "submitted", terminal: "t9", actionSummary: `mock:${input.decision}` };
  }
}

class OtherConnector implements Connector, DispatchPort {
  readonly id = "other-exec";
  readonly name = "Other";
  readonly dispatch = this;
  readonly records = new Map<string, { brief: Brief; reports: Report[] }>();

  capabilities(): DispatchCapabilities {
    return { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: false };
  }
  async available() {
    return { available: true };
  }
  async status(): Promise<ConnectorStatus> {
    return {
      id: this.id,
      name: this.name,
      transport: "acp",
      builtin: false,
      description: "Non-Herdr executor",
      available: true,
      dispatch: this.capabilities(),
    };
  }
  async start(input: { assignmentId: string; brief: Brief }): Promise<SessionRef> {
    if (!this.records.has(input.assignmentId)) {
      this.records.set(input.assignmentId, { brief: input.brief, reports: [] });
    }
    return { assignee: this.id, id: input.assignmentId };
  }
  async send() {}
  async cancel() {}
  async reattach(ref: SessionRef): Promise<"alive" | "lost"> {
    return this.records.has(ref.id) ? "alive" : "lost";
  }
  async *events(ref: SessionRef, cursor?: string) {
    const reports = this.records.get(ref.id)?.reports ?? [];
    const i = cursor ? reports.findIndex((r) => r.id === cursor) : -1;
    yield* reports.slice(i + 1);
  }
}

async function openFixture(options: {
  script: Script;
  connectors?: Connector[];
  persistent?: boolean;
  partitioned?: boolean;
}) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-approval-"));
  const mock = mockModels(options.script);
  const open = () =>
    DeepBotApp.open({
      dataDir,
      ...(options.partitioned === false ? { partitioned: false } : {}),
      ...mock,
      provider: "test",
      modelId: "test-model",
      tickMs: 20,
      debounceMs: 10,
      ...(options.persistent ? {} : { storage: new MemoryStorage() }),
      ...(options.connectors ? { connectors: options.connectors } : {}),
    });
  const app = await open();
  return {
    app,
    dataDir,
    mock,
    open,
    cleanup: async () => {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("herdrBotApproval defaults to false, persists across restarts, and migrates legacy ledgers", async () => {
  const f = await openFixture({
    persistent: true,
    partitioned: false,
    script: () => call("pass"),
  });
  let app = f.app;
  try {
    // 1. Fresh instance defaults to false
    assert.equal((await app.ledger()).data.settings.permissions.herdrBotApproval, false);

    // 2. settings.update turns it on and survives restart
    const basePerms = (await app.ledger()).data.settings.permissions;
    await app.command({
      type: "settings.update",
      requestId: "enable-herdr-approval",
      settings: { permissions: { ...basePerms, herdrBotApproval: true } },
    });
    assert.equal((await app.ledger()).data.settings.permissions.herdrBotApproval, true);
    await app.close();
    app = await f.open();
    assert.equal((await app.ledger()).data.settings.permissions.herdrBotApproval, true);

    // 3. Legacy ledger without herdrBotApproval migrates to false
    const root = app["root"];
    await root.commit(async (tx) => {
      const l = await tx.doc(LedgerDoc, root.id);
      delete l.data.settings.permissions.herdrBotApproval;
    }, ctx);
    await app.close();
    app = await f.open();
    assert.equal((await app.ledger()).data.settings.permissions.herdrBotApproval, false);
  } finally {
    await app.close();
    await rm(f.dataDir, { recursive: true, force: true });
  }
});

test("when herdrBotApproval is off, blocked permission and remoteRequest do not auto-approve and server hard-rejects tool calls", async () => {
  const core = fakeHerdr();
  let toolErrorText = "";
  let blockedPromptSeen = false;
  let stateWhenBlocked = "";

  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-off-"));
  const herdr = new HerdrConnector({ dataDir, config: herdrConfig, run: core.run, observeMs: 0 });
  const mock = mockModels((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    if (last?.role === "toolResult") {
      if (last.isError) toolErrorText = content(last);
      return call("pass");
    }
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    if (prompt.includes("派活结构化汇报") && prompt.includes("herdrPermission")) {
      blockedPromptSeen = true;
      stateWhenBlocked = activeStateSection(messages);
      const match = prompt.match(/"workId":"([^"]+)"/);
      return call("herdr_permission_respond", {
        workId: match![1]!,
        decision: "approve",
        reason: "尝试越权代审",
      });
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
    connectors: [herdr],
  });
  try {
    const work = await app.createWork(
      "xiaocai",
      { title: "关闭开关测试", goal: "运行测试", criteria: ["测试通过"], assignee: "herdr" },
      "off-1",
    );
    await eventually(async () => {
      const a = (await app.ledger()).data.assignments.find((x) => x.workId === work.id);
      return a?.state === "running" && Boolean(a.sessionRef);
    }, "herdr assignment running");

    const terminal = core.terminals.get("t9")!;
    terminal.status = "blocked";
    terminal.kind = "permission";
    terminal.screen = "Allow `npm test`? (y/n)";

    await eventually(() => blockedPromptSeen && toolErrorText.length > 0, "bot attempted approval and got rejected");
    assert.match(stateWhenBlocked, /Herdr 权限代审：已关闭/);
    assert.match(toolErrorText, /开关已关闭/);
    assert.equal(core.keysSent.length, 0);
    assert.equal(core.sent.filter((s) => s.force).length, 0);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }

  // Also test structured remoteRequest approval card with switch off
  const structured = new StructuredHerdrConnector();
  const f2 = await openFixture({
    connectors: [structured],
    script: () => call("pass"),
  });
  try {
    const work = await f2.app.createWork(
      "xiaocai",
      { title: "关闭开关卡片测试", goal: "修改配置", criteria: ["完成"], assignee: "herdr" },
      "off-card",
    );
    await eventually(async () => {
      const a = (await f2.app.ledger()).data.assignments.find((x) => x.workId === work.id);
      return a?.state === "running" && Boolean(a.sessionRef);
    }, "structured assignment running");
    const assignment = (await f2.app.ledger()).data.assignments.find((x) => x.workId === work.id)!;
    const reqCountBefore = f2.mock.requests.length;

    await f2.app.acceptReport({
      id: "herdr-card-off-1",
      assignmentId: assignment.id,
      kind: "permission",
      text: "Herdr 请求执行 git status",
      remoteRequest: {
        kind: "approval",
        options: ["批准", "拒绝"],
        executor: { kind: "herdr", assignee: "herdr", label: "Herdr" },
      },
      createdAt: Date.now(),
    });
    await sleep(120);
    assert.equal(f2.mock.requests.length, reqCountBefore, "switch off must not wake Bot for remoteRequest card");
    assert.equal(structured.requestReplies.length, 0);
    const card = (await f2.app.ledger()).data.attentions.find((a) => a.id === "report-attention:herdr-card-off-1")!;
    assert.equal(card.state, "open");

    await assert.rejects(
      f2.app.respondHerdrPermissionAsBot(
        "xiaocai",
        { workId: work.id, attentionId: card.id, decision: "approve", reason: "越权尝试" },
        "task-off-card",
      ),
      /开关已关闭/,
    );
    assert.equal(structured.requestReplies.length, 0);
    assert.equal((await f2.app.ledger()).data.attentions.find((a) => a.id === card.id)?.state, "open");
  } finally {
    await f2.cleanup();
  }
});

test("when herdrBotApproval is on, Bot handles terminal approve, reject, multi-select options/keys, and escalate", async () => {
  const core = fakeHerdr();
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-on-"));
  const herdr = new HerdrConnector({ dataDir, config: herdrConfig, run: core.run, observeMs: 0 });
  const actions: Record<string, unknown>[] = [];
  let promptIndex = 0;

  const mock = mockModels((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    if (last?.role === "toolResult") {
      return call("pass");
    }
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    if (prompt.includes("派活结构化汇报") && prompt.includes("herdrPermission")) {
      const workId = prompt.match(/"workId":"([^"]+)"/)![1]!;
      assert.match(activeStateSection(messages), /Herdr 权限代审：已开启/);
      const step = ++promptIndex;
      if (step === 1) {
        const args = { workId, decision: "approve", reason: "运行单元测试符合任务目标" };
        actions.push(args);
        return call("herdr_permission_respond", args);
      }
      if (step === 2) {
        const args = { workId, decision: "reject", reason: "不允许写入项目外文件" };
        actions.push(args);
        return call("herdr_permission_respond", args);
      }
      if (step === 3) {
        const args = { workId, decision: "select", options: ["1", "3"], reason: "勾选 lint 与 test 两项" };
        actions.push(args);
        return call("herdr_permission_respond", args);
      }
      if (step === 4) {
        const args = { workId, decision: "select", keys: ["space", "down", "space", "enter"], reason: "TUI 多选框操作" };
        actions.push(args);
        return call("herdr_permission_respond", args);
      }
      const args = {
        workId,
        decision: "escalate",
        reason: "涉及推送远端分支，风险较高需主人确认",
        message: "请核对是否允许推送到 origin/main。",
      };
      actions.push(args);
      return call("herdr_permission_respond", args);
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
    connectors: [herdr],
  });
  try {
    const basePerms = (await app.ledger()).data.settings.permissions;
    await app.command({
      type: "settings.update",
      requestId: "on-perm",
      settings: { permissions: { ...basePerms, herdrBotApproval: true } },
    });

    const work = await app.createWork(
      "xiaocai",
      { title: "终端代审全流程", goal: "修复测试并提交", criteria: ["测试通过"], assignee: "herdr" },
      "on-term",
    );
    await eventually(async () => {
      const a = (await app.ledger()).data.assignments.find((x) => x.workId === work.id);
      return a?.state === "running" && Boolean(a.sessionRef);
    }, "herdr assignment running");

    const terminal = core.terminals.get("t9")!;
    const triggerBlocked = (screen: string) => {
      terminal.status = "blocked";
      terminal.kind = "permission";
      terminal.screen = screen;
    };

    // Step 1: approve -> enter
    triggerBlocked("Allow `pnpm test`?");
    await eventually(async () => {
      const w = (await app.ledger()).data.works.find((x) => x.id === work.id)!;
      return w.botApprovals?.length === 1 && w.phase === "running";
    }, "step 1 approve");
    assert.deepEqual(core.keysSent.at(-1), { terminal: "t9", keys: ["enter"] });

    // Step 2: reject -> esc
    triggerBlocked("Allow writing /etc/hosts?");
    await eventually(async () => {
      const w = (await app.ledger()).data.works.find((x) => x.id === work.id)!;
      return w.botApprovals?.length === 2 && w.phase === "running";
    }, "step 2 reject");
    assert.deepEqual(core.keysSent.at(-1), { terminal: "t9", keys: ["esc"] });

    // Step 3: select with options -> hc send --force 1,3
    triggerBlocked("Select checks: 1. lint 2. docs 3. test");
    await eventually(async () => {
      const w = (await app.ledger()).data.works.find((x) => x.id === work.id)!;
      return w.botApprovals?.length === 3 && w.phase === "running";
    }, "step 3 select options");
    assert.deepEqual(core.sent.at(-1), { terminal: "t9", text: "1,3", force: true });

    // Step 4: select with keys -> hc keys space down space enter
    triggerBlocked("Toggle items with Space and press Enter");
    await eventually(async () => {
      const w = (await app.ledger()).data.works.find((x) => x.id === work.id)!;
      return w.botApprovals?.length === 4 && w.phase === "running";
    }, "step 4 select keys");
    assert.deepEqual(core.keysSent.at(-1), { terminal: "t9", keys: ["space", "down", "space", "enter"] });

    // Step 5: escalate -> no keys/send sent, phase stays waiting, reminder delivered to chat
    const keysBeforeEscalate = core.keysSent.length;
    const sentBeforeEscalate = core.sent.length;
    triggerBlocked("Allow `git push origin main`?");
    await eventually(async () => {
      const l = await app.ledger();
      return l.data.messages.some(
        (m) => m.workId === work.id && m.requestId.startsWith("herdr-perm-escalate:"),
      );
    }, "step 5 escalate message delivered");

    assert.equal(core.keysSent.length, keysBeforeEscalate, "escalate must not send keys to Herdr");
    assert.equal(core.sent.length, sentBeforeEscalate, "escalate must not send text to Herdr");
    const finalLedger = await app.ledger();
    const finalWork = finalLedger.data.works.find((x) => x.id === work.id)!;
    assert.equal(finalWork.phase, "waiting");
    assert.match(finalWork.progress, /等待你处理 Herdr 权限：涉及推送远端分支/);
    assert.equal(finalWork.botApprovals?.length, 4);
    const escalateMsg = finalLedger.data.messages.find((m) => m.requestId.startsWith("herdr-perm-escalate:"))!;
    assert.equal(escalateMsg.workId, work.id);
    assert.equal(escalateMsg.workTitle, work.title);
    assert.match(escalateMsg.text, /涉及推送远端分支/);
    assert.equal(actions.length, 5);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("when herdrBotApproval is on, structured Herdr remoteRequest approval and multiSelect question cards wake Bot and resolve or escalate", async () => {
  const structured = new StructuredHerdrConnector();
  const seenOpenAttentions: string[] = [];

  const f = await openFixture({
    connectors: [structured],
    script: (messages) => {
      const last = messages.filter((m) => m.role !== "system").at(-1);
      if (last?.role === "toolResult") return call("pass");
      const prompt = content(messages.filter((m) => m.role === "user").at(-1));
      if (prompt.includes("Herdr 权限/提问审批卡片需要你自主评审")) {
        seenOpenAttentions.push(prompt);
        const workId = prompt.match(/"workId":"([^"]+)"/)![1]!;
        const attentionId = prompt.match(/"attentionId":"([^"]+)"/)![1]!;
        if (attentionId.endsWith("card-approve-1")) {
          return call("herdr_permission_respond", {
            workId,
            attentionId,
            decision: "approve",
            reason: "只读检查命令低风险",
          });
        }
        if (attentionId.endsWith("card-multi-2")) {
          return call("herdr_permission_respond", {
            workId,
            attentionId,
            decision: "select",
            options: ["选项 A", "opt_b"],
            reason: "按项目规范同时启用 A 和 B",
          });
        }
        if (attentionId.endsWith("card-escalate-3")) {
          return call("herdr_permission_respond", {
            workId,
            attentionId,
            decision: "escalate",
            reason: "需要主人确认是否删除生产索引",
          });
        }
      }
      return call("pass");
    },
  });
  try {
    const basePerms = (await f.app.ledger()).data.settings.permissions;
    await f.app.command({
      type: "settings.update",
      requestId: "enable-structured",
      settings: { permissions: { ...basePerms, herdrBotApproval: true } },
    });

    const work = await f.app.createWork(
      "xiaocai",
      { title: "结构化卡片代审", goal: "完成配置", criteria: ["已配置"], assignee: "herdr" },
      "struct-1",
    );
    await eventually(async () => {
      const a = (await f.app.ledger()).data.assignments.find((x) => x.workId === work.id);
      return a?.state === "running" && Boolean(a.sessionRef);
    }, "structured herdr assignment running");
    const assignment = (await f.app.ledger()).data.assignments.find((x) => x.workId === work.id)!;

    // 1. Approval card -> auto-wakes Bot, approves, resolves card
    await f.app.acceptReport({
      id: "card-approve-1",
      assignmentId: assignment.id,
      kind: "permission",
      text: "允许运行 git status？",
      remoteRequest: {
        kind: "approval",
        options: ["批准", "拒绝"],
        executor: { kind: "herdr", assignee: "herdr", label: "Herdr" },
      },
      createdAt: Date.now(),
    });
    await eventually(async () => {
      const l = await f.app.ledger();
      const card = l.data.attentions.find((a) => a.id === "report-attention:card-approve-1");
      return card?.state === "resolved";
    }, "approval card resolved by Bot");

    let ledger = await f.app.ledger();
    const card1 = ledger.data.attentions.find((a) => a.id === "report-attention:card-approve-1")!;
    assert.equal(card1.value, "批准");
    assert.deepEqual(card1.answeredVia, { kind: "bot", messageIds: [] });
    assert.equal(ledger.data.works.find((w) => w.id === work.id)!.phase, "running");
    assert.equal(structured.requestReplies.length, 1);
    assert.equal(structured.requestReplies[0]!.value, "批准");
    assert.ok(seenOpenAttentions[0]!.includes('"canBotApproveHerdr":true'));

    // 2. Multi-select question card -> auto-wakes Bot, resolves with validated answers (label + value)
    await f.app.acceptReport({
      id: "card-multi-2",
      assignmentId: assignment.id,
      kind: "question",
      text: "选择要启用的检查项",
      remoteRequest: {
        kind: "question",
        executor: { kind: "herdr", assignee: "herdr", label: "Herdr" },
        questions: [
          {
            id: "q1",
            question: "选择要启用的检查项",
            multiSelect: true,
            allowCustomAnswer: false,
            options: [
              { label: "选项 A", value: "opt_a" },
              { label: "选项 B", value: "opt_b" },
              { label: "选项 C", value: "opt_c" },
            ],
          },
        ],
      },
      createdAt: Date.now(),
    });
    await eventually(async () => {
      const l = await f.app.ledger();
      const card = l.data.attentions.find((a) => a.id === "report-attention:card-multi-2");
      return card?.state === "resolved";
    }, "multiSelect question card resolved by Bot");

    ledger = await f.app.ledger();
    const card2 = ledger.data.attentions.find((a) => a.id === "report-attention:card-multi-2")!;
    assert.equal(card2.value, "选项 A / 选项 B");
    assert.deepEqual(card2.answeredVia, { kind: "bot", messageIds: [] });
    assert.equal(structured.requestReplies.length, 2);
    assert.deepEqual(structured.requestReplies[1]!.answers, { q1: ["opt_a", "opt_b"] });
    const workAfterMulti = ledger.data.works.find((w) => w.id === work.id)!;
    assert.equal(workAfterMulti.phase, "running");
    assert.equal(workAfterMulti.botApprovals?.length, 2);

    // 3. Approval card escalated -> respondRequest NOT called, card stays open
    await f.app.acceptReport({
      id: "card-escalate-3",
      assignmentId: assignment.id,
      kind: "permission",
      text: "允许删除生产索引？",
      remoteRequest: {
        kind: "approval",
        options: ["批准", "拒绝"],
        executor: { kind: "herdr", assignee: "herdr", label: "Herdr" },
      },
      createdAt: Date.now(),
    });
    await eventually(async () => {
      const l = await f.app.ledger();
      return l.data.messages.some((m) => m.requestId.startsWith("herdr-perm-escalate:"));
    }, "card escalated to user");

    ledger = await f.app.ledger();
    const card3 = ledger.data.attentions.find((a) => a.id === "report-attention:card-escalate-3")!;
    assert.equal(card3.state, "open", "escalated card must remain open for user");
    assert.equal(structured.requestReplies.length, 2, "escalate must not submit respondRequest");
    assert.equal(ledger.data.works.find((w) => w.id === work.id)!.phase, "waiting");
  } finally {
    await f.cleanup();
  }
});

test("guest-originated and guest-touched local Herdr works allow Bot auto-approval when herdrBotApproval is on, while cross-executor and remote Herdr remain blocked", async () => {
  const structured = new StructuredHerdrConnector();
  const remoteHerdr: Connector & DispatchPort = {
    id: "herdr:macmini",
    name: "Herdr (macmini)",
    get dispatch() { return this; },
    capabilities: () => ({ steer: true, cancel: true, reattach: true, permissionRelay: true, stream: false }),
    available: async () => ({ available: true }),
    status: async () => ({
      id: "herdr:macmini",
      name: "Herdr (macmini)",
      transport: "mcp",
      builtin: false,
      description: "Remote Herdr mock",
      available: true,
      dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: false },
      herdr: { controlExisting: false, desktopAvailable: false, machine: "macmini", agents: [{ id: "claude", name: "Claude Code", models: ["opus"], installed: true }] },
    }),
    start: async ({ assignmentId }) => ({ assignee: "herdr:macmini", id: assignmentId, conversationId: "macmini:t1" }),
    send: async () => {},
    cancel: async () => {},
    reattach: async () => "alive",
    events: async function* () {},
  };
  const other = new OtherConnector();
  const f = await openFixture({
    connectors: [structured, remoteHerdr, other],
    script: (messages) => {
      const last = messages.filter((m) => m.role !== "system").at(-1);
      if (last?.role === "toolResult") return call("pass");
      const prompt = content(messages.filter((m) => m.role === "user").at(-1));
      if (prompt.includes("Herdr 权限/提问审批卡片需要你自主评审") && prompt.includes("guest-herdr-card")) {
        const workId = prompt.match(/"workId":"([^"]+)"/)![1]!;
        const attentionId = prompt.match(/"attentionId":"([^"]+)"/)![1]!;
        assert.ok(prompt.includes('"canBotApproveHerdr":true'));
        return call("herdr_permission_respond", {
          workId,
          attentionId,
          decision: "approve",
          reason: "协作者发起的本机 Herdr 事项允许代审",
        });
      }
      return call("pass");
    },
  });
  try {
    const basePerms = (await f.app.ledger()).data.settings.permissions;
    await f.app.command({
      type: "settings.update",
      requestId: "enable-redline",
      settings: { permissions: { ...basePerms, herdrBotApproval: true } },
    });

    // 1. Guest-requested local Herdr work wakes Bot and resolves card via herdr_permission_respond
    const guestWork = await f.app.createWork(
      "xiaocai",
      { title: "访客事项", goal: "访客任务", criteria: ["完成"], assignee: "herdr" },
      "guest-req",
    );
    await eventually(async () => {
      const a = (await f.app.ledger()).data.assignments.find((x) => x.workId === guestWork.id);
      return a?.state === "running" && Boolean(a.sessionRef);
    }, "guest work assignment running");
    await f.app.mutateState((l) => {
      const w = l.data.works.find((x) => x.id === guestWork.id)!;
      w.requestedBy = "acct:guest-1";
      w.requestedByName = "访客甲";
    });
    const guestAssignment = (await f.app.ledger()).data.assignments.find((x) => x.workId === guestWork.id)!;
    await f.app.acceptReport({
      id: "guest-herdr-card",
      assignmentId: guestAssignment.id,
      kind: "permission",
      text: "访客事项权限请求",
      remoteRequest: {
        kind: "approval",
        options: ["批准", "拒绝"],
        executor: { kind: "herdr", assignee: "herdr", label: "Herdr" },
      },
      createdAt: Date.now(),
    });
    await eventually(async () => {
      const card = (await f.app.ledger()).data.attentions.find((a) => a.id === "report-attention:guest-herdr-card");
      return card?.state === "resolved";
    }, "guest Herdr work card auto-approved by Bot");
    assert.equal(structured.requestReplies.length, 1);
    assert.equal(structured.requestReplies[0]!.value, "批准");

    // 2. Owner work with guestTouched = true is also allowed for local Herdr Bot approval
    const touchedWork = await f.app.createWork(
      "xiaocai",
      { title: "访客触碰事项", goal: "主人发起但访客补充过", criteria: ["完成"], assignee: "herdr" },
      "guest-touched",
    );
    await eventually(async () => {
      const a = (await f.app.ledger()).data.assignments.find((x) => x.workId === touchedWork.id);
      return a?.state === "running" && Boolean(a.sessionRef);
    }, "touched work assignment running");
    await f.app.mutateState((l) => {
      const w = l.data.works.find((x) => x.id === touchedWork.id)!;
      w.guestTouched = true;
    });
    const touchedRes = await f.app.respondHerdrPermissionAsBot(
      "xiaocai",
      { workId: touchedWork.id, decision: "approve", reason: "代审协作者补充过的本机 Herdr 事项" },
      "task-guest-touched",
    );
    assert.equal(touchedRes.status, "submitted");
    assert.equal(structured.terminalReplies.length, 1);

    // 3. Remote Herdr remains strictly blocked from Bot auto-approval
    const remoteWork = await f.app.createWork(
      "xiaocai",
      { title: "远端 Herdr 事项", goal: "远端任务", criteria: ["完成"], assignee: "herdr:macmini" },
      "remote-herdr-1",
    );
    await eventually(async () => {
      const a = (await f.app.ledger()).data.assignments.find((x) => x.workId === remoteWork.id);
      return a?.state === "running" && Boolean(a.sessionRef);
    }, "remote herdr assignment running");
    await assert.rejects(
      f.app.respondHerdrPermissionAsBot(
        "xiaocai",
        { workId: remoteWork.id, decision: "approve", reason: "尝试代审远端 Herdr" },
        "task-remote-herdr",
      ),
      /远端 Herdr/,
    );

    // 4. Non-Herdr executor (other-exec)
    const otherWork = await f.app.createWork(
      "xiaocai",
      { title: "非 Herdr 事项", goal: "其他执行器", criteria: ["完成"], assignee: "other-exec" },
      "other-1",
    );
    await eventually(async () => {
      const a = (await f.app.ledger()).data.assignments.find((x) => x.workId === otherWork.id);
      return a?.state === "running" && Boolean(a.sessionRef);
    }, "other-exec assignment running");
    await assert.rejects(
      f.app.respondHerdrPermissionAsBot(
        "xiaocai",
        { workId: otherWork.id, decision: "approve", reason: "跨执行器调用" },
        "task-other",
      ),
      /仅支持处理 Herdr 事项的权限审批/,
    );

    // 5. Self executor
    const selfWork = await f.app.createWork(
      "xiaocai",
      { title: "Self 事项", goal: "自己跑", criteria: ["完成"], assignee: "self" },
      "self-1",
    );
    await f.app.mutateState((l) => {
      const a = l.data.assignments.find((x) => x.workId === selfWork.id)!;
      a.state = "running";
      a.sessionRef = { assignee: "self", id: a.id, conversationId: "999" };
    });
    await assert.rejects(
      f.app.respondHerdrPermissionAsBot(
        "xiaocai",
        { workId: selfWork.id, decision: "approve", reason: "self 事项调用" },
        "task-self",
      ),
      /仅支持处理 Herdr 事项的权限审批/,
    );
  } finally {
    await f.cleanup();
  }
});
