import type { BridgeCallRecord } from "./bridge-mcp.ts";
import { fingerprint } from "./fingerprint.ts";
import type {
  FrontHandoffMessage,
  FrontHandoffPacket,
  FrontStateHashes,
  FrontStateSlice,
} from "../work/ledger.ts";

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
