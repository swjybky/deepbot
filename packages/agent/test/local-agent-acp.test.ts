import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AgyRpcError,
  parseAcpConfigOptions,
  parseAdvertisedAgyModels,
  splitAcpModelSelection,
} from "../src/runtime/agy-cli.ts";
import { AgyAcpSession } from "../src/runtime/agy-acp-session.ts";
import { LocalAgentRegistry } from "../src/runtime/local-agents.ts";

test("parseAdvertisedAgyModels parses Claude ACP v1 configOptions and Codex bracketed models without affecting Antigravity", () => {
  // 1. Claude Code ACP v1: only configOptions (model + effort/thought_level), no result.models
  const claudeResult = {
    sessionId: "claude-s1",
    configOptions: [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "opus", name: "Opus" },
          { value: "fable", name: "Fable" },
          { value: "sonnet", name: "Sonnet" },
          { value: "haiku", name: "Haiku" },
        ],
      },
      {
        id: "effort",
        category: "thought_level",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra High" },
          { value: "max", name: "Max" },
        ],
      },
    ],
  };
  const claudeParsed = parseAdvertisedAgyModels(claudeResult);
  assert.equal(claudeParsed.currentModel, "default");
  assert(claudeParsed.models?.includes("opus"));
  assert(claudeParsed.models?.includes("opus[high]"));
  assert(claudeParsed.models?.includes("opus[max]"));
  assert(claudeParsed.models?.includes("fable[xhigh]"));
  assert(claudeParsed.models?.includes("sonnet[low]"));
  assert(claudeParsed.models?.includes("haiku[medium]"));
  assert(claudeParsed.models?.includes("default[high]"));

  const claudeMeta = parseAcpConfigOptions(claudeResult);
  assert.equal(claudeMeta?.modelConfigId, "model");
  assert.equal(claudeMeta?.thoughtConfigId, "effort");
  assert.deepEqual(claudeMeta?.modelValues, ["default", "opus", "fable", "sonnet", "haiku"]);

  // 2. Codex ACP: result.models with bracketed efforts and slashes + configOptions
  const codexResult = {
    sessionId: "codex-s1",
    models: {
      currentModelId: "gpt-5.4[high]",
      availableModels: [
        { modelId: "gpt-5.4[low]" },
        { modelId: "gpt-5.4[medium]" },
        { modelId: "gpt-5.4[high]" },
        { modelId: "gpt-5.4[xhigh]" },
        { modelId: "openai/gpt-5.3-codex[medium]" },
        { modelId: "openai/gpt-5.3-codex[high]" },
      ],
    },
    configOptions: [
      {
        id: "model",
        category: "model",
        currentValue: "gpt-5.4",
        options: [
          { group: "openai", name: "OpenAI", options: [{ value: "gpt-5.4" }, { value: "openai/gpt-5.3-codex" }] },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
        options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
      },
    ],
  };
  assert.deepEqual(parseAdvertisedAgyModels(codexResult), {
    models: [
      "gpt-5.4[low]",
      "gpt-5.4[medium]",
      "gpt-5.4[high]",
      "gpt-5.4[xhigh]",
      "openai/gpt-5.3-codex[medium]",
      "openai/gpt-5.3-codex[high]",
    ],
    currentModel: "gpt-5.4[high]",
  });
  assert.deepEqual(parseAcpConfigOptions(codexResult)?.modelValues, ["gpt-5.4", "openai/gpt-5.3-codex"]);

  // 3. Antigravity: concrete dash-suffixed models stay intact; splitAcpModelSelection leaves dash IDs untouched.
  assert.deepEqual(splitAcpModelSelection("gemini-4-neon-high"), { baseModel: "gemini-4-neon-high" });
  assert.deepEqual(splitAcpModelSelection("gpt-5.4[xhigh]"), { baseModel: "gpt-5.4", thoughtLevel: "xhigh" });
  assert.deepEqual(splitAcpModelSelection("default[high]"), { baseModel: "default", thoughtLevel: "high" });
});

async function writeMockAcpAdapter(dir: string, name: string, scriptBody: string): Promise<string> {
  const file = join(dir, name);
  const content = `#!/usr/bin/env node\n${scriptBody}\n`;
  await writeFile(file, content, "utf8");
  await chmod(file, 0o755);
  return file;
}

test("Claude ACP v1 adapter uses session/options for discovery, switches model & effort via session/set_config_option, and receives proxy env", async () => {
  const root = await mkdtemp(join(tmpdir(), "deepbot-claude-acp-"));
  const logFile = join(root, "rpc-log.jsonl");
  try {
    const adapter = await writeMockAcpAdapter(
      root,
      "mock-claude-acp",
      `
const fs = require("node:fs");
const readline = require("node:readline");
const logFile = ${JSON.stringify(logFile)};
const record = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
record({
  event: "env",
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  NO_PROXY: process.env.NO_PROXY,
  NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
  SSL_CERT_FILE: process.env.SSL_CERT_FILE,
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
});
let currentModel = "default";
let currentEffort = "default";
const buildOptions = () => ([
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "default", name: "Default" },
      { value: "opus", name: "Opus" },
      { value: "fable", name: "Fable" },
      { value: "sonnet", name: "Sonnet" },
      { value: "haiku", name: "Haiku" },
    ],
  },
  {
    id: "effort",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options: currentModel === "haiku"
      ? [{ value: "default" }, { value: "low" }, { value: "medium" }]
      : [{ value: "default" }, { value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }, { value: "max" }],
  },
]);
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ method: msg.method, params: msg.params });
  const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...payload }) + "\\n");
  if (msg.method === "initialize") {
    return send({ result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { options: {}, close: {} } } } });
  }
  if (msg.method === "session/options") {
    return send({ result: { modes: { currentModeId: "default", availableModes: [] }, configOptions: buildOptions() } });
  }
  if (msg.method === "session/new") {
    return send({ result: { sessionId: "claude-live-1", configOptions: buildOptions() } });
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") currentModel = msg.params.value;
    else if (msg.params.configId === "effort") currentEffort = msg.params.value;
    return send({ result: { configOptions: buildOptions() } });
  }
  if (msg.method === "session/set_model" || msg.method === "unstable_setSessionModel") {
    return send({ error: { code: -32601, message: "Method not found" } });
  }
  return send({ result: {} });
});
`,
    );

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: root,
      DEEPBOT_CLAUDE_ACP_COMMAND: adapter,
      HTTPS_PROXY: "http://127.0.0.1:17891",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/test-bus",
      DEEPBOT_DISABLE_SYSTEM_PROXY: "1",
    };

    // 1. LocalAgentRegistry.refresh("claude") discovers all 5 models + efforts via session/options (never calling session/new).
    const registry = new LocalAgentRegistry(() => env, join(root, "local-agents.json"), root);
    const refreshed = await registry.refresh("claude");
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.message, "已加载Claude Code 4 个模型");
    const status = refreshed.statuses.find((a) => a.id === "claude")!;
    assert(status.models.includes("opus[max]"));
    assert(status.models.includes("fable[xhigh]"));
    assert(status.models.includes("sonnet"));
    assert(status.models.includes("default[high]"));

    const discoveryLog = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert(discoveryLog.some((e) => e.method === "session/options"));
    assert(!discoveryLog.some((e) => e.method === "session/new"));
    const envEntry = discoveryLog.find((e) => e.event === "env");
    assert.equal(envEntry.HTTPS_PROXY, "http://127.0.0.1:17891");
    assert.equal(envEntry.NODE_USE_ENV_PROXY, "1");
    assert.equal(envEntry.NO_PROXY, "localhost,127.0.0.1,::1");
    assert.equal(envEntry.SSL_CERT_FILE, "/etc/ssl/certs/ca-certificates.crt");
    assert.equal(envEntry.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/test-bus");

    // 2. AgyAcpSession switches model + effort via session/set_config_option without ever hitting -32601.
    const session = new AgyAcpSession(async () => false, {
      agentId: "claude",
      transport: { command: adapter, args: [] },
    });
    try {
      await session.ensureOpen({ env, cwd: root, modelId: "opus[xhigh]" });
      // Reuse live session to switch to bare sonnet (resets effort to default), then default[high], then default.
      await session.ensureOpen({ env, cwd: root, modelId: "sonnet" });
      await session.ensureOpen({ env, cwd: root, modelId: "default[high]" });
      await session.ensureOpen({ env, cwd: root, modelId: "default" });

      // Switching to haiku[max] should fail with model_not_found because haiku's updated configOptions only allow low/medium.
      await assert.rejects(
        () => session.ensureOpen({ env, cwd: root, modelId: "haiku[max]" }),
        (err: unknown) => err instanceof AgyRpcError && err.failureKind === "model_not_found",
      );
    } finally {
      session.kill({ byHost: true });
    }

    const fullLog = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert(!fullLog.some((e) => e.method === "session/set_model" || e.method === "unstable_setSessionModel"));
    const setConfigCalls = fullLog.filter((e) => e.method === "session/set_config_option").map((e) => [e.params.configId, e.params.value]);
    assert.deepEqual(setConfigCalls.slice(0, 7), [
      ["model", "opus"],
      ["effort", "xhigh"],
      ["model", "sonnet"],
      ["effort", "default"],
      ["model", "default"],
      ["effort", "high"],
      ["effort", "default"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex ACP adapter preserves all bracketed per-model effort combos and switches via session/set_config_option with legacy fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "deepbot-codex-acp-"));
  const logFile = join(root, "codex-log.jsonl");
  try {
    const adapter = await writeMockAcpAdapter(
      root,
      "mock-codex-acp",
      `
const fs = require("node:fs");
const readline = require("node:readline");
const logFile = ${JSON.stringify(logFile)};
const record = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
let currentModel = "gpt-5.4";
let currentEffort = "medium";
const configOptions = () => ([
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "gpt-5.4", name: "GPT-5.4" },
      { value: "gpt-5.3-codex", name: "GPT-5.3-Codex" },
    ],
  },
  {
    id: "reasoning_effort",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
  },
]);
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ method: msg.method, params: msg.params });
  const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...payload }) + "\\n");
  if (msg.method === "initialize") {
    return send({ result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { options: {}, close: {} } } } });
  }
  if (msg.method === "session/new") {
    return send({
      result: {
        sessionId: "codex-live-1",
        models: {
          currentModelId: "gpt-5.4[medium]",
          availableModels: [
            { modelId: "gpt-5.4[low]" },
            { modelId: "gpt-5.4[medium]" },
            { modelId: "gpt-5.4[high]" },
            { modelId: "gpt-5.4[xhigh]" },
            { modelId: "gpt-5.3-codex[medium]" },
            { modelId: "gpt-5.3-codex[high]" },
          ],
        },
        configOptions: configOptions(),
      },
    });
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") currentModel = msg.params.value;
    if (msg.params.configId === "reasoning_effort") currentEffort = msg.params.value;
    return send({ result: { configOptions: configOptions() } });
  }
  return send({ result: {} });
});
`,
    );

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: root,
      DEEPBOT_CODEX_ACP_COMMAND: adapter,
      DEEPBOT_DISABLE_SYSTEM_PROXY: "1",
    };

    const registry = new LocalAgentRegistry(() => env, join(root, "local-agents.json"), root);
    const refreshed = await registry.refresh("codex");
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.message, "已加载Codex 2 个模型");
    const status = refreshed.statuses.find((a) => a.id === "codex")!;
    assert.deepEqual(status.models, [
      "default",
      "gpt-5.4[low]",
      "gpt-5.4[medium]",
      "gpt-5.4[high]",
      "gpt-5.4[xhigh]",
      "gpt-5.3-codex[medium]",
      "gpt-5.3-codex[high]",
    ]);

    const session = new AgyAcpSession(async () => false, {
      agentId: "codex",
      transport: { command: adapter, args: [] },
    });
    try {
      await session.ensureOpen({ env, cwd: root, modelId: "gpt-5.3-codex[high]" });
    } finally {
      session.kill({ byHost: true });
    }

    const events = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert(events.some((e) => e.method === "session/close"));
    const setConfigCalls = events.filter((e) => e.method === "session/set_config_option").map((e) => [e.params.configId, e.params.value]);
    assert.deepEqual(setConfigCalls, [
      ["model", "gpt-5.3-codex"],
      ["reasoning_effort", "high"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
