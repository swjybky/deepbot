import type { Routine, RoutineSettlement, RoutineSettlementReason, RoutineTrigger } from "../protocol.ts";

const SETTLEMENT_REASONS = new Set<RoutineSettlementReason>([
  "triggered",
  "work_failed",
  "work_cancelled",
  "work_missing",
]);

export function isScheduleTrigger(
  trigger: RoutineTrigger | undefined,
): trigger is Extract<RoutineTrigger, { kind: "schedule" }> {
  return trigger?.kind === "schedule";
}

export function isWorkDoneTrigger(
  trigger: RoutineTrigger | undefined,
): trigger is Extract<RoutineTrigger, { kind: "work_done" }> {
  return trigger?.kind === "work_done";
}

function normalizeSettlement(raw: unknown): RoutineSettlement | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as { reason?: unknown; at?: unknown };
  if (
    typeof candidate.reason === "string" &&
    SETTLEMENT_REASONS.has(candidate.reason as RoutineSettlementReason) &&
    typeof candidate.at === "number" &&
    Number.isFinite(candidate.at)
  ) {
    return {
      reason: candidate.reason as RoutineSettlementReason,
      at: candidate.at,
    };
  }
  return undefined;
}

/**
 * Normalize both v2 discriminated-union Routine records and legacy flat
 * schedule routines (`{ nextRunAt, intervalMs? }`) into the canonical Routine shape.
 */
export function normalizeRoutine(raw: unknown): Routine {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawTrigger = input.trigger as Record<string, unknown> | undefined;
  let trigger: RoutineTrigger;

  if (rawTrigger && typeof rawTrigger === "object" && rawTrigger.kind === "work_done") {
    trigger = {
      kind: "work_done",
      workId: typeof rawTrigger.workId === "string" ? rawTrigger.workId : "",
    };
  } else if (rawTrigger && typeof rawTrigger === "object" && rawTrigger.kind === "schedule") {
    const nextRunAt = typeof rawTrigger.nextRunAt === "number" ? rawTrigger.nextRunAt : Number.NaN;
    const intervalMs = typeof rawTrigger.intervalMs === "number" ? rawTrigger.intervalMs : undefined;
    trigger = {
      kind: "schedule",
      nextRunAt,
      ...(intervalMs !== undefined ? { intervalMs } : {}),
    };
  } else {
    // Legacy flat schedule format before RoutineTrigger union.
    const nextRunAt = typeof input.nextRunAt === "number" ? input.nextRunAt : Number.NaN;
    const intervalMs = typeof input.intervalMs === "number" ? input.intervalMs : undefined;
    trigger = {
      kind: "schedule",
      nextRunAt,
      ...(intervalMs !== undefined ? { intervalMs } : {}),
    };
  }

  const settlement = normalizeSettlement(input.settlement);
  const lastRunAt =
    typeof input.lastRunAt === "number" && Number.isFinite(input.lastRunAt)
      ? input.lastRunAt
      : undefined;

  return {
    id: typeof input.id === "string" ? input.id : "",
    botId: typeof input.botId === "string" ? input.botId : "",
    name: typeof input.name === "string" ? input.name : "",
    prompt: typeof input.prompt === "string" ? input.prompt : "",
    enabled: Boolean(input.enabled),
    trigger,
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    ...(settlement ? { settlement } : {}),
  };
}

export function normalizeRoutines(list: readonly unknown[] | undefined): Routine[] {
  if (!Array.isArray(list)) return [];
  return list.map((item) => normalizeRoutine(item));
}
