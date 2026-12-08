import { expect, open, test } from "nsh/test";
import { defaultSettings, emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Message, Snapshot, Work } from "../../../packages/agent/src/protocol";
import {
  DesktopNotificationController,
  evaluateNotificationPolicy,
  formatNotificationSummary,
  summarizeMessageBody,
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
