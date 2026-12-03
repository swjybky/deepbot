import type { LocalAgentId } from "../protocol.ts";
import { errorMessage } from "../wire-values.ts";
import { AgyRpcError, classifyAgyFailureKind, type AgyFailureKind } from "./agy-cli.ts";
import type { AgyOpenMode } from "./agy-acp-session.ts";

export type ModelBreakerState = "closed" | "open" | "half_open";

export interface ModelBreakerEntry {
  agentId: LocalAgentId;
  modelId: string;
  state: ModelBreakerState;
  /** Timestamps (ms) of confirmed failures on fresh processes within the sliding window. */
  confirmedFailures: number[];
  consecutiveOpens: number;
  openedAt?: number;
  cooldownUntil?: number;
  lastError?: string;
  recoveredPoisonCount: number;
}

type InternalBreakerEntry = ModelBreakerEntry & {
  halfOpenProbeInFlight: boolean;
};

export const DEFAULT_BREAKER_WINDOW_MS = 5 * 60_000;
export const DEFAULT_BREAKER_THRESHOLD = 2;
export const DEFAULT_BREAKER_COOLDOWNS_MS = [60_000, 180_000, 300_000] as const;
export const DEFAULT_CATALOG_REFRESH_MIN_INTERVAL_MS = 30_000;
export const DEFAULT_WORKER_RECOVERY_BACKOFF_MS = 2_000;
export const MAX_WORKER_SIDE_EFFECT_RECOVERIES = 2;

export type AgyRecoveryAction =
  | "recycle_and_retry_load"
  | "recycle_and_retry_new"
  | "quarantine_no_replay"
  | "quarantine_and_continue_worker"
  | "breaker_open"
  | "silent_recycle_after_terminate";

export type AgyRecoveryEvent = {
  scope: "front" | "worker";
  threadOrAssignmentId: string;
  modelId: string;
  generation: number;
  processAgeMs: number;
  failureKind: AgyFailureKind;
  hasSideEffects: boolean;
  action: AgyRecoveryAction;
  outcome: "recovered" | "failed" | "aborted";
};

export function logAgyRecoveryEvent(event: AgyRecoveryEvent): void {
  try {
    process.stderr.write(`${JSON.stringify({ event: "agy.recovery", ...event })}\n`);
  } catch {
    // Ignore stderr write failures.
  }
}

export function classifyAgyAttemptFailure(
  error: unknown,
  cancelled: boolean,
): { rpcError: AgyRpcError | undefined; failureKind: AgyFailureKind; recoverable: boolean } {
  const rpcError = error instanceof AgyRpcError ? error : undefined;
  const failureKind: AgyFailureKind = cancelled
    ? "cancelled_by_host"
    : (rpcError?.failureKind ?? classifyAgyFailureKind({ message: errorMessage(error) }));
  return {
    rpcError,
    failureKind,
    recoverable: failureKind === "model_not_found" || failureKind === "process_crashed",
  };
}

/** Shared zero-side-effect recovery policy used by both front-desk turns and background workers. */
export function evaluateZeroSideEffectRebuild(input: {
  rpcError: AgyRpcError | undefined;
  failureKind: AgyFailureKind;
  forceFresh: boolean;
  openedMode: AgyOpenMode | undefined;
  attempts: number;
  wasReusedLive: boolean;
}): { rejectedByCatalog: boolean; shouldDropBadSession: boolean; canRebuild: boolean } {
  const rejectedByCatalog = Boolean(input.rpcError?.rejectedByAdvertisedCatalog);
  const shouldDropBadSession =
    !input.forceFresh && input.openedMode === "resumed_persisted" && input.failureKind === "model_not_found";
  const canRebuild =
    !rejectedByCatalog &&
    input.attempts < 1 &&
    (input.wasReusedLive || input.failureKind === "process_crashed" || shouldDropBadSession);
  return { rejectedByCatalog, shouldDropBadSession, canRebuild };
}

/**
 * In-memory sliding-window circuit breaker keyed by `(agentId, modelId)`.
 * Single-process poison recoveries never trip the breaker; only confirmed failures on a fresh
 * process or explicit omission from a freshly advertised non-empty catalog count.
 */
export class AgyModelBreaker {
  private readonly entries = new Map<string, InternalBreakerEntry>();
  private readonly windowMs: number;
  private readonly threshold: number;
  private readonly cooldownsMs: readonly number[];

  constructor(options?: {
    windowMs?: number;
    threshold?: number;
    cooldownsMs?: readonly number[];
  }) {
    this.windowMs = options?.windowMs !== undefined && options.windowMs > 0
      ? options.windowMs
      : DEFAULT_BREAKER_WINDOW_MS;
    this.threshold = options?.threshold !== undefined && options.threshold >= 1
      ? Math.floor(options.threshold)
      : DEFAULT_BREAKER_THRESHOLD;
    this.cooldownsMs = options?.cooldownsMs && options.cooldownsMs.length > 0
      ? options.cooldownsMs
      : DEFAULT_BREAKER_COOLDOWNS_MS;
  }

  private static keyOf(agentId: LocalAgentId, modelId: string): string {
    return `${agentId}:${modelId.trim() || "default"}`;
  }

  private getOrCreate(agentId: LocalAgentId, modelId: string): InternalBreakerEntry {
    const normalizedModel = modelId.trim() || "default";
    const key = AgyModelBreaker.keyOf(agentId, normalizedModel);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        agentId,
        modelId: normalizedModel,
        state: "closed",
        confirmedFailures: [],
        consecutiveOpens: 0,
        recoveredPoisonCount: 0,
        halfOpenProbeInFlight: false,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private prune(entry: InternalBreakerEntry, now: number): void {
    const cutoff = now - this.windowMs;
    if (entry.confirmedFailures.length > 0) {
      entry.confirmedFailures = entry.confirmedFailures.filter(ts => ts >= cutoff);
    }
  }

  isOpen(agentId: LocalAgentId, modelId: string, now = Date.now()): boolean {
    const entry = this.entries.get(AgyModelBreaker.keyOf(agentId, modelId));
    if (!entry) return false;
    if (entry.state === "open") {
      return entry.cooldownUntil === undefined || now < entry.cooldownUntil;
    }
    return entry.state === "half_open" && entry.halfOpenProbeInFlight;
  }

  beforeAttempt(
    agentId: LocalAgentId,
    modelId: string,
    now = Date.now(),
  ): { allowed: boolean; state: ModelBreakerState; cooldownRemainingMs?: number; lastError?: string } {
    const key = AgyModelBreaker.keyOf(agentId, modelId);
    const entry = this.entries.get(key);
    if (!entry) return { allowed: true, state: "closed" };
    this.prune(entry, now);

    if (entry.state === "open") {
      if (entry.cooldownUntil !== undefined && now >= entry.cooldownUntil) {
        entry.state = "half_open";
        entry.halfOpenProbeInFlight = true;
        return { allowed: true, state: "half_open" };
      }
      return {
        allowed: false,
        state: "open",
        ...(entry.cooldownUntil !== undefined ? { cooldownRemainingMs: Math.max(0, entry.cooldownUntil - now) } : {}),
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
      };
    }

    if (entry.state === "half_open") {
      if (entry.halfOpenProbeInFlight) {
        return {
          allowed: false,
          state: "open",
          ...(entry.lastError ? { lastError: entry.lastError } : {}),
        };
      }
      entry.halfOpenProbeInFlight = true;
      return { allowed: true, state: "half_open" };
    }

    return { allowed: true, state: "closed" };
  }

  releaseHalfOpenProbe(agentId: LocalAgentId, modelId: string): void {
    const entry = this.entries.get(AgyModelBreaker.keyOf(agentId, modelId));
    if (entry && entry.state === "half_open") {
      entry.halfOpenProbeInFlight = false;
    }
  }

  recordSuccess(agentId: LocalAgentId, modelId: string): boolean {
    const entry = this.entries.get(AgyModelBreaker.keyOf(agentId, modelId));
    if (!entry) return false;
    const wasOpen = entry.state === "open";
    entry.state = "closed";
    entry.confirmedFailures = [];
    entry.consecutiveOpens = 0;
    entry.halfOpenProbeInFlight = false;
    delete entry.openedAt;
    delete entry.cooldownUntil;
    delete entry.lastError;
    return wasOpen;
  }

  recordPoisonRecovered(agentId: LocalAgentId, modelId: string): boolean {
    const entry = this.getOrCreate(agentId, modelId);
    const wasOpen = entry.state === "open";
    entry.recoveredPoisonCount += 1;
    entry.state = "closed";
    entry.confirmedFailures = [];
    entry.consecutiveOpens = 0;
    entry.halfOpenProbeInFlight = false;
    delete entry.openedAt;
    delete entry.cooldownUntil;
    delete entry.lastError;
    return wasOpen;
  }

  recordConfirmedFailure(
    agentId: LocalAgentId,
    modelId: string,
    options: { reason: string; immediateOpen?: boolean; now?: number },
  ): { state: ModelBreakerState; tripped: boolean; unavailableChanged: boolean } {
    const now = options.now ?? Date.now();
    const entry = this.getOrCreate(agentId, modelId);
    const wasOpen = entry.state === "open";
    this.prune(entry, now);
    entry.confirmedFailures.push(now);
    entry.lastError = options.reason;

    if (entry.state === "half_open") {
      entry.halfOpenProbeInFlight = false;
      entry.consecutiveOpens += 1;
      const cooldown = this.cooldownsMs[Math.min(entry.consecutiveOpens - 1, this.cooldownsMs.length - 1)]!;
      entry.state = "open";
      entry.openedAt = now;
      entry.cooldownUntil = now + cooldown;
      return { state: "open", tripped: true, unavailableChanged: !wasOpen };
    }

    if (entry.state === "closed" && (options.immediateOpen || entry.confirmedFailures.length >= this.threshold)) {
      entry.consecutiveOpens = Math.max(1, entry.consecutiveOpens + 1);
      const cooldown = this.cooldownsMs[Math.min(entry.consecutiveOpens - 1, this.cooldownsMs.length - 1)]!;
      entry.state = "open";
      entry.openedAt = now;
      entry.cooldownUntil = now + cooldown;
      return { state: "open", tripped: true, unavailableChanged: !wasOpen };
    }

    return { state: entry.state, tripped: false, unavailableChanged: false };
  }

  onCatalogObserved(agentId: LocalAgentId, concreteModels: readonly string[]): boolean {
    if (concreteModels.length === 0) return false;
    const available = new Set(concreteModels);
    let changed = false;
    for (const entry of this.entries.values()) {
      if (entry.agentId !== agentId || entry.modelId === "default") continue;
      if (entry.state === "open" && available.has(entry.modelId)) {
        entry.state = "half_open";
        entry.halfOpenProbeInFlight = false;
        delete entry.cooldownUntil;
        changed = true;
      }
    }
    return changed;
  }

  resetModel(agentId: LocalAgentId, modelId: string): boolean {
    return this.recordSuccess(agentId, modelId);
  }

  unavailableModels(agentId: LocalAgentId): string[] {
    const list: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.agentId === agentId && entry.modelId !== "default" && entry.state === "open") {
        list.push(entry.modelId);
      }
    }
    return list.sort();
  }

  entry(agentId: LocalAgentId, modelId: string): Readonly<ModelBreakerEntry> | undefined {
    const found = this.entries.get(AgyModelBreaker.keyOf(agentId, modelId));
    if (!found) return undefined;
    return {
      agentId: found.agentId,
      modelId: found.modelId,
      state: found.state,
      confirmedFailures: [...found.confirmedFailures],
      consecutiveOpens: found.consecutiveOpens,
      ...(found.openedAt !== undefined ? { openedAt: found.openedAt } : {}),
      ...(found.cooldownUntil !== undefined ? { cooldownUntil: found.cooldownUntil } : {}),
      ...(found.lastError !== undefined ? { lastError: found.lastError } : {}),
      recoveredPoisonCount: found.recoveredPoisonCount,
    };
  }
}
