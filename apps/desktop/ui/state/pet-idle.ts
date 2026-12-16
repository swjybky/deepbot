import type { PetIdleAction, PetMood } from "../services/desktop-pet";

export type PetIdleStage = "blocked" | "standby" | "routine" | "deep_idle";

export type PetIdleTimeBand =
  | "late_night"
  | "meal"
  | "afternoon_tea"
  | "post_lunch"
  | "regular";

export interface PetIdleTimingConfig {
  /** Initial calm standby period after activity before daily actions may begin (default 90s). */
  standbyMs: number;
  /** Sustained idle threshold after which pet automatically falls asleep (default 20m). */
  deepIdleMs: number;
  /** Rest period between two routine actions (default 25s..55s). */
  breatherMs: readonly [number, number];
  /** Duration range per routine action in milliseconds. */
  durationsMs: Record<PetIdleAction, readonly [number, number]>;
}

export interface PetIdleScheduleOptions {
  timings?: Partial<PetIdleTimingConfig>;
  /** Deterministic random source in `[0, 1)` for testing. */
  random?: () => number;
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
  "eating",
  "listening",
  "sleeping",
  "stretching",
  "strolling",
];

export const DEFAULT_PET_IDLE_TIMINGS: PetIdleTimingConfig = {
  standbyMs: 90_000,
  deepIdleMs: 20 * 60_000,
  breatherMs: [25_000, 55_000],
  durationsMs: {
    eating: [18_000, 28_000],
    listening: [24_000, 40_000],
    stretching: [7_000, 10_000],
    strolling: [10_000, 16_000],
    sleeping: [120_000, 180_000],
  },
};

export const PET_IDLE_WEIGHTS_BY_BAND: Record<PetIdleTimeBand, Record<PetIdleAction, number>> = {
  // Meal times (breakfast / lunch / dinner): strongly favor eating/snacking.
  meal: {
    eating: 52,
    listening: 16,
    stretching: 14,
    strolling: 18,
    sleeping: 0,
  },
  // Mid-afternoon snack / tea break: elevated eating alongside relaxed actions.
  afternoon_tea: {
    eating: 32,
    listening: 26,
    stretching: 20,
    strolling: 22,
    sleeping: 0,
  },
  // Post-lunch drowsy window: more stretching/yawning and occasional short nap.
  post_lunch: {
    eating: 10,
    listening: 22,
    stretching: 34,
    strolling: 16,
    sleeping: 18,
  },
  // General daytime & evening: lively mix of music, stretching, patrolling, and light snacks.
  regular: {
    eating: 12,
    listening: 32,
    stretching: 26,
    strolling: 30,
    sleeping: 0,
  },
  // Late night: settle peacefully into sleeping once past initial standby.
  late_night: {
    eating: 0,
    listening: 0,
    stretching: 0,
    strolling: 0,
    sleeping: 100,
  },
};

export function defaultLocalClock(nowMs: number): { hour: number; minute: number } {
  const d = new Date(nowMs);
  return { hour: d.getHours(), minute: d.getMinutes() };
}

/**
 * Classifies local wall-clock `(hour, minute)` into a semantic time band for idle action weights:
 * - Late night: 23:00–06:59
 * - Meal times: Breakfast 07:00–08:59, Lunch 11:30–13:29, Dinner 17:30–19:59
 * - Post-lunch drowsy window: 13:30–14:29
 * - Afternoon tea/snack: 15:00–16:29
 * - Regular daytime/evening: all other daytime hours
 */
export function resolvePetIdleTimeBand(hour: number, minute = 0): PetIdleTimeBand {
  const normalizedHour = ((Math.floor(hour) % 24) + 24) % 24;
  const normalizedMin = Math.max(0, Math.min(59, Math.floor(minute)));
  const mins = normalizedHour * 60 + normalizedMin;

  if (mins >= 23 * 60 || mins < 7 * 60) return "late_night";
  if (
    (mins >= 7 * 60 && mins < 9 * 60) ||
    (mins >= 11 * 60 + 30 && mins < 13 * 60 + 30) ||
    (mins >= 17 * 60 + 30 && mins < 20 * 60)
  ) {
    return "meal";
  }
  if (mins >= 13 * 60 + 30 && mins < 14 * 60 + 30) return "post_lunch";
  if (mins >= 15 * 60 && mins < 16 * 60 + 30) return "afternoon_tea";
  return "regular";
}

export function petIdleWeightsForBand(band: PetIdleTimeBand): Readonly<Record<PetIdleAction, number>> {
  return PET_IDLE_WEIGHTS_BY_BAND[band];
}

/**
 * Weighted random selection for a routine action in the given time band.
 * Avoids repeating `lastAction` consecutively whenever another action has positive weight.
 */
export function pickWeightedIdleAction(
  band: PetIdleTimeBand,
  lastAction: PetIdleAction | null,
  rand01: number,
): PetIdleAction {
  const weights = PET_IDLE_WEIGHTS_BY_BAND[band];
  const nonZero = PET_IDLE_ACTIONS.filter((a) => weights[a] > 0);
  const candidates =
    lastAction && nonZero.length > 1
      ? nonZero.filter((a) => a !== lastAction)
      : nonZero;

  if (candidates.length === 0) return "sleeping";
  const total = candidates.reduce((sum, a) => sum + weights[a], 0);
  if (total <= 0) return candidates[0]!;

  const clamped = Number.isFinite(rand01) ? Math.min(0.999999999, Math.max(0, rand01)) : 0;
  let cursor = clamped * total;
  for (const action of candidates) {
    cursor -= weights[action];
    if (cursor < 0) return action;
  }
  return candidates[candidates.length - 1]!;
}

function interpolateRange(range: readonly [number, number], rand01: number): number {
  const [lo, hi] = range;
  const clamped = Number.isFinite(rand01) ? Math.min(1, Math.max(0, rand01)) : 0.5;
  return Math.round(lo + (hi - lo) * clamped);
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
 * Explicit idle-routine state machine for the desktop pet.
 *
 * Lifecycle:
 * - Blocked (disabled, hidden/locked, non-idle mood, bubble, overlay, voice, running task)
 *   -> immediately clears any active idle action and resets the idle baseline.
 * - Standby (idle < `standbyMs`) -> classic 0fps blink + eye-tracking only.
 * - Routine (idle in `[standbyMs, deepIdleMs)` outside late night) -> weighted daily actions
 *   alternating with calm standby breathers.
 * - Deep idle (idle >= `deepIdleMs` or late night after `standbyMs`) -> peaceful `sleeping`.
 */
export class PetIdleController {
  private timings: PetIdleTimingConfig = DEFAULT_PET_IDLE_TIMINGS;
  private random: () => number = Math.random;
  private localClock: (nowMs: number) => { hour: number; minute: number } = defaultLocalClock;

  private lastInputs: PetIdleSyncInputs | null = null;
  private idleSinceAt: number | null = null;
  private stage: PetIdleStage = "blocked";
  private action: PetIdleAction | null = null;
  private lastRoutineAction: PetIdleAction | null = null;
  private phaseEndsAt: number | null = null;
  private nextCheckAt: number | null = null;

  constructor(options?: PetIdleScheduleOptions) {
    if (options) this.configure(options);
  }

  configure(options: PetIdleScheduleOptions): void {
    if (options.timings) {
      this.timings = {
        standbyMs: options.timings.standbyMs ?? this.timings.standbyMs,
        deepIdleMs: options.timings.deepIdleMs ?? this.timings.deepIdleMs,
        breatherMs: options.timings.breatherMs ?? this.timings.breatherMs,
        durationsMs: options.timings.durationsMs
          ? { ...this.timings.durationsMs, ...options.timings.durationsMs }
          : this.timings.durationsMs,
      };
    }
    if (options.random) this.random = options.random;
    if (options.localClock) this.localClock = options.localClock;
  }

  resetConfig(): void {
    this.timings = DEFAULT_PET_IDLE_TIMINGS;
    this.random = Math.random;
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
   * Immediately interrupts any active idle action (e.g. click, drag, right-click, voice hold,
   * notification, running work, toggle off) and restarts the calm standby period.
   * Returns true if the visible idle action changed.
   */
  interrupt(now = Date.now()): boolean {
    const prevAction = this.action;
    this.action = null;
    this.phaseEndsAt = null;
    if (this.lastInputs && isEligibleForIdle(this.lastInputs)) {
      this.idleSinceAt = now;
      this.stage = "standby";
      this.nextCheckAt = now + this.timings.standbyMs;
    } else {
      this.idleSinceAt = null;
      this.stage = "blocked";
      this.nextCheckAt = null;
    }
    return prevAction !== this.action;
  }

  /**
   * Called when the native pet reports an action naturally completed early (e.g. patrol reached
   * its target distance or monitor boundary and smoothly retracted its legs).
   */
  notifyActionFinished(finishedAction: PetIdleAction, now = Date.now()): boolean {
    if (this.action !== finishedAction) return false;
    this.action = null;
    if (!this.lastInputs || !isEligibleForIdle(this.lastInputs)) {
      this.stage = "blocked";
      this.phaseEndsAt = null;
      this.nextCheckAt = null;
      return true;
    }
    const breather = interpolateRange(this.timings.breatherMs, this.random());
    this.stage = "standby";
    this.phaseEndsAt = now + breather;
    this.nextCheckAt = this.computeNextWakeAt(now, this.phaseEndsAt);
    return true;
  }

  /** Clears all runtime state (for disable, hide, or test teardown). */
  clear(): boolean {
    const changed = this.action !== null;
    this.lastInputs = null;
    this.idleSinceAt = null;
    this.stage = "blocked";
    this.action = null;
    this.lastRoutineAction = null;
    this.phaseEndsAt = null;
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
      this.phaseEndsAt = null;
      this.nextCheckAt = null;
      return changed;
    }

    if (this.idleSinceAt === null) {
      this.idleSinceAt = now;
      this.stage = "standby";
      this.action = null;
      this.phaseEndsAt = null;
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
    const band = resolvePetIdleTimeBand(hour, minute);

    // Tier 1: Short idle grace period — stay calm in classic standby.
    if (idleForMs < this.timings.standbyMs) {
      this.stage = "standby";
      this.action = null;
      this.phaseEndsAt = null;
      this.nextCheckAt = idleSince + this.timings.standbyMs;
      return prevAction !== this.action;
    }

    // Tier 3: Long idle OR late night — settle peacefully into sleeping.
    if (idleForMs >= this.timings.deepIdleMs || band === "late_night") {
      this.stage = "deep_idle";
      this.action = "sleeping";
      this.phaseEndsAt = null;
      // Re-check periodically (e.g. morning boundary transition) without busy polling.
      this.nextCheckAt = band === "late_night" ? now + 60_000 : null;
      return prevAction !== this.action;
    }

    // Tier 2: Moderate daytime/evening idle — alternate weighted daily actions with brief breathers.
    if (this.action !== null) {
      // If we were sleeping because it was late night and morning arrived, wake cleanly into breather.
      if (this.stage === "deep_idle") {
        const breather = interpolateRange(this.timings.breatherMs, this.random());
        this.stage = "standby";
        this.action = null;
        this.phaseEndsAt = now + breather;
        this.nextCheckAt = this.computeNextWakeAt(now, this.phaseEndsAt);
        return prevAction !== this.action;
      }
      if (this.phaseEndsAt !== null && now < this.phaseEndsAt) {
        this.nextCheckAt = this.computeNextWakeAt(now, this.phaseEndsAt);
        return false;
      }
      // Current routine action finished -> enter calm standby breather.
      const breather = interpolateRange(this.timings.breatherMs, this.random());
      this.stage = "standby";
      this.action = null;
      this.phaseEndsAt = now + breather;
      this.nextCheckAt = this.computeNextWakeAt(now, this.phaseEndsAt);
      return prevAction !== this.action;
    }

    // Currently in standby within Tier 2: either still resting in a breather or ready to start next action.
    if (this.phaseEndsAt !== null && now < this.phaseEndsAt) {
      this.stage = "standby";
      this.nextCheckAt = this.computeNextWakeAt(now, this.phaseEndsAt);
      return false;
    }

    const chosen = pickWeightedIdleAction(band, this.lastRoutineAction, this.random());
    const duration = interpolateRange(this.timings.durationsMs[chosen], this.random());
    this.stage = "routine";
    this.action = chosen;
    this.lastRoutineAction = chosen;
    this.phaseEndsAt = now + duration;
    this.nextCheckAt = this.computeNextWakeAt(now, this.phaseEndsAt);
    return prevAction !== this.action;
  }

  private computeNextWakeAt(now: number, phaseEndsAt: number): number {
    const idleSince = this.idleSinceAt ?? now;
    const deepIdleAt = idleSince + this.timings.deepIdleMs;
    if (deepIdleAt > now && deepIdleAt < phaseEndsAt) {
      return deepIdleAt;
    }
    return phaseEndsAt;
  }
}
