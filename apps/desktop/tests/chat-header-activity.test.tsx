import { expect, open, test } from "nsh/test";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Bot, Routine, Snapshot, Work, WorkPhase } from "../../../packages/agent/src/protocol";
import { botActivityListHeights, formatRunningBadge, selectRunningWorks } from "../ui/features/chat/bot-activity-model";

const viewport = { width: 1200, height: 760, platform: "linux" } as const;
const fixture = "../FixtureApp.tsx";
const badgeTrigger = "id:chat-header-work-badge";
const badgeCount = (value: string) => `id:chat-header-work-badge >> text:${value}`;
const popover = "id:chat-header-activity-popover";

function makeWork(id: string, phase: WorkPhase, ownerBotId = "xiaocai", progress = "正在处理任务"): Work {
  const ended = phase === "done" || phase === "failed" || phase === "cancelled";
  return {
    id,
    ownerBotId,
    threadId: `dm:${ownerBotId}`,
    title: `事项-${id}`,
    goal: "测试目标",
    criteria: [],
    scope: "",
    state: ended ? "ended" : "open",
    phase,
    ...(ended ? { outcome: phase } : {}),
    revision: 1,
    artifactIds: [],
    progress,
    createdAt: 1,
    updatedAt: 1,
    reviewAttempts: 0,
    sourceMessageIds: [],
    cwd: "/tmp",
  };
}

function makeBot(id: string, fields: Partial<Bot> = {}): Bot {
  return {
    id,
    threadId: `dm:${id}`,
    name: id,
    shape: "flower",
    color: "#9EC5A7",
    instructions: "",
    modelConfigId: "default",
    folders: [],
    workspace: "/tmp",
    ...fields,
  };
}

function makeRoutine(id: string, botId = "xiaocai", enabled = true, name = `例行-${id}`): Routine {
  return {
    id,
    botId,
    name,
    prompt: "执行例行",
    enabled,
    trigger: {
      kind: "schedule",
      nextRunAt: Date.now() + 3600_000,
      intervalMs: 86_400_000,
    },
  };
}

async function openManual() {
  const app = await open(fixture, { ...viewport, host: { params: { manualSync: true, noReady: true } } });
  await app.host.send("agent", { type: "ready", version: 2, storage: "fixture" });
  return app;
}

function sync(app: Awaited<ReturnType<typeof open>>, fields: Partial<Snapshot>) {
  const base: Snapshot = {
    ...emptySnapshot(),
    localHost: { hostId: "local", label: "本机", platform: "linux" },
    bots: [makeBot("xiaocai", { name: "小菜", pinned: true }), makeBot("other", { name: "另一个 Bot" })],
    works: [],
    routines: [],
  };
  return app.host.send("agent", { type: "snapshot", snapshot: { ...base, ...fields } });
}

test("badge formatting and popover list height budgeting handle boundaries", () => {
  expect(formatRunningBadge(-3)).toEqual({ count: 0, text: "0", tone: "idle" });
  expect(formatRunningBadge(0)).toEqual({ count: 0, text: "0", tone: "idle" });
  expect(formatRunningBadge(1)).toEqual({ count: 1, text: "1", tone: "active" });
  expect(formatRunningBadge(99)).toEqual({ count: 99, text: "99", tone: "active" });
  expect(formatRunningBadge(100)).toEqual({ count: 100, text: "99+", tone: "active" });
  expect(formatRunningBadge(256)).toEqual({ count: 256, text: "99+", tone: "active" });

  const mixed: Work[] = [
    makeWork("a", "queued"),
    makeWork("b", "running"),
    makeWork("c", "waiting"),
    makeWork("d", "review"),
    makeWork("e", "done"),
    makeWork("f", "failed"),
    makeWork("g", "cancelled"),
  ];
  expect(selectRunningWorks(mixed).map((w) => w.id)).toEqual(["b"]);

  const capped = botActivityListHeights({ availableHeight: 900, workRows: 12, routineRows: 12 });
  expect(capped.worksHeight).toBeGreaterThan(0);
  expect(capped.routinesHeight).toBeGreaterThan(0);
  expect(capped.worksHeight + capped.routinesHeight).toBeLessThanOrEqual(460);

  const worksOnly = botActivityListHeights({ availableHeight: 700, workRows: 8, routineRows: 0 });
  expect(worksOnly.worksHeight).toBeGreaterThan(0);
  expect(worksOnly.routinesHeight).toBe(0);
});

test("header counter badge updates live for current bot, ignores non-running phases, and caps at 99+", async () => {
  const app = await openManual();
  await sync(app, {});
  await app.waitFor(badgeCount("0"));
  expect(app.shows("id:bot-info")).toBe(false);

  const nonRunning = [
    makeWork("q", "queued"),
    makeWork("wt", "waiting"),
    makeWork("rv", "review"),
    makeWork("dn", "done"),
    makeWork("fl", "failed"),
    makeWork("cn", "cancelled"),
    makeWork("other-run", "running", "other"),
  ];
  await sync(app, { works: nonRunning });
  await app.waitFor(badgeCount("0"));

  const run1 = makeWork("r1", "running");
  const run2 = makeWork("r2", "running");
  await sync(app, { works: [...nonRunning, run1, run2] });
  await app.waitFor(badgeCount("2"));

  await app.press("id:bot-other");
  await app.waitFor(badgeCount("1"));

  await app.press("id:bot-xiaocai");
  await app.waitFor(badgeCount("2"));

  const hundredRunning = Array.from({ length: 100 }, (_, i) => makeWork(`bulk-${i}`, "running"));
  await sync(app, { works: hundredRunning });
  await app.waitFor(badgeCount("99+"));

  await sync(app, { works: [] });
  await app.waitFor(badgeCount("0"));
});

test("badge opens anchored popover in place without info panel, shows empty and populated sections, and closes cleanly", async () => {
  const app = await openManual();
  await sync(app, {});
  await app.waitFor(badgeCount("0"));

  await app.press(badgeTrigger);
  await app.waitFor(popover);
  expect(app.shows("id:bot-info")).toBe(false);
  expect(app.shows("id:chat-header-works-empty >> text:暂无正在执行的事项")).toBe(true);
  expect(app.shows("id:chat-header-routines-empty >> text:暂无即将进行的例行")).toBe(true);

  await app.press(badgeTrigger);
  await app.waitFor(popover, { state: "gone" });
  expect(app.shows("id:bot-info")).toBe(false);

  const activeWork = makeWork("w-run", "running", "xiaocai", "正在整理报告");
  const routine = makeRoutine("rt-1", "xiaocai", true, "每日巡检");
  const otherWork = makeWork("w-other", "running", "other", "另一个 Bot 事项");
  const otherRoutine = makeRoutine("rt-other", "other", true, "其他 Bot 例行");
  await sync(app, { works: [activeWork, otherWork], routines: [routine, otherRoutine] });
  await app.waitFor(badgeCount("1"));

  await app.press(badgeTrigger);
  await app.waitFor(popover);
  expect(app.shows("id:bot-info")).toBe(false);
  expect(app.shows("id:chat-header-works-section >> text:1 件")).toBe(true);
  expect(app.shows("id:chat-header-work-w-run >> text:事项-w-run")).toBe(true);
  expect(app.shows("id:chat-header-work-w-run >> text:正在整理报告")).toBe(true);
  expect(app.shows("id:chat-header-work-w-other")).toBe(false);
  expect(app.shows("id:chat-header-routines-section >> text:1 条")).toBe(true);
  expect(app.shows("id:chat-header-routine-rt-1 >> text:每日巡检")).toBe(true);
  expect(app.shows("id:chat-header-routine-rt-other")).toBe(false);

  await app.press("id:bot-xiaocai");
  await app.waitFor(popover, { state: "gone" });
  expect(app.shows("id:bot-info")).toBe(false);

  await app.press(badgeTrigger);
  await app.waitFor(popover);
  await app.keyboard.press("Escape");
  await app.waitFor(popover, { state: "gone" });

  await app.press(badgeTrigger);
  await app.waitFor(popover);
  await app.press("id:bot-other");
  await app.waitFor(popover, { state: "gone" });
  await app.waitFor(badgeCount("1"));

  await app.press("id:bot-xiaocai");
  await app.waitFor(badgeCount("1"));
  await app.press(badgeTrigger);
  await app.waitFor(popover);
  await app.press("label:切换例行 每日巡检");
  expect(JSON.parse(app.storage().commands ?? "[]").at(-1)).toMatchObject({
    type: "routine.upsert",
    routine: { id: "rt-1", enabled: false },
  });
});

test("clicking a running work in popover opens work detail directly and keeps info panel closed", async () => {
  const app = await open(fixture, viewport);
  await app.waitFor(badgeCount("1"));
  expect(app.shows("id:bot-info")).toBe(false);

  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w1");
  await app.press("id:chat-header-work-w1");
  await app.waitFor("id:work-detail-dialog");
  await app.waitFor(popover, { state: "gone" });
  expect(app.shows("id:bot-info")).toBe(false);
});

test("long lists inside header popover render dedicated scroll containers", async () => {
  const app = await openManual();
  const manyWorks = Array.from({ length: 10 }, (_, i) => makeWork(`mw-${i}`, "running", "xiaocai", `步骤 ${i}`));
  const manyRoutines = Array.from({ length: 10 }, (_, i) => makeRoutine(`mr-${i}`, "xiaocai", true, `定时例行 ${i}`));
  await sync(app, { works: manyWorks, routines: manyRoutines });
  await app.waitFor(badgeCount("10"));

  await app.press(badgeTrigger);
  await app.waitFor(popover);
  expect(app.shows("id:chat-header-works-scroll")).toBe(true);
  expect(app.shows("id:chat-header-routines-scroll")).toBe(true);
  expect(app.shows("id:chat-header-works-section >> text:10 件")).toBe(true);
  expect(app.shows("id:chat-header-routines-section >> text:10 条")).toBe(true);
});
