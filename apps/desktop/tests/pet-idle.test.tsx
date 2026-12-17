import { expect, open, test } from "nsh/test";
import { defaultSettings, emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Snapshot } from "../../../packages/agent/src/protocol";
import { defaultVoiceConfig, summarizeVoiceConfig } from "../../shared/voice-config";
import { setAgentTransport } from "../ui/services/agent";
import {
  createDesktopPetStubTransport,
  createNativeDesktopPetTransport,
  resetDesktopPetTransport,
  setDesktopPetTransport,
  type PetIdleAction,
} from "../ui/services/desktop-pet";
import type { DesktopPetModule } from "deepbot/native";
import {
  configurePetIdleSchedule,
  connectDesktopPet,
  currentPetIdleAction,
  deliverPetNotification,
  handleDesktopPetWindowEvent,
  refreshDesktopPetCapability,
  resetDesktopPetState,
} from "../ui/state/desktop-pet";
import {
  DEFAULT_PET_IDLE_TIMINGS,
  PET_IDLE_ACTIONS,
  PetIdleController,
  isPetLateNight,
  type PetIdleSyncInputs,
} from "../ui/state/pet-idle";
import { preferences, setPreference } from "../ui/state/preferences";
import { connectAgent } from "../ui/state/runtime";
import { resetDesktopVoiceStateForTests } from "../ui/state/desktop-voice";

async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeBaseInputs(overrides: Partial<PetIdleSyncInputs> = {}): PetIdleSyncInputs {
  return {
    petActive: true,
    windowVisible: true,
    enabled: true,
    mood: "idle",
    hasBubbles: false,
    hasOverlayOpen: false,
    hasRunningTask: false,
    voiceActive: false,
    ...overrides,
  };
}

function makeBotSnapshot(withRunningWork = false): Snapshot {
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
        color: "#E8A65D",
        shape: "flower",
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
    ...(withRunningWork
      ? {
          works: [
            {
              id: "w-run",
              ownerBotId: "xiaocai",
              threadId: "dm:xiaocai",
              title: "后台巡检",
              goal: "后台巡检",
              criteria: ["完成"],
              scope: "/tmp",
              state: "open" as const,
              phase: "running" as const,
              revision: 1,
              artifactIds: [],
              progress: "执行中",
              createdAt: 1,
              updatedAt: 1,
              reviewAttempts: 0,
              sourceMessageIds: [],
              cwd: "/tmp",
            },
          ],
        }
      : {}),
  };
}

function installMutableSnapshotAgent(initial: Snapshot) {
  const queue: string[] = [JSON.stringify({ type: "snapshot", seq: 1, snapshot: initial })];
  let seq = 1;
  let wake: ((line: string) => void) | null = null;
  setAgentTransport({
    start: () => {},
    send: () => {},
    next: () => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise<string>((resolve) => {
        wake = resolve;
      });
    },
  });
  return {
    pushSnapshot(next: Snapshot) {
      const line = JSON.stringify({ type: "snapshot", seq: ++seq, snapshot: next });
      if (wake) {
        const fn = wake;
        wake = null;
        fn(line);
      } else {
        queue.push(line);
      }
    },
  };
}

function resetAll() {
  resetDesktopPetState();
  resetDesktopVoiceStateForTests();
  resetDesktopPetTransport();
  setPreference("desktopNotifications", true);
  setPreference("desktopPetEnabled", false);
  setPreference("desktopPetHideOnFullscreen", true);
  setPreference("desktopPetVoiceAutoSend", true);
  setPreference("desktopPetIdleActionsEnabled", true);
  setPreference("desktopPetTargetBotId", "");
  setPreference("desktopPetPosition", null);
  setPreference("focusDndUntil", null);
}

test("idle action catalog keeps only listening and sleeping with 2m/15m defaults and 23:00-07:00 late-night window", () => {
  expect(PET_IDLE_ACTIONS).toEqual(["listening", "sleeping"]);
  expect(DEFAULT_PET_IDLE_TIMINGS).toEqual({
    listeningAfterMs: 2 * 60_000,
    sleepingAfterMs: 15 * 60_000,
  });

  expect(isPetLateNight(22, 59)).toBe(false);
  expect(isPetLateNight(23, 0)).toBe(true);
  expect(isPetLateNight(23, 45)).toBe(true);
  expect(isPetLateNight(0, 0)).toBe(true);
  expect(isPetLateNight(3, 20)).toBe(true);
  expect(isPetLateNight(6, 59)).toBe(true);
  expect(isPetLateNight(7, 0)).toBe(false);
  expect(isPetLateNight(12, 15)).toBe(false);
});

test("PetIdleController enforces 2m standby -> listening -> 15m sleeping, and direct late-night sleeping", () => {
  let hour = 14;
  let minute = 0;
  const ctrl = new PetIdleController({
    localClock: () => ({ hour, minute }),
  });

  const t0 = 1_000_000;
  // Tier 1: Under 2 minutes remains calm standby (classic blink / eye-tracking).
  expect(ctrl.sync(makeBaseInputs(), t0)).toBe(false);
  expect(ctrl.currentStage()).toBe("standby");
  expect(ctrl.currentAction()).toBeNull();
  expect(ctrl.nextTickAt()).toBe(t0 + 2 * 60_000);

  expect(ctrl.tick(t0 + 119_999)).toBe(false);
  expect(ctrl.currentStage()).toBe("standby");
  expect(ctrl.currentAction()).toBeNull();

  // Tier 2: Crossing 2 minutes during daytime enters listening.
  const tListen = t0 + 2 * 60_000;
  expect(ctrl.tick(tListen)).toBe(true);
  expect(ctrl.currentStage()).toBe("listening");
  expect(ctrl.currentAction()).toBe("listening");

  // Still listening at 14m59s during daytime.
  expect(ctrl.tick(t0 + 15 * 60_000 - 1)).toBe(false);
  expect(ctrl.currentAction()).toBe("listening");

  // Tier 3: Crossing 15 minutes transitions automatically into sleeping with no further wakeups.
  const tSleep = t0 + 15 * 60_000;
  expect(ctrl.tick(tSleep)).toBe(true);
  expect(ctrl.currentStage()).toBe("sleeping");
  expect(ctrl.currentAction()).toBe("sleeping");
  expect(ctrl.nextTickAt()).toBeNull();

  // Interrupting immediately wakes to standby and restarts the 2-minute standby window.
  const tResume = tSleep + 5_000;
  expect(ctrl.interrupt(tResume)).toBe(true);
  expect(ctrl.currentStage()).toBe("standby");
  expect(ctrl.currentAction()).toBeNull();
  expect(ctrl.nextTickAt()).toBe(tResume + 2 * 60_000);

  // Late night (23:00-07:00): after 2-minute standby, pet goes directly to sleeping.
  hour = 23;
  minute = 0;
  expect(ctrl.tick(tResume + 2 * 60_000)).toBe(true);
  expect(ctrl.currentStage()).toBe("sleeping");
  expect(ctrl.currentAction()).toBe("sleeping");

  // Morning boundary (07:00) while still under 15m transitions from late-night sleep to listening.
  hour = 7;
  minute = 0;
  expect(ctrl.tick(tResume + 3 * 60_000)).toBe(true);
  expect(ctrl.currentStage()).toBe("listening");
  expect(ctrl.currentAction()).toBe("listening");

  // Crossing 23:00 while listening transitions directly into sleeping before 15m.
  hour = 23;
  minute = 0;
  expect(ctrl.tick(tResume + 4 * 60_000)).toBe(true);
  expect(ctrl.currentStage()).toBe("sleeping");
  expect(ctrl.currentAction()).toBe("sleeping");
});

test("PetIdleController immediately blocks on toggle off, bubbles, running tasks, voice, overlay, DND, or invisible/locked window", () => {
  const t0 = 500_000;
  const blockers: Array<[string, Partial<PetIdleSyncInputs>]> = [
    ["setting disabled", { enabled: false }],
    ["window invisible / locked", { windowVisible: false }],
    ["pet paused / inactive", { petActive: false }],
    ["notification bubble", { hasBubbles: true }],
    ["running task", { hasRunningTask: true }],
    ["working mood", { mood: "working" }],
    ["dnd mood", { mood: "dnd" }],
    ["recording voice", { voiceActive: true, mood: "recording" }],
    ["overlay panel open", { hasOverlayOpen: true }],
  ];

  for (const [, override] of blockers) {
    const c = new PetIdleController({
      localClock: () => ({ hour: 10, minute: 0 }),
    });
    c.sync(makeBaseInputs(), t0);
    c.tick(t0 + DEFAULT_PET_IDLE_TIMINGS.listeningAfterMs);
    expect(c.currentAction()).toBe("listening");

    const changed = c.sync(makeBaseInputs(override), t0 + DEFAULT_PET_IDLE_TIMINGS.listeningAfterMs + 10_000);
    expect(changed).toBe(true);
    expect(c.currentAction()).toBeNull();
    expect(c.currentStage()).toBe("blocked");
    expect(c.nextTickAt()).toBeNull();
  }
});

test("desktop-pet integration wires listening/sleeping progression, instant interruption, toggle off, and native bridge", async () => {
  resetAll();
  const stub = createDesktopPetStubTransport({ capability: { supported: true, backend: "linux-xwayland" } });
  setDesktopPetTransport(stub.transport);
  const agent = installMutableSnapshotAgent(makeBotSnapshot(false));
  connectAgent();
  connectDesktopPet();
  await refreshDesktopPetCapability();

  let fakeHour = 14;
  configurePetIdleSchedule({
    timings: {
      listeningAfterMs: 30,
      sleepingAfterMs: 90,
    },
    localClock: () => ({ hour: fakeHour, minute: 0 }),
  });

  // Enable desktop pet (idle actions toggle defaults to true).
  expect(preferences().desktopPetIdleActionsEnabled).toBe(true);
  setPreference("desktopPetEnabled", true);
  await flushMicrotasks();
  expect(stub.showCalls.length).toBe(1);
  expect(stub.showCalls[0]?.state.idleAction).toBeUndefined();

  // Wait past 30ms listening threshold -> enters listening during daytime.
  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("listening");
  expect(stub.updateCalls.at(-1)?.idleAction).toBe("listening");

  // Wait past 90ms sleeping threshold -> progresses automatically to sleeping.
  await new Promise((r) => setTimeout(r, 60));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("sleeping");
  expect(stub.updateCalls.at(-1)?.idleAction).toBe("sleeping");

  // 1. Click / context-menu / drag / voice-hold events interrupt immediately.
  handleDesktopPetWindowEvent({ type: "pet_interacted", reason: "press" });
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  expect(stub.updateCalls.at(-1)?.idleAction).toBeUndefined();

  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("listening");

  handleDesktopPetWindowEvent({
    type: "position_changed",
    position: { monitorKey: "eDP-1", edge: "right", relX: 1, relY: 0.7, absX: 1200, absY: 500 },
  });
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();

  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("listening");

  handleDesktopPetWindowEvent({ type: "pet_interacted", reason: "context_menu" });
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();

  // 2. Notification bubble arrival interrupts immediately and shows the bubble cleanly.
  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("listening");

  await deliverPetNotification({
    id: "n-1",
    kind: "message",
    botId: "xiaobo",
    botName: "小波",
    botColor: "#6A2CF0",
    threadId: "dm:xiaobo",
    createdAt: Date.now(),
    payload: { title: "小波", body: "你好，来提醒你啦", botId: "xiaobo", tag: "m1" },
  });
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  expect(stub.updateCalls.at(-1)?.idleAction).toBeUndefined();
  expect(stub.updateCalls.at(-1)?.bubbles?.[0]?.id).toBe("n-1");
  handleDesktopPetWindowEvent({ type: "bubble_dismissed", bubbleId: "n-1" });
  await flushMicrotasks();

  // 3. Late night (23:30) goes straight to sleeping after standby; running task interrupts immediately.
  fakeHour = 23;
  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("sleeping");
  expect(stub.updateCalls.at(-1)?.idleAction).toBe("sleeping");

  agent.pushSnapshot(makeBotSnapshot(true));
  await flushMicrotasks(15);
  expect(currentPetIdleAction()).toBeNull();
  expect(stub.updateCalls.at(-1)?.mood).toBe("working");
  expect(stub.updateCalls.at(-1)?.idleAction).toBeUndefined();

  // Clear running task and re-enter sleeping.
  agent.pushSnapshot(makeBotSnapshot(false));
  await flushMicrotasks(15);
  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("sleeping");

  // 4. Native visibility / lock event pauses idle actions immediately.
  handleDesktopPetWindowEvent({ type: "pet_visibility_changed", visible: false });
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  handleDesktopPetWindowEvent({ type: "pet_visibility_changed", visible: true });
  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("sleeping");

  // 5. Turning OFF「空闲小动作」toggle stops active idle action immediately and prevents restarting.
  setPreference("desktopPetIdleActionsEnabled", false);
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  expect(stub.updateCalls.at(-1)?.idleAction).toBeUndefined();
  await new Promise((r) => setTimeout(r, 50));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();

  // 6. Native transport adapter serializes listening/sleeping & parses pet_interacted / pet_visibility_changed.
  const sentStates: Array<{ idleAction?: string | null }> = [];
  const rawEvents = [
    { kind: "pet_interacted", reason: "press" },
    { kind: "pet_visibility_changed", active: false },
    null,
  ];
  let idx = 0;
  const fakeNative: DesktopPetModule = {
    probe: async () => ({ supported: true, backend: "linux-xwayland" }),
    show: async (s) => {
      sentStates.push(s);
      return { ok: true };
    },
    hide: async () => ({ ok: true }),
    update: async (s) => {
      sentStates.push(s);
      return { ok: true };
    },
    resetPosition: async () => ({ monitorKey: "eDP-1", edge: "right", relX: 1, relY: 0.8, absX: 1200, absY: 600 }),
    setHideOnClose: async () => {},
    setFullscreenWatch: async () => {},
    focusMainWindow: async () => {},
    hideMainWindow: async () => {},
    quitApp: async () => {},
    nextEvent: async () => (rawEvents[idx++] as Awaited<ReturnType<DesktopPetModule["nextEvent"]>>) ?? null,
  };
  const adapted = createNativeDesktopPetTransport(fakeNative);
  await adapted.update?.({
    mood: "idle",
    idleAction: "listening" as PetIdleAction,
    dnd: false,
    badgeCount: 0,
    approvalBadgeCount: 0,
  });
  expect(sentStates.at(-1)?.idleAction).toBe("listening");
  expect(await adapted.nextEvent?.()).toEqual({ type: "pet_interacted", reason: "press" });
  expect(await adapted.nextEvent?.()).toEqual({ type: "pet_visibility_changed", visible: false });

  resetAll();
});

test("DesktopPetSettings renders「空闲小动作」switch enabled by default and persists toggle changes", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: { params: { petStub: true } },
  });

  await app.press("id:sidebar-account");
  await app.waitFor("id:settings-pet-idle-actions");

  // Default ON -> toggling once writes desktopPetIdleActionsEnabled: false to persisted preferences.
  await app.press("id:settings-pet-idle-actions");
  await app.waitUntil(() => {
    const raw = app.storage()["preferences"];
    if (!raw) return false;
    return JSON.parse(raw).desktopPetIdleActionsEnabled === false;
  }, { timeout: 5000 });

  // Toggling again restores desktopPetIdleActionsEnabled: true.
  await app.press("id:settings-pet-idle-actions");
  await app.waitUntil(() => {
    const raw = app.storage()["preferences"];
    if (!raw) return false;
    return JSON.parse(raw).desktopPetIdleActionsEnabled === true;
  }, { timeout: 5000 });
});
