import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { AgentMessage } from "../src/protocol.ts";
import { executeWorkSend } from "../src/bot/tools.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { createConfiguredModelRuntime } from "../src/runtime/model-config.ts";

const fixtureCli = resolve(dirname(fileURLToPath(import.meta.url)), "./fixtures/agy-cli.mjs");
chmodSync(fixtureCli, 0o755);

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
async function eventually(check: () => unknown | Promise<unknown>, label: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (err) {
      lastError = err;
    }
    await sleep(25);
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

async function openAgyTestApp(extraEnv: Record<string, string> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-agy-test-"));
  const stateFile = join(dataDir, "mock-agy-state.json");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DEEPBOT_DATA_DIR: dataDir,
    DEEPBOT_PROVIDER: "antigravity",
    DEEPBOT_MODEL: "gemini-4-carbon-high",
    DEEPBOT_API: "antigravity-cli",
    DEEPBOT_AGY_COMMAND: fixtureCli,
    DEEPBOT_AGY_MOCK_STATE: stateFile,
    ...extraEnv,
  };
  const configured = await createConfiguredModelRuntime({
    path: join(dataDir, "models.json"),
    env,
    loadDotEnv: false,
  });
  const events: AgentMessage[] = [];
  const app = await DeepBotApp.open({
    dataDir,
    models: configured.models,
    modelSettings: configured.modelSettings,
    provider: configured.provider,
    modelId: configured.modelId,
    storage: new MemoryStorage(),
    debounceMs: 20,
    tickMs: 25,
    emit: ev => { events.push(ev); },
  });
  return {
    dataDir,
    stateFile,
    events,
    app,
    modelSettings: configured.modelSettings,
    readMockState: () => JSON.parse(readFileSync(stateFile, "utf8")) as {
      sessions: Record<string, { cwd: string; model: string; loads: number; prompts: number }>;
      calls: { sessionId: string; cwd: string; model: string; agentsText: string; hasMcp: boolean; promptSnippet: string }[];
    },
    cleanup: async () => {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("antigravity model.list and model.test inspect local agy CLI without mutating saved models", async () => {
  const ctx = await openAgyTestApp();
  try {
    const signal = AbortSignal.timeout(10_000);
    const listed = await ctx.modelSettings.inspect(
      "model.list",
      { id: "draft-agy", provider: "antigravity", api: "antigravity-cli", model: "default" },
      undefined,
      signal,
    );
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.models, [
      "default",
      "gemini-4-carbon-high",
      "claude-sonnet-5-5-high",
      "claude-opus-5-5-high",
    ]);

    const tested = await ctx.modelSettings.inspect(
      "model.test",
      { id: "draft-agy", provider: "antigravity", api: "antigravity-cli", model: "claude-sonnet-5-5-high" },
      undefined,
      signal,
    );
    assert.equal(tested.ok, true);
    assert.match(tested.message, /反重力/);
  } finally {
    await ctx.cleanup();
  }

  const unauth = await openAgyTestApp({ DEEPBOT_AGY_MOCK_AUTH: "unauthenticated" });
  try {
    await assert.rejects(
      unauth.modelSettings.inspect(
        "model.test",
        { id: "draft-unauth", provider: "antigravity", api: "antigravity-cli", model: "default" },
        undefined,
        AbortSignal.timeout(10_000),
      ),
      /尚未登录/,
    );
  } finally {
    await unauth.cleanup();
  }
});

test("antigravity Bot syncs AGENTS.md bidirectionally and runs foreground chat + Bridge MCP tools in its workspace", async () => {
  const ctx = await openAgyTestApp();
  try {
    const snap0 = (await ctx.app.ledger()).data;
    const bot0 = snap0.bots.find(b => b.id === "xiaocai")!;
    const agentsFile = join(bot0.workspace, "AGENTS.md");
    const claudeFile = join(bot0.workspace, "CLAUDE.md");
    assert.equal(existsSync(agentsFile), true, "AGENTS.md is created in Bot workspace");
    assert.equal(readFileSync(claudeFile, "utf8"), "@AGENTS.md\n", "CLAUDE.md shim points to AGENTS.md");

    // 1. UI -> AGENTS.md sync
    await ctx.app.command({
      type: "bot.upsert",
      requestId: "set-persona-1",
      bot: { id: "xiaocai", name: "小菜", instructions: "代号银翼，回答简练" },
    });
    assert.equal(readFileSync(agentsFile, "utf8"), "代号银翼，回答简练");

    // 2. Disk AGENTS.md -> UI snapshot sync + foreground chat loading AGENTS.md
    writeFileSync(agentsFile, "手改人设：代号星尘", "utf8");
    await eventually(
      async () => (await ctx.app.ledger()).data.bots.find(b => b.id === "xiaocai")?.instructions === "手改人设：代号星尘",
      "disk edit to AGENTS.md syncs back into bot.instructions",
    );

    await ctx.app.command({
      type: "message.send",
      requestId: "chat-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "报上你的配置",
    });
    await eventually(
      async () =>
        (await ctx.app.ledger()).data.messages.some(
          m => m.author.kind === "bot" && m.text.includes("反重力前台回复[gemini-4-carbon-high|人设:手改人设：代号星尘]"),
        ),
      "foreground agy replies using selected model and workspace AGENTS.md",
    );

    const mock = ctx.readMockState();
    assert.equal(mock.calls[0]?.cwd, bot0.workspace, "foreground agy runs inside Bot workspace");
    assert.equal(mock.calls[0]?.hasMcp, true, "foreground agy receives scoped DeepBot Bridge MCP");

    // 3. Foreground Bridge MCP tool call (memory_set + pass -> turn receipt)
    await ctx.app.command({
      type: "message.send",
      requestId: "chat-mem",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "REMEMBER_PREF 记住我喜欢深色终端",
    });
    await eventually(
      async () => (await ctx.app.ledger()).data.memories.some(m => m.text === "用户偏好深色终端"),
      "Bridge MCP commits memory_set to ledger",
    );
    await eventually(
      async () => (await ctx.app.ledger()).data.messages.some(m => m.author.kind === "bot" && m.text.includes("已记住：用户偏好深色终端")),
      "turn receipt posts confirmation after memory_set + pass",
    );

    // 4. Foreground read-only permission gate blocks direct file writes
    await ctx.app.command({
      type: "message.send",
      requestId: "chat-try-write",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "TRY_FRONT_WRITE",
    });
    await eventually(
      async () => (await ctx.app.ledger()).data.messages.some(m => m.author.kind === "bot" && m.text.includes("前台写文件已被权限闸拦截")),
      "foreground permission gate denies write_to_file",
    );
  } finally {
    await ctx.cleanup();
  }
});

test("antigravity foreground and self share the same modelConfig, deliver artifacts, reuse session on reopen, enforce path boundaries, and support cancel", async () => {
  const ctx = await openAgyTestApp();
  try {
    await ctx.app.command({
      type: "message.send",
      requestId: "work-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "START_SELF_WORK 帮我生成报告",
    });

    // Foreground opens self work -> self runs with same model -> writes artifact -> foreground reviews & delivers
    await eventually(
      async () => {
        const l = (await ctx.app.ledger()).data;
        const w = l.works[0];
        return w?.state === "ended" && w.outcome === "done";
      },
      "antigravity self work completes and is accepted by foreground review",
    );

    const snap1 = (await ctx.app.ledger()).data;
    const work = snap1.works[0]!;
    const firstAssignment = snap1.assignments.find(a => a.workId === work.id)!;
    assert.ok(firstAssignment.sessionRef?.conversationId?.startsWith("agy:"), "self uses agy session");
    assert.equal(snap1.artifacts.length, 1);
    assert.ok(snap1.artifacts[0]?.path?.endsWith("report.txt"));
    assert.equal(readFileSync(snap1.artifacts[0]!.path!, "utf8"), "AGY_WORKER_ARTIFACT\n");
    assert.ok(
      !snap1.messages.some(m => m.text.includes("这段工具前的思考文字不应单独发成气泡")),
      "pre-tool narration never leaks as a separate chat bubble",
    );
    assert.ok(
      snap1.messages.some(m => m.workId === work.id && m.text.includes("反重力验收通过（gemini-4-carbon-high）：产物已确认")),
      "foreground reviews and delivers with matching model",
    );

    // Reopen ended work via work_send -> reuses same agy session via session/load
    const botConv = await ctx.app.frontConversation("xiaocai");
    await executeWorkSend(
      ctx.app,
      { workId: work.id, text: "REOPEN_STEP_2 升级报告到第二版" },
      { conversationId: botConv.id, taskId: "reopen-task-1" },
    );
    await eventually(
      async () => {
        const l = (await ctx.app.ledger()).data;
        const w = l.works.find(item => item.id === work.id);
        return w?.state === "ended" && readFileSync(join(w.cwd, "report.txt"), "utf8") === "AGY_WORKER_ARTIFACT_V2\n";
      },
      "reopened self work reuses agy session via session/load and updates artifact",
    );
    const snap2 = (await ctx.app.ledger()).data;
    const assignments = snap2.assignments.filter(a => a.workId === work.id);
    assert.equal(assignments.length, 2);
    assert.equal(
      assignments[1]?.sessionRef?.conversationId,
      assignments[0]?.sessionRef?.conversationId,
      "reopened self assignment reuses previous agy sessionId",
    );

    // Worker out-of-roots write is denied by permission gate
    await ctx.app.command({
      type: "message.send",
      requestId: "work-out",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "START_SELF_WORK OUTSIDE_WRITE",
    });
    await eventually(
      async () => (await ctx.app.ledger()).reports.some(r => r.text.includes("越界写入已被拦截")),
      "self permission gate blocks writes outside allowed directories",
    );

    // Active worker cancellation
    await ctx.app.createWork(
      "xiaocai",
      {
        reply: "开始长任务",
        title: "可取消任务",
        goal: "HANG_WORKER",
        criteria: ["完成"],
        assignee: "self",
      },
      "hang-work-req",
    );
    let hangWorkId = "";
    await eventually(async () => {
      const w = (await ctx.app.ledger()).data.works.find(item => item.title === "可取消任务");
      if (w && w.progress.includes("正在执行长耗时分析")) {
        hangWorkId = w.id;
        return true;
      }
      return false;
    }, "hanging worker reports progress");

    await ctx.app.command({
      type: "work.cancel",
      requestId: "cancel-hang",
      workId: hangWorkId,
    });
    await eventually(
      async () => {
        const w = (await ctx.app.ledger()).data.works.find(item => item.id === hangWorkId);
        return w?.state === "ended" && w.outcome === "cancelled" && w.progress === "后台执行已停止";
      },
      "work.cancel stops active agy worker session",
    );
  } finally {
    await ctx.cleanup();
  }
});
