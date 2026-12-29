import { expect, open, test } from "nsh/test";

const capture = async (app: Awaited<ReturnType<typeof open>>, name: string) => {
  await app.wait(450);
  try { await app.screenshot(`/tmp/deepbot-peer-${name}.png`); } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
};

test("remote panel shows unified empty states for activity while keeping library empty cards", async () => {
  const app = await open("../PeerPanelFixture.tsx", { width: 420, height: 800, platform: "linux" });
  await app.waitFor("text:记住的事");
  await app.waitFor("text:保存的资料");
  expect(app.count("id:peer-panel >> text:暂无")).toBe(2);
  await app.press("id:show-activity");
  await app.waitFor("text:事项");
  await app.waitFor("text:即将进行");
  await app.waitFor("id:peer-works-active >> text:暂无进行中的事项");
  await app.waitFor("id:peer-upcoming >> id:peer-routines-empty >> text:暂无例行");
  expect(app.count("id:peer-panel >> text:暂无")).toBe(0);
});

test("remote activity panel aligns visual cards, semantic status badges, compact routine group, and live deltas while staying read-only", async () => {
  const app = await open("../PeerPanelFixture.tsx", { width: 420, height: 800, platform: "linux", host: { params: { mode: "populated" } } });
  await app.waitFor("text:整理远端项目资料");
  await app.waitFor("text:每日早报");
  expect(app.shows("id:peer-work-w1 >> id:peer-work-w1-running")).toBe(true);
  expect(app.shows("id:peer-work-w1 >> text:进行中")).toBe(true);
  expect(app.shows("id:peer-work-w2 >> id:peer-work-w2-running")).toBe(false);
  expect(app.shows("id:peer-work-w2 >> text:等待")).toBe(true);
  expect(app.shows("id:peer-works-active >> text:›")).toBe(false);

  expect(app.shows("id:peer-upcoming-card")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-0 >> text:每日早报")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-0 >> text:已启用")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-1 >> text:每周巡检")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-1 >> text:已暂停")).toBe(true);
  expect(app.shows("text:每周巡检 · 已暂停")).toBe(false);
  expect(app.count("id:peer-upcoming >> role:switch")).toBe(0);
  expect(app.shows("id:peer-upcoming >> id:peer-routines >> text:全部例行")).toBe(true);

  await app.press("id:peer-work-w1");
  await app.waitFor("text:核对远端动态面板表现");
  await app.press("id:peer-panel-back");
  await app.waitFor("id:peer-works-active");

  await app.press("id:peer-routines");
  await app.waitFor("id:peer-routines-list");
  await app.waitFor("id:peer-routine-r1 >> text:已启用");
  expect(app.shows("id:peer-routine-r2 >> text:已暂停")).toBe(true);
  expect(app.count("id:peer-routines-list >> role:switch")).toBe(0);
  await app.press("id:peer-panel-back");
  await app.waitFor("id:peer-upcoming");

  await app.host.send("push-panel", {
    rows: [{ id: "w1", kind: "work", title: "整理远端项目资料", state: "等待", revision: 2 }],
    sections: [
      { title: "即将进行", rows: ["每日早报 · 已暂停", "每周巡检 · 已暂停"] },
      { title: "电脑", rows: ["便携电脑 B"] },
    ],
  });
  await app.waitFor("id:peer-work-w1-running", { state: "gone" });
  await app.waitFor("id:peer-upcoming-routine-0 >> text:已暂停");
  expect(app.shows("id:peer-upcoming-routine-0 >> text:已启用")).toBe(false);
});

test("local and remote bot activity panels match in populated and empty states", async () => {
  const app = await open("../FixtureApp.tsx", { width: 1280, height: 800, platform: "linux", host: { params: { peerActivityCompare: true } } });
  await app.waitFor("id:bot-info");
  await app.waitFor("id:works-active >> id:work-w1 >> id:work-w1-running");
  expect(app.shows("id:upcoming-routine-r1 >> text:每日早报")).toBe(true);
  expect(app.shows("id:upcoming-routine-r2 >> text:已暂停")).toBe(true);
  await capture(app, "local-with-data");

  await app.press("id:bot-remote-b");
  await app.waitFor("id:peer-works-active >> id:peer-work-rw1 >> id:peer-work-rw1-running");
  expect(app.shows("id:peer-work-rw2")).toBe(true);
  expect(app.shows("id:peer-upcoming-card")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-0 >> text:每日早报")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-0 >> text:已启用")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-1 >> text:每周巡检")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-1 >> text:已暂停")).toBe(true);
  await capture(app, "remote-with-data");

  await app.press("id:bot-other");
  await app.waitFor("id:works-active >> text:暂无进行中的事项");
  expect(app.shows("id:routines-empty >> text:暂无例行")).toBe(true);
  await capture(app, "local-empty");

  await app.press("id:bot-remote-empty");
  await app.waitFor("id:peer-works-active >> text:暂无进行中的事项");
  await app.waitFor("id:peer-upcoming >> id:peer-routines-empty >> text:暂无例行");
  await capture(app, "remote-empty");
});

test("remote v2 panel parses work_done upcoming subtitles and opens read-only routine details", async () => {
  const app = await open("../PeerPanelFixture.tsx", {
    width: 420,
    height: 800,
    platform: "linux",
    host: { params: { mode: "relay-v2" } },
  });
  await app.waitFor("id:peer-upcoming");
  expect(app.shows("id:peer-upcoming-routine-0 >> text:每日早报")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-1 >> text:阶段二自动接力")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-1 >> text:等待「整理远端项目资料」完成")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-2 >> text:暂停的接力")).toBe(true);
  expect(app.shows("id:peer-upcoming-routine-2 >> text:已暂停 · 等待「整理远端项目资料」")).toBe(true);

  await app.press("id:peer-work-w1");
  await app.waitFor("text:完成后接力");
  await app.waitFor("text:阶段二自动接力 · 等待中");
  await app.press("id:peer-panel-back");

  await app.press("id:peer-routines");
  await app.waitFor("id:peer-routines-list");
  await app.waitFor("id:peer-routine-r-relay");
  await app.waitFor("id:peer-routine-r-done");
  await capture(app, "remote-routines-v2");

  await app.press("id:peer-routine-r-relay");
  await app.waitFor("text:触发方式");
  await app.waitFor("text:事项完成后（一次）");
  await app.waitFor("text:上游验收完成后立即汇总交付并开启阶段二发布");
  await capture(app, "remote-routine-detail-v2");

  await app.press("id:peer-panel-back");
  await app.waitFor("id:peer-routines-list");
});
