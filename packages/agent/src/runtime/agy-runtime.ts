import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DurableRecords, KeyedSerial } from "../connectors/support.ts";
import { allowedPath, pathInRoots, within, type WorkingContext } from "../policy/gate.ts";
import { CHAT_FILE_FOLDER, isChatFilePath } from "./chat-files.ts";
import {
  CHAT_TOOL_STEP_LIMIT,
  type Brief,
  type ChatActivity,
  type ChatToolProgress,
  type ChatToolStep,
  type LocalAgentId,
  type Message,
  type Report,
  type SessionRef,
} from "../protocol.ts";
import { errorMessage, isArray, isRecord, number, string } from "../wire-values.ts";
import {
  AgyRpcError,
  classifyAgyFailure,
  classifyAgyFailureKind,
  parseAdvertisedAgyModels,
  resolveAgyCommand,
  spawnAgyProcess,
  type AgyAdvertisedModels,
  type AgyFailureKind,
} from "./agy-cli.ts";
import type { BridgeCallRecord, BridgeMcpServer, BridgeToolDefinition } from "./bridge-mcp.ts";
import { isDispatchTool, isSilentControlTool } from "./chat-tools.ts";
import { fingerprint } from "./fingerprint.ts";
import { extractProducedPathsFromToolCall } from "./outbound-images.ts";
import type {
  CliFrontSessionRecord,
  FrontDispatchAnchor,
  FrontHandoffMessage,
  FrontHandoffPacket,
  FrontStateHashes,
  FrontStateSlice,
} from "../work/ledger.ts";

export {
  AgyRpcError,
  type AgyFailureKind,
  type FrontDispatchAnchor,
  type FrontHandoffMessage,
  type FrontHandoffPacket,
};

const EMPTY_SLICE_HASH = fingerprint("");

/**
 * Renders either the baseline non-empty dynamic state slices or an incremental fingerprint diff.
 * Non-empty -> empty transitions emit an explicit `（已清空）` marker so the model drops stale facts.
 */
export function renderFrontStateDelta(
  slices: readonly FrontStateSlice[],
  prevHashes: FrontStateHashes | undefined,
  isBaseline: boolean,
): { block: string | undefined; nextHashes: FrontStateHashes } {
  const nextHashes: FrontStateHashes = {};
  for (const slice of slices) {
    nextHashes[slice.key] = slice.hash;
  }

  if (isBaseline || !prevHashes) {
    const lines = slices
      .filter(slice => slice.content !== "")
      .map(slice => `- ${slice.label}：${slice.content}`);
    return {
      block: lines.length ? `[Bot 状态基线]\n${lines.join("\n")}` : undefined,
      nextHashes,
    };
  }

  const changedLines: string[] = [];
  for (const slice of slices) {
    const prevHash = prevHashes[slice.key];
    if (prevHash === slice.hash) continue;
    if (slice.content !== "") {
      changedLines.push(`- ${slice.label}：${slice.content}`);
    } else if (prevHash !== undefined && prevHash !== EMPTY_SLICE_HASH) {
      changedLines.push(`- ${slice.label}：（已清空）`);
    }
  }
  return {
    block: changedLines.length ? `[Bot 状态更新]\n${changedLines.join("\n")}` : undefined,
    nextHashes,
  };
}

export type AgyOpenMode = "reused_live" | "resumed_persisted" | "created_fresh";
export type AgySessionHealth = "idle_unspawned" | "opening" | "healthy" | "poisoned" | "closed";
export type AgyProtocolCapabilities = {
  supportsSystemPromptAppend: boolean;
  supportsSessionResume: boolean;
  supportsSessionClose: boolean;
};
export type AgyUsageUpdate = {
  used: number;
  size?: number;
};
export type AgyOpenResult = {
  sessionId: string;
  openMode: AgyOpenMode;
  generation: number;
  systemPromptApplied: boolean;
  advertisedModels?: readonly string[];
  currentModel?: string;
};

export type AgyRuntimeOptions = {
  warmDebounceMs?: number;
  frontIdleMs?: number;
  frontMaxProcessAgeMs?: number;
  frontMaxSessionTurns?: number;
  frontMaxSessionDeltaTokens?: number;
  frontMaxSessionTotalTokens?: number;
  frontHardDeltaTokens?: number;
  frontFallbackMaxChars?: number;
  frontStaleGapMs?: number;
  frontHeavyReviewDeltaTokens?: number;
  breakerWindowMs?: number;
  breakerThreshold?: number;
  breakerCooldownsMs?: readonly number[];
  catalogRefreshMinIntervalMs?: number;
  workerRecoveryBackoffMs?: number;
};

export type FrontContextBudgetConfig = {
  maxTurns: number;
  maxDeltaTokens: number;
  maxTotalTokens: number;
  hardDeltaTokens: number;
  fallbackMaxChars: number;
  staleGapMs: number;
  heavyReviewDeltaTokens: number;
};

export type FrontRotationReason =
  | "rotation_pending"
  | "contract_changed"
  | "stale_gap"
  | "max_turns"
  | "max_delta_tokens"
  | "max_total_tokens"
  | "fallback_max_chars"
  | "heavy_review";

export type FrontRotationDecision = {
  shouldRotate: boolean;
  deferred: boolean;
  reason?: FrontRotationReason;
  deltaTokens?: number;
  totalTokens?: number;
  hardLimitExceeded: boolean;
};

export type FrontContextRotateEvent = {
  scope: "front";
  threadId: string;
  modelId: string;
  mode: "pre_turn_hot" | "cold_fresh" | "idle_pre_rotate" | "warm_hot" | "warm_cold_fresh";
  reason: FrontRotationReason;
  generation: number;
  oldTurnCount: number;
  deltaTokens?: number;
  totalTokens?: number;
  durationMs: number;
};

export const DEFAULT_FRONT_CONTEXT_BUDGET: FrontContextBudgetConfig = {
  maxTurns: 10,
  maxDeltaTokens: 18_000,
  maxTotalTokens: 45_000,
  hardDeltaTokens: 35_000,
  fallbackMaxChars: 32_000,
  staleGapMs: 30 * 60_000,
  heavyReviewDeltaTokens: 10_000,
};

const FRONT_STALE_MIN_TURNS = 2;
const FRONT_STALE_MIN_DELTA_TOKENS = 4_000;
const FRONT_STALE_MIN_FALLBACK_CHARS = 7_000;
export const HANDOFF_PACKET_MAX_CHARS = 4_000;
const HANDOFF_PACKET_HEADER =
  "[会话窗口交接摘要] 本窗口已精简重启，仅载入近期对话与当前工作态；无需重复回答旧消息。若用户提及更早讨论细节、旧决定或已结束事项，请直接调用 history_search 检索原文。";

export function isPendingStopConfirmationMessage(text: string): boolean {
  const normalized = text.replace(/\s+/g, "");
  return (
    normalized.includes("确定要停止吗") ||
    normalized.includes("确认要停止吗") ||
    /已经开始了.*(?:确定|确认).*(?:停止|取消)/.test(normalized)
  );
}

function computeDeltaTokens(baseTokens: number | undefined, lastUsedTokens: number | undefined): number | undefined {
  if (baseTokens === undefined || lastUsedTokens === undefined) return undefined;
  return Math.max(0, lastUsedTokens - baseTokens);
}

function isHardLimitExceeded(
  deltaTokens: number | undefined,
  estimatedChars: number,
  budget: FrontContextBudgetConfig,
): boolean {
  if (deltaTokens !== undefined) {
    return budget.hardDeltaTokens > 0 && deltaTokens >= budget.hardDeltaTokens;
  }
  if (budget.fallbackMaxChars <= 0 || budget.hardDeltaTokens <= 0) return false;
  const ratio = budget.maxDeltaTokens > 0 ? budget.hardDeltaTokens / budget.maxDeltaTokens : 2;
  return estimatedChars >= Math.round(budget.fallbackMaxChars * Math.max(1, ratio));
}

export function evaluateFrontContextBudget(input: {
  persisted: {
    sessionId?: string;
    turnCount?: number;
    baseTokens?: number;
    lastUsedTokens?: number;
    estimatedChars?: number;
    lastActiveAt?: number;
    systemContractHash?: string;
    rotationPending?: boolean;
  };
  systemContractHash?: string;
  now?: number;
  guardActive?: boolean;
  budget?: Partial<FrontContextBudgetConfig>;
}): FrontRotationDecision {
  const budget: FrontContextBudgetConfig = { ...DEFAULT_FRONT_CONTEXT_BUDGET, ...input.budget };
  const { persisted } = input;
  if (!persisted.sessionId) {
    return { shouldRotate: false, deferred: false, hardLimitExceeded: false };
  }

  const turns = persisted.turnCount ?? 0;
  const deltaTokens = computeDeltaTokens(persisted.baseTokens, persisted.lastUsedTokens);
  const totalTokens = persisted.lastUsedTokens;
  const estimatedChars = persisted.estimatedChars ?? 0;
  const hardLimitExceeded = isHardLimitExceeded(deltaTokens, estimatedChars, budget);

  // Structural contract changes (Bot rename / AGENTS.md edit) always rotate immediately.
  if (
    persisted.systemContractHash !== undefined &&
    input.systemContractHash !== undefined &&
    persisted.systemContractHash !== input.systemContractHash
  ) {
    return {
      shouldRotate: true,
      deferred: false,
      reason: "contract_changed",
      ...(deltaTokens !== undefined ? { deltaTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      hardLimitExceeded,
    };
  }

  if (turns <= 0) {
    return {
      shouldRotate: false,
      deferred: false,
      ...(deltaTokens !== undefined ? { deltaTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      hardLimitExceeded: false,
    };
  }

  const now = input.now ?? Date.now();
  let reason: FrontRotationReason | undefined;

  const staleEnoughActivity =
    turns >= FRONT_STALE_MIN_TURNS ||
    (deltaTokens !== undefined ? deltaTokens >= FRONT_STALE_MIN_DELTA_TOKENS : estimatedChars >= FRONT_STALE_MIN_FALLBACK_CHARS);
  if (
    persisted.lastActiveAt !== undefined &&
    budget.staleGapMs > 0 &&
    now - persisted.lastActiveAt >= budget.staleGapMs &&
    staleEnoughActivity
  ) {
    reason = "stale_gap";
  } else if (totalTokens !== undefined && budget.maxTotalTokens > 0 && totalTokens >= budget.maxTotalTokens) {
    reason = "max_total_tokens";
  } else if (deltaTokens !== undefined && budget.maxDeltaTokens > 0 && deltaTokens >= budget.maxDeltaTokens) {
    reason = "max_delta_tokens";
  } else if (deltaTokens === undefined && budget.fallbackMaxChars > 0 && estimatedChars >= budget.fallbackMaxChars) {
    reason = "fallback_max_chars";
  } else if (budget.maxTurns > 0 && turns >= budget.maxTurns) {
    reason = "max_turns";
  } else if (persisted.rotationPending === true) {
    reason = "rotation_pending";
  }

  if (!reason) {
    return {
      shouldRotate: false,
      deferred: false,
      ...(deltaTokens !== undefined ? { deltaTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      hardLimitExceeded,
    };
  }

  if (input.guardActive && !hardLimitExceeded) {
    return {
      shouldRotate: false,
      deferred: true,
      reason,
      ...(deltaTokens !== undefined ? { deltaTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      hardLimitExceeded: false,
    };
  }

  return {
    shouldRotate: true,
    deferred: false,
    reason,
    ...(deltaTokens !== undefined ? { deltaTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    hardLimitExceeded,
  };
}

export function evaluatePostTurnRotation(input: {
  turnCount: number;
  baseTokens?: number;
  lastUsedTokens?: number;
  estimatedChars: number;
  prevRotationPending?: boolean;
  calls: readonly BridgeCallRecord[];
  budget?: Partial<FrontContextBudgetConfig>;
}): {
  shouldMarkPending: boolean;
  reason?: FrontRotationReason;
  deltaTokens?: number;
  totalTokens?: number;
  hardLimitExceeded: boolean;
} {
  const budget: FrontContextBudgetConfig = { ...DEFAULT_FRONT_CONTEXT_BUDGET, ...input.budget };
  const deltaTokens = computeDeltaTokens(input.baseTokens, input.lastUsedTokens);
  const totalTokens = input.lastUsedTokens;
  const hardLimitExceeded = isHardLimitExceeded(deltaTokens, input.estimatedChars, budget);

  const acceptedReview = input.calls.some(
    call => !call.isError && call.name === "work_review" && call.args?.accepted === true,
  );
  const calledAsk = input.calls.some(call => !call.isError && call.name === "ask");
  const heavyReviewHit =
    acceptedReview &&
    !calledAsk &&
    budget.heavyReviewDeltaTokens > 0 &&
    (deltaTokens !== undefined
      ? deltaTokens >= budget.heavyReviewDeltaTokens
      : input.estimatedChars >= Math.round(budget.heavyReviewDeltaTokens * 1.75));

  let reason: FrontRotationReason | undefined;
  if (totalTokens !== undefined && budget.maxTotalTokens > 0 && totalTokens >= budget.maxTotalTokens) {
    reason = "max_total_tokens";
  } else if (deltaTokens !== undefined && budget.maxDeltaTokens > 0 && deltaTokens >= budget.maxDeltaTokens) {
    reason = "max_delta_tokens";
  } else if (deltaTokens === undefined && budget.fallbackMaxChars > 0 && input.estimatedChars >= budget.fallbackMaxChars) {
    reason = "fallback_max_chars";
  } else if (heavyReviewHit) {
    reason = "heavy_review";
  } else if (budget.maxTurns > 0 && input.turnCount >= budget.maxTurns) {
    reason = "max_turns";
  } else if (input.prevRotationPending) {
    reason = "rotation_pending";
  }

  return {
    shouldMarkPending: Boolean(reason),
    ...(reason ? { reason } : {}),
    ...(deltaTokens !== undefined ? { deltaTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    hardLimitExceeded,
  };
}

function truncateHandoffText(raw: string, maxChars: number): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  const chars = Array.from(compact);
  if (chars.length <= maxChars) return compact;
  const suffix = "…（已截断）";
  const keep = Math.max(1, maxChars - suffix.length);
  return `${chars.slice(0, keep).join("")}${suffix}`;
}

function formatHandoffMessageLine(message: FrontHandoffMessage, textLimit: number): string {
  const metaParts: string[] = [`msgId=${message.id}`];
  if (message.workId) metaParts.push(`workId=${message.workId}`);
  if (message.workTitle) metaParts.push(`事项=${truncateHandoffText(message.workTitle, 40)}`);
  if (message.replyToId) metaParts.push(`replyTo=${message.replyToId}`);
  if (message.files?.length) metaParts.push(`files=${message.files.slice(0, 4).join(",")}`);
  return `- [${message.at}] ${message.role}(${metaParts.join(", ")})：${truncateHandoffText(message.text, textLimit)}`;
}

/**
 * Deterministically renders a bounded (<= 4,000 chars) cross-window handoff packet with zero LLM latency.
 */
export function renderFrontHandoffPacket(
  packet: FrontHandoffPacket | undefined,
  maxChars = HANDOFF_PACKET_MAX_CHARS,
): string | undefined {
  if (!packet) return undefined;
  const hasMessages = packet.recentMessages.length > 0;
  if (!hasMessages && !packet.lastDispatchAnchor) return undefined;

  const prefixLines: string[] = [HANDOFF_PACKET_HEADER];
  if (packet.lastDispatchAnchor) {
    prefixLines.push(`最近派活锚点：${JSON.stringify(packet.lastDispatchAnchor)}`);
  }
  if (packet.hasEarlierHistory) {
    prefixLines.push("更早历史：存在更早对话记录未载入本窗口，如需引用早期讨论、旧决定或已结束事项请调用 history_search。");
  }

  const buildCandidate = (messages: readonly FrontHandoffMessage[], textLimit: number): string => {
    const lines = [...prefixLines];
    if (messages.length > 0) {
      lines.push("近期对话滑窗：");
      for (const message of messages) {
        lines.push(formatHandoffMessageLine(message, textLimit));
      }
    }
    return lines.join("\n");
  };

  const all = packet.recentMessages.slice(-8);
  let rendered = buildCandidate(all, 280);
  if (rendered.length <= Math.min(3_200, maxChars)) {
    return rendered;
  }

  const trimmed6 = all.slice(-6);
  rendered = buildCandidate(trimmed6, 280);
  if (rendered.length <= Math.min(3_600, maxChars)) {
    return rendered;
  }

  rendered = buildCandidate(trimmed6, 180);
  if (rendered.length <= maxChars) {
    return rendered;
  }

  // Progressively trim oldest messages and per-message text limit to strictly honor maxChars.
  for (const count of [6, 5, 4, 3, 2, 1]) {
    for (const limit of [140, 100, 72, 48]) {
      rendered = buildCandidate(all.slice(-count), limit);
      if (rendered.length <= maxChars) return rendered;
    }
  }

  return Array.from(rendered).slice(0, maxChars).join("");
}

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

const DEFAULT_BREAKER_WINDOW_MS = 5 * 60_000;
const DEFAULT_BREAKER_THRESHOLD = 2;
const DEFAULT_BREAKER_COOLDOWNS_MS = [60_000, 180_000, 300_000] as const;
const DEFAULT_CATALOG_REFRESH_MIN_INTERVAL_MS = 30_000;
const DEFAULT_WORKER_RECOVERY_BACKOFF_MS = 2_000;
const MAX_WORKER_SIDE_EFFECT_RECOVERIES = 2;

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

export type AgyPromptPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type AgyWorkerToolLog = {
  entryId: number;
  tool: string;
  text: string;
  isError: boolean;
  timestamp: number;
};

type AgyWorkerInput = {
  inputId: string;
  text: string;
  state: "queued" | "running" | "done";
  output: string;
};

type AgyWorkerRecord = {
  assignmentId: string;
  brief: Brief;
  model: string;
  sessionId?: string;
  ref?: SessionRef;
  inputs: AgyWorkerInput[];
  reports: Report[];
  toolLogs: AgyWorkerToolLog[];
  cancelled: boolean;
  turnCount: number;
  modelRecoveryCount?: number;
  lastRecoveredAt?: number;
};

export interface AgyRuntimeHost {
  readonly dataDir: string;
  readonly bridgeMcp: BridgeMcpServer;
  env(): NodeJS.ProcessEnv;
  tmpFolder(): string;
  workingContext(conversationId: string): Promise<WorkingContext>;
  findMessage(messageId: string, threadId: string): Promise<Message | undefined>;
  frontToolsFor(conversationId: string, getTaskId: () => string): BridgeToolDefinition[];
  workerToolsFor(conversationId: string, getTaskId: () => string): BridgeToolDefinition[];
  frontSystemContract(botId: string): Promise<{ text: string; hash: string }>;
  workerSystemContract(brief: Brief): string;
  getFrontSessionState(
    threadId: string,
    options?: { excludeMessageIds?: readonly string[] },
  ): Promise<{
    sessionId?: string;
    model?: string;
    turnCount?: number;
    recentContext?: string;
    handoffPacket?: FrontHandoffPacket;
    hasOpenAttentions?: boolean;
    pendingStopConfirmation?: boolean;
    baseTokens?: number;
    lastUsedTokens?: number;
    estimatedChars?: number;
    lastActiveAt?: number;
    systemContractHash?: string;
    stateHashes?: FrontStateHashes;
    lastBoardEmpty?: boolean;
    rotationPending?: boolean;
  }>;
  saveFrontSessionState(
    threadId: string,
    state: Omit<CliFrontSessionRecord, "engine">,
  ): Promise<void>;
  clearFrontSessionState?: (threadId: string) => Promise<void>;
  resolveBotAntigravityModel?: (botId: string) => Promise<string | undefined>;
  requestCatalogRefresh?: (agentId: LocalAgentId) => void;
  onUnavailableModelsChanged?: (agentId: LocalAgentId, unavailable: readonly string[]) => void;
  projectFrontLive(
    threadId: string,
    state: { typing: boolean; activity?: ChatActivity; tools?: ChatToolProgress; error?: string },
  ): Promise<void>;
  commitFrontTurn(
    threadId: string,
    outcome: {
      botId: string;
      requestId: string;
      userMessageIds: string[];
      finalText: string;
      calls: BridgeCallRecord[];
      producedPaths?: string[];
      outputTexts?: string[];
      aborted: boolean;
      error?: string;
    },
  ): Promise<void>;
  onFrontTurnIdle?: (threadId: string) => void;
  onAdvertisedModels?: (models: readonly string[]) => void;
  syncWorkerProgress(assignmentId: string, progress: string): Promise<void>;
  isWorkerWaiting(assignmentId: string, workId: string): Promise<boolean>;
  workerArtifacts(workId: string): Promise<Report["evidence"]>;
}

const FRONT_IDLE_MS = 15 * 60_000;
const FRONT_MAX_PROCESS_AGE_MS = 30 * 60_000;
const FRONT_WARM_DEBOUNCE_MS = 300;
const READ_ONLY_TOOLS = new Set([
  "view_file",
  "read_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "list_resources",
  "read_resource",
]);
const WEB_READ_TOOLS = new Set(["search_web", "read_url_content"]);
const WRITE_FILE_TOOLS = new Set([
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
  "write",
  "edit",
  "apply_patch",
]);
const WORKER_SAFE_BUILTIN_TOOLS = new Set([
  ...READ_ONLY_TOOLS,
  "run_command",
  "command_status",
  "send_command_input",
  "manage_task",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "wait",
  "wait_5_seconds",
  "finish",
]);

function normalizeToolDisplayName(rawName: string, rawArgs: unknown): string {
  const trimmed = rawName.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (trimmed.startsWith("mcp__deepbot__")) {
    return trimmed.slice("mcp__deepbot__".length).slice(0, 64) || "tool";
  }
  if (trimmed.startsWith("mcp_deepbot_")) {
    return trimmed.slice("mcp_deepbot_".length).slice(0, 64) || "tool";
  }
  if (trimmed === "call_mcp_tool" && isRecord(rawArgs) && string(rawArgs.ToolName)) {
    return rawArgs.ToolName.trim().slice(0, 64) || "tool";
  }
  return (trimmed || "tool").slice(0, 64);
}

function isDeepBotMcpTool(rawName: string, rawArgs: unknown): boolean {
  if (rawName.startsWith("mcp_deepbot_") || rawName.startsWith("mcp__deepbot__")) return true;
  if (rawName === "call_mcp_tool" && isRecord(rawArgs) && rawArgs.ServerName === "deepbot") {
    return true;
  }
  return false;
}

function extractCandidatePaths(rawInput: unknown, locations: unknown): string[] {
  const found: string[] = [];
  if (isRecord(rawInput)) {
    for (const key of ["Path", "TargetFile", "SearchPath", "DirectoryPath", "TargetDirectory", "path", "file_path"]) {
      const val = rawInput[key];
      if (string(val) && val.trim()) found.push(val.trim());
    }
  }
  if (isArray(locations)) {
    for (const loc of locations) {
      if (isRecord(loc) && string(loc.path) && loc.path.trim()) {
        found.push(loc.path.trim());
      }
    }
  }
  return found;
}

function summarizeSteps(steps: readonly { id: string; name: string; state: ChatToolStep["state"] }[]): ChatToolProgress | undefined {
  if (!steps.length) return undefined;
  const earlier = Math.max(0, steps.length - CHAT_TOOL_STEP_LIMIT);
  return {
    steps: steps.slice(earlier).map(({ name, state }) => ({ name, state })),
    ...(earlier ? { earlier } : {}),
  };
}

type PermissionChecker = (info: {
  name: string;
  rawInput: unknown;
  locations: unknown;
}) => Promise<boolean>;

const DEFAULT_PROTOCOL_CAPABILITIES: AgyProtocolCapabilities = {
  supportsSystemPromptAppend: false,
  supportsSessionResume: false,
  supportsSessionClose: false,
};

function parseAgyProtocolCapabilities(result: unknown): AgyProtocolCapabilities {
  if (!isRecord(result) || !isRecord(result.agentCapabilities)) {
    return { ...DEFAULT_PROTOCOL_CAPABILITIES };
  }
  const caps = result.agentCapabilities;
  const sessionCaps = isRecord(caps.sessionCapabilities)
    ? caps.sessionCapabilities
    : isRecord(caps.session_capabilities)
      ? caps.session_capabilities
      : undefined;
  const meta = isRecord(caps._meta) ? caps._meta : undefined;
  const agyMeta = meta && isRecord(meta.antigravity) ? meta.antigravity : undefined;
  const sysPromptMeta = agyMeta && isRecord(agyMeta.systemPrompt) ? agyMeta.systemPrompt : undefined;
  return {
    supportsSystemPromptAppend: sysPromptMeta?.append === true,
    supportsSessionResume: Boolean(sessionCaps && isRecord(sessionCaps.resume)),
    supportsSessionClose: Boolean(sessionCaps && isRecord(sessionCaps.close)),
  };
}

type ActivePromptCallbacks = {
  onThought: () => void;
  onToolUpdate: (step: {
    id: string;
    name: string;
    rawName?: string;
    state: ChatToolStep["state"];
    rawArgs?: unknown;
    locations?: unknown;
    rawOutput?: unknown;
  }) => void;
  onReplyChunk: (chunk: string) => void;
  onUsageUpdate?: (usage: AgyUsageUpdate) => void;
};

export class AgyAcpSession {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextRpcId = 1;
  private readonly pending = new Map<
    number,
    {
      method: string;
      modelId: string;
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly cachedToolCalls = new Map<string, { name: string; rawInput: unknown; locations: unknown; rawOutput: unknown }>();
  private loading = false;
  private _health: AgySessionHealth = "idle_unspawned";
  private _generation = 0;
  private _spawnedAt = 0;
  private _closedByHost = false;
  private _catalogSuspect = false;
  private _capabilities: AgyProtocolCapabilities = { ...DEFAULT_PROTOCOL_CAPABILITIES };
  private _systemPromptApplied = false;
  private stderrTail = "";
  private advertisedModels: readonly string[] | undefined;
  private serverDefaultModelId: string | undefined;
  sessionId: string | undefined;
  appliedModel = "";
  activeCallbacks: ActivePromptCallbacks | undefined;
  private readonly checkPermission: PermissionChecker;

  constructor(checkPermission: PermissionChecker) {
    this.checkPermission = checkPermission;
  }

  get health(): AgySessionHealth {
    return this._health;
  }

  get generation(): number {
    return this._generation;
  }

  get spawnedAt(): number {
    return this._spawnedAt;
  }

  get closedByHost(): boolean {
    return this._closedByHost;
  }

  get catalogSuspect(): boolean {
    return this._catalogSuspect;
  }

  get capabilities(): Readonly<AgyProtocolCapabilities> {
    return this._capabilities;
  }

  get systemPromptApplied(): boolean {
    return this._systemPromptApplied;
  }

  processAgeMs(now = Date.now()): number {
    return this._spawnedAt > 0 ? Math.max(0, now - this._spawnedAt) : 0;
  }

  isAlive(): boolean {
    return (this._health === "opening" || this._health === "healthy") && this.child !== undefined;
  }

  isHealthy(): boolean {
    return this._health === "healthy" && this.child !== undefined && this.sessionId !== undefined;
  }

  markPoisoned(): void {
    if (this._health !== "closed") {
      this._health = "poisoned";
    }
  }

  async ensureOpen(options: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    additionalDirectories: string[];
    mcpServer: {
      type: "http";
      name: string;
      url: string;
      headers: { name: string; value: string }[];
    };
    resumeSessionId?: string;
    systemPromptAppend?: string;
    modelId: string;
    onAdvertisedModels?: (models: readonly string[]) => void;
    onResumeFallback?: () => void;
  }): Promise<AgyOpenResult> {
    const targetModel = options.modelId.trim() || "default";

    if (this.isHealthy() && this.sessionId) {
      if (targetModel === "default" && this.appliedModel !== "") {
        // agy 1.5.22 rejects "default" in session/set_model (-32602); switch to the advertised default or respawn.
        if (this.serverDefaultModelId) {
          if (this.appliedModel !== this.serverDefaultModelId) {
            await this.request(
              "session/set_model",
              { sessionId: this.sessionId, modelId: this.serverDefaultModelId },
              20_000,
              this.serverDefaultModelId,
            );
          }
          this.appliedModel = "";
          return this.buildOpenResult("reused_live");
        }
        this.kill({ byHost: true });
      } else {
        this.assertModelAdvertised(targetModel, false);
        if (targetModel !== "default" && this.appliedModel !== targetModel) {
          await this.request(
            "session/set_model",
            { sessionId: this.sessionId, modelId: targetModel },
            20_000,
            targetModel,
          );
          this.appliedModel = targetModel;
        }
        return this.buildOpenResult("reused_live");
      }
    }

    if (this.child) {
      this.kill({ byHost: false });
    }
    this._health = "opening";
    this._closedByHost = false;

    try {
      await this.spawnProcess(options.env, options.cwd, targetModel);
      let openMode: AgyOpenMode = "created_fresh";
      let advertised: AgyAdvertisedModels = {};

      if (options.resumeSessionId) {
        this.loading = true;
        try {
          const resumeParams = {
            sessionId: options.resumeSessionId,
            cwd: resolve(options.cwd),
            mcpServers: [options.mcpServer],
            additionalDirectories: options.additionalDirectories,
          };
          let loaded: unknown;
          if (this._capabilities.supportsSessionResume) {
            try {
              loaded = await this.request("session/resume", resumeParams, 30_000, targetModel);
            } catch (resumeErr) {
              if (this.isFatalOpenError(resumeErr)) throw resumeErr;
              if (resumeErr instanceof AgyRpcError && resumeErr.code === -32601) {
                loaded = await this.request("session/load", resumeParams, 30_000, targetModel);
              } else {
                throw resumeErr;
              }
            }
          } else {
            loaded = await this.request("session/load", resumeParams, 30_000, targetModel);
          }
          advertised = parseAdvertisedAgyModels(loaded);
          this.sessionId = options.resumeSessionId;
          openMode = "resumed_persisted";
        } catch (err) {
          this.sessionId = undefined;
          if (this.isFatalOpenError(err)) {
            throw err;
          }
          options.onResumeFallback?.();
        } finally {
          this.loading = false;
        }
      }

      if (!this.sessionId) {
        const sysMeta = this.buildSystemPromptMeta(options.systemPromptAppend);
        const created = await this.request(
          "session/new",
          {
            cwd: resolve(options.cwd),
            mcpServers: [options.mcpServer],
            additionalDirectories: options.additionalDirectories,
            ...sysMeta,
          },
          30_000,
          targetModel,
        );
        if (!isRecord(created) || !string(created.sessionId)) {
          throw this.makeRpcError({
            message: "反重力 ACP 未返回有效的 sessionId",
            method: "session/new",
            modelId: targetModel,
          });
        }
        advertised = parseAdvertisedAgyModels(created);
        this.sessionId = created.sessionId;
        this._systemPromptApplied = Boolean(sysMeta._meta);
        openMode = "created_fresh";
      }

      this.applyAdvertisedModels(advertised, options.onAdvertisedModels);
      this.assertModelAdvertised(targetModel, true);

      if (targetModel !== "default") {
        await this.request(
          "session/set_model",
          { sessionId: this.sessionId, modelId: targetModel },
          20_000,
          targetModel,
        );
        this.appliedModel = targetModel;
      } else {
        this.appliedModel = "";
      }

      this._health = "healthy";
      return this.buildOpenResult(openMode);
    } catch (error) {
      // Any opening step failure atomically tears down the half-initialized child process.
      this.kill({ byHost: this._closedByHost });
      throw error;
    }
  }

  /**
   * Rotates to a clean new session on the SAME warm `agy acp` process (~8–10 ms, zero process respawn).
   * Atomically destroys the process on any RPC error so callers can fall back to standard self-healing.
   */
  async rotateSession(options: {
    cwd: string;
    additionalDirectories: string[];
    mcpServer: {
      type: "http";
      name: string;
      url: string;
      headers: { name: string; value: string }[];
    };
    modelId: string;
    systemPromptAppend?: string;
    onAdvertisedModels?: (models: readonly string[]) => void;
  }): Promise<AgyOpenResult> {
    const targetModel = options.modelId.trim() || "default";
    if (!this.isHealthy() || !this.sessionId) {
      throw this.makeRpcError({
        message: "反重力会话未就绪，无法热轮换",
        method: "session/new",
        modelId: targetModel,
        processCrashed: true,
      });
    }

    const prevSessionId = this.sessionId;
    try {
      if (this._capabilities.supportsSessionClose && prevSessionId) {
        await this.request("session/close", { sessionId: prevSessionId }, 5_000, targetModel).catch(() => {});
      }
      const sysMeta = this.buildSystemPromptMeta(options.systemPromptAppend);
      const created = await this.request(
        "session/new",
        {
          cwd: resolve(options.cwd),
          mcpServers: [options.mcpServer],
          additionalDirectories: options.additionalDirectories,
          ...sysMeta,
        },
        30_000,
        targetModel,
      );
      if (!isRecord(created) || !string(created.sessionId)) {
        throw this.makeRpcError({
          message: "反重力 ACP 热轮换未返回有效的 sessionId",
          method: "session/new",
          modelId: targetModel,
        });
      }
      const advertised = parseAdvertisedAgyModels(created);
      this.sessionId = created.sessionId;
      this._systemPromptApplied = Boolean(sysMeta._meta);
      this.applyAdvertisedModels(advertised, options.onAdvertisedModels);
      this.assertModelAdvertised(targetModel, false);

      if (targetModel !== "default") {
        await this.request(
          "session/set_model",
          { sessionId: this.sessionId, modelId: targetModel },
          20_000,
          targetModel,
        );
        this.appliedModel = targetModel;
      } else {
        this.appliedModel = "";
      }

      this._health = "healthy";
      return this.buildOpenResult("created_fresh");
    } catch (error) {
      this.kill({ byHost: this._closedByHost });
      throw error;
    }
  }

  private isFatalOpenError(err: unknown): boolean {
    return (
      !this.isAlive() ||
      (err instanceof AgyRpcError &&
        (err.failureKind === "cancelled_by_host" ||
          err.failureKind === "auth_error" ||
          err.failureKind === "process_crashed"))
    );
  }

  private buildSystemPromptMeta(
    append?: string,
  ): { _meta?: { antigravity: { systemPrompt: { append: string } } } } {
    if (!this._capabilities.supportsSystemPromptAppend || !append || !append.trim()) {
      return {};
    }
    return { _meta: { antigravity: { systemPrompt: { append } } } };
  }

  private applyAdvertisedModels(
    advertised: AgyAdvertisedModels,
    onAdvertisedModels?: (models: readonly string[]) => void,
  ): void {
    if (advertised.models !== undefined) {
      this.advertisedModels = advertised.models;
      if (advertised.models.length === 0) {
        this._catalogSuspect = true;
      } else {
        onAdvertisedModels?.(advertised.models);
      }
    }
    if (advertised.currentModel) {
      this.serverDefaultModelId = advertised.currentModel;
    }
  }

  private makeRpcError(params: {
    message: string;
    method: string;
    code?: number;
    data?: unknown;
    modelId?: string;
    sessionId?: string;
    processAgeMs?: number;
    failureKind?: AgyFailureKind;
    closedByHost?: boolean;
    timedOut?: boolean;
    processCrashed?: boolean;
    rejectedByAdvertisedCatalog?: boolean;
  }): AgyRpcError {
    const sid = params.sessionId ?? this.sessionId;
    return new AgyRpcError({
      ...params,
      stderrTail: this.stderrTail,
      generation: this._generation,
      processAgeMs: params.processAgeMs ?? this.processAgeMs(),
      modelId: params.modelId ?? (this.appliedModel || "default"),
      ...(sid ? { sessionId: sid } : {}),
    });
  }

  private assertModelAdvertised(targetModel: string, isFreshProcess: boolean): void {
    if (
      targetModel !== "default" &&
      this.advertisedModels &&
      this.advertisedModels.length > 0 &&
      !this.advertisedModels.includes(targetModel)
    ) {
      throw this.makeRpcError({
        message: `Unknown model ID: ${targetModel}`,
        method: "session/set_model",
        code: -32602,
        modelId: targetModel,
        failureKind: "model_not_found",
        rejectedByAdvertisedCatalog: isFreshProcess,
      });
    }
  }

  private buildOpenResult(openMode: AgyOpenMode): AgyOpenResult {
    return {
      sessionId: this.sessionId!,
      openMode,
      generation: this._generation,
      systemPromptApplied: this._systemPromptApplied,
      ...(this.advertisedModels ? { advertisedModels: this.advertisedModels } : {}),
      ...(this.serverDefaultModelId ? { currentModel: this.serverDefaultModelId } : {}),
    };
  }

  async prompt(parts: AgyPromptPart[], callbacks: ActivePromptCallbacks): Promise<{ stopReason?: string }> {
    if (!this.isHealthy() || !this.sessionId) {
      throw this.makeRpcError({
        message: "反重力会话尚未就绪",
        method: "session/prompt",
        processCrashed: true,
      });
    }
    this.activeCallbacks = callbacks;
    this.cachedToolCalls.clear();
    try {
      const result = await this.request(
        "session/prompt",
        { sessionId: this.sessionId, prompt: parts },
        0,
        this.appliedModel || "default",
      );
      return {
        ...(isRecord(result) && string(result.stopReason) ? { stopReason: result.stopReason } : {}),
      };
    } finally {
      if (this.activeCallbacks === callbacks) {
        this.activeCallbacks = undefined;
      }
    }
  }

  cancelTurn(): void {
    if (!this.child || !this.isAlive() || !this.sessionId) return;
    this.sendRaw({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionId },
    });
  }

  kill(options?: { byHost?: boolean; message?: string }): void {
    const byHost = options?.byHost ?? true;
    this._closedByHost = byHost;
    this._health = "closed";
    const sessionId = this.sessionId;
    const processAgeMs = this.processAgeMs();
    this.sessionId = undefined;
    this.appliedModel = "";
    this.advertisedModels = undefined;
    this.serverDefaultModelId = undefined;
    this._catalogSuspect = false;
    this._capabilities = { ...DEFAULT_PROTOCOL_CAPABILITIES };
    this._systemPromptApplied = false;
    const proc = this.child;
    this.child = undefined;
    for (const waiter of this.pending.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(
        this.makeRpcError({
          message: options?.message ?? "反重力会话已关闭",
          method: waiter.method,
          processAgeMs,
          modelId: waiter.modelId,
          ...(sessionId ? { sessionId } : {}),
          closedByHost: byHost,
          processCrashed: !byHost,
        }),
      );
    }
    this.pending.clear();
    if (proc && !proc.killed) {
      proc.kill();
    }
  }

  private async spawnProcess(env: NodeJS.ProcessEnv, cwd: string, modelId: string): Promise<void> {
    const command = resolveAgyCommand(env);
    const child = spawnAgyProcess(command, ["acp", "--include-default-customizations=false"], {
      cwd,
      env,
    });
    this.child = child;
    this._generation += 1;
    this._spawnedAt = Date.now();
    this.sessionId = undefined;
    this.appliedModel = "";
    this.advertisedModels = undefined;
    this.serverDefaultModelId = undefined;
    this._catalogSuspect = false;
    this._capabilities = { ...DEFAULT_PROTOCOL_CAPABILITIES };
    this._systemPromptApplied = false;
    this.stderrTail = "";
    const outDec = new StringDecoder("utf8");
    const errDec = new StringDecoder("utf8");
    let buffer = "";

    const onExit = (reason?: Error) => {
      if (this.child !== child) return;
      this.child = undefined;
      const byHost = this._closedByHost;
      const sessionId = this.sessionId;
      const processAgeMs = this.processAgeMs();
      this._health = "closed";
      this.sessionId = undefined;
      this.appliedModel = "";
      const detail = reason ? errorMessage(reason) : this.stderrTail.trim().split("\n").at(-1) || "反重力进程已退出";
      for (const waiter of this.pending.values()) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.reject(
          this.makeRpcError({
            message: detail,
            method: waiter.method,
            processAgeMs,
            modelId: waiter.modelId,
            ...(sessionId ? { sessionId } : {}),
            closedByHost: byHost,
            processCrashed: !byHost,
          }),
        );
      }
      this.pending.clear();
    };

    child.stdin.on("error", err => onExit(err));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + errDec.write(chunk)).slice(-16_000);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += outDec.write(chunk);
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(trimmed); } catch { continue; }
        void this.onFrame(parsed);
      }
    });
    child.once("error", err => onExit(err));
    child.once("close", () => onExit());

    const initResult = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 25_000, modelId);
    this._capabilities = parseAgyProtocolCapabilities(initResult);
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child || !this.isAlive() || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Stdin error listener transitions the session cleanly.
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    modelId = this.appliedModel || "default",
  ): Promise<unknown> {
    if (!this.child || !this.isAlive()) {
      return Promise.reject(
        this.makeRpcError({
          message: "反重力进程未运行",
          method,
          modelId,
          closedByHost: this._closedByHost,
          processCrashed: !this._closedByHost,
        }),
      );
    }
    const id = this.nextRpcId++;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            rejectPromise(
              this.makeRpcError({
                message: `反重力 ${method} 请求超时`,
                method,
                modelId,
                timedOut: true,
              }),
            );
          }, timeoutMs)
        : undefined;
      this.pending.set(id, {
        method,
        modelId,
        resolve: resolvePromise,
        reject: rejectPromise,
        ...(timer ? { timer } : {}),
      });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  private async onFrame(raw: unknown): Promise<void> {
    if (!isRecord(raw)) return;
    if (!string(raw.method) && number(raw.id)) {
      const waiter = this.pending.get(raw.id);
      if (!waiter) return;
      this.pending.delete(raw.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (isRecord(raw.error)) {
        const code = number(raw.error.code) ? raw.error.code : undefined;
        const message = string(raw.error.message) ? raw.error.message : "反重力 ACP 错误";
        waiter.reject(
          this.makeRpcError({
            message,
            method: waiter.method,
            ...(code !== undefined ? { code } : {}),
            ...(raw.error.data !== undefined ? { data: raw.error.data } : {}),
            modelId: waiter.modelId,
          }),
        );
      } else {
        waiter.resolve(raw.result);
      }
      return;
    }
    if (raw.method === "session/update") {
      if (this.loading) return;
      const params = isRecord(raw.params) ? raw.params : undefined;
      if (!params || params.sessionId !== this.sessionId) return;
      const update = isRecord(params.update) ? params.update : undefined;
      if (!update || !string(update.sessionUpdate)) return;
      const kind = update.sessionUpdate;
      if (kind === "config_option_update" && isArray(update.configOptions)) {
        const modelOpt = update.configOptions.find(
          opt => isRecord(opt) && (opt.id === "model" || opt.category === "model"),
        );
        if (isRecord(modelOpt) && isArray(modelOpt.options) && modelOpt.options.length === 0) {
          this._catalogSuspect = true;
        }
        return;
      }
      if (kind === "usage_update" && number(update.used)) {
        this.activeCallbacks?.onUsageUpdate?.({
          used: update.used,
          ...(number(update.size) ? { size: update.size } : {}),
        });
        return;
      }
      if (kind === "agent_thought_chunk") {
        this.activeCallbacks?.onThought();
        return;
      }
      if (kind === "agent_message_chunk" && isRecord(update.content) && string(update.content.text)) {
        this.activeCallbacks?.onReplyChunk(update.content.text);
        return;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        const callId = string(update.toolCallId) ? update.toolCallId : `call-${randomUUID()}`;
        const rawName = string(update.name) ? update.name : string(update.title) ? update.title : "tool";
        const rawArgs = update.args ?? update.rawInput;
        const locations = update.locations;
        const rawOutput = update.rawOutput !== undefined ? update.rawOutput : update.content;
        const prev = this.cachedToolCalls.get(callId);
        const mergedName = rawName !== "tool" ? rawName : prev?.name ?? "tool";
        const mergedInput = rawArgs !== undefined ? rawArgs : prev?.rawInput;
        const mergedLocations = locations !== undefined ? locations : prev?.locations;
        const mergedOutput = rawOutput !== undefined ? rawOutput : prev?.rawOutput;
        this.cachedToolCalls.set(callId, {
          name: mergedName,
          rawInput: mergedInput,
          locations: mergedLocations,
          rawOutput: mergedOutput,
        });
        if (isDeepBotMcpTool(mergedName, mergedInput)) {
          // BridgeMcpServer directly reports exact DeepBot MCP tool start/finish states.
          return;
        }
        if (mergedName === "call_mcp_tool" && (!isRecord(mergedInput) || !string(mergedInput.ServerName))) {
          // Wait for ServerName so DeepBot MCP calls (especially pass) don't flash as generic tools.
          return;
        }
        const statusStr = string(update.status) ? update.status : "running";
        const state: ChatToolStep["state"] =
          statusStr === "completed" || statusStr === "done" || statusStr === "succeeded"
            ? "done"
            : statusStr === "failed" || statusStr === "error" || statusStr === "cancelled"
              ? "failed"
              : "running";
        this.activeCallbacks?.onToolUpdate({
          id: callId,
          name: normalizeToolDisplayName(mergedName, mergedInput),
          rawName: mergedName,
          state,
          rawArgs: mergedInput,
          locations: mergedLocations,
          rawOutput: mergedOutput,
        });
      }
      return;
    }
    if (raw.method === "session/request_permission" && (number(raw.id) || string(raw.id))) {
      const rpcId = raw.id;
      const params = isRecord(raw.params) ? raw.params : {};
      const toolObj = isRecord(params.toolCall) ? params.toolCall : {};
      const callId = string(toolObj.toolCallId) ? toolObj.toolCallId : "";
      const cached = callId ? this.cachedToolCalls.get(callId) : undefined;
      const name = string(toolObj.name)
        ? toolObj.name
        : cached?.name ?? (string(toolObj.title) ? toolObj.title : "");
      const rawInput = toolObj.rawInput !== undefined ? toolObj.rawInput : toolObj.args ?? cached?.rawInput;
      const locations = toolObj.locations !== undefined ? toolObj.locations : cached?.locations;
      const options = isArray(params.options) ? params.options : [];
      let allowed = false;
      try {
        allowed = await this.checkPermission({ name, rawInput, locations });
      } catch {
        allowed = false;
      }
      const chosen = allowed
        ? options.find(opt => isRecord(opt) && (opt.kind === "allow_once" || opt.kind === "allow_always") && string(opt.optionId))
        : options.find(opt => isRecord(opt) && opt.kind === "reject_once" && string(opt.optionId));
      const outcome = isRecord(chosen) && string(chosen.optionId)
        ? { outcome: "selected", optionId: chosen.optionId }
        : { outcome: "cancelled" };
      this.sendRaw({ jsonrpc: "2.0", id: rpcId, result: { outcome } });
    }
  }
}

type FrontSessionSlot = {
  threadId: string;
  botId: string;
  conversationId: string;
  acp: AgyAcpSession;
  bridge: Awaited<ReturnType<BridgeMcpServer["openSession"]>>;
  activeTurn?: {
    taskId: string;
    requestId: string;
    hasToolCalls: boolean;
    aborted: boolean;
    settled: Promise<void>;
    producedPaths: Set<string>;
    outputTexts: string[];
  };
  idleTimer?: ReturnType<typeof setTimeout>;
};

type WorkerSessionSlot = {
  assignmentId: string;
  conversationId: string;
  acp: AgyAcpSession;
  bridge: Awaited<ReturnType<BridgeMcpServer["openSession"]>>;
  activeTaskId: string;
};

export class AgyRuntime {
  private readonly host: AgyRuntimeHost;
  private readonly options: AgyRuntimeOptions;
  private readonly frontSerial = new KeyedSerial();
  private readonly workerSerial = new KeyedSerial();
  private readonly frontSlots = new Map<string, FrontSessionSlot>();
  private readonly workerSlots = new Map<string, WorkerSessionSlot>();
  private readonly pumpingWorkers = new Set<string>();
  private readonly frontEpochs = new Map<string, number>();
  private readonly warmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeRequestIds = new Map<string, string>();
  private readonly pendingFrontCounts = new Map<string, number>();
  private readonly lastCatalogRefreshAt = new Map<LocalAgentId, number>();
  private readonly breaker: AgyModelBreaker;
  private workerStore: DurableRecords<AgyWorkerRecord> | undefined;
  private nextLogEntryId = 1;
  private closing = false;

  constructor(host: AgyRuntimeHost, options: AgyRuntimeOptions = {}) {
    this.host = host;
    this.options = options;
    const windowMs = this.resolveTimingMs(
      options.breakerWindowMs,
      "DEEPBOT_AGY_BREAKER_WINDOW_MS",
      DEFAULT_BREAKER_WINDOW_MS,
    );
    const cooldownsMs = this.resolveCooldownsMs(options.breakerCooldownsMs);
    this.breaker = new AgyModelBreaker({
      windowMs,
      ...(options.breakerThreshold !== undefined ? { threshold: options.breakerThreshold } : {}),
      cooldownsMs,
    });
  }

  private resolveCooldownsMs(explicit: readonly number[] | undefined): readonly number[] {
    if (explicit && explicit.length > 0) return explicit;
    const raw = this.host.env().DEEPBOT_AGY_BREAKER_COOLDOWN_MS;
    if (raw && raw.trim()) {
      const parsed = raw
        .split(",")
        .map(item => Number(item.trim()))
        .filter(n => Number.isFinite(n) && n >= 0);
      if (parsed.length > 0) return parsed;
    }
    return DEFAULT_BREAKER_COOLDOWNS_MS;
  }

  private catalogRefreshMinIntervalMs(): number {
    return this.resolveTimingMs(
      this.options.catalogRefreshMinIntervalMs,
      "DEEPBOT_AGY_REFRESH_THROTTLE_MS",
      DEFAULT_CATALOG_REFRESH_MIN_INTERVAL_MS,
    );
  }

  private workerRecoveryBackoffMs(): number {
    return this.resolveTimingMs(
      this.options.workerRecoveryBackoffMs,
      "DEEPBOT_AGY_WORKER_RECOVERY_BACKOFF_MS",
      DEFAULT_WORKER_RECOVERY_BACKOFF_MS,
    );
  }

  modelBreakerEntry(modelId: string, agentId: LocalAgentId = "antigravity"): Readonly<ModelBreakerEntry> | undefined {
    return this.breaker.entry(agentId, modelId);
  }

  unavailableModels(agentId: LocalAgentId = "antigravity"): string[] {
    return this.breaker.unavailableModels(agentId);
  }

  onCatalogRefreshed(agentId: LocalAgentId, concreteModels: readonly string[]): void {
    if (this.breaker.onCatalogObserved(agentId, concreteModels)) {
      this.syncUnavailableModels(agentId);
    }
  }

  onModelTestSucceeded(agentId: LocalAgentId, modelId: string): void {
    if (this.breaker.resetModel(agentId, modelId)) {
      this.syncUnavailableModels(agentId);
    }
  }

  private syncUnavailableModels(agentId: LocalAgentId = "antigravity"): void {
    this.host.onUnavailableModelsChanged?.(agentId, this.breaker.unavailableModels(agentId));
  }

  private recordModelConfirmedFailure(modelId: string, reason: string, immediateOpen = false): void {
    const recorded = this.breaker.recordConfirmedFailure("antigravity", modelId, {
      reason,
      immediateOpen,
    });
    if (recorded.unavailableChanged) this.syncUnavailableModels("antigravity");
    this.triggerCatalogRefresh("antigravity");
  }

  private triggerCatalogRefresh(agentId: LocalAgentId = "antigravity"): void {
    if (this.closing || !this.host.requestCatalogRefresh) return;
    const now = Date.now();
    const last = this.lastCatalogRefreshAt.get(agentId) ?? 0;
    if (now - last < this.catalogRefreshMinIntervalMs()) return;
    this.lastCatalogRefreshAt.set(agentId, now);
    this.host.requestCatalogRefresh(agentId);
  }

  private logRecoveryEvent(event: {
    scope: "front" | "worker";
    threadOrAssignmentId: string;
    modelId: string;
    generation: number;
    processAgeMs: number;
    failureKind: AgyFailureKind;
    hasSideEffects: boolean;
    action:
      | "recycle_and_retry_load"
      | "recycle_and_retry_new"
      | "quarantine_no_replay"
      | "quarantine_and_continue_worker"
      | "breaker_open"
      | "silent_recycle_after_terminate";
    outcome: "recovered" | "failed" | "aborted";
  }): void {
    try {
      process.stderr.write(`${JSON.stringify({ event: "agy.recovery", ...event })}\n`);
    } catch {
      // Ignore stderr write failures.
    }
  }

  private formatActionableModelError(modelId: string, error?: unknown): string {
    if (error instanceof AgyRpcError) {
      return classifyAgyFailure(error.message, {
        method: error.method,
        ...(error.code !== undefined ? { code: error.code } : {}),
        modelId,
      });
    }
    return classifyAgyFailure(`Unknown model ID: ${modelId}`, {
      method: "session/set_model",
      code: -32602,
      modelId,
    });
  }

  private async resolveWorkerModel(record: AgyWorkerRecord): Promise<string> {
    const latest = await this.host.resolveBotAntigravityModel?.(record.brief.botId);
    if (latest !== undefined && latest !== record.model) {
      record.model = latest;
      this.records.put(record);
    }
    return record.model;
  }

  private resolveTimingMs(explicit: number | undefined, envKey: string, fallback: number): number {
    if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) return explicit;
    const raw = this.host.env()[envKey];
    if (raw !== undefined && raw.trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return fallback;
  }

  private logContextRotateEvent(event: FrontContextRotateEvent): void {
    try {
      process.stderr.write(`${JSON.stringify({ event: "agy.context.rotate", ...event })}\n`);
    } catch {
      // Ignore stderr write failures.
    }
  }

  private frontContextBudget(): FrontContextBudgetConfig {
    return {
      maxTurns: this.resolveTimingMs(
        this.options.frontMaxSessionTurns,
        "DEEPBOT_AGY_FRONT_MAX_TURNS",
        DEFAULT_FRONT_CONTEXT_BUDGET.maxTurns,
      ),
      maxDeltaTokens: this.resolveTimingMs(
        this.options.frontMaxSessionDeltaTokens,
        "DEEPBOT_AGY_FRONT_MAX_DELTA_TOKENS",
        DEFAULT_FRONT_CONTEXT_BUDGET.maxDeltaTokens,
      ),
      maxTotalTokens: this.resolveTimingMs(
        this.options.frontMaxSessionTotalTokens,
        "DEEPBOT_AGY_FRONT_MAX_TOTAL_TOKENS",
        DEFAULT_FRONT_CONTEXT_BUDGET.maxTotalTokens,
      ),
      hardDeltaTokens: this.resolveTimingMs(
        this.options.frontHardDeltaTokens,
        "DEEPBOT_AGY_FRONT_HARD_DELTA_TOKENS",
        DEFAULT_FRONT_CONTEXT_BUDGET.hardDeltaTokens,
      ),
      fallbackMaxChars: this.resolveTimingMs(
        this.options.frontFallbackMaxChars,
        "DEEPBOT_AGY_FRONT_MAX_CHARS",
        DEFAULT_FRONT_CONTEXT_BUDGET.fallbackMaxChars,
      ),
      staleGapMs: this.resolveTimingMs(
        this.options.frontStaleGapMs,
        "DEEPBOT_AGY_FRONT_STALE_GAP_MS",
        DEFAULT_FRONT_CONTEXT_BUDGET.staleGapMs,
      ),
      heavyReviewDeltaTokens: this.resolveTimingMs(
        this.options.frontHeavyReviewDeltaTokens,
        "DEEPBOT_AGY_FRONT_HEAVY_REVIEW_TOKENS",
        DEFAULT_FRONT_CONTEXT_BUDGET.heavyReviewDeltaTokens,
      ),
    };
  }

  private frontIdleMs(): number {
    return this.resolveTimingMs(this.options.frontIdleMs, "DEEPBOT_AGY_FRONT_IDLE_MS", FRONT_IDLE_MS);
  }

  private frontMaxProcessAgeMs(): number {
    return this.resolveTimingMs(
      this.options.frontMaxProcessAgeMs,
      "DEEPBOT_AGY_FRONT_MAX_AGE_MS",
      FRONT_MAX_PROCESS_AGE_MS,
    );
  }

  private warmDebounceMs(): number {
    return this.resolveTimingMs(this.options.warmDebounceMs, "DEEPBOT_AGY_WARM_DEBOUNCE_MS", FRONT_WARM_DEBOUNCE_MS);
  }

  private currentFrontEpoch(threadId: string): number {
    return this.frontEpochs.get(threadId) ?? 0;
  }

  private cancelWarmTimer(threadId: string): void {
    const timer = this.warmTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.warmTimers.delete(threadId);
    }
  }

  private bumpFrontEpoch(threadId: string): number {
    this.cancelWarmTimer(threadId);
    const next = this.currentFrontEpoch(threadId) + 1;
    this.frontEpochs.set(threadId, next);
    return next;
  }

  private disposeFrontSlot(threadId: string, slot: FrontSessionSlot, byHost = true): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      delete slot.idleTimer;
    }
    slot.acp.kill({ byHost });
    slot.bridge.revoke();
    if (this.frontSlots.get(threadId) === slot) {
      this.frontSlots.delete(threadId);
    }
  }

  private disposeWorkerSlot(assignmentId: string, slot: WorkerSessionSlot, byHost = true): void {
    slot.acp.kill({ byHost });
    slot.bridge.revoke();
    if (this.workerSlots.get(assignmentId) === slot) {
      this.workerSlots.delete(assignmentId);
    }
  }

  frontSlotCount(): number {
    return this.frontSlots.size;
  }

  workerSlotCount(): number {
    return this.workerSlots.size;
  }

  frontSlotSnapshot(threadId: string): {
    health: AgySessionHealth;
    generation: number;
    sessionId?: string;
    appliedModel: string;
    spawnedAt: number;
    capabilities: Readonly<AgyProtocolCapabilities>;
    systemPromptApplied: boolean;
  } | undefined {
    const slot = this.frontSlots.get(threadId);
    if (!slot) return undefined;
    return {
      health: slot.acp.health,
      generation: slot.acp.generation,
      ...(slot.acp.sessionId ? { sessionId: slot.acp.sessionId } : {}),
      appliedModel: slot.acp.appliedModel,
      spawnedAt: slot.acp.spawnedAt,
      capabilities: { ...slot.acp.capabilities },
      systemPromptApplied: slot.acp.systemPromptApplied,
    };
  }

  private get records(): DurableRecords<AgyWorkerRecord> {
    return (this.workerStore ??= new DurableRecords<AgyWorkerRecord>(this.host.dataDir, "self-agy"));
  }

  activeRequestId(conversationId: string): string | undefined {
    return this.activeRequestIds.get(conversationId);
  }

  hasActiveFrontTurn(threadId: string): boolean {
    return Boolean(this.frontSlots.get(threadId)?.activeTurn) || (this.pendingFrontCounts.get(threadId) ?? 0) > 0;
  }

  activeFrontTurnEvidence(threadId: string): {
    producedPaths: string[];
    outputTexts: string[];
    calls: readonly BridgeCallRecord[];
  } {
    const slot = this.frontSlots.get(threadId);
    if (!slot?.activeTurn) return { producedPaths: [], outputTexts: [], calls: [] };
    return {
      producedPaths: [...slot.activeTurn.producedPaths],
      outputTexts: [...slot.activeTurn.outputTexts],
      calls: slot.bridge.peekCalls(),
    };
  }

  /** Pre-warm a Bot's foreground `agy acp` session in `<bot.workspace>` without running a prompt. */
  warmFront(input: {
    botId: string;
    threadId: string;
    conversationId: string;
    workspace: string;
    additionalDirectories: string[];
    modelId: string;
  }): void {
    if (this.closing) return;
    if (this.breaker.isOpen("antigravity", input.modelId)) return;
    this.cancelWarmTimer(input.threadId);
    const scheduledEpoch = this.currentFrontEpoch(input.threadId);
    const debounceMs = this.warmDebounceMs();
    const timer = setTimeout(() => {
      this.warmTimers.delete(input.threadId);
      if (
        this.closing ||
        this.currentFrontEpoch(input.threadId) !== scheduledEpoch ||
        this.hasActiveFrontTurn(input.threadId) ||
        this.breaker.isOpen("antigravity", input.modelId)
      ) {
        return;
      }
      void this.frontSerial.run(input.threadId, async () => {
        if (
          this.closing ||
          this.currentFrontEpoch(input.threadId) !== scheduledEpoch ||
          this.hasActiveFrontTurn(input.threadId) ||
          this.breaker.isOpen("antigravity", input.modelId)
        ) {
          return;
        }
        const slot = await this.ensureFrontSlot(input);
        if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch || this.hasActiveFrontTurn(input.threadId)) {
          if (!slot.acp.isHealthy()) this.disposeFrontSlot(input.threadId, slot, true);
          return;
        }
        try {
          const persisted = await this.host.getFrontSessionState(input.threadId);
          const systemContract = await this.host.frontSystemContract(input.botId);
          const guardActive = Boolean(persisted.hasOpenAttentions || persisted.pendingStopConfirmation);
          const budgetDecision =
            persisted.model === input.modelId
              ? evaluateFrontContextBudget({
                  persisted,
                  systemContractHash: systemContract.hash,
                  now: Date.now(),
                  guardActive,
                  budget: this.frontContextBudget(),
                })
              : { shouldRotate: false, deferred: false, hardLimitExceeded: false };
          let opened: AgyOpenResult;
          if (budgetDecision.shouldRotate && budgetDecision.reason) {
            const rotateStart = Date.now();
            if (slot.acp.isHealthy() && slot.acp.processAgeMs() < this.frontMaxProcessAgeMs()) {
              opened = await slot.acp.rotateSession({
                cwd: input.workspace,
                additionalDirectories: input.additionalDirectories,
                mcpServer: slot.bridge.mcpServer,
                modelId: input.modelId,
                systemPromptAppend: systemContract.text,
                onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
              });
              this.logContextRotateEvent({
                scope: "front",
                threadId: input.threadId,
                modelId: input.modelId,
                mode: "warm_hot",
                reason: budgetDecision.reason,
                generation: opened.generation,
                oldTurnCount: persisted.turnCount ?? 0,
                ...(budgetDecision.deltaTokens !== undefined ? { deltaTokens: budgetDecision.deltaTokens } : {}),
                ...(budgetDecision.totalTokens !== undefined ? { totalTokens: budgetDecision.totalTokens } : {}),
                durationMs: Date.now() - rotateStart,
              });
            } else {
              if (slot.acp.isHealthy()) {
                slot.acp.kill({ byHost: true });
              }
              opened = await slot.acp.ensureOpen({
                env: this.host.env(),
                cwd: input.workspace,
                additionalDirectories: input.additionalDirectories,
                mcpServer: slot.bridge.mcpServer,
                systemPromptAppend: systemContract.text,
                modelId: input.modelId,
                onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
              });
              this.logContextRotateEvent({
                scope: "front",
                threadId: input.threadId,
                modelId: input.modelId,
                mode: "warm_cold_fresh",
                reason: budgetDecision.reason,
                generation: opened.generation,
                oldTurnCount: persisted.turnCount ?? 0,
                ...(budgetDecision.deltaTokens !== undefined ? { deltaTokens: budgetDecision.deltaTokens } : {}),
                ...(budgetDecision.totalTokens !== undefined ? { totalTokens: budgetDecision.totalTokens } : {}),
                durationMs: Date.now() - rotateStart,
              });
            }
          } else {
            const canResume = persisted.model === input.modelId ? persisted.sessionId : undefined;
            opened = await slot.acp.ensureOpen({
              env: this.host.env(),
              cwd: input.workspace,
              additionalDirectories: input.additionalDirectories,
              mcpServer: slot.bridge.mcpServer,
              ...(canResume ? { resumeSessionId: canResume } : {}),
              systemPromptAppend: systemContract.text,
              modelId: input.modelId,
              onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
              onResumeFallback: () => {
                void this.host.clearFrontSessionState?.(input.threadId).catch(() => {});
              },
            });
          }
          if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch) {
            this.disposeFrontSlot(input.threadId, slot, true);
            return;
          }
          if (opened.openMode === "created_fresh") {
            await this.host.saveFrontSessionState(input.threadId, {
              sessionId: opened.sessionId,
              model: input.modelId,
              turnCount: 0,
              ...(opened.systemPromptApplied ? { systemContractHash: systemContract.hash } : {}),
            });
          } else {
            await this.host.saveFrontSessionState(input.threadId, {
              sessionId: opened.sessionId,
              model: input.modelId,
              turnCount: persisted.turnCount ?? 0,
              ...(persisted.baseTokens !== undefined ? { baseTokens: persisted.baseTokens } : {}),
              ...(persisted.lastUsedTokens !== undefined ? { lastUsedTokens: persisted.lastUsedTokens } : {}),
              ...(persisted.estimatedChars !== undefined ? { estimatedChars: persisted.estimatedChars } : {}),
              ...(persisted.lastActiveAt !== undefined ? { lastActiveAt: persisted.lastActiveAt } : {}),
              ...(persisted.systemContractHash !== undefined ? { systemContractHash: persisted.systemContractHash } : {}),
              ...(persisted.stateHashes !== undefined ? { stateHashes: persisted.stateHashes } : {}),
              ...(persisted.lastBoardEmpty !== undefined ? { lastBoardEmpty: persisted.lastBoardEmpty } : {}),
              ...(persisted.rotationPending !== undefined ? { rotationPending: persisted.rotationPending } : {}),
            });
          }
          if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch) {
            this.disposeFrontSlot(input.threadId, slot, true);
            return;
          }
          this.scheduleFrontIdle(slot);
        } catch {
          // Warmup is best-effort, but half-initialized slots must never linger.
          if (!slot.acp.isHealthy() || this.currentFrontEpoch(input.threadId) !== scheduledEpoch || this.closing) {
            this.disposeFrontSlot(input.threadId, slot, false);
          }
        }
      }).catch(() => {
        // Warmup is best-effort; actual turn dispatch surfaces real errors to the user.
      });
    }, debounceMs);
    this.warmTimers.set(input.threadId, timer);
  }

  /** Interrupt an active batch answer before any tool calls have executed, matching Pi Durable semantics. */
  async interruptFrontAnswer(threadId: string): Promise<boolean> {
    const slot = this.frontSlots.get(threadId);
    const active = slot?.activeTurn;
    if (!slot || !active || active.hasToolCalls || !active.requestId.startsWith("batch:")) {
      return false;
    }
    active.aborted = true;
    slot.acp.cancelTurn();
    await active.settled.catch(() => {});
    return true;
  }

  enqueueFrontTurn(input: {
    botId: string;
    threadId: string;
    conversationId: string;
    workspace: string;
    additionalDirectories: string[];
    modelId: string;
    requestId: string;
    userMessageIds: string[];
    stateSlices: FrontStateSlice[];
    turnText: string;
    boardJson?: string;
    openAttentionsJson?: string;
    images: { data: string; mimeType: string }[];
  }): void {
    if (this.closing) return;
    this.cancelWarmTimer(input.threadId);
    const turnEpoch = this.currentFrontEpoch(input.threadId);
    this.pendingFrontCounts.set(input.threadId, (this.pendingFrontCounts.get(input.threadId) ?? 0) + 1);
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
    void this.frontSerial.run(input.threadId, async () => {
      const finishPendingCount = (): number => {
        const nextCount = (this.pendingFrontCounts.get(input.threadId) ?? 1) - 1;
        if (nextCount <= 0) this.pendingFrontCounts.delete(input.threadId);
        else this.pendingFrontCounts.set(input.threadId, nextCount);
        return nextCount;
      };
      const isHostCancelled = () => this.closing || this.currentFrontEpoch(input.threadId) !== turnEpoch;

      if (isHostCancelled()) {
        finishPendingCount();
        resolveSettled();
        return;
      }

      const breakerDecision = this.breaker.beforeAttempt("antigravity", input.modelId);
      if (!breakerDecision.allowed) {
        this.triggerCatalogRefresh("antigravity");
        this.logRecoveryEvent({
          scope: "front",
          threadOrAssignmentId: input.threadId,
          modelId: input.modelId,
          generation: 0,
          processAgeMs: 0,
          failureKind: "model_not_found",
          hasSideEffects: false,
          action: "breaker_open",
          outcome: "failed",
        });
        await this.host.commitFrontTurn(input.threadId, {
          botId: input.botId,
          requestId: input.requestId,
          userMessageIds: input.userMessageIds,
          finalText: "",
          calls: [],
          aborted: false,
          error: this.formatActionableModelError(input.modelId),
        });
        const nextCount = finishPendingCount();
        resolveSettled();
        if (nextCount <= 0 && !this.closing) this.host.onFrontTurnIdle?.(input.threadId);
        return;
      }

      const existing = this.frontSlots.get(input.threadId);
      if (
        existing &&
        existing.acp.isHealthy() &&
        existing.acp.processAgeMs() >= this.frontMaxProcessAgeMs()
      ) {
        // Soft idle rotation between turns: recycle aged process while preserving persisted cliSessions.
        this.disposeFrontSlot(input.threadId, existing, true);
      }

      const taskId = `agy-front-${randomUUID()}`;
      const turn = {
        taskId,
        requestId: input.requestId,
        hasToolCalls: false,
        aborted: false,
        settled,
        producedPaths: new Set<string>(),
        outputTexts: [] as string[],
      };
      this.activeRequestIds.set(input.conversationId, input.requestId);

      const stepList: { id: string; name: string; state: ChatToolStep["state"] }[] = [];
      let finalSegmentText = "";
      let terminatedByTool = false;
      let receiptDelivered = false;
      let mcpCallStarted = false;
      let currentActivity: ChatActivity = "processing";
      let liveChain = Promise.resolve();
      let lastLiveKey = "";

      const liveStateKey = (state: { typing: boolean; activity?: ChatActivity; tools?: ChatToolProgress }) =>
        `${state.typing ? 1 : 0}|${state.activity ?? ""}|${state.tools ? `${state.tools.earlier ?? 0}:${state.tools.steps.map(s => `${s.name}:${s.state}`).join(",")}` : ""}`;

      const queueLive = (state: { typing: boolean; activity?: ChatActivity; tools?: ChatToolProgress }) => {
        const key = liveStateKey(state);
        if (key === lastLiveKey) return;
        lastLiveKey = key;
        liveChain = liveChain
          .then(() => this.host.projectFrontLive(input.threadId, state))
          .catch(() => {});
      };

      const clearLive = () => {
        queueLive({ typing: false });
      };

      const publishLive = (nextActivity?: ChatActivity) => {
        if (nextActivity) currentActivity = nextActivity;
        const progress = summarizeSteps(stepList);
        queueLive({
          typing: true,
          activity: currentActivity,
          ...(progress ? { tools: progress } : {}),
        });
      };

      const recordStep = (id: string, name: string, state: ChatToolStep["state"]) => {
        turn.hasToolCalls = true;
        if (state === "running") {
          // Discard pre-tool narration so only independent post-tool text becomes a chat bubble.
          finalSegmentText = "";
        }
        const existingStep = stepList.find(item => item.id === id);
        if (existingStep) existingStep.state = state;
        else stepList.push({ id, name, state });
      };

      const upsertStep = (id: string, name: string, state: ChatToolStep["state"]) => {
        recordStep(id, name, state);
        publishLive(isDispatchTool(name) ? "dispatch" : "tool");
      };

      const bindSlot = (slot: FrontSessionSlot) => {
        if (slot.idleTimer) {
          clearTimeout(slot.idleTimer);
          delete slot.idleTimer;
        }
        slot.activeTurn = turn;
        slot.bridge.drainCalls();
        slot.bridge.setHooks({
          onStep: ev => {
            mcpCallStarted = true;
            if (isSilentControlTool(ev.name)) {
              turn.hasToolCalls = true;
              if (ev.terminate) {
                terminatedByTool = true;
                clearLive();
              }
              return;
            }
            if (ev.state === "running") {
              receiptDelivered = false;
              upsertStep(ev.callId, ev.name, "running");
              return;
            }
            recordStep(ev.callId, ev.name, ev.state);
            if (ev.terminate) {
              terminatedByTool = true;
              clearLive();
              return;
            }
            if (ev.state === "done" && ev.receipt === true) {
              receiptDelivered = true;
              if (!stepList.some(item => item.state === "running")) {
                clearLive();
              }
              return;
            }
            receiptDelivered = false;
            publishLive(isDispatchTool(ev.name) ? "dispatch" : "tool");
          },
          onTerminate: () => {
            terminatedByTool = true;
            clearLive();
          },
        });
      };

      let activeSlot: FrontSessionSlot | undefined;
      let recoveryAttempts = 0;
      let forceFresh = false;
      let recoveryAction: "recycle_and_retry_load" | "recycle_and_retry_new" = "recycle_and_retry_load";

      try {
        activeSlot = await this.ensureFrontSlot(input);
        bindSlot(activeSlot);

        while (true) {
          const slot = activeSlot;
          const wasReusedLive = slot.acp.isHealthy();
          let resumeFallbackTriggered = false;
          let openedMode: AgyOpenMode | undefined;
          try {
            const persisted = await this.host.getFrontSessionState(input.threadId, {
              excludeMessageIds: input.userMessageIds,
            });
            const systemContract = await this.host.frontSystemContract(input.botId);
            const budget = this.frontContextBudget();
            const preGuardActive = Boolean(persisted.hasOpenAttentions || persisted.pendingStopConfirmation);
            const preDecision =
              !forceFresh && persisted.model === input.modelId
                ? evaluateFrontContextBudget({
                    persisted,
                    systemContractHash: systemContract.hash,
                    now: Date.now(),
                    guardActive: preGuardActive,
                    budget,
                  })
                : { shouldRotate: false, deferred: false, hardLimitExceeded: false };

            let opened: AgyOpenResult;
            if (!forceFresh && preDecision.shouldRotate && preDecision.reason) {
              const rotateStart = Date.now();
              if (slot.acp.isHealthy() && slot.acp.processAgeMs() < this.frontMaxProcessAgeMs()) {
                opened = await slot.acp.rotateSession({
                  cwd: input.workspace,
                  additionalDirectories: input.additionalDirectories,
                  mcpServer: slot.bridge.mcpServer,
                  modelId: input.modelId,
                  systemPromptAppend: systemContract.text,
                  onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
                });
                this.logContextRotateEvent({
                  scope: "front",
                  threadId: input.threadId,
                  modelId: input.modelId,
                  mode: "pre_turn_hot",
                  reason: preDecision.reason,
                  generation: opened.generation,
                  oldTurnCount: persisted.turnCount ?? 0,
                  ...(preDecision.deltaTokens !== undefined ? { deltaTokens: preDecision.deltaTokens } : {}),
                  ...(preDecision.totalTokens !== undefined ? { totalTokens: preDecision.totalTokens } : {}),
                  durationMs: Date.now() - rotateStart,
                });
              } else {
                if (slot.acp.isHealthy()) {
                  // Merge aged process soft rotation with session rotation in a single fresh spawn.
                  slot.acp.kill({ byHost: true });
                }
                opened = await slot.acp.ensureOpen({
                  env: this.host.env(),
                  cwd: input.workspace,
                  additionalDirectories: input.additionalDirectories,
                  mcpServer: slot.bridge.mcpServer,
                  systemPromptAppend: systemContract.text,
                  modelId: input.modelId,
                  onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
                });
                this.logContextRotateEvent({
                  scope: "front",
                  threadId: input.threadId,
                  modelId: input.modelId,
                  mode: "cold_fresh",
                  reason: preDecision.reason,
                  generation: opened.generation,
                  oldTurnCount: persisted.turnCount ?? 0,
                  ...(preDecision.deltaTokens !== undefined ? { deltaTokens: preDecision.deltaTokens } : {}),
                  ...(preDecision.totalTokens !== undefined ? { totalTokens: preDecision.totalTokens } : {}),
                  durationMs: Date.now() - rotateStart,
                });
              }
            } else {
              const canResume = !forceFresh && persisted.model === input.modelId ? persisted.sessionId : undefined;
              opened = await slot.acp.ensureOpen({
                env: this.host.env(),
                cwd: input.workspace,
                additionalDirectories: input.additionalDirectories,
                mcpServer: slot.bridge.mcpServer,
                ...(canResume ? { resumeSessionId: canResume } : {}),
                systemPromptAppend: systemContract.text,
                modelId: input.modelId,
                onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
                onResumeFallback: () => {
                  resumeFallbackTriggered = true;
                  void this.host.clearFrontSessionState?.(input.threadId).catch(() => {});
                },
              });
            }
            openedMode = opened.openMode;
            const isFreshSession = opened.openMode === "created_fresh";
            const turnCount = isFreshSession ? 0 : (persisted.turnCount ?? 0);
            const contractAppliedViaSystemPrompt =
              opened.systemPromptApplied ||
              (opened.openMode === "resumed_persisted" &&
                slot.acp.capabilities.supportsSystemPromptAppend &&
                Boolean(persisted.systemContractHash));
            const preambleParts: string[] = [];
            if (turnCount === 0) {
              if (!contractAppliedViaSystemPrompt) {
                preambleParts.push(systemContract.text);
              }
              const handoffBlock = renderFrontHandoffPacket(persisted.handoffPacket);
              if (handoffBlock) {
                preambleParts.push(handoffBlock);
              } else if (persisted.recentContext) {
                preambleParts.push(`近期对话背景（切换引擎/恢复会话参考，无需重复回答旧消息）：\n${persisted.recentContext}`);
              }
            }
            const isStateBaseline = isFreshSession || turnCount === 0 || !persisted.stateHashes;
            const stateDelta = renderFrontStateDelta(
              input.stateSlices,
              isStateBaseline ? undefined : persisted.stateHashes,
              isStateBaseline,
            );
            if (stateDelta.block) {
              preambleParts.push(stateDelta.block);
            }
            const isBoardEmpty = !input.boardJson;
            const prevBoardEmpty = isFreshSession || turnCount === 0 ? undefined : persisted.lastBoardEmpty;
            const tailLines: string[] = [];
            if (input.boardJson) {
              tailLines.push(`当前事项看板：${input.boardJson}`);
            } else if (prevBoardEmpty === false) {
              tailLines.push("当前事项看板：无进行中事项");
            }
            if (input.openAttentionsJson) {
              tailLines.push(`待答复提问：${input.openAttentionsJson}`);
            }
            preambleParts.push(tailLines.length ? `${input.turnText}\n\n${tailLines.join("\n")}` : input.turnText);

            const promptText = preambleParts.join("\n\n");
            const promptParts: AgyPromptPart[] = [
              { type: "text", text: promptText },
              ...input.images.map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
            ];

            let latestUsedTokens: number | undefined;
            await slot.acp.prompt(promptParts, {
              onThought: () => {
                if (terminatedByTool || receiptDelivered) return;
                publishLive("thinking");
              },
              onToolUpdate: step => {
                if (step.state === "done") {
                  const extracted = extractProducedPathsFromToolCall({
                    name: step.rawName ?? step.name,
                    rawInput: step.rawArgs,
                    locations: step.locations,
                    output: step.rawOutput,
                  });
                  for (const p of extracted.paths) turn.producedPaths.add(p);
                  turn.outputTexts.push(...extracted.outputTexts);
                }
                if (terminatedByTool || isSilentControlTool(step.name)) return;
                if (step.state === "running") receiptDelivered = false;
                upsertStep(step.id, step.name, step.state);
              },
              onReplyChunk: chunk => {
                if (!terminatedByTool) {
                  finalSegmentText += chunk;
                  if (finalSegmentText.trim()) {
                    receiptDelivered = false;
                    publishLive("reply");
                  }
                }
              },
              onUsageUpdate: usage => {
                // agy 1.5.22 emits an initial used=0 frame before reporting positive token usage.
                if (usage.used > 0) {
                  latestUsedTokens = usage.used;
                }
              },
            });

            if (turn.aborted || isHostCancelled()) {
              turn.aborted = true;
              this.breaker.releaseHalfOpenProbe("antigravity", input.modelId);
              await liveChain;
              const calls = slot.bridge.drainCalls();
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls,
                aborted: true,
              });
              break;
            }

            if (recoveryAttempts > 0) {
              const changed = this.breaker.recordPoisonRecovered("antigravity", input.modelId);
              if (changed) this.syncUnavailableModels("antigravity");
              this.logRecoveryEvent({
                scope: "front",
                threadOrAssignmentId: input.threadId,
                modelId: input.modelId,
                generation: opened.generation,
                processAgeMs: slot.acp.processAgeMs(),
                failureKind: "model_not_found",
                hasSideEffects: false,
                action: resumeFallbackTriggered || forceFresh ? "recycle_and_retry_new" : recoveryAction,
                outcome: "recovered",
              });
            } else {
              const changed = this.breaker.recordSuccess("antigravity", input.modelId);
              if (changed) this.syncUnavailableModels("antigravity");
            }

            await liveChain;
            const calls = slot.bridge.drainCalls();
            await this.host.commitFrontTurn(input.threadId, {
              botId: input.botId,
              requestId: input.requestId,
              userMessageIds: input.userMessageIds,
              finalText: terminatedByTool ? "" : finalSegmentText.trim(),
              calls,
              producedPaths: [...turn.producedPaths],
              outputTexts: [...turn.outputTexts],
              aborted: turn.aborted,
            });

            if (!isHostCancelled()) {
              const nextTurnCount = turnCount + 1;
              const prevBaseTokens = isFreshSession || turnCount === 0 ? undefined : persisted.baseTokens;
              const nextBaseTokens = prevBaseTokens ?? latestUsedTokens;
              const nextLastUsedTokens = latestUsedTokens ?? (isFreshSession || turnCount === 0 ? undefined : persisted.lastUsedTokens);
              const nextEstimatedChars =
                (isFreshSession || turnCount === 0 ? 0 : (persisted.estimatedChars ?? 0)) +
                promptText.length +
                finalSegmentText.length;
              const postDecision = evaluatePostTurnRotation({
                turnCount: nextTurnCount,
                ...(nextBaseTokens !== undefined ? { baseTokens: nextBaseTokens } : {}),
                ...(nextLastUsedTokens !== undefined ? { lastUsedTokens: nextLastUsedTokens } : {}),
                estimatedChars: nextEstimatedChars,
                prevRotationPending: !isFreshSession && persisted.rotationPending === true,
                calls,
                budget,
              });
              await this.host.saveFrontSessionState(input.threadId, {
                sessionId: opened.sessionId,
                model: input.modelId,
                turnCount: nextTurnCount,
                ...(nextBaseTokens !== undefined ? { baseTokens: nextBaseTokens } : {}),
                ...(nextLastUsedTokens !== undefined ? { lastUsedTokens: nextLastUsedTokens } : {}),
                estimatedChars: nextEstimatedChars,
                lastActiveAt: Date.now(),
                systemContractHash: systemContract.hash,
                stateHashes: stateDelta.nextHashes,
                lastBoardEmpty: isBoardEmpty,
                ...(postDecision.shouldMarkPending ? { rotationPending: true } : {}),
              });

              // Inter-turn idle background pre-rotation (~8 ms, zero user-perceived latency on next turn).
              const queuedCount = this.pendingFrontCounts.get(input.threadId) ?? 1;
              if (
                postDecision.shouldMarkPending &&
                postDecision.reason &&
                queuedCount <= 1 &&
                !this.closing &&
                !isHostCancelled() &&
                slot.acp.isHealthy() &&
                !this.breaker.isOpen("antigravity", input.modelId)
              ) {
                const postState = await this.host.getFrontSessionState(input.threadId);
                const postGuardActive = Boolean(postState.hasOpenAttentions || postState.pendingStopConfirmation);
                if (!postGuardActive || postDecision.hardLimitExceeded) {
                  if (slot.acp.processAgeMs() >= this.frontMaxProcessAgeMs()) {
                    // Merge aged process disposal with pending rotation so next turn cold-starts fresh once.
                    this.disposeFrontSlot(input.threadId, slot, true);
                    activeSlot = undefined;
                  } else {
                    const rotateStart = Date.now();
                    try {
                      const nextContract = await this.host.frontSystemContract(input.botId);
                      const rotated = await slot.acp.rotateSession({
                        cwd: input.workspace,
                        additionalDirectories: input.additionalDirectories,
                        mcpServer: slot.bridge.mcpServer,
                        modelId: input.modelId,
                        systemPromptAppend: nextContract.text,
                        onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
                      });
                      if (isHostCancelled()) {
                        this.disposeFrontSlot(input.threadId, slot, true);
                        activeSlot = undefined;
                      } else {
                        await this.host.saveFrontSessionState(input.threadId, {
                          sessionId: rotated.sessionId,
                          model: input.modelId,
                          turnCount: 0,
                          ...(rotated.systemPromptApplied ? { systemContractHash: nextContract.hash } : {}),
                          lastBoardEmpty: isBoardEmpty,
                        });
                        this.logContextRotateEvent({
                          scope: "front",
                          threadId: input.threadId,
                          modelId: input.modelId,
                          mode: "idle_pre_rotate",
                          reason: postDecision.reason,
                          generation: rotated.generation,
                          oldTurnCount: nextTurnCount,
                          ...(postDecision.deltaTokens !== undefined ? { deltaTokens: postDecision.deltaTokens } : {}),
                          ...(postDecision.totalTokens !== undefined ? { totalTokens: postDecision.totalTokens } : {}),
                          durationMs: Date.now() - rotateStart,
                        });
                      }
                    } catch {
                      // rotateSession already tore down the process; leave rotationPending=true for next turn cold fresh.
                      this.disposeFrontSlot(input.threadId, slot, false);
                      activeSlot = undefined;
                    }
                  }
                }
              }
            }
            break;
          } catch (error) {
            const rpcError = error instanceof AgyRpcError ? error : undefined;
            const failureKind: AgyFailureKind =
              turn.aborted || isHostCancelled()
                ? "cancelled_by_host"
                : (rpcError?.failureKind ?? classifyAgyFailureKind({ message: errorMessage(error) }));

            if (failureKind === "cancelled_by_host") {
              turn.aborted = true;
              this.breaker.releaseHalfOpenProbe("antigravity", input.modelId);
              await liveChain;
              const calls = slot.bridge.drainCalls();
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls,
                aborted: true,
              });
              break;
            }

            const recoverable = failureKind === "model_not_found" || failureKind === "process_crashed";
            if (!recoverable) {
              this.breaker.releaseHalfOpenProbe("antigravity", input.modelId);
              await liveChain;
              const calls = slot.bridge.drainCalls();
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls,
                aborted: false,
                error: failureKind === "auth_error"
                  ? classifyAgyFailure(errorMessage(error), { modelId: input.modelId })
                  : errorMessage(error),
              });
              break;
            }

            const hasSideEffects =
              mcpCallStarted ||
              slot.bridge.peekCalls().length > 0 ||
              stepList.length > 0 ||
              finalSegmentText.length > 0;
            const errGen = rpcError?.generation ?? slot.acp.generation;
            const errAge = rpcError?.processAgeMs ?? slot.acp.processAgeMs();

            // Immediately poison & dispose the broken process so idleTimer never revives it.
            slot.bridge.setHooks({});
            const drainedCalls = slot.bridge.drainCalls();
            slot.acp.markPoisoned();
            this.disposeFrontSlot(input.threadId, slot, false);
            activeSlot = undefined;

            if (terminatedByTool) {
              this.breaker.releaseHalfOpenProbe("antigravity", input.modelId);
              this.logRecoveryEvent({
                scope: "front",
                threadOrAssignmentId: input.threadId,
                modelId: input.modelId,
                generation: errGen,
                processAgeMs: errAge,
                failureKind,
                hasSideEffects: true,
                action: "silent_recycle_after_terminate",
                outcome: "recovered",
              });
              await liveChain;
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls: drainedCalls,
                aborted: false,
              });
              break;
            }

            if (hasSideEffects) {
              // Never replay a prompt after external side effects (e.g. work_start) have already run.
              this.breaker.releaseHalfOpenProbe("antigravity", input.modelId);
              this.logRecoveryEvent({
                scope: "front",
                threadOrAssignmentId: input.threadId,
                modelId: input.modelId,
                generation: errGen,
                processAgeMs: errAge,
                failureKind,
                hasSideEffects: true,
                action: "quarantine_no_replay",
                outcome: "failed",
              });
              const honestNotice =
                failureKind === "model_not_found"
                  ? "反重力引擎模型缓存异常，本轮在已执行部分操作后中断；后台进程已自动重置，请核对刚才的动作结果并直接继续对话。"
                  : "反重力进程在已执行部分操作后异常退出；后台进程已自动重置，请核对刚才的动作结果并直接继续对话。";
              await liveChain;
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls: drainedCalls,
                aborted: false,
                error: honestNotice,
              });
              break;
            }

            // Zero-side-effect path: decide whether to rebuild once or confirm model unavailability.
            const rejectedByCatalog = Boolean(rpcError?.rejectedByAdvertisedCatalog);
            const shouldDropBadSession =
              !forceFresh && openedMode === "resumed_persisted" && failureKind === "model_not_found";
            const canRebuild =
              !rejectedByCatalog &&
              recoveryAttempts < 1 &&
              (wasReusedLive || failureKind === "process_crashed" || shouldDropBadSession);

            if (canRebuild && !isHostCancelled()) {
              recoveryAttempts += 1;
              if (shouldDropBadSession) {
                forceFresh = true;
                await this.host.clearFrontSessionState?.(input.threadId).catch(() => {});
              }
              recoveryAction = forceFresh ? "recycle_and_retry_new" : "recycle_and_retry_load";
              publishLive("processing");
              activeSlot = await this.ensureFrontSlot(input);
              if (isHostCancelled()) {
                this.disposeFrontSlot(input.threadId, activeSlot, true);
                activeSlot = undefined;
                turn.aborted = true;
                this.breaker.releaseHalfOpenProbe("antigravity", input.modelId);
                await liveChain;
                await this.host.commitFrontTurn(input.threadId, {
                  botId: input.botId,
                  requestId: input.requestId,
                  userMessageIds: input.userMessageIds,
                  finalText: "",
                  calls: [],
                  aborted: true,
                });
                break;
              }
              bindSlot(activeSlot);
              continue;
            }

            // Rebuild exhausted or fresh process directly confirmed model_not_found.
            if (failureKind === "model_not_found") {
              this.recordModelConfirmedFailure(input.modelId, errorMessage(error), rejectedByCatalog);
            } else {
              this.breaker.releaseHalfOpenProbe("antigravity", input.modelId);
            }
            this.logRecoveryEvent({
              scope: "front",
              threadOrAssignmentId: input.threadId,
              modelId: input.modelId,
              generation: errGen,
              processAgeMs: errAge,
              failureKind,
              hasSideEffects: false,
              action: this.breaker.isOpen("antigravity", input.modelId) ? "breaker_open" : recoveryAction,
              outcome: "failed",
            });
            await liveChain;
            await this.host.commitFrontTurn(input.threadId, {
              botId: input.botId,
              requestId: input.requestId,
              userMessageIds: input.userMessageIds,
              finalText: "",
              calls: drainedCalls,
              aborted: false,
              error: failureKind === "model_not_found"
                ? this.formatActionableModelError(input.modelId, error)
                : errorMessage(error),
            });
            break;
          }
        }
      } finally {
        this.activeRequestIds.delete(input.conversationId);
        const currentSlot = activeSlot ?? this.frontSlots.get(input.threadId);
        if (currentSlot) {
          currentSlot.bridge.setHooks({});
          if (currentSlot.activeTurn === turn) delete currentSlot.activeTurn;
        }
        const nextCount = finishPendingCount();
        resolveSettled();
        if (currentSlot && this.frontSlots.get(input.threadId) === currentSlot) {
          if (!currentSlot.acp.isHealthy() || isHostCancelled()) {
            this.disposeFrontSlot(input.threadId, currentSlot, isHostCancelled());
          } else if (nextCount <= 0 && currentSlot.acp.processAgeMs() >= this.frontMaxProcessAgeMs()) {
            this.disposeFrontSlot(input.threadId, currentSlot, true);
          } else {
            this.scheduleFrontIdle(currentSlot);
          }
        }
        if (nextCount <= 0 && !this.closing) this.host.onFrontTurnIdle?.(input.threadId);
      }
    });
  }

  dropBot(threadId: string): void {
    this.bumpFrontEpoch(threadId);
    this.pendingFrontCounts.delete(threadId);
    const slot = this.frontSlots.get(threadId);
    if (!slot) return;
    this.disposeFrontSlot(threadId, slot, true);
  }

  private scheduleFrontIdle(slot: FrontSessionSlot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    if (this.closing || !slot.acp.isHealthy() || this.frontSlots.get(slot.threadId) !== slot) return;
    slot.idleTimer = setTimeout(() => {
      if (slot.activeTurn) return;
      this.disposeFrontSlot(slot.threadId, slot, true);
    }, this.frontIdleMs());
  }

  private async ensureFrontSlot(input: {
    botId: string;
    threadId: string;
    conversationId: string;
  }): Promise<FrontSessionSlot> {
    const existing = this.frontSlots.get(input.threadId);
    if (existing) return existing;
    let slotRef: FrontSessionSlot | undefined;
    const bridge = await this.host.bridgeMcp.openSession({
      tools: () =>
        this.host.frontToolsFor(
          input.conversationId,
          () => slotRef?.activeTurn?.taskId ?? `agy-front-${randomUUID()}`,
        ),
    });
    const acp = new AgyAcpSession(async ({ name, rawInput, locations }) => {
      if (isDeepBotMcpTool(name, rawInput)) return true;
      const wctx = await this.host.workingContext(input.conversationId);
      if (WEB_READ_TOOLS.has(name)) return wctx.settings.permissions.browser;
      if (READ_ONLY_TOOLS.has(name)) {
        const paths = extractCandidatePaths(rawInput, locations);
        const dataDir = realpathSync(this.host.dataDir);
        const uploads = join(realpathSync(wctx.cwd), CHAT_FILE_FOLDER);
        // Recursive content search must not include the upload directory.
        if (name === "grep_search" && !paths.length) paths.push(wctx.cwd);
        const roots = [wctx.cwd, ...wctx.roots];
        for (const candidate of paths) {
          const path = await pathInRoots(candidate, wctx.cwd, roots);
          if (isChatFilePath(dataDir, path) || name === "grep_search" && within(path, uploads) && existsSync(uploads)) return false;
        }
        return true;
      }
      // Foreground never runs arbitrary shell commands or mutates files directly; long tasks use work_start(self).
      return false;
    });
    const slot: FrontSessionSlot = {
      threadId: input.threadId,
      botId: input.botId,
      conversationId: input.conversationId,
      acp,
      bridge,
    };
    slotRef = slot;
    this.frontSlots.set(input.threadId, slot);
    return slot;
  }

  // ==================== Background SelfWorker (Agy) ====================

  async startWorker(input: {
    assignmentId: string;
    brief: Brief;
    modelId: string;
    reuseSessionId?: string;
    extraDirectories: string[];
  }): Promise<SessionRef> {
    return this.workerSerial.run(input.assignmentId, async () => {
      let record = this.records.get(input.assignmentId);
      if (record?.ref) {
        await this.resolveWorkerModel(record);
        return record.ref;
      }
      const latestModel = input.modelId;
      record ??= {
        assignmentId: input.assignmentId,
        brief: input.brief,
        model: latestModel,
        inputs: [],
        reports: [],
        toolLogs: [],
        cancelled: false,
        turnCount: 0,
      };
      this.records.put(record);

      const breakerDecision = this.breaker.beforeAttempt("antigravity", latestModel);
      if (!breakerDecision.allowed) {
        this.triggerCatalogRefresh("antigravity");
        this.logRecoveryEvent({
          scope: "worker",
          threadOrAssignmentId: input.assignmentId,
          modelId: latestModel,
          generation: 0,
          processAgeMs: 0,
          failureKind: "model_not_found",
          hasSideEffects: false,
          action: "breaker_open",
          outcome: "failed",
        });
        throw new AgyRpcError({
          message: this.formatActionableModelError(latestModel),
          method: "session/set_model",
          code: -32602,
          modelId: latestModel,
          failureKind: "model_not_found",
        });
      }

      const openOnce = async (reuseSessionId?: string): Promise<{ slot: WorkerSessionSlot; opened: AgyOpenResult }> => {
        const preliminaryId = reuseSessionId ?? `pending-${randomUUID()}`;
        const slot = await this.ensureWorkerSlot(input.assignmentId, `agy:${preliminaryId}`);
        try {
          const opened = await slot.acp.ensureOpen({
            env: this.host.env(),
            cwd: input.brief.cwd,
            additionalDirectories: input.extraDirectories,
            mcpServer: slot.bridge.mcpServer,
            ...(reuseSessionId ? { resumeSessionId: reuseSessionId } : {}),
            modelId: latestModel,
            onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
          });
          return { slot, opened };
        } catch (error) {
          this.disposeWorkerSlot(input.assignmentId, slot, false);
          throw error;
        }
      };

      let slot: WorkerSessionSlot;
      let opened: AgyOpenResult;
      try {
        ({ slot, opened } = await openOnce(input.reuseSessionId));
      } catch (error) {
        const rpcError = error instanceof AgyRpcError ? error : undefined;
        const failureKind: AgyFailureKind =
          rpcError?.failureKind ?? classifyAgyFailureKind({ message: errorMessage(error) });
        if (failureKind === "cancelled_by_host") {
          this.breaker.releaseHalfOpenProbe("antigravity", latestModel);
          throw error;
        }
        if (failureKind === "model_not_found" && input.reuseSessionId && !rpcError?.rejectedByAdvertisedCatalog) {
          try {
            ({ slot, opened } = await openOnce(undefined));
          } catch (retryError) {
            const retryRpc = retryError instanceof AgyRpcError ? retryError : undefined;
            const retryKind = retryRpc?.failureKind ?? classifyAgyFailureKind({ message: errorMessage(retryError) });
            if (retryKind === "model_not_found") {
              this.recordModelConfirmedFailure(latestModel, errorMessage(retryError), Boolean(retryRpc?.rejectedByAdvertisedCatalog));
            } else {
              this.breaker.releaseHalfOpenProbe("antigravity", latestModel);
            }
            throw retryError;
          }
        } else {
          if (failureKind === "model_not_found") {
            this.recordModelConfirmedFailure(latestModel, errorMessage(error), Boolean(rpcError?.rejectedByAdvertisedCatalog));
          } else {
            this.breaker.releaseHalfOpenProbe("antigravity", latestModel);
          }
          throw error;
        }
      }

      if (this.breaker.recordSuccess("antigravity", latestModel)) {
        this.syncUnavailableModels("antigravity");
      }
      const conversationId = `agy:${opened.sessionId}`;
      slot.conversationId = conversationId;
      record = this.records.get(input.assignmentId)!;
      record.model = latestModel;
      record.sessionId = opened.sessionId;
      record.turnCount = opened.openMode === "created_fresh" ? 0 : Math.max(1, record.turnCount);
      record.ref = {
        assignee: "self",
        id: input.assignmentId,
        conversationId,
      };
      this.records.put(record);
      return record.ref;
    });
  }

  async sendWorker(ref: SessionRef, input: { inputId: string; text: string }): Promise<void> {
    await this.workerSerial.run(ref.id, async () => {
      const record = this.records.get(ref.id);
      if (!record || !record.ref) throw new Error("后台执行会话不存在");
      if (record.cancelled) throw new Error("派工已停止");
      await this.resolveWorkerModel(record);
      if (record.inputs.some(item => item.inputId === input.inputId)) return;
      record.inputs.push({ inputId: input.inputId, text: input.text, state: "queued", output: "" });
      this.records.put(record);
      this.pumpWorker(ref.id);
    });
  }

  async cancelWorker(ref: SessionRef): Promise<void> {
    await this.workerSerial.run(ref.id, async () => {
      const record = this.records.get(ref.id);
      if (!record || record.cancelled) return;
      record.cancelled = true;
      this.records.put(record);
      const slot = this.workerSlots.get(ref.id);
      if (slot) {
        slot.acp.cancelTurn();
        this.disposeWorkerSlot(ref.id, slot, true);
      }
    });
  }

  async reattachWorker(ref: SessionRef): Promise<"alive" | "lost"> {
    return this.workerSerial.run(ref.id, async () => {
      const record = this.records.get(ref.id);
      if (!record?.sessionId || record.cancelled) return "lost";
      await this.resolveWorkerModel(record);
      const interrupted = record.inputs.find(item => item.state === "running");
      if (interrupted) {
        interrupted.state = "done";
        const recoveryId = `recover:${interrupted.inputId}`;
        if (!record.inputs.some(item => item.inputId === recoveryId)) {
          record.inputs.push({
            inputId: recoveryId,
            text: "DeepBot 重启后恢复了此后台会话。上一轮在运行中被中断，未知副作用命令不会自动重放；请先检查当前目录和文件现场，再继续完成未完的派工目标。",
            state: "queued",
            output: "",
          });
        }
        this.records.put(record);
      }
      if (record.inputs.some(item => item.state === "queued")) {
        this.pumpWorker(ref.id);
      }
      return "alive";
    });
  }

  workerEvents(ref: SessionRef, cursor?: string): Report[] {
    const record = this.records.get(ref.id);
    if (!record) return [];
    return this.records.after(record, cursor);
  }

  workerExecutionLog(assignmentId: string, before?: number): {
    assignmentId: string;
    entryId: number;
    tool: string;
    kind: string;
    details: unknown;
  }[] {
    const record = this.records.get(assignmentId);
    if (!record) return [];
    return [...record.toolLogs]
      .filter(entry => before === undefined || entry.entryId < before)
      .reverse()
      .slice(0, 40)
      .map(entry => ({
        assignmentId,
        entryId: entry.entryId,
        tool: entry.tool,
        kind: "result",
        details: {
          text: entry.text,
          isError: entry.isError,
          timestamp: entry.timestamp,
        },
      }));
  }

  private async ensureWorkerSlot(assignmentId: string, conversationId: string): Promise<WorkerSessionSlot> {
    const existing = this.workerSlots.get(assignmentId);
    if (existing) return existing;
    let slotRef: WorkerSessionSlot | undefined;
    const bridge = await this.host.bridgeMcp.openSession({
      tools: () =>
        this.host.workerToolsFor(
          slotRef?.conversationId ?? conversationId,
          () => slotRef?.activeTaskId ?? `agy-worker-${randomUUID()}`,
        ),
    });
    const acp = new AgyAcpSession(async ({ name, rawInput, locations }) => {
      if (isDeepBotMcpTool(name, rawInput)) return true;
      const cid = slotRef?.conversationId ?? conversationId;
      const wctx = await this.host.workingContext(cid);
      if (WEB_READ_TOOLS.has(name)) return wctx.settings.permissions.browser;
      if (WRITE_FILE_TOOLS.has(name)) {
        const paths = extractCandidatePaths(rawInput, locations);
        if (!paths.length) return false;
        const allowedCtx = { ...wctx, roots: [...wctx.roots, this.host.tmpFolder()] };
        for (const candidate of paths) {
          await allowedPath(allowedCtx, candidate);
        }
        return true;
      }
      if (WORKER_SAFE_BUILTIN_TOOLS.has(name)) return true;
      return false;
    });
    const slot: WorkerSessionSlot = {
      assignmentId,
      conversationId,
      acp,
      bridge,
      activeTaskId: `agy-worker-${randomUUID()}`,
    };
    slotRef = slot;
    this.workerSlots.set(assignmentId, slot);
    return slot;
  }

  private pumpWorker(assignmentId: string): void {
    if (this.closing || this.pumpingWorkers.has(assignmentId)) return;
    this.pumpingWorkers.add(assignmentId);
    void (async () => {
      let failedFatal = false;
      try {
        while (!this.closing) {
          let record = this.records.get(assignmentId);
          if (!record || record.cancelled || !record.sessionId) break;
          const nextInput = record.inputs.find(item => item.state === "queued");
          if (!nextInput) break;
          nextInput.state = "running";
          nextInput.output = "";
          this.records.put(record);

          const recordToolLog = (tool: string, text: string, isError: boolean) => {
            const cur = this.records.get(assignmentId);
            if (!cur) return;
            const entryId = (cur.toolLogs.at(-1)?.entryId ?? 0) + (this.nextLogEntryId++);
            cur.toolLogs = [
              ...cur.toolLogs.slice(-199),
              { entryId, tool, text: text.slice(0, 8000), isError, timestamp: Date.now() },
            ];
            this.records.put(cur);
          };

          let zeroSideEffectAttempt = 0;
          let forceFresh = false;
          let continueOuter = false;

          while (!this.closing) {
            record = this.records.get(assignmentId);
            if (!record || record.cancelled || !record.sessionId) {
              failedFatal = true;
              break;
            }
            const activeModel = await this.resolveWorkerModel(record);
            const breakerDecision = this.breaker.beforeAttempt("antigravity", activeModel);
            if (!breakerDecision.allowed) {
              this.triggerCatalogRefresh("antigravity");
              this.logRecoveryEvent({
                scope: "worker",
                threadOrAssignmentId: assignmentId,
                modelId: activeModel,
                generation: 0,
                processAgeMs: 0,
                failureKind: "model_not_found",
                hasSideEffects: false,
                action: "breaker_open",
                outcome: "failed",
              });
              const savedInput = record.inputs.find(item => item.inputId === nextInput.inputId);
              if (savedInput) savedInput.state = "done";
              this.records.report(
                record,
                {
                  kind: "failed",
                  text: `后台执行未完成：${this.formatActionableModelError(activeModel)}`,
                },
                `failed:${nextInput.inputId}`,
              );
              failedFatal = true;
              break;
            }

            const slot = await this.ensureWorkerSlot(assignmentId, `agy:${record.sessionId}`);
            const wasReusedLive = slot.acp.isHealthy();
            slot.activeTaskId = `agy-worker-${randomUUID()}`;
            slot.bridge.drainCalls();
            let terminatedForWait = false;
            let finalSegmentText = "";
            let workerToolStepCount = 0;
            let mcpCallCount = 0;
            let roundIndex = record.turnCount + 1;
            let openedMode: AgyOpenMode | undefined;

            slot.bridge.setHooks({
              onStep: ev => {
                mcpCallCount += 1;
                if (ev.state === "running") {
                  finalSegmentText = "";
                  if (!["report_progress", "report_question", "pass_wait"].includes(ev.name)) {
                    void this.host.syncWorkerProgress(assignmentId, `第 ${roundIndex} 轮 · 正在执行 ${ev.name}`);
                  }
                }
              },
              onTerminate: () => {
                terminatedForWait = true;
              },
            });

            try {
              const wctx = await this.host.workingContext(slot.conversationId).catch(() => undefined);
              const extraDirs = wctx ? [...new Set([...wctx.roots, this.host.tmpFolder()])] : [this.host.tmpFolder()];
              const opened = await slot.acp.ensureOpen({
                env: this.host.env(),
                cwd: record.brief.cwd,
                additionalDirectories: extraDirs,
                mcpServer: slot.bridge.mcpServer,
                ...(!forceFresh && record.sessionId ? { resumeSessionId: record.sessionId } : {}),
                modelId: activeModel,
                onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
              });
              openedMode = opened.openMode;
              record = this.records.get(assignmentId)!;
              record.sessionId = opened.sessionId;
              slot.conversationId = `agy:${opened.sessionId}`;
              if (record.ref) record.ref.conversationId = slot.conversationId;
              if (opened.openMode === "created_fresh") record.turnCount = 0;
              this.records.put(record);

              const promptBlocks: string[] = [];
              if (record.turnCount === 0) {
                promptBlocks.push(this.host.workerSystemContract(record.brief));
              }
              promptBlocks.push(nextInput.text);

              let lastWorkerStatus = "";
              const reportWorkerStatus = (status: string) => {
                if (status === lastWorkerStatus) return;
                lastWorkerStatus = status;
                void this.host.syncWorkerProgress(assignmentId, status);
              };
              await slot.acp.prompt(
                [{ type: "text", text: promptBlocks.join("\n\n") }],
                {
                  onThought: () => {
                    reportWorkerStatus(`第 ${roundIndex} 轮 · 正在思考与整理下一步`);
                  },
                  onToolUpdate: step => {
                    workerToolStepCount += 1;
                    if (step.state === "running") {
                      finalSegmentText = "";
                      reportWorkerStatus(`第 ${roundIndex} 轮 · 正在执行 ${step.name}`);
                    } else {
                      roundIndex += 1;
                      recordToolLog(
                        step.name,
                        step.rawArgs !== undefined ? JSON.stringify(step.rawArgs) : step.state,
                        step.state === "failed",
                      );
                    }
                  },
                  onReplyChunk: chunk => {
                    if (!terminatedForWait) finalSegmentText += chunk;
                  },
                },
              );

              const mcpCalls = slot.bridge.drainCalls();
              for (const call of mcpCalls) {
                recordToolLog(call.name, call.outputText, call.isError);
              }

              record = this.records.get(assignmentId)!;
              if (record.cancelled || this.closing) {
                this.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                failedFatal = true;
                break;
              }

              if (zeroSideEffectAttempt > 0) {
                if (this.breaker.recordPoisonRecovered("antigravity", activeModel)) {
                  this.syncUnavailableModels("antigravity");
                }
                this.logRecoveryEvent({
                  scope: "worker",
                  threadOrAssignmentId: assignmentId,
                  modelId: activeModel,
                  generation: opened.generation,
                  processAgeMs: slot.acp.processAgeMs(),
                  failureKind: "model_not_found",
                  hasSideEffects: false,
                  action: opened.openMode === "created_fresh" ? "recycle_and_retry_new" : "recycle_and_retry_load",
                  outcome: "recovered",
                });
              } else if (this.breaker.recordSuccess("antigravity", activeModel)) {
                this.syncUnavailableModels("antigravity");
              }

              const savedInput = record.inputs.find(item => item.inputId === nextInput.inputId);
              if (savedInput) {
                savedInput.state = "done";
                savedInput.output = finalSegmentText.trim();
              }
              record.turnCount += 1;
              this.records.put(record);

              const waiting = terminatedForWait || await this.host.isWorkerWaiting(assignmentId, record.brief.workId);
              if (waiting) {
                continueOuter = true;
                break;
              }

              const text = finalSegmentText.trim();
              if (!text) {
                this.records.report(
                  record,
                  {
                    kind: "blocked",
                    text: "后台执行本轮结束但未提交结果，需要负责人检查并继续派工",
                  },
                  `blocked:${nextInput.inputId}`,
                );
                continueOuter = true;
                break;
              }
              const evidence = await this.host.workerArtifacts(record.brief.workId);
              this.records.report(
                record,
                {
                  kind: "ready",
                  text,
                  ...(evidence?.length ? { evidence } : {}),
                },
                `ready:${nextInput.inputId}`,
              );
              continueOuter = true;
              break;
            } catch (error) {
              const mcpCalls = slot.bridge.drainCalls();
              for (const call of mcpCalls) {
                recordToolLog(call.name, call.outputText, call.isError);
              }
              record = this.records.get(assignmentId);
              const rpcError = error instanceof AgyRpcError ? error : undefined;
              const failureKind: AgyFailureKind =
                !record || record.cancelled || this.closing
                  ? "cancelled_by_host"
                  : (rpcError?.failureKind ?? classifyAgyFailureKind({ message: errorMessage(error) }));

              if (failureKind === "cancelled_by_host") {
                this.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                failedFatal = true;
                break;
              }

              const hasSideEffects =
                workerToolStepCount > 0 ||
                mcpCallCount > 0 ||
                mcpCalls.length > 0 ||
                finalSegmentText.length > 0;
              const recoverable = failureKind === "model_not_found" || failureKind === "process_crashed";
              const errGen = rpcError?.generation ?? slot.acp.generation;
              const errAge = rpcError?.processAgeMs ?? slot.acp.processAgeMs();

              if (recoverable) {
                slot.acp.markPoisoned();
                this.disposeWorkerSlot(assignmentId, slot, false);

                if (!hasSideEffects) {
                  const rejectedByCatalog = Boolean(rpcError?.rejectedByAdvertisedCatalog);
                  const shouldDropBadSession =
                    !forceFresh && openedMode === "resumed_persisted" && failureKind === "model_not_found";
                  const canRetryZero =
                    !rejectedByCatalog &&
                    zeroSideEffectAttempt < 1 &&
                    (wasReusedLive || failureKind === "process_crashed" || shouldDropBadSession);
                  if (canRetryZero) {
                    zeroSideEffectAttempt += 1;
                    if (shouldDropBadSession) forceFresh = true;
                    await this.host.syncWorkerProgress(assignmentId, "反重力模型缓存异常，正在重建进程重试…");
                    continue;
                  }
                  if (failureKind === "model_not_found") {
                    this.recordModelConfirmedFailure(activeModel, errorMessage(error), rejectedByCatalog);
                  } else {
                    this.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                  }
                  this.logRecoveryEvent({
                    scope: "worker",
                    threadOrAssignmentId: assignmentId,
                    modelId: activeModel,
                    generation: errGen,
                    processAgeMs: errAge,
                    failureKind,
                    hasSideEffects: false,
                    action: this.breaker.isOpen("antigravity", activeModel) ? "breaker_open" : "recycle_and_retry_load",
                    outcome: "failed",
                  });
                  const savedInput = record!.inputs.find(item => item.inputId === nextInput.inputId);
                  if (savedInput) savedInput.state = "done";
                  this.records.report(
                    record!,
                    {
                      kind: "failed",
                      text: `后台执行未完成：${failureKind === "model_not_found" ? this.formatActionableModelError(activeModel, error) : errorMessage(error)}`,
                    },
                    `failed:${nextInput.inputId}`,
                  );
                  failedFatal = true;
                  break;
                }

                // Mid-turn failure AFTER external side effects: never replay original input.
                const usedRecoveries = record!.modelRecoveryCount ?? 0;
                const breakerOpen = this.breaker.isOpen("antigravity", activeModel);
                if (!breakerOpen && usedRecoveries < MAX_WORKER_SIDE_EFFECT_RECOVERIES) {
                  this.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                  const nextCount = usedRecoveries + 1;
                  const savedIndex = record!.inputs.findIndex(item => item.inputId === nextInput.inputId);
                  if (savedIndex >= 0) record!.inputs[savedIndex]!.state = "done";
                  record!.modelRecoveryCount = nextCount;
                  record!.lastRecoveredAt = Date.now();
                  const recoveryId = `model-recover:${nextInput.inputId}:${nextCount}`;
                  if (!record!.inputs.some(item => item.inputId === recoveryId)) {
                    const recoveryInput: AgyWorkerInput = {
                      inputId: recoveryId,
                      text: "后台反重力进程因模型缓存失效已自动重建，上一轮在运行中途中断。未知副作用命令不会自动重放；请先检查当前目录和文件现场，不要重复已完成的操作，再继续完成未完的派工目标。",
                      state: "queued",
                      output: "",
                    };
                    if (savedIndex >= 0) record!.inputs.splice(savedIndex + 1, 0, recoveryInput);
                    else record!.inputs.push(recoveryInput);
                  }
                  this.records.put(record!);
                  recordToolLog(
                    "agy_recovery",
                    `反重力进程在执行中途遭遇 ${failureKind}，已销毁旧进程并排队核对现场续跑（第 ${nextCount}/${MAX_WORKER_SIDE_EFFECT_RECOVERIES} 次）`,
                    true,
                  );
                  await this.host.syncWorkerProgress(assignmentId, "反重力进程模型缓存失效，已自动重建进程核对现场继续");
                  this.logRecoveryEvent({
                    scope: "worker",
                    threadOrAssignmentId: assignmentId,
                    modelId: activeModel,
                    generation: errGen,
                    processAgeMs: errAge,
                    failureKind,
                    hasSideEffects: true,
                    action: "quarantine_and_continue_worker",
                    outcome: "recovered",
                  });
                  if (nextCount >= 2) {
                    const backoffMs = this.workerRecoveryBackoffMs();
                    if (backoffMs > 0) {
                      await new Promise<void>(resolve => setTimeout(resolve, backoffMs));
                    }
                  }
                  continueOuter = true;
                  break;
                }

                // Side-effect recovery budget exhausted or breaker open.
                if (failureKind === "model_not_found") {
                  this.recordModelConfirmedFailure(activeModel, errorMessage(error));
                } else {
                  this.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                }
                this.logRecoveryEvent({
                  scope: "worker",
                  threadOrAssignmentId: assignmentId,
                  modelId: activeModel,
                  generation: errGen,
                  processAgeMs: errAge,
                  failureKind,
                  hasSideEffects: true,
                  action: "quarantine_no_replay",
                  outcome: "failed",
                });
                const savedInput = record!.inputs.find(item => item.inputId === nextInput.inputId);
                if (savedInput) savedInput.state = "done";
                this.records.report(
                  record!,
                  {
                    kind: "failed",
                    text: `后台执行未完成：反重力进程多次因模型缓存异常中断（已达续跑上限），请检查现场后重试或切换模型`,
                  },
                  `failed:${nextInput.inputId}`,
                );
                failedFatal = true;
                break;
              }

              // Non-recoverable failure (e.g. auth_error, rpc_timeout, unknown).
              this.breaker.releaseHalfOpenProbe("antigravity", activeModel);
              if (!slot.acp.isHealthy()) {
                this.disposeWorkerSlot(assignmentId, slot, false);
              }
              const savedInput = record!.inputs.find(item => item.inputId === nextInput.inputId);
              if (savedInput) savedInput.state = "done";
              this.records.report(
                record!,
                {
                  kind: "failed",
                  text: `后台执行未完成：${failureKind === "auth_error" ? classifyAgyFailure(errorMessage(error), { modelId: activeModel }) : errorMessage(error)}`,
                },
                `failed:${nextInput.inputId}`,
              );
              failedFatal = true;
              break;
            } finally {
              slot.bridge.setHooks({});
            }
          }

          if (failedFatal || !continueOuter) break;
        }
      } finally {
        this.pumpingWorkers.delete(assignmentId);
        const latest = this.records.get(assignmentId);
        const currentSlot = this.workerSlots.get(assignmentId);
        const hasQueued = Boolean(latest?.inputs.some(item => item.state === "queued"));
        if (currentSlot && (failedFatal || !latest || latest.cancelled || !currentSlot.acp.isHealthy() || !hasQueued)) {
          // Always tear down idle, unhealthy, or failed worker slots so poisoned processes never leak.
          this.disposeWorkerSlot(assignmentId, currentSlot, !latest || latest.cancelled);
        }
        if (!failedFatal && !this.closing && latest && !latest.cancelled && hasQueued) {
          this.pumpWorker(assignmentId);
        }
      }
    })();
  }

  close(): void {
    this.closing = true;
    for (const timer of this.warmTimers.values()) {
      clearTimeout(timer);
    }
    this.warmTimers.clear();
    for (const [threadId, slot] of [...this.frontSlots.entries()]) {
      this.disposeFrontSlot(threadId, slot, true);
    }
    this.frontSlots.clear();
    for (const [assignmentId, slot] of [...this.workerSlots.entries()]) {
      this.disposeWorkerSlot(assignmentId, slot, true);
    }
    this.workerSlots.clear();
    this.activeRequestIds.clear();
  }
}
