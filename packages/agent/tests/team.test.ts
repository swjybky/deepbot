import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type {
  Api,
  AssistantMessage,
  Message as ModelMessage,
  Model,
  StreamOptions,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Bot, BotTeam } from "../src/protocol.ts";
import { DeepBotApp, type AppOptions } from "../src/runtime/app.ts";
import { ctx } from "../src/runtime/conversation-values.ts";
import { CoreDoc } from "../src/work/ledger.ts";
import { listBotCollaborators } from "../src/bot/team.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function eventually(check: () => unknown | Promise<unknown>, label: string, timeout = 8000) {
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
  !m
    ? ""
    : typeof m.content === "string"
      ? m.content
      : m.content
          .filter((x) => x.type === "text")
          .map((x) => x.text)
          .join("");

const activeStateSection = (messages: ModelMessage[]) => {
  let value = "";
  for (const m of messages) {
    if (m.role === "system" && m.sections && "deepbot_state" in m.sections) {
      value = m.sections.deepbot_state ?? "";
    }
  }
  return value;
};

const botNameFromMessages = (messages: ModelMessage[]) => {
  for (const m of messages) {
    if (m.role !== "system") continue;
    const raw = JSON.stringify(m);
    const match = /你的名字是([^。\\"\n]+)/.exec(raw);
    if (match) return match[1]!;
  }
  return "";
};

const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];
const call = (name: string, args: ToolCall["arguments"] = {}): AssistantMessage["content"] => [
  { type: "toolCall", id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args },
];

type Script = (
  messages: ModelMessage[],
  signal?: AbortSignal,
) => AssistantMessage["content"] | Promise<AssistantMessage["content"]>;

function mockModels(script: Script) {
  const calls: { messages: ModelMessage[] }[] = [];
  const model: Model<Api> = {
    id: "test-model",
    name: "Deterministic team test model",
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
    calls.push({ messages });
    const result: AssistantMessage = {
      role: "assistant",
      content: [],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    queueMicrotask(async () => {
      events.push({ type: "start", partial: result });
      try {
        const out = await script(messages, options?.signal);
        result.content = out;
        if (options?.signal?.aborted) throw new Error("aborted");
        const reason = result.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop";
        result.stopReason = reason;
        events.push({ type: "done", reason, message: result });
      } catch (e) {
        result.stopReason = options?.signal?.aborted ? "aborted" : "error";
        result.errorMessage = String(e);
        events.push({ type: "error", reason: result.stopReason, error: result });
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
      auth: {
        apiKey: {
          name: "test",
          login: async () => ({ type: "api_key", key: "test" }),
          resolve: async () => ({ auth: { apiKey: "test" } }),
        },
      },
    }),
  );
  return { models, calls };
}

async function sqliteFixture(extraOptions: Partial<AppOptions> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-team-"));
  const open = () =>
    DeepBotApp.open({
      dataDir,
      models: createModels(),
      provider: "test",
      modelId: "unused",
      debounceMs: 0,
      tickMs: 20,
      ...extraOptions,
    });
  let app = await open();
  return {
    get app() {
      return app;
    },
    upsertBot: (id: string, patch: Partial<Bot> = {}) =>
      app.command({ type: "bot.upsert", requestId: randomUUID(), bot: { id, name: patch.name ?? id, ...patch } }),
    deleteBot: (botId: string) =>
      app.command({ type: "bot.delete", requestId: randomUUID(), botId }),
    upsertTeam: (team: { id?: string; name: string; memberBotIds: string[] }, requestId = randomUUID()) =>
      app.command({ type: "team.upsert", requestId, team }),
    deleteTeam: (teamId: string, requestId = randomUUID()) =>
      app.command({ type: "team.delete", requestId, teamId }),
    teams: async () => (await app.ledger()).data.teams ?? [],
    bots: async () => (await app.ledger()).data.bots,
    ledger: () => app.ledger(),
    restart: async () => {
      await app.close();
      app = await open();
    },
    close: async () => {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function runtimeFixture(script: Script, extraOptions: Partial<AppOptions> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-team-rt-"));
  const { models, calls } = mockModels(script);
  const app = await DeepBotApp.open({
    dataDir,
    models,
    storage: new MemoryStorage(),
    provider: "test",
    modelId: "test-model",
    debounceMs: 0,
    tickMs: 20,
    ...extraOptions,
  });
  return {
    app,
    calls,
    upsertBot: (id: string, patch: Partial<Bot> = {}) =>
      app.command({ type: "bot.upsert", requestId: randomUUID(), bot: { id, name: patch.name ?? id, ...patch } }),
    upsertTeam: (team: { id?: string; name: string; memberBotIds: string[] }) =>
      app.command({ type: "team.upsert", requestId: randomUUID(), team }),
    deleteTeam: (teamId: string) =>
      app.command({ type: "team.delete", requestId: randomUUID(), teamId }),
    sendUser: (botId: string, msgText: string) =>
      app.command({
        type: "message.send",
        requestId: randomUUID(),
        botId,
        threadId: `dm:${botId}`,
        text: msgText,
      }),
    close: async () => {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("team CRUD, multi-team membership, validation rollback, SQLite persistence, and legacy migration", async (t) => {
  const f = await sqliteFixture();
  t.after(f.close);

  await f.upsertBot("alpha", { name: "阿尔法" });
  await f.upsertBot("beta", { name: "贝塔" });
  await f.upsertBot("gamma", { name: "伽马" });
  await f.upsertBot("guest-bot", { name: "访客机器人" });
  // Mark guest-bot as a shared guest Bot to verify guest rejection and migration cleanup.
  await f.app.mutate((l) => {
    const guest = l.data.bots.find((b) => b.id === "guest-bot")!;
    guest.share = {
      role: "guest",
      grantId: "grant-1",
      ownerAccountId: "acct:owner",
      ownerName: "Owner",
      hostLabel: "Remote",
    };
  });

  // Create two teams with overlapping member (alpha in both).
  await f.upsertTeam({ name: "核心研发", memberBotIds: ["alpha", "beta", "alpha"] });
  await f.upsertTeam({ name: "专项评审", memberBotIds: ["alpha", "gamma"] });

  let teams = await f.teams();
  assert.equal(teams.length, 2);
  const coreTeam = teams.find((item) => item.name === "核心研发")!;
  const reviewTeam = teams.find((item) => item.name === "专项评审")!;
  assert.deepEqual(coreTeam.memberBotIds, ["alpha", "beta"]);
  assert.deepEqual(reviewTeam.memberBotIds, ["alpha", "gamma"]);

  // Rename and update members of existing team.
  await f.upsertTeam({ id: coreTeam.id, name: "研发一组", memberBotIds: ["alpha", "beta", "gamma"] });
  teams = await f.teams();
  const updatedCore = teams.find((item) => item.id === coreTeam.id)!;
  assert.equal(updatedCore.name, "研发一组");
  assert.deepEqual(updatedCore.memberBotIds, ["alpha", "beta", "gamma"]);

  // Validation errors roll back cleanly without mutating stored teams.
  const beforeInvalid = await f.teams();
  await assert.rejects(f.upsertTeam({ name: "   ", memberBotIds: ["alpha"] }), /团队名称不能为空/);
  await assert.rejects(f.upsertTeam({ name: "研发一组", memberBotIds: ["alpha"] }), /已存在/);
  await assert.rejects(f.upsertTeam({ name: "a".repeat(61), memberBotIds: ["alpha"] }), /不能超过/);
  await assert.rejects(f.upsertTeam({ name: "无效成员组", memberBotIds: ["missing-bot"] }), /不存在/);
  await assert.rejects(f.upsertTeam({ name: "访客组", memberBotIds: ["guest-bot"] }), /不能加入本机团队/);
  await assert.rejects(f.deleteTeam("nonexistent-team"), /团队不存在/);
  assert.deepEqual(await f.teams(), beforeInvalid);

  // SQLite restart preserves teams.
  await f.restart();
  teams = await f.teams();
  assert.equal(teams.length, 2);
  assert.deepEqual(
    teams.find((item) => item.id === coreTeam.id)?.memberBotIds,
    ["alpha", "beta", "gamma"],
  );

  // Duplicate requestId for team.delete is idempotent.
  const delReqId = randomUUID();
  await f.deleteTeam(reviewTeam.id, delReqId);
  await f.deleteTeam(reviewTeam.id, delReqId);
  assert.deepEqual((await f.teams()).map((item) => item.id), [coreTeam.id]);

  // Simulate legacy ledger corruption: duplicate names, deleted/guest member IDs, empty name.
  await f.app.mutate((l) => {
    l.data.teams = [
      {
        id: coreTeam.id,
        name: "研发一组",
        memberBotIds: ["alpha", "deleted-bot", "guest-bot", "beta", "alpha"],
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        id: "dup-name",
        name: "研发一组",
        memberBotIds: ["gamma"],
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        id: "",
        name: "bad-id",
        memberBotIds: ["alpha"],
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];
  });
  await f.restart();
  teams = await f.teams();
  assert.equal(teams.length, 1);
  assert.equal(teams[0]!.id, coreTeam.id);
  assert.deepEqual(teams[0]!.memberBotIds, ["alpha", "beta"]);

  // Simulate pre-team SQLite CoreDoc without `teams` property at all -> smooth upgrade to [].
  await f.deleteTeam(coreTeam.id);
  const root = (f.app as unknown as {
    root: { id: number; commit: (fn: (tx: import("@earendil-works/pi-durable").Tx) => Promise<void>, c: typeof ctx) => Promise<void> };
  }).root;
  await root.commit(async (tx) => {
    const core = await tx.doc(CoreDoc, root.id as never);
    delete core.data.teams;
  }, ctx);
  await f.restart();
  assert.deepEqual(await f.teams(), []);
  // Creating a team after legacy upgrade persists cleanly across another restart.
  await f.upsertTeam({ name: "升级后团队", memberBotIds: ["alpha", "beta"] });
  await f.restart();
  assert.deepEqual((await f.teams()).map((item) => item.name), ["升级后团队"]);
});

test("deleting a Bot cleans teams/relays, and removing from or dissolving a team immediately revokes access", async (t) => {
  const f = await sqliteFixture();
  t.after(f.close);

  await f.upsertBot("alpha", { name: "阿尔法" });
  await f.upsertBot("beta", { name: "贝塔" });
  await f.upsertBot("gamma", { name: "伽马" });

  await f.upsertTeam({ name: "A组", memberBotIds: ["alpha", "beta"] });
  await f.upsertTeam({ name: "B组", memberBotIds: ["beta", "gamma"] });
  const [teamA, teamB] = await f.teams() as [BotTeam, BotTeam];

  // Deliver a message so botRelayLog and activeRelays contain beta.
  await f.app.deliverBotMessage({
    senderBotId: "alpha",
    targetBotId: "beta",
    text: "请确认接口定义",
    taskId: "task-1",
  });
  await f.app.mutate((l) => {
    // Clear inbox/typing so beta can be deleted cleanly, while keeping activeRelays & botRelayLog.
    l.inbox = [];
    l.data.typing["dm:beta"] = false;
    l.activeRelays = {
      "dm:beta": {
        rootId: "relay:task-1",
        hop: 1,
        maxHops: 6,
        fromBotId: "alpha",
        fromBotName: "阿尔法",
        teamId: teamA.id,
        teamName: teamA.name,
      },
    };
  });

  await f.deleteBot("beta");
  const ledgerAfterDelete = await f.ledger();
  assert.deepEqual(
    ledgerAfterDelete.data.teams?.find((item) => item.id === teamA.id)?.memberBotIds,
    ["alpha"],
  );
  assert.deepEqual(
    ledgerAfterDelete.data.teams?.find((item) => item.id === teamB.id)?.memberBotIds,
    ["gamma"],
  );
  assert.equal(ledgerAfterDelete.activeRelays?.["dm:beta"], undefined);
  assert.equal(
    (ledgerAfterDelete.botRelayLog ?? []).some((r) => r.fromBotId === "beta" || r.toBotId === "beta"),
    false,
  );

  // Add alpha & gamma to A组, confirm delivery works, then remove gamma -> immediately denied.
  await f.upsertTeam({ id: teamA.id, name: teamA.name, memberBotIds: ["alpha", "gamma"] });
  const okReceipt = await f.app.deliverBotMessage({
    senderBotId: "alpha",
    targetBotId: "gamma",
    text: "第一条协作",
    taskId: "task-2",
  });
  assert.match(okReceipt, /A组/);

  await f.upsertTeam({ id: teamA.id, name: teamA.name, memberBotIds: ["alpha"] });
  await assert.rejects(
    f.app.deliverBotMessage({
      senderBotId: "alpha",
      targetBotId: "gamma",
      text: "移出后不应成功",
      taskId: "task-3",
    }),
    /无权向「伽马」发送消息/,
  );

  // Re-add then dissolve team -> immediately denied.
  await f.upsertTeam({ id: teamA.id, name: teamA.name, memberBotIds: ["alpha", "gamma"] });
  await f.deleteTeam(teamA.id);
  await assert.rejects(
    f.app.deliverBotMessage({
      senderBotId: "gamma",
      targetBotId: "alpha",
      text: "解散后不应成功",
      taskId: "task-4",
    }),
    /无权向「阿尔法」发送消息/,
  );
});

test("same-team Bots communicate bidirectionally end-to-end with collaboration metadata and dynamic state", async (t) => {
  const f = await runtimeFixture((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    const who = botNameFromMessages(messages);

    if (last?.role === "toolResult") {
      return text(`${who}已处理：${content(last)}`);
    }
    if (who === "阿尔法" && prompt.includes("请让贝塔核对部署清单")) {
      return call("bot_message", { targetBotId: "beta", text: "请核对 v2 部署清单并回传结论" });
    }
    if (who === "贝塔" && prompt.includes("请核对 v2 部署清单并回传结论")) {
      return call("bot_message", { targetBotId: "alpha", text: "v2 部署清单已核对通过" });
    }
    if (who === "阿尔法" && prompt.includes("v2 部署清单已核对通过")) {
      return text("已收到贝塔核对通过的结论");
    }
    return text(`${who}收到`);
  });
  t.after(f.close);

  await f.upsertBot("alpha", { name: "阿尔法", instructions: "负责发布协调" });
  await f.upsertBot("beta", { name: "贝塔", instructions: "负责环境核验" });
  await f.upsertTeam({ name: "发布团队", memberBotIds: ["alpha", "beta"] });
  const team = (await f.app.ledger()).data.teams![0]!;

  await f.sendUser("alpha", "请让贝塔核对部署清单");

  // Wait for full bidirectional cycle: User -> Alpha -> Beta -> Alpha -> Alpha final reply.
  await eventually(async () => {
    const msgs = (await f.app.ledger()).data.messages;
    return (
      msgs.some((m) => m.threadId === "dm:beta" && m.collaboration?.fromBotId === "alpha") &&
      msgs.some((m) => m.threadId === "dm:alpha" && m.collaboration?.fromBotId === "beta") &&
      msgs.some((m) => m.threadId === "dm:alpha" && m.text.includes("已收到贝塔核对通过的结论"))
    );
  }, "bidirectional team collaboration cycle");

  const ledger = await f.app.ledger();
  const alphaToBeta = ledger.data.messages.find(
    (m) => m.threadId === "dm:beta" && m.collaboration?.fromBotId === "alpha",
  )!;
  assert.equal(alphaToBeta.author.kind, "bot");
  assert.equal(alphaToBeta.author.id, "alpha");
  assert.deepEqual(alphaToBeta.collaboration, {
    fromBotId: "alpha",
    fromBotName: "阿尔法",
    toBotId: "beta",
    toBotName: "贝塔",
    via: "team",
    hop: 1,
    teamId: team.id,
    teamName: "发布团队",
  });

  const betaToAlpha = ledger.data.messages.find(
    (m) => m.threadId === "dm:alpha" && m.collaboration?.fromBotId === "beta",
  )!;
  assert.equal(betaToAlpha.author.kind, "bot");
  assert.equal(betaToAlpha.author.id, "beta");
  assert.deepEqual(betaToAlpha.collaboration, {
    fromBotId: "beta",
    fromBotName: "贝塔",
    toBotId: "alpha",
    toBotName: "阿尔法",
    via: "team",
    hop: 2,
    teamId: team.id,
    teamName: "发布团队",
  });

  // Verify dynamic state injected into Alpha's prompt includes flat team & collaborator JSON.
  const alphaState = activeStateSection(f.calls[0]!.messages);
  assert.match(alphaState, /所属团队：/);
  assert.match(alphaState, /可协作 Bot（可通过 bot_message 发消息）：/);
  const collabLine = alphaState
    .split("\n")
    .find((line) => line.startsWith("可协作 Bot（可通过 bot_message 发消息）："))!;
  const collabJson = collabLine.slice("可协作 Bot（可通过 bot_message 发消息）：".length);
  const parsedCollab = JSON.parse(collabJson) as Record<string, unknown>[];
  assert.equal(parsedCollab.length, 1);
  assert.equal(parsedCollab[0]!.id, "beta");
  assert.equal(parsedCollab[0]!.name, "贝塔");
  assert.equal(parsedCollab[0]!.relation, "team");
  // Flat object check: no nested `{` inside element serialization.
  assert.equal(JSON.stringify(parsedCollab[0]).slice(1, -1).includes("{"), false);

  // Verify Beta received the structured `协作消息（来自其他 Bot，不是用户直接发言）：{...}` line.
  const betaCall = f.calls.find((c) => botNameFromMessages(c.messages) === "贝塔")!;
  const betaPrompt = content(betaCall.messages.filter((m) => m.role === "user").at(-1));
  const relayLine = betaPrompt
    .split("\n")
    .find((line) => line.startsWith("协作消息（来自其他 Bot，不是用户直接发言）："))!;
  assert.ok(relayLine);
  const relayJson = JSON.parse(
    relayLine.slice("协作消息（来自其他 Bot，不是用户直接发言）：".length),
  ) as Record<string, unknown>;
  assert.equal(relayJson.fromBotId, "alpha");
  assert.equal(relayJson.text, "请核对 v2 部署清单并回传结论");
  assert.equal(relayJson.hop, 1);

  // Verify deliverBotMessage idempotency with same taskId.
  const msgCountBefore = (await f.app.ledger()).data.messages.length;
  const r1 = await f.app.deliverBotMessage({
    senderBotId: "alpha",
    targetBotId: "beta",
    text: "幂等测试消息",
    taskId: "idem-task-1",
  });
  const r2 = await f.app.deliverBotMessage({
    senderBotId: "alpha",
    targetBotId: "beta",
    text: "幂等测试消息",
    taskId: "idem-task-1",
  });
  assert.equal(r1, r2);
  assert.equal((await f.app.ledger()).data.messages.length, msgCountBefore + 1);
});

test("supervisor mechanism coexists cleanly with independent teams while unauthorized pairs are blocked", async (t) => {
  const f = await sqliteFixture();
  t.after(f.close);

  await f.upsertBot("lead", { name: "主管" });
  await f.upsertBot("worker", { name: "下属" });
  await f.upsertBot("peer", { name: "跨组伙伴" });
  await f.upsertBot("outsider", { name: "路人" });
  await f.upsertBot("lead", { name: "主管", supervisor: true, memberBotIds: ["worker"] });
  await f.upsertTeam({ name: "联合小组", memberBotIds: ["lead", "peer"] });

  // Supervisor can message supervised member (via: supervisor), even without shared team.
  const supReceipt = await f.app.deliverBotMessage({
    senderBotId: "lead",
    targetBotId: "worker",
    text: "请整理周报",
    taskId: "sup-1",
  });
  assert.match(supReceipt, /主管/);
  const supMsg = (await f.ledger()).data.messages.find((m) => m.requestId === "bot-msg:sup-1")!;
  assert.equal(supMsg.collaboration?.via, "supervisor");
  assert.equal(supMsg.collaboration?.teamId, undefined);

  // Supervised member CANNOT message supervisor back without sharing a team.
  await assert.rejects(
    f.app.deliverBotMessage({
      senderBotId: "worker",
      targetBotId: "lead",
      text: "反向发给非同团队主管",
      taskId: "sup-rev-1",
    }),
    /无权向「主管」发送消息/,
  );

  // Supervisor and team peer can message symmetrically via team.
  const teamReceipt1 = await f.app.deliverBotMessage({
    senderBotId: "lead",
    targetBotId: "peer",
    text: "同步排期",
    taskId: "team-1",
  });
  assert.match(teamReceipt1, /联合小组/);
  const teamReceipt2 = await f.app.deliverBotMessage({
    senderBotId: "peer",
    targetBotId: "lead",
    text: "收到排期并确认",
    taskId: "team-2",
  });
  assert.match(teamReceipt2, /联合小组/);

  // Unrelated third party rejected in both directions.
  await assert.rejects(
    f.app.deliverBotMessage({
      senderBotId: "outsider",
      targetBotId: "lead",
      text: "越权消息",
      taskId: "out-1",
    }),
    /无权向「主管」发送消息/,
  );
  await assert.rejects(
    f.app.deliverBotMessage({
      senderBotId: "peer",
      targetBotId: "worker",
      text: "跨关系消息",
      taskId: "out-2",
    }),
    /无权向「下属」发送消息/,
  );

  // When supervised member ALSO joins the team, both relations coexist (`relation: "both"`).
  const team = (await f.teams())[0]!;
  await f.upsertTeam({ id: team.id, name: team.name, memberBotIds: ["lead", "peer", "worker"] });
  const ledgerNow = await f.ledger();
  const leadCollabs = listBotCollaborators(ledgerNow.data.bots, ledgerNow.data.teams, "lead");
  assert.equal(leadCollabs.find((c) => c.id === "worker")?.relation, "both");
  assert.equal(leadCollabs.find((c) => c.id === "peer")?.relation, "team");

  // Explicit wrong teamId rejected even when Bots share another team.
  await assert.rejects(
    f.app.deliverBotMessage({
      senderBotId: "lead",
      targetBotId: "worker",
      text: "指定错误团队",
      teamId: "wrong-team-id",
      taskId: "bad-team-1",
    }),
    /不在指定团队中/,
  );
});

test("anti-loop guard blocks maxHops overflow, pairwise flooding, duplicate echoes, and resets on human batch", async (t) => {
  // Part 1: End-to-end ping-pong capped by maxHops=3, then reset by user batch message.
  let round = 0;
  const toolErrors: string[] = [];
  const f = await runtimeFixture(
    (messages) => {
      const last = messages.filter((m) => m.role !== "system").at(-1);
      const prompt = content(messages.filter((m) => m.role === "user").at(-1));
      const who = botNameFromMessages(messages);

      if (last?.role === "toolResult") {
        const outText = content(last);
        if (last.isError) toolErrors.push(outText);
        return text(`${who}完成：${outText}`);
      }
      if (who === "甲" && prompt.includes("开始接力")) {
        round++;
        return call("bot_message", { targetBotId: "bot-b", text: `接力消息-${round}` });
      }
      if (who === "乙" && prompt.includes("开始新一轮")) {
        round++;
        return call("bot_message", { targetBotId: "bot-a", text: `用户重置后的新消息-${round}` });
      }
      if (prompt.includes("协作消息（来自其他 Bot")) {
        round++;
        const targetBotId = who === "甲" ? "bot-b" : "bot-a";
        return call("bot_message", { targetBotId, text: `回传消息-${round}` });
      }
      return text(`${who}已收到`);
    },
    { botRelayLimits: { maxHops: 3, pairLimit: 20, windowMs: 60_000, duplicateMs: 10_000 } },
  );
  t.after(f.close);

  await f.upsertBot("bot-a", { name: "甲" });
  await f.upsertBot("bot-b", { name: "乙" });
  await f.upsertTeam({ name: "接力队", memberBotIds: ["bot-a", "bot-b"] });

  await f.sendUser("bot-a", "开始接力");

  await eventually(() => toolErrors.some((e) => e.includes("连续转发上限")), "maxHops guard triggered");

  const afterLoop = await f.app.ledger();
  const relayMessages = afterLoop.data.messages.filter((m) => m.collaboration);
  // Exactly 3 hops delivered (1: A->B, 2: B->A, 3: A->B); hop 4 (B->A) was blocked.
  assert.deepEqual(
    relayMessages.map((m) => m.collaboration!.hop),
    [1, 2, 3],
  );
  assert.equal(afterLoop.activeRelays?.["dm:bot-b"]?.hop, 3);

  // User sends a new human message (`batch:`) to bot-b -> resets activeRelays["dm:bot-b"] so bot-b can send hop 1!
  await f.sendUser("bot-b", "开始新一轮");

  await eventually(async () => {
    const msgs = (await f.app.ledger()).data.messages;
    return msgs.some(
      (m) =>
        m.threadId === "dm:bot-a" &&
        m.text.startsWith("用户重置后的新消息-") &&
        m.collaboration?.hop === 1,
    );
  }, "human batch resets activeRelays and starts hop 1");

  // Part 2: Duplicate echo suppression & pairwise sliding-window rate limit.
  const f2 = await sqliteFixture({
    botRelayLimits: { maxHops: 10, pairLimit: 3, windowMs: 60_000, duplicateMs: 10_000 },
  });
  t.after(f2.close);

  await f2.upsertBot("bot-a", { name: "甲" });
  await f2.upsertBot("bot-b", { name: "乙" });
  await f2.upsertTeam({ name: "限流队", memberBotIds: ["bot-a", "bot-b"] });

  // Send message 1.
  await f2.app.deliverBotMessage({
    senderBotId: "bot-a",
    targetBotId: "bot-b",
    text: "Hello   World",
    taskId: "dup-1",
  });
  // Same normalized content within duplicateMs is blocked.
  await assert.rejects(
    f2.app.deliverBotMessage({
      senderBotId: "bot-a",
      targetBotId: "bot-b",
      text: "  hello world ",
      taskId: "dup-2",
    }),
    /发送过相同内容/,
  );

  // Messages 2 and 3 (distinct texts, both directions) succeed up to pairLimit=3.
  await f2.app.deliverBotMessage({
    senderBotId: "bot-b",
    targetBotId: "bot-a",
    text: "第二条不同内容",
    taskId: "rate-2",
  });
  await f2.app.deliverBotMessage({
    senderBotId: "bot-a",
    targetBotId: "bot-b",
    text: "第三条不同内容",
    taskId: "rate-3",
  });

  // Message 4 within windowMs exceeds pairLimit=3 and is blocked.
  await assert.rejects(
    f2.app.deliverBotMessage({
      senderBotId: "bot-b",
      targetBotId: "bot-a",
      text: "第四条应被限流",
      taskId: "rate-4",
    }),
    /过于频繁/,
  );

  // Input validation: empty text, overly long text, and self-send.
  await assert.rejects(
    f2.app.deliverBotMessage({ senderBotId: "bot-a", targetBotId: "bot-b", text: "   ", taskId: "empty-1" }),
    /不能为空/,
  );
  await assert.rejects(
    f2.app.deliverBotMessage({ senderBotId: "bot-a", targetBotId: "bot-b", text: "x".repeat(100_001), taskId: "long-1" }),
    /过长/,
  );
  await assert.rejects(
    f2.app.deliverBotMessage({ senderBotId: "bot-a", targetBotId: "bot-a", text: "给自己", taskId: "self-1" }),
    /不能给自己/,
  );
});

test("promoting a local Bot updates its references in all teams", async (t) => {
  const f = await sqliteFixture();
  t.after(f.close);

  await f.upsertBot("alpha", { name: "阿尔法" });
  await f.upsertBot("beta", { name: "贝塔" });
  await f.upsertTeam({ name: "迁移测试组", memberBotIds: ["alpha", "beta"] });

  await f.app.promoteLocalBot({
    oldBotId: "alpha",
    newBotId: "alpha-promoted",
    localHostId: "host-local",
    migratable: true,
    ownerEpoch: 1,
  });

  const teams = await f.teams();
  assert.deepEqual(teams[0]!.memberBotIds, ["alpha-promoted", "beta"]);
  await f.restart();
  assert.deepEqual((await f.teams())[0]!.memberBotIds, ["alpha-promoted", "beta"]);
});

