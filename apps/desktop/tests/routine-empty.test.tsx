import { expect, open, test } from "nsh/test";

test("routine menus cancel and permanently delete only the selected row", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 1000, platform: "linux", host: { params: { routinePanel: true } } });
 await app.press("id:routines-empty");
 const add = async (name: string) => {
  await app.type("id:routine-name", name);
  await app.type("id:routine-prompt", "验证删除");
  await app.press("id:routine-add");
  const command = JSON.parse(app.storage().commands ?? "[]").at(-1);
  await app.waitFor(`id:manage-routine-${command.routine.id}`);
  return command.routine.id;
 };
 const first = await add("动态中删除");
 const second = await add("管理中删除");
 const keep = await add("保留例行");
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
 await chooseDelete(`id:manage-routine-${second}`);
 expect(dialogText).toContain("管理中删除");
 expect(JSON.parse(app.storage().commands ?? "[]").filter((item: { type: string }) => item.type === "routine.delete")).toEqual([]);
 await app.waitFor(`id:manage-routine-${second}`);
 await app.press("id:bot-configuration-dialog >> label:关闭");
 answer = "删除";
 await chooseDelete(`id:upcoming-routine-${first}`);
 await app.waitFor(`id:upcoming-routine-${first}`, { state: "gone" });
 await app.waitFor(`id:upcoming-routine-${keep}`);
 await app.press("id:routines-manage");
 await app.waitFor(`id:manage-routine-${second}`);
 expect(app.shows(`id:manage-routine-${first}`)).toBe(false);
 await chooseDelete(`id:manage-routine-${second}`);
 await app.waitFor(`id:manage-routine-${second}`, { state: "gone" });
 await app.waitFor(`id:manage-routine-${keep}`);
 await app.press("id:bot-configuration-dialog >> label:关闭");
 expect(app.shows(`id:upcoming-routine-${second}`)).toBe(false);
 await app.waitFor(`id:upcoming-routine-${keep}`);
 const deletions = JSON.parse(app.storage().commands ?? "[]").filter((item: { type: string }) => item.type === "routine.delete");
 expect(deletions).toHaveLength(2);
 expect(deletions[0]).toMatchObject({ type: "routine.delete", botId: "xiaocai", routineId: first });
 expect(deletions[1]).toMatchObject({ type: "routine.delete", botId: "xiaocai", routineId: second });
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

test("routine empty card opens management and follows the current bot routines", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 1000, platform: "linux" });
 await app.waitFor("id:message-m1");
 await app.host.send("info-panel", true);
 await app.waitFor("id:routines-empty");
 await app.wait(400); // Let the info panel finish sliding before native pointer input and screenshots.
 expect(app.shows("id:routines-empty >> text:暂无例行")).toBe(true);
 expect(app.shows("text:管理例行")).toBe(false);
 try { await app.screenshot("/tmp/deepbot-routines-empty.png"); } catch (error) {
  if (!String(error).includes("a screenshot needs a real platform")) throw error;
 }
 await app.hover("id:routines-empty");
 await app.wait(130);
 await app.press("id:routines-empty");
 await app.waitFor("id:routine-name");
 expect(app.shows("id:bot-configuration-dialog >> id:bot-config-routines-editor")).toBe(true);
 expect(app.shows("id:settings")).toBe(false);
 try { await app.screenshot("/tmp/deepbot-bot-config-routine-empty.png"); } catch (error) {
  if (!String(error).includes("a screenshot needs a real platform")) throw error;
 }
 await app.type("id:routine-name", "每日整理");
 await app.type("id:routine-prompt", "整理资料");
 await app.press("id:routine-add");
 const routineId = JSON.parse(app.storage().commands ?? "[]").at(-1).routine.id;
 expect(JSON.parse(app.storage().commands ?? "[]").at(-1)).toMatchObject({ type: "routine.upsert", routine: { botId: "xiaocai", name: "每日整理", prompt: "整理资料", enabled: true } });
 await app.waitFor("label:每日整理");
 await app.press("id:bot-configuration-dialog >> label:关闭");
 await app.waitFor("id:bot-configuration-dialog", { state: "gone" });
 await app.waitFor("text:每日整理");
 expect(app.shows("id:routines-empty")).toBe(false);
 expect(app.shows("label:每日整理")).toBe(true);
 await app.press("label:每日整理");
 expect(JSON.parse(app.storage().commands ?? "[]").at(-1)).toMatchObject({ type: "routine.upsert", routine: { id: routineId, enabled: false } });
 await app.press("text:管理例行");
 await app.waitFor("text:每日整理");
 expect(app.shows("id:bot-configuration-dialog >> id:bot-config-routines-editor")).toBe(true);
 try { await app.screenshot("/tmp/deepbot-bot-config-routine-saved.png"); } catch (error) {
  if (!String(error).includes("a screenshot needs a real platform")) throw error;
 }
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
