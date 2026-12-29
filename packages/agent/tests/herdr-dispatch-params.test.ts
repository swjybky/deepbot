import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Message as ModelMessage, Model, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { buildFrontStateSlices } from "../src/bot/tools.ts";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import {
  DEFAULT_HERDR_AGENTS,
  mergeHerdrDiscoveredCatalogs,
  normalizeHerdrAgentModelCatalog,
  resolveLaunch,
  type HerdrConfig,
  type HerdrDiscoveredAgentCatalog,
} from "../src/connectors/herdr-agents.ts";
import { withAddDirsForHerdr } from "../src/connectors/herdr-bridge-client.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { decodeHostMessage, isAgentMessage } from "../src/wire.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function eventually(check: () => unknown | Promise<unknown>, label: string, timeout = 5000) {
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

function quietModels() {
  const model: Model<Api> = {
    id: "test-model",
    name: "Test model",
    api: "test",
    provider: "test",
    baseUrl: "http://test.invalid",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = (_model: Model<Api>, _context: TranscriptContext, _options?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    const result: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(() => {
      events.push({ type: "start", partial: result });
      events.push({ type: "done", reason: "stop", message: result });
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
  return models;
}

const AGY_RAW_MODELS = [
  { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)" },
  { id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" },
  { id: "gemini-4-neon-low", label: "Gemini Neon (Low)" },
  { id: "gemini-4-carbon-medium", label: "Gemini Carbon (Medium)" },
  { id: "gemini-4-carbon-high", label: "Gemini Carbon (High)" },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
];

test("normalizeHerdrAgentModelCatalog groups Antigravity effort variants, validates combinations, and builds CLI argv across agents", () => {
  const agyCatalog = normalizeHerdrAgentModelCatalog("agy", AGY_RAW_MODELS);
  const neon = agyCatalog.find((m) => m.id === "gemini-4-neon");
  assert.deepEqual(neon, {
    id: "gemini-4-neon",
    label: "Gemini Neon",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
  });
  const orchestrator = agyCatalog.find((m) => m.id === "gemini-pro-orchestrator-neon");
  assert.deepEqual(orchestrator, {
    id: "gemini-pro-orchestrator-neon",
    label: "Orchestrator (Neon)",
    efforts: [],
  });

  const baseConfig: HerdrConfig = {
    hc: process.execPath,
    app: "/nonexistent/herdr-app",
    controlExisting: false,
    agents: DEFAULT_HERDR_AGENTS.map((a) => ({ ...a, installed: true })),
  };
  const catalogs = new Map<string, HerdrDiscoveredAgentCatalog>([
    ["agy", { models: AGY_RAW_MODELS, efforts: ["none", "low", "medium", "high", "xhigh", "max"], defaultModel: "gemini-4-neon-high", supportsModel: true, supportsThinkingLevel: true }],
    ["codex", { models: [{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", efforts: ["low", "medium", "high", "xhigh"] }], efforts: ["low", "medium", "high", "xhigh"], supportsModel: true, supportsThinkingLevel: true }],
    ["pi", { models: [{ id: "openai-codex/gpt-6-sol", label: "gpt-6-sol", efforts: ["off", "low", "medium", "high"] }, { id: "deepseek/no-think", efforts: [] }], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"], supportsModel: true, supportsThinkingLevel: true }],
    ["grok", { models: [{ id: "grok-4.7-build-fast", efforts: ["low", "medium", "high"] }], efforts: ["low", "medium", "high", "xhigh"], supportsModel: true, supportsThinkingLevel: true }],
    ["opencode", { models: [], efforts: [], supportsModel: false, supportsThinkingLevel: false }],
  ]);
  const config = mergeHerdrDiscoveredCatalogs(baseConfig, catalogs);

  // Antigravity: Gemini 4 Neon (human name or base id) + High -> --model gemini-4-neon --effort high + pinned queue setting
  const agyNamed = resolveLaunch(config, "agy", "Gemini 4 Neon", false, undefined, false, undefined, "High");
  assert.equal(agyNamed.model, "gemini-4-neon");
  assert.equal(agyNamed.thinkingLevel, "high");
  assert.deepEqual(agyNamed.argv, ["agy", "--settings", '{"queuedMessages":"queue"}', "--model", "gemini-4-neon", "--effort", "high"]);

  // Antigravity: variant ID without explicit thinkingLevel splits cleanly into base model + effort
  const agyVariant = resolveLaunch(config, "agy", "gemini-4-neon-xhigh");
  assert.equal(agyVariant.model, "gemini-4-neon");
  assert.equal(agyVariant.thinkingLevel, "xhigh");
  assert.deepEqual(agyVariant.argv, ["agy", "--settings", '{"queuedMessages":"queue"}', "--model", "gemini-4-neon", "--effort", "xhigh"]);

  // Antigravity: conflicting variant suffix vs explicit thinkingLevel rejects with clear message
  assert.throws(
    () => resolveLaunch(config, "agy", "gemini-4-neon-high", false, undefined, false, undefined, "low"),
    /冲突/,
  );

  // Antigravity: unsupported effort for gemini-4-neon (max) rejects with available options
  assert.throws(
    () => resolveLaunch(config, "agy", "gemini-4-neon", false, undefined, false, undefined, "max"),
    /不支持思考等级.*low、medium、high、xhigh/,
  );

  // Antigravity: model without effort support rejects thinkingLevel
  assert.throws(
    () => resolveLaunch(config, "agy", "gemini-pro-orchestrator-neon", false, undefined, false, undefined, "high"),
    /不支持指定思考等级/,
  );

  // Codex: -c model_reasoning_effort=<level>
  const codexLaunch = resolveLaunch(config, "codex", "gpt-5.3-codex", false, undefined, false, undefined, "xhigh");
  assert.deepEqual(codexLaunch.argv, [
    "codex", "--no-daemon", "-c", "check_for_update_on_startup=false",
    "--model", "gpt-5.3-codex", "-c", "model_reasoning_effort=xhigh",
  ]);
  assert.throws(
    () => resolveLaunch(config, "codex", "gpt-5.3-codex", false, undefined, false, undefined, "max"),
    /不支持思考等级/,
  );

  // Pi: --thinking <level>, and rejects thinking on non-reasoning model
  const piLaunch = resolveLaunch(config, "pi", "openai-codex/gpt-6-sol", false, undefined, false, undefined, "high");
  assert.deepEqual(piLaunch.argv, ["pi", "--model", "openai-codex/gpt-6-sol", "--thinking", "high"]);
  assert.throws(
    () => resolveLaunch(config, "pi", "deepseek/no-think", false, undefined, false, undefined, "low"),
    /不支持指定思考等级/,
  );

  // Grok: --reasoning-effort <level> + --add-dir support
  const grokLaunch = resolveLaunch(config, "grok", "grok-4.7-build-fast", false, undefined, false, undefined, "high");
  assert.deepEqual(grokLaunch.argv, ["grok", "--model", "grok-4.7-build-fast", "--reasoning-effort", "high"]);
  const grokWithDirs = withAddDirsForHerdr("grok", grokLaunch.argv, ["/tmp/extra-repo"]);
  assert.equal(grokWithDirs.appliedViaFlag, true);
  assert.deepEqual(grokWithDirs.argv, ["grok", "--model", "grok-4.7-build-fast", "--reasoning-effort", "high", "--add-dir", "/tmp/extra-repo"]);

  // OpenCode TUI: rejects launch model/thinkingLevel with actionable guidance
  assert.throws(
    () => resolveLaunch(config, "opencode", "google/gemini-3"),
    /OpenCode Dev/,
  );
  assert.throws(
    () => resolveLaunch(config, "opencode", undefined, false, undefined, false, undefined, "high"),
    /OpenCode Dev/,
  );

  // Unspecified model/thinkingLevel does NOT inject discovered defaultModel into CLI argv
  const agyDefault = resolveLaunch(config, "agy");
  assert.equal(agyDefault.model, undefined);
  assert.equal(agyDefault.thinkingLevel, undefined);
  assert.deepEqual(agyDefault.argv, ["agy", "--settings", '{"queuedMessages":"queue"}']);
});

test("Herdr bridge discovery populates Antigravity models/efforts in dispatcher status and propagates full rule/work_start/work_reassign/herdr_agent_start params", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-params-"));
  const repoDir = await realpath(await mkdtemp(join(tmpdir(), "deepbot-herdr-params-repo-")));
  const extraDir = await realpath(await mkdtemp(join(tmpdir(), "deepbot-herdr-params-extra-")));
  const wtDir = join(repoDir, ".wt-demo");
  await mkdir(wtDir, { recursive: true });

  const token = "params-bridge-token-999";
  let agyFastHits = 0;
  let agyFullHits = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end("{}");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const sendJson = (payload: unknown) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(payload));
    };

    if (req.method === "GET" && url.pathname === "/api/herdr/models") {
      const agent = url.searchParams.get("agent");
      const fast = url.searchParams.get("fast") === "1";
      if (agent === "agy") {
        if (fast && agyFullHits === 0) {
          agyFastHits += 1;
          return sendJson({
            models: [],
            efforts: ["low", "medium", "high", "xhigh", "max"],
            launch: { model: ["--model", "{model}"], effort: ["--effort", "{effort}"] },
            current: { model: "gemini-4-neon-high", effort: "high" },
            loading: true,
          });
        }
        agyFullHits += 1;
        return sendJson({
          models: AGY_RAW_MODELS,
          efforts: ["low", "medium", "high", "xhigh", "max"],
          launch: { model: ["--model", "{model}"], effort: ["--effort", "{effort}"] },
          current: { model: "gemini-4-neon-high", effort: "high" },
        });
      }
      if (agent === "claude") {
        return sendJson({
          models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }],
          efforts: ["low", "medium", "high", "xhigh", "max"],
          launch: { model: ["--model", "{model}"], effort: ["--effort", "{effort}"] },
        });
      }
      return sendJson({ models: [], efforts: [] });
    }

    if (req.method === "GET" && url.pathname === "/api/herdr/snapshot") {
      return sendJson({
        online: true,
        snapshot: {
          workspaces: [
            { workspace_id: "hc:sp-main", label: "主项目空间", folder: repoDir, extra_dirs: [extraDir] },
          ],
          tabs: [],
          panes: [],
        },
      });
    }

    if (req.method === "POST" && url.pathname === "/api/herdr/rpc") {
      if (body.method === "tab.create") {
        return sendJson({
          result: {
            root_pane: { pane_id: "hc:t-wt-shell" },
            worktree: { path: wtDir, branch: "herdr/agy-wt" },
          },
        });
      }
      return sendJson({ result: {} });
    }

    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const hcCalls: string[][] = [];
  let termSeq = 30;
  const fakeRun = async (_bin: string, args: string[]) => {
    hcCalls.push(args);
    if (args[0] === "server" && args[1] === "status") return { code: 0, stdout: JSON.stringify({ running: true }), stderr: "" };
    if (args[0] === "machine" && args[1] === "ls") return { code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" };
    if (args[0] === "run") return { code: 0, stdout: JSON.stringify({ address: `t${termSeq++}` }), stderr: "" };
    if (args[0] === "wait") return { code: 0, stdout: JSON.stringify({ state: "live", status: "idle" }), stderr: "" };
    if (args[0] === "get") {
      const target = args.at(-1)!;
      return { code: 0, stdout: JSON.stringify({ address: target, state: "live", status: { state: "idle", app: "antigravity" }, turn: 0, labels: { "deepbot.started": "1" } }), stderr: "" };
    }
    if (args[0] === "send" || args[0] === "kill") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    if (args[0] === "rm") return { code: 0, stdout: JSON.stringify({ removed: args.at(-1) }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  };

  const herdr = new HerdrConnector({
    dataDir,
    internalOnly: true,
    bridge: { url: `http://127.0.0.1:${port}`, token },
    config: {
      hc: process.execPath,
      app: "/nonexistent/herdr-app",
      controlExisting: false,
      agents: DEFAULT_HERDR_AGENTS.map((a) => ({ ...a, installed: true })),
    },
    run: fakeRun,
    observeMs: 0,
    bootMs: 2_000,
  });

  const app = new DeepBotApp({
    dataDir,
    storage: new MemoryStorage(),
    models: quietModels(),
    provider: "test",
    modelId: "test-model",
    connectors: [herdr],
    debounceMs: 600_000,
    tickMs: 25,
  });

  await app.start();
  try {
    // Cold-cache fast=1 triggered background full refresh and auto-synced snapshot with populated agy models/efforts.
    await eventually(async () => {
      const snap = await app.ledgerSnapshot();
      const status = snap.data.connectors.find((c) => c.id === "herdr");
      const agy = status?.herdr?.agents.find((a) => a.id === "agy");
      return Boolean(agy?.models.includes("gemini-4-neon") && agy.modelCatalog?.length);
    }, "background refresh populates agy modelCatalog in connector snapshot");
    assert.ok(agyFastHits >= 1, "initial fast=1 probe ran");
    assert.ok(agyFullHits >= 1, "background full refresh ran");

    // Wire validation accepts enriched snapshot and rule.upsert with herdrThinkingLevel.
    const snap = await app.ledgerSnapshot();
    assert.equal(isAgentMessage({ type: "snapshot", seq: 1, snapshot: snap.data }), true);
    const decodedRuleCmd = decodeHostMessage({
      type: "rule.upsert",
      requestId: "req-rule-agy",
      rule: {
        id: "r-agy",
        botId: "xiaocai",
        name: "反重力规则",
        match: { keywords: ["重构"] },
        assignee: "herdr",
        herdrAgent: "agy",
        herdrModel: "Gemini 4 Neon",
        herdrThinkingLevel: "High",
        herdrSpace: "hc:sp-main",
        herdrWorktree: true,
        askFirst: false,
        enabled: true,
        confirmed: true,
      },
    });
    assert.equal(decodedRuleCmd.type, "rule.upsert");

    // Front dispatcher slice exposes real agy models + per-model efforts (no longer empty).
    const bot = snap.data.bots.find((b) => b.id === "xiaocai")!;
    const slices = buildFrontStateSlices(app, snap, bot);
    const dispatchersText = slices.find((s) => s.key === "dispatchers")!.content;
    const dispatchers = JSON.parse(dispatchersText) as Array<{ id: string; herdrAgents?: Array<{ id: string; models: unknown[]; supportsModel?: boolean; supportsThinkingLevel?: boolean }> }>;
    const herdrDisp = dispatchers.find((d) => d.id === "herdr");
    const agyEntry = herdrDisp?.herdrAgents?.find((a) => a.id === "agy");
    assert.ok(agyEntry && agyEntry.models.length > 0, "agy models should be populated in front state");
    assert.deepEqual(
      (agyEntry.models as Array<{ id: string; efforts?: string[] }>).find((m) => m.id === "gemini-4-neon")?.efforts,
      ["low", "medium", "high", "xhigh"],
    );
    const opencodeEntry = herdrDisp?.herdrAgents?.find((a) => a.id === "opencode");
    assert.equal(opencodeEntry?.supportsModel, false);
    assert.equal(opencodeEntry?.supportsThinkingLevel, false);

    // Invalid rule combination is rejected clearly.
    await assert.rejects(
      () =>
        app.command({
          type: "rule.upsert",
          requestId: "req-rule-invalid",
          rule: {
            id: "r-bad",
            botId: "xiaocai",
            name: "非法思考等级",
            match: { keywords: ["测试"] },
            assignee: "herdr",
            herdrAgent: "agy",
            herdrModel: "gemini-pro-orchestrator-neon",
            herdrThinkingLevel: "high",
            askFirst: false,
            enabled: true,
            confirmed: true,
          },
        }),
      /不支持指定思考等级/,
    );

    // Save valid Herdr rule and verify normalization (Gemini 4 Neon -> gemini-4-neon, High -> high).
    await app.command({
      type: "rule.upsert",
      requestId: "req-rule-valid",
      rule: {
        id: "r-agy",
        botId: "xiaocai",
        name: "反重力开发",
        match: { keywords: ["重构"] },
        assignee: "herdr",
        herdrAgent: "agy",
        herdrModel: "Gemini 4 Neon",
        herdrThinkingLevel: "High",
        herdrSpace: "hc:sp-main",
        herdrWorktree: true,
        askFirst: false,
        enabled: true,
        confirmed: true,
      },
    });
    const savedRule = (await app.ledgerSnapshot()).data.rules.find((r) => r.id === "r-agy")!;
    assert.equal(savedRule.herdrAgent, "agy");
    assert.equal(savedRule.herdrModel, "gemini-4-neon");
    assert.equal(savedRule.herdrThinkingLevel, "high");
    assert.equal(savedRule.herdrSpace, "hc:sp-main");
    assert.equal(savedRule.herdrWorktree, true);

    // work_start matching the rule inherits agent, model, thinkingLevel, space, worktree and passes CLI flags to hc run.
    const work = await app.createWork("xiaocai", {
      title: "重构派活链路",
      goal: "重构 Herdr 参数透传",
    }, "work-agy-rule");
    assert.equal(work.herdrLaunch?.agent, "agy");
    assert.equal(work.herdrLaunch?.model, "gemini-4-neon");
    assert.equal(work.herdrLaunch?.thinkingLevel, "high");
    assert.equal(work.herdrLaunch?.space, "hc:sp-main");
    assert.equal(work.herdrLaunch?.worktree, true);

    const assignment = (await app.ledgerSnapshot()).data.assignments.find((a) => a.workId === work.id)!;
    assert.equal(assignment.brief.herdrAgent, "agy");
    assert.equal(assignment.brief.herdrModel, "gemini-4-neon");
    assert.equal(assignment.brief.herdrThinkingLevel, "high");
    assert.equal(assignment.brief.herdrSpace, "hc:sp-main");
    assert.equal(assignment.brief.herdrWorktree, true);

    await herdr.dispatch.start({ assignmentId: assignment.id, brief: assignment.brief });
    const runCall = hcCalls.find((args) => args[0] === "run");
    assert.ok(runCall, "expected hc run call");
    assert.ok(runCall.includes("--keep"), `expected --keep in ${JSON.stringify(runCall)}`);
    assert.equal(runCall.includes("--"), false, `expected shell-only hc run: ${JSON.stringify(runCall)}`);
    assert.equal(runCall[runCall.indexOf("--cwd") + 1], wtDir);
    const launchSend = hcCalls.find((args) => args[0] === "send" && args.at(-2) === "t30");
    assert.ok(launchSend, "expected shell launch send call");
    const launchedCmd = launchSend.at(-1) ?? "";
    assert.ok(launchedCmd.includes("--model gemini-4-neon"), `expected --model gemini-4-neon in ${launchedCmd}`);
    assert.ok(launchedCmd.includes("--effort high"), `expected --effort high in ${launchedCmd}`);
    assert.ok(launchedCmd.includes("--add-dir"), `expected --add-dir in ${launchedCmd}`);
    assert.ok(launchedCmd.includes(extraDir), `expected ${extraDir} in ${launchedCmd}`);

    // work_reassign preserves thinkingLevel when keeping same agent/model, and updates when explicitly changed.
    await app.mutateState(async (l, tx) => {
      await app.reassign(l, tx, work.id, "herdr", "reassign-keep", undefined, { herdrThinkingLevel: "xhigh" });
    });
    const afterReassign = (await app.ledgerSnapshot()).data.works.find((w) => w.id === work.id)!;
    assert.equal(afterReassign.herdrLaunch?.agent, "agy");
    assert.equal(afterReassign.herdrLaunch?.model, "gemini-4-neon");
    assert.equal(afterReassign.herdrLaunch?.thinkingLevel, "xhigh");

    // Switching model without specifying thinkingLevel drops incompatible old thinkingLevel.
    await app.mutateState(async (l, tx) => {
      await app.reassign(l, tx, work.id, "herdr", "reassign-orch", undefined, { herdrModel: "gemini-pro-orchestrator-neon" });
    });
    const afterOrch = (await app.ledgerSnapshot()).data.works.find((w) => w.id === work.id)!;
    assert.equal(afterOrch.herdrLaunch?.model, "gemini-pro-orchestrator-neon");
    assert.equal(afterOrch.herdrLaunch?.thinkingLevel, undefined);

    // herdr_agent_start MCP tool supports thinkingLevel and worktree.
    const started = await herdr.callTool("herdr_agent_start", {
      agent: "agy",
      model: "gemini-4-neon",
      thinkingLevel: "medium",
      space: "hc:sp-main",
      worktree: true,
    }) as Record<string, unknown>;
    assert.equal(started.agent, "agy");
    assert.equal(started.model, "gemini-4-neon");
    assert.equal(started.thinkingLevel, "medium");
    assert.equal(started.worktreeBranch, "herdr/agy-wt");
    assert.ok(Array.isArray(started.argv) && started.argv.includes("--effort") && started.argv.includes("medium"));

    // Switching rule away from Herdr clears all Herdr-specific fields including herdrThinkingLevel.
    await app.command({
      type: "rule.upsert",
      requestId: "req-rule-to-self",
      rule: { ...savedRule, assignee: "self" },
    });
    const clearedRule = (await app.ledgerSnapshot()).data.rules.find((r) => r.id === "r-agy")!;
    assert.equal(clearedRule.herdrAgent, undefined);
    assert.equal(clearedRule.herdrModel, undefined);
    assert.equal(clearedRule.herdrThinkingLevel, undefined);
    assert.equal(clearedRule.herdrSpace, undefined);
    assert.equal(clearedRule.herdrWorktree, undefined);
  } finally {
    await app.close();
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    await rm(dataDir, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
    await rm(extraDir, { recursive: true, force: true });
  }
});
