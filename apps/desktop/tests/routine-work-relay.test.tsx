import { expect, open, test } from "nsh/test";

test("work_done routine mode switching, empty-work guard, settled filtering, and WorkDetail bidirectional navigation", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 1000,
    platform: "linux",
    host: { params: { routineRelayFixture: true } },
  });

  // Settled one-shot routines are filtered out of Activity "Upcoming", while Manage Routines remains accessible.
  await app.waitFor("id:routines-manage");
  expect(app.shows("id:upcoming-routine-r-settled-done")).toBe(false);
  expect(app.shows("id:upcoming-routine-r-settled-fail")).toBe(false);

  // Open Manage Routines: settled entries appear in the settled section with disabled switches.
  await app.press("id:routines-manage");
  await app.waitFor("id:routine-settled-group");
  await app.waitFor("id:manage-routine-r-settled-done");
  await app.waitFor("id:manage-routine-r-settled-fail");
  expect(app.shows("text:已触发 · 「历史验收事项」已完成")).toBe(true);
  expect(app.shows("text:已停用 · 「历史失败事项」已失败")).toBe(true);
  expect(app.enabled("label:已触发的历史接力")).toBe(false);
  expect(app.enabled("label:失败停用的接力")).toBe(false);

  // Click "+ 新建例行", then switch trigger mode card to "事项完成后接力": schedule presets hide, work selector appears.
  await app.press("id:routine-create");
  await app.waitFor("id:routine-presets");
  await app.press("id:routine-mode-work-done");
  await app.waitFor("id:routine-work-select");
  expect(app.shows("id:routine-presets")).toBe(false);

  await app.type("id:routine-name", "阶段二自动接力");
  await app.type("id:routine-prompt", "验收后直接发起阶段二");
  expect(app.enabled("id:routine-save")).toBe(true);
  await app.press("id:routine-save");

  const upsertCmd = JSON.parse(app.storage().commands ?? "[]").at(-1);
  expect(upsertCmd).toMatchObject({
    type: "routine.upsert",
    routine: {
      botId: "xiaocai",
      name: "阶段二自动接力",
      prompt: "验收后直接发起阶段二",
      enabled: true,
      trigger: { kind: "work_done", workId: "w-open-1" },
    },
  });
  const createdId = upsertCmd.routine.id as string;
  await app.waitFor(`id:manage-routine-${createdId}`);
  expect(app.shows(`id:manage-routine-${createdId} >> text:事项接力`)).toBe(true);
  expect(app.shows("text:等待「阶段一：数据整理」完成 · 一次")).toBe(true);

  // Click "查看事项" from Routine Workbench -> jumps directly to WorkDetail and shows "完成后接力" section.
  await app.press(`id:routine-open-work-${createdId}`);
  await app.waitFor("id:work-detail-dialog");
  await app.waitFor("id:work-relay-routines");
  await app.waitFor(`id:work-relay-row-${createdId}`);
  expect(app.shows("id:work-relay-routines >> text:阶段二自动接力")).toBe(true);
  expect(app.shows("id:work-relay-routines >> text:等待中")).toBe(true);

  // Click "管理例行" from WorkDetail -> navigates back to Routine Workbench.
  await app.press("id:work-relay-manage");
  await app.waitFor("id:bot-configuration-dialog");
  await app.waitFor(`id:manage-routine-${createdId}`);

  // Close Routine Workbench -> Upcoming shows the active work_done routine.
  await app.press("id:bot-configuration-dialog >> label:关闭");
  await app.waitFor(`id:upcoming-routine-${createdId}`);
  expect(app.shows(`id:upcoming-routine-${createdId} >> text:等待「阶段一：数据整理」完成 · 一次`)).toBe(true);

  // Switch to another Bot with zero open works -> "事项完成后接力" shows empty hint and disables Save.
  await app.press("id:bot-other");
  await app.waitFor("id:routines-empty");
  await app.press("id:routines-empty");
  await app.waitFor("id:routine-mode-work-done");
  await app.press("id:routine-mode-work-done");
  await app.waitFor("id:routine-no-open-works");
  await app.type("id:routine-name", "无法挂接");
  await app.type("id:routine-prompt", "无上游事项");
  expect(app.enabled("id:routine-save")).toBe(false);
});
