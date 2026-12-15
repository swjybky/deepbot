import { expect, open, test } from "nsh/test";

test("executor page renders OpenCode tile, tests connection, and saves local endpoint", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: { params: { executorPage: true, opencodeConnector: true } },
  });

  await app.waitFor("id:connector-opencode");
  expect(app.shows("id:connector-opencode >> text:OpenCode Rune")).toBe(true);
  expect(app.shows("id:connector-opencode >> text:桌面执行器")).toBe(true);
  expect(app.shows("id:connector-opencode >> text:未连接")).toBe(true);

  await app.press("id:opencode-test");
  await app.waitFor("id:feedback-success >> text:/OpenCode Rune 桌面端连接正常/");
  expect(app.shows("id:connector-opencode >> text:可用")).toBe(true);
  expect(app.shows("id:opencode-url-status >> text:/127\\.0\\.0\\.1:49374/")).toBe(true);

  await app.press("id:opencode-configure");
  await app.waitFor("id:opencode-editor");
  await app.type("id:opencode-url", "http://127.0.0.1:49375");
  await app.press("id:opencode-save");
  await app.waitFor("id:feedback-success >> text:/OpenCode Rune 配置已保存并连接/");
  expect(app.shows("id:opencode-editor")).toBe(false);
  expect(app.shows("id:opencode-url-status >> text:/49375/")).toBe(true);

  const commands = JSON.parse(app.storage().commands ?? "[]").filter(
    (cmd: { type: string }) => cmd.type === "connector.opencode.configure",
  );
  expect(commands).toHaveLength(2);
  expect(commands[0]).toMatchObject({ testOnly: true });
  expect(commands[1]).toMatchObject({ url: "http://127.0.0.1:49375" });
});
