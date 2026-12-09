import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";
import { BridgeMcpServer } from "../src/runtime/bridge-mcp.ts";
import { createDeterministicTestModels } from "../test/multihost-models.ts";

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-bridge-operation-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dataDir, "guard") };
  const app = new DeepBotApp({
    dataDir, models: createDeterministicTestModels("bridge").models, provider: "test", modelId: "test-model",
    storage: new MemoryStorage(), hostGuardEnv: env, multihost: { env },
  });
  const server = new BridgeMcpServer();
  t.after(async () => {
    await server.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  // Keep queued inputs observable until the assertions read the ledger.
  t.mock.method(app, "wakePump", () => {});
  await app.start();
  const conversationId = (await app.ledger()).data.threads[0]!.conversationId;
  const tools = app.frontBridge.map(factory => factory(conversationId, () => "same-front-turn"));
  const session = await server.openSession({ tools: () => tools });
  const headers = Object.fromEntries(session.mcpServer.headers.map(h => [h.name, h.value]));
  let rpcId = 0;
  async function call(name: string, args: Record<string, unknown>) {
    const response = await fetch(session.mcpServer.url, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { result?: { isError?: boolean; content: { text: string }[] } };
    assert.ok(body.result);
    assert.notEqual(body.result.isError, true, body.result.content[0]?.text);
    return session.peekCalls().at(-1)!;
  }
  async function replay(record: Awaited<ReturnType<typeof call>>) {
    const tool = tools.find(tool => tool.name === record.name)!;
    await tool.execute(record.args, record.callId);
  }
  return { app, call, replay };
}

const workArgs = (title: string) => ({ title, goal: title, criteria: ["核对结果"], reply: title, assignee: "self" });

test("same-turn MCP work_start creates both works and replay preserves the original", async t => {
  const { app, call, replay } = await fixture(t);
  const first = await call("work_start", workArgs("甲"));
  const second = await call("work_start", workArgs("乙"));
  assert.notEqual(first.callId, second.callId);
  await replay(first);
  const { works, messages } = (await app.ledger()).data;
  assert.deepEqual(works.map(w => w.title).sort(), ["乙", "甲"]);
  assert.deepEqual(messages.filter(m => m.workId).map(m => m.text).sort(), ["乙", "甲"]);
});

test("same-turn MCP work_send queues both inputs with separate receipts and replay enqueues nothing", async t => {
  const { app, call, replay } = await fixture(t);
  const work = await app.createWork("xiaocai", workArgs("事项"), "seed");
  const args = (text: string) => ({ workId: work.id, text, reply: `已排队：${text}` });
  const first = await call("work_send", args("补充甲"));
  await call("work_send", args("补充乙"));
  await replay(first);
  const ledger = await app.ledger();
  assert.deepEqual(ledger.effects.filter(e => e.kind === "send").map(e => e.text), ["补充甲", "补充乙"]);
  assert.deepEqual(ledger.data.messages.filter(m => m.text.startsWith("已排队")).map(m => m.text), ["已排队：补充甲", "已排队：补充乙"]);
});

test("same-turn MCP work_review delivers each reviewed work once even when the first call is replayed", async t => {
  const { app, call, replay } = await fixture(t);
  const review = async (title: string) => {
    const work = await app.createWork("xiaocai", workArgs(title), title);
    await t.waitFor(async () => assert.equal((await app.ledger()).data.works.find(w => w.id === work.id)?.phase, "review"));
    return call("work_review", { workId: work.id, accepted: true, checks: ["已核对"], reply: `交付${title}` });
  };
  const first = await review("甲");
  await review("乙");
  await replay(first);
  const { works, messages } = (await app.ledger()).data;
  assert.deepEqual(works.map(w => w.phase), ["done", "done"]);
  assert.deepEqual(messages.filter(m => m.kind === "result").map(m => m.text), ["交付甲", "交付乙"]);
});
