import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { AgentMessage } from "../src/protocol.ts";
import { buildFrontStateSlices, executeWorkSend, renderFrontDynamicState } from "../src/bot/tools.ts";
import { classifyAgyFailureKind, listAgyModels, parseAdvertisedAgyModels } from "../src/runtime/agy-cli.ts";
import {
  FRONT_FORBIDDEN_BUILTIN_TOOLS,
  FRONT_GUARD_HOOK_NAME,
  ensureFrontGuardHook,
} from "../src/runtime/agy-acp-session.ts";
import {
  AgyAcpSession,
  AgyModelBreaker,
  AgyRpcError,
  DEFAULT_FRONT_CONTEXT_BUDGET,
  HANDOFF_PACKET_MAX_CHARS,
  evaluateFrontContextBudget,
  evaluatePostTurnRotation,
  isPendingStopConfirmationMessage,
  renderFrontHandoffPacket,
  renderFrontStateDelta,
  type AgyUsageUpdate,
  type FrontContextRotateEvent,
  type FrontHandoffPacket,
} from "../src/runtime/agy-runtime.ts";
import { BridgeMcpServer } from "../src/runtime/bridge-mcp.ts";
import { DeepBotApp, buildFrontHandoffPacket, hasPendingStopConfirmation } from "../src/runtime/app.ts";
import { createConfiguredModelRuntime } from "../src/runtime/model-config.ts";

const fixtureCli = resolve(dirname(fileURLToPath(import.meta.url)), "./fixtures/agy-cli.mjs");
chmodSync(fixtureCli, 0o755);

const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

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

async function openAgyTestApp(options: {
  extraEnv?: Record<string, string>;
  assignAntigravity?: { model: string } | false;
  seedModelsJson?: object;
  dataDir?: string;
} = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), "deepbot-agy-test-"));
  const stateFile = join(dataDir, "mock-agy-state.json");
  const modelsPath = join(dataDir, "models.json");
  if (options.seedModelsJson) {
    writeFileSync(modelsPath, JSON.stringify(options.seedModelsJson), "utf8");
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DEEPBOT_DATA_DIR: dataDir,
    DEEPBOT_PROVIDER: "openai",
    DEEPBOT_MODEL: "gpt-text-only-alias",
    DEEPBOT_API: "openai-responses",
    DEEPBOT_AGY_COMMAND: fixtureCli,
    DEEPBOT_AGY_MOCK_STATE: stateFile,
    ...(options.extraEnv ?? {}),
  };
  const configured = await createConfiguredModelRuntime({
    path: modelsPath,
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
  if (options.assignAntigravity !== false) {
    await app.command({
      type: "bot.upsert",
      requestId: "assign-agy",
      bot: {
        id: "xiaocai",
        name: "小菜",
        agentConfig: { agentId: "antigravity", model: options.assignAntigravity?.model ?? "gemini-4-carbon-high" },
      },
    });
  }
  return {
    dataDir,
    modelsPath,
    stateFile,
    events,
    app,
    modelSettings: configured.modelSettings,
    readMockState: () => JSON.parse(readFileSync(stateFile, "utf8")) as {
      sessions: Record<string, {
        cwd: string;
        model: string;
        loads: number;
        resumes?: number;
        prompts: number;
        closed?: boolean;
        systemPromptAppend?: string | null;
      }>;
      calls: {
        pid?: number;
        sessionId: string;
        cwd: string;
        model: string;
        agentsText: string;
        hasMcp: boolean;
        hasFrontContract?: boolean;
        hasSystemPromptContract?: boolean;
        systemPromptAppend?: string | null;
        hasRecentContext?: boolean;
        hasHandoffPacket?: boolean;
        hasWorkerContract?: boolean;
        usedTokens?: number;
        promptLength?: number;
        promptText?: string;
        promptSnippet: string;
      }[];
      spawns?: { mode: string; pid: number; at: number }[];
      setModelCalls?: { sessionId: string; modelId: string; at: number }[];
      closedSessions?: string[];
      mock?: Record<string, unknown>;
    },
    patchMockState: (patch: Record<string, unknown>) => {
      const cur = existsSync(stateFile)
        ? (JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>)
        : { sessions: {}, calls: [], spawns: [], setModelCalls: [] };
      const prevMock = (cur.mock && typeof cur.mock === "object" ? cur.mock : {}) as Record<string, unknown>;
      cur.mock = { ...prevMock, ...patch };
      writeFileSync(stateFile, JSON.stringify(cur, null, 2), "utf8");
    },
    cleanup: async () => {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("localAgents auto-detects agy, loads model catalog via agent.refresh, tests connection via agent.test, and migrates legacy antigravity-cli models.json", async () => {
  const ctx = await openAgyTestApp({ assignAntigravity: false });
  try {
    // Snapshot exposes auto-detected localAgents separate from API modelConfigs
    const snap = ctx.events.find(ev => ev.type === "snapshot");
    assert.ok(snap && snap.type === "snapshot");
    assert.ok(!snap.snapshot.modelConfigs.some(c => c.api === "antigravity-cli"), "API modelConfigs contain no CLI agent");
    const agy = snap.snapshot.localAgents?.find(a => a.id === "antigravity");
    assert.ok(agy && agy.supported && agy.installed && agy.commandPath === fixtureCli);

    // agent.refresh loads models and emits local-agent.result + updated snapshot
    await ctx.app.command({ type: "agent.refresh", requestId: "refresh-agy", agentId: "antigravity" });
    await eventually(
      () => ctx.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "refresh-agy"),
      "agent.refresh emits local-agent.result",
    );
    const refreshEv = ctx.events.find(ev => ev.type === "local-agent.result" && ev.requestId === "refresh-agy");
    assert.ok(refreshEv && refreshEv.type === "local-agent.result" && refreshEv.ok);
    assert.deepEqual(refreshEv.models, [
      "default",
      "gemini-4-carbon-high",
      "claude-sonnet-5-5-high",
      "claude-opus-5-5-high",
    ]);

    // agent.test verifies connection
    await ctx.app.command({ type: "agent.test", requestId: "test-agy", agentId: "antigravity", model: "claude-sonnet-5-5-high" });
    await eventually(
      () => ctx.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "test-agy"),
      "agent.test emits local-agent.result",
    );
    const testEv = ctx.events.find(ev => ev.type === "local-agent.result" && ev.requestId === "test-agy");
    assert.ok(testEv && testEv.type === "local-agent.result" && testEv.ok);
    assert.match(testEv.message, /反重力/);
  } finally {
    await ctx.cleanup();
  }

  // Unauthenticated agy reports clear Chinese error
  const unauth = await openAgyTestApp({ extraEnv: { DEEPBOT_AGY_MOCK_AUTH: "unauthenticated" }, assignAntigravity: false });
  try {
    await unauth.app.command({ type: "agent.test", requestId: "test-unauth", agentId: "antigravity" });
    await eventually(
      () => unauth.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "test-unauth"),
      "unauthenticated agent.test emits failure",
    );
    const ev = unauth.events.find(e => e.type === "local-agent.result" && e.requestId === "test-unauth");
    assert.ok(ev && ev.type === "local-agent.result" && !ev.ok);
    assert.match(ev.message, /尚未登录/);
  } finally {
    await unauth.cleanup();
  }

  // Legacy models.json with antigravity-cli migrates cleanly without crashing
  const legacy = await openAgyTestApp({
    assignAntigravity: false,
    seedModelsJson: {
      version: 1,
      configs: [
        { id: "default", name: "反重力旧配置", provider: "antigravity", model: "claude-opus-5-5-high", api: "antigravity-cli", baseUrl: "", apiKeyEnv: "", useCodexAuth: false },
      ],
      defaultId: "default",
      requests: {},
    },
  });
  try {
    const view = legacy.modelSettings.view();
    assert.ok(view.modelConfigs.length >= 1 && view.modelConfigs.every(c => c.api !== "antigravity-cli"));
    assert.equal(legacy.modelSettings.migratedAntigravityConfigs.get("default"), "claude-opus-5-5-high");
  } finally {
    await legacy.cleanup();
  }
});

test("Codex ACP transport drives the shared foreground session without Antigravity-specific argv", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-codex-acp-test-"));
  const stateFile = join(dataDir, "state.json");
  const transport = { command: fixtureCli, args: ["acp"] };
  const session = new AgyAcpSession(async () => false, {
    role: "front",
    agentId: "codex",
    transport,
  });
  try {
    const opened = await session.ensureOpen({
      env: { ...process.env, DEEPBOT_AGY_MOCK_STATE: stateFile },
      cwd: dataDir,
      modelId: "default",
      skipAdvertisedCheck: true,
    });
    assert.equal(opened.openMode, "created_fresh");
    let reply = "";
    await session.prompt([{ type: "text", text: "Reply with OK only." }], {
      onThought: () => {},
      onToolUpdate: () => {},
      onReplyChunk: chunk => { reply += chunk; },
    });
    assert.equal(reply, "OK");
  } finally {
    session.kill({ byHost: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("antigravity Bot syncs AGENTS.md bidirectionally, accepts images unconditionally, runs foreground chat + Bridge MCP tools, and switches cleanly to custom model + thinkingLevel", async () => {
  const ctx = await openAgyTestApp();
  try {
    const snap0 = (await ctx.app.ledger()).data;
    const bot0 = snap0.bots.find(b => b.id === "xiaocai")!;
    assert.deepEqual(bot0.agentConfig, { agentId: "antigravity", model: "gemini-4-carbon-high" });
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
      "foreground agy replies using selected agentConfig model and workspace AGENTS.md",
    );

    const mock = ctx.readMockState();
    assert.equal(mock.calls[0]?.cwd, bot0.workspace, "foreground agy runs inside Bot workspace");
    assert.equal(mock.calls[0]?.hasMcp, true, "foreground agy receives scoped DeepBot Bridge MCP");

    // 3. Local CLI agent natively accepts images even though fallback custom API model has unknown image capability
    await ctx.app.command({
      type: "message.send-images",
      requestId: "chat-img",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "看这张图",
      images: [{ name: "pixel.png", data: PIXEL_PNG }],
    });
    await eventually(
      async () => (await ctx.app.ledger()).data.messages.some(m => m.requestId === "chat-img" && m.images?.length === 1),
      "local CLI agent accepts image messages without model capability toggles",
    );

    // 4. Foreground Bridge MCP tool call (memory_set + pass -> turn receipt)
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

    // 5. Foreground read-only permission gate blocks direct file writes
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

    // 6. Switching back to custom model clears agentConfig and stores per-Bot thinkingLevel
    await ctx.app.command({
      type: "bot.upsert",
      requestId: "switch-custom",
      bot: { id: "xiaocai", name: "小菜", agentConfig: null, thinkingLevel: "high" },
    });
    const afterSwitch = (await ctx.app.ledger()).data.bots.find(b => b.id === "xiaocai")!;
    assert.equal(afterSwitch.agentConfig, undefined);
    assert.equal(afterSwitch.thinkingLevel, "high");
  } finally {
    await ctx.cleanup();
  }
});

test("a CLI question keeps its work when a later chat batch arrives during its MCP call", async t => {
  const ctx = await openAgyTestApp();
  t.after(() => ctx.cleanup());
  const app = ctx.app;
  const work = await app.createWork("xiaocai", { title: "核对部署环境", goal: "HANG_WORKER", criteria: ["确认环境"], assignee: "self" }, "cli-scope");
  const send = { type: "message.send" as const, botId: "xiaocai", threadId: work.threadId };
  const resolveBot = app.botForConversation.bind(app);
  let advanced = false;
  t.mock.method(app, "botForConversation", async (conversationId: string) => {
    if (!advanced && app.activeCliInput(conversationId)?.requestId === "batch:scoped-question") {
      advanced = true;
      await app.command({ ...send, requestId: "later-chat", text: "另外聊件事" });
      await eventually(async () => {
        const l = await app.ledgerSnapshot();
        const later = l.data.messages.find(m => m.requestId === "later-chat");
        return later && l.activeSources?.[work.threadId]?.[0] === later.id;
      }, "later chat becomes the latest thread source while ask is in flight");
    }
    return resolveBot(conversationId);
  });
  await app.command({ ...send, requestId: "scoped-question", text: "MOCK_ASK_USER", workId: work.id });
  await eventually(async () => (await app.ledgerSnapshot()).data.attentions.some(a => a.question === "需要确认部署环境？"), "CLI question delivered");
  const state = (await app.ledgerSnapshot()).data;
  const card = state.attentions.find(a => a.question === "需要确认部署环境？")!;
  assert.ok(advanced);
  assert.equal(card.workId, work.id);
  assert.equal(card.assignmentId, work.assignmentId);
  assert.equal(state.messages.find(m => m.kind === "ask" && m.attentionId === card.id)!.workId, work.id);
});

test("antigravity foreground and self share the same agentConfig, deliver artifacts, reuse session on reopen, enforce path boundaries, and support cancel", async () => {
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
    assert.deepEqual(firstAssignment.brief.agentConfig, { agentId: "antigravity", model: "gemini-4-carbon-high" });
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

test("antigravity foreground settles cleanly after work_start receipt without post-receipt thinking or pass tool flicker", async () => {
  const ctx = await openAgyTestApp();
  try {
    const eventsBefore = ctx.events.length;
    await ctx.app.command({
      type: "message.send",
      requestId: "agy-quiet-work",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "START_WORK_AND_PASS_QUIET 帮我发起事项",
    });

    await eventually(
      async () =>
        (await ctx.app.ledger()).data.messages.some(
          m => m.author.kind === "bot" && m.text === "已发起反重力静默收尾事项",
        ) && !(await ctx.app.ledger()).data.typing["dm:xiaocai"],
      "antigravity work_start receipt delivered and settled",
    );
    await sleep(250);

    const receiptIndex = ctx.events.findIndex(
      (ev, i) =>
        i >= eventsBefore &&
        ev.type === "snapshot" &&
        ev.snapshot.messages.some(m => m.text === "已发起反重力静默收尾事项"),
    );
    assert.ok(receiptIndex >= 0, "receipt snapshot emitted");

    const preReceiptDeltas = ctx.events
      .slice(eventsBefore, receiptIndex)
      .filter((e): e is Extract<AgentMessage, { type: "thread.delta" }> => e.type === "thread.delta" && e.threadId === "dm:xiaocai");
    assert.ok(preReceiptDeltas.some(d => d.chatActivity === "thinking"), "initial thinking still appears before work_start");
    assert.ok(preReceiptDeltas.some(d => d.chatActivity === "dispatch"), "dispatch activity still appears while calling work_start");

    const postReceiptDeltas = ctx.events
      .slice(receiptIndex)
      .filter((e): e is Extract<AgentMessage, { type: "thread.delta" }> => e.type === "thread.delta" && e.threadId === "dm:xiaocai");
    assert.equal(
      postReceiptDeltas.some(d => d.typing === true || d.chatActivity !== undefined),
      false,
      `unexpected post-receipt deltas: ${JSON.stringify(postReceiptDeltas.map(d => ({ typing: d.typing, chatActivity: d.chatActivity, chatTools: d.chatTools })))}`,
    );
    assert.equal(
      ctx.events.slice(eventsBefore).some(
        e => e.type === "thread.delta" && e.chatTools?.steps.some(s => s.name === "pass" || s.name.includes("pass")),
      ),
      false,
      "pass should never appear in chatTools",
    );
  } finally {
    await ctx.cleanup();
  }
});

test("antigravity foreground injects enabled skills, reads via Bridge MCP skill_read, denies disabled skills, and drops session on revoke", async () => {
  const ctx = await openAgyTestApp();
  const srcRoot = await mkdtemp(join(tmpdir(), "deepbot-agy-skill-src-"));
  try {
    const enabledSrc = join(srcRoot, "agy-checklist");
    const disabledSrc = join(srcRoot, "agy-hidden");
    mkdirSync(join(enabledSrc, "references"), { recursive: true });
    writeFileSync(
      join(enabledSrc, "SKILL.md"),
      "---\nname: agy-checklist\ndescription: 反重力发布核对清单\n---\nAGY_SKILL_BODY_OK\n",
      "utf8",
    );
    writeFileSync(join(enabledSrc, "references", "extra.md"), "EXTRA_REF\n", "utf8");
    mkdirSync(disabledSrc, { recursive: true });
    writeFileSync(
      join(disabledSrc, "SKILL.md"),
      "---\nname: agy-hidden\ndescription: 未授权给小菜的技能\n---\nHIDDEN_SECRET\n",
      "utf8",
    );

    await ctx.app.command({
      type: "skill.import",
      requestId: "agy-imp-1",
      sourcePath: enabledSrc,
      botIds: ["xiaocai"],
    });
    await ctx.app.command({
      type: "skill.import",
      requestId: "agy-imp-2",
      sourcePath: disabledSrc,
    });

    // 1. Enabled skill appears in dynamic state and Bridge MCP skill_read succeeds
    await ctx.app.command({
      type: "message.send",
      requestId: "agy-skill-ok",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "USE_SKILL:agy-checklist",
    });
    await eventually(
      async () =>
        (await ctx.app.ledger()).data.messages.some(
          m => m.author.kind === "bot" && m.text.includes("AGY_SKILL_BODY_OK"),
        ),
      "antigravity foreground reads enabled skill via Bridge MCP",
    );
    const okMsg = (await ctx.app.ledger()).data.messages.findLast(m => m.author.kind === "bot")!.text;
    assert.ok(okMsg.includes("inState=true"), "enabled skill injected into Agy dynamic state");
    assert.ok(okMsg.includes("err=false"), "skill_read succeeds for enabled skill");
    assert.ok(okMsg.includes("references/extra.md"), "companion files listed");
    const firstSession = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId;
    assert.ok(firstSession, "Agy CLI session persisted");

    // 2. Disabled skill is absent from dynamic state and Bridge MCP skill_read is denied
    const countBeforeDeny = (await ctx.app.ledger()).data.messages.length;
    await ctx.app.command({
      type: "message.send",
      requestId: "agy-skill-deny",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "USE_SKILL:agy-hidden",
    });
    await eventually(
      async () =>
        (await ctx.app.ledger()).data.messages.slice(countBeforeDeny).some(
          m => m.author.kind === "bot" && m.text.includes("AGY_SKILL["),
        ),
      "antigravity foreground denies disabled skill",
    );
    const denyMsg = (await ctx.app.ledger()).data.messages.findLast(m => m.author.kind === "bot")!.text;
    assert.ok(denyMsg.includes("inState=false"), "disabled skill omitted from Agy dynamic state");
    assert.ok(denyMsg.includes("err=true") && denyMsg.includes("未对当前 Bot 启用"), "skill_read rejected");

    // 3. Disabling the skill clears persisted cliSessions and forces a fresh Agy session
    await ctx.app.command({
      type: "bot.skill.set",
      requestId: "agy-skill-revoke",
      botId: "xiaocai",
      skillId: "agy-checklist",
      enabled: false,
    });
    assert.equal((await ctx.app.ledger()).cliSessions?.["dm:xiaocai"], undefined, "cliSession cleared on skill disable");

    const countBeforeAfterRevoke = (await ctx.app.ledger()).data.messages.length;
    await ctx.app.command({
      type: "message.send",
      requestId: "agy-skill-after-revoke",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "USE_SKILL:agy-checklist",
    });
    await eventually(
      async () =>
        (await ctx.app.ledger()).data.messages.slice(countBeforeAfterRevoke).some(
          m => m.author.kind === "bot" && m.text.includes("AGY_SKILL["),
        ),
      "antigravity starts fresh session after skill revoke",
    );
    const afterRevokeMsg = (await ctx.app.ledger()).data.messages.findLast(m => m.author.kind === "bot")!.text;
    const secondSession = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId;
    assert.ok(secondSession && secondSession !== firstSession, "fresh Agy session created after revoke");
    assert.ok(afterRevokeMsg.includes("inState=false") && afterRevokeMsg.includes("err=true"));
  } finally {
    await ctx.cleanup();
    await rm(srcRoot, { recursive: true, force: true });
  }
});

test("full local-agent cache survives a restart without auto-rescanning, and preserves models if manual refresh fails", async () => {
  const first = await openAgyTestApp({ assignAntigravity: false });
  const expected = ["default", "gemini-4-carbon-high", "claude-sonnet-5-5-high", "claude-opus-5-5-high"];
  let spawnsBeforeRestart = 0;
  try {
    await first.app.command({ type: "agent.refresh", requestId: "persist-refresh", agentId: "antigravity" });
    await eventually(
      () => first.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "persist-refresh"),
      "refresh completes",
    );
    spawnsBeforeRestart = (first.readMockState().spawns ?? []).length;
  } finally {
    await first.app.close();
  }

  const second = await openAgyTestApp({
    dataDir: first.dataDir,
    assignAntigravity: false,
    extraEnv: { DEEPBOT_AGY_MOCK_AUTH: "unauthenticated" },
  });
  try {
    const snap = second.events.find(ev => ev.type === "snapshot");
    assert.ok(snap && snap.type === "snapshot");
    const restored = snap.snapshot.localAgents?.find(a => a.id === "antigravity");
    assert.equal(restored?.installed, true);
    assert.equal(restored?.commandPath, fixtureCli);
    assert.deepEqual(restored?.models, expected, "first snapshot after restart already carries the stored catalog");
    assert.ok(typeof restored?.modelsUpdatedAt === "number");

    // Restart must trust cache without triggering an automatic startup refresh
    await sleep(150);
    assert.equal(second.app.localAgents.statuses().find(a => a.id === "antigravity")?.catalogDegraded, false);
    assert.equal((second.readMockState().spawns ?? []).length, spawnsBeforeRestart, "restart with persisted cache spawns 0 additional agy processes");

    // Explicit manual refresh when unauthenticated degrades gracefully while preserving cached models
    await second.app.command({ type: "agent.refresh", requestId: "manual-refresh-unauth", agentId: "antigravity" });
    await eventually(
      () => second.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "manual-refresh-unauth"),
      "manual refresh completes with degraded error",
    );
    assert.equal(second.app.localAgents.statuses().find(a => a.id === "antigravity")?.catalogDegraded, true);
    assert.deepEqual(second.app.localAgents.statuses().find(a => a.id === "antigravity")?.models, expected);
  } finally {
    await second.cleanup();
  }
});

test("Phase 1: last-known-good catalog protection, ANSI/spinner cleanup, and RPC error pass-through over stderr noise", async () => {
  // 1. Unit check for Phase 0 empirical error classification & advertised model parsing
  assert.equal(
    classifyAgyFailureKind({ method: "session/set_model", code: -32602, message: "Unknown model ID: retired-x" }),
    "model_not_found",
  );
  assert.equal(
    classifyAgyFailureKind({ method: "session/prompt", message: "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found" }),
    "model_not_found",
  );
  assert.equal(
    classifyAgyFailureKind({ method: "session/load", code: -32002, message: "Session not found: 0000" }),
    "session_not_found",
  );
  assert.equal(
    classifyAgyFailureKind({ method: "session/prompt", message: "aborted", closedByHost: true }),
    "cancelled_by_host",
  );
  assert.deepEqual(
    parseAdvertisedAgyModels({
      models: {
        currentModelId: "gemini-4-neon-high",
        availableModels: [
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
        ],
      },
      configOptions: [{ id: "model", options: [{ value: "gemini-4-neon" }] }],
    }),
    { models: ["gemini-4-neon-high", "gemini-4-neon-medium"], currentModel: "gemini-4-neon-high" },
  );
  assert.deepEqual(parseAdvertisedAgyModels({ sessionId: "plain" }), {});

  const ctx = await openAgyTestApp({ assignAntigravity: false });
  try {
    // 2. ANSI + spinner output cleaned accurately by listAgyModels
    ctx.patchMockState({ ansiModels: true });
    const cleaned = await listAgyModels({
      ...process.env,
      DEEPBOT_AGY_COMMAND: fixtureCli,
      DEEPBOT_AGY_MOCK_STATE: ctx.stateFile,
    });
    assert.deepEqual(cleaned, ["default", "gemini-4-neon-high", "gemini-4-neon-medium"]);
    ctx.patchMockState({ ansiModels: false });

    // 3. Initial refresh populates catalog and timestamps
    await ctx.app.command({ type: "agent.refresh", requestId: "p1-refresh-ok", agentId: "antigravity" });
    await eventually(
      () => ctx.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "p1-refresh-ok"),
      "initial refresh completes",
    );
    const agyAfterOk = ctx.app.localAgents.statuses().find(a => a.id === "antigravity")!;
    assert.deepEqual(agyAfterOk.models, [
      "default",
      "gemini-4-carbon-high",
      "claude-sonnet-5-5-high",
      "claude-opus-5-5-high",
    ]);
    assert.equal(agyAfterOk.catalogDegraded, false);
    assert.ok(typeof agyAfterOk.modelsUpdatedAt === "number" && agyAfterOk.modelsUpdatedAt > 0);

    // 4. Transient empty catalog refresh must NOT overwrite last-known-good models
    ctx.patchMockState({ emptyModelsOnce: true });
    await ctx.app.command({ type: "agent.refresh", requestId: "p1-refresh-empty", agentId: "antigravity" });
    await eventually(
      () => ctx.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "p1-refresh-empty"),
      "degraded refresh emits result",
    );
    const emptyEv = ctx.events.find(ev => ev.type === "local-agent.result" && ev.requestId === "p1-refresh-empty");
    assert.ok(emptyEv && emptyEv.type === "local-agent.result" && !emptyEv.ok);
    assert.match(emptyEv.message, /暂时沿用上次可用列表/);
    const agyDegraded = ctx.app.localAgents.statuses().find(a => a.id === "antigravity")!;
    assert.deepEqual(agyDegraded.models, agyAfterOk.models, "last-known-good catalog preserved");
    assert.equal(agyDegraded.catalogDegraded, true);

    // 5. Subsequent healthy refresh clears catalogDegraded
    await ctx.app.command({ type: "agent.refresh", requestId: "p1-refresh-recover", agentId: "antigravity" });
    await eventually(
      () => ctx.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "p1-refresh-recover"),
      "recovery refresh completes",
    );
    const agyRecovered = ctx.app.localAgents.statuses().find(a => a.id === "antigravity")!;
    assert.equal(agyRecovered.catalogDegraded, false);
    assert.equal(agyRecovered.reason, undefined);

    // 6. testAgyConnection surfaces structured RPC model error even when stderr contains startup noise
    ctx.patchMockState({
      stderrStartupNoise: true,
      rejectSetModel: {
        modelId: "retired-model-x",
        code: -32602,
        message: "Unknown model ID: retired-model-x",
      },
    });
    await ctx.app.command({
      type: "agent.test",
      requestId: "p1-test-rpc-error",
      agentId: "antigravity",
      model: "retired-model-x",
    });
    await eventually(
      () => ctx.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "p1-test-rpc-error"),
      "agent.test emits model_not_found result",
    );
    const errEv = ctx.events.find(ev => ev.type === "local-agent.result" && ev.requestId === "p1-test-rpc-error");
    assert.ok(errEv && errEv.type === "local-agent.result" && !errEv.ok);
    assert.match(errEv.message, /retired-model-x/);
    assert.match(errEv.message, /当前不可用或已下线/);
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 2: openMode eliminates repeated system contract injection in foreground and multi-input worker turns", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000" },
  });
  try {
    // Turn 1 (created_fresh): injects frontSystemContract, turnCount -> 1
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-front-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第一轮对话",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "turn 1 persisted with turnCount=1",
    );
    const sessionId = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId;
    assert.ok(sessionId);

    // Turn 2 (reused_live): must NOT re-inject frontSystemContract, turnCount -> 2, same process
    const acpSpawnsAfterTurn1 = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-front-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第二轮对话",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 2,
      "turn 2 persisted with turnCount=2",
    );
    const mockAfter2 = ctx.readMockState();
    assert.equal(mockAfter2.calls[0]?.hasFrontContract, true, "turn 1 injects foreground system contract");
    assert.equal(mockAfter2.calls[1]?.hasFrontContract, false, "turn 2 reused_live skips repeated contract injection");
    assert.equal(mockAfter2.calls[1]?.hasRecentContext, false, "turn 2 reused_live skips recentContext");
    assert.equal(
      (mockAfter2.spawns ?? []).filter(s => s.mode === "acp").length,
      acpSpawnsAfterTurn1,
      "turn 2 reuses live ACP process",
    );

    // Turn 3 after dropBot (resumed_persisted via session/load): still preserves turnCount=3 without re-injecting contract
    ctx.app.agyRuntime.dropBot("dm:xiaocai");
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-front-3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第三轮对话",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 3,
      "turn 3 persisted with turnCount=3 after session/load",
    );
    const mockAfter3 = ctx.readMockState();
    assert.equal(mockAfter3.calls[2]?.sessionId, sessionId, "session/load resumes persisted sessionId");
    assert.equal(mockAfter3.calls[2]?.hasFrontContract, false, "resumed_persisted skips repeated contract injection");
    assert.equal(mockAfter3.sessions[sessionId]?.loads, 1, "session/load called once on resume");

    // Background worker multi-input: turn 2 on same live worker process does NOT re-inject workerSystemContract
    await ctx.app.createWork(
      "xiaocai",
      {
        reply: "开始多轮分身测试",
        title: "多轮分身测试",
        goal: "WORKER_WAIT_AND_CONTINUE",
        criteria: ["完成"],
        assignee: "self",
      },
      "p2-worker-multi",
    );
    let multiWorkId = "";
    await eventually(async () => {
      const l = (await ctx.app.ledger()).data;
      const w = l.works.find(item => item.title === "多轮分身测试");
      if (w && w.phase === "waiting") {
        multiWorkId = w.id;
        return true;
      }
      return false;
    }, "worker enters waiting state on first input");

    const botConv = await ctx.app.frontConversation("xiaocai");
    await executeWorkSend(
      ctx.app,
      { workId: multiWorkId, text: "WORKER_FOLLOWUP_FINISH 选 JSON 格式继续" },
      { conversationId: botConv.id, taskId: "p2-worker-followup" },
    );
    await eventually(
      async () => (await ctx.app.ledger()).reports.some(r => r.text.includes("多轮后台分身已完成")),
      "worker finishes on second input",
    );
    const workerCalls = ctx.readMockState().calls.filter(c => c.sessionId !== sessionId);
    assert.equal(workerCalls.length, 2, "worker received two prompts");
    assert.equal(workerCalls[0]?.hasWorkerContract, true, "worker input 1 injects workerSystemContract");
    assert.equal(workerCalls[1]?.hasWorkerContract, false, "worker input 2 reused_live skips repeated workerSystemContract");
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 2: AgyAcpSession state machine, advertisedModels backfill/pre-check, default switchback, and config_option_update", async () => {
  const ctx = await openAgyTestApp({
    assignAntigravity: false,
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000" },
  });
  try {
    ctx.patchMockState({
      advertisedModels: [
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
      ],
      currentModelId: "gemini-4-neon-high",
      emitEmptyModelConfigUpdate: true,
    });

    const env = {
      ...process.env,
      DEEPBOT_AGY_COMMAND: fixtureCli,
      DEEPBOT_AGY_MOCK_STATE: ctx.stateFile,
    };
    const observed: string[][] = [];
    const session = new AgyAcpSession(async () => false);
    assert.equal(session.health, "idle_unspawned");

    // 1. Open with concrete advertised model -> healthy, backfills live catalog
    const open1 = await session.ensureOpen({
      env,
      cwd: ctx.dataDir,
      additionalDirectories: [],
      mcpServer: { type: "http", name: "deepbot", url: "http://127.0.0.1:1/mcp", headers: [] },
      modelId: "gemini-4-neon-medium",
      onAdvertisedModels: models => {
        observed.push([...models]);
        ctx.app.localAgents.observeLiveCatalog("antigravity", models);
      },
    });
    assert.equal(open1.openMode, "created_fresh");
    assert.equal(open1.generation, 1);
    assert.equal(session.health, "healthy");
    assert.deepEqual(observed, [["gemini-4-neon-high", "gemini-4-neon-medium"]]);
    assert.deepEqual(
      ctx.app.localAgents.statuses().find(a => a.id === "antigravity")?.models,
      ["default", "gemini-4-neon-high", "gemini-4-neon-medium"],
    );

    // 2. Switching back to "default" on live session uses serverDefaultModelId, never sends "default" to set_model
    const open2 = await session.ensureOpen({
      env,
      cwd: ctx.dataDir,
      additionalDirectories: [],
      mcpServer: { type: "http", name: "deepbot", url: "http://127.0.0.1:1/mcp", headers: [] },
      modelId: "default",
    });
    assert.equal(open2.openMode, "reused_live");
    assert.equal(open2.generation, 1);
    assert.equal(session.appliedModel, "");
    const setModelIds = (ctx.readMockState().setModelCalls ?? []).map(c => c.modelId);
    assert.deepEqual(setModelIds, ["gemini-4-neon-medium", "gemini-4-neon-high"]);

    // 3. Empty model config_option_update marks catalogSuspect
    await session.prompt([{ type: "text", text: "Reply with OK only." }], {
      onThought: () => {},
      onToolUpdate: () => {},
      onReplyChunk: () => {},
    });
    assert.equal(session.catalogSuspect, true);

    // 4. Requesting unadvertised model on fresh session fails pre-check and atomically closes half-open process
    session.kill({ byHost: true });
    assert.equal(session.health, "closed");
    const setCallsBefore = (ctx.readMockState().setModelCalls ?? []).length;
    await assert.rejects(
      () =>
        session.ensureOpen({
          env,
          cwd: ctx.dataDir,
          additionalDirectories: [],
          mcpServer: { type: "http", name: "deepbot", url: "http://127.0.0.1:1/mcp", headers: [] },
          modelId: "nonexistent-model-z",
        }),
      (err: unknown) =>
        err instanceof AgyRpcError &&
        err.failureKind === "model_not_found" &&
        err.code === -32602 &&
        err.method === "session/set_model",
    );
    assert.equal(session.health, "closed", "failed ensureOpen atomically closes session");
    assert.equal(session.isAlive(), false, "no live child process leaked");
    assert.equal(
      (ctx.readMockState().setModelCalls ?? []).length,
      setCallsBefore,
      "pre-check rejects unadvertised model before calling session/set_model",
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 2: warmFront debounce, frontEpochs race guard, and atomic slot cleanup on warmup/worker open failures", async () => {
  const ctx = await openAgyTestApp({
    assignAntigravity: false,
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "120" },
  });
  try {
    // 1. Three rapid model switches within debounce window coalesce into a single warmup spawn
    for (const [idx, model] of ["gemini-4-carbon-high", "claude-sonnet-5-5-high", "claude-opus-5-5-high"].entries()) {
      await ctx.app.command({
        type: "bot.upsert",
        requestId: `rapid-model-${idx}`,
        bot: { id: "xiaocai", name: "小菜", agentConfig: { agentId: "antigravity", model } },
      });
      await sleep(25);
    }
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.model === "claude-opus-5-5-high",
      "debounced warmup opens only the final selected model",
    );
    await sleep(100);
    const acpSpawns = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp");
    assert.equal(acpSpawns.length, 1, `expected 1 coalesced warmup spawn, got ${acpSpawns.length}`);

    // 2. dropBot mid-flight during warmFront prevents stale cliSessions overwrite and cleans up slot
    ctx.app.agyRuntime.dropBot("dm:xiaocai");
    ctx.patchMockState({ setModelDelayMs: 180 });
    const bot = (await ctx.app.ledger()).data.bots.find(b => b.id === "xiaocai")!;
    const thread = (await ctx.app.ledger()).data.threads.find(t => t.id === bot.threadId)!;
    ctx.app.agyRuntime.warmFront({
      botId: bot.id,
      threadId: bot.threadId,
      conversationId: thread.conversationId,
      workspace: bot.workspace,
      additionalDirectories: [],
      modelId: "claude-sonnet-5-5-high",
    });
    await sleep(170); // past 120ms debounce, inside 180ms setModelDelayMs
    ctx.app.agyRuntime.dropBot(bot.threadId);
    await sleep(250);
    assert.equal(ctx.app.agyRuntime.frontSlotCount(), 0, "dropped in-flight warmup leaves zero front slots");
    assert.equal(
      (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.model,
      "claude-opus-5-5-high",
      "stale warmup must not overwrite cliSessions after dropBot",
    );

    // 3. warmFront failing in session/set_model cleans up half-initialized slot completely
    ctx.patchMockState({
      setModelDelayMs: 0,
      rejectSetModel: { modelId: "bad-warm-model", code: -32602, message: "Unknown model ID: bad-warm-model" },
    });
    const spawnsBeforeBadWarm = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    ctx.app.agyRuntime.warmFront({
      botId: bot.id,
      threadId: bot.threadId,
      conversationId: thread.conversationId,
      workspace: bot.workspace,
      additionalDirectories: [],
      modelId: "bad-warm-model",
    });
    await eventually(
      () => (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length > spawnsBeforeBadWarm,
      "bad warmup spawned attempt",
    );
    await eventually(
      () => ctx.app.agyRuntime.frontSlotCount() === 0,
      "failed warmup cleans up frontSlot without leaking",
    );

    // 4. startWorker failing in session/set_model cleans up workerSlot atomically
    await assert.rejects(
      () =>
        ctx.app.agyRuntime.startWorker({
          assignmentId: "asg-fail-open",
          modelId: "bad-warm-model",
          extraDirectories: [],
          brief: {
            workId: "w-fail-open",
            botId: bot.id,
            botName: bot.name,
            threadId: bot.threadId,
            goal: "test",
            criteria: [],
            scope: "",
            cwd: bot.workspace,
            instructions: "",
            model: "bad-warm-model",
            provider: "antigravity",
            permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
            connectedFolders: [],
            context: "",
          },
        }),
      (err: unknown) => err instanceof AgyRpcError && err.failureKind === "model_not_found",
    );
    assert.equal(ctx.app.agyRuntime.workerSlotCount(), 0, "failed startWorker cleans up workerSlot");
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 2: foreground soft idle rotation recycles aged process between turns and successful turn clears stale error banner", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: {
      DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000",
      DEEPBOT_AGY_FRONT_MAX_AGE_MS: "120",
    },
  });
  try {
    // 1. Turn 1 fails -> sets l.data.errors["dm:xiaocai"]
    ctx.patchMockState({ failNextPromptOnce: "simulated transient prompt error" });
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-err-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "触发一次临时错误",
    });
    await eventually(
      async () => Boolean((await ctx.app.ledger()).data.errors["dm:xiaocai"]),
      "failed turn records thread error banner",
    );

    // 2. Turn 2 succeeds -> automatically clears l.data.errors["dm:xiaocai"]
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-ok-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "恢复正常对话",
    });
    await eventually(
      async () =>
        (await ctx.app.ledger()).data.errors["dm:xiaocai"] === undefined &&
        (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "successful turn clears stale thread error banner",
    );
    const sessionId = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    const spawnsBeforeRotate = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;

    // 3. Wait past FRONT_MAX_PROCESS_AGE_MS -> next turn rotates to a fresh process while preserving sessionId
    await sleep(160);
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-rotate-3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "超软寿命后的下一轮对话",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 2,
      "turn after soft idle rotation succeeds",
    );
    const mock = ctx.readMockState();
    const spawnsAfterRotate = (mock.spawns ?? []).filter(s => s.mode === "acp").length;
    assert.ok(spawnsAfterRotate > spawnsBeforeRotate, "aged process was rotated to a fresh ACP process");
    assert.equal(mock.calls.at(-1)?.sessionId, sessionId, "rotated process resumes the same persisted sessionId");
    assert.equal(mock.calls.at(-1)?.hasFrontContract, false, "rotated turn does not re-inject system contract");
    assert.ok((mock.sessions[sessionId]?.loads ?? 0) >= 1, "rotated process resumed via session/load");
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 3: AgyModelBreaker sliding window, poison recovery exemption, exponential cooldown, half-open probe, and catalog/test reset", () => {
  const breaker = new AgyModelBreaker({
    windowMs: 5 * 60_000,
    threshold: 2,
    cooldownsMs: [60_000, 180_000, 300_000],
  });

  // Single-process poison recovery never counts as confirmed failure
  breaker.recordPoisonRecovered("antigravity", "gemini-4-neon-medium");
  const afterPoison = breaker.entry("antigravity", "gemini-4-neon-medium")!;
  assert.equal(afterPoison.state, "closed");
  assert.equal(afterPoison.confirmedFailures.length, 0);
  assert.equal(afterPoison.recoveredPoisonCount, 1);
  assert.deepEqual(breaker.unavailableModels("antigravity"), []);

  // Confirmed failure #1 stays closed; #2 within window trips open with 60s cooldown
  const t0 = 1_000_000;
  const f1 = breaker.recordConfirmedFailure("antigravity", "gemini-4-neon-medium", {
    reason: "unknown model key",
    now: t0,
  });
  assert.equal(f1.state, "closed");
  assert.equal(f1.tripped, false);
  const f2 = breaker.recordConfirmedFailure("antigravity", "gemini-4-neon-medium", {
    reason: "unknown model key",
    now: t0 + 10_000,
  });
  assert.equal(f2.state, "open");
  assert.equal(f2.tripped, true);
  assert.equal(f2.unavailableChanged, true);
  assert.deepEqual(breaker.unavailableModels("antigravity"), ["gemini-4-neon-medium"]);
  assert.equal(breaker.beforeAttempt("antigravity", "gemini-4-neon-medium", t0 + 30_000).allowed, false);

  // Cooldown expires -> half_open allows single probe, blocks concurrent second probe
  const probe1 = breaker.beforeAttempt("antigravity", "gemini-4-neon-medium", t0 + 70_000);
  assert.equal(probe1.allowed, true);
  assert.equal(probe1.state, "half_open");
  assert.equal(breaker.beforeAttempt("antigravity", "gemini-4-neon-medium", t0 + 70_001).allowed, false);

  // Host cancellation during half-open releases probe without tripping open
  breaker.releaseHalfOpenProbe("antigravity", "gemini-4-neon-medium");
  const probe2 = breaker.beforeAttempt("antigravity", "gemini-4-neon-medium", t0 + 70_002);
  assert.equal(probe2.allowed, true);
  assert.equal(probe2.state, "half_open");

  // Half-open failure re-opens with exponential backoff (180s)
  const f3 = breaker.recordConfirmedFailure("antigravity", "gemini-4-neon-medium", {
    reason: "still unavailable",
    now: t0 + 71_000,
  });
  assert.equal(f3.state, "open");
  assert.equal(breaker.entry("antigravity", "gemini-4-neon-medium")?.cooldownUntil, t0 + 71_000 + 180_000);

  // Catalog refresh seeing model again moves open -> half_open and clears unavailableModels
  assert.equal(breaker.onCatalogObserved("antigravity", ["gemini-4-neon-medium", "claude-opus-5-5-high"]), true);
  assert.equal(breaker.entry("antigravity", "gemini-4-neon-medium")?.state, "half_open");
  assert.deepEqual(breaker.unavailableModels("antigravity"), []);

  // Immediate open on fresh advertised catalog miss, then resetModel (agent.test success) closes it
  const imm = breaker.recordConfirmedFailure("antigravity", "retired-model-x", {
    reason: "Unknown model ID: retired-model-x",
    immediateOpen: true,
    now: t0 + 80_000,
  });
  assert.equal(imm.state, "open");
  assert.deepEqual(breaker.unavailableModels("antigravity"), ["retired-model-x"]);
  assert.equal(breaker.resetModel("antigravity", "retired-model-x"), true);
  assert.equal(breaker.entry("antigravity", "retired-model-x")?.state, "closed");
  assert.deepEqual(breaker.unavailableModels("antigravity"), []);
});

test("Phase 3: foreground zero-side-effect poison auto-recovers via session/load and falls back to session/new when load fails", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000" },
  });
  try {
    // Turn 1: establish healthy live process and persisted sessionId
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-zero-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "建立长驻会话",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "turn 1 completes",
    );
    const sessionId1 = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    const pid1 = ctx.readMockState().calls.at(-1)?.pid!;
    assert.ok(sessionId1 && pid1);

    // 1. Poison old PID with zero-side-effect executor failure -> auto-recycle + session/load succeeds seamlessly
    ctx.patchMockState({
      failPromptForPid: {
        [String(pid1)]: "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found",
      },
    });
    const spawnsBefore1 = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-zero-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "零副作用缓存毒化后应无感自愈",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 2,
      "turn 2 auto-recovers from old process poison",
    );
    const ledgerAfter2 = await ctx.app.ledger();
    assert.equal(ledgerAfter2.data.errors["dm:xiaocai"], undefined, "seamless recovery leaves no error banner");
    assert.equal(ledgerAfter2.cliSessions?.["dm:xiaocai"]?.sessionId, sessionId1, "session/load preserves sessionId");
    const mockAfter2 = ctx.readMockState();
    assert.equal(
      (mockAfter2.spawns ?? []).filter(s => s.mode === "acp").length,
      spawnsBefore1 + 1,
      "exactly 1 fresh ACP process spawned for recovery",
    );
    assert.ok((mockAfter2.sessions[sessionId1]?.loads ?? 0) >= 1, "rebuilt process loaded persisted session");
    const breakerEntry = ctx.app.agyRuntime.modelBreakerEntry("gemini-4-carbon-high");
    assert.equal(breakerEntry?.state, "closed");
    assert.equal(breakerEntry?.confirmedFailures.length ?? 0, 0, "recovered poison never counts as confirmed failure");
    assert.equal(breakerEntry?.recoveredPoisonCount, 1);

    // 2. Poison PID2 AND fail session/load once -> clears old cliSessions and falls back to session/new + recentContext
    const pid2 = mockAfter2.calls.at(-1)?.pid!;
    assert.ok(pid2 && pid2 !== pid1);
    ctx.patchMockState({
      failPromptForPid: {
        [String(pid2)]: "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found",
      },
      failLoadOnce: {
        code: -32002,
        message: "unknown model key MODEL_PLACEHOLDER_M533: model not found",
      },
    });
    const msgCountBefore3 = ledgerAfter2.data.messages.length;
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-zero-3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "旧会话损坏时回退新会话并带近期背景",
    });
    await eventually(
      async () => (await ctx.app.ledger()).data.messages.slice(msgCountBefore3).some(m => m.author.kind === "bot"),
      "turn 3 falls back to session/new and succeeds",
    );
    const ledgerAfter3 = await ctx.app.ledger();
    const sessionId2 = ledgerAfter3.cliSessions?.["dm:xiaocai"]?.sessionId!;
    assert.ok(sessionId2 && sessionId2 !== sessionId1, "corrupted persisted session replaced with fresh sessionId");
    assert.equal(ledgerAfter3.cliSessions?.["dm:xiaocai"]?.turnCount, 1);
    assert.equal(ledgerAfter3.data.errors["dm:xiaocai"], undefined);
    const lastCall3 = ctx.readMockState().calls.at(-1)!;
    assert.equal(lastCall3.sessionId, sessionId2);
    assert.equal(lastCall3.hasFrontContract, true, "fallback session/new injects system contract");
    assert.equal(lastCall3.hasRecentContext, true, "fallback session/new injects recentContext");
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 3: foreground mid-turn poison after side effects never replays prompt, destroys poisoned process, and silently recycles after pass", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000" },
  });
  try {
    // 1. Reproduce 18:46:30: work_start runs, then session/prompt fails with unknown model key
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-se-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "POISON_AFTER_WORK_START 发起一次带副作用的事项",
    });
    await eventually(
      async () => Boolean((await ctx.app.ledger()).data.errors["dm:xiaocai"]),
      "mid-turn poison surfaces honest partial-execution error",
    );
    const ledgerAfterSe = await ctx.app.ledger();
    assert.equal(
      ledgerAfterSe.data.works.filter(w => w.title === "半途毒化验证事项").length,
      1,
      "work_start must NOT be replayed into a duplicate work",
    );
    assert.match(ledgerAfterSe.data.errors["dm:xiaocai"]!, /已执行部分操作后中断/);
    assert.equal(ctx.app.agyRuntime.frontSlotCount(), 0, "poisoned foreground process is immediately disposed");

    // 2. Next user turn automatically spawns a fresh healthy process and clears error banner
    const msgCountBeforeNext = ledgerAfterSe.data.messages.length;
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-se-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "继续正常对话",
    });
    await eventually(
      async () =>
        (await ctx.app.ledger()).data.messages.slice(msgCountBeforeNext).some(m => m.author.kind === "bot") &&
        (await ctx.app.ledger()).data.errors["dm:xiaocai"] === undefined,
      "next turn recovers with fresh process and clears error banner",
    );

    // 3. Poison after pass (terminatedByTool === true) silently recycles process with no error banner
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-se-pass",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "POISON_AFTER_PASS 静默收尾后毒化",
    });
    await eventually(
      async () =>
        (await ctx.app.ledger()).data.works.some(w => w.title === "pass后毒化事项") &&
        !ctx.app.agyRuntime.hasActiveFrontTurn("dm:xiaocai"),
      "turn after pass finishes cleanly",
    );
    const ledgerAfterPass = await ctx.app.ledger();
    assert.equal(ledgerAfterPass.data.errors["dm:xiaocai"], undefined, "terminatedByTool poison writes no error banner");
    assert.equal(ctx.app.agyRuntime.frontSlotCount(), 0, "poisoned slot disposed even after pass");
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 3: retired model caps rebuilds, trips circuit breaker to 0-spawn fast-fail, refreshes catalog, and enforces bot.upsert boundary", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: {
      DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000",
      DEEPBOT_AGY_REFRESH_THROTTLE_MS: "0",
      DEEPBOT_AGY_BREAKER_COOLDOWN_MS: "60000",
    },
  });
  try {
    // Establish a live process first so Round 1 starts on reused_live
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-brk-seed",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "先建立长驻进程",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "seed turn completes",
    );

    // Retire gemini-4-carbon-high: both old & new processes fail prompt, and `agy models` no longer lists it
    ctx.patchMockState({
      failAllPrompts: "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found",
      modelsList: ["claude-sonnet-5-5-high", "claude-opus-5-5-high"],
    });

    // Round 1 (on live process): strictly 1 rebuild spawn -> stops, records confirmedFailure #1, refreshes catalog
    const spawnsBeforeR1 = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-brk-r1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第一轮撞下线模型",
    });
    await eventually(
      async () => Boolean((await ctx.app.ledger()).data.errors["dm:xiaocai"]) && !ctx.app.agyRuntime.hasActiveFrontTurn("dm:xiaocai"),
      "round 1 fails with actionable error",
    );
    const spawnsAfterR1 = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    assert.equal(spawnsAfterR1, spawnsBeforeR1 + 1, "round 1 performs strictly 1 rebuild spawn and stops");
    assert.match((await ctx.app.ledger()).data.errors["dm:xiaocai"]!, /当前不可用或已下线/);
    assert.equal(ctx.app.agyRuntime.modelBreakerEntry("gemini-4-carbon-high")?.state, "closed");
    assert.equal(ctx.app.agyRuntime.modelBreakerEntry("gemini-4-carbon-high")?.confirmedFailures.length, 1);

    // Round 2 (fresh process): fails -> confirmedFailure #2 -> breaker OPENS and marks unavailableModels
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-brk-r2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第二轮触发熔断",
    });
    await eventually(
      () => ctx.app.agyRuntime.modelBreakerEntry("gemini-4-carbon-high")?.state === "open" &&
        !ctx.app.agyRuntime.hasActiveFrontTurn("dm:xiaocai"),
      "round 2 trips circuit breaker open",
    );
    await eventually(
      () => {
        const agy = ctx.app.localAgents.statuses().find(a => a.id === "antigravity");
        return Boolean(agy?.unavailableModels?.includes("gemini-4-carbon-high"));
      },
      "breaker syncs unavailableModels without triggering automatic catalog rescan",
    );
    // Manual refresh updates the cached model list on user demand
    await ctx.app.command({ type: "agent.refresh", requestId: "p3-manual-refresh", agentId: "antigravity" });
    await eventually(
      () => ctx.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "p3-manual-refresh"),
      "manual refresh updates cached models",
    );
    const agyAfterManual = ctx.app.localAgents.statuses().find(a => a.id === "antigravity");
    assert.ok(agyAfterManual?.models.includes("claude-sonnet-5-5-high"));
    assert.ok(!agyAfterManual?.models.includes("gemini-4-carbon-high"));

    // Round 3: breaker is OPEN -> 0 new ACP spawns, fast-fails immediately
    const spawnsBeforeR3 = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-brk-r3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第三轮熔断快速失败",
    });
    await eventually(
      () => !ctx.app.agyRuntime.hasActiveFrontTurn("dm:xiaocai"),
      "round 3 settles immediately",
    );
    await sleep(80);
    const spawnsAfterR3 = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    assert.equal(spawnsAfterR3, spawnsBeforeR3, "open circuit breaker spawns 0 ACP processes");

    // bot.upsert boundary: editing unrelated Bot fields while keeping retired model succeeds
    await ctx.app.command({
      type: "bot.upsert",
      requestId: "p3-upsert-keep",
      bot: { id: "xiaocai", name: "小菜", instructions: "保留旧模型改人设应放行" },
    });
    // Explicitly switching to an unlisted model while catalog is healthy is rejected
    await assert.rejects(
      () =>
        ctx.app.command({
          type: "bot.upsert",
          requestId: "p3-upsert-bad",
          bot: { id: "xiaocai", name: "小菜", agentConfig: { agentId: "antigravity", model: "totally-bogus-model" } },
        }),
      /不在当前可用模型列表中/,
    );

    // agent.test succeeding resets the breaker back to closed
    ctx.patchMockState({ failAllPrompts: false, modelsList: ["gemini-4-carbon-high", "claude-sonnet-5-5-high"] });
    await ctx.app.command({
      type: "agent.test",
      requestId: "p3-test-reset",
      agentId: "antigravity",
      model: "gemini-4-carbon-high",
    });
    await eventually(
      () => ctx.events.some(ev => ev.type === "local-agent.result" && ev.requestId === "p3-test-reset"),
      "agent.test completes",
    );
    assert.equal(ctx.app.agyRuntime.modelBreakerEntry("gemini-4-carbon-high")?.state, "closed");
    assert.deepEqual(ctx.app.agyRuntime.unavailableModels("antigravity"), []);
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 3: background worker zero-side-effect retry, mid-turn idempotent recovery continuation, and 2-recovery budget cap with zero leaked slots", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: {
      DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000",
      DEEPBOT_AGY_WORKER_RECOVERY_BACKOFF_MS: "20",
    },
  });
  try {
    // 1. Worker zero-side-effect poison on live process -> rebuilds fresh process, retries input, and increments recoveredPoisonCount
    ctx.patchMockState({
      failNextPromptOnce: "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found",
    });
    const spawnsBeforeZero = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    await ctx.app.createWork(
      "xiaocai",
      {
        reply: "开始零副作用自愈验证",
        title: "Worker零副作用自愈",
        goal: "WORKER_FOLLOWUP_FINISH 零副作用重试继续",
        criteria: ["完成"],
        assignee: "self",
      },
      "p3-w-zero",
    );
    await eventually(
      async () => (await ctx.app.ledger()).reports.some(r => r.kind === "ready" && r.text.includes("多轮后台分身已完成")),
      "worker recovers from zero-side-effect poison and delivers ready",
    );
    const spawnsAfterZero = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    assert.ok(spawnsAfterZero >= spawnsBeforeZero + 2, "worker spawned initial process then rebuilt fresh process on zero-side-effect poison");
    assert.equal(
      ctx.app.agyRuntime.modelBreakerEntry("gemini-4-carbon-high")?.recoveredPoisonCount,
      1,
      "worker zero-side-effect recovery recorded as poison recovery (not confirmed failure)",
    );
    assert.equal(ctx.app.agyRuntime.modelBreakerEntry("gemini-4-carbon-high")?.confirmedFailures.length ?? 0, 0);

    // 2. Worker mid-turn poison AFTER writing partial.txt -> does NOT replay original input; continues via idempotent recovery prompt
    ctx.patchMockState({ failPromptForPid: {} });
    await ctx.app.createWork(
      "xiaocai",
      {
        reply: "开始半途毒化续跑验证",
        title: "Worker半途毒化续跑",
        goal: "WORKER_MID_POISON_RECOVER",
        criteria: ["生成 report.txt"],
        assignee: "self",
      },
      "p3-w-mid",
    );
    await eventually(
      async () => {
        const l = await ctx.app.ledger();
        return l.reports.some(r => r.kind === "ready" && r.text.includes("核对现场后续跑完成（partial=true）"));
      },
      "worker recovers mid-turn via idempotent continuation prompt",
    );
    const midWork = (await ctx.app.ledger()).data.works.find(w => w.title === "Worker半途毒化续跑")!;
    assert.equal(
      readFileSync(join(midWork.cwd, "partial.txt"), "utf8"),
      "STEP1\n",
      "original input was NOT replayed (STEP1 written exactly once)",
    );
    assert.equal(readFileSync(join(midWork.cwd, "report.txt"), "utf8"), "RECOVERED_FROM_PARTIAL=true\n");
    const midAsg = (await ctx.app.ledger()).data.assignments.find(a => a.workId === midWork.id)!;
    const logs = ctx.app.agyRuntime.workerExecutionLog(midAsg.id);
    assert.ok(logs.some(l => l.tool === "agy_recovery"), "recovery event recorded in worker execution log");

    // 3. Budget exhaustion (>2 mid-turn recoveries) -> cleanly fails with 0 leaked worker slots
    ctx.patchMockState({ failWorkerRecoveryAlways: true });
    await ctx.app.createWork(
      "xiaocai",
      {
        reply: "开始预算耗尽验证",
        title: "Worker预算耗尽",
        goal: "WORKER_MID_POISON_ALWAYS",
        criteria: ["完成"],
        assignee: "self",
      },
      "p3-w-cap",
    );
    await eventually(
      async () =>
        (await ctx.app.ledger()).reports.some(
          r => r.kind === "failed" && r.text.includes("已达续跑上限"),
        ),
      "worker fails cleanly once 2-recovery budget is exhausted",
    );
    await eventually(
      () => ctx.app.agyRuntime.workerSlotCount() === 0,
      "all worker slots cleaned up after fatal failure (no process leak)",
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Phase 3: background worker dynamically syncs updated Bot model and host cancellations are exempt from retries and breaker", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000" },
  });
  try {
    // 1. Worker starts on gemini-4-carbon-high, enters waiting -> user switches Bot to claude-opus-5-5-high -> follow-up runs on new model
    await ctx.app.createWork(
      "xiaocai",
      {
        reply: "开始动态模型同步验证",
        title: "Worker动态模型同步",
        goal: "WORKER_WAIT_AND_CONTINUE",
        criteria: ["完成"],
        assignee: "self",
      },
      "p3-sync-1",
    );
    let syncWorkId = "";
    await eventually(async () => {
      const w = (await ctx.app.ledger()).data.works.find(item => item.title === "Worker动态模型同步");
      if (w?.phase === "waiting") {
        syncWorkId = w.id;
        return true;
      }
      return false;
    }, "worker enters waiting on old model");

    await ctx.app.command({
      type: "bot.upsert",
      requestId: "p3-switch-opus",
      bot: { id: "xiaocai", name: "小菜", agentConfig: { agentId: "antigravity", model: "claude-opus-5-5-high" } },
    });
    const botConv = await ctx.app.frontConversation("xiaocai");
    await executeWorkSend(
      ctx.app,
      { workId: syncWorkId, text: "WORKER_FOLLOWUP_FINISH 用新模型继续" },
      { conversationId: botConv.id, taskId: "p3-sync-send" },
    );
    await eventually(
      async () =>
        (await ctx.app.ledger()).reports.some(
          r => r.kind === "ready" && r.text.includes("多轮后台分身已完成（model=claude-opus-5-5-high）"),
        ),
      "waiting worker dynamically adopts Bot's updated claude-opus-5-5-high model",
    );

    // 2. Host cancellation exemption: interruptFrontAnswer + dropBot during SLOW_STREAM -> 0 retries, 0 breaker failures, no error banner
    const spawnsBeforeCancel = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    await ctx.app.command({
      type: "message.send",
      requestId: "p3-cancel-front-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "SLOW_STREAM 将被用户打断",
    });
    await eventually(
      () => ctx.readMockState().calls.some(c => (c.promptText?.split("本批事件：").at(-1) ?? "").includes("SLOW_STREAM 将被用户打断")),
      "slow foreground turn active",
    );
    const interrupted = await ctx.app.agyRuntime.interruptFrontAnswer("dm:xiaocai");
    assert.equal(interrupted, true);
    assert.equal((await ctx.app.ledger()).data.errors["dm:xiaocai"], undefined, "interrupt writes no error");
    assert.equal(
      ctx.app.agyRuntime.modelBreakerEntry("claude-opus-5-5-high")?.confirmedFailures.length ?? 0,
      0,
      "interrupt never counts toward breaker",
    );

    await ctx.app.command({
      type: "message.send",
      requestId: "p3-cancel-front-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "SLOW_STREAM 将被 dropBot 中止",
    });
    await eventually(
      () => ctx.readMockState().calls.some(c => (c.promptText?.split("本批事件：").at(-1) ?? "").includes("SLOW_STREAM 将被 dropBot 中止")),
      "second slow turn active",
    );
    ctx.app.agyRuntime.dropBot("dm:xiaocai");
    await sleep(100);
    assert.equal(ctx.app.agyRuntime.frontSlotCount(), 0);
    assert.equal((await ctx.app.ledger()).data.errors["dm:xiaocai"], undefined, "dropBot writes no error");
    assert.equal(
      ctx.app.agyRuntime.modelBreakerEntry("claude-opus-5-5-high")?.confirmedFailures.length ?? 0,
      0,
      "dropBot never counts toward breaker",
    );
    const spawnsAfterFrontCancel = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    assert.ok(spawnsAfterFrontCancel <= spawnsBeforeCancel + 1, "host cancellation triggers zero retries");

    // 3. Host cancelWorker during HANG_WORKER -> 0 retries, 0 breaker failures, 0 leaked slots
    await ctx.app.createWork(
      "xiaocai",
      {
        reply: "开始待取消任务",
        title: "宿主取消豁免任务",
        goal: "HANG_WORKER",
        criteria: ["完成"],
        assignee: "self",
      },
      "p3-cancel-w",
    );
    let cancelWorkId = "";
    await eventually(async () => {
      const w = (await ctx.app.ledger()).data.works.find(item => item.title === "宿主取消豁免任务");
      if (w?.progress.includes("正在执行长耗时分析")) {
        cancelWorkId = w.id;
        return true;
      }
      return false;
    }, "hang worker active");
    const spawnsBeforeWCancel = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    await ctx.app.command({
      type: "work.cancel",
      requestId: "p3-cancel-w-cmd",
      workId: cancelWorkId,
    });
    await eventually(
      async () => (await ctx.app.ledger()).data.works.find(w => w.id === cancelWorkId)?.outcome === "cancelled",
      "work cancelled cleanly",
    );
    await sleep(80);
    assert.equal(ctx.app.agyRuntime.workerSlotCount(), 0);
    assert.equal(
      (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length,
      spawnsBeforeWCancel,
      "cancelWorker triggers zero retry spawns",
    );
    assert.equal(
      ctx.app.agyRuntime.modelBreakerEntry("claude-opus-5-5-high")?.confirmedFailures.length ?? 0,
      0,
      "cancelWorker never counts toward breaker",
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Front Context Phase 1: capability negotiation, systemPrompt.append, session/resume zero-replay + -32601 fallback, usage_update, and rotateSession", async () => {
  // 1. Direct AgyAcpSession tests: capabilities, systemPrompt.append, usage_update, rotateSession + Bridge MCP, -32601 fallback
  const ctx = await openAgyTestApp({
    assignAntigravity: false,
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000" },
  });
  const bridgeMcp = new BridgeMcpServer();
  const session = new AgyAcpSession(async () => true);
  try {
    ctx.patchMockState({
      modernCapabilities: true,
      advertisedModels: [
        { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
        { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
      ],
      currentModelId: "gemini-4-carbon-high",
      usageSequence: [19500, 16200],
    });
    const env = {
      ...process.env,
      DEEPBOT_AGY_COMMAND: fixtureCli,
      DEEPBOT_AGY_MOCK_STATE: ctx.stateFile,
    };
    const pingTags: string[] = [];
    const bridge = await bridgeMcp.openSession({
      tools: () => [
        {
          name: "probe_ping",
          description: "Ping tool",
          inputSchema: { type: "object", properties: { tag: { type: "string" } } },
          execute: async (args) => {
            const tag = typeof args.tag === "string" ? args.tag : "none";
            pingTags.push(tag);
            return { text: `PONG:${tag}` };
          },
        },
      ],
    });
    // 1a. Open modern session with _meta.antigravity.systemPrompt.append
    const open1 = await session.ensureOpen({
      env,
      cwd: ctx.dataDir,
      additionalDirectories: [],
      mcpServer: bridge.mcpServer,
      modelId: "gemini-4-carbon-high",
      systemPromptAppend: "[DeepBot 对话层系统契约]\nCUSTOM_CONTRACT_V1",
    });
    assert.equal(open1.openMode, "created_fresh");
    assert.equal(open1.generation, 1);
    assert.equal(open1.systemPromptApplied, true);
    assert.deepEqual(session.capabilities, {
      supportsSystemPromptAppend: true,
      supportsSessionResume: true,
      supportsSessionClose: true,
      supportsSessionOptions: false,
    });

    const usages1: AgyUsageUpdate[] = [];
    let reply1 = "";
    await session.prompt([{ type: "text", text: "PING_MCP" }], {
      onThought: () => {},
      onToolUpdate: () => {},
      onReplyChunk: chunk => { reply1 += chunk; },
      onUsageUpdate: usage => { usages1.push(usage); },
    });
    assert.equal(reply1, `PONG:${open1.sessionId}`);
    assert.deepEqual(usages1, [
      { used: 0, size: 1048576 },
      { used: 19500, size: 1048576 },
    ]);

    // 1b. rotateSession() on same live process: closes sid1, creates sid2 with systemPrompt.append, zero process respawn, Bridge MCP still works
    const spawnsBeforeRotate = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    const rotated = await session.rotateSession({
      cwd: ctx.dataDir,
      additionalDirectories: [],
      mcpServer: bridge.mcpServer,
      modelId: "claude-sonnet-5-5-high",
      systemPromptAppend: "[DeepBot 对话层系统契约]\nCUSTOM_CONTRACT_V2",
    });
    assert.equal(rotated.openMode, "created_fresh");
    assert.equal(rotated.generation, open1.generation, "rotateSession keeps the same live process generation");
    assert.notEqual(rotated.sessionId, open1.sessionId, "rotateSession allocates a fresh sessionId");
    assert.equal(rotated.systemPromptApplied, true);
    assert.equal(session.appliedModel, "claude-sonnet-5-5-high");

    const stateAfterRotate = ctx.readMockState();
    assert.equal(
      (stateAfterRotate.spawns ?? []).filter(s => s.mode === "acp").length,
      spawnsBeforeRotate,
      "rotateSession spawns zero new ACP processes",
    );
    assert.ok(stateAfterRotate.closedSessions?.includes(open1.sessionId), "rotateSession closes previous session");
    assert.equal(
      stateAfterRotate.sessions[rotated.sessionId]?.systemPromptAppend,
      "[DeepBot 对话层系统契约]\nCUSTOM_CONTRACT_V2",
    );

    const usages2: AgyUsageUpdate[] = [];
    let reply2 = "";
    await session.prompt([{ type: "text", text: "PING_MCP" }], {
      onThought: () => {},
      onToolUpdate: () => {},
      onReplyChunk: chunk => { reply2 += chunk; },
      onUsageUpdate: usage => { usages2.push(usage); },
    });
    assert.equal(reply2, `PONG:${rotated.sessionId}`, "Bridge MCP tool call succeeds on rotated session with same token");
    assert.deepEqual(pingTags, [open1.sessionId, rotated.sessionId]);
    assert.deepEqual(usages2.at(-1), { used: 16200, size: 1048576 });

    // 1c. session/resume zero-replay recovery vs -32601 fallback to session/load
    session.kill({ byHost: true });
    const resumed = await session.ensureOpen({
      env,
      cwd: ctx.dataDir,
      additionalDirectories: [],
      mcpServer: bridge.mcpServer,
      resumeSessionId: rotated.sessionId,
      modelId: "claude-sonnet-5-5-high",
    });
    assert.equal(resumed.openMode, "resumed_persisted");
    assert.equal(resumed.sessionId, rotated.sessionId);
    const afterResume = ctx.readMockState();
    assert.equal(afterResume.sessions[rotated.sessionId]?.resumes, 1, "used session/resume when supported");
    assert.equal(afterResume.sessions[rotated.sessionId]?.loads, 0, "skipped session/load when session/resume succeeded");

    // Simulate -32601 Method not found on session/resume -> transparently falls back to session/load
    session.kill({ byHost: true });
    ctx.patchMockState({ resumeNotSupported: true });
    const fallbackLoaded = await session.ensureOpen({
      env,
      cwd: ctx.dataDir,
      additionalDirectories: [],
      mcpServer: bridge.mcpServer,
      resumeSessionId: rotated.sessionId,
      modelId: "claude-sonnet-5-5-high",
    });
    assert.equal(fallbackLoaded.openMode, "resumed_persisted");
    assert.equal(fallbackLoaded.sessionId, rotated.sessionId);
    assert.equal(ctx.readMockState().sessions[rotated.sessionId]?.loads, 1, "fell back to session/load on -32601");

    // 1d. rotateSession failure atomically destroys the process
    ctx.patchMockState({ failNextSessionNewOnce: "simulated rotate failure" });
    await assert.rejects(
      () =>
        session.rotateSession({
          cwd: ctx.dataDir,
          additionalDirectories: [],
          mcpServer: bridge.mcpServer,
          modelId: "claude-sonnet-5-5-high",
        }),
      /simulated rotate failure/,
    );
    assert.equal(session.health, "closed");
    assert.equal(session.isAlive(), false);
    bridge.revoke();
  } finally {
    session.kill({ byHost: true });
    await bridgeMcp.close();
    await ctx.cleanup();
  }

  // 2. End-to-end DeepBotApp foreground + warmFront + usage_update persistence + session/resume
  const appCtx = await openAgyTestApp({
    assignAntigravity: false,
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "40" },
  });
  try {
    appCtx.patchMockState({
      modernCapabilities: true,
      usageSequence: [21000, 23400, 25100],
    });
    await appCtx.app.command({
      type: "bot.upsert",
      requestId: "p1-modern-assign",
      bot: { id: "xiaocai", name: "小菜", agentConfig: { agentId: "antigravity", model: "gemini-4-carbon-high" } },
    });
    // Wait for warmFront to pre-open session with systemPrompt.append
    await eventually(
      async () => Boolean((await appCtx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId),
      "warmFront pre-creates modern session",
    );
    const warmedSessionId = (await appCtx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    assert.ok(
      appCtx.readMockState().sessions[warmedSessionId]?.systemPromptAppend?.includes("[DeepBot 对话层系统契约]"),
      "warmFront injects frontSystemContract via _meta.antigravity.systemPrompt.append",
    );

    // Turn 1 on warmed reused_live session: user prompt omits frontSystemContract; usage_update records baseTokens & lastUsedTokens
    await appCtx.app.command({
      type: "message.send",
      requestId: "p1-modern-t1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第一句现代协议对话",
    });
    await eventually(
      async () => (await appCtx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "turn 1 completes on warmed modern session",
    );
    const rec1 = (await appCtx.app.ledger()).cliSessions?.["dm:xiaocai"]!;
    assert.equal(rec1.sessionId, warmedSessionId);
    assert.equal(rec1.baseTokens, 21000, "turn 1 records positive usage_update as baseTokens (filtering used=0)");
    assert.equal(rec1.lastUsedTokens, 21000);
    assert.ok((rec1.estimatedChars ?? 0) > 0);
    assert.ok(typeof rec1.lastActiveAt === "number" && rec1.lastActiveAt > 0);
    assert.ok(rec1.systemContractHash);
    const call1 = appCtx.readMockState().calls[0]!;
    assert.equal(call1.hasSystemPromptContract, true, "contract delivered via systemPrompt.append");
    assert.equal(call1.hasFrontContract, false, "user prompt does NOT duplicate system contract when supported");

    // Turn 2 updates lastUsedTokens while keeping baseTokens fixed
    await appCtx.app.command({
      type: "message.send",
      requestId: "p1-modern-t2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第二句现代协议对话",
    });
    await eventually(
      async () => (await appCtx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 2,
      "turn 2 completes",
    );
    const rec2 = (await appCtx.app.ledger()).cliSessions?.["dm:xiaocai"]!;
    assert.equal(rec2.baseTokens, 21000, "baseTokens stays anchored to turn 1 baseline");
    assert.equal(rec2.lastUsedTokens, 23400, "lastUsedTokens reflects latest usage_update");

    // Drop live process -> Turn 3 resumes via session/resume (0 loads, 1 resume) without re-injecting contract
    appCtx.app.agyRuntime.dropBot("dm:xiaocai");
    await appCtx.app.command({
      type: "message.send",
      requestId: "p1-modern-t3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "重建后零回放恢复",
    });
    await eventually(
      async () => (await appCtx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 3,
      "turn 3 resumes via session/resume",
    );
    const rec3 = (await appCtx.app.ledger()).cliSessions?.["dm:xiaocai"]!;
    assert.equal(rec3.sessionId, warmedSessionId);
    assert.equal(rec3.baseTokens, 21000);
    assert.equal(rec3.lastUsedTokens, 25100);
    const mockAfter3 = appCtx.readMockState();
    assert.equal(mockAfter3.sessions[warmedSessionId]?.resumes, 1, "foreground resumed via session/resume");
    assert.equal(mockAfter3.sessions[warmedSessionId]?.loads, 0, "foreground skipped session/load");
    assert.equal(mockAfter3.calls[2]?.hasFrontContract, false);
  } finally {
    await appCtx.cleanup();
  }
});

test("Front Context Phase 2: lossless state slice slimming, transactional fingerprint delta, board/recentEnded dedup, interrupt rollback, legacy cliSessions compatibility, and >=80% 10-turn reduction", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000", DEEPBOT_AGY_FRONT_MAX_TURNS: "100" },
  });
  try {
    ctx.patchMockState({ modernCapabilities: true });

    // Seed confirmed rule + 5 ended works so we verify lossless slimming & recentEnded cap=3
    await ctx.app.mutateState(l => {
      l.data.rules.push({
        id: "rule-1",
        botId: "xiaocai",
        name: "代码改交 self",
        match: { keywords: ["重构"] },
        assignee: "self",
        askFirst: false,
        enabled: true,
        confirmed: true,
        sourceMessageId: "msg-src-1",
      });
      for (let i = 1; i <= 5; i += 1) {
        l.data.works.push({
          id: `ended-w-${i}`,
          ownerBotId: "xiaocai",
          threadId: "dm:xiaocai",
          title: `历史事项 ${i}`,
          goal: `goal ${i}`,
          criteria: ["ok"],
          scope: "",
          cwd: "/tmp/work",
          state: "ended",
          phase: "done",
          outcome: "done",
          progress: "完成",
          artifactIds: [],
          reviewAttempts: 0,
          sourceMessageIds: [],
          revision: 1,
          createdAt: 1000 * i,
          updatedAt: 1000 * i,
        });
      }
    });

    // 1. Direct slice slimming & agy system contract check
    const ledger0 = await ctx.app.ledger();
    const bot0 = ledger0.data.bots.find(b => b.id === "xiaocai")!;
    const slices0 = buildFrontStateSlices(ctx.app, ledger0, bot0, "dm:xiaocai");
    const rulesSlice0 = slices0.find(s => s.key === "rules")!;
    assert.ok(rulesSlice0.content.includes('"name":"代码改交 self"'));
    assert.ok(!rulesSlice0.content.includes('"confirmed":true'), "rules slice omits always-true confirmed field");
    assert.ok(!rulesSlice0.content.includes('"enabled":true'), "rules slice omits always-true enabled field");
    assert.ok(!rulesSlice0.content.includes("sourceMessageId"), "rules slice omits sourceMessageId");
    const endedSlice0 = slices0.find(s => s.key === "recentEnded")!;
    const parsedEnded0 = JSON.parse(endedSlice0.content) as { id: string }[];
    assert.deepEqual(
      parsedEnded0.map(w => w.id),
      ["ended-w-5", "ended-w-4", "ended-w-3"],
      "recentEnded capped at 3 newest ended works",
    );
    const deltaEmptyUnchanged = renderFrontStateDelta(slices0, renderFrontStateDelta(slices0, undefined, true).nextHashes, false);
    assert.equal(deltaEmptyUnchanged.block, undefined, "unchanged slices produce 0-byte delta");

    // 2. Turn 1: baseline emitted with non-empty slices only; contract has no Pi-only codemode; empty board omitted
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第一轮基线",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "turn 1 completes",
    );
    const call1 = ctx.readMockState().calls.at(-1)!;
    assert.ok(call1.systemPromptAppend && !call1.systemPromptAppend.includes("codemode"), "agy frontSystemContract removes Pi-only codemode");
    assert.ok(call1.promptText?.includes("[Bot 状态基线]"), "turn 1 emits baseline block");
    assert.ok(call1.promptText?.includes("已确认规矩"), "non-empty rules included in baseline");
    assert.ok(call1.promptText?.includes("近期已结束事项"), "non-empty recentEnded included in baseline");
    assert.ok(!call1.promptText?.includes("essential 记忆"), "empty memories omitted from baseline");
    assert.ok(!call1.promptText?.includes("当前事项看板"), "empty board omitted on baseline");

    // 3. Turn 2 & Turn 3: unchanged state -> 0 bytes of dynamic state & 0 bytes of board/recentEnded
    for (const n of [2, 3]) {
      await ctx.app.command({
        type: "message.send",
        requestId: `p2-s-${n}`,
        botId: "xiaocai",
        threadId: "dm:xiaocai",
        text: `第${n}轮纯闲聊`,
      });
      await eventually(
        async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === n,
        `turn ${n} completes`,
      );
      const callN = ctx.readMockState().calls.at(-1)!;
      assert.ok(!callN.promptText?.includes("[Bot 状态基线]"), `turn ${n} omits baseline`);
      assert.ok(!callN.promptText?.includes("[Bot 状态更新]"), `turn ${n} emits 0-byte state delta`);
      assert.ok(!callN.promptText?.includes("当前事项看板"), `turn ${n} omits unchanged empty board`);
      assert.ok(!callN.promptText?.includes("近期已结束事项"), `turn ${n} omits unchanged recentEnded`);
    }

    // 4. Turn 4 calls memory_set -> Turn 5 sends ONLY slimmed memories slice under [Bot 状态更新]
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-4",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "REMEMBER_PREF 记住我喜欢深色终端",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 4,
      "turn 4 memory_set completes",
    );
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-5",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第五轮确认增量记忆",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 5,
      "turn 5 completes",
    );
    const call5 = ctx.readMockState().calls.at(-1)!;
    assert.ok(call5.promptText?.includes("[Bot 状态更新]"), "turn 5 emits incremental state update");
    assert.ok(call5.promptText?.includes("essential 记忆"), "turn 5 includes changed memories slice");
    assert.ok(call5.promptText?.includes("用户偏好深色终端"), "turn 5 carries memory text");
    assert.ok(!call5.promptText?.includes("sourceMessageIds"), "memories slice strips sourceMessageIds");
    assert.ok(!call5.promptText?.includes("派活对象"), "turn 5 omits unchanged dispatchers slice");
    assert.ok(!call5.promptText?.includes("已确认规矩"), "turn 5 omits unchanged rules slice");

    // 5. Removing all confirmed rules emits explicit （已清空） marker
    await ctx.app.mutateState(l => {
      l.data.rules = [];
    });
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-6",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第六轮规矩清空",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 6,
      "turn 6 completes",
    );
    const call6 = ctx.readMockState().calls.at(-1)!;
    assert.ok(call6.promptText?.includes("- 已确认规矩：（已清空）"), "clearing rules emits explicit empty transition");

    // 6. Board non-empty -> empty transition emits explicit notice once, then omits on next turn
    await ctx.app.mutateState(l => {
      l.data.works.push({
        id: "open-w-1",
        ownerBotId: "xiaocai",
        threadId: "dm:xiaocai",
        title: "进行中测试事项",
        goal: "g",
        criteria: ["c"],
        scope: "",
        cwd: "/tmp/work",
        state: "open",
        phase: "running",
        progress: "处理中",
        artifactIds: [],
        reviewAttempts: 0,
        sourceMessageIds: [],
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-7",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第七轮有进行中事项",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 7,
      "turn 7 completes",
    );
    assert.ok(ctx.readMockState().calls.at(-1)?.promptText?.includes("当前事项看板：["), "non-empty board included");
    assert.equal((await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.lastBoardEmpty, false);

    // End the open work -> Turn 8 emits "当前事项看板：无进行中事项" + updated recentEnded; Turn 9 omits both
    await ctx.app.mutateState(l => {
      const w = l.data.works.find(item => item.id === "open-w-1")!;
      w.state = "ended";
      w.phase = "done";
      w.outcome = "done";
      w.updatedAt = Date.now() + 10_000;
    });
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-8",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第八轮事项刚结束",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 8,
      "turn 8 completes",
    );
    const call8 = ctx.readMockState().calls.at(-1)!;
    assert.ok(call8.promptText?.includes("当前事项看板：无进行中事项"), "board non-empty -> empty emits clear notice");
    assert.ok(call8.promptText?.includes("open-w-1"), "recentEnded delta includes newly ended work");

    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-9",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第九轮继续闲聊",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 9,
      "turn 9 completes",
    );
    const call9 = ctx.readMockState().calls.at(-1)!;
    assert.ok(!call9.promptText?.includes("当前事项看板"), "subsequent empty board omitted");
    assert.ok(!call9.promptText?.includes("[Bot 状态更新]"), "subsequent unchanged recentEnded omitted");

    // 7. Transactional rollback on interruptFrontAnswer: uncommitted folder delta is re-sent on next turn
    await ctx.app.mutateState(l => {
      const b = l.data.bots.find(item => item.id === "xiaocai")!;
      b.folders.push("/tmp/project-alpha");
    });
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-interrupt",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "SLOW_STREAM 将被打断的变更轮",
    });
    await eventually(
      () => ctx.readMockState().calls.some(c => c.promptText?.includes("SLOW_STREAM 将被打断的变更轮")),
      "slow turn entered session/prompt",
    );
    const didInterrupt = await ctx.app.agyRuntime.interruptFrontAnswer("dm:xiaocai");
    assert.equal(didInterrupt, true, "slow turn interrupted cleanly");
    assert.equal(
      (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount,
      9,
      "interrupted turn does not advance turnCount or commit stateHashes",
    );

    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-10",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第十轮重发未提交的文件夹变更",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 10,
      "turn 10 completes after interrupt",
    );
    const call10 = ctx.readMockState().calls.at(-1)!;
    assert.ok(
      call10.promptText?.includes("[Bot 状态更新]") && call10.promptText?.includes("/tmp/project-alpha"),
      "uncommitted folder delta is re-sent after interrupted turn",
    );

    // 8. Legacy cliSessions without stateHashes seamlessly seeds baseline once, then resumes 0-byte delta
    await ctx.app.mutateState(l => {
      const cur = l.cliSessions?.["dm:xiaocai"];
      if (cur) {
        l.cliSessions!["dm:xiaocai"] = {
          engine: "antigravity-cli",
          sessionId: cur.sessionId,
          model: cur.model,
          turnCount: cur.turnCount,
        };
      }
    });
    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-legacy-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "老账本首轮兼容",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 11,
      "legacy record turn 11 completes",
    );
    assert.ok(ctx.readMockState().calls.at(-1)?.promptText?.includes("[Bot 状态基线]"), "legacy cliSessions missing stateHashes emits baseline once");
    assert.ok((await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.stateHashes, "legacy cliSessions backfills stateHashes");

    await ctx.app.command({
      type: "message.send",
      requestId: "p2-s-legacy-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "老账本次轮零增量",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 12,
      "legacy record turn 12 completes",
    );
    assert.ok(!ctx.readMockState().calls.at(-1)?.promptText?.includes("[Bot 状态"), "turn after legacy backfill emits 0-byte delta");

    // 9. Quantitative 10-turn dynamic-state byte reduction benchmark (>= 80% required by Phase 2 gate)
    const benchLedger = await ctx.app.ledger();
    const benchBot = benchLedger.data.bots.find(b => b.id === "xiaocai")!;
    const legacyDynamicPerTurn =
      renderFrontDynamicState(ctx.app, benchLedger, benchBot).length +
      JSON.stringify(
        benchLedger.data.works
          .filter(w => w.threadId === "dm:xiaocai" && w.state === "ended")
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 5),
      ).length;
    const legacy10TurnsChars = legacyDynamicPerTurn * 10;

    let optimized10TurnsChars = 0;
    let prevHashes = undefined as ReturnType<typeof renderFrontStateDelta>["nextHashes"] | undefined;
    for (let turn = 1; turn <= 10; turn += 1) {
      const currentLedger =
        turn === 5
          ? {
              ...benchLedger,
              data: {
                ...benchLedger.data,
                memories: [
                  ...benchLedger.data.memories,
                  { id: "mem-bench-extra", botId: "xiaocai", text: "新增一条偏好记忆", sourceMessageIds: ["m1"], revision: 1 },
                ],
              },
            }
          : benchLedger;
      const slices = buildFrontStateSlices(ctx.app, currentLedger, benchBot, "dm:xiaocai");
      const delta = renderFrontStateDelta(slices, prevHashes, turn === 1);
      optimized10TurnsChars += delta.block?.length ?? 0;
      prevHashes = delta.nextHashes;
    }
    const reductionRatio = 1 - optimized10TurnsChars / legacy10TurnsChars;
    assert.ok(
      reductionRatio >= 0.8,
      `expected >= 80% dynamic state reduction across 10 turns, got ${(reductionRatio * 100).toFixed(1)}% (legacy=${legacy10TurnsChars}, optimized=${optimized10TurnsChars})`,
    );
  } finally {
    await ctx.cleanup();
  }
});

function captureRotateEvents(): { events: FrontContextRotateEvent[]; restore: () => void } {
  const events: FrontContextRotateEvent[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
    for (const line of text.split("\n")) {
      if (!line.includes("agy.context.rotate")) continue;
      try {
        const parsed = JSON.parse(line) as { event?: string } & FrontContextRotateEvent;
        if (parsed.event === "agy.context.rotate") events.push(parsed);
      } catch {
        // Ignore non-JSON stderr output.
      }
    }
    return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  return {
    events,
    restore: () => {
      process.stderr.write = origWrite;
    },
  };
}

test("Front Context Phase 3 (unit): FrontContextBudget thresholds, deferral guardrail + hard redline, stop-confirm matcher, and <=4000-char HandoffPacket", () => {
  const now = 1_700_000_000_000;

  // 1. Healthy session stays active
  const healthy = evaluateFrontContextBudget({
    persisted: {
      sessionId: "s1",
      turnCount: 4,
      baseTokens: 20_000,
      lastUsedTokens: 28_000,
      estimatedChars: 12_000,
      lastActiveAt: now - 5 * 60_000,
      systemContractHash: "hash-v1",
    },
    systemContractHash: "hash-v1",
    now,
    budget: DEFAULT_FRONT_CONTEXT_BUDGET,
  });
  assert.equal(healthy.shouldRotate, false);
  assert.equal(healthy.deferred, false);

  // 2. Threshold triggers: max_turns (10), max_delta_tokens (+18k), max_total_tokens (45k), fallback_max_chars (32k), stale_gap (30m)
  assert.equal(
    evaluateFrontContextBudget({
      persisted: { sessionId: "s1", turnCount: 10, baseTokens: 20_000, lastUsedTokens: 24_000, lastActiveAt: now - 1000 },
      now,
    }).reason,
    "max_turns",
  );
  assert.equal(
    evaluateFrontContextBudget({
      persisted: { sessionId: "s1", turnCount: 3, baseTokens: 20_000, lastUsedTokens: 38_000, lastActiveAt: now - 1000 },
      now,
    }).reason,
    "max_delta_tokens",
  );
  assert.equal(
    evaluateFrontContextBudget({
      persisted: { sessionId: "s1", turnCount: 2, baseTokens: 30_000, lastUsedTokens: 45_000, lastActiveAt: now - 1000 },
      now,
    }).reason,
    "max_total_tokens",
  );
  assert.equal(
    evaluateFrontContextBudget({
      persisted: { sessionId: "s1", turnCount: 3, estimatedChars: 32_000, lastActiveAt: now - 1000 },
      now,
    }).reason,
    "fallback_max_chars",
  );
  assert.equal(
    evaluateFrontContextBudget({
      persisted: { sessionId: "s1", turnCount: 2, baseTokens: 20_000, lastUsedTokens: 21_000, lastActiveAt: now - 30 * 60_000 },
      now,
    }).reason,
    "stale_gap",
  );
  // Stale gap with tiny 1-turn session (< 2 turns & < 4k delta) does NOT rotate unnecessarily
  assert.equal(
    evaluateFrontContextBudget({
      persisted: { sessionId: "s1", turnCount: 1, baseTokens: 20_000, lastUsedTokens: 21_000, lastActiveAt: now - 35 * 60_000 },
      now,
    }).shouldRotate,
    false,
  );

  // 3. Deferral guardrail protects pending openAttentions / stop confirmation below +35k hard redline
  const deferred = evaluateFrontContextBudget({
    persisted: { sessionId: "s1", turnCount: 10, baseTokens: 20_000, lastUsedTokens: 42_000, lastActiveAt: now - 1000 },
    now,
    guardActive: true,
  });
  assert.equal(deferred.shouldRotate, false);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.reason, "max_delta_tokens");

  // Hard redline (+35k deltaTokens) overrides deferral guardrail
  const hardOverride = evaluateFrontContextBudget({
    persisted: { sessionId: "s1", turnCount: 4, baseTokens: 20_000, lastUsedTokens: 55_000, lastActiveAt: now - 1000 },
    now,
    guardActive: true,
  });
  assert.equal(hardOverride.shouldRotate, true);
  assert.equal(hardOverride.deferred, false);
  assert.equal(hardOverride.hardLimitExceeded, true);

  // Contract change (Bot rename / AGENTS.md) rotates immediately even when guardActive is true
  const contractChanged = evaluateFrontContextBudget({
    persisted: { sessionId: "s1", turnCount: 2, systemContractHash: "hash-v1" },
    systemContractHash: "hash-v2",
    guardActive: true,
  });
  assert.equal(contractChanged.shouldRotate, true);
  assert.equal(contractChanged.deferred, false);
  assert.equal(contractChanged.reason, "contract_changed");

  // 4. Post-turn heavy accepted work_review detection vs rejected review / ask
  const heavyAccepted = evaluatePostTurnRotation({
    turnCount: 2,
    baseTokens: 20_000,
    lastUsedTokens: 31_000, // +11k >= 10k heavyReview, < 18k maxDelta
    estimatedChars: 5_000,
    calls: [{ callId: "c1", name: "work_review", args: { workId: "w1", accepted: true }, outputText: "ok", isError: false, timestamp: now }],
  });
  assert.equal(heavyAccepted.shouldMarkPending, true);
  assert.equal(heavyAccepted.reason, "heavy_review");

  const rejectedReview = evaluatePostTurnRotation({
    turnCount: 2,
    baseTokens: 20_000,
    lastUsedTokens: 31_000,
    estimatedChars: 5_000,
    calls: [{ callId: "c2", name: "work_review", args: { workId: "w1", accepted: false }, outputText: "ok", isError: false, timestamp: now }],
  });
  assert.equal(rejectedReview.shouldMarkPending, false, "rejected work_review retains evidence for rework");

  const acceptedWithAsk = evaluatePostTurnRotation({
    turnCount: 2,
    baseTokens: 20_000,
    lastUsedTokens: 31_000,
    estimatedChars: 5_000,
    calls: [
      { callId: "c3", name: "work_review", args: { workId: "w1", accepted: true }, outputText: "ok", isError: false, timestamp: now },
      { callId: "c4", name: "ask", args: { question: "继续下一步？" }, outputText: "ok", isError: false, timestamp: now },
    ],
  });
  assert.equal(acceptedWithAsk.shouldMarkPending, false, "accepted review with ask does not force heavy_review cleanup");

  // 5. Stop confirmation matcher
  assert.equal(isPendingStopConfirmationMessage("“导出月报”已经开始了，确定要停止吗？"), true);
  assert.equal(isPendingStopConfirmationMessage("确认要停止吗？"), true);
  assert.equal(isPendingStopConfirmationMessage("已停止「导出月报」"), false);
  assert.equal(isPendingStopConfirmationMessage("好的，继续执行。"), false);

  // 6. Deterministic HandoffPacket strict <= 4,000 char bound & anchor preservation
  assert.equal(renderFrontHandoffPacket({ recentMessages: [], hasEarlierHistory: false }), undefined);
  const bigPacket: FrontHandoffPacket = {
    recentMessages: Array.from({ length: 10 }, (_, idx) => ({
      id: `msg-${idx + 1}`,
      role: idx % 2 === 0 ? "用户" : "Bot",
      at: `12-02 20:${String(idx).padStart(2, "0")}`,
      ...(idx === 8 ? { workId: "work:demo", workTitle: "核心交付事项", replyToId: "msg-7", files: ["spec.md"] } : {}),
      text: `第${idx + 1}条长消息：${"详细业务上下文记录".repeat(80)}`,
    })),
    lastDispatchAnchor: {
      workTitle: "核心交付事项",
      assignee: "herdr",
      herdrAgent: "codex",
      herdrModel: "gpt-5",
      folder: "/tmp/proj-demo",
    },
    hasEarlierHistory: true,
  };
  const rendered = renderFrontHandoffPacket(bigPacket)!;
  assert.ok(rendered.length <= HANDOFF_PACKET_MAX_CHARS, `handoff length ${rendered.length} exceeds ${HANDOFF_PACKET_MAX_CHARS}`);
  assert.ok(rendered.includes("[会话窗口交接摘要]"));
  assert.ok(rendered.includes("history_search"));
  assert.ok(rendered.includes('"assignee":"herdr"'));
  assert.ok(rendered.includes('"herdrAgent":"codex"'));
  assert.ok(rendered.includes("msgId=msg-10"));
  assert.ok(rendered.includes("workId=work:demo"));
  assert.ok(rendered.includes("已截断"));
});

test("Front Context Phase 3 (e2e): maxTurns & deltaTokens idle pre-rotation, heavy work_review cleanup, and AGENTS.md/rename contract hot rotation with zero process respawn", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: {
      DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000",
      DEEPBOT_AGY_FRONT_MAX_TURNS: "3",
      DEEPBOT_AGY_FRONT_MAX_DELTA_TOKENS: "18000",
      DEEPBOT_AGY_FRONT_HEAVY_REVIEW_TOKENS: "10000",
    },
  });
  const rotCapture = captureRotateEvents();
  try {
    ctx.patchMockState({ modernCapabilities: true });

    // (1) Turns 1..3 hit maxTurns=3 -> idle background pre-rotation rotates on SAME live process (generation=1, 0 respawn)
    for (let i = 1; i <= 2; i += 1) {
      await ctx.app.command({
        type: "message.send",
        requestId: `p3c-t${i}`,
        botId: "xiaocai",
        threadId: "dm:xiaocai",
        text: `第 ${i} 轮普通对话`,
      });
      await eventually(
        async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === i,
        `turn ${i} completes`,
      );
    }
    const sid1 = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    const spawnsAfterT2 = (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    assert.equal(ctx.app.agyRuntime.frontSlotSnapshot("dm:xiaocai")?.generation, 1);

    // Turn 3 triggers max_turns=3 -> idle pre-rotation immediately switches sid1 -> sid2 with turnCount=0
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-t3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第 3 轮触发轮数阈值",
    });
    await eventually(
      async () => {
        const rec = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"];
        return Boolean(rec && rec.sessionId !== sid1 && rec.turnCount === 0);
      },
      "idle background pre-rotation opens clean sid2 after turn 3",
    );
    const sid2 = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    assert.equal(
      (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length,
      spawnsAfterT2,
      "idle pre-rotation spawns zero new ACP processes",
    );
    assert.equal(ctx.app.agyRuntime.frontSlotSnapshot("dm:xiaocai")?.generation, 1, "generation stays 1 across hot rotation");
    assert.ok(ctx.readMockState().closedSessions?.includes(sid1), "old session sid1 closed");
    const rot1 = rotCapture.events.find(e => e.reason === "max_turns");
    assert.ok(rot1, "emits structured agy.context.rotate telemetry");
    assert.equal(rot1.mode, "idle_pre_rotate");
    assert.equal(rot1.oldTurnCount, 3);
    assert.ok(rot1.durationMs < 200);

    // Turn 4 runs directly on pre-rotated sid2 (zero rotation wait!) with HandoffPacket + baseline slices
    ctx.patchMockState({ usageSequence: [20_000, 40_500] });
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-t4",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第 4 轮直接命中预换新窗",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "turn 4 completes on pre-rotated sid2",
    );
    const call4 = ctx.readMockState().calls.at(-1)!;
    assert.equal(call4.sessionId, sid2, "turn 4 runs directly on already pre-rotated sid2");
    assert.equal(call4.hasHandoffPacket, true, "fresh window injects deterministic HandoffPacket");
    assert.ok(call4.promptText?.includes("msgId="), "HandoffPacket retains real messageIds");
    assert.ok(call4.promptText?.includes("[Bot 状态基线]"), "fresh window injects baseline slices");

    // (2) Turn 5 jumps usage_update by +20,500 (> 18,000 deltaTokens) -> idle pre-rotation opens sid3 on same process
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-t5",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第 5 轮模拟 +20k 增量 token 跃升",
    });
    await eventually(
      async () => {
        const rec = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"];
        return Boolean(rec && rec.sessionId !== sid2 && rec.turnCount === 0);
      },
      "deltaTokens +20.5k triggers idle pre-rotation to sid3",
    );
    const sid3 = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    assert.equal(ctx.app.agyRuntime.frontSlotSnapshot("dm:xiaocai")?.generation, 1);
    assert.ok(rotCapture.events.some(e => e.mode === "idle_pre_rotate" && e.reason === "max_delta_tokens"));

    // (3) Heavy work_review: rejected review retains session; accepted review (+12.5k >= 10k) cleans up via idle pre-rotation
    await ctx.app.mutateState(l => {
      const bot = l.data.bots.find(b => b.id === "xiaocai")!;
      for (const id of ["w-rev-reject", "w-rev-accept"]) {
        l.data.works.push({
          id,
          ownerBotId: "xiaocai",
          threadId: "dm:xiaocai",
          title: id === "w-rev-accept" ? "重验收通过事项" : "退回返工事项",
          goal: "验收测试",
          criteria: ["ok"],
          scope: "",
          cwd: bot.workspace,
          state: "open",
          phase: "review",
          progress: "待验收",
          assignmentId: `asg-${id}`,
          artifactIds: [],
          reviewAttempts: 0,
          sourceMessageIds: [],
          revision: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        l.data.assignments.push({
          id: `asg-${id}`,
          workId: id,
          assignee: "self",
          brief: {
            workId: id,
            botId: "xiaocai",
            botName: "小菜",
            threadId: "dm:xiaocai",
            goal: "验收测试",
            criteria: ["ok"],
            scope: "",
            cwd: bot.workspace,
            instructions: "",
            model: "gemini-4-carbon-high",
            provider: "antigravity",
            permissions: l.data.settings.permissions,
            connectedFolders: [],
            context: "",
          },
          state: "ended",
          outcome: "completed",
          attempt: 1,
          inputIds: [],
          createdAt: Date.now(),
        });
        l.reports.push({
          id: `rep-${id}`,
          assignmentId: `asg-${id}`,
          kind: "ready",
          text: "已完成全部交付产物并通过自检",
          createdAt: Date.now(),
        });
      }
    }, true);

    // Turn 1 on sid3 establishes baseTokens=20,000; Turn 2 rejects review with +12k (should NOT rotate!)
    ctx.patchMockState({ usageSequence: [20_000, 32_000] });
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-rev-base",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "建立重验收测试基线",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "sid3 base turn completes",
    );
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-rev-reject",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "MOCK_WORK_REVIEW:reject:w-rev-reject",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 2,
      "rejected review completes",
    );
    assert.equal(
      (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId,
      sid3,
      "rejected work_review does NOT rotate away evidence",
    );

    // Next turn accepts review with +12.5k delta (on sid3, wait: maxTurns=3 would also fire at turn 3, so bump to fresh check)
    // Reset turnCount to 1 on sid3 so ONLY heavy_review (not maxTurns) can trigger!
    await ctx.app.mutateState(l => {
      if (l.cliSessions?.["dm:xiaocai"]) l.cliSessions["dm:xiaocai"].turnCount = 1;
    });
    ctx.patchMockState({ usageSequence: [32_500] });
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-rev-accept",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "MOCK_WORK_REVIEW:accept:w-rev-accept",
    });
    await eventually(
      async () => {
        const rec = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"];
        return Boolean(rec && rec.sessionId !== sid3 && rec.turnCount === 0);
      },
      "heavy accepted work_review triggers idle cleanup rotation to sid4",
    );
    const sid4 = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    assert.ok(
      rotCapture.events.some(e => e.reason === "heavy_review" && e.mode === "idle_pre_rotate"),
      "heavy_review reason recorded in agy.context.rotate telemetry",
    );

    // (4) AGENTS.md edit & Bot rename trigger systemContractHash mismatch -> pre_turn_hot rotation on SAME live process
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-c-seed",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "契约变更前正常一轮",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "turn 1 on sid4 completes",
    );

    const bot = (await ctx.app.ledger()).data.bots.find(b => b.id === "xiaocai")!;
    writeFileSync(join(bot.workspace, "AGENTS.md"), "新版人设：严苛架构师", "utf8");
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-c-agents",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "修改 AGENTS.md 后首轮",
    });
    await eventually(
      async () => {
        const rec = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"];
        return Boolean(rec && rec.sessionId !== sid4 && rec.turnCount === 1);
      },
      "AGENTS.md change triggers hot rotation to sid5",
    );
    const sid5 = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    assert.ok(
      rotCapture.events.some(e => e.reason === "contract_changed" && e.mode === "pre_turn_hot"),
      "AGENTS.md edit triggers pre_turn_hot contract_changed rotation",
    );

    // Bot rename triggers contract_changed hot rotation as well
    await ctx.app.command({
      type: "bot.upsert",
      requestId: "p3c-rename",
      bot: { id: "xiaocai", name: "小菜Pro" },
    });
    await ctx.app.command({
      type: "message.send",
      requestId: "p3c-c-rename",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "改名后首轮",
    });
    await eventually(
      async () => {
        const rec = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"];
        return Boolean(rec && rec.sessionId !== sid5 && rec.turnCount === 1);
      },
      "Bot rename triggers hot rotation to sid6",
    );
    const callAfterRename = ctx.readMockState().calls.at(-1)!;
    assert.ok(
      callAfterRename.systemPromptAppend?.includes("你的名字是小菜Pro"),
      "rotated session receives updated Bot name in systemPrompt.append",
    );
    assert.equal(
      (ctx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length,
      spawnsAfterT2,
      "entire sequence across 6 sessions ran on 1 single live ACP process (zero cold respawns)",
    );
  } finally {
    rotCapture.restore();
    await ctx.cleanup();
  }
});

test("Front Context Phase 3 (e2e): openAttentions & stop-confirm deferral guardrails, hard redline override, lastDispatchAnchor handoff, 30m stale-gap cold fresh, soft-age merge, and Worker isolation", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: {
      DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000",
      DEEPBOT_AGY_FRONT_MAX_TURNS: "2",
      DEEPBOT_AGY_FRONT_MAX_DELTA_TOKENS: "18000",
      DEEPBOT_AGY_FRONT_HARD_DELTA_TOKENS: "35000",
      DEEPBOT_AGY_FRONT_STALE_GAP_MS: "1800000",
    },
  });
  const rotCapture = captureRotateEvents();
  try {
    ctx.patchMockState({ modernCapabilities: true });

    // (1) openAttentions deferral guardrail + hard redline (+35k) override
    ctx.patchMockState({ usageSequence: [20_000, 39_000, 41_000, 56_000] });
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-a1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "提问前第一轮",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "turn 1 completes",
    );
    const sidA = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;

    // Turn 2 creates an open attention AND exceeds both maxTurns=2 & deltaTokens (+19k >= 18k), but < 35k hard limit
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-a2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "MOCK_ASK_USER 发起提问卡",
    });
    await eventually(
      async () => {
        const l = await ctx.app.ledger();
        return l.cliSessions?.["dm:xiaocai"]?.turnCount === 2 && l.data.attentions.some(a => a.state === "open");
      },
      "turn 2 creates open attention and marks rotationPending without rotating",
    );
    const recAfterAsk = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]!;
    assert.equal(recAfterAsk.sessionId, sidA, "openAttention defers idle pre-rotation");
    assert.equal(recAfterAsk.rotationPending, true, "rotationPending persisted while deferred");

    // Seed a non-auto-consumed approval attention so ordinary chat Turn 3 keeps hasOpenAttentions=true
    await ctx.app.mutateState(l => {
      l.data.attentions.push({
        id: "att-approval-guard",
        botId: "xiaocai",
        threadId: "dm:xiaocai",
        kind: "approval",
        question: "是否允许执行高危命令？",
        options: ["同意", "拒绝"],
        state: "open",
        createdAt: Date.now(),
        viewerMayAnswer: true,
      });
    });

    // Turn 3 while approval attention is still open and delta (+21k) < 35k -> STILL deferred on pre-turn & post-turn!
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-a3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "追问细节，审批提问卡仍未答复",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 3,
      "turn 3 runs on same session while attention open",
    );
    assert.equal((await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId, sidA, "pre-turn rotation deferred by openAttention");

    // Turn 4 hits +36k delta (>= 35k hard redline!) -> overrides deferral and rotates safely to sidB
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-a4",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "撞上硬红线 +36k",
    });
    await eventually(
      async () => {
        const rec = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"];
        return Boolean(rec && rec.sessionId !== sidA && rec.turnCount === 0);
      },
      "hard redline (+36k >= 35k) overrides openAttention deferral and rotates safely",
    );
    const sidB = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;

    // Close open attention + seed open work & herdr dispatch anchor for stop-confirmation and HandoffPacket tests
    await ctx.app.mutateState(l => {
      for (const a of l.data.attentions) a.state = "resolved";
      const bot = l.data.bots.find(b => b.id === "xiaocai")!;
      l.data.works.push({
        id: "work:stop-demo",
        ownerBotId: "xiaocai",
        threadId: "dm:xiaocai",
        title: "导出月报",
        goal: "导出月报",
        criteria: ["ok"],
        scope: "",
        cwd: "/tmp/proj-monthly",
        state: "open",
        phase: "running",
        progress: "处理中",
        assignmentId: "asg:stop-demo",
        herdrLaunch: { assignee: "herdr", agent: "codex", model: "gpt-5" },
        artifactIds: [],
        reviewAttempts: 0,
        sourceMessageIds: [],
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      l.data.assignments.push({
        id: "asg:stop-demo",
        workId: "work:stop-demo",
        assignee: "herdr",
        brief: {
          workId: "work:stop-demo",
          botId: "xiaocai",
          botName: "小菜",
          threadId: "dm:xiaocai",
          goal: "导出月报",
          criteria: ["ok"],
          scope: "",
          cwd: "/tmp/proj-monthly",
          instructions: "",
          model: "gpt-5",
          provider: "herdr",
          herdrAgent: "codex",
          herdrModel: "gpt-5",
          permissions: l.data.settings.permissions,
          connectedFolders: [],
          context: "",
        },
        state: "running",
        attempt: 1,
        inputIds: [],
        createdAt: Date.now() + 100,
      });
      void bot;
    });

    // (2) Two-turn stop confirmation deferral + lastDispatchAnchor preservation across rotation
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-s1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "先聊一句开启新窗",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "turn 1 on sidB completes",
    );
    // Verify HandoffPacket on sidB turn 1 carried lastDispatchAnchor
    const callSidB1 = ctx.readMockState().calls.at(-1)!;
    assert.equal(callSidB1.hasHandoffPacket, true);
    assert.ok(callSidB1.promptText?.includes('"assignee":"herdr"'), "HandoffPacket preserves lastDispatchAnchor assignee");
    assert.ok(callSidB1.promptText?.includes('"herdrAgent":"codex"'), "HandoffPacket preserves herdrAgent");
    assert.ok(callSidB1.promptText?.includes('"folder":"/tmp/proj-monthly"'), "HandoffPacket preserves dispatch folder");

    // Turn 2 asks stop confirmation AND reaches maxTurns=2 -> deferred!
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-s2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "MOCK_STOP_CONFIRM:导出月报",
    });
    await eventually(
      async () => {
        const l = await ctx.app.ledger();
        return l.cliSessions?.["dm:xiaocai"]?.turnCount === 2 && hasPendingStopConfirmation(l, "dm:xiaocai");
      },
      "stop confirmation reply persisted and detected",
    );
    assert.equal(
      (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId,
      sidB,
      "pending stop confirmation defers idle pre-rotation",
    );

    // Turn 3 user answers confirmation -> pre-turn STILL deferred so Bot handles it in sidB; after normal reply, idle pre-rotation fires!
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-s3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "算了继续执行吧",
    });
    await eventually(
      async () => {
        const rec = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"];
        return Boolean(rec && rec.sessionId !== sidB && rec.turnCount === 0);
      },
      "after stop confirmation closes, idle pre-rotation immediately rotates sidB -> sidC",
    );
    // Confirm turn 3 itself ran on sidB (did not cut window before user's confirmation reply!)
    const callS3 = ctx.readMockState().calls.find(c => c.promptText?.includes("算了继续执行吧"))!;
    assert.equal(callS3.sessionId, sidB, "confirmation reply turn ran inside the same hot window sidB");

    // (3) Cold 30-minute stale gap -> direct session/new (0 session/resume, 0 session/load on old session)
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-stale-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "冷场前第一轮",
    });
    await eventually(
      async () => (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount === 1,
      "stale test turn 1 completes",
    );
    const staleSid = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId!;
    ctx.app.agyRuntime.dropBot("dm:xiaocai");
    // Simulate 35 minutes of silence + 2 turns of prior activity
    await ctx.app.mutateState(l => {
      if (l.cliSessions?.["dm:xiaocai"]) {
        l.cliSessions["dm:xiaocai"].turnCount = 2;
        l.cliSessions["dm:xiaocai"].lastActiveAt = Date.now() - 35 * 60_000;
      }
      // Close open work so stop-confirm guard doesn't interfere
      for (const w of l.data.works) {
        w.state = "ended";
        w.phase = "done";
      }
    });
    await ctx.app.command({
      type: "message.send",
      requestId: "p3g-stale-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "35分钟冷场后重新发消息",
    });
    await eventually(
      async () => {
        const rec = (await ctx.app.ledger()).cliSessions?.["dm:xiaocai"];
        return Boolean(rec && rec.sessionId !== staleSid && rec.turnCount === 1);
      },
      "stale gap cold-starts fresh session/new directly",
    );
    const staleSessState = ctx.readMockState().sessions[staleSid];
    assert.equal(staleSessState?.resumes ?? 0, 0, "stale gap skips session/resume");
    assert.equal(staleSessState?.loads ?? 0, 0, "stale gap skips session/load");
    assert.ok(
      rotCapture.events.some(e => e.mode === "cold_fresh" && e.reason === "stale_gap"),
      "emits cold_fresh stale_gap telemetry",
    );
    const staleCall = ctx.readMockState().calls.at(-1)!;
    assert.equal(staleCall.hasHandoffPacket, true, "cold stale-gap fresh window injects HandoffPacket");

    // Verify buildFrontHandoffPacket directly reflects archived/earlier history
    const packetSnap = buildFrontHandoffPacket(await ctx.app.ledger(), "dm:xiaocai");
    assert.equal(packetSnap.hasEarlierHistory, true);
    assert.ok(packetSnap.lastDispatchAnchor?.assignee === "herdr");
  } finally {
    rotCapture.restore();
    await ctx.cleanup();
  }

  // (4) Soft process age merge + Background self Worker isolation under aggressive foreground budget
  const isoCtx = await openAgyTestApp({
    extraEnv: {
      DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000",
      DEEPBOT_AGY_FRONT_MAX_TURNS: "1",
      DEEPBOT_AGY_FRONT_MAX_DELTA_TOKENS: "1000",
      DEEPBOT_AGY_FRONT_MAX_TOTAL_TOKENS: "2000",
      DEEPBOT_AGY_FRONT_MAX_AGE_MS: "60",
    },
  });
  try {
    isoCtx.patchMockState({ modernCapabilities: true });

    // Soft process age merge: process ages past 60ms -> idle pre-rotation disposes aged slot instead of hot-rotating
    await isoCtx.app.command({
      type: "message.send",
      requestId: "p3iso-f1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "老化合并测试第一轮",
    });
    await eventually(
      async () => Boolean((await isoCtx.app.ledger()).cliSessions?.["dm:xiaocai"]?.sessionId) &&
        !isoCtx.app.agyRuntime.hasActiveFrontTurn("dm:xiaocai"),
      "front turn 1 completes",
    );
    await sleep(80);
    const spawnsBeforeAgedTurn = (isoCtx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length;
    await isoCtx.app.command({
      type: "message.send",
      requestId: "p3iso-f2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "老化合并测试第二轮",
    });
    await eventually(
      async () =>
        isoCtx.readMockState().calls.some(c => c.promptText?.includes("老化合并测试第二轮")) &&
        !isoCtx.app.agyRuntime.hasActiveFrontTurn("dm:xiaocai"),
      "front turn 2 completes with merged single fresh spawn",
    );
    assert.equal(
      (isoCtx.readMockState().spawns ?? []).filter(s => s.mode === "acp").length,
      spawnsBeforeAgedTurn + 1,
      "aged process merges process renewal + session rotation into strictly 1 fresh spawn",
    );

    // Background self Worker isolation: 3 sequential heavy (+50k tokens each) inputs keep the EXACT SAME sessionId
    const bot = (await isoCtx.app.ledger()).data.bots.find(b => b.id === "xiaocai")!;
    const ref = await isoCtx.app.agyRuntime.startWorker({
      assignmentId: "asg-worker-iso-1",
      brief: {
        workId: "w-worker-iso-1",
        botId: "xiaocai",
        botName: "小菜",
        threadId: "dm:xiaocai",
        goal: "长轨迹后台任务",
        criteria: ["全部步骤完成"],
        scope: "",
        cwd: bot.workspace,
        instructions: "",
        model: "gemini-4-carbon-high",
        provider: "antigravity",
        permissions: (await isoCtx.app.ledger()).data.settings.permissions,
        connectedFolders: [],
        context: "",
      },
      modelId: "gemini-4-carbon-high",
      extraDirectories: [],
    });
    for (let step = 1; step <= 3; step += 1) {
      await isoCtx.app.agyRuntime.sendWorker(ref, {
        inputId: `iso-step-${step}`,
        text: `WORKER_LONG_TRAJECTORY 步骤 ${step}`,
      });
      await eventually(
        () => isoCtx.app.agyRuntime.workerEvents(ref).filter(r => r.kind === "ready").length >= step,
        `worker step ${step} completes`,
      );
    }
    const workerReports = isoCtx.app.agyRuntime.workerEvents(ref).filter(r => r.kind === "ready");
    assert.equal(workerReports.length, 3);
    const workerSessionIds = new Set(
      workerReports.map(r => r.text.match(/session=([^|\]]+)/)?.[1]).filter(Boolean),
    );
    assert.equal(workerSessionIds.size, 1, "background self Worker stays on ONE continuous session across 3 heavy turns");
    const workerSid = [...workerSessionIds][0]!;
    assert.ok(
      !(isoCtx.readMockState().closedSessions ?? []).includes(workerSid),
      "background self Worker session is NEVER closed or rotated by foreground budget",
    );
  } finally {
    await isoCtx.cleanup();
  }
});

test("Front Context Phase 4 (30-turn stress benchmark): continuous 30-turn foreground dialogue + 5 heavy reviews stays strictly bounded on 1 live ACP process with >=75% reduction", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: {
      DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000",
      // Default production Phase 3 budget: 10 turns / +18k delta / 45k total / +10k heavy review
      DEEPBOT_AGY_FRONT_MAX_TURNS: "10",
      DEEPBOT_AGY_FRONT_MAX_DELTA_TOKENS: "18000",
      DEEPBOT_AGY_FRONT_MAX_TOTAL_TOKENS: "45000",
      DEEPBOT_AGY_FRONT_HEAVY_REVIEW_TOKENS: "10000",
    },
  });
  const rotCapture = captureRotateEvents();
  try {
    const BASE_TOKENS = 20_000;
    const HEAVY_REVIEW_DELTA = 18_000;
    const NORMAL_TURN_DELTA = 400;
    ctx.patchMockState({
      modernCapabilities: true,
      simulateRealisticUsage: {
        baseTokens: BASE_TOKENS,
        normalTurnDelta: NORMAL_TURN_DELTA,
        heavyReviewDelta: HEAVY_REVIEW_DELTA,
        charSlope: 0.55,
      },
    });

    // Seed 5 open works in review phase (reviewed on turns 6, 12, 18, 24, 30) + baseline memories/rules
    const reviewTurns = new Set([6, 12, 18, 24, 30]);
    await ctx.app.mutateState(l => {
      const bot = l.data.bots.find(b => b.id === "xiaocai")!;
      l.data.memories.push(
        { id: "m-s1", botId: "xiaocai", text: "偏好简洁中文汇报", sourceMessageIds: ["src-1"], revision: 1 },
        { id: "m-s2", botId: "xiaocai", text: "测试必须全绿才能提交", sourceMessageIds: ["src-2"], revision: 1 },
      );
      for (const turn of reviewTurns) {
        const workId = `w-stress-${turn}`;
        l.data.works.push({
          id: workId,
          ownerBotId: "xiaocai",
          threadId: "dm:xiaocai",
          title: `压测交付事项-${turn}`,
          goal: `完成第 ${turn} 阶段交付`,
          criteria: ["通过验收"],
          scope: "",
          cwd: bot.workspace,
          state: "open",
          phase: "review",
          progress: "待验收",
          assignmentId: `asg-stress-${turn}`,
          artifactIds: [],
          reviewAttempts: 0,
          sourceMessageIds: [],
          revision: 1,
          createdAt: Date.now() + turn,
          updatedAt: Date.now() + turn,
        });
        l.data.assignments.push({
          id: `asg-stress-${turn}`,
          workId,
          assignee: "self",
          brief: {
            workId,
            botId: "xiaocai",
            botName: "小菜",
            threadId: "dm:xiaocai",
            goal: `完成第 ${turn} 阶段交付`,
            criteria: ["通过验收"],
            scope: "",
            cwd: bot.workspace,
            instructions: "",
            model: "gemini-4-carbon-high",
            provider: "antigravity",
            permissions: l.data.settings.permissions,
            connectedFolders: [],
            context: "",
          },
          state: "ended",
          outcome: "completed",
          attempt: 1,
          inputIds: [],
          createdAt: Date.now() + turn,
        });
        l.reports.push({
          id: `rep-stress-${turn}`,
          assignmentId: `asg-stress-${turn}`,
          kind: "ready",
          text: `第 ${turn} 阶段压测交付已完成`,
          createdAt: Date.now() + turn,
        });
      }
    }, true);

    const perTurnUsed: number[] = [];
    for (let turn = 1; turn <= 30; turn += 1) {
      const callsBefore = ctx.readMockState().calls.length;
      const text = reviewTurns.has(turn)
        ? `MOCK_WORK_REVIEW:accept:w-stress-${turn}`
        : turn === 15
          ? "REMEMBER_PREF 压测中途记录一条新偏好"
          : `第 ${turn} 轮长程压测对话：继续推进当前计划并确认进度`;
      await ctx.app.command({
        type: "message.send",
        requestId: `p4-stress-${turn}`,
        botId: "xiaocai",
        threadId: "dm:xiaocai",
        text,
      });
      await eventually(
        () =>
          ctx.readMockState().calls.length === callsBefore + 1 &&
          !ctx.app.agyRuntime.hasActiveFrontTurn("dm:xiaocai"),
        `stress turn ${turn} settles (including any idle pre-rotation)`,
      );
      const call = ctx.readMockState().calls.at(-1)!;
      assert.equal(typeof call.usedTokens, "number", `turn ${turn} recorded usage_update.used`);
      perTurnUsed.push(call.usedTokens!);
    }

    const finalMock = ctx.readMockState();
    const acpSpawns = (finalMock.spawns ?? []).filter(s => s.mode === "acp").length;
    const peakUsed = Math.max(...perTurnUsed);
    const nonReviewPeak = Math.max(...perTurnUsed.filter((_, idx) => !reviewTurns.has(idx + 1)));
    const postReviewTurns = [7, 13, 19, 25].map(t => perTurnUsed[t - 1]!);
    const unboundedBaselineTurn30 =
      BASE_TOKENS + 30 * (NORMAL_TURN_DELTA + 3_000) + reviewTurns.size * HEAVY_REVIEW_DELTA;
    const steadyStateTurn29 = perTurnUsed[28]!;
    const reductionRatio = 1 - steadyStateTurn29 / unboundedBaselineTurn30;

    // 1. Single live ACP process across all 30 turns (zero process cold restarts)
    assert.equal(acpSpawns, 1, `expected 1 single live ACP process across 30 turns, got ${acpSpawns}`);
    assert.equal(ctx.app.agyRuntime.frontSlotSnapshot("dm:xiaocai")?.generation, 1);

    // 2. Context watermark strictly bounded throughout all 30 turns
    assert.ok(peakUsed <= 45_000, `peak watermark ${peakUsed} exceeded 45k redline`);
    assert.ok(nonReviewPeak <= 28_000, `non-review steady watermark ${nonReviewPeak} exceeded 28k`);
    for (const postUsed of postReviewTurns) {
      assert.ok(
        postUsed <= BASE_TOKENS + 3_500,
        `turn right after heavy review should drop back to baseline ± 3.5k, got ${postUsed}`,
      );
    }

    // 3. Steady-state reduction >= 75% vs unbounded baseline
    assert.ok(
      reductionRatio >= 0.75,
      `expected >= 75% steady-state reduction, got ${(reductionRatio * 100).toFixed(1)}% (steady=${steadyStateTurn29}, baseline=${unboundedBaselineTurn30})`,
    );

    // 4. All rotations were fast idle_pre_rotate (< 100ms) and all 5 reviews delivered
    assert.ok(rotCapture.events.length >= 5, `expected >= 5 rotations across 30 turns + 5 heavy reviews, got ${rotCapture.events.length}`);
    for (const ev of rotCapture.events) {
      assert.equal(ev.mode, "idle_pre_rotate", "all rotations executed silently between turns (0ms user wait)");
      assert.ok(ev.durationMs < 100, `hot rotation took ${ev.durationMs}ms (must be < 100ms)`);
    }
    const finalLedger = await ctx.app.ledger();
    for (const turn of reviewTurns) {
      const w = finalLedger.data.works.find(item => item.id === `w-stress-${turn}`);
      assert.equal(w?.outcome, "done", `stress review work w-stress-${turn} delivered cleanly`);
    }
  } finally {
    rotCapture.restore();
    await ctx.cleanup();
  }
});

test("ensureFrontGuardHook installs role-scoped PreToolUse guard idempotently and preserves user hooks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-front-guard-"));
  try {
    const agentsDir = join(dir, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    const hooksPath = join(agentsDir, "hooks.json");
    writeFileSync(
      hooksPath,
      JSON.stringify({ "user-custom-hook": { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } }, null, 2),
      "utf8",
    );

    assert.equal(ensureFrontGuardHook(dir), true);
    assert.equal(ensureFrontGuardHook(dir), false, "second call should be a no-op");

    const parsed = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, any>;
    assert.ok(parsed["user-custom-hook"], "unrelated user hook preserved");
    const guard = parsed[FRONT_GUARD_HOOK_NAME];
    assert.ok(guard?.PreToolUse?.[0], "deepbot-front-guard PreToolUse hook written");
    const matcher = new RegExp(guard.PreToolUse[0].matcher);
    for (const tool of FRONT_FORBIDDEN_BUILTIN_TOOLS) {
      assert.equal(matcher.test(tool), true, `matcher must match forbidden builtin ${tool}`);
    }
    assert.equal(matcher.test("mcp_deepbot_read_file"), false, "must not match DeepBot MCP tools");
    assert.equal(matcher.test("search_web"), false, "must not match search_web");

    const cmd: string = guard.PreToolUse[0].hooks[0].command;
    const frontOut = execSync(cmd, { encoding: "utf8", env: { ...process.env, DEEPBOT_AGY_ROLE: "front" } }).trim();
    assert.equal(JSON.parse(frontOut).decision, "deny");

    const workerOut = execSync(cmd, { encoding: "utf8", env: { ...process.env, DEEPBOT_AGY_ROLE: "worker" } }).trim();
    assert.equal(workerOut, "", "worker role must not be denied");

    // Corrupted hooks.json must not be overwritten destructively
    writeFileSync(hooksPath, "{not-valid-json", "utf8");
    assert.equal(ensureFrontGuardHook(dir), false);
    assert.equal(readFileSync(hooksPath, "utf8"), "{not-valid-json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("foreground AGY session injects DEEPBOT_AGY_ROLE=front, writes guard hook, and rejects native read/run tools", async () => {
  const ctx = await openAgyTestApp();
  try {
    await ctx.app.command({
      type: "message.send",
      requestId: "req-front-guard-check",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "TRY_FRONT_NATIVE_TOOLS",
    });
    await eventually(async () => {
      const l = await ctx.app.ledger();
      return l.data.messages.some(m => m.author.kind === "bot" && m.text.includes("role=front"));
    }, "foreground native tool gate response");
    const l = await ctx.app.ledger();
    const reply = l.data.messages.findLast(m => m.author.kind === "bot")?.text ?? "";
    assert.equal(reply, "role=front read=false cmd=false mcp=true web=true");
    const bot = l.data.bots.find(b => b.id === "xiaocai")!;
    const hooksPath = join(bot.workspace, ".agents", "hooks.json");
    assert.equal(existsSync(hooksPath), true, "workspace .agents/hooks.json created for front session");
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    assert.ok(hooks[FRONT_GUARD_HOOK_NAME], "deepbot-front-guard installed in bot workspace");
  } finally {
    await ctx.cleanup();
  }
});

test("foreground AGY turn suppresses false tool error after pass failure/retry and preserves real unconfirmed tool failure fallback", async () => {
  const ctx = await openAgyTestApp();
  try {
    // 1. say succeeds, pass fails once then retries with extra field + null optional -> no false fallback bubble
    await ctx.app.command({
      type: "message.send",
      requestId: "req-agy-pass-retry",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "MOCK_PASS_EXTRA_AND_RETRY",
    });
    await eventually(async () => {
      const l = await ctx.app.ledger();
      return !l.data.typing["dm:xiaocai"] && l.data.messages.some(m => m.author.kind === "bot" && m.text === "已收到并处理完成");
    }, "say delivery after pass retry");
    const afterPassRetry = await ctx.app.ledger();
    const botMsgs1 = afterPassRetry.data.messages.filter(m => m.threadId === "dm:xiaocai" && m.author.kind === "bot");
    assert.deepEqual(
      botMsgs1.map(m => m.text),
      ["已收到并处理完成"],
      "pass failure + retry must never append '工具调用失败，未能确认结果。'",
    );

    // 2. say succeeds + memory_set fails + repeated finalText (alreadySaidSame) -> memory_set error still reported
    await ctx.app.command({
      type: "message.send",
      requestId: "req-agy-repeat-with-error",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "MOCK_SAY_REPEAT_WITH_TOOL_ERROR",
    });
    await eventually(async () => {
      const l = await ctx.app.ledger();
      return !l.data.typing["dm:xiaocai"] && l.data.messages.some(m => m.author.kind === "bot" && m.text.includes("保存记忆失败"));
    }, "fallback for memory_set failure when finalText repeats say");
    const afterRepeatErr = await ctx.app.ledger();
    const botMsgs2 = afterRepeatErr.data.messages.filter(m => m.threadId === "dm:xiaocai" && m.author.kind === "bot");
    assert.equal(
      botMsgs2.filter(m => m.text === "好的，我来记下").length,
      1,
      "repeated finalText must stay deduplicated",
    );
    assert.ok(
      botMsgs2.some(m => m.text.includes("保存记忆失败")),
      "genuine memory_set failure must still be surfaced as fallback",
    );

    // 3. read_file fails + pass({}) ends turn -> genuine lookup failure still reported
    await ctx.app.command({
      type: "message.send",
      requestId: "req-agy-lookup-error",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "MOCK_UNCONFIRMED_LOOKUP_ERROR_THEN_PASS",
    });
    await eventually(async () => {
      const l = await ctx.app.ledger();
      return !l.data.typing["dm:xiaocai"] && l.data.messages.some(m => m.author.kind === "bot" && m.text === "读取文件失败，未能确认结果。");
    }, "fallback for unconfirmed read_file failure");
  } finally {
    await ctx.cleanup();
  }
});

test("foreground AGY chat keeps just the work receipt after a failed file lookup and pass", async () => {
  const ctx = await openAgyTestApp();
  try {
    await ctx.app.command({
      type: "message.send",
      requestId: "read-before-start",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "先检查核验记录，再安排后台整理报告。",
    });
    await eventually(
      async () => ((await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount ?? 0) >= 1,
      "foreground pass and receipt processing complete",
    );
    const { data } = await ctx.app.ledger();
    const work = data.works.find(w => w.title === "整理核验报告");
    assert.ok(work);
    const replies = data.messages.filter(m => m.threadId === "dm:xiaocai" && m.author.kind === "bot");
    assert.deepEqual(replies.map(m => m.text), ["已安排后台整理报告，完成后告诉你。"]);
    assert.equal(replies[0]?.workId, work.id);
  } finally {
    await ctx.cleanup();
  }
});

test("foreground AGY injects workspace AGENTS.md explicitly, mounts no project folders, and streams BOT.md / missing BOT.md via state slices", async () => {
  const ctx = await openAgyTestApp({
    extraEnv: { DEEPBOT_AGY_WARM_DEBOUNCE_MS: "5000" },
  });
  const projA = await mkdtemp(join(tmpdir(), "deepbot-agy-proja-"));
  const projB = await mkdtemp(join(tmpdir(), "deepbot-agy-projb-"));
  try {
    ctx.patchMockState({ modernCapabilities: true });
    const bot0 = (await ctx.app.ledger()).data.bots.find(b => b.id === "xiaocai")!;
    writeFileSync(join(bot0.workspace, "AGENTS.md"), "反重力人设口令_AGY_PERSONA_1", "utf8");
    writeFileSync(join(projA, "BOT.md"), "项目A简介_AGY_BOT_MD", "utf8");
    writeFileSync(join(projA, "AGENTS.md"), "项目A执行规范_AGY_SECRET_A", "utf8");
    writeFileSync(join(projB, "AGENTS.md"), "项目B执行规范_AGY_SECRET_B", "utf8");
    await ctx.app.setFolder("xiaocai", projA, true);
    await ctx.app.setFolder("xiaocai", projB, true);

    await ctx.app.command({
      type: "message.send",
      requestId: "agy-ctx-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第一轮核对前台上下文",
    });
    await eventually(
      async () => ((await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount ?? 0) === 1,
      "agy turn 1 completes",
    );
    const mock1 = ctx.readMockState();
    const call1 = mock1.calls.at(-1)!;
    const sess1 = mock1.sessions?.[call1.sessionId] as { additionalDirectories?: string[] } | undefined;
    assert.deepEqual(sess1?.additionalDirectories ?? [], [], "agy foreground never mounts associated project folders in additionalDirectories");
    assert.ok(call1.systemPromptAppend?.includes("反重力人设口令_AGY_PERSONA_1"), "agy frontSystemContract explicitly injects workspace AGENTS.md");
    assert.ok(call1.promptText?.includes("项目A简介_AGY_BOT_MD"), "agy baseline includes projA/BOT.md");
    assert.ok(call1.promptText?.includes(projB) && call1.promptText?.includes("缺少 BOT.md"), "agy baseline flags missing BOT.md for projB");
    assert.ok(!call1.promptText?.includes("AGY_SECRET_A") && !call1.promptText?.includes("AGY_SECRET_B"), "agy foreground never loads project AGENTS.md");

    // Turn 2: unchanged BOT.md -> 0-byte projectBriefs delta
    await ctx.app.command({
      type: "message.send",
      requestId: "agy-ctx-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第二轮未变更",
    });
    await eventually(
      async () => ((await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount ?? 0) === 2,
      "agy turn 2 completes",
    );
    const call2 = ctx.readMockState().calls.at(-1)!;
    assert.ok(!call2.promptText?.includes("关联项目简介"), "unchanged projectBriefs emits no delta");

    // Turn 3: create projB/BOT.md -> emits incremental update with new BOT.md and clears missing notice
    writeFileSync(join(projB, "BOT.md"), "项目B新简介_AGY_BOT_MD_B", "utf8");
    await ctx.app.command({
      type: "message.send",
      requestId: "agy-ctx-3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "第三轮新增项目B简介",
    });
    await eventually(
      async () => ((await ctx.app.ledger()).cliSessions?.["dm:xiaocai"]?.turnCount ?? 0) === 3,
      "agy turn 3 completes",
    );
    const call3 = ctx.readMockState().calls.at(-1)!;
    assert.ok(call3.promptText?.includes("[Bot 状态更新]"), "new BOT.md triggers state delta update");
    assert.ok(call3.promptText?.includes("项目B新简介_AGY_BOT_MD_B"), "delta carries newly created projB/BOT.md");
    assert.ok(!call3.promptText?.includes("缺少 BOT.md"), "missing notice disappears after projB/BOT.md is added");
  } finally {
    await ctx.cleanup();
    await rm(projA, { recursive: true, force: true });
    await rm(projB, { recursive: true, force: true });
  }
});
