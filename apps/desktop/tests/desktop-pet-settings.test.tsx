import { expect, open, test } from "nsh/test";
import { defaultSettings, emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Snapshot } from "../../../packages/agent/src/protocol";
import { defaultVoiceConfig, summarizeVoiceConfig } from "../../shared/voice-config";
import { setAgentTransport } from "../ui/services/agent";
import {
  createDesktopPetStubTransport,
  resetDesktopPetTransport,
  setDesktopPetTransport,
} from "../ui/services/desktop-pet";
import {
  DesktopNotificationController,
  deliverRoutedNotification,
  evaluateNotificationPolicy,
  routeNotification,
  type NotificationEvent,
} from "../ui/state/desktop-notifications";
import {
  connectDesktopPet,
  deliverPetNotification,
  handleDesktopPetWindowEvent,
  isDesktopFullscreenActive,
  pauseDesktopPetTemporarily,
  petAvailability,
  petStatusSummary,
  refreshDesktopPetCapability,
  resetDesktopPetState,
  resolveDesiredPetAvailability,
  resumeDesktopPet,
  shouldWatchDesktopFullscreen,
} from "../ui/state/desktop-pet";
import { resetDesktopVoiceStateForTests } from "../ui/state/desktop-voice";
import {
  FOCUS_DND_ALWAYS,
  clearFocusDnd,
  focusDndPreset,
  focusDndUntilForPreset,
  formatFocusDndRemaining,
  isFocusDndActive,
  preferences,
  setFocusDndPreset,
  setPreference,
} from "../ui/state/preferences";
import { connectAgent } from "../ui/state/runtime";
import { clearComposerReturnToHidden, closeModal } from "../ui/state/ui";

async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function resetAllState() {
  resetDesktopPetState();
  resetDesktopVoiceStateForTests();
  resetDesktopPetTransport();
  setPreference("desktopNotifications", true);
  setPreference("desktopNotificationsOnlyWhenInactive", false);
  setPreference("mutedNotificationBotIds", []);
  setPreference("desktopPetEnabled", false);
  setPreference("desktopPetHideOnFullscreen", true);
  setPreference("desktopPetVoiceAutoSend", true);
  setPreference("desktopPetIdleActionsEnabled", true);
  setPreference("desktopPetTargetBotId", "");
  setPreference("desktopPetPosition", null);
  setPreference("focusDndUntil", null);
  clearComposerReturnToHidden();
  closeModal();
}

function makeBotSnapshot(): Snapshot {
  const base = emptySnapshot();
  return {
    ...base,
    settings: defaultSettings(),
    voiceConfig: summarizeVoiceConfig(defaultVoiceConfig()),
    bots: [
      {
        id: "xiaocai",
        name: "小菜",
        threadId: "dm:xiaocai",
        color: "#9EC5A7",
        shape: "round",
        instructions: "协助",
        modelConfigId: "default",
        folders: [],
        workspace: "/tmp/w1",
        pinned: true,
        pinnedAt: 1,
        createdAt: 1,
        lastReplyAt: 10,
      },
      {
        id: "xiaobo",
        name: "小波",
        threadId: "dm:xiaobo",
        color: "#6A2CF0",
        shape: "jelly",
        instructions: "开发",
        modelConfigId: "default",
        folders: [],
        workspace: "/tmp/w2",
        pinned: false,
        createdAt: 2,
        lastReplyAt: 20,
      },
    ],
    threads: [
      { id: "dm:xiaocai", kind: "dm", members: [{ kind: "bot", id: "xiaocai" }], conversationId: "dm:xiaocai" },
      { id: "dm:xiaobo", kind: "dm", members: [{ kind: "bot", id: "xiaobo" }], conversationId: "dm:xiaobo" },
    ],
  };
}

function installStaticSnapshotAgent(snapshot: Snapshot) {
  let delivered = false;
  setAgentTransport({
    start: () => {},
    send: () => {},
    next: () => {
      if (!delivered) {
        delivered = true;
        return Promise.resolve(JSON.stringify({ type: "snapshot", seq: 1, snapshot }));
      }
      return new Promise(() => {});
    },
  });
}

function makeEvent(kind: NotificationEvent["kind"], id: string): NotificationEvent {
  return {
    id,
    kind,
    botId: "xiaobo",
    botName: "小波",
    botColor: "#6A2CF0",
    threadId: "dm:xiaobo",
    ...(kind === "approval" ? { attentionId: `att-${id}` } : {}),
    createdAt: 1_000,
    payload: {
      title: "小波",
      ...(kind === "approval" ? { subtitle: "需要审批" } : {}),
      body: kind === "approval" ? "请审批终端命令" : "收到一条新消息",
      botId: "xiaobo",
      tag: `${kind}:${id}`,
    },
  };
}

test("Focus DND helpers handle off, timed 30m/1h, indefinite (-1), and expired timestamps", () => {
  const now = 1_700_000_000_000;
  expect(isFocusDndActive(null, now)).toBe(false);
  expect(focusDndPreset(null, now)).toBe("off");
  expect(formatFocusDndRemaining(null, now)).toBe("");

  const until30 = focusDndUntilForPreset("30m", now);
  expect(until30).toBe(now + 30 * 60_000);
  expect(isFocusDndActive(until30, now)).toBe(true);
  expect(focusDndPreset(until30, now)).toBe("30m");
  expect(formatFocusDndRemaining(until30, now)).toBe("剩余约 30 分钟");
  expect(isFocusDndActive(until30, until30! + 1)).toBe(false);
  expect(focusDndPreset(until30, until30! + 1)).toBe("off");

  const until1h = focusDndUntilForPreset("1h", now);
  expect(until1h).toBe(now + 60 * 60_000);
  expect(focusDndPreset(until1h, now)).toBe("1h");
  expect(formatFocusDndRemaining(until1h, now)).toBe("剩余约 60 分钟");

  const always = focusDndUntilForPreset("always", now);
  expect(always).toBe(FOCUS_DND_ALWAYS);
  expect(isFocusDndActive(always, now + 999_999_999)).toBe(true);
  expect(focusDndPreset(always, now)).toBe("always");
  expect(formatFocusDndRemaining(always, now)).toBe("持续开启");
});

test("resolveDesiredPetAvailability & shouldWatchDesktopFullscreen obey the full DND/fullscreen/manual-hide matrix", () => {
  const supported = { supported: true as const, backend: "linux-xwayland" as const };
  const unsupported = { supported: false as const, reason: "wayland_without_xwayland" as const };

  expect(
    resolveDesiredPetAvailability({
      enabled: false,
      capability: supported,
      focusDndActive: false,
      hideOnFullscreen: true,
      fullscreenActive: true,
      manualHide: { active: false },
    }),
  ).toEqual({ status: "disabled" });
  expect(
    shouldWatchDesktopFullscreen({
      enabled: false,
      hideOnFullscreen: true,
      capabilitySupported: true,
      hasRuntimeFailure: false,
      focusDndActive: false,
      manualHideActive: false,
    }),
  ).toBe(false);

  expect(
    resolveDesiredPetAvailability({
      enabled: true,
      capability: unsupported,
      focusDndActive: false,
      hideOnFullscreen: true,
      fullscreenActive: false,
      manualHide: { active: false },
    }),
  ).toEqual({ status: "unavailable", reason: "wayland_without_xwayland" });

  expect(
    resolveDesiredPetAvailability({
      enabled: true,
      capability: supported,
      focusDndActive: true,
      focusDndUntil: FOCUS_DND_ALWAYS,
      hideOnFullscreen: true,
      fullscreenActive: false,
      manualHide: { active: false },
    }),
  ).toEqual({ status: "paused", reason: "focus_dnd" });
  expect(
    shouldWatchDesktopFullscreen({
      enabled: true,
      hideOnFullscreen: true,
      capabilitySupported: true,
      hasRuntimeFailure: false,
      focusDndActive: true,
      manualHideActive: false,
    }),
  ).toBe(false);

  expect(
    resolveDesiredPetAvailability({
      enabled: true,
      capability: supported,
      focusDndActive: true,
      focusDndUntil: FOCUS_DND_ALWAYS,
      hideOnFullscreen: false,
      fullscreenActive: false,
      manualHide: { active: false },
    }),
  ).toEqual({ status: "active", backend: "linux-xwayland" });

  expect(
    resolveDesiredPetAvailability({
      enabled: true,
      capability: supported,
      focusDndActive: false,
      hideOnFullscreen: true,
      fullscreenActive: true,
      manualHide: { active: false },
    }),
  ).toEqual({ status: "paused", reason: "fullscreen" });
  expect(
    shouldWatchDesktopFullscreen({
      enabled: true,
      hideOnFullscreen: true,
      capabilitySupported: true,
      hasRuntimeFailure: false,
      focusDndActive: false,
      manualHideActive: false,
    }),
  ).toBe(true);

  expect(
    resolveDesiredPetAvailability({
      enabled: true,
      capability: supported,
      focusDndActive: false,
      hideOnFullscreen: false,
      fullscreenActive: true,
      manualHide: { active: false },
    }),
  ).toEqual({ status: "active", backend: "linux-xwayland" });
  expect(
    shouldWatchDesktopFullscreen({
      enabled: true,
      hideOnFullscreen: false,
      capabilitySupported: true,
      hasRuntimeFailure: false,
      focusDndActive: false,
      manualHideActive: false,
    }),
  ).toBe(false);

  expect(
    resolveDesiredPetAvailability({
      enabled: true,
      capability: supported,
      focusDndActive: false,
      hideOnFullscreen: true,
      fullscreenActive: false,
      manualHide: { active: true, until: 123_456 },
    }),
  ).toEqual({ status: "paused", reason: "manual_hide", until: 123_456 });
});

test("fullscreen exit while the watcher is off does not strand the pet after Focus DND or a settings change", async () => {
  resetAllState();
  const stub = createDesktopPetStubTransport();
  setDesktopPetTransport(stub.transport);
  try {
    connectDesktopPet();
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks();
    for (const pauseWith of ["focus", "setting"]) {
      handleDesktopPetWindowEvent({ type: "fullscreen_changed", active: true });
      await flushMicrotasks();
      expect(petAvailability()).toEqual({ status: "paused", reason: "fullscreen" });

      if (pauseWith === "focus") setFocusDndPreset("always");
      else setPreference("desktopPetHideOnFullscreen", false);
      await flushMicrotasks();
      expect(stub.fullscreenWatchValues.at(-1)).toBe(false);
      // A pending event from the stopped watcher must not persist past a restart.
      handleDesktopPetWindowEvent({ type: "fullscreen_changed", active: true });
      expect(isDesktopFullscreenActive()).toBe(false);

      // GTK reports changes only. It sends no exit event while stopped or when restarting outside fullscreen.
      if (pauseWith === "focus") clearFocusDnd();
      else setPreference("desktopPetHideOnFullscreen", true);
      await flushMicrotasks();
      expect(stub.fullscreenWatchValues.at(-1)).toBe(true);
      expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
      expect(stub.hideOnCloseValues.at(-1)).toBe(true);
    }
    expect(stub.focusCalls).toBe(0);
  } finally {
    resetAllState();
  }
});

test("late notification failure respects Focus DND and cannot trip a replacement pet's circuit breaker", async () => {
  resetAllState();
  const stub = createDesktopPetStubTransport();
  setDesktopPetTransport(stub.transport);
  try {
    connectDesktopPet();
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks();
    const sent: string[] = [];
    let release!: () => void;
    const oldWindow = new Promise<void>((resolve) => { release = resolve; });
    const deliver = (kind: NotificationEvent["kind"]) => {
      const event = makeEvent(kind, kind);
      return deliverRoutedNotification(
        { event, route: routeNotification(event, petAvailability()) },
        {
          sendPet: async () => {
            await oldWindow;
            return { delivered: false, reason: "window_not_open" };
          },
          sendSystem: async () => {
            sent.push(kind);
            return { delivered: true, backend: "test" };
          },
        },
      );
    };
    // Both operations await the old window. The replacement uses the same backend.
    const message = deliver("message");
    const approval = deliver("approval");
    setPreference("desktopPetEnabled", false);
    setPreference("desktopPetEnabled", true);
    await flushMicrotasks(20);
    expect(stub.showCalls.length).toBe(2);
    release();
    await Promise.all([message, approval]);
    await flushMicrotasks(20);
    expect(petAvailability().status).toBe("active");
    expect(sent).toEqual(["approval", "message"]);

    const pending = deliver("message");
    setFocusDndPreset("always");
    const result = await pending;
    expect(result.fellBackToSystem).toBe(false);
    expect(sent).toEqual(["approval", "message"]);
    expect(petAvailability()).toEqual({ status: "paused", reason: "focus_dnd" });
  } finally {
    resetAllState();
  }
});

test("fullscreen auto-hide, manual temporary hide, Focus DND, and notification routing/fallback stay consistent", async () => {
  resetAllState();
  const stub = createDesktopPetStubTransport({ capability: { supported: true, backend: "linux-xwayland" } });
  setDesktopPetTransport(stub.transport);
  installStaticSnapshotAgent(makeBotSnapshot());
  connectAgent();
  connectDesktopPet();
  await refreshDesktopPetCapability();
  await flushMicrotasks();

  // 1. Enable desktop pet -> immediately active, hide-on-close & fullscreen watch ON.
  setPreference("desktopPetEnabled", true);
  await flushMicrotasks();

  expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
  expect(stub.showCalls.length).toBe(1);
  expect(stub.fullscreenWatchValues.at(-1)).toBe(true);
  expect(stub.hideOnCloseValues.at(-1)).toBe(true);

  // 2. Active pet: regular message -> pet only; approval -> dual dispatch (pet + OS).
  const systemSent: string[] = [];
  const regularOutcome = await deliverRoutedNotification(
    { event: makeEvent("message", "m1"), route: routeNotification({ kind: "message" }, petAvailability()) },
    {
      getAvailability: () => petAvailability(),
      sendPet: deliverPetNotification,
      sendSystem: async (payload) => {
        systemSent.push(payload.body);
        return { delivered: true, backend: "stub" };
      },
    },
  );
  expect(regularOutcome.petDelivered).toBe(true);
  expect(regularOutcome.systemDelivered).toBe(false);

  const approvalOutcome = await deliverRoutedNotification(
    { event: makeEvent("approval", "a1"), route: routeNotification({ kind: "approval" }, petAvailability()) },
    {
      getAvailability: () => petAvailability(),
      sendPet: deliverPetNotification,
      sendSystem: async (payload) => {
        systemSent.push(payload.body);
        return { delivered: true, backend: "stub" };
      },
    },
  );
  expect(approvalOutcome.petDelivered).toBe(true);
  expect(approvalOutcome.systemDelivered).toBe(true);
  expect(systemSent).toEqual(["请审批终端命令"]);

  // 3. Fullscreen enters -> paused(fullscreen), window hidden, fullscreen watch stays ON, notifications fall back to OS.
  handleDesktopPetWindowEvent({ type: "fullscreen_changed", active: true });
  await flushMicrotasks();
  expect(petAvailability()).toEqual({ status: "paused", reason: "fullscreen" });
  expect(stub.hideCalls).toBe(1);
  expect(stub.fullscreenWatchValues.at(-1)).toBe(true);
  expect(petStatusSummary(petAvailability())).toContain("全屏自动隐藏");

  const fsOutcome = await deliverRoutedNotification(
    { event: makeEvent("message", "m2"), route: routeNotification({ kind: "message" }, petAvailability()) },
    {
      getAvailability: () => petAvailability(),
      sendPet: deliverPetNotification,
      sendSystem: async (payload) => {
        systemSent.push(payload.body);
        return { delivered: true, backend: "stub" };
      },
    },
  );
  expect(fsOutcome.petAttempted).toBe(false);
  expect(fsOutcome.systemDelivered).toBe(true);

  // Fullscreen exits -> pet auto-restores.
  handleDesktopPetWindowEvent({ type: "fullscreen_changed", active: false });
  await flushMicrotasks();
  expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
  expect(stub.showCalls.length).toBe(2);

  // 4. Right-click temporary hide ("pause_30m" / "pause_manual") -> paused(manual_hide), watch pauses, resume restores.
  handleDesktopPetWindowEvent({ type: "context_action", action: "pause_30m" });
  await flushMicrotasks();
  expect(petAvailability().status).toBe("paused");
  expect(stub.hideCalls).toBe(2);
  expect(stub.fullscreenWatchValues.at(-1)).toBe(false);
  expect(petStatusSummary(petAvailability())).toContain("已临时隐藏");
  resumeDesktopPet();
  await flushMicrotasks();
  expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
  expect(stub.showCalls.length).toBe(3);

  // 5. Focus DND + hideOnFullscreen=true -> paused(focus_dnd), silences both pet and OS notifications.
  setFocusDndPreset("always");
  await flushMicrotasks();
  expect(petAvailability()).toEqual({ status: "paused", reason: "focus_dnd" });
  expect(stub.hideCalls).toBe(3);
  expect(
    evaluateNotificationPolicy(
      { kind: "approval", botId: "xiaobo" },
      { lifecycle: "background", currentBotId: "xiaocai", modalCoversChat: false },
      { enabled: true, onlyWhenInactive: false, focusDnd: isFocusDndActive(preferences().focusDndUntil) },
      undefined,
      Date.now(),
    ),
  ).toEqual({ notify: false, reason: "focus_dnd" });
  expect(routeNotification({ kind: "approval" }, petAvailability())).toEqual({
    pet: false,
    system: false,
    fallbackToSystemOnPetFailure: false,
  });

  // 6. Disabling hideOnFullscreen while Focus DND is active shows pet in DND mood (still silent).
  setPreference("desktopPetHideOnFullscreen", false);
  await flushMicrotasks();
  expect(petAvailability()).toEqual({ status: "active", backend: "linux-xwayland" });
  expect(stub.showCalls.at(-1)?.state.dnd).toBe(true);
  expect(stub.showCalls.at(-1)?.state.mood).toBe("dnd");

  // Ending Focus DND + disabling pet cleans up fullscreen watch and falls back to OS notifications.
  clearFocusDnd();
  pauseDesktopPetTemporarily(60_000);
  await flushMicrotasks();
  expect(petAvailability().status).toBe("paused");
  setPreference("desktopPetEnabled", false);
  await flushMicrotasks();
  expect(petAvailability()).toEqual({ status: "disabled" });
  expect(stub.fullscreenWatchValues.at(-1)).toBe(false);
  expect(stub.hideOnCloseValues.at(-1)).toBe(false);

  const ctrl = new DesktopNotificationController();
  const prevSnap = makeBotSnapshot();
  ctrl.planTransition(
    { kind: "snapshot", previous: prevSnap, next: prevSnap, isInitial: true, isReconnect: false },
    { lifecycle: "background", currentBotId: "xiaocai", modalCoversChat: false },
    { enabled: true, onlyWhenInactive: false },
    petAvailability(),
    1_000,
  );
  const nextSnap: Snapshot = {
    ...prevSnap,
    messages: [
      {
        id: "m-fallback",
        threadId: "dm:xiaobo",
        author: { kind: "bot", id: "xiaobo" },
        kind: "text",
        text: "退回系统通知测试",
        createdAt: 2_000,
        requestId: "req-fallback",
      },
    ],
  };
  const planned = ctrl.planTransition(
    { kind: "thread.delta", previous: prevSnap, next: nextSnap, messages: nextSnap.messages, attentions: [] },
    { lifecycle: "background", currentBotId: "xiaocai", modalCoversChat: false },
    { enabled: true, onlyWhenInactive: false },
    petAvailability(),
    2_000,
  );
  expect(planned.length).toBe(1);
  expect(planned[0]!.route).toEqual({ pet: false, system: true, fallbackToSystemOnPetFailure: false });

  resetAllState();
});

test("General Settings toggles pet, Focus DND, fullscreen hide, and sidebar paused-pet restore pill end-to-end", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: { params: { petStub: true } },
  });

  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-pet-enabled");
  await app.waitFor("id:settings-pet-hide-fullscreen");
  await app.waitFor("id:settings-pet-voice-auto-send");
  await app.waitFor("id:settings-pet-idle-actions");
  expect(app.enabled("id:settings-pet-enabled")).toBe(true);

  // Turn desktop pet ON -> immediately activates and shows reset position button.
  await app.press("id:settings-pet-enabled");
  await app.waitFor("id:settings-pet-reset-position");

  const statsAfterEnable = JSON.parse(app.storage()["fixture:pet-stats"] ?? "{}") as {
    shows?: number;
    fullscreenWatch?: boolean[];
    hideOnClose?: boolean[];
  };
  expect(statsAfterEnable.shows).toBe(1);
  expect(statsAfterEnable.fullscreenWatch?.at(-1)).toBe(true);
  expect(statsAfterEnable.hideOnClose?.at(-1)).toBe(true);

  // Close settings, trigger manual temporary hide via pet context action -> sidebar restore pill appears.
  await app.press("label:关闭设置");
  await app.waitFor("id:settings", { state: "gone" });
  await app.host.send("pet-event", { type: "context_action", action: "pause_manual" });
  await app.waitFor("id:sidebar-pet-paused-pill");

  // Click sidebar restore pill -> pill disappears and pet re-shows.
  await app.press("id:sidebar-pet-paused-pill");
  await app.waitFor("id:sidebar-pet-paused-pill", { state: "gone" });
  await app.waitUntil(() => {
    const stats = JSON.parse(app.storage()["fixture:pet-stats"] ?? "{}") as { shows?: number; hides?: number };
    return stats.hides === 1 && stats.shows === 2;
  }, { timeout: 5000 });

  // Trigger fullscreen_changed -> paused pill appears; exit fullscreen -> auto-restores.
  await app.host.send("pet-event", { type: "fullscreen_changed", active: true });
  await app.waitFor("id:sidebar-pet-paused-pill");
  await app.host.send("pet-event", { type: "fullscreen_changed", active: false });
  await app.waitFor("id:sidebar-pet-paused-pill", { state: "gone" });
});

test("VoiceSettings switches MiMo/Bailian/DeepSeek, tests connection, saves key without leaking into preferences", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
  });

  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-voice-status");
  await app.waitFor("id:settings-voice-api-key");

  // Degraded host disables pet switch while voice recognition config remains usable.
  expect(app.enabled("id:settings-pet-enabled")).toBe(false);

  // DeepSeek hides model & language controls; Bailian and MiMo display them.
  await app.press("id:settings-voice-provider-deepseek");
  await app.waitFor("id:settings-voice-model", { state: "gone" });
  await app.waitFor("id:settings-voice-lang-auto", { state: "gone" });

  await app.press("id:settings-voice-provider-aliyun");
  await app.waitFor("id:settings-voice-model");
  expect(app.value("id:settings-voice-model")).toBe("qwen3-asr-flash");

  await app.press("id:settings-voice-provider-xiaomi");
  await app.waitFor("id:settings-voice-model");
  expect(app.value("id:settings-voice-model")).toBe("mimo-v2.5-asr");

  // Saving without key fails locally with feedback.
  await app.press("id:settings-voice-save");
  await app.waitFor("id:settings-voice-feedback");
  expect(app.texts().some((t) => t.includes("API Key"))).toBe(true);

  // Type secret key, test connection, then save.
  const secretKey = "sk-mimo-secret-no-leak";
  await app.type("id:settings-voice-api-key", secretKey);
  await app.press("id:settings-voice-lang-zh");
  await app.press("id:settings-voice-test");
  await app.waitFor("id:settings-voice-feedback");
  expect(app.texts().some((t) => t.includes("连接成功"))).toBe(true);

  await app.press("id:settings-voice-save");
  await app.waitFor("text:当前服务：小米 MiMo · 已配置密钥");
  expect(app.value("id:settings-voice-api-key")).toBe("");

  // Secret key must NEVER be stored in local preferences JSON.
  const savedPrefs = app.storage()["preferences"] ?? "";
  expect(savedPrefs.includes(secretKey)).toBe(false);

  // Re-saving with empty API key preserves existing key by omitting apiKey in command draft.
  await app.press("id:settings-voice-lang-en");
  await app.press("id:settings-voice-save");
  await app.waitUntil(() => {
    const cmds = JSON.parse(app.storage()["commands"] ?? "[]") as Array<{ type: string }>;
    return cmds.filter((c) => c.type === "voice.config.save").length === 2;
  }, { timeout: 5000 });
  const commands = JSON.parse(app.storage()["commands"] ?? "[]") as Array<{
    type: string;
    config?: { language?: string; providers?: { xiaomi?: { apiKey?: string } } };
  }>;
  const voiceSaves = commands.filter((c) => c.type === "voice.config.save");
  expect(voiceSaves.length).toBe(2);
  expect(voiceSaves[0]?.config?.providers?.xiaomi?.apiKey).toBe(secretKey);
  expect(voiceSaves[1]?.config?.providers?.xiaomi?.apiKey).toBeUndefined();
  expect(voiceSaves[1]?.config?.language).toBe("en");
});

test("VoiceSettings local tab auto-discovers Voice Space model, runs offline test, and saves local config", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: { params: { localVoiceMode: "discovered" } },
  });

  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-voice-provider-local");
  await app.press("id:settings-voice-provider-local");

  await app.waitFor("id:settings-voice-local-panel");
  await app.waitFor("id:settings-voice-local-candidate-0");
  await app.waitFor("id:settings-voice-local-validation");

  // Cloud-only inputs are hidden on the local tab.
  await app.waitFor("id:settings-voice-api-key", { state: "gone" });
  await app.waitFor("id:settings-voice-endpoint", { state: "gone" });

  const discoveredPath = "/home/user/.local/share/com.voicespace.desktop/models/SenseVoiceSmall-Q8_0.gguf";
  expect(app.value("id:settings-voice-local-path")).toBe(discoveredPath);
  expect(app.texts().some((t) => t.includes("已就绪：SenseVoice Small"))).toBe(true);

  // Offline model test succeeds without touching cloud voice.config.test.
  await app.press("id:settings-voice-test");
  await app.waitFor("id:settings-voice-feedback");
  expect(app.texts().some((t) => t.includes("离线识别测试通过"))).toBe(true);

  await app.press("id:settings-voice-save");
  await app.waitFor("text:当前服务：本地模型 · SenseVoiceSmall-Q8_0.gguf（离线）");

  const commands = JSON.parse(app.storage()["commands"] ?? "[]") as Array<{
    type: string;
    config?: { provider?: string; local?: { modelPath?: string } };
  }>;
  expect(commands.filter((c) => c.type === "voice.config.test").length).toBe(0);
  const saves = commands.filter((c) => c.type === "voice.config.save");
  expect(saves.length).toBe(1);
  expect(saves[0]?.config?.provider).toBe("local");
  expect(saves[0]?.config?.local?.modelPath).toBe(discoveredPath);
});

test("VoiceSettings local tab handles empty scan, manual path picker, and invalid path/format errors", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: {
      params: {
        localVoiceMode: "empty",
        pickedFile: "/opt/models/custom-sensevoice.gguf",
      },
    },
  });

  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-voice-provider-local");
  await app.press("id:settings-voice-provider-local");

  await app.waitFor("id:settings-voice-local-empty");
  expect(app.texts().some((t) => t.includes("未在默认位置扫描到 Voice Space 本地模型"))).toBe(true);

  // Saving with empty path shows clear validation error and does not emit save command.
  await app.press("id:settings-voice-save");
  await app.waitFor("id:settings-voice-local-validation");
  expect(app.texts().some((t) => t.includes("选择或填写本地语音模型路径"))).toBe(true);

  // Missing path error branch.
  await app.type("id:settings-voice-local-path", "/tmp/missing-model.gguf");
  await app.press("id:settings-voice-local-validate");
  await app.waitFor("id:settings-voice-local-validation");
  expect(app.texts().some((t) => t.includes("本地模型路径不存在"))).toBe(true);

  // Unsupported format error branch.
  await app.clear("id:settings-voice-local-path");
  await app.type("id:settings-voice-local-path", "/tmp/badformat.bin");
  await app.press("id:settings-voice-save");
  await app.waitFor("id:settings-voice-local-validation");
  expect(app.texts().some((t) => t.includes("不支持的模型格式"))).toBe(true);

  const commandsBeforePick = JSON.parse(app.storage()["commands"] ?? "[]") as Array<{ type: string }>;
  expect(commandsBeforePick.filter((c) => c.type === "voice.config.save").length).toBe(0);

  // Pick a valid manual GGUF file via native file picker -> validates and saves cleanly.
  await app.press("id:settings-voice-local-pick-file");
  await app.waitUntil(() => app.value("id:settings-voice-local-path") === "/opt/models/custom-sensevoice.gguf", {
    timeout: 5000,
  });
  await app.waitFor("id:settings-voice-local-validation");
  expect(app.texts().some((t) => t.includes("已就绪"))).toBe(true);

  await app.press("id:settings-voice-save");
  await app.waitFor("text:当前服务：本地模型 · custom-sensevoice.gguf（离线）");
});
