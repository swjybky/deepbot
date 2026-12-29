import { expect, open, test } from "nsh/test";
import type { DesktopPetModule } from "deepbot/native";
import { defaultSettings, emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Snapshot } from "../../../packages/agent/src/protocol";
import { setAgentTransport } from "../ui/services/agent";
import {
  createDesktopPetStubTransport,
  createNativeDesktopPetTransport,
  resetDesktopPetTransport,
  setDesktopPetTransport,
  startDesktopPetEventLoop,
  type PetSavedPosition,
} from "../ui/services/desktop-pet";
import {
  buildPetBotOptions,
  buildPetWorkItems,
  connectDesktopPet,
  connectDesktopPetEvents,
  currentPetBubble,
  deliverPetNotification,
  derivePetMood,
  handleDesktopPetWindowEvent,
  handlePetQuickInput,
  handlePetWorkItemClick,
  handlePetWorkUnseenClearAll,
  handlePetWorkUnseenDismiss,
  petAvailability,
  petCapability,
  petStatusSummary,
  petTargetBot,
  refreshDesktopPetCapability,
  resetDesktopPetLocation,
  resetDesktopPetState,
  resolvePetTargetBot,
  selectPetTargetBot,
  shouldHideMainWindowOnClose,
  type PetAvailability,
} from "../ui/state/desktop-pet";
import { routeNotification } from "../ui/state/desktop-notifications";
import { bots, currentBotId } from "../ui/state/bots";
import { preferences, setPreference } from "../ui/state/preferences";
import { avatarShapes, bloubColors, bloubMaterials, bloubShapes } from "../ui/theme/avatar";
import { connectAgent, rtBots } from "../ui/state/runtime";
import {
  clearComposerReturnToHidden,
  closeModal,
  composerFocusRequest,
  infoPanelOpen,
  modal,
  openModal,
  settingsSection,
  workDetailId,
} from "../ui/state/ui";
import { isUnread, markRead, markUnread } from "../ui/state/unread";

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function resetPrefs() {
  setPreference("desktopNotifications", true);
  setPreference("desktopPetEnabled", false);
  setPreference("desktopPetHideOnFullscreen", true);
  setPreference("desktopPetVoiceAutoSend", true);
  setPreference("desktopPetTargetBotId", "");
  setPreference("desktopPetPosition", null);
  setPreference("focusDndUntil", null);
  clearComposerReturnToHidden();
  closeModal();
}

test("hide-on-close policy only activates when pet is both enabled and active", () => {
  const states: PetAvailability[] = [
    { status: "disabled" },
    { status: "unavailable", reason: "wayland_without_xwayland" },
    { status: "unavailable", reason: "x11_no_compositor" },
    { status: "paused", reason: "manual_hide" },
    { status: "paused", reason: "fullscreen" },
    { status: "paused", reason: "focus_dnd" },
    { status: "active", backend: "linux-xwayland" },
  ];

  for (const state of states) {
    expect(shouldHideMainWindowOnClose(false, state)).toBe(false);
    expect(shouldHideMainWindowOnClose(true, state)).toBe(state.status === "active");
  }
});

test("derivePetMood obeys the 8-level expression priority and DND suppression rules", () => {
  expect(
    derivePetMood({
      recording: true,
      recognizing: true,
      hasPendingApproval: true,
      transientMood: "error",
      hasWorkingActivity: true,
      dnd: true,
    }),
  ).toBe("recording");

  expect(
    derivePetMood({
      recognizing: true,
      hasPendingApproval: true,
      transientMood: "celebrate",
      hasWorkingActivity: true,
      dnd: false,
    }),
  ).toBe("recognizing");

  expect(
    derivePetMood({
      hasPendingApproval: true,
      transientMood: "error",
      hasWorkingActivity: true,
      dnd: false,
    }),
  ).toBe("approval");

  expect(
    derivePetMood({
      hasPendingApproval: false,
      transientMood: "error",
      hasWorkingActivity: true,
      dnd: false,
    }),
  ).toBe("error");

  expect(
    derivePetMood({
      hasPendingApproval: false,
      transientMood: "celebrate",
      hasWorkingActivity: true,
      dnd: false,
    }),
  ).toBe("celebrate");

  expect(
    derivePetMood({
      hasPendingApproval: false,
      transientMood: null,
      hasWorkingActivity: true,
      dnd: false,
    }),
  ).toBe("working");

  // DND suppresses approval/error/celebrate down to dnd when idle.
  expect(
    derivePetMood({
      hasPendingApproval: true,
      transientMood: "error",
      hasWorkingActivity: false,
      dnd: true,
    }),
  ).toBe("dnd");

  expect(
    derivePetMood({
      hasPendingApproval: false,
      transientMood: null,
      hasWorkingActivity: false,
      dnd: false,
    }),
  ).toBe("idle");
});

test("pet lifecycle connects to availability, position persistence, hide-on-close, and window_lost fallback", async () => {
  resetDesktopPetState();
  resetDesktopPetTransport();
  resetPrefs();

  const savedPosition: PetSavedPosition = {
    monitorKey: "DP-1",
    edge: "right",
    relX: 1,
    relY: 0.65,
    absX: 2512,
    absY: 520,
  };
  const stub = createDesktopPetStubTransport({
    capability: { supported: true, backend: "linux-xwayland" },
    resetPositionResult: {
      monitorKey: "eDP-1",
      edge: "right",
      relX: 1,
      relY: 0.8,
      absX: 1232,
      absY: 640,
    },
  });
  setDesktopPetTransport(stub.transport);

  try {
    // Default off: never shows pet window and never turns on hide-on-close.
    connectDesktopPet();
    // Repeated connectDesktopPetEvents() calls (as in AppShell + connectDesktopNotifications) must be idempotent
    // and never spawn a second competing nextEvent() loop that drops position_changed events.
    connectDesktopPetEvents();
    await flushMicrotasks();
    expect(petAvailability()).toEqual({ status: "disabled" });
    expect(stub.showCalls.length).toBe(0);
    expect(stub.hideOnCloseValues.at(-1) ?? false).toBe(false);

    // Pre-populate a saved position and enable pet -> restores saved position and enables hide-on-close.
    setPreference("desktopPetPosition", savedPosition);
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks();
    expect(stub.showCalls.length).toBe(1);
    expect(stub.showCalls[0]!.position).toEqual(savedPosition);
    expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
    expect(stub.hideOnCloseValues.at(-1)).toBe(true);

    // Drag & edge-snap event from native layer persists updated position into preferences.
    const snappedLeft: PetSavedPosition = {
      monitorKey: "eDP-1",
      edge: "left",
      relX: 0,
      relY: 0.35,
      absX: 48,
      absY: 280,
    };
    stub.emitEvent({ type: "position_changed", position: snappedLeft });
    await flushMicrotasks();
    expect(preferences().desktopPetPosition).toEqual(snappedLeft);

    // Reset location restores primary monitor bottom-right position and persists it.
    const resetPos = await resetDesktopPetLocation();
    expect(stub.resetCalls).toBe(1);
    expect(resetPos?.edge).toBe("right");
    expect(preferences().desktopPetPosition).toEqual(resetPos);

    // Double-click and context actions route cleanly to focus / settings / quit.
    handleDesktopPetWindowEvent({ type: "pet_double_clicked" });
    expect(stub.focusCalls).toBe(1);
    handleDesktopPetWindowEvent({ type: "context_action", action: "open_settings" });
    expect(stub.focusCalls).toBe(2);
    expect(modal()).toBe("settings");
    expect(settingsSection()).toBe("general");
    handleDesktopPetWindowEvent({ type: "context_action", action: "quit" });
    expect(stub.quitCalls).toBe(1);

    // Runtime window loss degrades availability, disables hide-on-close, and routes notifications back to OS.
    stub.emitEvent({ type: "window_lost", reason: "x11_display_error" });
    await flushMicrotasks();
    expect(petAvailability()).toEqual({
      status: "unavailable",
      reason: "window_init_failed",
      detail: "x11_display_error",
    });
    expect(stub.hideOnCloseValues.at(-1)).toBe(false);
    expect(routeNotification({ kind: "message" }, petAvailability())).toEqual({
      pet: false,
      system: true,
      fallbackToSystemOnPetFailure: false,
    });

    // Turning pet off hides the window and returns cleanly to disabled.
    setPreference("desktopPetEnabled", false);
    await flushMicrotasks();
    expect(petAvailability()).toEqual({ status: "disabled" });
    expect(stub.hideOnCloseValues.at(-1)).toBe(false);
  } finally {
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetPrefs();
  }
});

test("pure Wayland and no-compositor environments automatically degrade to unavailable and OS notifications", async () => {
  resetDesktopPetState();
  resetDesktopPetTransport();
  resetPrefs();

  const stub = createDesktopPetStubTransport({
    capability: {
      supported: false,
      reason: "wayland_without_xwayland",
      detail: "纯 Wayland 会话未启用 Xwayland",
    },
  });
  setDesktopPetTransport(stub.transport);

  try {
    connectDesktopPet();
    await flushMicrotasks();
    expect(petCapability()).toEqual({
      supported: false,
      reason: "wayland_without_xwayland",
      detail: "纯 Wayland 会话未启用 Xwayland",
    });

    // Even if desktopPetEnabled was persisted as true (e.g., user logged into pure Wayland),
    // pet stays unavailable, never enables hide-on-close, and falls back to system notifications.
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks();
    expect(stub.showCalls.length).toBe(0);
    expect(petAvailability()).toEqual({
      status: "unavailable",
      reason: "wayland_without_xwayland",
      detail: "纯 Wayland 会话未启用 Xwayland",
    });
    expect(stub.hideOnCloseValues.at(-1) ?? false).toBe(false);
    expect(petStatusSummary(petAvailability(), petCapability())).toContain("不可用");
    expect(routeNotification({ kind: "message" }, petAvailability())).toEqual({
      pet: false,
      system: true,
      fallbackToSystemOnPetFailure: false,
    });
    expect(routeNotification({ kind: "approval" }, petAvailability())).toEqual({
      pet: false,
      system: true,
      fallbackToSystemOnPetFailure: false,
    });

    // Pure X11 without compositor degrades with x11_no_compositor.
    stub.setCapability({ supported: false, reason: "x11_no_compositor" });
    await refreshDesktopPetCapability();
    await flushMicrotasks();
    expect(petAvailability()).toEqual({
      status: "unavailable",
      reason: "x11_no_compositor",
    });
    expect(petStatusSummary(petAvailability(), petCapability())).toContain("合成器");
  } finally {
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetPrefs();
  }
});

test("native adapter normalizes events, delivers every avatar and preserves the target on notifications", async () => {
  const events: Parameters<DesktopPetModule["nextEvent"]> extends [] ? unknown[] : never = [
    {
      kind: "unknown_future_event",
      position: null,
      action: null,
      reason: null,
      bubbleId: null,
      botId: null,
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
    },
    {
      kind: "position_changed",
      position: { monitorKey: "DP-2", edge: "weird", relX: 1.8, relY: -0.2, absX: 100, absY: 200 },
      action: null,
      reason: null,
      bubbleId: null,
      botId: null,
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
    },
    {
      kind: "target_bot_selected",
      position: null,
      action: null,
      reason: null,
      bubbleId: null,
      botId: "xiaobo",
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
    },
    {
      kind: "quick_input_requested",
      position: null,
      action: null,
      reason: null,
      bubbleId: null,
      botId: "xiaobo",
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: true,
    },
    {
      kind: "voice_hold_start",
      position: null,
      action: null,
      reason: null,
      bubbleId: null,
      botId: "xiaobo",
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
      cancelling: null,
      cancelled: null,
    },
    {
      kind: "voice_hold_cancel_zone",
      position: null,
      action: null,
      reason: null,
      bubbleId: null,
      botId: null,
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
      cancelling: true,
      cancelled: null,
    },
    {
      kind: "voice_hold_end",
      position: null,
      action: null,
      reason: null,
      bubbleId: null,
      botId: null,
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
      cancelling: null,
      cancelled: true,
    },
    {
      kind: "work_panel_changed",
      position: null,
      action: "running",
      reason: null,
      bubbleId: null,
      botId: null,
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
      cancelling: null,
      cancelled: null,
      active: true,
    },
    {
      kind: "work_item_clicked",
      position: null,
      action: "unseen",
      reason: null,
      bubbleId: null,
      botId: "xiaobo",
      workId: "w-done-9",
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
      cancelling: null,
      cancelled: null,
      active: null,
    },
    {
      kind: "work_unseen_dismissed",
      position: null,
      action: null,
      reason: null,
      bubbleId: null,
      botId: "xiaobo",
      workId: "w-done-9",
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
      cancelling: null,
      cancelled: null,
      active: null,
    },
    {
      kind: "work_unseen_clear_all",
      position: null,
      action: null,
      reason: null,
      bubbleId: null,
      botId: null,
      workId: null,
      attentionId: null,
      hovered: null,
      wasMainHidden: null,
      cancelling: null,
      cancelled: null,
      active: null,
    },
    {
      kind: "bubble_hover_changed",
      position: null,
      action: null,
      reason: null,
      bubbleId: "msg:stack-2",
      botId: null,
      workId: null,
      attentionId: null,
      hovered: true,
      wasMainHidden: null,
      cancelling: null,
      cancelled: null,
    },
    null,
  ];
  let idx = 0;
  let updateOk = true;
  const frames: Parameters<DesktopPetModule["update"]>[0][] = [];
  const fakeNative: DesktopPetModule = {
    probe: async () => ({ supported: true, backend: "linux-xwayland", reason: null, detail: null }),
    show: async () => ({ ok: true, reason: null, detail: null }),
    hide: async () => ({ ok: true, reason: null, detail: null }),
    update: async (state) => {
      frames.push(state);
      return { ok: updateOk, reason: updateOk ? null : "window_not_open", detail: null };
    },
    resetPosition: async () => ({
      monitorKey: "eDP-1",
      edge: "right",
      relX: 1,
      relY: 0.8,
      absX: 1232,
      absY: 640,
    }),
    setHideOnClose: async () => {},
    setFullscreenWatch: async () => {},
    focusMainWindow: async () => {},
    hideMainWindow: async () => {},
    quitApp: async () => {},
    nextEvent: async () => (events[idx++] as Awaited<ReturnType<DesktopPetModule["nextEvent"]>>) ?? null,
  };

  const adapted = createNativeDesktopPetTransport(fakeNative);
  expect(await adapted.probe()).toEqual({ supported: true, backend: "linux-xwayland" });

  // Skips unknown event and clamps out-of-range relX/relY and unknown edge to "free".
  const evt = await adapted.nextEvent!();
  expect(evt).toEqual({
    type: "position_changed",
    position: { monitorKey: "DP-2", edge: "free", relX: 1, relY: 0, absX: 100, absY: 200 },
  });
  expect(await adapted.nextEvent!()).toEqual({ type: "target_bot_selected", botId: "xiaobo" });
  expect(await adapted.nextEvent!()).toEqual({
    type: "quick_input_requested",
    botId: "xiaobo",
    wasMainHidden: true,
  });
  expect(await adapted.nextEvent!()).toEqual({ type: "voice_hold_start", botId: "xiaobo" });
  expect(await adapted.nextEvent!()).toEqual({ type: "voice_hold_cancel_zone", cancelling: true });
  expect(await adapted.nextEvent!()).toEqual({ type: "voice_hold_end", cancelled: true });
  expect(await adapted.nextEvent!()).toEqual({ type: "work_panel_changed", open: true, kind: "running" });
  expect(await adapted.nextEvent!()).toEqual({
    type: "work_item_clicked",
    kind: "unseen",
    botId: "xiaobo",
    workId: "w-done-9",
  });
  expect(await adapted.nextEvent!()).toEqual({
    type: "work_unseen_dismissed",
    botId: "xiaobo",
    workId: "w-done-9",
  });
  expect(await adapted.nextEvent!()).toEqual({ type: "work_unseen_clear_all" });
  expect(await adapted.nextEvent!()).toEqual({
    type: "bubble_hover_changed",
    hovered: true,
    bubbleId: "msg:stack-2",
  });
  expect(await adapted.nextEvent!()).toBeNull();

  const combinations = bloubShapes.flatMap((shape, idx) =>
    bloubColors.map(({ hex }) => ({
      id: shape.id + hex,
      name: shape.label,
      shape: shape.id,
      color: hex,
      avatarExpression: idx % 2 === 0 ? "natural" : "smile",
      avatarMaterial: bloubMaterials[idx % bloubMaterials.length]!.id,
    })),
  );
  const options = buildPetBotOptions(combinations, () => false);
  expect(options.length).toBe(14 * 11);
  const target = options[0]!;
  await adapted.update!({
    mood: "idle", dnd: false, badgeCount: 0, approvalBadgeCount: 0,
    targetBotId: target.id, targetBotColor: target.color, botOptions: options,
  });
  const nativeOptions = frames[0]!.botOptions;
  for (let idx = 0; idx < bloubShapes.length; idx++) {
    const shape = bloubShapes[idx]!;
    const expectedExpr = idx % 2 === 0 ? "natural" : "smile";
    const expectedMat = bloubMaterials[idx % bloubMaterials.length]!.id;
    for (const color of bloubColors) {
      const opt = nativeOptions.find((o) => o.id === shape.id + color.hex);
      expect(opt?.avatar?.shape).toBe(shape.id);
      expect(opt?.avatar?.expression).toBe(expectedExpr);
      expect(opt?.avatar?.material).toBe(expectedMat);
      expect(opt?.avatar?.view).toBe("auto");
      expect(opt?.color).toBe(color.hex);
    }
  }

  // Notification delivery reports failure cleanly when native update returns ok=false.
  updateOk = false;
  const delivery = await adapted.notify({
    id: "msg:1",
    kind: "message",
    botId: "xiaocai",
    botName: "小菜",
    botColor: "#9EC5A7",
    threadId: "dm:xiaocai",
    createdAt: 1,
    payload: { title: "小菜", body: "hi" },
  });
  expect(delivery).toEqual({ delivered: false, reason: "window_not_open" });
  expect(frames.at(-1)?.targetBotId).toBe(target.id);
  expect(frames.at(-1)?.targetBotColor).toBe(target.color);
  expect(frames.at(-1)?.bubbles[0]?.botName).toBe("小菜");
});

test("general settings shows desktop pet toggle disabled with degradation status when native pet is unavailable", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
  });
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-pet-enabled");
  await app.waitFor("id:settings-pet-status");
  expect(app.enabled("id:settings-pet-enabled")).toBe(false);
  expect(app.texts().some((text) => text.includes("不可用"))).toBe(true);
});

test("buildPetBotOptions mirrors sidebar order, filters hidden/excluded Bots, and flags read-only & unread Bots", () => {
  const sample = [
    { id: "older-unpinned", name: "老王", color: "#112233", createdAt: 100, lastReplyAt: 200 },
    { id: "pin-second", name: "置顶二", color: "#223344", pinned: true, pinnedAt: 20, createdAt: 50 },
    { id: "hidden-bot", name: "隐藏", color: "#334455", hidden: true, createdAt: 999 },
    { id: "fenced-bot", name: "封存", color: "#445566", ownershipStatus: "fenced_out" as const, createdAt: 999 },
    { id: "pin-first", name: "置顶一", color: "#556677", pinned: true, pinnedAt: 10, createdAt: 10 },
    { id: "newest-unpinned", name: "新动态", color: "#667788", createdAt: 100, lastReplyAt: 500 },
    { id: "offline-bot", name: "离线只读", color: "#778899", createdAt: 300, readOnlyReason: "所属电脑离线" },
  ];
  const unread = new Set(["newest-unpinned", "pin-second"]);
  const options = buildPetBotOptions(sample, (b) => unread.has(b.id));

  expect(options.map((o) => o.id)).toEqual([
    "pin-first",
    "pin-second",
    "newest-unpinned",
    "offline-bot",
    "older-unpinned",
  ]);
  expect(options.find((o) => o.id === "newest-unpinned")?.unread).toBe(true);
  expect(options.find((o) => o.id === "pin-first")?.unread).toBe(false);
  expect(options.find((o) => o.id === "offline-bot")?.disabledReason).toBe("所属电脑离线");

  expect(resolvePetTargetBot("newest-unpinned", options)?.id).toBe("newest-unpinned");
  expect(resolvePetTargetBot("", options)?.id).toBe("pin-first");
  expect(resolvePetTargetBot("offline-bot", options)?.id).toBe("pin-first");
  expect(resolvePetTargetBot("deleted-bot", options)?.id).toBe("pin-first");
  expect(resolvePetTargetBot("", options.filter((o) => o.disabledReason))).toBeUndefined();
  expect(typeof options[0]?.avatar?.shape).toBe("string");
  expect(options[0]?.avatar?.expression).toBe("natural");
  expect(options[0]?.avatar?.material).toBe("flat");
  expect(options[0]?.avatar?.view).toBe("auto");
});

test("radial Bot switch stays independent from main chat, quick input focuses target & clears unread/bubble, and voice placeholder never preempts approval", async () => {
  resetDesktopPetState();
  resetDesktopPetTransport();
  resetPrefs();

  const seedBotBase = {
    instructions: "测试职责",
    modelConfigId: "default",
    folders: [] as string[],
    workspace: "/tmp/w",
  };
  const runtimeBots: Snapshot["bots"] = [
    {
      ...seedBotBase,
      id: "xiaocai",
      name: "小菜",
      shape: "flower",
      color: "#E8A65D",
      pinned: true,
      pinnedAt: 1,
      createdAt: 10,
      threadId: "dm:xiaocai",
    },
    {
      ...seedBotBase,
      id: "xiaobo",
      name: "小波",
      shape: "jelly",
      color: "#E85D75",
      createdAt: 20,
      lastReplyAt: 500,
      threadId: "dm:xiaobo",
    },
    {
      ...seedBotBase,
      id: "offline-remote",
      name: "离线助手",
      shape: "drop",
      color: "#7C8AA5",
      createdAt: 15,
      homeHostId: "remote-1",
      ownershipStatus: "remote_offline",
      threadId: "dm:offline-remote",
    },
  ];
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    localHost: { hostId: "local-1", label: "本机", platform: "linux" },
    bots: runtimeBots,
    attentions: [
      {
        id: "a1",
        botId: "xiaocai",
        threadId: "dm:xiaocai",
        kind: "approval",
        question: "请求执行命令",
        options: ["批准", "拒绝"],
        state: "open",
        createdAt: 2_000,
      },
    ],
    settings: defaultSettings(),
  };
  const agentLines = [
    JSON.stringify({ type: "ready", version: 2, storage: "test" }),
    JSON.stringify({ type: "snapshot", seq: 1, snapshot }),
  ];
  setAgentTransport({
    start: () => {},
    send: () => {},
    next: () => (agentLines.length ? Promise.resolve(agentLines.shift()!) : new Promise(() => {})),
  });

  const stub = createDesktopPetStubTransport({
    capability: { supported: true, backend: "linux-xwayland" },
  });
  setDesktopPetTransport(stub.transport);

  try {
    connectAgent();
    connectDesktopPet();
    await new Promise((r) => setTimeout(r, 20));
    await flushMicrotasks(16);
    currentBotId.set("xiaocai");
    markRead("xiaocai");
    markUnread("xiaobo");
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks(16);

    expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
    expect(petTargetBot()?.id).toBe("xiaocai");

    expect(preferences().desktopPetTargetBotId).toBe("xiaocai");
    currentBotId.set("xiaobo");
    await flushMicrotasks();
    expect(petTargetBot()?.id).toBe("xiaocai");
    currentBotId.set("xiaocai");
    markUnread("xiaobo");
    // Enqueue a normal bubble from 小波 so unread badge = 1 and bubble points to 小波.
    await deliverPetNotification(
      {
        id: "msg:xb-1",
        kind: "message",
        botId: "xiaobo",
        botName: "小波",
        botColor: "#E85D75",
        threadId: "dm:xiaobo",
        createdAt: 1_000,
        payload: { title: "小波", body: "我写好了，来看一下" },
      },
      1_000,
    );
    await flushMicrotasks();
    expect(currentPetBubble()?.botId).toBe("xiaobo");
    expect(stub.updateCalls.at(-1)?.targetBotId).toBe("xiaocai");
    expect(stub.updateCalls.at(-1)?.bubbles?.[0]?.botName).toBe("小波");

    // Switching target Bot via radial menu updates petTargetBotId & render state WITHOUT hijacking main chat or clearing unread!
    expect(selectPetTargetBot("offline-remote")).toBe(false);
    handleDesktopPetWindowEvent({ type: "target_bot_selected", botId: "xiaobo" });
    await flushMicrotasks();
    expect(preferences().desktopPetTargetBotId).toBe("xiaobo");
    expect(petTargetBot()?.id).toBe("xiaobo");
    expect(currentBotId()).toBe("xiaocai");
    expect(isUnread(bots().find((b) => b.id === "xiaobo")!)).toBe(true);
    const latestAfterSwitch = stub.updateCalls.at(-1)!;
    expect(latestAfterSwitch.targetBotId).toBe("xiaobo");
    expect(latestAfterSwitch.targetBotName).toBe("小波");
    expect(latestAfterSwitch.targetBotColor).toBe("#E85D75");
    expect(latestAfterSwitch.badgeCount).toBe(1);
    expect(latestAfterSwitch.botOptions?.find((o) => o.id === "offline-remote")?.disabledReason).toBeTruthy();

    // A shape-, expression-, or material-only edit must reach the surface even when the selected ID and color stay put.
    rtBots.set(runtimeBots.map((b) => (b.id === "xiaobo" ? { ...b, shape: "hex", avatarMaterial: "sticker", avatarExpression: "curious" } : b)));
    await flushMicrotasks();
    const updatedXiaobo = stub.updateCalls.at(-1)?.botOptions?.find((o) => o.id === "xiaobo");
    expect(updatedXiaobo?.avatar).toEqual({
      shape: "hexagon",
      expression: "curious",
      material: "sticker",
      view: "auto",
    });

    // Clicking Quick Input while settings modal is open & main window was hidden:
    // focuses main window, closes modal, switches to 小波, marks 小波 read (badge -> 0, bubble withdraws), requests Composer focus with returnToHidden.
    openModal("settings");
    const seqBefore = composerFocusRequest().seq;
    const chosenId = handlePetQuickInput({ botId: "xiaobo", wasMainHidden: true });
    await flushMicrotasks();
    expect(chosenId).toBe("xiaobo");
    expect(stub.focusCalls).toBe(1);
    expect(modal()).toBeNull();
    expect(currentBotId()).toBe("xiaobo");
    expect(isUnread(bots().find((b) => b.id === "xiaobo")!)).toBe(false);
    expect(currentPetBubble()).toBeUndefined();
    expect(composerFocusRequest()).toEqual({ seq: seqBefore + 1, returnToHidden: true });
    expect(stub.updateCalls.at(-1)?.badgeCount).toBe(0);

    // Holding voice when ASR is unconfigured shows a low-priority actionable hint toast.
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flushMicrotasks();
    expect(currentPetBubble()?.kind).toBe("voice_toast");
    expect(currentPetBubble()?.id).toContain("voice:settings:");
    expect(currentPetBubble()?.body).toContain("未配置语音识别");

    // Voice toast must NEVER preempt an active approval bubble.
    await deliverPetNotification(
      {
        id: "approval:a1",
        kind: "approval",
        botId: "xiaocai",
        botName: "小菜",
        botColor: "#E8A65D",
        threadId: "dm:xiaocai",
        attentionId: "a1",
        createdAt: 2_000,
        payload: { title: "小菜", subtitle: "需要审批", body: "请求执行命令" },
      },
      2_000,
    );
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flushMicrotasks();
    expect(currentPetBubble()?.kind).toBe("approval");
    expect(currentPetBubble()?.id).toBe("approval:a1");

    // Clicking the 小菜 approval bubble jumps to 小菜 while preserving petTargetBotId = 小波!
    handleDesktopPetWindowEvent({
      type: "bubble_clicked",
      bubbleId: "approval:a1",
      botId: "xiaocai",
      attentionId: "a1",
    });
    await flushMicrotasks();
    expect(currentBotId()).toBe("xiaocai");
    expect(preferences().desktopPetTargetBotId).toBe("xiaobo");
    expect(petTargetBot()?.id).toBe("xiaobo");

    rtBots.set(runtimeBots.filter((b) => b.id !== "xiaobo"));
    await flushMicrotasks();
    expect(preferences().desktopPetTargetBotId).toBe("xiaocai");
    expect(stub.updateCalls.at(-1)?.targetBotId).toBe("xiaocai");
    // Reordering unpinned Bots on a new reply must not replace the fallback.
    rtBots.set(runtimeBots.map((bot) => ({ ...bot, pinned: false })));
    await flushMicrotasks();
    expect(stub.updateCalls.at(-1)?.botOptions?.[0]?.id).toBe("xiaobo");
    expect(stub.updateCalls.at(-1)?.targetBotId).toBe("xiaocai");
    rtBots.set([]);
    await flushMicrotasks();
    expect(stub.updateCalls.at(-1)?.targetBotId).toBeUndefined();
    expect(stub.updateCalls.at(-1)?.targetBotColor).toBeUndefined();
    rtBots.set(runtimeBots);
  } finally {
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetPrefs();
  }
});

test("Composer quick input sends directly to switched target Bot and returns hidden window on Esc only when pet is active", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: { params: { petStub: true } },
  });
  await app.waitFor("id:composer-input");

  // Enable desktop pet in settings so pet becomes active inside the mounted app.
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-pet-enabled");
  await app.press("id:settings-pet-enabled");
  await app.press("label:关闭设置");
  await app.waitFor("id:settings", { state: "gone" });

  // Main window starts on 小菜 ("xiaocai"); switch pet target Bot to "other" ("另一个 Bot").
  await app.host.send("pet-event", { type: "target_bot_selected", botId: "other" });
  await app.wait(100);
  // Main window stays on 小菜 (independent from pet target Bot): header pill still shows "小菜".
  expect(app.shows("id:bot-pill >> text:小菜")).toBe(true);

  // Trigger Quick Input with wasMainHidden = true -> main window switches to "other" and focuses composer.
  await app.host.send("pet-event", {
    type: "quick_input_requested",
    botId: "other",
    wasMainHidden: true,
  });
  await app.waitFor("id:bot-pill >> text:另一个 Bot", { timeout: 5000 });

  // Type and send a message directly to "other".
  await app.type("id:composer-input", "快捷发送给目标Bot");
  await app.press("id:composer-send");
  await app.waitFor("text:快捷发送给目标Bot");

  // Input is now empty and returnToHidden is armed while pet is active -> Esc hides main window back to background.
  await app.keyboard.press("Escape");
  await app.waitUntil(() => app.storage()["fixture:pet-hide-main-calls"] === "1", {
    timeout: 5000,
  });

  // Disable desktop pet -> Esc on empty composer must NOT hide main window anymore.
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-pet-enabled");
  await app.press("id:settings-pet-enabled");
  await app.press("label:关闭设置");
  await app.waitFor("id:settings", { state: "gone" });

  await app.host.send("pet-event", {
    type: "quick_input_requested",
    botId: "other",
    wasMainHidden: true,
  });
  await app.wait(100);
  await app.keyboard.press("Escape");
  await app.wait(150);
  expect(app.storage()["fixture:pet-hide-main-calls"]).toBe("1");
});

test("pet work list stays synced with running/unseen tasks, supports single dismiss and clear-all without focusing main window, and jumps on item click", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: { params: { petStub: true } },
  });
  await app.waitFor("id:sidebar-account");
  await app.waitUntil(() => app.storage().workSeen?.includes("xiaocai") === true);

  // Enable desktop pet so it receives initial and real-time workStatus + item updates.
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-pet-enabled");
  await app.press("id:settings-pet-enabled");

  const stats = () => JSON.parse(app.storage()["fixture:pet-stats"] ?? "{}") as {
    shows?: number;
    focusCalls?: number;
    lastWorkStatus?: {
      available: boolean;
      runningCount: number;
      unseenCount: number;
      runningItems?: { id: string; workId?: string; botId: string; botName: string; title: string }[];
      unseenItems?: { id: string; workId?: string; botId: string; botName: string; title: string }[];
    } | null;
  };
  await app.waitUntil(
    () => {
      const ws = stats().lastWorkStatus;
      return ws?.available === true && ws.runningCount === 1 && ws.runningItems?.[0]?.id === "w1";
    },
    { timeout: 5000 },
  );

  // Add a second running work and two unseen completed works across two bots.
  const makeWork = (id: string, title: string, phase: "running" | "done", ownerBotId: string, updatedAt: number) => ({
    id,
    ownerBotId,
    threadId: `dm:${ownerBotId}`,
    title,
    goal: "测试事项",
    criteria: [],
    scope: "",
    state: phase === "done" ? "ended" : "open",
    phase,
    ...(phase === "done" ? { outcome: "done" } : {}),
    revision: 1,
    artifactIds: [],
    progress: phase === "running" ? "正在分析数据" : "已完成",
    createdAt: 1,
    updatedAt,
    reviewAttempts: 0,
    sourceMessageIds: [],
    cwd: "/tmp",
  });
  await app.host.send("agent", { type: "work.updated", work: makeWork("w-run-2", "分析季度报表", "running", "other", 10) });
  await app.host.send("agent", { type: "work.updated", work: makeWork("w-done-1", "导出会议纪要", "done", "other", 20) });
  await app.host.send("agent", { type: "work.updated", work: makeWork("w-done-2", "核对接口文档", "done", "xiaocai", 30) });

  await app.waitUntil(
    () => {
      const ws = stats().lastWorkStatus;
      return (
        ws?.runningCount === 2 &&
        ws?.unseenCount === 2 &&
        ws?.runningItems?.length === 2 &&
        ws?.unseenItems?.map((i) => i.id).join(",") === "w-done-2,w-done-1"
      );
    },
    { timeout: 5000 },
  );

  // Single-item unseen dismiss removes ONLY w-done-2 without focusing main window or closing Settings!
  const focusBeforeDismiss = stats().focusCalls ?? 0;
  await app.host.send("pet-event", { type: "work_unseen_dismissed", botId: "xiaocai", workId: "w-done-2" });
  await app.waitUntil(
    () => stats().lastWorkStatus?.unseenCount === 1 && stats().lastWorkStatus?.unseenItems?.map((i) => i.id).join(",") === "w-done-1",
    { timeout: 5000 },
  );
  expect(stats().focusCalls ?? 0).toBe(focusBeforeDismiss);
  expect(app.shows("id:settings")).toBe(true);

  // Add another unseen work and trigger one-click clear all: unseen drops to 0 WITHOUT focusing main window!
  await app.host.send("agent", { type: "work.updated", work: makeWork("w-done-3", "补齐回归用例", "done", "xiaocai", 40) });
  await app.waitUntil(() => stats().lastWorkStatus?.unseenCount === 2, { timeout: 5000 });
  await app.host.send("pet-event", { type: "work_unseen_clear_all" });
  await app.waitUntil(
    () => stats().lastWorkStatus?.unseenCount === 0 && (stats().lastWorkStatus?.unseenItems?.length ?? 0) === 0,
    { timeout: 5000 },
  );
  expect(stats().focusCalls ?? 0).toBe(focusBeforeDismiss);

  // Clicking a concrete task row inside the pet list focuses main window, closes Settings,
  // switches to owning Bot ("other"), and opens that work's detail!
  await app.host.send("pet-event", {
    type: "work_item_clicked",
    kind: "running",
    botId: "other",
    workId: "w-run-2",
  });
  await app.waitFor("id:settings", { state: "gone" });
  await app.waitFor("label:查看 另一个 Bot 的信息");
  await app.waitFor("text:分析季度报表");
  await app.waitUntil(() => (stats().focusCalls ?? 0) > focusBeforeDismiss, { timeout: 5000 });
});

test("buildPetWorkItems and handlePetWorkItemClick build accurate task metadata and navigate cleanly", () => {
  const { runningItems, unseenItems } = buildPetWorkItems(
    {
      available: true,
      running: [
        { id: "xiaocai", name: "小菜", shape: avatarShapes[0]!.id, color: "#9EC5A7", createdAt: 1, count: 1, unseen: 0 },
        { id: "remote-1", name: "远端助手", shape: avatarShapes[0]!.id, color: "#5C7CFA", createdAt: 2, hostLabel: "办公机", count: 2, unseen: 0 },
      ],
      done: [
        { id: "xiaobo", name: "小波", shape: avatarShapes[0]!.id, color: "#E85D75", createdAt: 3, count: 2, unseen: 1 },
        { id: "remote-1", name: "远端助手", shape: avatarShapes[0]!.id, color: "#5C7CFA", createdAt: 2, hostLabel: "办公机", count: 1, unseen: 1 },
      ],
    },
    [
      {
        id: "w-local-run",
        ownerBotId: "xiaocai",
        threadId: "dm:xiaocai",
        title: "整理周报\n含指标",
        goal: "整理周报",
        criteria: [],
        scope: "",
        state: "open",
        phase: "running",
        revision: 1,
        artifactIds: [],
        progress: "正在汇总数据",
        createdAt: 10,
        updatedAt: 100,
        reviewAttempts: 0,
        sourceMessageIds: [],
        cwd: "/tmp",
      },
      {
        id: "w-done-unseen",
        ownerBotId: "xiaobo",
        threadId: "dm:xiaobo",
        title: "修复宠物提醒",
        goal: "修复宠物提醒",
        criteria: [],
        scope: "",
        state: "ended",
        outcome: "done",
        phase: "done",
        revision: 2,
        artifactIds: [],
        progress: "已完成",
        createdAt: 20,
        updatedAt: 200,
        reviewAttempts: 0,
        sourceMessageIds: [],
        cwd: "/tmp",
      },
    ],
    (botId) => new Map([["w-done-unseen", botId === "xiaobo" ? 200 : 300]]),
  );

  expect(runningItems).toEqual([
    {
      id: "w-local-run",
      workId: "w-local-run",
      botId: "xiaocai",
      botName: "小菜",
      botColor: "#9EC5A7",
      title: "整理周报 含指标",
      subtitle: "正在汇总数据",
    },
    {
      id: "remote-running:remote-1",
      botId: "remote-1",
      botName: "远端助手",
      botColor: "#5C7CFA",
      title: "正在进行 2 个任务",
      subtitle: "办公机",
    },
  ]);
  expect(unseenItems).toEqual([
    {
      id: "w-done-unseen",
      completedAt: 300,
      workId: "w-done-unseen",
      botId: "remote-1",
      botName: "远端助手",
      botColor: "#5C7CFA",
      title: "已完成任务",
      subtitle: "办公机",
    },
    {
      id: "w-done-unseen",
      workId: "w-done-unseen",
      botId: "xiaobo",
      completedAt: 200,
      botName: "小波",
      botColor: "#E85D75",
      title: "修复宠物提醒",
    },
  ]);

  // Helper smoke: calling dismiss/clear-all handlers never throws or focuses main window.
  resetDesktopPetState();
  resetDesktopPetTransport();
  resetPrefs();
  const stub = createDesktopPetStubTransport();
  setDesktopPetTransport(stub.transport);
  try {
    handlePetWorkUnseenDismiss({ botId: "xiaobo", workId: "w-done-unseen" });
    handlePetWorkUnseenClearAll();
    expect(stub.focusCalls).toBe(0);

    // Missing bot still safely brings main window to front without crashing.
    openModal("settings");
    expect(handlePetWorkItemClick({ kind: "running", botId: "missing-bot" })).toBe(false);
    expect(stub.focusCalls).toBe(1);
    expect(infoPanelOpen()).toBe(false);
    expect(workDetailId()).toBeNull();
  } finally {
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetPrefs();
  }
});

test("buildPetWorkItems keeps running task order fixed by createdAt and id across alternating progress and updatedAt refreshes", () => {
  const overview = {
    available: true,
    running: [
      { id: "xiaocai", name: "小菜", shape: avatarShapes[0]!.id, color: "#9EC5A7", createdAt: 1, count: 2, unseen: 0 },
      { id: "xiaobo", name: "小波", shape: avatarShapes[0]!.id, color: "#E85D75", createdAt: 2, count: 2, unseen: 0 },
      { id: "remote-1", name: "远端助手", shape: avatarShapes[0]!.id, color: "#5C7CFA", createdAt: 5, hostLabel: "办公机", count: 1, unseen: 0 },
    ],
    done: [],
  };
  const makeRunning = (id: string, ownerBotId: string, title: string, createdAt: number, updatedAt: number, progress: string) => ({
    id,
    ownerBotId,
    threadId: `dm:${ownerBotId}`,
    title,
    goal: title,
    criteria: [],
    scope: "",
    state: "open" as const,
    phase: "running" as const,
    revision: 1,
    artifactIds: [],
    progress,
    createdAt,
    updatedAt,
    reviewAttempts: 0,
    sourceMessageIds: [],
    cwd: "/tmp",
  });

  const expectedOrder = ["w-newest", "w-tie-a", "w-tie-b", "remote-running:remote-1", "w-zero-created"];
  const emptyUnseen = () => new Map<string, number>();

  // Round 1: initial snapshot with older tasks having larger updatedAt than newer ones.
  const round1 = buildPetWorkItems(
    overview,
    [
      makeRunning("w-tie-b", "xiaocai", "同毫秒任务 B", 20, 500, "步骤 1"),
      makeRunning("w-zero-created", "xiaobo", "旧数据无创建时间", 0, 900, "初始化"),
      makeRunning("w-newest", "xiaobo", "最新发起任务", 30, 30, "准备中"),
      makeRunning("w-tie-a", "xiaocai", "同毫秒任务 A", 20, 100, "读取文件"),
    ],
    emptyUnseen,
  );
  expect(round1.runningItems.map((i) => i.id)).toEqual(expectedOrder);

  // Round 2: older task refreshes progress + updatedAt; order must remain fixed while subtitle updates.
  const round2 = buildPetWorkItems(
    overview,
    [
      makeRunning("w-tie-a", "xiaocai", "同毫秒任务 A", 20, 1000, "正在编译模块"),
      makeRunning("w-newest", "xiaobo", "最新发起任务", 30, 30, "准备中"),
      makeRunning("w-tie-b", "xiaocai", "同毫秒任务 B", 20, 500, "步骤 1"),
      makeRunning("w-zero-created", "xiaobo", "旧数据无创建时间", 0, 900, "初始化"),
    ],
    emptyUnseen,
  );
  expect(round2.runningItems.map((i) => i.id)).toEqual(expectedOrder);
  expect(round2.runningItems.find((i) => i.id === "w-tie-a")?.subtitle).toBe("正在编译模块");

  // Round 3: tie-b and zero-created refresh progress + updatedAt even later; order still must not jump.
  const round3 = buildPetWorkItems(
    overview,
    [
      makeRunning("w-zero-created", "xiaobo", "旧数据无创建时间", 0, 5000, "刷新进度"),
      makeRunning("w-tie-b", "xiaocai", "同毫秒任务 B", 20, 4000, "步骤 2/3"),
      makeRunning("w-tie-a", "xiaocai", "同毫秒任务 A", 20, 1000, "正在编译模块"),
      makeRunning("w-newest", "xiaobo", "最新发起任务", 30, 35, "等待子任务"),
    ],
    emptyUnseen,
  );
  expect(round3.runningItems.map((i) => i.id)).toEqual(expectedOrder);
  expect(round3.runningItems.find((i) => i.id === "w-tie-b")?.subtitle).toBe("步骤 2/3");
  expect(round3.runningItems.find((i) => i.id === "w-zero-created")?.subtitle).toBe("刷新进度");
});

test("pet running task list keeps fixed order when multiple running works alternately refresh progress", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: { params: { petStub: true } },
  });
  await app.waitFor("id:sidebar-account");

  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-pet-enabled");
  await app.press("id:settings-pet-enabled");

  const stats = () => JSON.parse(app.storage()["fixture:pet-stats"] ?? "{}") as {
    lastWorkStatus?: {
      available: boolean;
      runningCount: number;
      runningItems?: { id: string; subtitle?: string }[];
    } | null;
  };
  await app.waitUntil(
    () => stats().lastWorkStatus?.runningItems?.map((i) => i.id).join(",") === "w1",
    { timeout: 5000 },
  );

  const makeRunningWork = (
    id: string,
    title: string,
    ownerBotId: string,
    createdAt: number,
    updatedAt: number,
    progress: string,
    revision = 1,
  ) => ({
    id,
    ownerBotId,
    threadId: `dm:${ownerBotId}`,
    title,
    goal: title,
    criteria: [],
    scope: "",
    state: "open",
    phase: "running",
    revision,
    artifactIds: [],
    progress,
    createdAt,
    updatedAt,
    reviewAttempts: 0,
    sourceMessageIds: [],
    cwd: "/tmp",
  });

  // Add two newer running works alongside fixture w1 (createdAt: 1).
  await app.host.send("agent", { type: "work.updated", work: makeRunningWork("w-run-2", "分析日志", "other", 10, 10, "扫描第 1 批") });
  await app.host.send("agent", { type: "work.updated", work: makeRunningWork("w-run-3", "生成报告", "xiaocai", 20, 20, "收集指标") });

  await app.waitUntil(
    () => stats().lastWorkStatus?.runningCount === 3 && stats().lastWorkStatus?.runningItems?.map((i) => i.id).join(",") === "w-run-3,w-run-2,w1",
    { timeout: 5000 },
  );

  // Alternately bump progress and updatedAt on oldest (w1) and middle (w-run-2) tasks.
  await app.host.send("agent", { type: "work.updated", work: makeRunningWork("w1", "整理资料", "xiaocai", 1, 100, "进度 30%", 2) });
  await app.waitUntil(
    () => stats().lastWorkStatus?.runningItems?.find((i) => i.id === "w1")?.subtitle === "进度 30%",
    { timeout: 5000 },
  );
  expect(stats().lastWorkStatus?.runningItems?.map((i) => i.id)).toEqual(["w-run-3", "w-run-2", "w1"]);

  await app.host.send("agent", { type: "work.updated", work: makeRunningWork("w-run-2", "分析日志", "other", 10, 200, "扫描第 2 批", 2) });
  await app.waitUntil(
    () => stats().lastWorkStatus?.runningItems?.find((i) => i.id === "w-run-2")?.subtitle === "扫描第 2 批",
    { timeout: 5000 },
  );
  expect(stats().lastWorkStatus?.runningItems?.map((i) => i.id)).toEqual(["w-run-3", "w-run-2", "w1"]);

  await app.host.send("agent", { type: "work.updated", work: makeRunningWork("w1", "整理资料", "xiaocai", 1, 300, "进度 80%", 3) });
  await app.waitUntil(
    () => stats().lastWorkStatus?.runningItems?.find((i) => i.id === "w1")?.subtitle === "进度 80%",
    { timeout: 5000 },
  );
  expect(stats().lastWorkStatus?.runningItems?.map((i) => i.id)).toEqual(["w-run-3", "w-run-2", "w1"]);
});

test("connectDesktopPet serializes in-flight show/hide transitions without duplicate show calls or leaked windows", async () => {
  resetDesktopPetState();
  resetDesktopPetTransport();
  resetPrefs();

  const pendingShows: Array<(res: { ok: boolean; reason?: string; detail?: string }) => void> = [];
  let showCalls = 0;
  let hideCalls = 0;
  let openWindows = 0;
  let maxOpenWindows = 0;

  setDesktopPetTransport({
    probe: async () => ({ supported: true, backend: "linux-xwayland" }),
    notify: async () => ({ delivered: true }),
    show: async () => {
      showCalls += 1;
      return await new Promise((resolve) => {
        pendingShows.push((res) => {
          if (res.ok) {
            openWindows += 1;
            if (openWindows > maxOpenWindows) maxOpenWindows = openWindows;
          }
          resolve(res);
        });
      });
    },
    hide: async () => {
      hideCalls += 1;
      openWindows = Math.max(0, openWindows - 1);
      return { ok: true };
    },
    update: async () => ({ ok: true }),
    setHideOnClose: async () => {},
    setFullscreenWatch: async () => {},
  });

  try {
    connectDesktopPet();
    await flushMicrotasks();

    // Enabling the pet dispatches exactly one show while preference signals churn before show resolves.
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks();
    setPreference("desktopPetTargetBotId", "xiaobo");
    setPreference("desktopPetHideOnFullscreen", false);
    await flushMicrotasks();
    expect(showCalls).toBe(1);

    // Disabling while the first show is still in flight must hide the window once show resolves.
    setPreference("desktopPetEnabled", false);
    await flushMicrotasks();
    pendingShows.shift()?.({ ok: true });
    await flushMicrotasks(20);
    expect(hideCalls).toBe(1);
    expect(openWindows).toBe(0);
    expect(petAvailability()).toEqual({ status: "disabled" });

    // Re-enabling cleanly opens a single window again without exceeding 1 open window at any point.
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks();
    expect(showCalls).toBe(2);
    pendingShows.shift()?.({ ok: true });
    await flushMicrotasks(20);
    expect(openWindows).toBe(1);
    expect(maxOpenWindows).toBe(1);
    expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
  } finally {
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetPrefs();
  }
});

test("a superseded queued show cannot prevent hiding a later in-flight window", async () => {
  resetDesktopPetState();
  resetPrefs();
  const stub = createDesktopPetStubTransport();
  let releaseShow!: () => void;
  const pending = new Promise<void>((resolve) => { releaseShow = resolve; });
  let openWindow = false;
  let shows = 0;
  setDesktopPetTransport({
    ...stub.transport,
    show: async () => {
      shows++;
      await pending;
      openWindow = true;
      return { ok: true };
    },
    hide: async () => {
      openWindow = false;
      return { ok: true };
    },
  });
  try {
    connectDesktopPet();
    await flushMicrotasks();
    // The first show is superseded before its turn in the native operation queue.
    setPreference("desktopPetEnabled", true);
    setPreference("desktopPetEnabled", false);
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks(20);
    expect(shows).toBe(1);
    setPreference("desktopPetEnabled", false);
    releaseShow();
    await flushMicrotasks(20);
    expect(petAvailability()).toEqual({ status: "disabled" });
    expect(openWindow).toBe(false);
  } finally {
    releaseShow();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetPrefs();
  }
});

test("a late update failure from a hidden pet cannot disable its replacement", async () => {
  resetDesktopPetState();
  resetPrefs();
  const stub = createDesktopPetStubTransport();
  let releaseUpdate!: () => void;
  const pending = new Promise<void>((resolve) => { releaseUpdate = resolve; });
  let updates = 0;
  setDesktopPetTransport({
    ...stub.transport,
    update: async () => {
      updates++;
      await pending;
      return { ok: false, reason: "window_not_open" };
    },
  });
  try {
    connectDesktopPet();
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks(20);
    setPreference("desktopNotifications", false);
    await flushMicrotasks();
    expect(updates).toBe(1);
    setPreference("desktopPetEnabled", false);
    await flushMicrotasks();
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks(20);
    expect(stub.showCalls.length).toBe(2);
    releaseUpdate();
    await flushMicrotasks(20);
    expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
    expect(stub.hideCalls).toBe(1);
  } finally {
    releaseUpdate();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetPrefs();
  }
});

test("connectDesktopPet degrades cleanly without retry loop when another instance holds the pet single-instance lock", async () => {
  resetDesktopPetState();
  resetDesktopPetTransport();
  resetPrefs();

  const stub = createDesktopPetStubTransport({
    capability: { supported: true, backend: "linux-xwayland" },
    mode: "fail",
    failReason: "already_running",
  });
  setDesktopPetTransport(stub.transport);

  try {
    connectDesktopPet();
    await flushMicrotasks();
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks(20);

    expect(stub.showCalls.length).toBe(1);
    expect(petAvailability()).toEqual({
      status: "unavailable",
      reason: "already_running",
    });
    expect(petStatusSummary(petAvailability(), petCapability())).toContain("另一个 DeepBot 实例");
    expect(stub.hideOnCloseValues.at(-1) ?? false).toBe(false);

    // Subsequent unrelated preference refreshes must not retry creating a duplicate pet.
    setPreference("desktopPetTargetBotId", "xiaobo");
    await flushMicrotasks(20);
    expect(stub.showCalls.length).toBe(1);
  } finally {
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetPrefs();
  }
});

test("buildPetBotOptions deduplicates duplicate bot IDs preferring the active writable entry", () => {
  const options = buildPetBotOptions(
    [
      {
        id: "hailan",
        name: "海蓝（旧副本）",
        color: "#9A9A9A",
        shape: "jelly",
        pinned: true,
        pinnedAt: 1,
        readOnlyReason: "所属电脑当前离线",
      },
      {
        id: "hailan",
        name: "海蓝",
        color: "#2183F2",
        shape: "drop",
        createdAt: 20,
      },
      {
        id: "xiaocai",
        name: "小菜",
        color: "#1DB863",
        shape: "flower",
        createdAt: 10,
      },
    ],
    () => false,
  );

  expect(options.map((o) => o.id)).toEqual(["hailan", "xiaocai"]);
  expect(options[0]?.color).toBe("#2183F2");
  expect(options[0]?.avatar).toEqual({
    shape: "droplet",
    expression: "natural",
    material: "flat",
    view: "auto",
  });
  expect(options[0]?.disabledReason).toBeUndefined();
});

test("startDesktopPetEventLoop keeps delivering target_bot_selected and voice_hold_start after a handler error", async () => {
  resetDesktopPetTransport();
  const stub = createDesktopPetStubTransport();
  setDesktopPetTransport(stub.transport);

  const received: string[] = [];
  const stop = startDesktopPetEventLoop((event) => {
    received.push(event.type);
    if (event.type === "pet_hover_changed") {
      throw new Error("simulated handler failure");
    }
  });

  try {
    stub.emitEvent({ type: "pet_hover_changed", hovered: true });
    stub.emitEvent({ type: "target_bot_selected", botId: "xiaobo" });
    stub.emitEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flushMicrotasks(12);

    expect(received).toEqual([
      "pet_hover_changed",
      "target_bot_selected",
      "voice_hold_start",
    ]);
  } finally {
    stop();
    resetDesktopPetTransport();
  }
});
