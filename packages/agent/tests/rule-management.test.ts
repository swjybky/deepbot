import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { RouteRule } from "../src/protocol.ts";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { openSessionStorage } from "../src/storage/session.ts";
import { decodeHostMessage } from "../src/wire.ts";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";

function quietModels() {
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
  const stream = () => {
    const events = new AssistantMessageEventStream();
    const message: AssistantMessage = {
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
      events.push({ type: "start", partial: message });
      events.push({ type: "done", reason: "stop", message });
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

function makeRule(id: string, name: string, overrides: Partial<RouteRule> = {}): RouteRule {
  return {
    id,
    botId: "xiaocai",
    name,
    match: { keywords: [name] },
    assignee: "self",
    askFirst: false,
    enabled: true,
    confirmed: true,
    ...overrides,
  };
}

test("rule.upsert preserves rule order in place across toggles and edits, and rule.delete removes rules permanently", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-rule-mgmt-"));
  let app: DeepBotApp | undefined;
  try {
    const wireDelete = decodeHostMessage({
      type: "rule.delete",
      requestId: "wire-del-1",
      botId: "xiaocai",
      ruleId: "r1",
    });
    assert.deepEqual(wireDelete, {
      type: "rule.delete",
      requestId: "wire-del-1",
      botId: "xiaocai",
      ruleId: "r1",
    });

    app = await DeepBotApp.open({
      dataDir,
      models: quietModels(),
      storage: await openSessionStorage(dataDir),
      provider: "test",
      modelId: "test-model",
      debounceMs: 10,
      tickMs: 50,
    });

    const r1 = makeRule("r1", "第一条");
    const r2 = makeRule("r2", "第二条");
    const r3 = makeRule("r3", "第三条");
    await app.command({ type: "rule.upsert", requestId: "add-r1", rule: r1 });
    await app.command({ type: "rule.upsert", requestId: "add-r2", rule: r2 });
    await app.command({ type: "rule.upsert", requestId: "add-r3", rule: r3 });
    assert.deepEqual((await app.ledger()).data.rules.map((r) => r.id), ["r1", "r2", "r3"]);

    // Toggling the first rule keeps exact order.
    await app.command({ type: "rule.upsert", requestId: "toggle-r1", rule: { ...r1, enabled: false } });
    assert.deepEqual((await app.ledger()).data.rules.map((r) => r.id), ["r1", "r2", "r3"]);
    assert.equal((await app.ledger()).data.rules[0]!.enabled, false);

    // Editing the second rule keeps exact order.
    await app.command({
      type: "rule.upsert",
      requestId: "edit-r2",
      rule: { ...r2, name: "第二条已改", askFirst: true, match: { keywords: ["新词"] } },
    });
    const afterEdit = (await app.ledger()).data.rules;
    assert.deepEqual(afterEdit.map((r) => r.id), ["r1", "r2", "r3"]);
    assert.equal(afterEdit[1]!.name, "第二条已改");
    assert.equal(afterEdit[1]!.askFirst, true);

    // Inject a legacy rule with a gone assignee to prove rule.delete can still remove it without validation blocking.
    await app.mutateState((l) => {
      l.data.rules.push(makeRule("r-legacy", "失效旧规矩", { assignee: "deleted-connector" }));
    });
    assert.deepEqual((await app.ledger()).data.rules.map((r) => r.id), ["r1", "r2", "r3", "r-legacy"]);

    // Delete legacy rule and r1.
    await app.command({ type: "rule.delete", requestId: "del-legacy", botId: "xiaocai", ruleId: "r-legacy" });
    await app.command({ type: "rule.delete", requestId: "del-r1", botId: "xiaocai", ruleId: "r1" });
    assert.deepEqual((await app.ledger()).data.rules.map((r) => r.id), ["r2", "r3"]);

    // Replaying the same requestId is idempotent.
    await app.command({ type: "rule.delete", requestId: "del-r1", botId: "xiaocai", ruleId: "r1" });
    assert.deepEqual((await app.ledger()).data.rules.map((r) => r.id), ["r2", "r3"]);

    // Deleting a non-existent rule fails cleanly.
    await assert.rejects(
      app.command({ type: "rule.delete", requestId: "del-missing", botId: "xiaocai", ruleId: "r1" }),
      /规矩不存在/,
    );

    // Reopen from disk to confirm order and deletions persisted.
    await app.close();
    app = await DeepBotApp.open({
      dataDir,
      models: quietModels(),
      storage: await openSessionStorage(dataDir),
      provider: "test",
      modelId: "test-model",
      debounceMs: 10,
      tickMs: 50,
    });
    const reloaded = (await app.ledger()).data.rules;
    assert.deepEqual(reloaded.map((r) => r.id), ["r2", "r3"]);
    assert.equal(reloaded[0]!.name, "第二条已改");
  } finally {
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("toggling an existing Herdr rule skips redundant ensureHerdrAgentCatalog probing", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-rule-fast-toggle-"));
  let app: DeepBotApp | undefined;
  try {
    const herdrCore = fakeHerdr(true, { app: "claude", foreground: "claude" });
    const herdr = new HerdrConnector({
      dataDir,
      config: {
        hc: process.execPath,
        app: process.execPath,
        controlExisting: false,
        agents: [
          { id: "claude", name: "Claude Code", command: "claude", args: [], modelFlag: "--model", models: ["opus", "sonnet"] },
        ],
      },
      run: herdrCore.run,
    });
    app = await DeepBotApp.open({
      dataDir,
      models: quietModels(),
      storage: await openSessionStorage(dataDir),
      connectors: [herdr],
      provider: "test",
      modelId: "test-model",
      debounceMs: 10,
      tickMs: 50,
    });

    let probeCount = 0;
    app.ensureHerdrAgentCatalog = async () => {
      probeCount += 1;
    };

    const herdrRule = makeRule("r-herdr", "Herdr 规矩", {
      assignee: "herdr",
      herdrAgent: "claude",
      herdrModel: "opus",
    });

    // Creating a new Herdr rule triggers one catalog probe.
    await app.command({ type: "rule.upsert", requestId: "create-herdr", rule: herdrRule });
    assert.equal(probeCount, 1);

    // Toggling enabled on the existing Herdr rule does NOT re-probe.
    await app.command({ type: "rule.upsert", requestId: "toggle-herdr-off", rule: { ...herdrRule, enabled: false } });
    assert.equal(probeCount, 1);

    // Changing herdrModel DOES re-probe.
    await app.command({
      type: "rule.upsert",
      requestId: "edit-herdr-model",
      rule: { ...herdrRule, enabled: false, herdrModel: "sonnet" },
    });
    assert.equal(probeCount, 2);
  } finally {
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
