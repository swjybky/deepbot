import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, Model } from "@earendil-works/pi-ai";
import { defaultSettings, emptySnapshot } from "../src/defaults.ts";
import { compactDirectory, readSummary, receiveDirectory } from "../src/multihost/peer-directory.ts";
import type { Bot, Message } from "../src/protocol.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { migrateLedger } from "../src/runtime/app-setup.ts";
import { addMessage, type Ledger } from "../src/work/ledger.ts";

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
  const stream = () => new AssistantMessageEventStream();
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
  return models;
}

function makeBot(id: string, fields: Partial<Bot> = {}): Bot {
  return {
    id,
    threadId: `dm:${id}`,
    name: id,
    shape: "jelly",
    color: "#E04A58",
    instructions: "",
    modelConfigId: "default",
    folders: [],
    workspace: `/tmp/${id}`,
    ...fields,
  };
}

function makeLedger(bots: Bot[], messages: Message[] = []): Ledger {
  return {
    seq: 1,
    data: {
      ...emptySnapshot(),
      settings: defaultSettings(),
      bots,
      messages,
    },
    inbox: [],
    requests: {},
  };
}

test("addMessage increments bot.unreadCount only for bot replies newer than readAt and ignores user messages", () => {
  const bot = makeBot("b1", { readAt: 100 });
  const ledger = makeLedger([bot]);

  // User message never increments unreadCount.
  addMessage(ledger, {
    threadId: "dm:b1",
    author: { kind: "person", id: "me" },
    kind: "text",
    text: "hi",
    requestId: "u1",
  });
  assert.equal(bot.unreadCount, undefined);

  // 105 Bot replies push unreadCount to 105.
  for (let i = 1; i <= 105; i++) {
    addMessage(ledger, {
      threadId: "dm:b1",
      author: { kind: "bot", id: "b1" },
      kind: "text",
      text: `reply ${i}`,
      requestId: `r-${i}`,
    });
  }
  assert.equal(bot.unreadCount, 105);
  assert.ok((bot.lastReplyAt ?? 0) > 100);
});

test("migrateLedger backfills unreadCount for unread bots and clears stale unreadCount for read bots", () => {
  const readBot = makeBot("read-bot", { readAt: 500, lastReplyAt: 400, unreadCount: 7 });
  const unreadBot = makeBot("unread-bot", { readAt: 100, lastReplyAt: 300 });
  const legacyNoReadAt = makeBot("legacy-bot", { lastReplyAt: 250 });
  const ledger = makeLedger(
    [readBot, unreadBot, legacyNoReadAt],
    [
      { id: "m1", threadId: "dm:unread-bot", author: { kind: "bot", id: "unread-bot" }, kind: "text", text: "old", createdAt: 90, requestId: "m1" },
      { id: "m2", threadId: "dm:unread-bot", author: { kind: "bot", id: "unread-bot" }, kind: "text", text: "new1", createdAt: 200, requestId: "m2" },
      { id: "m3", threadId: "dm:unread-bot", author: { kind: "bot", id: "unread-bot" }, kind: "text", text: "new2", createdAt: 300, requestId: "m3" },
      { id: "m4", threadId: "dm:unread-bot", author: { kind: "person", id: "me" }, kind: "text", text: "user", createdAt: 310, requestId: "m4" },
    ],
  );

  migrateLedger(ledger, (id) => `/tmp/${id}`);
  assert.equal(readBot.unreadCount, undefined);
  assert.equal(unreadBot.unreadCount, 2);
  assert.equal(legacyNoReadAt.readAt, 250);
  assert.equal(legacyNoReadAt.unreadCount, undefined);
});

test("readSummary and directory projection preserve valid positive unreadCount and drop zero or malformed values", () => {
  assert.deepEqual(readSummary({ readAt: 100, unreadCount: 12 }), { readAt: 100, unreadCount: 12 });
  assert.deepEqual(readSummary({ readAt: 100, unreadCount: 0 }), { readAt: 100 });
  assert.deepEqual(readSummary({ readAt: 100, unreadCount: -3 }), { readAt: 100 });
  assert.deepEqual(readSummary({ readAt: 100, unreadCount: 1.5 }), { readAt: 100 });

  const bot = makeBot("sync-bot", { readAt: 100, lastReplyAt: 200, unreadCount: 105 });
  const view = {
    hostId: "host-a",
    hostLabel: "Host A",
    seq: 2,
    bots: [bot],
    threads: [{ id: bot.threadId, kind: "dm" as const, members: [{ kind: "bot" as const, id: bot.id }], conversationId: "" }],
    messages: [],
    works: [],
    assignments: [],
    attentions: [],
    artifacts: [],
    rules: [],
    routines: [],
    memories: [],
    typing: {},
    errors: {},
  };
  const compact = compactDirectory(view, "req-1");
  assert.equal(compact.bots[0]?.unreadCount, 105);
  const received = receiveDirectory("host-a", view);
  assert.equal(received.bots[0]?.unreadCount, 105);
});

test("bot.read clears unreadCount when readAt reaches lastReplyAt and preserves unreadCount on markedUnread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-unread-count-"));
  const guardDir = join(dir, "guard");
  const app = await DeepBotApp.open({
    dataDir: dir,
    models: createTestModels(),
    provider: "test",
    modelId: "test-model",
    tickMs: 60_000,
    debounceMs: 60_000,
    hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir },
    multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } },
    emit: () => {},
  });
  try {
    const snap0 = await app.ledgerSnapshot();
    const xiaocai = snap0.data.bots.find((b) => b.id === "xiaocai")!;
    assert.ok(xiaocai);

    // Seed 12 unread bot replies directly via ledger transaction.
    await app.mutate((l) => {
      const b = l.data.bots.find((item) => item.id === "xiaocai")!;
      b.readAt = 100;
      for (let i = 1; i <= 12; i++) {
        addMessage(l, {
          threadId: b.threadId,
          author: { kind: "bot", id: b.id },
          kind: "text",
          text: `未读消息 ${i}`,
          requestId: `seed-unread-${i}`,
        });
      }
    });

    const snapUnread = await app.ledgerSnapshot();
    const botUnread = snapUnread.data.bots.find((b) => b.id === "xiaocai")!;
    assert.equal(botUnread.unreadCount, 12);

    // Marking read up to lastReplyAt clears unreadCount.
    await app.command({
      type: "bot.read",
      requestId: "read-all",
      botId: "xiaocai",
      readAt: botUnread.lastReplyAt!,
      markedUnread: false,
    });
    const snapRead = await app.ledgerSnapshot();
    const botRead = snapRead.data.bots.find((b) => b.id === "xiaocai")!;
    assert.equal(botRead.unreadCount, undefined);
    assert.equal(botRead.markedUnread, undefined);

    // Manual markUnread persists markedUnread without forging unreadCount.
    await app.command({
      type: "bot.read",
      requestId: "mark-unread",
      botId: "xiaocai",
      markedUnread: true,
    });
    const snapMarked = await app.ledgerSnapshot();
    const botMarked = snapMarked.data.bots.find((b) => b.id === "xiaocai")!;
    assert.equal(botMarked.markedUnread, true);
    assert.equal(botMarked.unreadCount, undefined);

    // Subsequent bot replies after clearing read state accumulate fresh unreadCount from 1 -> 2,
    // and another explicit bot.read clears both unreadCount and markedUnread.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await app.mutate((l) => {
      const b = l.data.bots.find((item) => item.id === "xiaocai")!;
      addMessage(l, {
        threadId: b.threadId,
        author: { kind: "bot", id: b.id },
        kind: "text",
        text: "after-read-1",
        requestId: "after-read-1",
      });
      addMessage(l, {
        threadId: b.threadId,
        author: { kind: "bot", id: b.id },
        kind: "text",
        text: "after-read-2",
        requestId: "after-read-2",
      });
    });
    const botAccumulated = (await app.ledgerSnapshot()).data.bots.find((b) => b.id === "xiaocai")!;
    assert.equal(botAccumulated.unreadCount, 2);

    await app.command({
      type: "bot.read",
      requestId: "mark-read-second",
      botId: "xiaocai",
      readAt: botAccumulated.lastReplyAt!,
      markedUnread: false,
    });
    const botClearedAgain = (await app.ledgerSnapshot()).data.bots.find((b) => b.id === "xiaocai")!;
    assert.equal(botClearedAgain.unreadCount, undefined);
    assert.equal(botClearedAgain.markedUnread, undefined);
    assert.equal(botClearedAgain.readAt, botAccumulated.lastReplyAt);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
