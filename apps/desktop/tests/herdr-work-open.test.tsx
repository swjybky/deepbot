import { expect, open, test } from "nsh/test";

const openHerdr = "id:work-open-herdr";
const herdrStatus = "id:work-herdr-status";
const inDetail = "id:work-detail-dialog >> ";
const workFixture = (params: Record<string, string | boolean> = {}) => open("../FixtureApp.tsx", {
 width: 1280, height: 900, platform: "linux", host: { params: { workDetail: true, ...params } },
});
const commands = (app: { storage(): Record<string, string> }): Record<string, unknown>[] => JSON.parse(app.storage().commands ?? "[]");

test("work detail opens bound Herdr terminal directly in embedded Herdr view for running and ended works", async () => {
 const running = await workFixture({ herdrWorkSession: true, herdrTerminal: "t9" });
 await running.waitFor(inDetail + openHerdr);
 expect(running.shows(inDetail + "id:work-assignee")).toBe(true);
 expect(running.shows(inDetail + "id:work-open-t3-session")).toBe(false);
 expect(running.shows(inDetail + "text:Herdr · 终端 t9")).toBe(true);
 expect(running.shows(inDetail + herdrStatus)).toBe(false);
 expect(running.enabled(inDetail + openHerdr)).toBe(true);

 await running.press(inDetail + openHerdr);
 await running.waitFor("id:work-detail-dialog", { state: "gone" });
 await running.waitFor("id:herdr-pane");
 await running.waitFor("id:herdr-pane >> text:Herdr t9");
 expect(commands(running).filter(c => c.type === "work.open-herdr")).toHaveLength(0);
 expect(running.shows("id:feedback-error")).toBe(false);

 const ended = await workFixture({ herdrWorkSession: true, herdrWorkPhase: "done", herdrTerminal: "t12" });
 await ended.waitFor(inDetail + openHerdr);
 expect(ended.shows(inDetail + "id:work-assignee")).toBe(false);
 expect(ended.shows(inDetail + "text:Herdr · 终端 t12")).toBe(true);
 expect(ended.enabled(inDetail + openHerdr)).toBe(true);
 await ended.press(inDetail + openHerdr);
 await ended.waitFor("id:work-detail-dialog", { state: "gone" });
 await ended.waitFor("id:herdr-pane");
 await ended.waitFor("id:herdr-pane >> text:Herdr t12");
 expect(commands(ended).filter(c => c.type === "work.open-herdr")).toHaveLength(0);
});

test("work detail Herdr button hides on non-Herdr works, ignores uncommitted dropdown selection, and disappears after reassigning to self", async () => {
 const selfWork = await workFixture({ t3RemoteConnector: true });
 await selfWork.waitFor(inDetail + "id:work-assignee");
 expect(selfWork.shows(inDetail + openHerdr)).toBe(false);
 expect(selfWork.shows(inDetail + herdrStatus)).toBe(false);

 const herdrWork = await workFixture({ herdrWorkSession: true, t3RemoteConnector: true });
 await herdrWork.waitFor(inDetail + openHerdr);
 await herdrWork.press(inDetail + "id:work-assignee");
 await herdrWork.waitFor("text:测试办公机");
 await herdrWork.press("text:测试办公机");
 await herdrWork.waitFor(inDetail + "id:work-remote-project");
 expect(herdrWork.shows(inDetail + openHerdr)).toBe(true);
 await herdrWork.press(inDetail + "text:取消改派");
 await herdrWork.waitFor(inDetail + "id:work-remote-project", { state: "gone" });

 await herdrWork.press(inDetail + "id:work-assignee");
 await herdrWork.waitFor("text:Bot 自己");
 await herdrWork.press("text:Bot 自己");
 await herdrWork.waitFor(inDetail + openHerdr, { state: "gone" });
 expect(herdrWork.shows(inDetail + herdrStatus)).toBe(false);
});

test("work detail disables queued unbound Herdr button with status hint, enables once bound, and hides ended unbound works", async () => {
 const queued = await workFixture({ herdrWorkSession: true, herdrWorkPhase: "queued", herdrUnbound: true });
 await queued.waitFor(inDetail + openHerdr);
 expect(queued.enabled(inDetail + openHerdr)).toBe(false);
 await queued.waitFor(inDetail + herdrStatus);
 expect(queued.shows(inDetail + "text:正在启动，尚未绑定 Herdr 终端")).toBe(true);

 await queued.host.send("attach-herdr-session", { terminal: "t15" });
 await queued.waitUntil(() => queued.enabled(inDetail + openHerdr));
 expect(queued.shows(inDetail + herdrStatus)).toBe(false);
 expect(queued.shows(inDetail + "text:Herdr · 终端 t15")).toBe(true);
 await queued.press(inDetail + openHerdr);
 await queued.waitFor("id:work-detail-dialog", { state: "gone" });
 await queued.waitFor("id:herdr-pane >> text:Herdr t15");
 expect(commands(queued).filter(c => c.type === "work.open-herdr")).toHaveLength(0);

 const endedWithoutSession = await workFixture({ herdrWorkSession: true, herdrWorkPhase: "done", herdrUnbound: true });
 await endedWithoutSession.waitFor(inDetail + "id:work-detail-w1");
 expect(endedWithoutSession.shows(inDetail + openHerdr)).toBe(false);
 expect(endedWithoutSession.shows(inDetail + herdrStatus)).toBe(false);
});

test("work detail disables Herdr button only when herdr-core connector is unavailable, and stays enabled without external Herdr Desktop", async () => {
 const connectorDown = await workFixture({ herdrWorkSession: true, herdrUnavailable: "未找到 hc，请先安装 Herdr" });
 await connectorDown.waitFor(inDetail + openHerdr);
 expect(connectorDown.enabled(inDetail + openHerdr)).toBe(false);
 await connectorDown.waitFor(inDetail + herdrStatus);
 expect(connectorDown.shows(inDetail + "text:未找到 hc，请先安装 Herdr")).toBe(true);

 // Embedded Herdr does not require external Herdr Desktop app.
 const noExternalDesktop = await workFixture({ herdrWorkSession: true, herdrDesktopUnavailable: true, herdrTerminal: "t9" });
 await noExternalDesktop.waitFor(inDetail + openHerdr);
 expect(noExternalDesktop.enabled(inDetail + openHerdr)).toBe(true);
 expect(noExternalDesktop.shows(inDetail + herdrStatus)).toBe(false);
 await noExternalDesktop.press(inDetail + openHerdr);
 await noExternalDesktop.waitFor("id:work-detail-dialog", { state: "gone" });
 await noExternalDesktop.waitFor("id:herdr-pane >> text:Herdr t9");
});

test("work detail reports Herdr open failure inline and in banner, stays retryable, and opens embedded Herdr on retry success", async () => {
 const app = await workFixture({ herdrWorkSession: true, herdrOpenFail: "Herdr 里的终端 t9 已不存在或已关闭" });
 await app.waitFor(inDetail + openHerdr);
 await app.press(inDetail + openHerdr);
 await app.waitFor("id:feedback-error");
 await app.waitFor(inDetail + herdrStatus);
 expect(app.shows(inDetail + "text:打开失败：Herdr 里的终端 t9 已不存在或已关闭")).toBe(true);
 expect(app.enabled(inDetail + openHerdr)).toBe(true);

 await app.host.send("herdr-open-fail", false);
 await app.press(inDetail + openHerdr);
 await app.waitFor("id:work-detail-dialog", { state: "gone" });
 await app.waitFor("id:herdr-pane >> text:Herdr t9");
 await app.waitFor("id:feedback-error", { state: "gone" });
});

test("work detail keeps assignee menu and open-Herdr button usable across background updates", async () => {
 const app = await workFixture({ herdrWorkSession: true, t3RemoteConnector: true });
 await app.waitFor(inDetail + openHerdr);
 await app.press(inDetail + "id:work-assignee");
 await app.waitFor("text:测试办公机");
 await app.host.send("refresh-snapshot", null);
 await app.host.send("refresh-snapshot", null);
 expect(app.shows("text:测试办公机")).toBe(true);
 expect(app.enabled(inDetail + openHerdr)).toBe(true);

 for (let revision = 2; revision <= 5; revision++) {
  await app.host.send("agent", {
   type: "work.updated",
   work: {
    id: "w1", ownerBotId: "xiaocai", threadId: "dm:xiaocai", title: "整理资料",
    goal: "整理资料", criteria: ["有结果"], scope: "当前目录", state: "open", phase: "running",
    revision, artifactIds: [], progress: `后台同步第 ${revision} 次`, createdAt: 1, updatedAt: revision,
    reviewAttempts: 0, sourceMessageIds: ["m1"], assignmentId: "a1", cwd: "/tmp/deepbot-project",
   },
  });
 }
 await app.waitFor("text:后台同步第 5 次");
 expect(app.shows("text:测试办公机")).toBe(true);
 expect(app.enabled(inDetail + openHerdr)).toBe(true);
});

test("work detail opens bound remote Herdr terminal in embedded Herdr and shows remoteCwd", async () => {
 const app = await workFixture({
  herdrWorkSession: true,
  herdrRemoteMachine: "vps",
  herdrTerminal: "vps/t3",
  herdrRemoteCwd: "/srv/app",
 });
 await app.waitFor(inDetail + openHerdr);
 expect(app.shows(inDetail + "text:Herdr · vps · 终端 vps/t3")).toBe(true);
 expect(app.shows(inDetail + "text:/\\/srv\\/app/")).toBe(true);
 expect(app.enabled(inDetail + openHerdr)).toBe(true);

 await app.press(inDetail + openHerdr);
 await app.waitFor("id:work-detail-dialog", { state: "gone" });
 await app.waitFor("id:herdr-pane >> text:Herdr vps/t3");
 expect(commands(app).filter(c => c.type === "work.open-herdr")).toHaveLength(0);
});
