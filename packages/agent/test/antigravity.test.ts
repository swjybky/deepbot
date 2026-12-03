import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { AgentMessage } from "../src/protocol.ts";
import { executeWorkSend } from "../src/bot/tools.ts";
import { classifyAgyFailureKind, listAgyModels, parseAdvertisedAgyModels } from "../src/runtime/agy-cli.ts";
import { AgyAcpSession, AgyRpcError } from "../src/runtime/agy-runtime.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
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
} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-agy-test-"));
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
      sessions: Record<string, { cwd: string; model: string; loads: number; prompts: number }>;
      calls: {
        sessionId: string;
        cwd: string;
        model: string;
        agentsText: string;
        hasMcp: boolean;
        hasFrontContract?: boolean;
        hasRecentContext?: boolean;
        hasWorkerContract?: boolean;
        promptSnippet: string;
      }[];
      spawns?: { mode: string; pid: number; at: number }[];
      setModelCalls?: { sessionId: string; modelId: string; at: number }[];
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
