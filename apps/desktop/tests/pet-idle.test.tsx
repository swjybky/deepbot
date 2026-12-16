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
  PetIdleController,
  petIdleWeightsForBand,
  pickWeightedIdleAction,
  resolvePetIdleTimeBand,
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

test("resolvePetIdleTimeBand and weights reflect meal times, afternoon tea, post-lunch, regular daytime, and late night", () => {
  expect(resolvePetIdleTimeBand(7, 30)).toBe("meal");
  expect(resolvePetIdleTimeBand(12, 15)).toBe("meal");
  expect(resolvePetIdleTimeBand(18, 45)).toBe("meal");
  expect(resolvePetIdleTimeBand(15, 30)).toBe("afternoon_tea");
  expect(resolvePetIdleTimeBand(13, 45)).toBe("post_lunch");
  expect(resolvePetIdleTimeBand(10, 0)).toBe("regular");
  expect(resolvePetIdleTimeBand(21, 15)).toBe("regular");
  expect(resolvePetIdleTimeBand(23, 0)).toBe("late_night");
  expect(resolvePetIdleTimeBand(3, 20)).toBe("late_night");

  const mealW = petIdleWeightsForBand("meal");
  const regularW = petIdleWeightsForBand("regular");
  expect(mealW.eating).toBeGreaterThan(regularW.eating * 3);
  expect(mealW.eating).toBeGreaterThan(mealW.listening);
  expect(mealW.eating).toBeGreaterThan(mealW.strolling);

  const lateW = petIdleWeightsForBand("late_night");
  expect(lateW.sleeping).toBe(100);
  expect(lateW.eating + lateW.listening + lateW.stretching + lateW.strolling).toBe(0);

  // Consecutive deduplication avoids picking the exact same daytime action twice in a row.
  const first = pickWeightedIdleAction("meal", null, 0.05);
  expect(first).toBe("eating");
  const second = pickWeightedIdleAction("meal", "eating", 0.05);
  expect(second).not.toBe("eating");
});

test("PetIdleController enforces standby grace period, moderate routine rotation with breathers, deep idle sleep, and late-night sleep", () => {
  let hour = 12;
  let minute = 15;
  let randIdx = 0;
  const randSeq = [0.05, 0.5, 0.2, 0.5, 0.85, 0.5, 0.4, 0.5];
  const ctrl = new PetIdleController({
    localClock: () => ({ hour, minute }),
    random: () => randSeq[randIdx++ % randSeq.length]!,
  });

  const t0 = 1_000_000;
  // Tier 1: Short idle (< 90s) remains calm standby.
  expect(ctrl.sync(makeBaseInputs(), t0)).toBe(false);
  expect(ctrl.currentStage()).toBe("standby");
  expect(ctrl.currentAction()).toBeNull();
  expect(ctrl.nextTickAt()).toBe(t0 + DEFAULT_PET_IDLE_TIMINGS.standbyMs);

  expect(ctrl.tick(t0 + 60_000)).toBe(false);
  expect(ctrl.currentAction()).toBeNull();

  // Tier 2: Crossing 90s at lunch (12:15) triggers eating first.
  const tRoutine = t0 + DEFAULT_PET_IDLE_TIMINGS.standbyMs;
  expect(ctrl.tick(tRoutine)).toBe(true);
  expect(ctrl.currentStage()).toBe("routine");
  expect(ctrl.currentAction()).toBe("eating");

  // Once eating duration ends, pet returns to a calm standby breather before next action.
  const breatherStart = ctrl.nextTickAt()!;
  expect(breatherStart).toBeGreaterThan(tRoutine);
  expect(ctrl.tick(breatherStart)).toBe(true);
  expect(ctrl.currentStage()).toBe("standby");
  expect(ctrl.currentAction()).toBeNull();

  // After breather ends, next routine action rotates to a different action.
  const secondActionAt = ctrl.nextTickAt()!;
  expect(ctrl.tick(secondActionAt)).toBe(true);
  expect(ctrl.currentStage()).toBe("routine");
  expect(ctrl.currentAction()).not.toBeNull();
  expect(ctrl.currentAction()).not.toBe("eating");

  // Tier 3: Sustained long idle (>= 20m) transitions automatically into sleeping.
  const tDeep = t0 + DEFAULT_PET_IDLE_TIMINGS.deepIdleMs;
  expect(ctrl.tick(tDeep)).toBe(true);
  expect(ctrl.currentStage()).toBe("deep_idle");
  expect(ctrl.currentAction()).toBe("sleeping");

  // Interrupting wakes immediately and restarts the 90s standby grace period.
  expect(ctrl.interrupt(tDeep + 5_000)).toBe(true);
  expect(ctrl.currentStage()).toBe("standby");
  expect(ctrl.currentAction()).toBeNull();
  expect(ctrl.nextTickAt()).toBe(tDeep + 5_000 + DEFAULT_PET_IDLE_TIMINGS.standbyMs);

  // Late night (23:30): after short standby, pet goes straight to sleeping.
  hour = 23;
  minute = 30;
  expect(ctrl.tick(tDeep + 5_000 + DEFAULT_PET_IDLE_TIMINGS.standbyMs)).toBe(true);
  expect(ctrl.currentStage()).toBe("deep_idle");
  expect(ctrl.currentAction()).toBe("sleeping");

  // When morning arrives (08:00) while still under deepIdle threshold, pet wakes into standby breather.
  hour = 8;
  minute = 0;
  expect(ctrl.tick(tDeep + 5_000 + DEFAULT_PET_IDLE_TIMINGS.standbyMs + 60_000)).toBe(true);
  expect(ctrl.currentStage()).toBe("standby");
  expect(ctrl.currentAction()).toBeNull();
});

test("PetIdleController immediately blocks on toggle off, bubbles, running tasks, voice, overlay, DND, or invisible/locked window", () => {
  const ctrl = new PetIdleController({
    localClock: () => ({ hour: 10, minute: 0 }),
    random: () => 0.1,
  });

  const t0 = 500_000;
  ctrl.sync(makeBaseInputs(), t0);
  ctrl.tick(t0 + DEFAULT_PET_IDLE_TIMINGS.standbyMs);
  expect(ctrl.currentAction()).not.toBeNull();

  // Natural early completion of strolling enters breather cleanly.
  const ctrlStroll = new PetIdleController({
    localClock: () => ({ hour: 10, minute: 0 }),
    random: () => 0.95,
  });
  ctrlStroll.sync(makeBaseInputs(), t0);
  ctrlStroll.tick(t0 + DEFAULT_PET_IDLE_TIMINGS.standbyMs);
  expect(ctrlStroll.currentAction()).toBe("strolling");
  expect(ctrlStroll.notifyActionFinished("strolling", t0 + 95_000)).toBe(true);
  expect(ctrlStroll.currentAction()).toBeNull();
  expect(ctrlStroll.currentStage()).toBe("standby");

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
      random: () => 0.3,
    });
    c.sync(makeBaseInputs(), t0);
    c.tick(t0 + DEFAULT_PET_IDLE_TIMINGS.standbyMs);
    expect(c.currentAction()).not.toBeNull();

    const changed = c.sync(makeBaseInputs(override), t0 + 100_000);
    expect(changed).toBe(true);
    expect(c.currentAction()).toBeNull();
    expect(c.currentStage()).toBe("blocked");
    expect(c.nextTickAt()).toBeNull();
  }
});

test("desktop-pet integration wires idle actions, instant interruption (click/bubble/task/visibility/toggle), and native bridge normalization", async () => {
  resetAll();
  const stub = createDesktopPetStubTransport({ capability: { supported: true, backend: "linux-xwayland" } });
  setDesktopPetTransport(stub.transport);
  const agent = installMutableSnapshotAgent(makeBotSnapshot(false));
  connectAgent();
  connectDesktopPet();
  await refreshDesktopPetCapability();

  let fakeHour = 12;
  configurePetIdleSchedule({
    timings: {
      standbyMs: 25,
      deepIdleMs: 60_000,
      breatherMs: [25, 25],
      durationsMs: {
        eating: [4_000, 4_000],
        listening: [4_000, 4_000],
        stretching: [4_000, 4_000],
        strolling: [4_000, 4_000],
        sleeping: [4_000, 4_000],
      },
    },
    localClock: () => ({ hour: fakeHour, minute: 0 }),
    random: () => 0.05,
  });

  // Enable desktop pet (idle actions toggle defaults to true).
  expect(preferences().desktopPetIdleActionsEnabled).toBe(true);
  setPreference("desktopPetEnabled", true);
  await flushMicrotasks();
  expect(stub.showCalls.length).toBe(1);
  expect(stub.showCalls[0]?.state.idleAction).toBeUndefined();

  // Wait past 25ms standby -> enters eating (12:00 meal time).
  await new Promise((r) => setTimeout(r, 60));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("eating");
  expect(stub.updateCalls.at(-1)?.idleAction).toBe("eating");

  // 1. User click / drag interaction event interrupts immediately.
  handleDesktopPetWindowEvent({ type: "pet_interacted", reason: "press" });
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  expect(stub.updateCalls.at(-1)?.idleAction).toBeUndefined();

  // Re-enter routine after standby -> avoids repeating "eating" consecutively, picks "listening".
  await new Promise((r) => setTimeout(r, 60));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("listening");

  // 2. Notification bubble arrival interrupts immediately and shows the bubble cleanly.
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

  // 3. Re-enter sleeping at late night (23:30) and prove running task interrupts immediately.
  fakeHour = 23;
  await new Promise((r) => setTimeout(r, 60));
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
  await new Promise((r) => setTimeout(r, 60));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("sleeping");

  // 4. Native visibility / lock event pauses idle actions immediately.
  handleDesktopPetWindowEvent({ type: "pet_visibility_changed", visible: false });
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  await new Promise((r) => setTimeout(r, 60));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  handleDesktopPetWindowEvent({ type: "pet_visibility_changed", visible: true });
  await new Promise((r) => setTimeout(r, 60));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBe("sleeping");

  // 5. Turning OFF「空闲小动作」toggle stops active idle action immediately and prevents restarting.
  setPreference("desktopPetIdleActionsEnabled", false);
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();
  expect(stub.updateCalls.at(-1)?.idleAction).toBeUndefined();
  await new Promise((r) => setTimeout(r, 60));
  await flushMicrotasks();
  expect(currentPetIdleAction()).toBeNull();

  // 6. Native transport adapter serializes idleAction & parses pet_interacted / idle_action_finished / pet_visibility_changed.
  const sentStates: Array<{ idleAction?: string | null }> = [];
  const rawEvents = [
    { kind: "pet_interacted", reason: "press" },
    { kind: "idle_action_finished", action: "strolling" },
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
    idleAction: "strolling" as PetIdleAction,
    dnd: false,
    badgeCount: 0,
    approvalBadgeCount: 0,
  });
  expect(sentStates.at(-1)?.idleAction).toBe("strolling");
  expect(await adapted.nextEvent?.()).toEqual({ type: "pet_interacted", reason: "press" });
  expect(await adapted.nextEvent?.()).toEqual({ type: "idle_action_finished", action: "strolling" });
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
