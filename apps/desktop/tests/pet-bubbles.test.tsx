import { expect, test } from "nsh/test";
import { defaultSettings, emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Snapshot } from "../../../packages/agent/src/protocol";
import { setAgentTransport } from "../ui/services/agent";
import {
  connectAgent,
  rtAttentions,
  rtBots,
  rtLocalHost,
  rtMessages,
  rtMessagesByThread,
  rtWorks,
  type Attention,
  type Message,
  type RuntimeBot,
} from "../ui/state/runtime";
import {
  createDesktopPetStubTransport,
  resetDesktopPetTransport,
  setDesktopPetTransport,
  type PetNotificationEvent,
} from "../ui/services/desktop-pet";
import {
  activateDesktopPet,
  buildPetUnseenReminderItems,
  computePetBadgeCounts,
  connectDesktopPet,
  currentPetBubble,
  currentPetBubbleOverflow,
  currentPetBubbles,
  deliverPetNotification,
  handleDesktopPetWindowEvent,
  handlePetQuickInput,
  petAvailability,
  petTargetBot,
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
  MAX_VISIBLE_BUBBLES,
  PetBubbleQueue,
  PetRunningHoverBubbleController,
  PetUnseenReminderController,
  RUNNING_HOVER_BUBBLE_DURATION_MS,
  TASK_REMINDER_DURATION_MS,
  TASK_REMINDER_HOVER_LEAVE_MS,
  TASK_REMINDER_INTERVAL_MS,
  bubbleBadgeLabel,
  bubblePriority,
  bubbleTtlMs,
  composePetBubbleStack,
  isRunningHoverBubbleId,
  isUnseenReminderBubbleId,
  mergePetBubbleStacks,
  type PetUnseenReminderItem,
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
import { unseenDoneWorkIds } from "../ui/state/work-seen";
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

test("multiple notifications stack without overwriting each other and keep persistent approvals pinned at anchor", () => {
  const queue = new PetBubbleQueue();
  expect(MAX_VISIBLE_BUBBLES).toBe(4);
  expect(bubblePriority("approval")).toBeGreaterThan(bubblePriority("work_failed"));
  expect(bubblePriority("work_failed")).toBe(bubblePriority("work_done"));
  expect(bubblePriority("work_done")).toBeGreaterThan(bubblePriority("ask"));
  expect(bubblePriority("ask")).toBeGreaterThan(bubblePriority("message"));
  expect(bubblePriority("message")).toBeGreaterThan(bubblePriority("voice_toast"));

  expect(bubbleTtlMs("approval")).toBeNull();
  expect(bubbleTtlMs("work_failed")).toBe(10_000);
  expect(bubbleTtlMs("ask")).toBe(10_000);
  expect(bubbleTtlMs("work_done")).toBe(8_000);
  expect(bubbleTtlMs("message")).toBe(8_000);
  expect(bubbleTtlMs("voice_toast")).toBe(4_000);

  // Voice toast is immediately replaced by an ordinary business notification.
  queue.enqueueVoiceToast({ id: "xiaobo", name: "小波", color: "#6A2CF0" }, "已发送给小波", 1_000);
  expect(queue.renderState()?.kind).toBe("voice_toast");

  queue.enqueue(makeEvent({ id: "msg:1", kind: "message", botId: "xiaocai", botName: "小菜", body: "刚整理完" }), 1_100);
  expect(queue.renderStack().bubbles).toHaveLength(1);
  expect(queue.renderState()).toMatchObject({
    id: "msg:1",
    kind: "message",
    botName: "小菜",
    body: "刚整理完",
    count: 1,
    persistent: false,
  });
  expect(queue.renderState()?.badgeLabel).toBeUndefined();
  expect(queue.renderStack().overflowSummary).toBeUndefined();

  // Approval pins at slot 0 (closest to pet) while keeping 小菜 visible right above it!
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
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["approval:att1", "msg:1"]);
  expect(queue.renderState()).toMatchObject({
    id: "approval:att1",
    kind: "approval",
    botName: "小波",
    badgeLabel: "T3 Code 需要审批",
    body: "终端请求执行：pnpm build",
    persistent: true,
  });
  expect(queue.renderStack().overflowCount).toBe(0);

  // Subsequent work_done stacks directly above approval without preempting approval or hiding 小菜.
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
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["approval:att1", "work:w2", "msg:1"]);
  expect(queue.renderStack().overflowCount).toBe(0);

  // Voice toast never competes with active business/approval bubbles.
  expect(queue.enqueueVoiceToast({ id: "xiaobo", name: "小波", color: "#6A2CF0" }, "已发送", 1_600)).toBe(false);

  // Ordinary notifications expire on their own independent 8s timers while approval never expires.
  expect(queue.tick(9_099)).toBe(false);
  expect(queue.tick(9_100)).toBe(true); // msg:1 (1_100 + 8_000) expires first
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["approval:att1", "work:w2"]);
  expect(queue.tick(9_500)).toBe(true); // work:w2 (1_500 + 8_000) expires independently
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["approval:att1"]);

  // Approval never expires even after 10 minutes.
  expect(queue.tick(1_500 + 600_000)).toBe(false);
  expect(queue.renderState()?.id).toBe("approval:att1");
});

test("stack caps at 4 visible bubbles, folds earliest non-persistent entries into overflow, and promotes unexpired overflow on dismiss", () => {
  const queue = new PetBubbleQueue();
  queue.enqueue(makeEvent({ id: "msg:1", kind: "message", botId: "xiaobo", botName: "小波", body: "第一条" }), 1_000);
  queue.enqueue(makeEvent({ id: "msg:2", kind: "message", botId: "xiaobo", botName: "小波", body: "第二条" }), 2_000);
  queue.enqueue(makeEvent({ id: "msg:3", kind: "message", botId: "xiaocai", botName: "小菜", body: "第三条" }), 3_000);
  queue.enqueue(makeEvent({ id: "msg:4", kind: "work_done", botId: "arch", botName: "架构师", body: "第四条" }), 4_000);

  // 4 notifications stack cleanly newest-first from the pet upward with zero overflow.
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["msg:4", "msg:3", "msg:2", "msg:1"]);
  expect(queue.renderStack().overflowCount).toBe(0);
  expect(queue.nextExpiryAt()).toBe(9_000); // earliest expiry belongs to msg:1 (1_000 + 8_000)

  // 5th notification smoothly folds the oldest visible bubble (msg:1) into overflow.
  queue.enqueue(makeEvent({ id: "msg:5", kind: "message", botId: "ops", botName: "运维助手", body: "第五条" }), 4_500);
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["msg:5", "msg:4", "msg:3", "msg:2"]);
  expect(queue.renderStack().overflowCount).toBe(1);
  expect(queue.renderStack().overflowSummary).toBe("还有 1 条更早通知 · 来自 小波");

  // Dismissing one visible bubble promotes the unexpired folded bubble (msg:1) back cleanly.
  expect(queue.dismiss("msg:3", 4_600)).toBe(true);
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["msg:5", "msg:4", "msg:2", "msg:1"]);
  expect(queue.renderStack().overflowCount).toBe(0);

  // Rapid burst across 4 bots keeps 4 newest visible and caps overflow summary cleanly with 等.
  const botRoster = [
    { id: "xiaocai", name: "小菜", color: "#9EC5A7" },
    { id: "arch", name: "架构师", color: "#5C7CFA" },
    { id: "ops", name: "运维助手", color: "#F59E0B" },
    { id: "qa", name: "测试员", color: "#10B981" },
  ];
  let ts = 5_000;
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
  const stack = queue.renderStack();
  expect(stack.bubbles).toHaveLength(4);
  expect(stack.bubbles.map((b) => b.id)).toEqual(["burst:19", "burst:18", "burst:17", "burst:16"]);
  expect(stack.overflowCount).toBe(20);
  expect(stack.overflowSummary).toContain("还有 20 条更早通知 · 来自 ");
  expect(stack.overflowSummary?.endsWith(" 等")).toBe(true);
});

test("independent per-bubble expiry and per-bubble hover pause keep other stacked bubbles running smoothly", () => {
  const queue = new PetBubbleQueue();
  queue.enqueue(makeEvent({ id: "msg:h1", kind: "message", botId: "xiaocai", botName: "小菜", body: "先到 8s" }), 10_000);
  queue.enqueue(makeEvent({ id: "ask:h2", kind: "ask", botId: "xiaobo", botName: "小波", body: "后到 10s" }), 11_000);
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["ask:h2", "msg:h1"]);
  expect(queue.nextExpiryAt()).toBe(18_000);

  // Hovering only ask:h2 pauses ask:h2 while msg:h1 still expires independently at 18_000!
  expect(queue.setHovered(true, 15_000, "ask:h2")).toBe(true);
  expect(queue.isHovered("ask:h2")).toBe(true);
  expect(queue.isHovered("msg:h1")).toBe(false);
  expect(queue.nextExpiryAt()).toBe(18_000);
  expect(queue.tick(18_000)).toBe(true);
  expect(queue.renderStack().bubbles.map((b) => b.id)).toEqual(["ask:h2"]);
  expect(queue.nextExpiryAt()).toBeNull();
  expect(queue.tick(50_000)).toBe(false);

  // Leaving resumes ask:h2 with its remaining TTL (6s left from pause at 15_000 >= 2s floor).
  expect(queue.setHovered(false, 50_000, "ask:h2")).toBe(true);
  expect(queue.nextExpiryAt()).toBe(56_000);
  expect(queue.tick(55_999)).toBe(false);
  expect(queue.tick(56_000)).toBe(true);
  expect(queue.renderStack().bubbles).toEqual([]);

  // Single-bubble hover near expiry grants the full BUBBLE_HOVER_LEAVE_MS (2s) grace window on leave.
  queue.enqueue(makeEvent({ id: "msg:h3", kind: "message", body: "悬停测试" }), 60_000);
  expect(queue.setHovered(true, 67_000)).toBe(true);
  expect(queue.nextExpiryAt()).toBeNull();
  expect(queue.setHovered(false, 80_000)).toBe(true);
  expect(queue.nextExpiryAt()).toBe(80_000 + BUBBLE_HOVER_LEAVE_MS);
  expect(queue.tick(80_000 + BUBBLE_HOVER_LEAVE_MS)).toBe(true);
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

test("explicit stale pet targets never fall through to another chat", () => {
  const previousBots = rtBots();
  const previousId = currentBotId();
  try {
    rtBots.set([{
      id: "remaining", threadId: "dm:remaining", name: "小菜", shape: "flower",
      color: "#9EC5A7", instructions: "", modelConfigId: "default", folders: [], workspace: "/tmp",
    }]);
    expect(petTargetBot()?.id).toBe("remaining");
    expect(petTargetBot("removed")).toBeUndefined();
    expect(handlePetQuickInput({ botId: "removed" })).toBeNull();
    expect(currentBotId()).toBe(previousId);
  } finally {
    rtBots.set(previousBots);
    currentBotId.set(previousId);
  }
});

test("clicking × dismisses bubble and clears unread/unseen once last bubble for bot is closed, while clicking bubble jumps to chat", async () => {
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
    rtLocalHost.set(seedSnapshot.localHost);
    rtBots.set(seedSnapshot.bots);
    rtWorks.set(seedSnapshot.works);
    rtMessages.set(seedSnapshot.messages);
    rtMessagesByThread.set(new Map([["dm:xiaobo", seedSnapshot.messages]]));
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
    expect(stub.updateCalls.at(-1)?.bubbles?.[0]?.id).toBe("msg:other-1");

    // Second stacked notification from another Bot appears alongside the first; dismissing one keeps the other!
    const sibling = makeEvent({
      id: "msg:other-sibling",
      kind: "work_done",
      botId: "other",
      botName: "另一个 Bot",
      botColor: "#E85D75",
      body: "第二条堆叠气泡",
    });
    await deliverPetNotification(sibling);
    expect(currentPetBubbles().map((b) => b.id)).toEqual(["msg:other-sibling", "msg:other-1"]);
    expect(currentPetBubbleOverflow().count).toBe(0);

    // Clicking × on the first sibling removes ONLY that bubble while the second bubble for "other" stays visible.
    const focusBefore = stub.focusCalls;
    handleDesktopPetWindowEvent({ type: "bubble_dismissed", bubbleId: "msg:other-sibling" });
    await flushMicrotasks(8);
    expect(currentPetBubbles().map((b) => b.id)).toEqual(["msg:other-1"]);
    expect(isUnread(bots().find((b) => b.id === "other")!)).toBe(true);
    // Dismissing the final bubble for "other" marks "other" read & clears sidebar red dot WITHOUT focusing main window!
    handleDesktopPetWindowEvent({ type: "bubble_dismissed", bubbleId: "msg:other-1" });
    await flushMicrotasks(8);
    expect(currentPetBubble()).toBeUndefined();
    expect(currentBotId()).toBe("xiaocai");
    expect(stub.focusCalls).toBe(focusBefore);
    expect(isUnread(bots().find((b) => b.id === "other")!)).toBe(false);
    expect(stub.updateCalls.at(-1)?.badgeCount).toBe(0);

    // Mark "other" unread again before testing click-to-jump behavior.
    markUnread("other");
    await flushMicrotasks(8);
    expect(isUnread(bots().find((b) => b.id === "other")!)).toBe(true);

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
    expect(stub.updateCalls.at(-1)?.bubbles?.[0]?.id).toBe("msg:rt1");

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
    expect(stub.updateCalls.at(-1)?.bubbles?.map((b) => b.id)).toEqual(["approval:rt2", "msg:rt1"]);
    expect(stub.updateCalls.at(-1)?.bubbles?.[0]?.persistent).toBe(true);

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

  // Subsequent short message from the same Bot stacks as its own bubble without overwriting the earlier long bubble's fullBody!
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
  const stacked = queue.renderStack().bubbles;
  expect(stacked).toHaveLength(2);
  expect(stacked[0]?.body).toBe("好的收到");
  expect(stacked[0]?.fullBody).toBeUndefined();
  expect(stacked[1]?.body).toBe(longEvent.payload.body);
  expect(stacked[1]?.fullBody).toBe(fullFormatted);
});

test("periodic unseen reminder stacks multiple unseen works and unread messages upward without rotating, repeats after auto-collapse, and stops once cleared", () => {
  expect(TASK_REMINDER_INTERVAL_MS).toBe(11_000);
  expect(TASK_REMINDER_DURATION_MS).toBe(7_000);

  const ctrl = new PetUnseenReminderController();
  const makeReminder = (overrides: Partial<PetUnseenReminderItem> & Pick<PetUnseenReminderItem, "id" | "kind" | "botId" | "botName" | "body" | "sortAt">): PetUnseenReminderItem => ({
    botColor: "#6A2CF0",
    ...overrides,
  });

  // Empty unseen list -> completely silent with no scheduled timer.
  ctrl.sync({ active: true, dnd: false, suppressed: false, items: [] }, 1_000);
  expect(ctrl.renderStack().bubbles).toEqual([]);
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.tick(20_000)).toBe(false);

  // 5 unseen items (completed works + unread messages + ask) -> after 11s quiet gap, pops up
  // top 4 stacked simultaneously bottom-to-top + overflow summary (NO one-by-one rotation!).
  const items: PetUnseenReminderItem[] = [
    makeReminder({ id: "reminder:unread:xiaoan", kind: "message", botId: "xiaoan", botName: "小安", badgeLabel: "未读消息", body: "周报已整理完毕", sortAt: 500 }),
    makeReminder({ id: "reminder:work:xiaobo:w1", kind: "work_done", botId: "xiaobo", botName: "小波", badgeLabel: "事项完成", body: "「发布清单」已完成", workId: "w1", sortAt: 400 }),
    makeReminder({ id: "reminder:unread:arch", kind: "ask", botId: "arch", botName: "架构师", badgeLabel: "需要确认", body: "是否启用新缓存方案？", attentionId: "att1", sortAt: 300 }),
    makeReminder({ id: "reminder:work:ops:w2", kind: "work_done", botId: "ops", botName: "运维", badgeLabel: "事项完成", body: "「巡检报告」已完成", workId: "w2", sortAt: 200 }),
    makeReminder({ id: "reminder:unread:qa", kind: "message", botId: "qa", botName: "测试员", badgeLabel: "未读消息", body: "回归全部通过", sortAt: 100 }),
  ];

  ctrl.sync({ active: true, dnd: false, suppressed: false, items }, 10_000);
  expect(ctrl.renderStack().bubbles).toEqual([]);
  expect(ctrl.nextTickAt()).toBe(21_000);

  expect(ctrl.tick(20_999)).toBe(false);
  expect(ctrl.tick(21_000)).toBe(true);
  const firstStack = ctrl.renderStack();
  expect(firstStack.bubbles.map((b) => b.id)).toEqual([
    "reminder:unread:xiaoan",
    "reminder:work:xiaobo:w1",
    "reminder:unread:arch",
    "reminder:work:ops:w2",
  ]);
  expect(firstStack.bubbles.every((b) => isUnseenReminderBubbleId(b.id))).toBe(true);
  expect(firstStack.overflowCount).toBe(1);
  expect(firstStack.overflowSummary).toBe("还有 1 条未看提醒 · 来自 测试员");
  expect(ctrl.nextTickAt()).toBe(28_000);

  // Auto-collapse at 7s does NOT mark items seen; waits 11s quietly then stacks them again!
  expect(ctrl.tick(27_999)).toBe(false);
  expect(ctrl.tick(28_000)).toBe(true);
  expect(ctrl.renderStack().bubbles).toEqual([]);
  expect(ctrl.nextTickAt()).toBe(39_000);

  expect(ctrl.tick(39_000)).toBe(true);
  expect(ctrl.renderStack().bubbles.map((b) => b.id)).toEqual([
    "reminder:unread:xiaoan",
    "reminder:work:xiaobo:w1",
    "reminder:unread:arch",
    "reminder:work:ops:w2",
  ]);

  // Hovering any stacked reminder card pauses auto-collapse; leaving resumes with >= 2s floor.
  expect(ctrl.setHovered(true, 45_500, "reminder:work:xiaobo:w1")).toBe(true);
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.tick(70_000)).toBe(false);
  expect(ctrl.renderStack().bubbles).toHaveLength(4);
  expect(ctrl.setHovered(false, 70_000, "reminder:work:xiaobo:w1")).toBe(true);
  expect(ctrl.nextTickAt()).toBe(70_000 + TASK_REMINDER_HOVER_LEAVE_MS);

  // Dismissing one card removes only that card and promotes the 5th overflow card while keeping the rest visible.
  expect(ctrl.dismiss("reminder:unread:xiaoan", 70_500)).toBe(true);
  expect(ctrl.renderStack().bubbles.map((b) => b.id)).toEqual([
    "reminder:work:xiaobo:w1",
    "reminder:unread:arch",
    "reminder:work:ops:w2",
    "reminder:unread:qa",
  ]);
  expect(ctrl.renderStack().overflowCount).toBe(0);

  // Once all unseen items are cleared via sync, immediately withdraws and stays silent forever.
  expect(ctrl.sync({ active: true, dnd: false, suppressed: false, items: [] }, 71_000)).toBe(true);
  expect(ctrl.renderStack().bubbles).toEqual([]);
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.tick(200_000)).toBe(false);

  // Suppressed while real-time notifications / voice / task panel are open.
  ctrl.sync({ active: true, dnd: false, suppressed: false, items: items.slice(0, 2) }, 210_000);
  expect(ctrl.tick(221_000)).toBe(true);
  expect(ctrl.renderStack().bubbles).toHaveLength(2);
  expect(ctrl.sync({ active: true, dnd: false, suppressed: true, items: items.slice(0, 2) }, 222_000)).toBe(true);
  expect(ctrl.renderStack().bubbles).toEqual([]);
  expect(ctrl.nextTickAt()).toBeNull();
});

test("running-task bubble never auto-pops on interval, triggers on pet hover for 3s, pauses on bubble hover, and composes cleanly with stacked reminders", () => {
  expect(RUNNING_HOVER_BUBBLE_DURATION_MS).toBe(3_000);
  const ctrl = new PetRunningHoverBubbleController();

  // Running tasks active: stays completely silent without hover (no periodic auto-pop!).
  ctrl.sync({ active: true, dnd: false, suppressed: false, runningCount: 2 }, 1_000);
  expect(ctrl.renderBubble()).toBeUndefined();
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.tick(60_000)).toBe(false);
  expect(ctrl.renderBubble()).toBeUndefined();

  // Mouse hovers pet body -> immediately displays running-task bubble for 3s!
  expect(ctrl.onPetHovered(true, 61_000)).toBe(true);
  const b1 = ctrl.renderBubble()!;
  expect(b1.kind).toBe("task_reminder_running");
  expect(isRunningHoverBubbleId(b1.id)).toBe(true);
  expect(b1.body).toBe("正在进行 2 个任务");
  expect(ctrl.nextTickAt()).toBe(64_000);

  // Auto-collapses at +3s and does NOT re-trigger while pointer remains on pet.
  expect(ctrl.tick(63_999)).toBe(false);
  expect(ctrl.tick(64_000)).toBe(true);
  expect(ctrl.renderBubble()).toBeUndefined();
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.onPetHovered(true, 65_000)).toBe(false);

  // Leaving pet and hovering again triggers a fresh 3s display.
  expect(ctrl.onPetHovered(false, 66_000)).toBe(false);
  expect(ctrl.onPetHovered(true, 67_000)).toBe(true);
  const b2 = ctrl.renderBubble()!;
  expect(b2.id).not.toBe(b1.id);
  expect(ctrl.nextTickAt()).toBe(70_000);

  // Moving pointer onto the running-task bubble pauses the 3s countdown; leaving resumes with grace floor.
  expect(ctrl.setBubbleHovered(true, 69_000, b2.id)).toBe(true);
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.tick(80_000)).toBe(false);
  expect(ctrl.setBubbleHovered(false, 80_000, b2.id)).toBe(true);
  expect(ctrl.nextTickAt()).toBe(80_000 + TASK_REMINDER_HOVER_LEAVE_MS);
  expect(ctrl.tick(80_000 + TASK_REMINDER_HOVER_LEAVE_MS)).toBe(true);
  expect(ctrl.renderBubble()).toBeUndefined();

  // Composing with active stacked unseen reminders keeps both visible without conflict and respects maxVisible (4).
  ctrl.onPetHovered(false, 83_000);
  ctrl.onPetHovered(true, 84_000);
  const running = ctrl.renderBubble()!;
  const twoBase = {
    bubbles: [
      { id: "reminder:unread:a", kind: "message" as const, botId: "a", botName: "小安", botColor: "#E85D75", body: "你好", count: 1, persistent: false },
      { id: "reminder:work:b:w1", kind: "work_done" as const, botId: "b", botName: "小波", botColor: "#5C7CFA", body: "「清单」已完成", workId: "w1", count: 1, persistent: false },
    ],
    overflowCount: 0,
  };
  const composed3 = composePetBubbleStack(twoBase, running);
  expect(composed3.bubbles.map((b) => b.id)).toEqual(["reminder:unread:a", "reminder:work:b:w1", running.id]);
  expect(composed3.overflowCount).toBe(0);

  // When base stack is already at cap (4), running hover pill replaces top slot and folds the 4th card into overflow.
  const fourBase = {
    bubbles: [
      ...twoBase.bubbles,
      { id: "reminder:unread:c", kind: "message" as const, botId: "c", botName: "小丙", botColor: "#10B981", body: "三", count: 1, persistent: false },
      { id: "reminder:unread:d", kind: "message" as const, botId: "d", botName: "小丁", botColor: "#F59E0B", body: "四", count: 1, persistent: false },
    ],
    overflowCount: 1,
    overflowSummary: "还有 1 条未看提醒",
  };
  const composed4 = composePetBubbleStack(fourBase, running);
  expect(composed4.bubbles).toHaveLength(4);
  expect(composed4.bubbles.at(-1)?.id).toBe(running.id);
  expect(composed4.overflowCount).toBe(2);

  // Clearing runningCount to 0 immediately withdraws active hover bubble.
  expect(ctrl.sync({ active: true, dnd: false, suppressed: false, runningCount: 0 }, 85_000)).toBe(true);
  expect(ctrl.renderBubble()).toBeUndefined();
});

test("buildPetUnseenReminderItems combines unseen completed works and unread messages while deduplicating work-delivery unreadness", () => {
  const activeBots = [
    { id: "xiaocai", threadId: "dm:xiaocai", name: "小菜", shape: "flower" as const, color: "#9EC5A7", tasks: [], lastReplyAt: 100 },
    { id: "xiaobo", threadId: "dm:xiaobo", name: "小波", shape: "drop" as const, color: "#5C7CFA", tasks: [], lastReplyAt: 405 },
    { id: "xiaoan", threadId: "dm:xiaoan", name: "小安", shape: "drop" as const, color: "#E85D75", tasks: [], lastReplyAt: 500 },
    { id: "muted", threadId: "dm:muted", name: "静音", shape: "drop" as const, color: "#999999", tasks: [], lastReplyAt: 600 },
  ];
  const messagesByThread = new Map<string, Message[]>([
    [
      "dm:xiaobo",
      [
        {
          id: "m-work-res",
          requestId: "r1",
          threadId: "dm:xiaobo",
          author: { kind: "bot" as const, id: "xiaobo" },
          kind: "result" as const,
          workId: "w-done-1",
          text: "清单已交付",
          createdAt: 405,
        },
      ],
    ],
    [
      "dm:xiaoan",
      [
        {
          id: "m-an-1",
          requestId: "r2",
          threadId: "dm:xiaoan",
          author: { kind: "bot" as const, id: "xiaoan" },
          kind: "text" as const,
          text: "周报进度已经发你啦",
          createdAt: 500,
        },
      ],
    ],
  ]);

  const items = buildPetUnseenReminderItems({
    activeBots,
    unseenWorkItems: [
      { id: "w-done-1", workId: "w-done-1", completedAt: 400, botId: "xiaobo", botName: "小波", botColor: "#5C7CFA", title: "整理发布清单" },
    ],
    messagesByThread,
    attentions: [],
    unreadBotIds: new Set(["xiaocai", "xiaobo", "xiaoan", "muted"]),
    mutedBotIds: new Set(["muted"]),
    focusedBotId: "xiaocai",
  });

  // xiaobo's work-result unread is deduplicated into its work_done card; xiaoan produces unread message card;
  // focused xiaocai & muted bot are excluded. Sorted newest first (xiaoan at 500 bottom, xiaobo at 400 above).
  expect(items.map((i) => ({ id: i.id, kind: i.kind, badgeLabel: i.badgeLabel, body: i.body }))).toEqual([
    { id: "reminder:unread:xiaoan", kind: "message", badgeLabel: "未读消息", body: "周报进度已经发你啦" },
    { id: "reminder:work:xiaobo:w-done-1", kind: "work_done", badgeLabel: "事项完成", body: "「整理发布清单」已完成" },
  ]);

  // If xiaobo sends a separate chat message well after the work completed, BOTH cards appear cleanly!
  messagesByThread.set("dm:xiaobo", [
    ...messagesByThread.get("dm:xiaobo")!,
    {
      id: "m-bo-followup",
      requestId: "r3",
      threadId: "dm:xiaobo",
      author: { kind: "bot" as const, id: "xiaobo" },
      kind: "text" as const,
      text: "顺便问下明天几点开会？",
      createdAt: 420_000,
    },
  ]);
  const bothItems = buildPetUnseenReminderItems({
    activeBots,
    unseenWorkItems: [
      { id: "w-done-1", workId: "w-done-1", completedAt: 400, botId: "xiaobo", botName: "小波", botColor: "#5C7CFA", title: "整理发布清单" },
    ],
    messagesByThread,
    attentions: [],
    unreadBotIds: new Set(["xiaobo", "xiaoan"]),
    mutedBotIds: new Set(),
    focusedBotId: "xiaocai",
  });
  expect(bothItems.map((i) => i.id)).toEqual([
    "reminder:unread:xiaobo",
    "reminder:unread:xiaoan",
    "reminder:work:xiaobo:w-done-1",
  ]);
});

test("pet hover immediately stacks unseen reminders during quiet phase, auto-collapses after leave, preserves periodic reminders, and merges without duplicating live notifications", () => {
  const ctrl = new PetUnseenReminderController();
  const items: PetUnseenReminderItem[] = [
    {
      id: "reminder:unread:xiaoan",
      kind: "message",
      botId: "xiaoan",
      botName: "小安",
      botColor: "#E85D75",
      badgeLabel: "未读消息",
      body: "周报已整理完毕",
      sortAt: 500,
    },
    {
      id: "reminder:work:xiaobo:w1",
      kind: "work_done",
      botId: "xiaobo",
      botName: "小波",
      botColor: "#5C7CFA",
      badgeLabel: "事项完成",
      body: "「发布清单」已完成",
      workId: "w1",
      sortAt: 400,
    },
  ];

  ctrl.sync({ active: true, dnd: false, suppressed: false, periodicSuppressed: false, items }, 10_000);
  expect(ctrl.renderStack().bubbles).toEqual([]);
  expect(ctrl.nextTickAt()).toBe(21_000);

  // Hovering pet body during quiet phase immediately reveals all unseen reminders bottom-to-top!
  expect(ctrl.onPetHovered(true, 12_000)).toBe(true);
  expect(ctrl.renderStack().bubbles.map((b) => b.id)).toEqual([
    "reminder:unread:xiaoan",
    "reminder:work:xiaobo:w1",
  ]);
  // Stays open while pointer remains on pet body.
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.tick(25_000)).toBe(false);
  expect(ctrl.renderStack().bubbles).toHaveLength(2);

  // Moving pointer away starts the existing TASK_REMINDER_HOVER_LEAVE_MS (2s) auto-collapse timer.
  expect(ctrl.onPetHovered(false, 25_000)).toBe(true);
  expect(ctrl.nextTickAt()).toBe(25_000 + TASK_REMINDER_HOVER_LEAVE_MS);
  // Moving onto a bubble card within that grace window pauses auto-collapse seamlessly.
  expect(ctrl.setHovered(true, 25_500, "reminder:unread:xiaoan")).toBe(true);
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.tick(40_000)).toBe(false);

  // Leaving the bubble card resumes 2s auto-collapse; after collapsing, periodic reminders resume in 11s!
  expect(ctrl.setHovered(false, 40_000, "reminder:unread:xiaoan")).toBe(true);
  expect(ctrl.nextTickAt()).toBe(40_000 + TASK_REMINDER_HOVER_LEAVE_MS);
  expect(ctrl.tick(40_000 + TASK_REMINDER_HOVER_LEAVE_MS - 1)).toBe(false);
  expect(ctrl.tick(40_000 + TASK_REMINDER_HOVER_LEAVE_MS)).toBe(true);
  expect(ctrl.renderStack().bubbles).toEqual([]);
  expect(ctrl.nextTickAt()).toBe(40_000 + TASK_REMINDER_HOVER_LEAVE_MS + TASK_REMINDER_INTERVAL_MS);

  // Original periodic reminder fires normally after 11s and auto-collapses after 7s.
  const periodicAt = 40_000 + TASK_REMINDER_HOVER_LEAVE_MS + TASK_REMINDER_INTERVAL_MS;
  expect(ctrl.tick(periodicAt)).toBe(true);
  expect(ctrl.renderStack().bubbles.map((b) => b.id)).toEqual([
    "reminder:unread:xiaoan",
    "reminder:work:xiaobo:w1",
  ]);
  expect(ctrl.nextTickAt()).toBe(periodicAt + TASK_REMINDER_DURATION_MS);
  expect(ctrl.tick(periodicAt + TASK_REMINDER_DURATION_MS)).toBe(true);
  expect(ctrl.renderStack().bubbles).toEqual([]);

  // When live notifications exist (`periodicSuppressed: true`), periodic auto-pop stays quiet,
  // but hovering the pet STILL shows unseen reminders and merges without duplicating live bubbles.
  ctrl.sync({ active: true, dnd: false, suppressed: false, periodicSuppressed: true, items }, 100_000);
  expect(ctrl.nextTickAt()).toBeNull();
  expect(ctrl.tick(150_000)).toBe(false);
  expect(ctrl.onPetHovered(true, 151_000)).toBe(true);

  const liveStack = {
    bubbles: [
      {
        id: "approval:att9",
        kind: "approval" as const,
        botId: "ops",
        botName: "运维",
        botColor: "#F59E0B",
        badgeLabel: "需要审批",
        body: "允许执行发布脚本",
        attentionId: "att9",
        count: 1,
        persistent: true,
      },
      {
        id: "msg:live-xiaoan",
        kind: "message" as const,
        botId: "xiaoan",
        botName: "小安",
        botColor: "#E85D75",
        body: "周报已整理完毕",
        count: 1,
        persistent: false,
      },
    ],
    overflowCount: 0,
  };
  const merged = mergePetBubbleStacks(liveStack, ctrl.renderStack());
  // Persistent approval stays pinned at slot 0; xiaoan's live message deduplicates reminder:unread:xiaoan;
  // xiaobo's unseen completed work stacks cleanly above them!
  expect(merged.bubbles.map((b) => b.id)).toEqual([
    "approval:att9",
    "msg:live-xiaoan",
    "reminder:work:xiaobo:w1",
  ]);
  expect(merged.overflowCount).toBe(0);
});

test("pet hover stacks unread messages, unseen completed works, and running tasks together, supports click-to-chat and dismiss-to-read, and leaves periodic reminders intact", async () => {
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
    seenDoneWorkIds: [] as string[],
  };
  const xiaoboBot = {
    ...baseBot,
    id: "xiaobo",
    threadId: "dm:xiaobo",
    name: "小波",
    color: "#5C7CFA",
    pinned: false,
    readAt: 100,
    lastReplyAt: 200,
    seenDoneWorkIds: [] as string[],
  };
  const xiaoanBot = {
    ...baseBot,
    id: "xiaoan",
    threadId: "dm:xiaoan",
    name: "小安",
    color: "#E85D75",
    pinned: false,
    readAt: 100,
    lastReplyAt: 300,
    seenDoneWorkIds: [] as string[],
  };
  const seedSnapshot: Snapshot = {
    ...emptySnapshot(),
    localHost: { hostId: "host-local", label: "本机", platform: "linux" },
    bots: [baseBot, xiaoboBot, xiaoanBot],
    messages: [
      {
        id: "m-bo-res",
        requestId: "r-bo",
        threadId: "dm:xiaobo",
        author: { kind: "bot", id: "xiaobo" },
        kind: "result",
        workId: "w-done-bo",
        text: "发布清单已完成",
        createdAt: 200,
      },
      {
        id: "m-an-msg",
        requestId: "r-an",
        threadId: "dm:xiaoan",
        author: { kind: "bot", id: "xiaoan" },
        kind: "text",
        text: "周报进度已经发你啦",
        createdAt: 300,
      },
    ],
    works: [
      {
        id: "w-run-1",
        ownerBotId: "xiaocai",
        threadId: "dm:xiaocai",
        title: "分析性能数据",
        goal: "分析性能数据",
        criteria: [],
        scope: "/tmp",
        state: "open",
        phase: "running",
        revision: 1,
        artifactIds: [],
        progress: "分析中",
        createdAt: 10,
        updatedAt: 20,
        reviewAttempts: 0,
        sourceMessageIds: [],
        cwd: "/tmp",
      },
      {
        id: "w-done-bo",
        ownerBotId: "xiaobo",
        threadId: "dm:xiaobo",
        title: "整理发布清单",
        goal: "整理发布清单",
        criteria: [],
        scope: "/tmp",
        state: "ended",
        outcome: "done",
        phase: "done",
        revision: 2,
        artifactIds: [],
        progress: "已完成",
        createdAt: 10,
        updatedAt: 200,
        reviewAttempts: 0,
        sourceMessageIds: [],
        cwd: "/tmp",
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
    rtLocalHost.set(seedSnapshot.localHost);
    rtBots.set(seedSnapshot.bots);
    rtWorks.set(seedSnapshot.works);
    rtMessages.set(seedSnapshot.messages);
    rtMessagesByThread.set(
      new Map([
        ["dm:xiaobo", [seedSnapshot.messages[0]!]],
        ["dm:xiaoan", [seedSnapshot.messages[1]!]],
      ]),
    );
    connectDesktopPet();
    setPreference("desktopNotifications", true);
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks(16);

    currentBotId.set("xiaocai");
    await flushMicrotasks(8);

    // Running task keeps pet mood "working" and workStatus.runningCount = 1, with NO bubble shown yet.
    const latestState = () => stub.updateCalls.at(-1) ?? stub.showCalls.at(-1)?.state;
    expect(latestState()?.mood).toBe("working");
    expect(latestState()?.workStatus?.runningCount).toBe(1);
    expect(latestState()?.badgeCount).toBe(2);
    expect(currentPetBubbles()).toEqual([]);

    // Hovering pet body immediately displays unread message + unseen completed work + running-task bubble bottom-to-top!
    handleDesktopPetWindowEvent({ type: "pet_hover_changed", hovered: true });
    await flushMicrotasks(8);
    expect(currentPetBubbles().map((b) => ({ id: b.id, kind: b.kind, botName: b.botName }))).toEqual([
      { id: "reminder:unread:xiaoan", kind: "message", botName: "小安" },
      { id: "reminder:work:xiaobo:w-done-bo", kind: "work_done", botName: "小波" },
      { id: currentPetBubbles()[2]!.id, kind: "task_reminder_running", botName: "进行中" },
    ]);
    expect(currentPetBubbles()[0]?.body).toBe("周报进度已经发你啦");
    expect(currentPetBubbles()[2]?.body).toBe("正在进行 1 个任务");

    // Clicking × on the hover-shown unread message bubble closes it and clears 小安's unread dot without moving focus!
    const focusBeforeDismiss = stub.focusCalls;
    handleDesktopPetWindowEvent({ type: "bubble_dismissed", bubbleId: "reminder:unread:xiaoan" });
    await flushMicrotasks(8);
    expect(stub.focusCalls).toBe(focusBeforeDismiss);
    expect(currentBotId()).toBe("xiaocai");
    expect(isUnread(bots().find((b) => b.id === "xiaoan")!)).toBe(false);
    expect(isUnread(bots().find((b) => b.id === "xiaobo")!)).toBe(true);
    expect(stub.updateCalls.at(-1)?.badgeCount).toBe(1);
    expect(currentPetBubbles().map((b) => b.kind)).toEqual(["work_done", "task_reminder_running"]);

    // Dismissing the running-task bubble hides it cleanly without touching 小波's unseen work or unread dot.
    const runningBubbleId = currentPetBubbles().find((b) => b.kind === "task_reminder_running")!.id;
    handleDesktopPetWindowEvent({ type: "bubble_dismissed", bubbleId: runningBubbleId });
    await flushMicrotasks(8);
    expect(currentPetBubbles().map((b) => b.id)).toEqual(["reminder:work:xiaobo:w-done-bo"]);
    expect(unseenDoneWorkIds("xiaobo").has("w-done-bo")).toBe(true);
    expect(isUnread(bots().find((b) => b.id === "xiaobo")!)).toBe(true);

    // Clicking the hover-shown unseen work bubble jumps to 小波's chat and clears unseen work & unread dot!
    handleDesktopPetWindowEvent({
      type: "bubble_clicked",
      bubbleId: "reminder:work:xiaobo:w-done-bo",
      botId: "xiaobo",
      workId: "w-done-bo",
    });
    await flushMicrotasks(8);
    expect(currentBotId()).toBe("xiaobo");
    expect(stub.focusCalls).toBe(focusBeforeDismiss + 1);
    expect(currentPetBubbles()).toEqual([]);
    expect(unseenDoneWorkIds("xiaobo").size).toBe(0);
    expect(isUnread(bots().find((b) => b.id === "xiaobo")!)).toBe(false);
    expect(stub.updateCalls.at(-1)?.badgeCount).toBe(0);

    // Re-add a second completed work and deliver a live work_done bubble, then dismiss via ×.
    currentBotId.set("xiaocai");
    await flushMicrotasks(4);
    const secondDoneWork = {
      ...seedSnapshot.works[1]!,
      id: "w-done-bo-2",
      title: "补充验证报告",
      updatedAt: 300,
    };
    rtWorks.set([...seedSnapshot.works, secondDoneWork]);
    markUnread("xiaobo");
    await flushMicrotasks(8);
    expect(unseenDoneWorkIds("xiaobo").has("w-done-bo-2")).toBe(true);
    expect(isUnread(bots().find((b) => b.id === "xiaobo")!)).toBe(true);

    await deliverPetNotification(
      makeEvent({
        id: "work:w-done-bo-2",
        kind: "work_done",
        botId: "xiaobo",
        botName: "小波",
        botColor: "#5C7CFA",
        workId: "w-done-bo-2",
        body: "「补充验证报告」已完成",
      }),
    );
    expect(currentPetBubble()?.id).toBe("work:w-done-bo-2");
    handleDesktopPetWindowEvent({ type: "bubble_dismissed", bubbleId: "work:w-done-bo-2" });
    await flushMicrotasks(8);
    expect(currentPetBubbles()).toEqual([]);
    expect(unseenDoneWorkIds("xiaobo").size).toBe(0);
    expect(isUnread(bots().find((b) => b.id === "xiaobo")!)).toBe(false);
    expect(stub.updateCalls.at(-1)?.badgeCount).toBe(0);

    // A question can refer to a running work. Dismissing it reads the message without answering.
    rtAttentions.set([{
      id: "ask-an", botId: "xiaoan", threadId: "dm:xiaoan", workId: "pending-an",
      kind: "decision", state: "open", options: [], question: "要继续吗？", createdAt: 400,
    }]);
    markUnread("xiaoan");
    handleDesktopPetWindowEvent({ type: "pet_hover_changed", hovered: false });
    await flushMicrotasks();
    handleDesktopPetWindowEvent({ type: "pet_hover_changed", hovered: true });
    await flushMicrotasks();
    const ask = currentPetBubbles().find((bubble) => bubble.kind === "ask");
    expect(ask?.workId).toBe("pending-an");
    handleDesktopPetWindowEvent({ type: "bubble_dismissed", bubbleId: ask!.id });
    await flushMicrotasks();
    expect(isUnread(bots().find((b) => b.id === "xiaoan")!)).toBe(false);
    expect(rtAttentions()[0]?.state).toBe("open");
    rtAttentions.set([]);
  } finally {
    setPreference("desktopPetEnabled", false);
    resetDesktopPetState();
    resetDesktopPetTransport();
  }
});
