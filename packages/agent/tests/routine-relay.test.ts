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
