import { expect, open, test } from "nsh/test";
import { defaultSettings, emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Attention, Message, Snapshot, Work } from "../../../packages/agent/src/protocol";
import type { DesktopNotificationPayload } from "../ui/services/desktop-notifications";
import { PetBubbleQueue, TASK_REMINDER_INTERVAL_MS } from "../ui/state/pet-bubbles";
import {
  createDesktopPetStubTransport,
  probeDesktopPet,
  resetDesktopPetTransport,
  sendDesktopPetNotification,
  setDesktopPetTransport,
} from "../ui/services/desktop-pet";
import {
  activateDesktopPet,
  connectDesktopPetEvents,
  disableDesktopPet,
  markDesktopPetUnavailable,
  pauseDesktopPet,
  petAvailability,
  reportDesktopPetRuntimeFailure,
  resetDesktopPetState,
  type PetAvailability,
} from "../ui/state/desktop-pet";
import {
  DesktopNotificationController,
  deliverRoutedNotification,
  evaluateNotificationPolicy,
  formatNotificationSummary,
  isApprovalAttention,
  routeNotification,
  summarizeMessageBody,
  type NotificationCandidateKind,
} from "../ui/state/desktop-notifications";

const fixture = (
  params: Record<string, string | boolean> = {},
  options: { storage?: Record<string, string>; clock?: boolean } = {},
) => open("../FixtureApp.tsx", {
  width: 1280,
  height: 900,
  platform: "linux",
  ...(options.storage ? { storage: options.storage } : {}),
  ...(options.clock ? { clock: { time: 1_700_000_000_000 } } : {}),
  host: {
    params: { recordNotifications: true, ...params },
  },
});

function readNotifications(app: { storage(): Record<string, string> }): Record<string, unknown>[] {
  const raw = app.storage()["fixture:notifications"];
  return raw ? JSON.parse(raw) as Record<string, unknown>[] : [];
}

function baseSnapshot(): Snapshot {
  const settings = defaultSettings();
  const xiaocai = {
    id: "xiaocai",
    threadId: "dm:xiaocai",
    name: "小菜",
    shape: "flower",
    color: "#9EC5A7",
    pinned: true,
    instructions: "协助",
    modelConfigId: "default",
    folders: [],
    workspace: "/tmp/w/xiaocai",
  };
  const other = {
    ...xiaocai,
    id: "other",
    threadId: "dm:other",
    name: "架构师",
    pinned: false,
  };
  const hiddenBot = {
    ...xiaocai,
    id: "hidden-bot",
    threadId: "dm:hidden-bot",
    name: "隐藏助手",
    pinned: false,
    hidden: true,
  };
  const work: Work = {
    id: "w1",
    ownerBotId: "xiaocai",
    threadId: "dm:xiaocai",
    title: "整理季度报告",
    goal: "整理季度报告",
    criteria: ["完成汇总"],
    scope: "/tmp/w/xiaocai",
    state: "open",
    phase: "running",
    revision: 1,
    artifactIds: [],
    progress: "正在收集数据",
    createdAt: 1,
    updatedAt: 1,
    reviewAttempts: 0,
    sourceMessageIds: ["m1"],
    cwd: "/tmp/w/xiaocai",
  };
  const m1: Message = {
    id: "m1",
    threadId: "dm:xiaocai",
    author: { kind: "person", id: "me" },
    kind: "text",
    text: "帮我整理季度报告",
    createdAt: 1,
    requestId: "r1",
  };
  return {
    ...emptySnapshot(),
    localHost: { hostId: "host-local", label: "本机", platform: "linux" },
    bots: [xiaocai, other, hiddenBot],
    messages: [m1],
    works: [work],
    settings,
  };
}

test("formats markdown summaries, attachments and anti-disturb policy accurately", () => {
  expect(formatNotificationSummary("## **完成** [报告](https://example.com)\n`ok` ![封面](a.png)")).toBe(
    "完成 报告 ok 封面",
  );
  expect(formatNotificationSummary("你好世界".repeat(10), 10)).toBe("你好世界你好世界你…");
  expect(summarizeMessageBody({ text: "", images: [{ id: "i1", name: "a.png", mimeType: "image/png" }] })).toBe(
    "发来了一张图片",
  );
  expect(summarizeMessageBody({ text: "", files: [{ id: "f1", name: "report.pdf", size: 10 }] })).toBe(
    "发来了文件：report.pdf",
  );

  expect(
    evaluateNotificationPolicy(
      { kind: "message", botId: "xiaocai" },
      { lifecycle: "background", currentBotId: "other", modalCoversChat: false },
      { enabled: false, onlyWhenInactive: false },
      undefined,
      10_000,
    ),
  ).toEqual({ notify: false, reason: "disabled" });

  expect(
    evaluateNotificationPolicy(
      { kind: "message", botId: "other" },
      { lifecycle: "active", currentBotId: "xiaocai", modalCoversChat: false },
      { enabled: true, onlyWhenInactive: true },
      undefined,
      10_000,
    ),
  ).toEqual({ notify: false, reason: "window_active" });

  expect(
    evaluateNotificationPolicy(
      { kind: "message", botId: "xiaocai" },
      { lifecycle: "active", currentBotId: "xiaocai", modalCoversChat: false },
      { enabled: true, onlyWhenInactive: false },
      undefined,
      10_000,
    ),
  ).toEqual({ notify: false, reason: "focused_thread" });

  expect(
    evaluateNotificationPolicy(
      { kind: "message", botId: "xiaocai" },
      { lifecycle: "active", currentBotId: "xiaocai", modalCoversChat: true },
      { enabled: true, onlyWhenInactive: false },
      undefined,
      10_000,
    ),
  ).toEqual({ notify: true });

  expect(
    evaluateNotificationPolicy(
      { kind: "message", botId: "xiaocai" },
      { lifecycle: "inactive", currentBotId: "xiaocai", modalCoversChat: false },
      { enabled: true, onlyWhenInactive: true },
      9_000,
      10_000,
      3_000,
    ),
  ).toEqual({ notify: false, reason: "throttled" });

  expect(
    evaluateNotificationPolicy(
      { kind: "work_done", botId: "xiaocai" },
      { lifecycle: "inactive", currentBotId: "xiaocai", modalCoversChat: false },
      { enabled: true, onlyWhenInactive: true },
      9_500,
      10_000,
      3_000,
    ),
  ).toEqual({ notify: true });

  expect(
    evaluateNotificationPolicy(
      { kind: "work_done", botId: "xiaocai" },
      { lifecycle: "background", currentBotId: "other", modalCoversChat: false },
      { enabled: true, onlyWhenInactive: false, mutedBotIds: new Set(["xiaocai"]) },
      undefined,
      10_000,
    ),
  ).toEqual({ notify: false, reason: "bot_muted" });

  expect(
    evaluateNotificationPolicy(
      { kind: "message", botId: "other" },
      { lifecycle: "background", currentBotId: "xiaocai", modalCoversChat: false },
      { enabled: true, onlyWhenInactive: false, mutedBotIds: new Set(["xiaocai"]) },
      undefined,
      10_000,
    ),
  ).toEqual({ notify: true });
});

test("large snapshots never replay loaded messages or approvals when the history cache fills", () => {
  const controller = new DesktopNotificationController();
  const bg = { lifecycle: "background" as const, currentBotId: "other", modalCoversChat: false };
  const on = { enabled: true, onlyWhenInactive: false };
  const flags = { isInitial: false, isReconnect: false };
  const initial = baseSnapshot();
  initial.messages = Array.from({ length: 2001 }, (_, i): Message => ({
    id: `reply-${i}`, threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
    kind: "text", text: "历史回复", createdAt: i + 1, requestId: `req-${i}`,
  }));
  initial.attentions = Array.from({ length: 2001 }, (_, i): Attention => ({
    id: `approval-${i}`, botId: "other", threadId: "dm:other", state: "open",
    kind: "approval", question: "历史审批", options: ["批准", "拒绝"], createdAt: i + 1,
  }));
  controller.handleSnapshot(emptySnapshot(), initial, { ...flags, isInitial: true }, bg, on);
  const replay = controller.handleSnapshot(initial, initial, flags, bg, on);
  expect(replay.length).toBe(0);
  const fresh = { ...initial.messages[0]!, id: "fresh", text: "新回复" };
  const next = { ...initial, messages: [...initial.messages, fresh] };
  expect(controller.handleSnapshot(initial, next, flags, bg, on).map(item => item.body)).toEqual(["新回复"]);
  expect(controller.handleThreadDelta(next, [initial.messages[0]!], bg, on, Date.now() + 5000, [initial.attentions[0]!])).toEqual([]);
});

test("controller suppresses baseline history and reconnect replays, coalesces work delivery, and tracks reopens", () => {
  const controller = new DesktopNotificationController({ cooldownMs: 3_000 });
  const initial = baseSnapshot();
  const bg = { lifecycle: "background" as const, currentBotId: "xiaocai", modalCoversChat: false };
  const on = { enabled: true, onlyWhenInactive: false };

  // Initial snapshot seeds baseline without emitting notifications.
  expect(controller.handleSnapshot(emptySnapshot(), initial, { isInitial: true, isReconnect: false }, bg, on, 1_000)).toEqual([]);

  // Reconnect snapshot never replays notifications.
  const withMissed: Snapshot = {
    ...initial,
    messages: [
      ...initial.messages,
      { id: "m-missed", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "重连补发消息", createdAt: 2, requestId: "r2" },
    ],
  };
  expect(controller.handleSnapshot(initial, withMissed, { isInitial: false, isReconnect: true }, bg, on, 2_000)).toEqual([]);

  // A live snapshot containing both work -> done and its matching result message emits ONE enriched work notification.
  const deliveredWork: Work = { ...initial.works[0]!, state: "ended", outcome: "done", phase: "done", progress: "已核对 3 项指标", revision: 2 };
  const deliveryMsg: Message = {
    id: "m-delivery",
    threadId: "dm:xiaocai",
    author: { kind: "bot", id: "xiaocai" },
    kind: "result",
    text: "季度报告已汇总并导出到工作区",
    workId: "w1",
    workTitle: "整理季度报告",
    createdAt: 3,
    requestId: "delivery:1",
  };
  const afterDone: Snapshot = {
    ...withMissed,
    works: [deliveredWork],
    messages: [...withMissed.messages, deliveryMsg],
  };
  const donePayloads = controller.handleSnapshot(withMissed, afterDone, { isInitial: false, isReconnect: false }, bg, on, 5_000);
  expect(donePayloads).toHaveLength(1);
  expect(donePayloads[0]).toMatchObject({
    title: "小菜",
    subtitle: "事项已完成",
    body: "「整理季度报告」季度报告已汇总并导出到工作区",
    botId: "xiaocai",
    workId: "w1",
  });

  // A follow-up delta replaying the same work result is deduplicated, and an immediate ordinary chatter reply is throttled.
  expect(controller.handleThreadDelta(afterDone, [deliveryMsg], bg, on, 5_500)).toEqual([]);
  expect(
    controller.handleThreadDelta(
      afterDone,
      [{ id: "m-post-review-chatter", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "已经帮你收尾好了", createdAt: 4, requestId: "r-post" }],
      bg,
      on,
      5_600,
    ),
  ).toEqual([]);

  // Reopening the work and completing it again emits a fresh notification.
  const { outcome: _outcome, ...reopenedBase } = deliveredWork;
  const reopened: Work = { ...reopenedBase, state: "open", phase: "running", revision: 3 };
  expect(controller.handleWorkUpdated({ ...afterDone, works: [reopened] }, reopened, bg, on, 10_000)).toEqual([]);
  const failed: Work = { ...reopened, state: "ended", outcome: "failed", phase: "failed", progress: "数据源超时", revision: 4 };
  const failedPayloads = controller.handleWorkUpdated({ ...afterDone, works: [failed] }, failed, bg, on, 12_000);
  expect(failedPayloads).toHaveLength(1);
  expect(failedPayloads[0]).toMatchObject({
    title: "小菜",
    subtitle: "事项执行失败",
    body: "「整理季度报告」数据源超时",
    workId: "w1",
  });
});

test("dismissing a completion still lets the reopened work show its next failure on the pet", () => {
  const controller = new DesktopNotificationController();
  const queue = new PetBubbleQueue();
  const initial = baseSnapshot();
  const bg = { lifecycle: "background" as const, currentBotId: "other", modalCoversChat: false };
  const on = { enabled: true, onlyWhenInactive: false };
  const pet = { status: "active" as const, backend: "linux-xwayland" as const };
  controller.handleSnapshot(emptySnapshot(), initial, { isInitial: true, isReconnect: false }, bg, on);
  const original = initial.works[0]!;
  const done: Work = { ...original, state: "ended", phase: "done", outcome: "done", assignmentId: "first", revision: 2 };
  const completed = { ...initial, works: [done] };
  const [first] = controller.planTransition({
    kind: "snapshot", previous: initial, next: completed, isInitial: false, isReconnect: false,
  }, bg, on, pet, 1000);
  expect(queue.enqueue(first!.event, 1000)).toBe(true);
  expect(queue.dismiss(first!.event.id, 1100)).toBe(true);
  const reopened: Work = { ...original, assignmentId: "second", revision: 3 };
  const running = { ...initial, works: [reopened] };
  controller.planTransition({ kind: "work.updated", previous: completed, next: running, work: reopened }, bg, on, pet, 1200);
  const failed: Work = { ...reopened, state: "ended", phase: "failed", outcome: "failed", revision: 4 };
  const [second] = controller.planTransition({
    kind: "work.updated", previous: running, next: { ...initial, works: [failed] }, work: failed,
  }, bg, on, pet, 1300);
  expect(queue.enqueue(second!.event, 1300)).toBe(true);
  expect(queue.renderStack().bubbles[0]).toMatchObject({ kind: "work_failed", workId: original.id });
  expect(queue.enqueue(first!.event, 1400)).toBe(false);
});

test("remote done summaries notify on a second completion after the same work reopens", () => {
  const controller = new DesktopNotificationController();
  const queue = new PetBubbleQueue();
  const initial = baseSnapshot();
  const bg = { lifecycle: "background" as const, currentBotId: "xiaocai", modalCoversChat: false };
  const on = { enabled: true, onlyWhenInactive: false };
  const pet = { status: "active" as const, backend: "linux-xwayland" as const };
  const remote = (at?: number): Snapshot => ({
    ...initial,
    bots: [{ ...initial.bots[1]!, homeHostId: "peer", recentDoneWorkIds: at ? [{ id: "same-work", at }] : [] }],
  });
  const update = (previous: Snapshot, next: Snapshot, now: number) => controller.planTransition({
    kind: "snapshot", previous, next, isInitial: false, isReconnect: false,
  }, bg, on, pet, now);
  const open = remote();
  controller.handleSnapshot(emptySnapshot(), open, { isInitial: true, isReconnect: false }, bg, on);
  const [first] = update(open, remote(1000), 1000);
  expect(queue.enqueue(first!.event, 1000)).toBe(true);
  expect(queue.dismiss(first!.event.id, 1100)).toBe(true);
  expect(update(remote(1000), open, 1200)).toEqual([]);
  const second = update(open, remote(1300), 1300);
  expect(second).toHaveLength(1);
  expect(queue.enqueue(second[0]!.event, 1300)).toBe(true);
  expect(queue.renderStack().bubbles[0]).toMatchObject({ kind: "work_done", workId: "same-work" });
  expect(update(remote(1300), remote(1300), 1400)).toEqual([]);
});

test("an incoming remote result and the following directory completion are one notification", () => {
  const controller = new DesktopNotificationController();
  const initial = baseSnapshot();
  const bot = { ...initial.bots[1]!, homeHostId: "peer", recentDoneWorkIds: [] };
  const open: Snapshot = { ...initial, bots: [bot], works: [], messages: [] };
  const bg = { lifecycle: "background" as const, currentBotId: "xiaocai", modalCoversChat: false };
  const on = { enabled: true, onlyWhenInactive: false };
  controller.handleSnapshot(emptySnapshot(), open, { isInitial: true, isReconnect: false }, bg, on);
  const result: Message = {
    id: "peer/result", threadId: bot.threadId, author: { kind: "bot", id: bot.id },
    kind: "result", text: "已交付", workId: "remote-work", createdAt: 990, requestId: "delivery:1",
  };
  const delivered = { ...open, messages: [result] };
  expect(controller.handleThreadDelta(delivered, [result], bg, on, 1000)).toHaveLength(1);
  const done = { ...delivered, bots: [{ ...bot, recentDoneWorkIds: [{ id: result.workId!, at: 995 }] }] };
  expect(controller.handleSnapshot(delivered, done, { isInitial: false, isReconnect: false }, bg, on, 1100)).toEqual([]);
});

test("owner-local work IDs do not merge notifications across two devices", () => {
  const controller = new DesktopNotificationController();
  const initial = baseSnapshot();
  const remote = { ...initial.bots[1]!, homeHostId: "peer", recentDoneWorkIds: [] };
  const open = { ...initial, bots: [initial.bots[0]!, remote] };
  const bg = { lifecycle: "background" as const, currentBotId: "xiaocai", modalCoversChat: false };
  const on = { enabled: true, onlyWhenInactive: false };
  controller.handleSnapshot(emptySnapshot(), open, { isInitial: true, isReconnect: false }, bg, on);
  const work: Work = { ...initial.works[0]!, state: "ended", phase: "done", outcome: "done", updatedAt: 1000 };
  const done = {
    ...open, works: [work],
    bots: [initial.bots[0]!, { ...remote, recentDoneWorkIds: [{ id: work.id, at: work.updatedAt }] }],
  };
  const notifications = controller.handleSnapshot(open, done, { isInitial: false, isReconnect: false }, bg, on, 1000);
  expect(notifications.map(n => n.botId)).toEqual(["xiaocai", "other"]);
  expect(new Set(notifications.map(n => n.tag)).size).toBe(2);
});

test("controller ignores cancelled works, hidden bots, own messages, and peer-bot hops while throttling bursts", () => {
  const controller = new DesktopNotificationController({ cooldownMs: 3_000 });
  const initial = baseSnapshot();
  const bg = { lifecycle: "background" as const, currentBotId: "xiaocai", modalCoversChat: false };
  const on = { enabled: true, onlyWhenInactive: false };
  controller.handleSnapshot(emptySnapshot(), initial, { isInitial: true, isReconnect: false }, bg, on, 1_000);

  // Cancelled work never notifies.
  const cancelled: Work = { ...initial.works[0]!, state: "ended", outcome: "cancelled", phase: "cancelled", revision: 2 };
  expect(controller.handleWorkUpdated({ ...initial, works: [cancelled] }, cancelled, bg, on, 2_000)).toEqual([]);

  // Hidden bot, own message, and peer-bot handoff message never notify.
  const ignoredMessages: Message[] = [
    { id: "m-hidden", threadId: "dm:hidden-bot", author: { kind: "bot", id: "hidden-bot" }, kind: "text", text: "隐藏消息", createdAt: 2, requestId: "rh" },
    { id: "m-self", threadId: "dm:xiaocai", author: { kind: "person", id: "me" }, kind: "text", text: "我自己发的", createdAt: 3, requestId: "rs" },
    {
      id: "m-peer",
      threadId: "dm:xiaocai",
      author: { kind: "bot", id: "other" },
      kind: "text",
      text: "团队转交",
      createdAt: 4,
      requestId: "rp",
      collaboration: { fromBotId: "other", fromBotName: "架构师", toBotId: "xiaocai", toBotName: "小菜", via: "team", hop: 1 },
    },
  ];
  expect(controller.handleThreadDelta(initial, ignoredMessages, bg, on, 3_000)).toEqual([]);

  // Multiple messages in one delta coalesce to the highest-priority one (ask > text).
  const batchPayloads = controller.handleThreadDelta(
    initial,
    [
      { id: "m-b1", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "普通进展", createdAt: 5, requestId: "b1" },
      { id: "m-b2", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "ask", text: "需要确认部署方式", createdAt: 6, requestId: "b2" },
    ],
    bg,
    on,
    4_000,
  );
  expect(batchPayloads).toHaveLength(1);
  expect(batchPayloads[0]).toMatchObject({ title: "架构师", subtitle: "需要你确认", body: "需要确认部署方式" });

  // Rapid ordinary replies from the same Bot are throttled within cooldownMs, then allowed after cooldownMs.
  const first = controller.handleThreadDelta(
    initial,
    [{ id: "m-t1", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "第一条回复", createdAt: 7, requestId: "t1" }],
    bg,
    on,
    10_000,
  );
  expect(first).toHaveLength(1);
  const throttled = controller.handleThreadDelta(
    initial,
    [{ id: "m-t2", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "第二条连发", createdAt: 8, requestId: "t2" }],
    bg,
    on,
    11_500,
  );
  expect(throttled).toEqual([]);
  const afterCooldown = controller.handleThreadDelta(
    initial,
    [{ id: "m-t3", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "冷却后回复", createdAt: 9, requestId: "t3" }],
    bg,
    on,
    13_500,
  );
  expect(afterCooldown).toHaveLength(1);
  expect(afterCooldown[0]).toMatchObject({ title: "小菜", body: "冷却后回复" });
});

test("AppShell notifies on background/other-bot replies and work completions while suppressing active focused chat", async () => {
  const app = await fixture({}, { clock: true });
  await app.waitFor("id:sidebar-account");
  expect(readNotifications(app)).toEqual([]);

  // Active and viewing xiaocai: xiaocai's reply is suppressed, while another Bot's reply notifies.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{ id: "m-active-self", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "前台聚焦内回复", createdAt: 2, requestId: "r-a1" }],
  });
  expect(readNotifications(app)).toEqual([]);

  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:other",
    typing: false,
    messages: [{ id: "m-active-other", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "另一个 Bot 发来消息", createdAt: 3, requestId: "r-a2" }],
  });
  await app.waitUntil(() => readNotifications(app).length === 1);
  expect(readNotifications(app)[0]).toMatchObject({ title: "另一个 Bot", body: "另一个 Bot 发来消息", botId: "other" });

  // Leaving the window to background/inactive enables notifications for the currently selected Bot too.
  await app.setLifecycle("background");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{ id: "m-bg-1", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "后台收到小菜回复", createdAt: 4, requestId: "r-b1" }],
  });
  await app.waitUntil(() => readNotifications(app).length === 2);
  expect(readNotifications(app)[1]).toMatchObject({ title: "小菜", body: "后台收到小菜回复", botId: "xiaocai" });

  // A rapid follow-up message within 3s is throttled; a work completion still notifies immediately.
  await app.clock!.runFor(1_000);
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{ id: "m-bg-2", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "1秒内刷屏回复", createdAt: 5, requestId: "r-b2" }],
  });
  expect(readNotifications(app)).toHaveLength(2);

  await app.host.send("agent", {
    type: "work.updated",
    work: {
      id: "w1",
      ownerBotId: "xiaocai",
      threadId: "dm:xiaocai",
      title: "整理资料",
      goal: "整理资料",
      criteria: ["有结果"],
      scope: "当前目录",
      state: "ended",
      outcome: "done",
      phase: "done",
      revision: 2,
      artifactIds: [],
      progress: "所有资料已归档",
      createdAt: 1,
      updatedAt: 6,
      reviewAttempts: 0,
      sourceMessageIds: ["m1"],
      assignmentId: "a1",
      cwd: "/tmp/deepbot-project",
    },
  });
  await app.waitUntil(() => readNotifications(app).length === 3);
  expect(readNotifications(app)[2]).toMatchObject({
    title: "小菜",
    subtitle: "事项已完成",
    body: "「整理资料」所有资料已归档",
    botId: "xiaocai",
    workId: "w1",
  });

  // Clicking a notification activates and switches to that Bot.
  await app.setLifecycle("active");
  await app.host.send("desktop-notification-activate", { botId: "other" });
  await app.waitFor("text:另一个 Bot 发来消息");
});

test("inactive-only stops periodic pet reminders in the foreground but still allows hover", async () => {
  const app = await fixture({ petStub: true }, { clock: true });
  const reminderVisible = () => {
    const stats = JSON.parse(app.storage()["fixture:pet-stats"] ?? "{}");
    return stats.bubbleIds?.includes("reminder:unread:other") === true;
  };
  await app.waitFor("id:sidebar-account");
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-pet-enabled");
  await app.press("id:settings-notifications-inactive-only");
  await app.press("id:settings-pet-enabled");
  await app.waitFor("id:settings-pet-reset-position");
  await app.press("label:关闭设置");
  await app.host.send("agent", {
    type: "thread.delta", threadId: "dm:other", typing: false,
    messages: [{ id: "unread", threadId: "dm:other", author: { kind: "bot", id: "other" },
      kind: "text", text: "前台未读", createdAt: 1_700_000_000_010, requestId: "unread" }],
  });
  await app.clock!.runFor(TASK_REMINDER_INTERVAL_MS + 100);
  expect(reminderVisible()).toBe(false);
  await app.host.send("pet-event", { type: "pet_hover_changed", hovered: true });
  await app.waitUntil(reminderVisible);
  await app.host.send("pet-event", { type: "pet_hover_changed", hovered: false });
  await app.clock!.runFor(2000);
  expect(reminderVisible()).toBe(false);
  await app.setLifecycle("inactive");
  await app.clock!.runFor(TASK_REMINDER_INTERVAL_MS + 100);
  expect(reminderVisible()).toBe(true);
});

test("General settings notification toggles control inactive-only mode, DND mute, and persist to storage", async () => {
  const app = await fixture();
  await app.waitFor("id:sidebar-account");
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-notifications-enabled");
  expect(app.enabled("id:settings-notifications-inactive-only")).toBe(true);

  // Enable inactive-only mode and close settings.
  await app.press("id:settings-notifications-inactive-only");
  await app.waitUntil(() => JSON.parse(app.storage().preferences ?? "{}").desktopNotificationsOnlyWhenInactive === true);
  await app.press("label:关闭设置");
  await app.waitFor("id:settings", { state: "gone" });

  // While active, another Bot's reply is now suppressed.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:other",
    typing: false,
    messages: [{ id: "m-inactive-only-1", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "前台时静默", createdAt: 2, requestId: "io-1" }],
  });
  expect(readNotifications(app)).toEqual([]);

  // Switching to inactive allows the notification through.
  await app.setLifecycle("inactive");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:other",
    typing: false,
    messages: [{ id: "m-inactive-only-2", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "失焦后提醒", createdAt: 3, requestId: "io-2" }],
  });
  await app.waitUntil(() => readNotifications(app).length === 1);
  expect(readNotifications(app)[0]).toMatchObject({ title: "另一个 Bot", body: "失焦后提醒" });

  // Turn off master switch (DND): secondary toggle disables and background replies are suppressed.
  await app.setLifecycle("active");
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-notifications-enabled");
  await app.press("id:settings-notifications-enabled");
  await app.waitUntil(() => JSON.parse(app.storage().preferences ?? "{}").desktopNotifications === false);
  expect(app.enabled("id:settings-notifications-inactive-only")).toBe(false);
  await app.press("label:关闭设置");
  await app.waitFor("id:settings", { state: "gone" });

  await app.setLifecycle("background");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{ id: "m-muted", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "免打扰时不提醒", createdAt: 4, requestId: "io-3" }],
  });
  expect(readNotifications(app)).toHaveLength(1);
});

test("notification backend failures and exceptions degrade safely without error toasts", async () => {
  for (const mode of ["throw", "degraded"]) {
    const app = await fixture({ notificationMode: mode });
    await app.waitFor("id:sidebar-account");
    await app.setLifecycle("background");
    await app.host.send("agent", {
      type: "thread.delta",
      threadId: "dm:xiaocai",
      typing: false,
      messages: [{ id: `m-${mode}`, threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: `降级验证 ${mode}`, createdAt: 10, requestId: `req-${mode}` }],
    });
    await app.waitUntil(() => readNotifications(app).length === 1);
    await app.waitFor(`text:降级验证 ${mode}`);
    expect(app.shows("id:feedback-error")).toBe(false);
  }
});

test("sidebar context menu mutes and unmutes a single Bot persistently, suppressing both replies and work completions", async () => {
  const app = await fixture();
  await app.waitFor("id:bot-other");
  expect(app.shows("id:bot-muted-other")).toBe(false);

  // Mute "other" via sidebar context menu.
  await app.rightClick("id:bot-other");
  expect(app.menu()?.map(item => item.label)).toContain("消息免打扰");
  await app.chooseMenuItem("消息免打扰");
  await app.waitFor("id:bot-muted-other");
  await app.waitUntil(() => {
    const saved = JSON.parse(app.storage().preferences ?? "{}") as { mutedNotificationBotIds?: string[] };
    return Boolean(saved.mutedNotificationBotIds?.includes("other"));
  });

  // In background: muted Bot's reply and work completion do not notify, while unread badge & preview still update, and unmuted Bot still notifies.
  await app.setLifecycle("background");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:other",
    typing: false,
    messages: [{ id: "m-other-muted-1", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "免打扰 Bot 新消息", createdAt: 20, requestId: "rm-1" }],
  });
  await app.waitFor("text:免打扰 Bot 新消息");
  await app.waitFor("id:unread-other");
  expect(readNotifications(app)).toEqual([]);

  await app.host.send("agent", {
    type: "work.updated",
    work: {
      id: "w-other-1",
      ownerBotId: "other",
      threadId: "dm:other",
      title: "免打扰事项",
      goal: "免打扰事项",
      criteria: ["完成"],
      scope: "当前目录",
      state: "ended",
      outcome: "done",
      phase: "done",
      revision: 2,
      artifactIds: [],
      progress: "已交付",
      createdAt: 1,
      updatedAt: 21,
      reviewAttempts: 0,
      sourceMessageIds: [],
      cwd: "/tmp/deepbot-project",
    },
  });
  expect(readNotifications(app)).toEqual([]);

  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{ id: "m-xiaocai-unmuted", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "未免打扰 Bot 正常提醒", createdAt: 22, requestId: "rm-2" }],
  });
  await app.waitUntil(() => readNotifications(app).length === 1);
  expect(readNotifications(app)[0]).toMatchObject({ title: "小菜", body: "未免打扰 Bot 正常提醒", botId: "xiaocai" });

  // Unmute "other" via context menu: indicator disappears and subsequent reply notifies.
  await app.setLifecycle("active");
  await app.rightClick("id:bot-other");
  expect(app.menu()?.map(item => item.label)).toContain("取消消息免打扰");
  await app.chooseMenuItem("取消消息免打扰");
  await app.waitFor("id:bot-muted-other", { state: "gone" });
  await app.waitUntil(() => {
    const saved = JSON.parse(app.storage().preferences ?? "{}") as { mutedNotificationBotIds?: string[] };
    return !saved.mutedNotificationBotIds?.includes("other");
  });

  await app.setLifecycle("background");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:other",
    typing: false,
    messages: [{ id: "m-other-unmuted", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "取消免打扰后恢复提醒", createdAt: 23, requestId: "rm-3" }],
  });
  await app.waitUntil(() => readNotifications(app).length === 2);
  expect(readNotifications(app)[1]).toMatchObject({ title: "另一个 Bot", body: "取消免打扰后恢复提醒", botId: "other" });
});

test("persisted per-Bot mute state restores on startup for pinned Bots and suppresses notifications", async () => {
  const app = await fixture({}, {
    storage: {
      preferences: JSON.stringify({
        autoOpenInfo: false,
        desktopNotifications: true,
        desktopNotificationsOnlyWhenInactive: false,
        mutedNotificationBotIds: ["xiaocai"],
        hiddenPeerDevices: [],
      }),
    },
  });
  await app.waitFor("id:bot-muted-xiaocai");
  await app.setLifecycle("background");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{ id: "m-restored-mute", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "重启后仍免打扰", createdAt: 30, requestId: "rr-1" }],
  });
  await app.waitFor("text:重启后仍免打扰");
  expect(readNotifications(app)).toEqual([]);
});

test("routes all notification kinds across pet availability states and anti-disturb policies", () => {
  const allKinds: NotificationCandidateKind[] = ["approval", "work_failed", "work_done", "ask", "message"];
  const ordinaryKinds: NotificationCandidateKind[] = ["work_failed", "work_done", "ask", "message"];
  const activePet: PetAvailability = { status: "active", backend: "linux-xwayland" };
  const disabledPet: PetAvailability = { status: "disabled" };
  const pausedManual: PetAvailability = { status: "paused", reason: "manual_hide" };
  const pausedFullscreen: PetAvailability = { status: "paused", reason: "fullscreen" };
  const pausedFocusDnd: PetAvailability = { status: "paused", reason: "focus_dnd" };
  const unavailablePets: PetAvailability[] = [
    { status: "unavailable", reason: "wayland_without_xwayland" },
    { status: "unavailable", reason: "x11_no_compositor" },
    { status: "unavailable", reason: "unsupported_platform" },
    { status: "unavailable", reason: "window_init_failed", detail: "crashed" },
    { status: "unavailable", reason: "native_unavailable" },
  ];

  // Active pet: ordinary -> pet-only with fallback; approval -> pet + system dual dispatch.
  for (const kind of ordinaryKinds) {
    expect(routeNotification({ kind }, activePet)).toEqual({
      pet: true,
      system: false,
      fallbackToSystemOnPetFailure: true,
    });
  }
  expect(routeNotification({ kind: "approval" }, activePet)).toEqual({
    pet: true,
    system: true,
    fallbackToSystemOnPetFailure: false,
  });

  // Disabled / manual-hide / fullscreen / unavailable: all kinds degrade to system notifications.
  for (const availability of [disabledPet, pausedManual, pausedFullscreen, ...unavailablePets]) {
    for (const kind of allKinds) {
      expect(routeNotification({ kind }, availability)).toEqual({
        pet: false,
        system: true,
        fallbackToSystemOnPetFailure: false,
      });
    }
  }

  // focus_dnd pause silences both pet and system even at router layer.
  for (const kind of allKinds) {
    expect(routeNotification({ kind }, pausedFocusDnd)).toEqual({
      pet: false,
      system: false,
      fallbackToSystemOnPetFailure: false,
    });
  }

  // Policy matrix: global disable and focusDnd silence everything including approval.
  const bg = { lifecycle: "background" as const, currentBotId: "other", modalCoversChat: false };
  for (const kind of allKinds) {
    expect(
      evaluateNotificationPolicy({ kind, botId: "xiaocai" }, bg, { enabled: false, onlyWhenInactive: false }, undefined, 10_000),
    ).toEqual({ notify: false, reason: "disabled" });
    expect(
      evaluateNotificationPolicy(
        { kind, botId: "xiaocai" },
        bg,
        { enabled: true, onlyWhenInactive: false, focusDnd: true },
        undefined,
        10_000,
      ),
    ).toEqual({ notify: false, reason: "focus_dnd" });
  }

  // Per-Bot mute suppresses ordinary notifications but lets approval penetrate.
  const mutedSettings = { enabled: true, onlyWhenInactive: false, mutedBotIds: new Set(["xiaocai"]) };
  for (const kind of ordinaryKinds) {
    expect(evaluateNotificationPolicy({ kind, botId: "xiaocai" }, bg, mutedSettings, undefined, 10_000)).toEqual({
      notify: false,
      reason: "bot_muted",
    });
  }
  expect(evaluateNotificationPolicy({ kind: "approval", botId: "xiaocai" }, bg, mutedSettings, undefined, 10_000)).toEqual({
    notify: true,
  });

  // onlyWhenInactive + active window: ordinary suppressed; unfocused approval gets pet_only constraint.
  const activeOther = { lifecycle: "active" as const, currentBotId: "xiaocai", modalCoversChat: false };
  const inactiveOnly = { enabled: true, onlyWhenInactive: true };
  for (const kind of ordinaryKinds) {
    expect(evaluateNotificationPolicy({ kind, botId: "other" }, activeOther, inactiveOnly, undefined, 10_000)).toEqual({
      notify: false,
      reason: "window_active",
    });
  }
  const approvalActiveDecision = evaluateNotificationPolicy(
    { kind: "approval", botId: "other" },
    activeOther,
    inactiveOnly,
    undefined,
    10_000,
  );
  expect(approvalActiveDecision).toEqual({ notify: true, constraint: "pet_only" });
  expect(routeNotification({ kind: "approval" }, activePet, { constraint: "pet_only" })).toEqual({
    pet: true,
    system: false,
    fallbackToSystemOnPetFailure: false,
  });
  expect(routeNotification({ kind: "approval" }, disabledPet, { constraint: "pet_only" })).toEqual({
    pet: false,
    system: false,
    fallbackToSystemOnPetFailure: false,
  });

  // Focused thread suppresses even approval (user is already looking at the approval card).
  expect(
    evaluateNotificationPolicy(
      { kind: "approval", botId: "xiaocai" },
      { lifecycle: "active", currentBotId: "xiaocai", modalCoversChat: false },
      { enabled: true, onlyWhenInactive: true },
      undefined,
      10_000,
    ),
  ).toEqual({ notify: false, reason: "focused_thread" });

  // 3s cooldown applies only to ordinary messages; approval / ask / work_* bypass cooldown.
  for (const kind of ["approval", "ask", "work_done", "work_failed"] as const) {
    expect(
      evaluateNotificationPolicy({ kind, botId: "xiaocai" }, bg, { enabled: true, onlyWhenInactive: false }, 9_500, 10_000, 3_000),
    ).toEqual({ notify: true });
  }
  expect(
    evaluateNotificationPolicy({ kind: "message", botId: "xiaocai" }, bg, { enabled: true, onlyWhenInactive: false }, 9_500, 10_000, 3_000),
  ).toEqual({ notify: false, reason: "throttled" });
});

test("controller classifies approvals vs ordinary asks, handles attention.opened and attention-only deltas without duplicates", () => {
  const controller = new DesktopNotificationController({ cooldownMs: 3_000 });
  const baselineAtt: Attention = {
    id: "att-baseline",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    kind: "approval",
    question: "初始化已存在的审批",
    options: ["批准", "拒绝"],
    state: "open",
    createdAt: 1,
  };
  const initial: Snapshot = { ...baseSnapshot(), attentions: [baselineAtt] };
  const bg = { lifecycle: "background" as const, currentBotId: "xiaocai", modalCoversChat: false };
  const on = { enabled: true, onlyWhenInactive: false };
  const activePet: PetAvailability = { status: "active", backend: "linux-xwayland" };

  expect(isApprovalAttention(baselineAtt)).toBe(true);
  expect(isApprovalAttention({ ...baselineAtt, state: "resolved" })).toBe(false);
  expect(isApprovalAttention({ ...baselineAtt, kind: "decision" })).toBe(false);
  expect(isApprovalAttention({ ...baselineAtt, kind: "rule" })).toBe(false);
  expect(isApprovalAttention({ ...baselineAtt, kind: "external" })).toBe(true);
  expect(
    isApprovalAttention({
      ...baselineAtt,
      kind: "decision",
      remoteRequest: { kind: "approval", options: ["批准", "拒绝"] },
    }),
  ).toBe(true);

  // Baseline open attention never fires on initial snapshot.
  expect(
    controller.planTransition(
      { kind: "snapshot", previous: emptySnapshot(), next: initial, isInitial: true, isReconnect: false },
      bg,
      on,
      activePet,
      1_000,
    ),
  ).toEqual([]);

  // 1) ask message linked to T3 approval -> kind: approval, dual-dispatched when pet is active.
  const t3Approval: Attention = {
    id: "att-t3",
    botId: "other",
    threadId: "dm:other",
    workId: "w-t3",
    kind: "approval",
    question: "允许执行 pnpm test 吗？",
    options: ["批准", "拒绝"],
    state: "open",
    remoteRequest: {
      kind: "approval",
      options: ["批准", "拒绝"],
      executor: { kind: "t3", assignee: "t3code", label: "T3 Code" },
    },
    createdAt: 10,
  };
  const t3AskMsg: Message = {
    id: "m-t3-ask",
    threadId: "dm:other",
    author: { kind: "bot", id: "other" },
    kind: "ask",
    text: "允许执行 pnpm test 吗？",
    attentionId: "att-t3",
    workId: "w-t3",
    createdAt: 10,
    requestId: "ask:att-t3",
  };
  const nextWithT3: Snapshot = {
    ...initial,
    attentions: [...initial.attentions, t3Approval],
    messages: [...initial.messages, t3AskMsg],
  };
  const routedT3 = controller.planTransition(
    { kind: "thread.delta", previous: initial, next: nextWithT3, messages: [t3AskMsg], attentions: [t3Approval] },
    bg,
    on,
    activePet,
    2_000,
  );
  expect(routedT3).toHaveLength(1);
  expect(routedT3[0]!.event).toMatchObject({
    id: "approval:att-t3",
    kind: "approval",
    botId: "other",
    attentionId: "att-t3",
    workId: "w-t3",
    payload: {
      title: "架构师",
      subtitle: "T3 Code 需要审批",
      body: "允许执行 pnpm test 吗？",
      tag: "approval:att-t3",
    },
  });
  expect(routedT3[0]!.route).toEqual({ pet: true, system: true, fallbackToSystemOnPetFailure: false });

  // A follow-up attention.opened for the same att-t3 is deduplicated.
  expect(
    controller.planTransition(
      { kind: "attention.opened", previous: nextWithT3, next: nextWithT3, attention: t3Approval },
      bg,
      on,
      activePet,
      2_100,
    ),
  ).toEqual([]);

  // 2) ask message linked to decision attention -> kind: ask, pet-only when pet is active.
  const decisionAtt: Attention = {
    id: "att-decision",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    kind: "decision",
    question: "优先发布哪个版本？",
    options: ["v1", "v2"],
    state: "open",
    createdAt: 11,
  };
  const decisionMsg: Message = {
    id: "m-decision-ask",
    threadId: "dm:xiaocai",
    author: { kind: "bot", id: "xiaocai" },
    kind: "ask",
    text: "优先发布哪个版本？",
    attentionId: "att-decision",
    createdAt: 11,
    requestId: "ask:att-decision",
  };
  const nextWithDecision: Snapshot = {
    ...nextWithT3,
    attentions: [...nextWithT3.attentions, decisionAtt],
    messages: [...nextWithT3.messages, decisionMsg],
  };
  const routedAsk = controller.planTransition(
    { kind: "thread.delta", previous: nextWithT3, next: nextWithDecision, messages: [decisionMsg], attentions: [decisionAtt] },
    bg,
    on,
    activePet,
    3_000,
  );
  expect(routedAsk).toHaveLength(1);
  expect(routedAsk[0]!.event.kind).toBe("ask");
  expect(routedAsk[0]!.event.payload.subtitle).toBe("需要你确认");
  expect(routedAsk[0]!.route).toEqual({ pet: true, system: false, fallbackToSystemOnPetFailure: true });

  // 3) Direct attention.opened (Herdr external approval) fires even without any message, and suppresses companion ask duplicate.
  const herdrAtt: Attention = {
    id: "att-herdr",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    kind: "external",
    question: "终端请求确认删除缓存",
    options: ["批准", "拒绝"],
    state: "open",
    remoteRequest: {
      kind: "external",
      executor: { kind: "herdr", assignee: "herdr", label: "Herdr" },
    },
    createdAt: 12,
  };
  const nextWithHerdr: Snapshot = { ...nextWithDecision, attentions: [...nextWithDecision.attentions, herdrAtt] };
  const routedHerdr = controller.planTransition(
    { kind: "attention.opened", previous: nextWithDecision, next: nextWithHerdr, attention: herdrAtt },
    bg,
    { enabled: true, onlyWhenInactive: false, mutedBotIds: new Set(["xiaocai"]) },
    activePet,
    4_000,
  );
  expect(routedHerdr).toHaveLength(1);
  expect(routedHerdr[0]!.event).toMatchObject({
    id: "approval:att-herdr",
    kind: "approval",
    attentionId: "att-herdr",
    payload: { subtitle: "Herdr 需要审批", body: "终端请求确认删除缓存", tag: "approval:att-herdr" },
  });
  expect(routedHerdr[0]!.route).toEqual({ pet: true, system: true, fallbackToSystemOnPetFailure: false });

  // Companion ask message arriving afterwards does not duplicate the notification.
  const companionAsk: Message = {
    id: "m-herdr-ask",
    threadId: "dm:xiaocai",
    author: { kind: "bot", id: "xiaocai" },
    kind: "ask",
    text: "终端请求确认删除缓存",
    attentionId: "att-herdr",
    createdAt: 12,
    requestId: "ask:att-herdr",
  };
  expect(
    controller.planTransition(
      { kind: "thread.delta", previous: nextWithHerdr, next: nextWithHerdr, messages: [companionAsk] },
      bg,
      on,
      activePet,
      4_100,
    ),
  ).toEqual([]);

  // 4) Attention-only thread.delta (messages: []) emits notification for new open attention.
  const deltaOnlyAtt: Attention = {
    id: "att-delta-only",
    botId: "other",
    threadId: "dm:other",
    kind: "approval",
    question: "批准写入配置文件",
    options: ["批准", "拒绝"],
    state: "open",
    createdAt: 13,
  };
  const nextWithDeltaOnly: Snapshot = { ...nextWithHerdr, attentions: [...nextWithHerdr.attentions, deltaOnlyAtt] };
  const routedDeltaOnly = controller.planTransition(
    { kind: "thread.delta", previous: nextWithHerdr, next: nextWithDeltaOnly, messages: [], attentions: [deltaOnlyAtt] },
    bg,
    on,
    { status: "disabled" },
    5_000,
  );
  expect(routedDeltaOnly).toHaveLength(1);
  expect(routedDeltaOnly[0]!.event.id).toBe("approval:att-delta-only");
  expect(routedDeltaOnly[0]!.route).toEqual({ pet: false, system: true, fallbackToSystemOnPetFailure: false });
});

test("pet delivery stub supports dual dispatch, runtime circuit-breaker fallback, and window_lost degradation", async () => {
  resetDesktopPetState();
  resetDesktopPetTransport();

  // Default state is disabled and noop transport degrades without throwing.
  expect(petAvailability()).toEqual({ status: "disabled" });
  expect(await probeDesktopPet()).toEqual({ supported: false, reason: "native_unavailable" });
  reportDesktopPetRuntimeFailure("ignored_when_disabled");
  expect(petAvailability()).toEqual({ status: "disabled" });

  const stub = createDesktopPetStubTransport({ capability: { supported: true, backend: "linux-xwayland" } });
  setDesktopPetTransport(stub.transport);
  expect(await probeDesktopPet()).toEqual({ supported: true, backend: "linux-xwayland" });

  const systemPayloads: DesktopNotificationPayload[] = [];
  const fakeSendSystem = async (payload: DesktopNotificationPayload) => {
    systemPayloads.push(payload);
    return { delivered: true, backend: "test-system" };
  };
  const deliveryDeps = {
    sendPet: sendDesktopPetNotification,
    sendSystem: fakeSendSystem,
  };

  activateDesktopPet("linux-xwayland");
  expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });

  const ordinaryEvent = {
    id: "msg:1",
    kind: "message" as const,
    botId: "xiaocai",
    botName: "小菜",
    botColor: "#9EC5A7",
    threadId: "dm:xiaocai",
    createdAt: 100,
    payload: { title: "小菜", body: "普通消息", tag: "bot:xiaocai:message", botId: "xiaocai" },
  };
  const approvalEvent = {
    id: "approval:a1",
    kind: "approval" as const,
    botId: "xiaocai",
    botName: "小菜",
    botColor: "#9EC5A7",
    threadId: "dm:xiaocai",
    attentionId: "a1",
    createdAt: 101,
    payload: { title: "小菜", subtitle: "需要审批", body: "批准部署", tag: "approval:a1", botId: "xiaocai" },
  };

  // Active pet: ordinary goes only to pet; approval goes to both pet and system.
  const r1 = await deliverRoutedNotification(
    { event: ordinaryEvent, route: routeNotification(ordinaryEvent, petAvailability()) },
    deliveryDeps,
  );
  expect(r1).toMatchObject({ petAttempted: true, petDelivered: true, systemDelivered: false, fellBackToSystem: false });
  expect(stub.events).toHaveLength(1);
  expect(systemPayloads).toHaveLength(0);

  const r2 = await deliverRoutedNotification(
    { event: approvalEvent, route: routeNotification(approvalEvent, petAvailability()) },
    deliveryDeps,
  );
  expect(r2).toMatchObject({ petAttempted: true, petDelivered: true, systemDelivered: true, fellBackToSystem: false });
  expect(stub.events).toHaveLength(2);
  expect(systemPayloads).toHaveLength(1);

  // Runtime failure on ordinary notification trips circuit breaker and immediately replays to system.
  stub.setMode("throw", "xwayland_died");
  const r3 = await deliverRoutedNotification(
    { event: ordinaryEvent, route: routeNotification(ordinaryEvent, petAvailability()) },
    deliveryDeps,
  );
  expect(r3).toMatchObject({ petAttempted: true, petDelivered: false, systemDelivered: true, fellBackToSystem: true });
  expect(petAvailability()).toEqual({ status: "unavailable", reason: "window_init_failed", detail: "xwayland_died" });
  expect(systemPayloads).toHaveLength(2);

  // Subsequent notification routes straight to system without touching pet transport.
  const r4 = await deliverRoutedNotification(
    { event: ordinaryEvent, route: routeNotification(ordinaryEvent, petAvailability()) },
    deliveryDeps,
  );
  expect(r4).toMatchObject({ petAttempted: false, petDelivered: false, systemDelivered: true, fellBackToSystem: false });
  expect(systemPayloads).toHaveLength(3);

  // Approval when pet fails during dual dispatch still sends system exactly once and trips breaker.
  activateDesktopPet("linux-xwayland");
  stub.setMode("fail", "surface_gone");
  const r5 = await deliverRoutedNotification(
    { event: approvalEvent, route: routeNotification(approvalEvent, petAvailability()) },
    deliveryDeps,
  );
  expect(r5).toMatchObject({ petAttempted: true, petDelivered: false, systemDelivered: true, fellBackToSystem: false });
  expect(petAvailability()).toEqual({ status: "unavailable", reason: "window_init_failed", detail: "surface_gone" });
  expect(systemPayloads).toHaveLength(4);

  // Native window_lost event transitions active pet into unavailable immediately.
  stub.setMode("ok");
  activateDesktopPet("linux-xwayland");
  const stopLoop = connectDesktopPetEvents();
  stub.emitEvent({ type: "window_lost", reason: "display_closed" });
  await Promise.resolve();
  await Promise.resolve();
  expect(petAvailability()).toEqual({ status: "unavailable", reason: "window_init_failed", detail: "display_closed" });
  stopLoop();

  // Pause & disable transitions behave predictably.
  pauseDesktopPet("manual_hide", 999);
  expect(petAvailability()).toEqual({ status: "paused", reason: "manual_hide", until: 999 });
  markDesktopPetUnavailable("wayland_without_xwayland");
  expect(petAvailability()).toEqual({ status: "unavailable", reason: "wayland_without_xwayland" });
  disableDesktopPet();
  expect(petAvailability()).toEqual({ status: "disabled" });

  resetDesktopPetState();
  resetDesktopPetTransport();
});

test("AppShell notifies on attention.opened and attention-only deltas, letting approvals penetrate per-Bot mute but obey global DND", async () => {
  const app = await fixture();
  await app.waitFor("id:bot-other");

  // Mute "other" via sidebar context menu.
  await app.rightClick("id:bot-other");
  await app.chooseMenuItem("消息免打扰");
  await app.waitFor("id:bot-muted-other");

  await app.setLifecycle("background");

  // Ordinary message from muted "other" stays suppressed.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:other",
    typing: false,
    messages: [{ id: "m-muted-ordinary", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "普通消息应静默", createdAt: 40, requestId: "ra-1" }],
  });
  await app.waitFor("text:普通消息应静默");
  expect(readNotifications(app)).toEqual([]);

  // attention.opened approval from muted "other" penetrates per-Bot mute and notifies.
  await app.host.send("agent", {
    type: "attention.opened",
    attention: {
      id: "att-live-approval",
      botId: "other",
      threadId: "dm:other",
      kind: "approval",
      question: "批准执行发布脚本",
      options: ["批准", "拒绝"],
      state: "open",
      createdAt: 41,
    },
  });
  await app.waitUntil(() => readNotifications(app).length === 1);
  expect(readNotifications(app)[0]).toMatchObject({
    title: "另一个 Bot",
    subtitle: "需要审批",
    body: "批准执行发布脚本",
    tag: "approval:att-live-approval",
    botId: "other",
  });

  // Attention-only thread.delta (no messages) for unmuted "xiaocai" also triggers notification.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [],
    attentions: [{
      id: "att-live-delta",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      kind: "decision",
      question: "请选择输出格式",
      options: ["PDF", "Markdown"],
      state: "open",
      createdAt: 42,
    }],
  });
  await app.waitUntil(() => readNotifications(app).length === 2);
  expect(readNotifications(app)[1]).toMatchObject({
    title: "小菜",
    subtitle: "需要你确认",
    body: "请选择输出格式",
    tag: "ask:att-live-delta",
    botId: "xiaocai",
  });

  // Turning off global desktopNotifications silences even approval attention.opened.
  await app.setLifecycle("active");
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-notifications-enabled");
  await app.press("id:settings-notifications-enabled");
  await app.waitUntil(() => JSON.parse(app.storage().preferences ?? "{}").desktopNotifications === false);
  await app.press("label:关闭设置");
  await app.waitFor("id:settings", { state: "gone" });

  await app.setLifecycle("background");
  await app.host.send("agent", {
    type: "attention.opened",
    attention: {
      id: "att-live-dnd",
      botId: "other",
      threadId: "dm:other",
      kind: "approval",
      question: "全局免打扰下应静默的审批",
      options: ["批准", "拒绝"],
      state: "open",
      createdAt: 43,
    },
  });
  // Wait briefly via a follow-up message rendered in UI to prove the event processed with zero new notifications.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:other",
    typing: false,
    messages: [{ id: "m-dnd-barrier", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "免打扰屏障消息", createdAt: 44, requestId: "ra-2" }],
  });
  await app.waitFor("text:免打扰屏障消息");
  expect(readNotifications(app)).toHaveLength(2);
});
