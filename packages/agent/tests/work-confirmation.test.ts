import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";
import { createDeterministicTestModels } from "../test/multihost-models.ts";

async function openApp(t: TestContext, options?: Parameters<typeof createDeterministicTestModels>[1]) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-work-confirmation-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dataDir, "guard") };
  const app = await DeepBotApp.open({
    dataDir, storage: new MemoryStorage(), models: createDeterministicTestModels("work", options).models,
    provider: "test", modelId: "test-model", tickMs: 20, debounceMs: 10, hostGuardEnv: env, multihost: { env },
  });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  return app;
}

test("a reply to a forwarded question resumes its original work through review and delivery", async t => {
  const app = await openApp(t, { script: ({ prompt, toolResults }) => {
    if (toolResults) return;
    const text = prompt.split("\n\n当前事项看板：")[0]!;
    const name = text.includes("清单甲") ? "清单甲" : "清单乙";
    if (text.startsWith("Bot：小菜") && text.includes("目标：核对清单")) {
      return [{ type: "toolCall" as const, id: "worker-" + name, name: "report_question", arguments: { question: name + "需要确认" } }];
    }
    if (text.includes("派活结构化汇报") && text.includes('"kind":"question"')) {
      return [{ type: "toolCall" as const, id: "ask-" + name, name: "ask", arguments: { question: name + "继续吗？", options: ["继续"] } }];
    }
    return [{ type: "text" as const, text: "已核对" }];
  } });
  async function openWaiting(title: string) {
    const work = await app.createWork("xiaocai", { title, goal: "核对" + title, criteria: ["清单已核对"], assignee: "self" }, title);
    await t.waitFor(async () => assert.ok((await app.ledgerSnapshot()).data.messages.some(m => m.kind === "ask" && m.text === title + "继续吗？")), { timeout: 10000 });
    return work;
  }
  const first = await openWaiting("清单甲");
  const second = await openWaiting("清单乙");
  const before = (await app.ledgerSnapshot()).data;
  const question = before.messages.find(m => m.kind === "ask" && m.text === "清单甲继续吗？")!;
  const card = before.attentions.find(a => a.id === question.attentionId)!;
  assert.equal(card.workId, first.id);
  assert.equal(card.assignmentId, first.assignmentId);
  assert.equal(question.workId, first.id);
  assert.deepEqual(before.works.map(w => w.phase), ["waiting", "waiting"]);

  const reply = { type: "message.send" as const, requestId: "confirm-first", botId: "xiaocai", threadId: first.threadId, replyTo: question.id, text: "继续" };
  await app.command(reply);
  await app.command(reply);
  await t.waitFor(async () => assert.equal((await app.ledgerSnapshot()).data.works.find(w => w.id === first.id)?.phase, "review"), { timeout: 10000 });
  await app.reviewWork(first.id, true, ["已核对"], "清单甲已交付", "deliver-first");
  const after = (await app.ledgerSnapshot()).data;
  const answers = after.messages.filter(m => m.attentionReplyTo === card.id);
  assert.deepEqual(answers.map(m => [m.workId, m.text]), [[first.id, "继续"]]);
  assert.equal(after.assignments.find(a => a.id === first.assignmentId)?.inputIds.filter(id => id === reply.requestId).length, 1);
  assert.equal(after.works.find(w => w.id === first.id)?.state, "ended");
  assert.equal(after.works.find(w => w.id === second.id)?.phase, "waiting");
  assert.deepEqual(after.messages.filter(m => m.workRole === "delivery").map(m => m.workId), [first.id]);
  assert.deepEqual(after.attentions.filter(a => a.state === "open").map(a => a.workId), [second.id]);

  await app.command({ type: "message.send", requestId: "confirm-second", botId: "xiaocai", threadId: second.threadId, text: "继续" });
  await t.waitFor(async () => assert.equal((await app.ledgerSnapshot()).data.works.find(w => w.id === second.id)?.phase, "review"), { timeout: 10000 });
  assert.equal((await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "confirm-second")?.workId, second.id);
});

test("a finished assignment retires its outstanding confirmation before ordinary chat arrives", async t => {
  const app = await openApp(t);
  const work = await app.createWork("xiaocai", { title: "核对", goal: "核对", criteria: ["完整"], assignee: "self" }, "confirm");
  await t.waitFor(async () => assert.equal((await app.ledgerSnapshot()).data.works[0]?.phase, "review"), { timeout: 10000 });
  const conversationId = (await app.ledgerSnapshot()).data.threads[0]!.conversationId;
  const ask = app.frontBridge.map(f => f(conversationId, () => "ask-turn")).find(tool => tool.name === "ask")!;
  await ask.execute({ workId: work.id, question: "还要继续吗？" }, "first");
  const ready = { id: "completed-independently", assignmentId: work.assignmentId!, kind: "ready" as const, text: "已经核对", createdAt: Date.now() };
  await app.acceptReport(ready);
  await app.reviewWork(work.id, true, ["完整"], "已经核对", "review");
  const card = (await app.ledgerSnapshot()).data.attentions[0]!;
  assert.equal(card.state, "resolved");
  assert.equal(card.answeredVia, undefined);
  await app.command({ type: "message.send", requestId: "ordinary", botId: "xiaocai", threadId: work.threadId, text: "今天有什么安排？" });
  const later = (await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "ordinary")!;
  assert.equal(later.attentionReplyTo, undefined);
  assert.equal(later.workId, undefined);
  await assert.rejects(ask.execute({ workId: work.id, question: "过期的确认" }, "stale"), /派工已结束/);
});

test("a question follows a work-scoped user message while an independent chat question stays independent", async t => {
  const app = await openApp(t, { script: ({ prompt, toolResults }) => {
    const message = prompt.split("\n\n当前事项看板：")[0] ?? "";
    if (toolResults || !message.includes('"messageId"')) return;
    const question = message.includes("询问清单范围") ? "确认清单范围？" : message.includes("询问称呼") ? "该怎么称呼？" : undefined;
    return question ? [{ type: "toolCall", id: "ask", name: "ask", arguments: { question } }] : undefined;
  } });
  const work = await app.createWork("xiaocai", { title: "清单", goal: "核对清单", criteria: ["齐全"], assignee: "self" }, "scoped");
  await t.waitFor(async () => assert.equal((await app.ledgerSnapshot()).data.works[0]?.phase, "review"), { timeout: 10000 });
  await app.command({ type: "message.send", requestId: "name", botId: "xiaocai", threadId: work.threadId, text: "询问称呼" });
  await t.waitFor(async () => assert.ok((await app.ledgerSnapshot()).data.attentions.length), { timeout: 10000 });
  const standaloneState = (await app.ledgerSnapshot()).data;
  const standalone = standaloneState.attentions[0]!;
  assert.equal(standalone.workId, undefined);
  assert.equal(standalone.assignmentId, undefined);
  assert.equal(standaloneState.messages.find(m => m.kind === "ask" && m.attentionId === standalone.id)!.workId, undefined);
  await app.command({ type: "attention.reply", requestId: "name-answer", attentionId: standalone.id, value: "小波" });
  await app.command({ type: "message.send", requestId: "scope", botId: "xiaocai", threadId: work.threadId, workId: work.id, text: "询问清单范围" });
  await t.waitFor(async () => assert.ok((await app.ledgerSnapshot()).data.attentions.some(a => a.question === "确认清单范围？")), { timeout: 10000 });
  const scopedState = (await app.ledgerSnapshot()).data;
  const scoped = scopedState.attentions.find(a => a.question === "确认清单范围？")!;
  assert.equal(scoped.workId, work.id);
  assert.equal(scoped.assignmentId, work.assignmentId);
  assert.equal(scopedState.messages.find(m => m.kind === "ask" && m.attentionId === scoped.id)!.workId, work.id);
});

for (const firstSource of ["same work", "another work", "ordinary chat"] as const) {
  test(`a question after a second batch steers a running tool retains only a common work scope (${firstSource})`, async t => {
    const app = await openApp(t, { script: ({ prompt, toolResults }) => {
      const batch = prompt.split("\n\n当前事项看板：")[0]!;
      if (!toolResults && batch.includes("第一批用户消息"))
        return [{ type: "toolCall", id: "say", name: "say", arguments: { text: "正在核对" } }];
      if (batch.includes("第二批用户消息"))
        return [{ type: "toolCall", id: "ask", name: "ask", arguments: { question: "两条消息都确认吗？" } }];
      return undefined;
    } });
    const create = (title: string) => app.createWork("xiaocai", { title, goal: title, criteria: ["完整"], assignee: "self" }, title);
    const work = await create("清单甲");
    const first = firstSource === "another work" ? await create("清单乙") : firstSource === "same work" ? work : undefined;
    await t.waitFor(async () => assert.ok((await app.ledgerSnapshot()).data.works.every(w => w.phase === "review")), { timeout: 10000 });
    const send = { type: "message.send" as const, botId: "xiaocai", threadId: work.threadId };
    const prepare = app.prepareOutboundHostedImages.bind(app);
    t.mock.method(app, "prepareOutboundHostedImages", async (input: Parameters<typeof prepare>[0]) => {
      if (input.text === "正在核对") {
        await app.command({ ...send, requestId: "second-batch", text: "第二批用户消息", workId: work.id });
        await t.waitFor(async () => {
          const ledger = await app.ledgerSnapshot();
          const second = ledger.data.messages.find(m => m.requestId === "second-batch")!;
          assert.deepEqual(ledger.activeSources?.[work.threadId], [second.id]);
        }, { timeout: 10000 });
      }
      return prepare(input);
    });
    await app.command({ ...send, requestId: "first-batch", text: "第一批用户消息", ...(first ? { workId: first.id } : {}) });
    await t.waitFor(async () => assert.ok((await app.ledgerSnapshot()).data.attentions.some(a => a.question === "两条消息都确认吗？")), { timeout: 10000 });
    const state = (await app.ledgerSnapshot()).data;
    const card = state.attentions.find(a => a.question === "两条消息都确认吗？")!;
    const expected = firstSource === "same work" ? work : undefined;
    assert.equal(card.workId, expected?.id);
    assert.equal(card.assignmentId, expected?.assignmentId);
    assert.equal(state.messages.find(m => m.kind === "ask" && m.attentionId === card.id)!.workId, expected?.id);
  });
}
