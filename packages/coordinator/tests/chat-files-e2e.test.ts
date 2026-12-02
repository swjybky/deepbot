import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DeepBotApp } from "../../agent/src/runtime/app.ts";
import { savedChatFilePath } from "../../agent/src/runtime/chat-files.ts";
import { startT3Fixture } from "../../agent/test/fixtures/t3-mcp.mjs";
import { createDeterministicTestModels } from "../../agent/test/multihost-models.ts";
import type { AgentMessage, HostMessage } from "../../agent/src/protocol.ts";
import { T3CodeConnector } from "../../agent/src/connectors/t3code.ts";
import { CoordinatorServer } from "../src/server.ts";

async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 15_000;
  do {
    const found = await read();
    if (found !== undefined) return found;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for chat or assignment");
}

test("chat attachments reach the Bot owner and are staged before a remote executor receives paths", async t => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-chat-files-"));
  const project = join(root, "t3-project");
  mkdirSync(project);
  const coordinator = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  const t3 = await startT3Fixture({ root: project, token: "test-dispatch" });
  const model = createDeterministicTestModels("attachments");
  const apps: DeepBotApp[] = [];
  t.after(async () => {
    await Promise.all(apps.map(app => app.close()));
    await coordinator.close();
    await t3.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { baseUrl: coordinatorUrl } = await coordinator.start();
  const email = "chat-files@example.test", password = "synthetic-only";
  coordinator.auth.provisionAccount(email, password);
  const open = async (name: string, events: AgentMessage[]) => {
    const dataDir = join(root, name);
    const env = { DEEPBOT_HOST_GUARD_DIR: join(root, "guard-" + name) };
    const app = await DeepBotApp.open({
      dataDir, models: model.models, provider: "test", modelId: "test-model",
      emit: event => events.push(event), hostGuardEnv: env, multihost: { env },
      ...(name === "executor" ? { connectors: [new T3CodeConnector({ dataDir, url: t3.url, token: "test-dispatch" })] } : {}),
    });
    apps.push(app);
    await app.command({ type: "account.login", requestId: "login-" + name, coordinatorUrl, email, password, deviceLabel: name });
    return app;
  };
  const owner = await open("owner", []);
  const executorEvents: AgentMessage[] = [];
  const executor = await open("executor", executorEvents);
  await owner.command({ type: "bot.upsert", requestId: "create-file-bot", bot: { id: "file-bot", name: "附件验证" } });
  const peer = await until(() => executorEvents.findLast(e => e.type === "snapshot")?.snapshot.bots.find(bot =>
    bot.name === "附件验证" && bot.ownershipStatus === "remote_online"));
  const text = "<script>ATTACHMENT_CONTENT_MUST_STAY_OUT_OF_CHAT</script>";
  const samples = [
    { name: "测试 页面.html", bytes: Buffer.from(text) },
    { name: "压缩包.zip", bytes: Buffer.alloc(290_000, 0xaa) },
    { name: "空文件", bytes: Buffer.alloc(0) },
  ];
  const cmd: HostMessage = {
    type: "message.send-files", requestId: "chat-upload", botId: peer.id, threadId: peer.threadId, text: "",
    files: samples.map(file => ({ name: file.name, data: file.bytes.toString("base64") })),
  };
  await executor.command(cmd);
  await executor.command(cmd);
  const ledger = await owner.ledgerSnapshot();
  const received = ledger.data.messages.filter(message => message.text === "" && message.files?.length);
  assert.equal(received.length, 1);
  const [message] = received;
  const files = message!.files!;
  const paths = files.map(file => savedChatFilePath(owner.workspaceOf("file-bot"), file));
  for (const [index, path] of paths.entries()) assert.deepEqual(readFileSync(path), samples[index]!.bytes);

  const local = await owner.createWork("file-bot", {
    title: "本机派单", goal: "验证本机文件路径", criteria: ["收到文件路径"], sourceMessageIds: [message!.id],
  }, "attachments-local");
  await until(async () => (await owner.ledgerSnapshot()).data.assignments.find(a => a.workId === local.id)?.sessionRef);
  const selfPrompt = await until(() => model.requests.flat().find(entry => entry.role === "user" && JSON.stringify(entry).includes("目标：验证本机文件路径")));
  for (const path of paths) assert.ok(JSON.stringify(selfPrompt).includes(path));
  assert.ok(model.requests.some(turn => JSON.stringify(turn).includes("savedFiles")));
  assert.ok(model.requests.every(turn => !JSON.stringify(turn).includes("ATTACHMENT_CONTENT_MUST_STAY_OUT_OF_CHAT")));

  await owner.command({ type: "connector.t3.save", requestId: "pair-executor", name: "远端验证", url: t3.url, token: "test-dispatch", runtimeMode: "full-access" });
  const remote = await until(async () => (await owner.ledgerSnapshot()).data.connectors.find(c => c.name === "远端验证" && c.available));
  const scope = { assignee: remote.id, t3ProjectId: "p1", sourceMessageIds: [message!.id], criteria: ["收到文件路径"] };

  // The executor is available but DeepBot on its host is offline. A local path must never be dispatched.
  await executor.command({ type: "account.logout", requestId: "offline-executor" });
  const offline = await owner.createWork("file-bot", { ...scope, title: "离线派单", goal: "等待远端附件保存" }, "attachments-offline");
  await until(async () => (await owner.ledgerSnapshot()).data.assignments.find(a => a.workId === offline.id && a.outcome === "failed"));
  assert.equal(t3.state.launches, 0);

  await executor.command({ type: "account.login", requestId: "online-executor", coordinatorUrl, email, password, deviceLabel: "executor" });
  await until(() => executorEvents.findLast(e => e.type === "snapshot")?.snapshot.bots.find(bot =>
    bot.name === "附件验证" && bot.ownershipStatus === "remote_online"));
  const work = await owner.createWork("file-bot", { ...scope, title: "远端派单", goal: "验证远端文件路径" }, "attachments-remote");
  await until(async () => (await owner.ledgerSnapshot()).data.assignments.find(a => a.workId === work.id)?.sessionRef);
  const prompt = t3.state.launchRequests[0]!.message as string;
  const targetPaths = prompt.split("附件路径：\n")[1]!.split("\n").map(line => line.slice(2));
  assert.equal(targetPaths.length, paths.length);
  for (const [index, path] of targetPaths.entries()) {
    assert.ok(path.startsWith(join(root, "executor", "bots")));
    assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"), files[index]!.id);
    assert.ok(!prompt.includes(paths[index]!));
  }
  assert.ok(!prompt.includes("ATTACHMENT_CONTENT_MUST_STAY_OUT_OF_CHAT"));
});
