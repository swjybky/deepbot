import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage, Message as ModelMessage, Model, Api, TranscriptContext, StreamOptions, ToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";
import { buildFrontStateSlices, renderFrontDynamicState } from "../src/bot/tools.ts";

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

const systemText = (messages: ModelMessage[]) =>
  messages
    .filter((m) => m.role === "system")
    .map((m) => {
      const base = content(m);
      const sec = m.sections ? Object.values(m.sections).filter((v): v is string => typeof v === "string").join("\n") : "";
      return [base, sec].filter(Boolean).join("\n");
    })
    .join("\n");

const activeStateSection = (messages: ModelMessage[]) => {
  let value = "";
  for (const m of messages) {
    if (m.role === "system" && m.sections && "deepbot_state" in m.sections) {
      value = m.sections.deepbot_state ?? "";
    }
  }
  return value;
};

const isWorkerRequest = (messages: ModelMessage[]) =>
  messages.some((m) => (m.role as string) === "system" && JSON.stringify(m).includes("你是 DeepBot 的后台分身 self"));

const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];
const call = (name: string, args: ToolCall["arguments"] = {}): AssistantMessage["content"] => [
  { type: "toolCall", id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args },
];

type Script = (messages: ModelMessage[], signal?: AbortSignal) => AssistantMessage["content"] | Promise<AssistantMessage["content"]>;

function mockModels(script: Script) {
  const calls: { model: Model<Api>; messages: ModelMessage[] }[] = [];
  const model: Model<Api> = {
    id: "test-model",
    name: "Deterministic test model",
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
    calls.push({ model: _model, messages });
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
        result.content = out;
        result.stopReason = out.some((c) => c.type === "toolCall") ? "toolUse" : "stop";
        events.push({ type: "done", reason: result.stopReason, message: result });
      } catch (e) {
        result.stopReason = "error";
        result.errorMessage = String(e);
        events.push({ type: "error", reason: "error", error: result });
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
  return { models, calls };
}

async function openFixture(script?: Script) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-front-ctx-"));
  const mock = mockModels(
    script ??
      ((messages) => {
        const last = messages.filter((m) => m.role !== "system").at(-1);
        if (last?.role === "toolResult") return call("pass");
        if (isWorkerRequest(messages)) return text("后台执行完成");
        return text("收到");
      }),
  );
  const app = await DeepBotApp.open({
    dataDir,
    models: mock.models,
    provider: "test",
    modelId: "test-model",
    storage: new MemoryStorage(),
    debounceMs: 10,
    tickMs: 20,
  });
  return {
    dataDir,
    app,
    mock,
    async send(requestId: string, body: string, botId = "xiaocai") {
      await app.command({ type: "message.send", requestId, botId, threadId: `dm:${botId}`, text: body });
    },
    async cleanup() {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("foreground loads Bot workspace AGENTS.md on every turn and picks up disk edits", async () => {
  const f = await openFixture();
  try {
    const bot = (await f.app.ledger()).data.bots.find((b) => b.id === "xiaocai")!;
    const agentsPath = join(bot.workspace, "AGENTS.md");
    await writeFile(agentsPath, "你是小波，负责前端与前台上下文测试_V1", "utf8");

    await f.send("turn-1", "第一轮检查人设");
    await eventually(
      () => f.mock.calls.some((c) => c.model.provider === "test" && content(c.messages.filter((m) => m.role === "user").at(-1)).includes("第一轮检查人设")),
      "turn 1 model request",
    );
    const req1 = f.mock.calls.filter((c) => c.model.provider === "test").at(-1)!;
    assert.ok(systemText(req1.messages).includes("你是小波，负责前端与前台上下文测试_V1"), "turn 1 system prompt loads workspace AGENTS.md");

    // Edit AGENTS.md on disk without calling bot.upsert or restarting
    await writeFile(agentsPath, "你是小波，已切换为人设_V2", "utf8");
    await f.send("turn-2", "第二轮检查人设更新");
    await eventually(
      () => f.mock.calls.some((c) => c.model.provider === "test" && content(c.messages.filter((m) => m.role === "user").at(-1)).includes("第二轮检查人设更新")),
      "turn 2 model request",
    );
    const req2 = f.mock.calls.filter((c) => c.model.provider === "test").at(-1)!;
    const state2 = activeStateSection(req2.messages);
    assert.ok(state2.includes("你是小波，已切换为人设_V2"), "turn 2 dynamic state picks up updated workspace AGENTS.md");
    assert.ok(!state2.includes("测试_V1"), "turn 2 drops stale workspace AGENTS.md content");
  } finally {
    await f.cleanup();
  }
});

test("foreground loads project BOT.md without project AGENTS.md, flags missing BOT.md, and leaves worker AGENTS.md intact", async () => {
  const f = await openFixture();
  const projA = await mkdtemp(join(tmpdir(), "deepbot-proj-a-"));
  const projB = await mkdtemp(join(tmpdir(), "deepbot-proj-b-"));
  try {
    await writeFile(join(projA, "BOT.md"), "# Project A\n核心模块：订单与结算_BOT_BRIEF_A", "utf8");
    await writeFile(join(projA, "AGENTS.md"), "项目A编码规范：仅后台执行器可读_SECRET_AGENTS_A", "utf8");
    await writeFile(join(projB, "AGENTS.md"), "项目B编码规范：不可回退加载_SECRET_AGENTS_B", "utf8");

    await f.app.setFolder("xiaocai", projA, true);
    await f.app.setFolder("xiaocai", projB, true);

    await f.send("proj-turn-1", "汇报关联项目情况");
    await eventually(
      () => f.mock.calls.some((c) => c.model.provider === "test" && content(c.messages.filter((m) => m.role === "user").at(-1)).includes("汇报关联项目情况")),
      "foreground project request",
    );
    const frontCall = f.mock.calls.filter((c) => c.model.provider === "test").at(-1)!;
    const frontSys = systemText(frontCall.messages);
    assert.ok(frontSys.includes("核心模块：订单与结算_BOT_BRIEF_A"), "foreground loads projA/BOT.md");
    assert.ok(!frontSys.includes("SECRET_AGENTS_A"), "foreground does NOT load projA/AGENTS.md");
    assert.ok(!frontSys.includes("SECRET_AGENTS_B"), "foreground does NOT fall back to projB/AGENTS.md");
    assert.ok(frontSys.includes(projB) && frontSys.includes("缺少 BOT.md"), "foreground dynamic state flags missing BOT.md for projB");

    // Verify slices used by agy foreground reflect the same contract
    const l = await f.app.ledger();
    const bot = l.data.bots.find((b) => b.id === "xiaocai")!;
    const slice = buildFrontStateSlices(f.app, l, bot, bot.threadId).find((s) => s.key === "projectBriefs");
    assert.ok(slice, "agy state slices include projectBriefs");
    assert.ok(slice.content.includes("核心模块：订单与结算_BOT_BRIEF_A"));
    assert.ok(slice.content.includes(projB) && slice.content.includes("缺少 BOT.md"));
    assert.ok(!slice.content.includes("SECRET_AGENTS_A"));
    assert.ok(!slice.content.includes("SECRET_AGENTS_B"));

    // Verify background self worker STILL loads project AGENTS.md unchanged
    const work = await f.app.createWork(
      "xiaocai",
      { title: "后台核验项目A", goal: "核验执行器上下文", criteria: ["完成核验"], assignee: "self", folder: projA },
      "work-proj-a",
    );
    await eventually(
      () => f.mock.calls.some((c) => c.model.provider === "self:test"),
      "background self worker request",
    );
    const workerCall = f.mock.calls.find((c) => c.model.provider === "self:test")!;
    const workerSys = systemText(workerCall.messages);
    assert.ok(workerSys.includes("SECRET_AGENTS_A"), "background worker still loads projA/AGENTS.md");
    assert.ok(!workerSys.includes("BOT_BRIEF_A"), "background worker does not replace AGENTS.md with BOT.md");
    assert.ok(work.id);
  } finally {
    await f.cleanup();
    await rm(projA, { recursive: true, force: true });
    await rm(projB, { recursive: true, force: true });
  }
});

test("BOT.md length protection truncates excessive lines or characters with explicit notice", async () => {
  const f = await openFixture();
  const projLines = await mkdtemp(join(tmpdir(), "deepbot-proj-lines-"));
  const projChars = await mkdtemp(join(tmpdir(), "deepbot-proj-chars-"));
  const projEmpty = await mkdtemp(join(tmpdir(), "deepbot-proj-empty-"));
  try {
    const manyLines = Array.from({ length: 240 }, (_, i) => `LINE_${String(i + 1).padStart(3, "0")}`).join("\n");
    await writeFile(join(projLines, "BOT.md"), manyLines, "utf8");
    const longSingleLine = `HEAD_MARKER_${"测".repeat(14_000)}_TAIL_SHOULD_TRUNCATE`;
    await writeFile(join(projChars, "BOT.md"), longSingleLine, "utf8");
    await writeFile(join(projEmpty, "BOT.md"), "   \n\t\n  ", "utf8");

    await f.app.setFolder("xiaocai", projLines, true);
    await f.app.setFolder("xiaocai", projChars, true);
    await f.app.setFolder("xiaocai", projEmpty, true);

    const l = await f.app.ledger();
    const bot = l.data.bots.find((b) => b.id === "xiaocai")!;
    const rendered = renderFrontDynamicState(f.app, l, bot);

    // Line cap (200 lines)
    assert.ok(rendered.includes("LINE_001"), "keeps beginning lines");
    assert.ok(rendered.includes("LINE_200"), "keeps line 200");
    assert.ok(!rendered.includes("LINE_201"), "truncates lines beyond 200");

    // Char cap (~12,000 chars)
    assert.ok(rendered.includes("HEAD_MARKER_"), "keeps beginning of long single-line BOT.md");
    assert.ok(!rendered.includes("_TAIL_SHOULD_TRUNCATE"), "truncates characters beyond limit");
    assert.ok(rendered.includes("已截断"), "marks truncated BOT.md clearly");

    // Empty BOT.md treated as missing without crashing
    assert.ok(rendered.includes(`${projEmpty}（缺少 BOT.md）`) || (rendered.includes(projEmpty) && rendered.includes("缺少 BOT.md")), "empty BOT.md flagged as missing");

    // Non-existent / unreadable BOT.md path (directory named BOT.md) does not throw
    const projDirCollision = await mkdtemp(join(tmpdir(), "deepbot-proj-dir-"));
    try {
      await mkdir(join(projDirCollision, "BOT.md"));
      await f.app.setFolder("xiaocai", projDirCollision, true);
      const l2 = await f.app.ledger();
      const bot2 = l2.data.bots.find((b) => b.id === "xiaocai")!;
      const rendered2 = renderFrontDynamicState(f.app, l2, bot2);
      assert.ok(rendered2.includes(projDirCollision) && rendered2.includes("缺少 BOT.md"), "directory named BOT.md handled gracefully as missing");
    } finally {
      await rm(projDirCollision, { recursive: true, force: true });
    }
  } finally {
    await f.cleanup();
    await rm(projLines, { recursive: true, force: true });
    await rm(projChars, { recursive: true, force: true });
    await rm(projEmpty, { recursive: true, force: true });
  }
});

test("BOT.md exact 200-line boundary is not truncated, hot creation clears missing notice, and bot.instructions fallback works without AGENTS.md", async () => {
  const f = await openFixture();
  const proj = await mkdtemp(join(tmpdir(), "deepbot-proj-boundary-"));
  try {
    await f.app.command({
      type: "bot.upsert",
      requestId: "ui-persona",
      bot: { id: "xiaocai", name: "小菜", instructions: "UI兜底人设_FALLBACK_ONLY" },
    });
    await f.app.setFolder("xiaocai", proj, true);

    await f.send("b-turn-1", "创建BOT前第一轮");
    await eventually(
      () => f.mock.calls.some((c) => c.model.provider === "test" && content(c.messages.filter((m) => m.role === "user").at(-1)).includes("创建BOT前第一轮")),
      "boundary turn 1",
    );
    const state1 = activeStateSection(f.mock.calls.filter((c) => c.model.provider === "test").at(-1)!.messages);
    assert.ok(state1.includes("UI兜底人设_FALLBACK_ONLY"), "uses bot.instructions when workspace AGENTS.md does not exist");
    assert.ok(state1.includes(`${proj}（缺少 BOT.md）`), "flags missing BOT.md before file is created");

    const exact200 = Array.from({ length: 200 }, (_, i) => `EXACT_${String(i + 1).padStart(3, "0")}`).join("\n");
    await writeFile(join(proj, "BOT.md"), exact200, "utf8");

    await f.send("b-turn-2", "创建BOT后第二轮");
    await eventually(
      () => f.mock.calls.some((c) => c.model.provider === "test" && content(c.messages.filter((m) => m.role === "user").at(-1)).includes("创建BOT后第二轮")),
      "boundary turn 2",
    );
    const state2 = activeStateSection(f.mock.calls.filter((c) => c.model.provider === "test").at(-1)!.messages);
    assert.ok(state2.includes("EXACT_001") && state2.includes("EXACT_200"), "200-line BOT.md loaded in full");
    assert.ok(!state2.includes("已截断"), "200-line BOT.md within char cap is not marked truncated");
    assert.ok(!state2.includes("缺少 BOT.md"), "missing notice clears once BOT.md exists");
  } finally {
    await f.cleanup();
    await rm(proj, { recursive: true, force: true });
  }
});
