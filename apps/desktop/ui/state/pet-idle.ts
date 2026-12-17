import type { PetIdleAction, PetMood } from "../services/desktop-pet";

export type PetIdleStage = "blocked" | "standby" | "listening" | "sleeping";

export interface PetIdleTimingConfig {
  /** Initial calm standby period before idle listening/sleeping begins (default 2m). */
  listeningAfterMs: number;
  /** Sustained idle threshold after which pet automatically falls asleep (default 15m). */
  sleepingAfterMs: number;
}

export interface PetIdleScheduleOptions {
  timings?: Partial<PetIdleTimingConfig>;
  /** Local wall-clock time provider `(nowMs) => { hour, minute }` for testing time-of-day rules. */
  localClock?: (nowMs: number) => { hour: number; minute: number };
}

export interface PetIdleSyncInputs {
  /** True only while pet window is active (enabled, supported, not paused/hidden). */
  petActive: boolean;
  /** True while native pet window is visible/mapped and session is unlocked. */
  windowVisible: boolean;
  /** User setting「空闲小动作」toggle (default true). */
  enabled: boolean;
  /** Current derived priority mood from `derivePetMood`. */
  mood: PetMood;
  /** Any visible notification/reminder/voice bubble currently shown. */
  hasBubbles: boolean;
  /** Whether a pet overlay panel (work list / radial picker / context menu) is open. */
  hasOverlayOpen: boolean;
  /** Whether any bot is actively typing/processing or has running/queued/review work. */
  hasRunningTask: boolean;
  /** Whether voice hold/recording/recognizing is active. */
  voiceActive: boolean;
}

export const PET_IDLE_ACTIONS: readonly PetIdleAction[] = [
  "listening",
  "sleeping",
];

export const DEFAULT_PET_IDLE_TIMINGS: PetIdleTimingConfig = {
  listeningAfterMs: 2 * 60_000,
  sleepingAfterMs: 15 * 60_000,
};

const CLOCK_BOUNDARY_CHECK_MS = 60_000;

export function defaultLocalClock(nowMs: number): { hour: number; minute: number } {
  const d = new Date(nowMs);
  return { hour: d.getHours(), minute: d.getMinutes() };
}

/**
 * Late-night sleeping window: 23:00–07:00 (23:00 through 06:59 local time).
 */
export function isPetLateNight(hour: number, minute = 0): boolean {
  const normalizedHour = ((Math.floor(hour) % 24) + 24) % 24;
  const normalizedMin = Math.max(0, Math.min(59, Math.floor(minute)));
  const mins = normalizedHour * 60 + normalizedMin;
  return mins >= 23 * 60 || mins < 7 * 60;
}

function isEligibleForIdle(inputs: PetIdleSyncInputs): boolean {
  return (
    inputs.petActive &&
    inputs.windowVisible &&
    inputs.enabled &&
    inputs.mood === "idle" &&
    !inputs.hasBubbles &&
    !inputs.hasOverlayOpen &&
    !inputs.hasRunningTask &&
    !inputs.voiceActive
  );
}

/**
 * Deterministic tiered idle state machine for the desktop pet:
 * - Blocked (disabled, hidden/locked, non-idle mood, bubble, overlay, voice, running task)
 *   -> immediately clears any active idle action and resets the idle baseline.
 * - Standby (idle < 2m) -> classic 0fps blink + eye-tracking only.
 * - Listening (idle >= 2m and < 15m, daytime 07:00–22:59) -> headphones + music notes.
 * - Sleeping (idle >= 15m, or late night 23:00–07:00 after 2m standby) -> closed eyes + breathing + Zzz.
 */
export class PetIdleController {
  private timings: PetIdleTimingConfig = DEFAULT_PET_IDLE_TIMINGS;
  private localClock: (nowMs: number) => { hour: number; minute: number } = defaultLocalClock;

  private lastInputs: PetIdleSyncInputs | null = null;
  private idleSinceAt: number | null = null;
  private stage: PetIdleStage = "blocked";
  private action: PetIdleAction | null = null;
  private nextCheckAt: number | null = null;

  constructor(options?: PetIdleScheduleOptions) {
    if (options) this.configure(options);
  }

  configure(options: PetIdleScheduleOptions): void {
    if (options.timings) {
      const listeningAfterMs = Math.max(0, options.timings.listeningAfterMs ?? this.timings.listeningAfterMs);
      const sleepingAfterMs = Math.max(listeningAfterMs, options.timings.sleepingAfterMs ?? this.timings.sleepingAfterMs);
      this.timings = { listeningAfterMs, sleepingAfterMs };
    }
    if (options.localClock) this.localClock = options.localClock;
  }

  resetConfig(): void {
    this.timings = DEFAULT_PET_IDLE_TIMINGS;
    this.localClock = defaultLocalClock;
  }

  currentAction(): PetIdleAction | null {
    return this.action;
  }

  currentStage(): PetIdleStage {
    return this.stage;
  }

  nextTickAt(): number | null {
    return this.nextCheckAt;
  }

  /**
   * Immediately interrupts any active idle action (click, drag, long-press voice, right-click menu,
   * notification bubble, running work, toggle off) and restarts the 2-minute standby grace period.
   */
  interrupt(now = Date.now()): boolean {
    const prevAction = this.action;
    this.action = null;
    if (this.lastInputs && isEligibleForIdle(this.lastInputs)) {
      this.idleSinceAt = now;
      this.stage = "standby";
      this.nextCheckAt = now + this.timings.listeningAfterMs;
    } else {
      this.idleSinceAt = null;
      this.stage = "blocked";
      this.nextCheckAt = null;
    }
    return prevAction !== this.action;
  }

  /** Clears all runtime state (for disable, hide, or test teardown). */
  clear(): boolean {
    const changed = this.action !== null;
    this.lastInputs = null;
    this.idleSinceAt = null;
    this.stage = "blocked";
    this.action = null;
    this.nextCheckAt = null;
    return changed;
  }

  /** Synchronizes eligibility inputs and advances the state machine at `now`. */
  sync(inputs: PetIdleSyncInputs, now = Date.now()): boolean {
    this.lastInputs = inputs;
    if (!isEligibleForIdle(inputs)) {
      const changed = this.action !== null;
      this.idleSinceAt = null;
      this.stage = "blocked";
      this.action = null;
      this.nextCheckAt = null;
      return changed;
    }

    if (this.idleSinceAt === null) {
      this.idleSinceAt = now;
      this.stage = "standby";
      this.action = null;
    }

    return this.evaluate(now);
  }

  /** Advances scheduled transitions when the timer fires at `now`. */
  tick(now = Date.now()): boolean {
    if (!this.lastInputs || !isEligibleForIdle(this.lastInputs)) {
      return this.clear();
    }
    if (this.idleSinceAt === null) {
      this.idleSinceAt = now;
    }
    return this.evaluate(now);
  }

  private evaluate(now: number): boolean {
    const prevAction = this.action;
    const idleSince = this.idleSinceAt ?? now;
    const idleForMs = Math.max(0, now - idleSince);
    const { hour, minute } = this.localClock(now);
    const lateNight = isPetLateNight(hour, minute);

    // Tier 1: Short idle (< 2m) — keep classic blink / eye-tracking standby.
    if (idleForMs < this.timings.listeningAfterMs) {
      this.stage = "standby";
      this.action = null;
      this.nextCheckAt = idleSince + this.timings.listeningAfterMs;
      return prevAction !== this.action;
    }

    // Tier 3: Sustained idle (>= 15m) OR late night (23:00–07:00) — sleep peacefully.
    if (idleForMs >= this.timings.sleepingAfterMs || lateNight) {
      this.stage = "sleeping";
      this.action = "sleeping";
      if (idleForMs >= this.timings.sleepingAfterMs) {
        this.nextCheckAt = null;
      } else {
        this.nextCheckAt = Math.min(idleSince + this.timings.sleepingAfterMs, now + CLOCK_BOUNDARY_CHECK_MS);
      }
      return prevAction !== this.action;
    }

    // Tier 2: Moderate daytime idle (2m..15m, 07:00–22:59) — wear headphones and listen to music.
    this.stage = "listening";
    this.action = "listening";
    this.nextCheckAt = Math.min(idleSince + this.timings.sleepingAfterMs, now + CLOCK_BOUNDARY_CHECK_MS);
    return prevAction !== this.action;
  }
}
