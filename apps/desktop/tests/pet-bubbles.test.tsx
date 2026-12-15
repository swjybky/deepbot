import { expect, test } from "nsh/test";
import { defaultSettings, emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Snapshot } from "../../../packages/agent/src/protocol";
import { setAgentTransport } from "../ui/services/agent";
import { connectAgent, type Attention, type RuntimeBot } from "../ui/state/runtime";
import {
  createDesktopPetStubTransport,
  resetDesktopPetTransport,
  setDesktopPetTransport,
  type PetNotificationEvent,
} from "../ui/services/desktop-pet";
import {
  activateDesktopPet,
  computePetBadgeCounts,
  connectDesktopPet,
  currentPetBubble,
  deliverPetNotification,
  handleDesktopPetWindowEvent,
  petAvailability,
  resetDesktopPetState,
} from "../ui/state/desktop-pet";
import {
  DesktopNotificationController,
  deliverRoutedNotification,
  formatNotificationFullText,
  handleNotificationActivation,
  routeNotification,
} from "../ui/state/desktop-notifications";
import {
  BUBBLE_HOVER_LEAVE_MS,
  PetBubbleQueue,
  bubbleBadgeLabel,
  bubblePriority,
  bubbleTtlMs,
} from "../ui/state/pet-bubbles";
import { preferences, setPreference } from "../ui/state/preferences";
import { currentBotId } from "../ui/state/bots";
import {
  chatScrollToBottomSeq,
  closeModal,
  infoPanelOpen,
  modal,
  openModal,
  openWorkDetail,
  setInfoPanel,
  workDetailId,
} from "../ui/state/ui";
import { isUnread, markUnread } from "../ui/state/unread";
import { bots } from "../ui/state/bots";

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeEvent(
  overrides: Partial<PetNotificationEvent> & {
    id: string;
    kind: PetNotificationEvent["kind"];
    botId?: string;
    botName?: string;
    botColor?: string;
    body?: string;
    subtitle?: string;
  },
): PetNotificationEvent {
  const botId = overrides.botId ?? "xiaobo";
  const botName = overrides.botName ?? "小波";
  const botColor = overrides.botColor ?? "#E85D75";
  const body = overrides.body ?? "测试消息内容";
  return {
    id: overrides.id,
    kind: overrides.kind,
    botId,
    botName,
    botColor,
    threadId: overrides.threadId ?? `dm:${botId}`,
    ...(overrides.workId ? { workId: overrides.workId } : {}),
    ...(overrides.attentionId ? { attentionId: overrides.attentionId } : {}),
    createdAt: overrides.createdAt ?? 1_000,
    payload: overrides.payload ?? {
      title: botName,
      ...(overrides.subtitle ? { subtitle: overrides.subtitle } : {}),
      body,
      tag: overrides.id,
      botId,
      ...(overrides.workId ? { workId: overrides.workId } : {}),
    },
  };
}

test("priority preemption keeps approval bubbles on top while accumulating lower-priority summary", () => {
  const queue = new PetBubbleQueue();
  expect(bubblePriority("approval")).toBeGreaterThan(bubblePriority("work_failed"));
  expect(bubblePriority("work_failed")).toBe(bubblePriority("work_done"));
  expect(bubblePriority("work_done")).toBeGreaterThan(bubblePriority("ask"));
  expect(bubblePriority("ask")).toBeGreaterThan(bubblePriority("message"));
  expect(bubblePriority("message")).toBeGreaterThan(bubblePriority("voice_toast"));

  expect(bubbleTtlMs("approval")).toBeNull();
  expect(bubbleTtlMs("work_failed")).toBe(10_000);
  expect(bubbleTtlMs("ask")).toBe(10_000);
  expect(bubbleTtlMs("work_done")).toBe(6_000);
  expect(bubbleTtlMs("message")).toBe(6_000);
  expect(bubbleTtlMs("voice_toast")).toBe(2_500);

  // Voice toast is immediately replaced by an ordinary business notification.
  queue.enqueueVoiceToast({ id: "xiaobo", name: "小波", color: "#6A2CF0" }, "已发送给小波", 1_000);
  expect(queue.renderState()?.kind).toBe("voice_toast");

  queue.enqueue(makeEvent({ id: "msg:1", kind: "message", botId: "xiaocai", botName: "小菜", body: "刚整理完" }), 1_100);
  expect(queue.renderState()).toMatchObject({
    id: "msg:1",
    kind: "message",
    botName: "小菜",
    body: "刚整理完",
    count: 1,
    persistent: false,
  });
  expect(queue.renderState()?.badgeLabel).toBeUndefined();
  expect(queue.renderState()?.moreSummary).toBeUndefined();

  // Approval preempts ordinary message and demotes 小菜 into the merged summary footer.
  queue.enqueue(
    makeEvent({
      id: "approval:att1",
      kind: "approval",
      botId: "xiaobo",
      botName: "小波",
      attentionId: "att1",
      subtitle: "T3 Code 需要审批",
      body: "终端请求执行：pnpm build",
    }),
    1_200,
  );
  expect(queue.renderState()).toMatchObject({
    id: "approval:att1",
    kind: "approval",
    botName: "小波",
    badgeLabel: "T3 Code 需要审批",
    body: "终端请求执行：pnpm build",
    persistent: true,
    moreSummary: "还有 1 条未读 · 来自 小菜",
  });

  // Lower-priority work_done and message never preempt the active approval bubble.
  queue.enqueue(
    makeEvent({
      id: "work:w2",
      kind: "work_done",
      botId: "arch",
      botName: "架构师",
      workId: "w2",
      body: "「方案评审」已完成",
    }),
    1_500,
  );
  expect(queue.renderState()).toMatchObject({
    id: "approval:att1",
    kind: "approval",
    moreSummary: "还有 2 条未读 · 来自 架构师、小菜",
  });

  // Approval never expires even after 10 minutes.
  expect(queue.tick(1_500 + 600_000)).toBe(false);
  expect(queue.renderState()?.id).toBe("approval:att1");
});

test("same-Bot message coalescing increments (+k) and cross-Bot burst caps summary with 等", () => {
  const queue = new PetBubbleQueue();
  queue.enqueue(makeEvent({ id: "msg:1", kind: "message", botId: "xiaobo", botName: "小波", body: "第一条" }), 1_000);
  queue.enqueue(makeEvent({ id: "msg:2", kind: "message", botId: "xiaobo", botName: "小波", body: "第二条" }), 2_000);
  queue.enqueue(makeEvent({ id: "msg:3", kind: "message", botId: "xiaobo", botName: "小波", body: "第三条" }), 3_000);

  expect(queue.renderState()).toMatchObject({
    id: "msg:3",
    botName: "小波",
    body: "第三条",
    count: 3,
  });
  expect(queue.renderState()?.moreSummary).toBeUndefined();
  expect(queue.nextExpiryAt()).toBe(9_000);

  // Rapid cross-Bot burst (20 messages across 4 bots) promotes latest and keeps summary bounded.
  const botRoster = [
    { id: "xiaocai", name: "小菜", color: "#9EC5A7" },
    { id: "arch", name: "架构师", color: "#5C7CFA" },
    { id: "ops", name: "运维助手", color: "#F59E0B" },
    { id: "qa", name: "测试员", color: "#10B981" },
  ];
  let ts = 4_000;
  for (let i = 0; i < 20; i++) {
    const bot = botRoster[i % botRoster.length]!;
    ts += 50;
    queue.enqueue(
      makeEvent({
        id: `burst:${i}`,
        kind: "message",
        botId: bot.id,
        botName: bot.name,
        botColor: bot.color,
        body: `批量消息 ${i + 1}`,
      }),
      ts,
    );
  }
  const state = queue.renderState()!;
  expect(state.botName).toBe("测试员");
  expect(state.body).toBe("批量消息 20");
  expect(state.moreSummary).toContain("还有 22 条未读 · 来自 ");
  expect(state.moreSummary?.endsWith(" 等")).toBe(true);
});

test("hover pauses auto-dismiss countdown and schedules 2s expiry after pointer leaves", () => {
  const queue = new PetBubbleQueue();
  queue.enqueue(makeEvent({ id: "msg:h1", kind: "message", body: "悬停测试" }), 10_000);
  expect(queue.nextExpiryAt()).toBe(16_000);

  // Hover pauses timer indefinitely.
  expect(queue.setHovered(true, 15_000)).toBe(true);
  expect(queue.nextExpiryAt()).toBeNull();
  expect(queue.tick(50_000)).toBe(false);
  expect(queue.renderState()?.id).toBe("msg:h1");

  // Leaving schedules 2s dismiss from leave timestamp.
  expect(queue.setHovered(false, 50_000)).toBe(true);
  expect(queue.nextExpiryAt()).toBe(50_000 + BUBBLE_HOVER_LEAVE_MS);
  expect(queue.tick(51_999)).toBe(false);
  expect(queue.tick(52_000)).toBe(true);
  expect(queue.renderState()).toBeUndefined();
});

test("reconcile withdraws bubbles on read sync, resolved approval, per-bot mute, or DND", () => {
  const queue = new PetBubbleQueue();
  queue.enqueue(makeEvent({ id: "msg:r1", kind: "message", botId: "xiaobo", botName: "小波", body: "你好" }), 1_000);
  // Mark observed unread first.
  queue.reconcile(
    { unreadBotIds: new Set(["xiaobo"]), openApprovalAttentionIds: new Set(), mutedBotIds: new Set(), dnd: false },
    1_100,
  );
  expect(queue.renderState()?.id).toBe("msg:r1");

  // Cross-device read sync clears unread -> bubble auto-withdraws.
  expect(
    queue.reconcile(
      { unreadBotIds: new Set(), openApprovalAttentionIds: new Set(), mutedBotIds: new Set(), dnd: false },
      1_200,
    ),
  ).toBe(true);
  expect(queue.renderState()).toBeUndefined();

  // Persistent approval stays while open (even if bot is muted), and withdraws immediately when resolved.
  queue.enqueue(
    makeEvent({
      id: "approval:a9",
      kind: "approval",
      botId: "xiaobo",
      botName: "小波",
      attentionId: "a9",
      body: "允许执行部署",
    }),
    2_000,
  );
  expect(
    queue.reconcile(
      { unreadBotIds: new Set(), openApprovalAttentionIds: new Set(["a9"]), mutedBotIds: new Set(["xiaobo"]), dnd: false },
      2_100,
    ),
  ).toBe(false);
  expect(queue.renderState()?.id).toBe("approval:a9");

  // Resolved on mobile/T3 -> withdrawn immediately.
  expect(
    queue.reconcile(
      { unreadBotIds: new Set(), openApprovalAttentionIds: new Set(), mutedBotIds: new Set(["xiaobo"]), dnd: false },
      2_200,
    ),
  ).toBe(true);
  expect(queue.renderState()).toBeUndefined();

  // Dismiss records id so identical event won't re-pop, and DND clears visible bubbles.
  queue.enqueue(makeEvent({ id: "msg:d1", kind: "message", botId: "xiaocai", botName: "小菜", body: "待关闭" }), 3_000);
  expect(queue.dismiss("msg:d1")).toBe(true);
  expect(queue.renderState()).toBeUndefined();
  expect(queue.enqueue(makeEvent({ id: "msg:d1", kind: "message", botId: "xiaocai", botName: "小菜", body: "待关闭" }), 3_100)).toBe(false);

  queue.enqueue(makeEvent({ id: "msg:d2", kind: "work_done", botId: "xiaocai", botName: "小菜", body: "完成了" }), 3_200);
  expect(bubbleBadgeLabel("work_done")).toBe("事项完成");
  expect(bubbleBadgeLabel("work_failed")).toBe("事项失败");
  expect(bubbleBadgeLabel("ask")).toBe("需要确认");
  expect(
    queue.reconcile(
      { unreadBotIds: new Set(["xiaocai"]), openApprovalAttentionIds: new Set(), mutedBotIds: new Set(), dnd: true },
      3_300,
    ),
  ).toBe(true);
  expect(queue.renderState()).toBeUndefined();
});

test("computePetBadgeCounts aligns with unread.ts, excludes muted/hidden bots, and keeps muted approvals", () => {
  const botsList: Pick<RuntimeBot, "id" | "threadId" | "hidden" | "ownershipStatus" | "share">[] = [
    { id: "xiaocai", threadId: "dm:xiaocai" },
    { id: "xiaobo", threadId: "dm:xiaobo" },
    { id: "muted-bot", threadId: "dm:muted" },
    { id: "hidden-bot", threadId: "dm:hidden", hidden: true },
    {
      id: "guest-bot",
      threadId: "dm:guest",
      share: {
        role: "guest",
        grantId: "g1",
        ownerAccountId: "owner-1",
        ownerName: "朋友",
        hostLabel: "远端",
      },
    },
  ];
  const attentions: Attention[] = [
    { id: "att-ok", botId: "muted-bot", threadId: "dm:muted", kind: "approval", question: "批准", options: ["批准"], state: "open", createdAt: 1 },
    { id: "att-resolved", botId: "xiaobo", threadId: "dm:xiaobo", kind: "approval", question: "已批", options: ["批准"], state: "resolved", createdAt: 2 },
    { id: "att-ask", botId: "xiaocai", threadId: "dm:xiaocai", kind: "decision", question: "普通提问", options: ["A"], state: "open", createdAt: 3 },
    { id: "att-hidden", botId: "hidden-bot", threadId: "dm:hidden", kind: "approval", question: "隐藏", options: ["批准"], state: "open", createdAt: 4 },
    {
      id: "att-guest-other",
      botId: "guest-bot",
      threadId: "dm:guest",
      kind: "approval",
      question: "别人触发",
      options: ["批准"],
      state: "open",
      createdAt: 5,
    },
    {
      id: "att-guest-mine",
      botId: "guest-bot",
      threadId: "dm:guest",
      kind: "approval",
      question: "我触发的",
      options: ["批准"],
      state: "open",
      createdAt: 6,
      viewerMayAnswer: true,
    },
  ];
  const unreadSet = new Set(["xiaocai", "xiaobo", "muted-bot", "hidden-bot"]);
  const counts = computePetBadgeCounts(
    botsList,
    attentions,
    new Set(["muted-bot"]),
    (bot) => unreadSet.has(bot.id),
    "me",
  );

  // Muted and hidden bots are excluded from unreadBotCount -> only xiaocai + xiaobo count (2).
  expect(counts.unreadBotCount).toBe(2);
  // Muted bot's open approval + guest's own open approval count; resolved, decision, hidden, and other-guest approvals do not.
  expect(counts.pendingApprovalCount).toBe(2);
  expect([...counts.openApprovalAttentionIds].sort()).toEqual(["att-guest-mine", "att-ok"]);
});

test("clicking × dismisses bubble without clearing unread, while clicking bubble focuses main window, jumps, and clears unread", async () => {
  resetDesktopPetState();
  resetDesktopPetTransport();

  const baseBot = {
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
    readAt: 100,
    lastReplyAt: 50,
  };
  const otherBot = {
    ...baseBot,
    id: "other",
    threadId: "dm:other",
    name: "另一个 Bot",
    color: "#E85D75",
    pinned: false,
    readAt: 100,
    lastReplyAt: 200,
  };
  const seedSnapshot: Snapshot = {
    ...emptySnapshot(),
    localHost: { hostId: "host-local", label: "本机", platform: "linux" },
    bots: [baseBot, otherBot],
    messages: [
      {
        id: "m-other-1",
        requestId: "req-other-1",
        threadId: "dm:other",
        author: { kind: "bot", id: "other" },
        kind: "text",
        text: "我这边有新回复",
        createdAt: 200,
      },
    ],
    works: [
      {
        id: "w1",
        ownerBotId: "xiaocai",
        threadId: "dm:xiaocai",
        title: "整理资料",
        goal: "整理资料",
        criteria: ["完成"],
        scope: "/tmp/w/xiaocai",
        state: "ended",
        outcome: "done",
        phase: "done",
        revision: 2,
        artifactIds: [],
        progress: "已完成",
        createdAt: 10,
        updatedAt: 20,
        reviewAttempts: 0,
        sourceMessageIds: [],
        cwd: "/tmp/w/xiaocai",
      },
    ],
    settings: defaultSettings(),
  };

  const wireQueue = [
    JSON.stringify({ type: "ready", version: 2, storage: "test" }),
    JSON.stringify({ type: "snapshot", seq: 1, snapshot: seedSnapshot }),
  ];
  setAgentTransport({
    start: () => {},
    send: () => {},
    next: () => (wireQueue.length ? Promise.resolve(wireQueue.shift()!) : new Promise(() => {})),
  });

  const stub = createDesktopPetStubTransport({
    capability: { supported: true, backend: "linux-xwayland" },
  });
  setDesktopPetTransport(stub.transport);

  try {
    connectAgent();
    connectDesktopPet();
    setPreference("desktopNotifications", true);
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks(16);

    expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });

    // "xiaocai" is open while "other" has an unread reply.
    currentBotId.set("xiaocai");
    markUnread("other");
    await flushMicrotasks(8);
    expect(isUnread(bots().find((b) => b.id === "other")!)).toBe(true);

    // Deliver an ordinary notification for "other": bubble appears with unread badgeCount >= 1.
    const ordinary = makeEvent({
      id: "msg:other-1",
      kind: "message",
      botId: "other",
      botName: "另一个 Bot",
      botColor: "#E85D75",
      body: "我这边有新回复",
    });
    const delivered = await deliverPetNotification(ordinary);
    expect(delivered.delivered).toBe(true);
    expect(currentPetBubble()?.id).toBe("msg:other-1");
    expect(stub.updateCalls.at(-1)?.badgeCount).toBe(1);
    expect(stub.updateCalls.at(-1)?.bubble?.id).toBe("msg:other-1");

    // Clicking × dismisses the bubble WITHOUT marking "other" read or focusing main window.
    const focusBefore = stub.focusCalls;
    handleDesktopPetWindowEvent({ type: "bubble_dismissed", bubbleId: "msg:other-1" });
    await flushMicrotasks(8);
    expect(currentPetBubble()).toBeUndefined();
    expect(currentBotId()).toBe("xiaocai");
    expect(stub.focusCalls).toBe(focusBefore);
    expect(isUnread(bots().find((b) => b.id === "other")!)).toBe(true);
    expect(stub.updateCalls.at(-1)?.badgeCount).toBe(1);

    // Open a blocking modal ("settings"), send a new notification for "other", then click the bubble body.
    openModal("settings");
    expect(modal()).toBe("settings");
    const scrollBefore = chatScrollToBottomSeq();
    const second = makeEvent({
      id: "msg:other-2",
      kind: "message",
      botId: "other",
      botName: "另一个 Bot",
      botColor: "#E85D75",
      body: "点我跳转对话",
    });
    await deliverPetNotification(second);
    expect(currentPetBubble()?.id).toBe("msg:other-2");

    handleDesktopPetWindowEvent({
      type: "bubble_clicked",
      bubbleId: "msg:other-2",
      botId: "other",
    });
    await flushMicrotasks(12);

    // Main window focused, blocking modal closed, switched to "other", chat scrolled, bubble cleared, unread cleared!
    expect(stub.focusCalls).toBe(focusBefore + 1);
    expect(modal()).toBeNull();
    expect(currentBotId()).toBe("other");
    expect(chatScrollToBottomSeq()).toBeGreaterThan(scrollBefore);
    expect(currentPetBubble()).toBeUndefined();
    expect(isUnread(bots().find((b) => b.id === "other")!)).toBe(false);
    expect(stub.updateCalls.at(-1)?.badgeCount).toBe(0);

    // Clicking a work_done bubble with a local workId lands directly in the Bot's chat page,
    // NEVER jumping to the Activity panel or WorkDetail dialog.
    setInfoPanel(false);
    openWorkDetail("w1");
    expect(modal()).toBe("workDetail");
    const workScrollBefore = chatScrollToBottomSeq();
    const workFocusBefore = stub.focusCalls;
    handleDesktopPetWindowEvent({
      type: "bubble_clicked",
      bubbleId: "work:w1",
      botId: "xiaocai",
      workId: "w1",
    });
    await flushMicrotasks(8);
    expect(stub.focusCalls).toBe(workFocusBefore + 1);
    expect(currentBotId()).toBe("xiaocai");
    expect(infoPanelOpen()).toBe(false);
    expect(modal()).toBeNull();
    expect(workDetailId()).toBeNull();
    expect(chatScrollToBottomSeq()).toBeGreaterThan(workScrollBefore);

    // OS system notification click shares the exact same direct-to-chat path (closes settings/work modals too).
    openModal("settings");
    const osScrollBefore = chatScrollToBottomSeq();
    const osFocusBefore = stub.focusCalls;
    handleNotificationActivation({ botId: "other", workId: "w1" });
    await flushMicrotasks(8);
    expect(stub.focusCalls).toBe(osFocusBefore + 1);
    expect(currentBotId()).toBe("other");
    expect(modal()).toBeNull();
    expect(infoPanelOpen()).toBe(false);
    expect(workDetailId()).toBeNull();
    expect(chatScrollToBottomSeq()).toBeGreaterThan(osScrollBefore);
    closeModal();
  } finally {
    setPreference("desktopPetEnabled", false);
    closeModal();
    resetDesktopPetState();
    resetDesktopPetTransport();
  }
});

test("deliverRoutedNotification delivers ordinary bubbles to pet only, approvals to both, and falls back to OS on failure", async () => {
  resetDesktopPetState();
  resetDesktopPetTransport();
  setPreference("desktopNotifications", true);

  const stub = createDesktopPetStubTransport({
    capability: { supported: true, backend: "linux-xwayland" },
  });
  setDesktopPetTransport(stub.transport);

  try {
    activateDesktopPet("linux-xwayland");
    const systemSent: string[] = [];
    const sendSystem = async (payload: { body: string }) => {
      systemSent.push(payload.body);
      return { delivered: true, backend: "test-system" };
    };

    const msg = makeEvent({ id: "msg:rt1", kind: "message", botId: "xiaobo", body: "普通消息走宠物" });
    const r1 = await deliverRoutedNotification(
      { event: msg, route: routeNotification(msg, petAvailability()) },
      { sendPet: deliverPetNotification, sendSystem },
    );
    expect(r1).toMatchObject({ petAttempted: true, petDelivered: true, systemDelivered: false, fellBackToSystem: false });
    expect(systemSent).toEqual([]);
    expect(stub.updateCalls.at(-1)?.bubble?.id).toBe("msg:rt1");

    const approval = makeEvent({
      id: "approval:rt2",
      kind: "approval",
      botId: "other",
      botName: "另一个 Bot",
      body: "审批双通道提醒",
    });
    const r2 = await deliverRoutedNotification(
      { event: approval, route: routeNotification(approval, petAvailability()) },
      { sendPet: deliverPetNotification, sendSystem },
    );
    expect(r2).toMatchObject({ petAttempted: true, petDelivered: true, systemDelivered: true, fellBackToSystem: false });
    expect(systemSent).toEqual(["审批双通道提醒"]);
    expect(stub.updateCalls.at(-1)?.bubble?.id).toBe("approval:rt2");
    expect(stub.updateCalls.at(-1)?.bubble?.persistent).toBe(true);

    // If pet window fails at runtime, ordinary notification trips breaker and replays to system notification.
    stub.setMode("fail", "window_not_open");
    const msg2 = makeEvent({ id: "msg:rt3", kind: "message", botId: "xiaobo", body: "宠物故障自动退回系统" });
    const r3 = await deliverRoutedNotification(
      { event: msg2, route: routeNotification(msg2, petAvailability()) },
      { sendPet: deliverPetNotification, sendSystem },
    );
    expect(r3).toMatchObject({ petAttempted: true, petDelivered: false, systemDelivered: true, fellBackToSystem: true });
    expect(systemSent).toEqual(["审批双通道提醒", "宠物故障自动退回系统"]);
    expect(petAvailability().status).toBe("unavailable");
  } finally {
    resetDesktopPetState();
    resetDesktopPetTransport();
  }
});

test("long notifications preserve untruncated fullBody for hover expansion while short messages omit redundant fullBody", () => {
  const longText = [
    "第一段：这是一条超过一百四十个字符的完整长消息，用来验证桌面宠物通知气泡在折叠状态下保持简洁摘要，而鼠标悬停时能完整展开阅读所有内容。",
    "第二段：点击通知气泡或系统通知都会前置主窗口并直接切入对应 Bot 的聊天页面，不会再误跳进事项详情页。",
    "第三段：长按桌面宠物本体可以直接开始语音输入并呈现明显的正在聆听声波动画【全文结尾-END】。",
  ].join("\n\n");

  const fullFormatted = formatNotificationFullText(longText);
  expect(fullFormatted).toContain("\n");
  expect(fullFormatted).toContain("【全文结尾-END】");

  const controller = new DesktopNotificationController({ cooldownMs: 0 });
  const bot = {
    id: "xiaobo",
    threadId: "dm:xiaobo",
    name: "小波",
    shape: "jelly",
    color: "#E85D75",
    instructions: "协助",
    modelConfigId: "default",
    folders: [],
    workspace: "/tmp/w/xiaobo",
  };
  const initial: Snapshot = {
    ...emptySnapshot(),
    bots: [bot],
    settings: defaultSettings(),
  };
  const vis = { lifecycle: "background" as const, currentBotId: "other", modalCoversChat: false };
  const settings = { enabled: true, onlyWhenInactive: false };
  const activePet = { status: "active" as const, backend: "linux-xwayland" as const };
  controller.planTransition({ kind: "snapshot", previous: emptySnapshot(), next: initial, isInitial: true, isReconnect: false }, vis, settings, activePet, 1_000);

  const plannedLong = controller.planTransition(
    {
      kind: "thread.delta",
      previous: initial,
      next: initial,
      messages: [
        {
          id: "m-long-1",
          requestId: "r-long-1",
          threadId: "dm:xiaobo",
          author: { kind: "bot", id: "xiaobo" },
          kind: "text",
          text: longText,
          createdAt: 2_000,
        },
      ],
    },
    vis,
    settings,
    activePet,
    2_000,
  );
  expect(plannedLong.length).toBe(1);
  const longEvent = plannedLong[0]!.event;
  expect(longEvent.payload.body.length).toBeLessThanOrEqual(140);
  expect(longEvent.payload.body.endsWith("…")).toBe(true);
  expect(longEvent.fullBody).toBe(fullFormatted);

  const queue = new PetBubbleQueue();
  queue.enqueue(longEvent, 2_000);
  expect(queue.renderState()?.body).toBe(longEvent.payload.body);
  expect(queue.renderState()?.fullBody).toBe(fullFormatted);

  // Coalescing a subsequent short message from the same Bot clears stale fullBody from the earlier long message.
  const plannedShort = controller.planTransition(
    {
      kind: "thread.delta",
      previous: initial,
      next: initial,
      messages: [
        {
          id: "m-short-2",
          requestId: "r-short-2",
          threadId: "dm:xiaobo",
          author: { kind: "bot", id: "xiaobo" },
          kind: "text",
          text: "好的收到",
          createdAt: 3_000,
        },
      ],
    },
    vis,
    settings,
    activePet,
    3_000,
  );
  expect(plannedShort[0]!.event.fullBody).toBeUndefined();
  queue.enqueue(plannedShort[0]!.event, 3_000);
  expect(queue.renderState()?.body).toBe("好的收到");
  expect(queue.renderState()?.fullBody).toBeUndefined();
  expect(queue.renderState()?.count).toBe(2);
});
