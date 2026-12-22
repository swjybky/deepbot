import { expect, open, test } from "nsh/test";

const page = (params: Record<string, unknown> = {}) => open("../FixtureApp.tsx", {
  width: 1280, height: 800, platform: "linux", host: { params: { executorPage: true, opencodeConnector: true, ...params } },
});
const sent = (app: { storage(): Record<string, string | undefined> }, type: string) =>
  JSON.parse(app.storage().commands ?? "[]").filter((command: { type: string }) => command.type === type);

test("one click attaches every executor on this computer without asking for anything", async () => {
  const app = await page();
  await app.waitFor("id:connector-opencode >> text:未接入");
  expect(app.shows("id:connector-t3code >> text:未接入")).toBe(true);

  await app.press("id:connect-all");
  await app.waitFor("id:feedback-success >> text:/已接入 T3 Code、OpenCode Dev/");
  expect(app.shows("id:connector-t3code >> text:可派活")).toBe(true);
  expect(app.shows("id:connector-opencode >> text:可派活")).toBe(true);
  expect(app.shows("id:connector-opencode >> text:/gemini-4-neon/")).toBe(true);
  expect(app.shows("id:connect-t3code")).toBe(false);
  expect(app.shows("id:connect-opencode")).toBe(false);
  expect(sent(app, "connector.local.connect").map((command: { connectorId?: string }) => command.connectorId)).toEqual([undefined]);
});

test("one executor can be attached on its own", async () => {
  const app = await page();
  await app.waitFor("id:connect-opencode");
  await app.press("id:connect-opencode");
  await app.waitFor("id:feedback-success >> text:/已接入 OpenCode Dev/");
  expect(app.shows("id:connector-t3code >> text:未接入")).toBe(true);
  expect(sent(app, "connector.local.connect")).toMatchObject([{ connectorId: "opencode" }]);
});

test("one click says what to open when nothing is running", async () => {
  const app = await page({ noLocalExecutors: true });
  await app.waitFor("id:connect-all");
  await app.press("id:connect-all");
  await app.waitFor("text:/没有检测到运行中的执行器，请先打开 T3 Code 或 OpenCode Dev/");
  expect(app.shows("id:connector-t3code >> text:未接入")).toBe(true);
});

test("a connected T3 Code changes its permission and name in place", async () => {
  const app = await page({ t3RemoteConnector: true });
  await app.waitFor("id:connect-t3code");
  await app.press("id:connect-t3code");
  await app.waitFor("id:manage-t3code");
  await app.press("id:manage-t3code");
  await app.waitFor("id:t3-manage");
  expect(app.shows("id:t3-manage-name")).toBe(false);
  await app.press("id:t3-manage-mode");
  await app.press("text:逐次审批");
  await app.waitFor("id:feedback-success >> text:/已保存/");
  await app.press("id:t3-manage-close");
  await app.waitFor("id:connector-t3code >> text:/逐次审批/");

  await app.press("id:manage-t3-remote-test");
  await app.waitFor("id:t3-manage-name");
  await app.clear("id:t3-manage-name");
  await app.type("id:t3-manage-name", "书房电脑");
  await app.submit("id:t3-manage-name");
  await app.waitFor("text:管理 书房电脑");
  expect(sent(app, "connector.t3.save")).toMatchObject([
    { connectorId: "t3code", runtimeMode: "approval-required" },
    { connectorId: "t3-remote-test", name: "书房电脑" },
  ]);
});
