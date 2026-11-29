import { expect, open, test } from "nsh/test";
import type { HostMessage } from "../../../packages/agent/src/protocol";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;
type App = Awaited<ReturnType<typeof open>>;
const dialog = "id:member-dialog";
const save = "id:save-members";
const count = (number: number) => `${dialog} >> text:已选 ${number} 个 Bot`;
const savedCount = (number: number) => `id:supervisor-group >> text:${number} 个 Bot`;
const commands = (app: App): HostMessage[] => JSON.parse(app.storage().commands ?? "[]");
const openMembers = async (app: App) => {
  await app.press("id:manage-members");
  await app.waitFor(dialog);
};
const menuAction = async (app: App, id: string, label: string) => {
  await app.rightClick(`id:bot-${id}`);
  await app.chooseMenuItem(label);
};
const createBot = async (app: App, name: string) => {
  await app.press("id:sidebar-create");
  await app.type("id:create-bot-name", name);
  await app.press("id:create-bot-submit");
  await app.waitFor(`label:查看 ${name} 的信息`);
  const creation = commands(app).find((cmd) => cmd.type === "bot.upsert" && cmd.bot.name === name);
  if (creation?.type !== "bot.upsert") throw new Error("Missing Bot creation");
  return creation.bot.id;
};

test("ordinary and pinned Bots use the same supervisor menu and member dialog", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { botConfiguration: true } } });
  await app.waitFor("id:bot-config-name");
  expect(app.shows("id:supervisor-group")).toBe(false);
  await app.rightClick("id:bot-other");
  expect(app.menu()?.find((entry) => entry.label === "设为主管")?.disabled).toBe(false);
  expect(app.value("id:bot-config-name")).toBe("小菜");
  await app.chooseMenuItem("设为主管");
  await app.waitFor("id:bot-supervisor-badge-other");
  expect(app.value("id:bot-config-name")).toBe("另一个 Bot");
  expect(app.shows("id:manage-members >> text:暂无成员")).toBe(true);
  expect(commands(app).at(-1)).toMatchObject({ type: "bot.upsert", bot: { id: "other", supervisor: true } });
  await openMembers(app);
  expect(app.shows("text:另一个 Bot · 管理成员")).toBe(true);
  expect(app.shows("id:member-xiaocai >> text:协助完成任务")).toBe(true);
  expect(app.enabled(save)).toBe(false);
  await app.press("id:member-xiaocai");
  await app.waitFor(count(1));
  await app.keyboard.press("escape");
  await app.waitFor(dialog, { state: "gone" });
  expect(app.shows("id:manage-members >> text:暂无成员")).toBe(true);
  await openMembers(app);
  await app.waitFor(count(0));
  await app.press("id:cancel-members");
  await menuAction(app, "xiaocai", "设为主管");
  await app.waitFor("id:bot-supervisor-badge-xiaocai");
  expect(app.shows("label:打开 小菜")).toBe(true);
  await menuAction(app, "other", "管理成员");
  await app.waitFor(dialog);
  expect(app.shows("text:另一个 Bot · 管理成员")).toBe(true);
  expect(app.shows("text:暂无可选成员")).toBe(true);
  expect(app.enabled(save)).toBe(false);
  await app.press("id:cancel-members");
  expect(app.value("id:bot-config-name")).toBe("另一个 Bot");
});

test("member selections survive refresh, save as a set and discard on cancel or close", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:bot-xiaocai");
  const research = await createBot(app, "小研");
  await menuAction(app, "xiaocai", "设为主管");
  await app.waitFor("id:manage-members");
  await openMembers(app);
  await app.press("id:member-other");
  await app.waitFor(count(1));
  await app.host.send("refresh-snapshot", null);
  expect(app.shows(count(1))).toBe(true);
  await app.press(`id:member-${research}`);
  await app.waitFor(count(2));
  expect(app.enabled(save)).toBe(true);
  await app.press(save);
  await app.waitFor(dialog, { state: "gone" });
  await app.waitFor(savedCount(2));
  expect(app.shows("id:supervisor-member-other >> text:协助完成任务")).toBe(true);
  expect(commands(app).at(-1)).toMatchObject({ type: "bot.upsert", bot: { id: "xiaocai", memberBotIds: ["other", research] } });

  for (const close of ["id:cancel-members", `${dialog} >> label:关闭`]) {
    await menuAction(app, "xiaocai", "管理成员");
    await app.waitFor(count(2));
    expect(app.enabled(save)).toBe(false);
    await app.press("id:member-other");
    await app.waitFor(count(1));
    await app.press(close);
    await app.waitFor(dialog, { state: "gone" });
    expect(app.shows(savedCount(2))).toBe(true);
  }
  await app.drag("id:column-divider-1", { x: 80, y: 0 });
  expect(app.shows(savedCount(2))).toBe(true);
  await openMembers(app);
  await app.press("id:member-other");
  await app.press(`id:member-${research}`);
  await app.waitFor(count(0));
  await app.press(save);
  await app.waitFor(dialog, { state: "gone" });
  await app.waitFor("id:manage-members >> text:暂无成员");
  expect(app.shows("id:bot-supervisor-badge-xiaocai")).toBe(true);
});

test("excludes assigned Bots and other supervisors, then updates the saved list after deletion", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:bot-xiaocai");
  const leader = await createBot(app, "小序");
  const free = await createBot(app, "小验");
  await menuAction(app, "xiaocai", "设为主管");
  await app.waitFor("id:manage-members");
  await openMembers(app);
  await app.press("id:member-other");
  await app.press(save);
  await app.waitFor(savedCount(1));

  await app.rightClick("id:bot-other");
  expect(app.menu()?.find((entry) => entry.label === "设为主管")?.disabled).toBe(true);
  expect(app.value("id:bot-config-name")).toBe("小菜");
  await app.closeMenu();
  await menuAction(app, leader, "设为主管");
  await app.waitFor(`id:bot-supervisor-badge-${leader}`);
  await openMembers(app);
  expect(app.shows("text:小序 · 管理成员")).toBe(true);
  expect(app.shows(`id:member-${free}`)).toBe(true);
  for (const id of ["other", "xiaocai", leader]) expect(app.shows(`id:member-${id}`)).toBe(false);
  await app.press("id:cancel-members");

  await menuAction(app, "xiaocai", "管理成员");
  await app.waitFor(count(1));
  expect(app.shows("text:小菜 · 管理成员")).toBe(true);
  await app.press("id:cancel-members");
  app.onDialog((entry) => entry.title === "删除 Bot" ? "删除" : null);
  await menuAction(app, "other", "删除");
  await app.waitFor("id:manage-members >> text:暂无成员");
  expect(app.shows("id:supervisor-member-other")).toBe(false);
});
