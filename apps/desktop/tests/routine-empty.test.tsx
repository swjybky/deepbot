import { expect, open, test } from "nsh/test";

test("routine workbench supports explicit delete confirmation and context menu delete without affecting other rows", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 1000, platform: "linux", host: { params: { routinePanel: true } } });
 await app.press("id:routines-empty");
 const add = async (name: string) => {
  await app.press("id:routine-create");
  await app.type("id:routine-name", name);
  await app.type("id:routine-prompt", "验证删除");
  await app.press("id:routine-save");
  const command = JSON.parse(app.storage().commands ?? "[]").at(-1);
  await app.waitFor(`id:manage-routine-${command.routine.id}`);
  return command.routine.id;
 };
 const first = await add("动态中删除");
 const second = await add("工作台显式删除");
 const keep = await add("保留例行");

 // Explicit delete button in Routine Workbench with cancel then confirm.
 await app.press(`id:routine-select-${second}`);
 await app.press("id:routine-editor-delete");
 await app.waitFor("id:routine-editor-delete-confirm-bar");
 await app.press("id:routine-editor-delete-cancel");
 await app.waitFor("id:routine-editor-delete-confirm-bar", { state: "gone" });
 expect(app.shows(`id:manage-routine-${second}`)).toBe(true);

 await app.press("id:routine-editor-delete");
 await app.waitFor("id:routine-editor-delete-confirm");
 await app.press("id:routine-editor-delete-confirm");
 await app.waitFor(`id:manage-routine-${second}`, { state: "gone" });
 await app.waitFor(`id:manage-routine-${keep}`);

 // Context menu delete from Activity tab still works with cancel then confirm.
 let answer = "取消";
 let dialogText = "";
 app.onDialog(dialog => {
  expect(dialog.title).toBe("删除例行");
  dialogText = dialog.message ?? "";
  return answer;
 });
 async function chooseDelete(row: string) {
  await app.rightClick(row);
  expect(app.menu()?.map(m => m.label)).toEqual(["删除"]);
  await app.chooseMenuItem("删除");
 }
 await app.press("id:bot-configuration-dialog >> label:关闭");
 await chooseDelete(`id:upcoming-routine-${first}`);
 expect(dialogText).toContain("动态中删除");
 await app.waitFor(`id:upcoming-routine-${first}`);

 answer = "删除";
 await chooseDelete(`id:upcoming-routine-${first}`);
 await app.waitFor(`id:upcoming-routine-${first}`, { state: "gone" });
 await app.waitFor(`id:upcoming-routine-${keep}`);
 expect(app.shows(`id:upcoming-routine-${second}`)).toBe(false);

 const deletions = JSON.parse(app.storage().commands ?? "[]").filter((item: { type: string }) => item.type === "routine.delete");
 expect(deletions).toHaveLength(2);
 expect(deletions[0]).toMatchObject({ type: "routine.delete", botId: "xiaocai", routineId: second });
 expect(deletions[1]).toMatchObject({ type: "routine.delete", botId: "xiaocai", routineId: first });
});

test("routine empty card renders in the native info panel", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 1000, platform: "linux", host: { params: { routinePanel: true } } });
 await app.waitFor("id:routines-empty");
 await app.wait(400);
 expect(app.shows("id:routines-empty >> text:暂无例行")).toBe(true);
 try { await app.screenshot("/tmp/deepbot-routines-empty-native.png"); } catch (error) {
  if (!String(error).includes("a screenshot needs a real platform")) throw error;
 }
});

test("routine empty card opens workbench, supports schedule presets, and follows the current bot routines", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 1000, platform: "linux" });
 await app.waitFor("id:message-m1");
 await app.host.send("info-panel", true);
 await app.waitFor("id:routines-empty");
 await app.wait(400); // Let the info panel finish sliding before native pointer input and screenshots.
 expect(app.shows("id:routines-empty >> text:暂无例行")).toBe(true);
 expect(app.shows("text:管理例行")).toBe(false);
 await app.hover("id:routines-empty");
 await app.wait(130);
 await app.press("id:routines-empty");
 await app.waitFor("id:routine-name");
 expect(app.shows("id:bot-configuration-dialog >> id:bot-config-routines-editor")).toBe(true);
 expect(app.shows("id:routine-presets")).toBe(true);
 expect(app.shows("id:settings")).toBe(false);

 await app.press("id:routine-preset-daily-morning");
 await app.type("id:routine-name", "每日整理");
 await app.type("id:routine-prompt", "整理资料");
 await app.press("id:routine-save");
 const saved = JSON.parse(app.storage().commands ?? "[]").at(-1);
 const routineId = saved.routine.id;
 expect(saved).toMatchObject({
  type: "routine.upsert",
  routine: {
   botId: "xiaocai",
   name: "每日整理",
   prompt: "整理资料",
   enabled: true,
   trigger: { kind: "schedule", intervalMs: 86400000 },
  },
 });
 await app.waitFor(`id:manage-routine-${routineId}`);
 await app.press("id:bot-configuration-dialog >> label:关闭");
 await app.waitFor("id:bot-configuration-dialog", { state: "gone" });
 await app.waitFor("text:每日整理");
 expect(app.shows("id:routines-empty")).toBe(false);
 expect(app.shows("label:每日整理")).toBe(true);
 await app.press("label:每日整理");
 expect(JSON.parse(app.storage().commands ?? "[]").at(-1)).toMatchObject({ type: "routine.upsert", routine: { id: routineId, enabled: false } });
 await app.press("text:管理例行");
 await app.waitFor(`id:manage-routine-${routineId}`);
 expect(app.shows("id:bot-configuration-dialog >> id:bot-config-routines-editor")).toBe(true);
 await app.press("id:bot-configuration-dialog >> label:关闭");
 await app.press("id:bot-other");
 await app.waitFor("id:routines-empty");
 expect(app.shows("text:每日整理")).toBe(false);
 await app.press("id:routines-empty");
 await app.waitFor("id:routine-name");
 expect(app.shows("text:每日整理")).toBe(false);
 expect(app.value("id:routine-name") ?? "").toBe("");
 await app.press("id:bot-configuration-dialog >> label:关闭");
 await app.press("id:bot-xiaocai");
 await app.waitFor("text:每日整理");
 expect(app.shows("id:routines-empty")).toBe(false);
});
