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
      calls: { sessionId: string; cwd: string; model: string; agentsText: string; hasMcp: boolean; promptSnippet: string }[];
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
