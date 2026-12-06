import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Model, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { emptySnapshot } from "../src/defaults.ts";
import { MultiHostManager, type AppMultihostBridge } from "../src/multihost/manager.ts";
import type { BotMigrationBundle, ControlPacket } from "../src/multihost/types.ts";
import type { AgentMessage, Bot, Routine } from "../src/protocol.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { decodeHostMessage, isAgentMessage } from "../src/wire.ts";
import { changed } from "../src/work/ledger.ts";
import { normalizeRoutine, normalizeRoutines } from "../src/work/routine.ts";

function createTestModels() {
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
  const stream = (_m: Model<Api>, _context: TranscriptContext, _options?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    const msg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "OK" }],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(() => {
      events.push({ type: "start", partial: msg });
      events.push({ type: "done", reason: "stop", message: msg });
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
  return { models };
}

test("normalizeRoutine upgrades legacy flat schedule records and preserves discriminated union shapes", () => {
  const legacy = {
    id: "r-legacy",
    botId: "xiaocai",
    name: "每日巡检",
    prompt: "巡检状态",
    enabled: true,
    nextRunAt: 1700000000000,
    intervalMs: 60000,
    lastRunAt: 1699999940000,
  };
  const upgraded = normalizeRoutine(legacy);
  assert.deepEqual(upgraded, {
    id: "r-legacy",
    botId: "xiaocai",
    name: "每日巡检",
    prompt: "巡检状态",
    enabled: true,
    trigger: { kind: "schedule", nextRunAt: 1700000000000, intervalMs: 60000 },
    lastRunAt: 1699999940000,
  });
  assert.equal("nextRunAt" in upgraded, false);
  assert.equal("intervalMs" in upgraded, false);

  const workDone = normalizeRoutine({
    id: "r-work",
    botId: "xiaocai",
    name: "完成后接力",
    prompt: "发起阶段二",
    enabled: false,
    trigger: { kind: "work_done", workId: "work-1" },
    settlement: { reason: "triggered", at: 1700000100000 },
    nextRunAt: 999,
  });
  assert.deepEqual(workDone, {
    id: "r-work",
    botId: "xiaocai",
    name: "完成后接力",
    prompt: "发起阶段二",
    enabled: false,
    trigger: { kind: "work_done", workId: "work-1" },
    settlement: { reason: "triggered", at: 1700000100000 },
  });
  assert.equal("nextRunAt" in workDone, false);

  const decodedSchedule = decodeHostMessage({
    type: "routine.upsert",
    requestId: "req-1",
    routine: upgraded,
  });
  assert.equal(decodedSchedule.type, "routine.upsert");

  const decodedWorkDone = decodeHostMessage({
    type: "routine.upsert",
    requestId: "req-2",
    routine: workDone,
  });
  assert.equal(decodedWorkDone.type, "routine.upsert");

  assert.throws(() =>
    decodeHostMessage({
      type: "routine.upsert",
      requestId: "req-legacy",
      routine: legacy,
    }),
  );

  assert.throws(() =>
    decodeHostMessage({
      type: "routine.upsert",
      requestId: "req-bad",
      routine: {
        id: "r-bad",
        botId: "xiaocai",
        name: "非法",
        prompt: "非法",
        enabled: true,
        trigger: { kind: "work_done", nextRunAt: 123 },
      },
    }),
  );

  const snap = emptySnapshot();
  snap.routines = [upgraded, workDone];
  snap.hosts = [{
    hostId: "h1",
    label: "Host 1",
    platform: "linux",
    online: true,
    transport: "local",
    lastSeenAt: 1,
    self: true,
    botCount: 1,
    shareVersion: 1,
    routineVersion: 2,
  }];
  assert.equal(isAgentMessage({ type: "snapshot", seq: 1, snapshot: snap }), true);
});

test("migrateLedger upgrades legacy flat routines on startup and activateStagedBot normalizes imported legacy routines", async () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-routine-mig-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const stagedDir = join(root, "staged");
  mkdirSync(stagedDir, { recursive: true });
  const env = { DEEPBOT_HOST_GUARD_DIR: guardDir };
  const { models } = createTestModels();
  let app1: DeepBotApp | undefined;
  let app2: DeepBotApp | undefined;
  try {
    app1 = await DeepBotApp.open({
      dataDir,
      models,
      provider: "test",
      modelId: "test-model",
      debounceMs: 10,
      tickMs: 50,
      hostGuardEnv: env,
      multihost: { env },
      emit() {},
    });
    const nextRunAt = Date.now() + 300_000;
    await app1.mutateState((l) => {
      (l.data.routines as unknown[]).push({
        id: "legacy-on-disk",
        botId: "xiaocai",
        name: "旧版定时",
        prompt: "检查日志",
        enabled: true,
        nextRunAt,
        intervalMs: 120_000,
      });
      changed(l);
    });
    await app1.close();
    app1 = undefined;

    app2 = await DeepBotApp.open({
      dataDir,
      models,
      provider: "test",
      modelId: "test-model",
      debounceMs: 10,
      tickMs: 50,
      hostGuardEnv: env,
      multihost: { env },
      emit() {},
    });
    const migrated = (await app2.ledger()).data.routines.find((r) => r.id === "legacy-on-disk");
    assert.deepEqual(migrated, {
      id: "legacy-on-disk",
      botId: "xiaocai",
      name: "旧版定时",
      prompt: "检查日志",
      enabled: true,
      trigger: { kind: "schedule", nextRunAt, intervalMs: 120_000 },
    });
    assert.equal("nextRunAt" in (migrated as Record<string, unknown>), false);

    await app2.command({ type: "bot.upsert", requestId: "add-mig-bot", bot: { id: "mig-src", name: "迁移源" } });
    const exported = await app2.exportBotBundle({
      botId: "mig-src",
      migrationId: "mig-test-1",
      fromHostId: "host-a",
      toHostId: "host-b",
      expectedEpoch: 1,
      targetEpoch: 2,
    });
    const legacyBundle: BotMigrationBundle = {
      ...exported.bundle,
      bot: { ...exported.bundle.bot, id: "mig-imported", threadId: "dm:mig-imported" },
      thread: { ...exported.bundle.thread, id: "dm:mig-imported", members: [{ kind: "bot", id: "mig-imported" }] },
      routines: normalizeRoutines([]) as Routine[],
    };
    (legacyBundle as unknown as { routines: unknown[] }).routines = [
      {
        id: "imported-legacy",
        botId: "mig-imported",
        name: "迁入旧例行",
        prompt: "执行巡检",
        enabled: false,
        nextRunAt: 1800000000000,
      },
    ];
    await app2.activateStagedBot({
      migrationId: "mig-test-1",
      bundle: legacyBundle,
      stagedDir,
      freezeReceipt: {
        migrationId: "mig-test-1",
        botId: "mig-imported",
        fromHostId: "host-a",
        toHostId: "host-b",
        expectedEpoch: 1,
        inFlightCount: 0,
        frozenAt: Date.now(),
      },
      cutoverReceipt: {
        migrationId: "mig-test-1",
        botId: "mig-imported",
        fromHostId: "host-a",
        homeHostId: "host-b",
        ownerEpoch: 2,
        committedAt: Date.now(),
      },
      localHostId: "host-b",
    });
    const imported = (await app2.ledger()).data.routines.find((r) => r.id === "imported-legacy");
    assert.deepEqual(imported, {
      id: "imported-legacy",
      botId: "mig-imported",
      name: "迁入旧例行",
      prompt: "执行巡检",
      enabled: false,
      trigger: { kind: "schedule", nextRunAt: 1800000000000 },
    });
  } finally {
    if (app1) await app1.close();
    if (app2) await app2.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("bot.migrate PRECHECK rejects migrating a Bot with routines to a peer lacking routineVersion 2", async () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-mig-precheck-"));
  const mhDir = join(root, "mh");
  const guardDir = join(root, "guard");
  mkdirSync(mhDir, { recursive: true });
  try {
    const snap = emptySnapshot();
    const migBot: Bot = {
      id: "bot-with-routine",
      threadId: "dm:bot-with-routine",
      name: "带例行 Bot",
      color: "coral",
      shape: "flower",
      instructions: "",
      folders: [],
      workspace: "",
      modelConfigId: "",
      migratable: true,
      ownerEpoch: 1,
      placement: "active",
      ownershipStatus: "active",
    };
    snap.bots = [migBot];
    snap.routines = [
      {
        id: "r1",
        botId: migBot.id,
        name: "巡检",
        prompt: "巡检",
        enabled: true,
        trigger: { kind: "schedule", nextRunAt: Date.now() + 60_000 },
      },
    ];

    const emitted: AgentMessage[] = [];
    const bridge: AppMultihostBridge = {
      dataDir: mhDir,
      hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir },
      emitRaw: (msg) => { emitted.push(msg); },
      readLocalSeq: async () => 1,
      hasLocalBot: async (botId) => botId === migBot.id,
      hasLocalMessage: async () => false,
      findLocalBot: async () => ({ seq: 1 }),
      readLocalState: async () => ({ snapshot: snap, seq: 1, localBootstrapped: true, knownRemoteBotIds: [] }),
      syncLocalBotsMetadata: async () => {},
      executeLocalCommand: async () => ({ seq: 1, events: [] }),
      readLocalThreadHistory: async () => ({ messages: [], hasMore: false, seq: 1 }),
      openPreview: async () => { throw new Error("unused"); },
      inspectPreview: async () => { throw new Error("unused"); },
      readLocalArtifactPreview: async () => { throw new Error("unused"); },
      readLocalMessageImage: async () => { throw new Error("unused"); },
      countBotInFlight: async () => 0,
      exportBotBundle: async () => { throw new Error("should not reach export"); },
      activateStagedBot: async () => ({ seq: 1 }),
      archiveAndEvictBot: async () => ({ seq: 1 }),
      promoteLocalBot: async () => { throw new Error("unused"); },
    };

    const manager = new MultiHostManager(bridge, { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } });
    const internals = manager as unknown as {
      credentials: Record<string, unknown>;
      relay: { controlConnected: boolean; getDevice: (id: string) => Record<string, unknown> | undefined; close: () => void };
      directoryDevices: Record<string, unknown>[];
      handleIncomingControlPacket: (from: string, packet: ControlPacket, seq: number) => Promise<void>;
    };
    internals.credentials = {
      version: 1,
      coordinatorUrl: "http://127.0.0.1:1",
      accountId: "acct-1",
      email: "a@example.com",
      hostId: manager.hostId,
      deviceId: "dev-self",
      deviceToken: "tok",
      loggedInAt: Date.now(),
    };
    const oldPeer = {
      hostId: "host-old-v1",
      accountId: "acct-1",
      deviceId: "dev-old",
      label: "旧电脑",
      platform: "linux",
      signPubKey: "",
      boxPubKey: "",
      pubKeyFingerprint: "",
      online: true,
      lastSeenAt: Date.now(),
      createdAt: Date.now(),
    };
    internals.directoryDevices = [oldPeer];
    internals.relay = {
      controlConnected: true,
      getDevice: (id: string) => (id === oldPeer.hostId ? oldPeer : undefined),
      close: () => {},
    };

    await internals.handleIncomingControlPacket(oldPeer.hostId, {
      kind: "directory.page",
      requestId: "sync-old",
      seq: 1,
      label: "旧电脑",
      bots: [],
      canCreate: true,
      previewVersion: 1,
    }, 1);

    await assert.rejects(
      manager.handleMultiHostCommand({
        type: "bot.migrate",
        requestId: "mig-to-old",
        botId: migBot.id,
        targetHostId: oldPeer.hostId,
      }),
      /请先升级目标电脑上的 DeepBot 再迁移/,
    );
    assert.equal(emitted.some((m) => m.type === "ack" && m.requestId === "mig-to-old"), false);
    manager.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
