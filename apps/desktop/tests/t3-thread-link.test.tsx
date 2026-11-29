import { expect, open, test } from "nsh/test";

const webUrl = "https://app.t3.codes/threads/test-environment/mcp%3Atest-thread";
const desktopUrl = "t3code://threads/test-environment/mcp%3Atest-thread";
const desktop = "id:t3-open-desktop";
const browser = "id:t3-open-browser";
const workSession = "id:work-open-t3-session";
const inDetail = "id:work-detail-dialog >> ";
const fixture = (params: Record<string, string | boolean> = {}) => open("../FixtureApp.tsx", {
 width: 1280, height: 900, platform: "linux", host: { params: { t3ThreadLink: true, ...params } },
});
const workFixture = (params: Record<string, string | boolean> = {}) => open("../FixtureApp.tsx", {
 width: 1280, height: 900, platform: "linux", host: { params: { workDetail: true, ...params } },
});

test("T3 thread link opens the original environment and thread from chat and work detail", async () => {
 const app = await fixture();
 await app.waitFor(desktop);
 await app.press(desktop);
 await app.waitUntil(() => app.openedUrls().length === 1);
 expect(app.openedUrls()).toEqual([desktopUrl]);
 expect(app.shows(browser)).toBe(false);
 await app.press("text:打开对方页面");
 await app.waitUntil(() => app.openedUrls().length === 2);
 expect(app.openedUrls()[1]).toBe("https://example.com/article");

 const detail = await fixture({ workDetail: true });
 const detailButton = `id:work-detail-dialog >> ${desktop}`;
 await detail.waitFor(detailButton);
 await detail.press(detailButton);
 await detail.waitUntil(() => detail.openedUrls().length === 1);
 expect(detail.openedUrls()).toEqual([desktopUrl]);
});

test("T3 thread link falls back only after explicit browser selection", async () => {
 for (const params of [{ t3RemoteLink: true }, { t3NonlocalEndpoint: true }, { t3UnmappedLink: true }]) {
  const app = await fixture(params);
  await app.waitFor(desktop);
  expect(app.shows(browser)).toBe(false);
  await app.press(desktop);
  await app.waitFor(browser);
  expect(app.shows("id:feedback-error")).toBe(true);
  expect(app.openedUrls()).toEqual([]);
  await app.press(browser);
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()).toEqual([webUrl]);
 }
});

test("T3 thread link refuses mismatched thread IDs and unsafe fallback URLs", async () => {
 for (const params of [{ t3ThreadId: "other-thread" }, { t3ThreadLink: "https://user:secret@example.com/threads/environment/mcp%3Atest-thread" }]) {
  const app = await fixture(params);
  await app.waitFor(desktop);
  await app.press(desktop);
  await app.waitFor("id:feedback-error");
  expect(app.shows(browser)).toBe(false);
  expect(app.openedUrls()).toEqual([]);
 }
});

test("T3 thread link keeps its fallback across updates and removes it when resolved", async () => {
 const app = await fixture({ workDetail: true, t3RemoteLink: true });
 const inDetail = "id:work-detail-dialog >> ";
 await app.waitFor(inDetail + desktop);
 await app.press(inDetail + desktop);
 await app.waitFor(inDetail + browser);
 await app.host.send("agent", { type: "attention.opened", attention: {
  id: "t3-link", botId: "xiaocai", threadId: "dm:xiaocai", workId: "w1", assignmentId: "a1",
  question: "更新后的待回复请求", kind: "external", state: "open", options: [], createdAt: 2,
  remoteRequest: { kind: "external" }, externalUrl: webUrl,
 } });
 await app.waitFor(inDetail + "text:更新后的待回复请求");
 expect(app.shows(inDetail + browser)).toBe(true);
 await app.host.send("agent", { type: "attention.resolved", attentionId: "t3-link" });
 await app.waitFor(inDetail + desktop, { state: "gone" });
 expect(app.shows(inDetail + browser)).toBe(false);
});

test("work detail opens the bound T3 desktop session for running and ended works without browser fallback", async () => {
 const running = await workFixture({ t3WorkSession: true });
 await running.waitFor(inDetail + workSession);
 expect(running.shows(inDetail + "id:work-assignee")).toBe(true);
 expect(running.shows(inDetail + desktop)).toBe(false);
 expect(running.shows(inDetail + browser)).toBe(false);
 await running.press(inDetail + workSession);
 await running.waitUntil(() => running.openedUrls().length === 1);
 expect(running.openedUrls()).toEqual([desktopUrl]);
 expect(running.shows(inDetail + browser)).toBe(false);

 const direct = await workFixture({ t3WorkSession: "http://127.0.0.1:13773/env-local/mcp%3Athread-2", t3ThreadId: "mcp:thread-2" });
 await direct.waitFor(inDetail + workSession);
 await direct.press(inDetail + workSession);
 await direct.waitUntil(() => direct.openedUrls().length === 1);
 expect(direct.openedUrls()).toEqual(["t3code://threads/env-local/mcp%3Athread-2"]);

 const ended = await workFixture({ t3WorkSession: true, t3WorkPhase: "done" });
 await ended.waitFor(inDetail + workSession);
 expect(ended.shows(inDetail + "id:work-assignee")).toBe(false);
 await ended.press(inDetail + workSession);
 await ended.waitUntil(() => ended.openedUrls().length === 1);
 expect(ended.openedUrls()).toEqual([desktopUrl]);
});

test("work detail T3 session button ignores uncommitted dropdown selection and hides on non-T3 executors", async () => {
 const selfWork = await workFixture({ t3RemoteConnector: true });
 await selfWork.waitFor(inDetail + "id:work-assignee");
 expect(selfWork.shows(inDetail + workSession)).toBe(false);
 await selfWork.press(inDetail + "id:work-assignee");
 await selfWork.waitFor("text:测试办公机");
 await selfWork.press("text:测试办公机");
 await selfWork.waitFor(inDetail + "id:work-remote-project");
 expect(selfWork.shows(inDetail + workSession)).toBe(false);
 await selfWork.press(inDetail + "text:取消改派");
 await selfWork.waitFor(inDetail + "id:work-remote-project", { state: "gone" });
 expect(selfWork.shows(inDetail + workSession)).toBe(false);

 const t3Work = await workFixture({ t3WorkSession: true, t3RemoteConnector: true });
 await t3Work.waitFor(inDetail + workSession);
 await t3Work.press(inDetail + "id:work-assignee");
 await t3Work.waitFor("text:测试办公机");
 await t3Work.press("text:测试办公机");
 await t3Work.waitFor(inDetail + "id:work-remote-project");
 expect(t3Work.shows(inDetail + workSession)).toBe(true);
 await t3Work.press(inDetail + workSession);
 await t3Work.waitUntil(() => t3Work.openedUrls().length === 1);
 expect(t3Work.openedUrls()).toEqual([desktopUrl]);
 await t3Work.press(inDetail + "text:取消改派");
 await t3Work.waitFor(inDetail + "id:work-remote-project", { state: "gone" });

 await t3Work.press(inDetail + "id:work-assignee");
 await t3Work.waitFor("text:Bot 自己");
 await t3Work.press("text:Bot 自己");
 await t3Work.waitFor(inDetail + workSession, { state: "gone" });
});

test("work detail disables queued T3 session until synced and hides ended works without a session", async () => {
 const queued = await workFixture({ t3WorkSession: true, t3WorkPhase: "queued", t3UnmappedLink: true });
 await queued.waitFor(inDetail + workSession);
 expect(queued.enabled(inDetail + workSession)).toBe(false);
 expect(queued.openedUrls()).toEqual([]);

 await queued.host.send("attach-t3-session", {});
 await queued.waitUntil(() => queued.enabled(inDetail + workSession));
 await queued.press(inDetail + workSession);
 await queued.waitUntil(() => queued.openedUrls().length === 1);
 expect(queued.openedUrls()).toEqual([desktopUrl]);

 const endedWithoutSession = await workFixture({ t3WorkSession: true, t3WorkPhase: "done", t3UnmappedLink: true });
 await endedWithoutSession.waitFor(inDetail + "id:work-detail-w1");
 expect(endedWithoutSession.shows(inDetail + workSession)).toBe(false);
});

test("work detail rejects remote, non-local, unmapped, mismatched and home URLs without opening a browser", async () => {
 const cases: Record<string, string | boolean>[] = [
  { t3WorkSession: true, t3RemoteConnector: true, t3RemoteLink: true },
  { t3WorkSession: true, t3NonlocalEndpoint: true },
  { t3WorkSession: true, t3MissingDesktopLocal: true },
  { t3WorkSession: true, t3ThreadId: "other-thread" },
  { t3WorkSession: true, t3SessionAssignee: "other-assignee" },
  { t3WorkSession: "https://app.t3.codes/" },
 ];
 for (const params of cases) {
  const app = await workFixture(params);
  await app.waitFor(inDetail + workSession);
  await app.press(inDetail + workSession);
  await app.waitFor("id:feedback-error");
  expect(app.shows(browser)).toBe(false);
  expect(app.openedUrls()).toEqual([]);
 }
});

test("work detail reports desktop launch failure without opening a browser", async () => {
 for (const mode of ["false", "throw"]) {
  const app = await workFixture({ t3WorkSession: true, t3DesktopOpenFail: mode });
  await app.waitFor(inDetail + workSession);
  await app.press(inDetail + workSession);
  await app.waitFor("id:feedback-error");
  expect(app.shows(browser)).toBe(false);
  expect(app.openedUrls()).toEqual([]);
  expect(app.enabled(inDetail + workSession)).toBe(true);
 }
});

test("work detail keeps assignee menu and open-T3-session button usable across background updates", async () => {
 const app = await workFixture({ t3WorkSession: true, t3RemoteConnector: true });
 await app.waitFor(inDetail + workSession);
 await app.press(inDetail + "id:work-assignee");
 await app.waitFor("text:测试办公机");
 await app.host.send("refresh-snapshot", null);
 await app.host.send("refresh-snapshot", null);
 expect(app.shows("text:测试办公机")).toBe(true);
 expect(app.enabled(inDetail + workSession)).toBe(true);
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
 expect(app.enabled(inDetail + workSession)).toBe(true);
});
