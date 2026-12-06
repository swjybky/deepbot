import { expect, open, test } from "nsh/test";
const shot = async (app: { screenshot(path?: string | null): Promise<Uint8Array> }, path: string) => {
 try { await app.screenshot(path); }
 catch (error) { if (!String(error).includes("a screenshot needs a real platform")) throw error; }
};
test("executor page renders self's settings and commits a change", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 800, platform: "linux", host: { params: { executorPage: true } } });
 await app.press("id:self-configure");
 await app.waitFor("id:executor-thinking");
 await app.wait(500);
 expect(app.shows("text:Bot 自己")).toBe(true);
 expect(app.shows("text:/SKILL\\.md/")).toBe(true);
 await shot(app, "/tmp/deepbot-executor-page.png");
 await app.press("id:executor-context"); await app.wait(300);
 await shot(app, "/tmp/deepbot-executor-context-menu.png");
 await app.press("text:1M"); await app.wait(300);
 await app.press("label:图片输入"); await app.wait(500);
 const updates = JSON.parse(app.storage().commands ?? "[]").filter((c: { type: string }) => c.type === "settings.update");
 expect(updates.slice(-1)[0]).toMatchObject({ settings: { executor: { contextWindow: 1000000, images: false } } });
 await shot(app, "/tmp/deepbot-executor-after.png");
 await app.press("id:self-configure");
 expect(app.shows("id:connector-self >> text:1M")).toBe(true);
 expect(app.shows("id:connector-self >> text:关 · 开")).toBe(true);
});

test("executor and tool pages keep their own tiles and drafts", async () => {
 const app = await open("../FixtureApp.tsx", {
  width: 1280, height: 800, platform: "linux", host: { params: { executorPage: true, emptyMcp: true } },
 });
 await app.waitFor("id:executor-grid-row-0 >> id:connector-t3code");
 expect(app.shows("id:executor-grid-row-0 >> id:connector-herdr")).toBe(true);
 expect(app.shows("id:executor-grid-row-1 >> id:executor-add >> text:远端 T3 Code")).toBe(true);
 expect(app.shows("id:executor-grid >> id:connector-self")).toBe(false);
 expect(app.shows("id:connector-acp:codex")).toBe(false);
 expect(app.shows("id:settings-connections")).toBe(false);
 expect(app.shows("id:mcp-grid")).toBe(false);

 await app.press("id:self-configure");
 expect(app.shows("id:connector-self >> id:executor-thinking")).toBe(true);
 expect(app.shows("id:executor-grid-row-0 >> id:connector-t3code")).toBe(true);
 expect(app.shows("id:executor-grid-row-0 >> id:connector-herdr")).toBe(true);
 await app.press("id:self-configure");

 await app.press("id:t3-configure");
 expect(app.shows("id:executor-grid-row-0 >> id:t3-token-editor")).toBe(true);
 expect(app.shows("id:executor-grid-row-0 >> id:executor-grid-placeholder")).toBe(false);
 expect(app.shows("id:executor-grid-row-1 >> id:connector-herdr")).toBe(true);
 expect(app.shows("id:t3-mode-status")).toBe(false);
 await app.type("id:t3-token", "test-draft");
 await app.host.send("refresh-snapshot", true);
 expect(app.value("id:t3-token")).toBe("test-draft");
 await app.press("id:self-configure");
 expect(app.value("id:t3-token")).toBe("test-draft");
 await app.press("label:关闭设置");
 await app.press("id:sidebar-account");
 await app.press("id:settings-executors");
 expect(app.shows("id:t3-token-editor")).toBe(false);
 expect(app.shows("id:executor-thinking")).toBe(false);
 await app.press("id:executor-add");
 await app.waitFor("id:remote-t3-editor");
 await app.press("id:remote-t3-cancel");
 await app.waitFor("id:executor-add");

 await app.press("id:settings-tools");
 expect(app.shows("id:executor-grid")).toBe(false);
 expect(app.shows("id:connector-self")).toBe(false);
 expect(app.shows("id:mcp-grid-row-0 >> id:mcp-grid-placeholder")).toBe(true);
 await app.press("label:暂无工具，添加工具");
 await app.waitFor("id:mcp-editor");
 await app.type("label:工具名称", "待保存工具");
 await app.type("id:mcp-url", "https://example.test/mc");
 await app.host.send("refresh-snapshot", true);
 await app.keyboard.press("p");
 expect(app.value("id:mcp-name")).toBe("待保存工具");
 expect(app.value("id:mcp-url")).toBe("https://example.test/mcp");
 await app.press("id:settings-executors");
 await app.waitFor("id:executor-grid");
 expect(app.shows("id:mcp-editor")).toBe(false);
 await app.press("id:settings-tools");
 await app.waitFor("id:mcp-add >> text:暂无工具");
 await app.press("id:mcp-add");
 expect(app.value("id:mcp-name")).toBe("");
});

test("executor and tool cards confirm deletion with the matching kind", async () => {
 const app = await open("../FixtureApp.tsx", {
  width: 1280, height: 800, platform: "linux", host: { params: { executorPage: true, t3RemoteConnector: true, customAcpConnector: true } },
 });
 const executor = "id:connection-delete-t3-remote-test";
 const mcp = "id:connection-delete-github";
 const acp = "id:connection-delete-acp:hermes";
 await app.waitFor(executor);
 expect(app.shows("id:executor-grid >> id:connector-acp:hermes")).toBe(true);
 expect(app.shows("id:connector-github")).toBe(false);
 expect(app.shows("id:connector-acp:codex")).toBe(false);
 for (const id of ["self", "t3code", "herdr"]) {
  expect(app.shows(`id:connector-${id}`)).toBe(true);
  expect(app.shows(`id:connection-delete-${id}`)).toBe(false);
 }
 const deletes = () => JSON.parse(app.storage().commands ?? "[]").filter((cmd: { type: string }) => cmd.type === "connector.delete");
 app.onDialog(() => "取消");
 await app.press(executor);
 expect(app.dialogs()[0]).toMatchObject({ title: "删除执行器" });
 expect(deletes()).toHaveLength(0);
 await app.host.send("refresh-snapshot", true);
 app.onDialog(() => "删除");
 await app.press(executor);
 await app.waitFor(executor, { state: "gone" });
 await app.press(acp);
 await app.waitFor(acp, { state: "gone" });
 expect(app.dialogs().at(-1)).toMatchObject({ title: "删除执行器" });
 await app.press("id:settings-tools");
 expect(app.shows("id:connector-acp:hermes")).toBe(false);
 await app.press(mcp);
 await app.waitFor(mcp, { state: "gone" });
 expect(app.dialogs().at(-1)).toMatchObject({ title: "删除工具" });
 await app.waitFor("id:feedback-success >> text:/工具已删除/");
 expect(deletes()).toMatchObject([
  { connectorId: "t3-remote-test", kind: "executor" }, { connectorId: "acp:hermes", kind: "executor" },
  { connectorId: "github", kind: "mcp" },
 ]);
 await app.waitFor("id:mcp-add >> text:暂无工具");
});

test("work detail renders self two-line live progress summary", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 800, platform: "linux", host: { params: { workDetail: true } } });
 await app.waitFor("id:work-detail-w1");
 await app.host.send("agent", {
  type: "work.updated",
  work: {
   id: "w1",
   ownerBotId: "xiaocai",
   threadId: "dm:xiaocai",
   title: "整理资料",
   goal: "整理资料",
   criteria: ["有结果"],
   scope: "当前目录",
   state: "open",
   phase: "running",
   revision: 2,
   artifactIds: [],
   progress: "阶段一：核对测试\n第 3 轮 · 正在执行 bash：npm test (12/12 passed)",
   createdAt: 1,
   updatedAt: 2,
   reviewAttempts: 0,
   sourceMessageIds: ["m1"],
   assignmentId: "a1",
   cwd: "/tmp/deepbot-project",
  },
 });
 await app.waitFor("text:/正在执行 bash/");
 await app.wait(300);
 await shot(app, "/tmp/deepbot-work-live-progress.png");
});

test("executor page renders remote Herdr machine cards with status, agents, and refresh", async () => {
 const app = await open("../FixtureApp.tsx", {
  width: 1280, height: 800, platform: "linux", host: { params: { executorPage: true, herdrRemoteConnectors: true } },
 });
 await app.waitFor("id:connector-herdr");
 await app.waitFor("id:connector-herdr:vps");
 await app.waitFor("id:connector-herdr:gpu");
 expect(app.shows("id:connector-herdr:vps >> text:Herdr · vps")).toBe(true);
 expect(app.shows("id:connector-herdr:vps >> text:远端 Herdr · ubuntu@10.0.0.12")).toBe(true);
 expect(app.shows("id:connector-herdr:vps >> text:可派活")).toBe(true);
 expect(app.shows("id:connector-herdr:vps >> text:Claude Code、Codex")).toBe(true);
 expect(app.shows("id:connector-herdr:vps >> text:人工审批（标注机器名）")).toBe(true);
 expect(app.shows("id:connector-herdr:vps >> text:/\\/srv\\/app/")).toBe(true);

 expect(app.shows("id:connector-herdr:gpu >> text:Herdr · gpu")).toBe(true);
 expect(app.shows("id:connector-herdr:gpu >> text:需登录")).toBe(true);
 expect(app.shows("id:connector-herdr:gpu >> text:/hc machine login gpu/")).toBe(true);
 expect(app.shows("id:connector-herdr:gpu >> text:未探测到（可按名尝试）")).toBe(true);
 expect(app.shows("id:herdr-refresh-gpu")).toBe(true);

 await app.press("id:herdr-refresh");
 await app.waitFor("id:feedback-success >> text:/已刷新 Herdr 远端机器状态/");
 const refreshes = JSON.parse(app.storage().commands ?? "[]").filter((c: { type: string }) => c.type === "connector.herdr.refresh");
 expect(refreshes).toHaveLength(1);
});
