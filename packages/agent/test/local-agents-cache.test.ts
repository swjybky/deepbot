import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { AgentMessage } from "../src/protocol.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { LocalAgentRegistry } from "../src/runtime/local-agents.ts";
import { createConfiguredModelRuntime } from "../src/runtime/model-config.ts";

async function writeExecutable(path: string, content: string) {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

test("LocalAgentRegistry persists full v2 detection cache, restores after restart without rescanning, and overwrites on manual refresh", async () => {
  const root = await mkdtemp(join(tmpdir(), "deepbot-local-agents-cache-"));
  const cachePath = join(root, "local-agents.json");
  const mockAgy = join(root, "mock-agy.mjs");
  const mockClaudeAcp = join(root, "mock-claude-acp.mjs");
  const invokeLog = join(root, "invocations.log");

  await writeExecutable(
    mockAgy,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(invokeLog)}, "agy:" + process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "models") {
  console.log("gemini-4-neon-high");
  console.log("claude-opus-5-5-high");
  process.exit(0);
}
process.exit(0);
`,
  );

  await writeExecutable(
    mockClaudeAcp,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
import readline from "node:readline";
appendFileSync(${JSON.stringify(invokeLog)}, "claude-acp\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
  } else if (req.method === "session/options" || req.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "sess-1",
        configOptions: [
          { id: "model", category: "model", currentValue: "opus", options: [{ value: "opus" }, { value: "sonnet" }] },
        ],
      },
    }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  }
});
`,
  );

  try {
    // 1. First launch (no cache): detects binaries + manual refresh persists complete v2 snapshot
    let firstEnvCalls = 0;
    const firstEnv = (): NodeJS.ProcessEnv => {
      firstEnvCalls += 1;
      return {
        PATH: root,
        HOME: root,
        DEEPBOT_AGY_COMMAND: mockAgy,
        DEEPBOT_CLAUDE_ACP_COMMAND: mockClaudeAcp,
        DEEPBOT_DISABLE_SYSTEM_PROXY: "1",
      };
    };

    const first = new LocalAgentRegistry(firstEnv, cachePath, root);
    assert.equal(first.hasPersistedCache(), false, "no cache file exists before first detection");
    const refreshed = await first.refresh();
    assert.equal(refreshed.ok, true);
    assert.equal(first.hasPersistedCache(), true);
    assert.ok(firstEnvCalls > 0);

    const persisted = JSON.parse(await readFile(cachePath, "utf8"));
    assert.equal(persisted.version, 2);
    assert.equal(typeof persisted.detectedAt, "number");
    assert.equal(persisted.agents.antigravity.installed, true);
    assert.equal(persisted.agents.antigravity.commandPath, mockAgy);
    assert.deepEqual(persisted.agents.antigravity.models, ["default", "gemini-4-neon-high", "claude-opus-5-5-high"]);
    assert.equal(persisted.agents.claude.installed, true);
    assert.equal(persisted.agents.claude.commandPath, mockClaudeAcp);
    assert.deepEqual(persisted.agents.claude.models, ["default", "opus", "sonnet"]);
    assert.equal(persisted.agents.codex.installed, false);
    assert.ok(typeof persisted.agents.codex.reason === "string" && persisted.agents.codex.reason.length > 0);

    const invocationsAfterFirst = (await readFile(invokeLog, "utf8")).trim().split("\n").length;

    // 2. Simulated restart: even if environment changes (CLIs missing), registry trusts v2 cache and performs 0 rescans
    let restartEnvCalls = 0;
    const missingEnv = (): NodeJS.ProcessEnv => {
      restartEnvCalls += 1;
      return {
        PATH: join(root, "nonexistent-bin"),
        HOME: root,
        DEEPBOT_AGY_COMMAND: join(root, "removed-agy"),
        DEEPBOT_DISABLE_SYSTEM_PROXY: "1",
      };
    };

    const restarted = new LocalAgentRegistry(missingEnv, cachePath, root);
    assert.equal(restarted.hasPersistedCache(), true);
    const restoredStatuses = restarted.statuses();
    assert.equal(restartEnvCalls, 0, "restoring cached statuses must not touch env or probe binaries");

    const restoredAgy = restoredStatuses.find((a) => a.id === "antigravity")!;
    assert.equal(restoredAgy.installed, true);
    assert.equal(restoredAgy.commandPath, mockAgy);
    assert.deepEqual(restoredAgy.models, ["default", "gemini-4-neon-high", "claude-opus-5-5-high"]);
    const restoredClaude = restoredStatuses.find((a) => a.id === "claude")!;
    assert.equal(restoredClaude.installed, true);
    assert.equal(restoredClaude.commandPath, mockClaudeAcp);
    assert.deepEqual(restoredClaude.models, ["default", "opus", "sonnet"]);
    const restoredCodex = restoredStatuses.find((a) => a.id === "codex")!;
    assert.equal(restoredCodex.installed, false);
    assert.equal(restoredCodex.reason, persisted.agents.codex.reason);

    // Confirm zero additional CLI invocations happened across restart
    const invocationsAfterRestart = (await readFile(invokeLog, "utf8")).trim().split("\n").length;
    assert.equal(invocationsAfterRestart, invocationsAfterFirst);

    // 3. Cached agent failing due to environment drift gives clear manual-refresh hint and does NOT auto-rescan cache
    const failedTest = await restarted.test("claude");
    assert.equal(failedTest.ok, false);
    assert.match(failedTest.message, /刷新检测/);
    assert.equal(
      restarted.statuses().find((a) => a.id === "claude")?.installed,
      true,
      "failed test must not mutate cached detection state automatically",
    );

    // 4. Explicit manual refresh rescans environment and overwrites local cache
    const manualRefresh = await restarted.refresh();
    assert.equal(manualRefresh.ok, true);
    const afterManualAgy = manualRefresh.statuses.find((a) => a.id === "antigravity")!;
    assert.equal(afterManualAgy.installed, false);
    assert.equal(afterManualAgy.commandPath, undefined);
    assert.deepEqual(afterManualAgy.models, []);

    const persistedAfterManual = JSON.parse(await readFile(cachePath, "utf8"));
    assert.equal(persistedAfterManual.version, 2);
    assert.equal(persistedAfterManual.agents.antigravity.installed, false);
    assert.equal(persistedAfterManual.agents.claude.installed, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("LocalAgentRegistry migrates legacy v1 model catalog cache to v2 on first detection", async () => {
  const root = await mkdtemp(join(tmpdir(), "deepbot-local-agents-v1-"));
  const cachePath = join(root, "local-agents.json");
  const mockAgy = join(root, "mock-agy.mjs");
  await writeExecutable(mockAgy, `#!${process.execPath}\nprocess.exit(0);\n`);
  await writeFile(
    cachePath,
    JSON.stringify({
      version: 1,
      catalogs: {
        antigravity: {
          models: ["default", "gemini-4-neon-high"],
          modelsUpdatedAt: 1700000000000,
        },
      },
    }),
    "utf8",
  );

  try {
    const registry = new LocalAgentRegistry(
      () => ({ PATH: root, HOME: root, DEEPBOT_AGY_COMMAND: mockAgy }),
      cachePath,
      root,
    );
    assert.equal(registry.hasPersistedCache(), false, "v1 catalog-only file still requires one full detection to upgrade to v2");
    const detected = registry.detect();
    const agy = detected.find((a) => a.id === "antigravity")!;
    assert.equal(agy.installed, true);
    assert.equal(agy.commandPath, mockAgy);
    assert.deepEqual(agy.models, ["default", "gemini-4-neon-high"]);
    assert.equal(agy.modelsUpdatedAt, 1700000000000);
    assert.equal(registry.hasPersistedCache(), true);

    const upgraded = JSON.parse(await readFile(cachePath, "utf8"));
    assert.equal(upgraded.version, 2);
    assert.deepEqual(upgraded.agents.antigravity.models, ["default", "gemini-4-neon-high"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("DeepBotApp restart trusts persisted cache without auto-rescanning and preserves localAgents through multihost merged snapshots", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-app-local-agents-"));
  const invokeLog = join(dataDir, "agy-calls.log");
  const mockAgy = join(dataDir, "mock-agy.mjs");
  await writeExecutable(
    mockAgy,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(invokeLog)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "models") {
  console.log("gemini-4-neon-high");
  console.log("claude-sonnet-5-5-high");
  process.exit(0);
}
process.exit(0);
`,
  );

  const seedCache = {
    version: 2,
    detectedAt: 1700000001000,
    agents: {
      antigravity: {
        installed: true,
        commandPath: mockAgy,
        models: ["default", "gemini-4-neon-high", "claude-sonnet-5-5-high"],
        modelsUpdatedAt: 1700000001000,
        catalogDegraded: false,
      },
      claude: {
        installed: false,
        models: [],
        reason: "未在本机检测到 claude",
      },
      codex: {
        installed: false,
        models: [],
        reason: "未在本机检测到 codex",
      },
    },
  };
  await writeFile(join(dataDir, "local-agents.json"), JSON.stringify(seedCache, null, 2), "utf8");

  const configured = await createConfiguredModelRuntime({
    path: join(dataDir, "models.json"),
    loadDotEnv: false,
    env: {
      PATH: dataDir,
      HOME: dataDir,
      DEEPBOT_DATA_DIR: dataDir,
      DEEPBOT_PROVIDER: "openai",
      DEEPBOT_MODEL: "gpt-test",
      DEEPBOT_API: "openai-responses",
      DEEPBOT_AGY_COMMAND: mockAgy,
      DEEPBOT_DISABLE_SYSTEM_PROXY: "1",
    },
  });

  const emitted: AgentMessage[] = [];
  const app = await DeepBotApp.open({
    dataDir,
    models: configured.models,
    modelSettings: configured.modelSettings,
    provider: configured.provider,
    modelId: configured.modelId,
    storage: new MemoryStorage(),
    debounceMs: 20,
    tickMs: 25,
    emit: (ev) => emitted.push(ev),
  });

  try {
    // Initial snapshot immediately restores all 3 cached agents
    const firstSnap = emitted.find((e) => e.type === "snapshot");
    assert.ok(firstSnap && firstSnap.type === "snapshot");
    assert.equal(firstSnap.snapshot.localAgents?.length, 3);
    assert.deepEqual(
      firstSnap.snapshot.localAgents?.find((a) => a.id === "antigravity")?.models,
      ["default", "gemini-4-neon-high", "claude-sonnet-5-5-high"],
    );

    // Wait briefly and verify zero automatic CLI invocations happened during startup
    await new Promise((r) => setTimeout(r, 150));
    await assert.rejects(() => readFile(invokeLog, "utf8"), /ENOENT/, "restart with v2 cache must not spawn agy models");

    // Trigger multihost.emitMergedSnapshotNow() (which uses bridge.readLocalState()) and verify localAgents stay intact
    const beforeCount = emitted.filter((e) => e.type === "snapshot").length;
    app.multihost.emitMergedSnapshotNow();
    const deadline = Date.now() + 3000;
    while (emitted.filter((e) => e.type === "snapshot").length <= beforeCount && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const mergedSnap = emitted.filter((e) => e.type === "snapshot").at(-1);
    assert.ok(mergedSnap && mergedSnap.type === "snapshot");
    assert.equal(
      mergedSnap.snapshot.localAgents?.length,
      3,
      "multihost merged snapshot must preserve cached localAgents instead of resetting to 0",
    );
    assert.equal(mergedSnap.snapshot.localAgents?.find((a) => a.id === "antigravity")?.commandPath, mockAgy);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
