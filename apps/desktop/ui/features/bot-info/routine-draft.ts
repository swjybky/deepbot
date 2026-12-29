import type { Routine, Work } from "../../state/runtime";
import { routineDisplay } from "../../state/routine-display";
import { formatRoutineTime, parseRoutineTime } from "../../state/routine-time";

export type RoutineRepeatPreset = "once" | "every30m" | "hourly" | "daily" | "custom";

export type RoutineSchedulePresetId =
  | "15m"
  | "1h"
  | "hourly"
  | "daily-morning"
  | "tomorrow-morning";

export interface RoutineSchedulePreset {
  id: RoutineSchedulePresetId;
  label: string;
}

export const ROUTINE_SCHEDULE_PRESETS: readonly RoutineSchedulePreset[] = [
  { id: "15m", label: "15 分钟后" },
  { id: "1h", label: "1 小时后" },
  { id: "hourly", label: "每小时" },
  { id: "daily-morning", label: "每天早上 09:00" },
  { id: "tomorrow-morning", label: "明天 09:00" },
];

export const ROUTINE_REPEAT_OPTIONS: readonly { value: RoutineRepeatPreset; title: string }[] = [
  { value: "once", title: "仅执行一次" },
  { value: "every30m", title: "每 30 分钟" },
  { value: "hourly", title: "每小时" },
  { value: "daily", title: "每天" },
  { value: "custom", title: "自定义间隔（分钟）" },
];

export type RoutineDraft = {
  id: string;
  botId: string;
  isNew: boolean;
  name: string;
  prompt: string;
  triggerKind: "schedule" | "work_done";
  nextRunText: string;
  repeat: RoutineRepeatPreset;
  customMinutes: string;
  workId: string;
  enabled: boolean;
  settled: boolean;
  activePreset?: RoutineSchedulePresetId | undefined;
};

const MINUTE_MS = 60_000;
const HALF_HOUR_MS = 30 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function nextLocalWallClock(
  hours: number,
  minutes: number,
  options: { forceTomorrow?: boolean; now?: number } = {},
): number {
  const now = options.now ?? Date.now();
  const target = new Date(now);
  target.setSeconds(0, 0);
  target.setHours(hours, minutes, 0, 0);
  if (options.forceTomorrow || target.getTime() <= now) {
    target.setDate(target.getDate() + 1);
  }
  return target.getTime();
}

export function repeatFromIntervalMs(intervalMs: number | undefined): {
  repeat: RoutineRepeatPreset;
  customMinutes: string;
} {
  if (!intervalMs || intervalMs <= 0) return { repeat: "once", customMinutes: "60" };
  if (intervalMs === HALF_HOUR_MS) return { repeat: "every30m", customMinutes: "30" };
  if (intervalMs === HOUR_MS) return { repeat: "hourly", customMinutes: "60" };
  if (intervalMs === DAY_MS) return { repeat: "daily", customMinutes: "1440" };
  const mins = Math.max(1, Math.round(intervalMs / MINUTE_MS));
  return { repeat: "custom", customMinutes: String(mins) };
}

export function intervalMsFromDraft(draft: Pick<RoutineDraft, "repeat" | "customMinutes">): number | undefined {
  switch (draft.repeat) {
    case "once":
      return undefined;
    case "every30m":
      return HALF_HOUR_MS;
    case "hourly":
      return HOUR_MS;
    case "daily":
      return DAY_MS;
    case "custom": {
      const n = Number(draft.customMinutes.trim());
      return Number.isFinite(n) && n > 0 ? Math.round(n * MINUTE_MS) : NaN;
    }
  }
}

export function createEmptyRoutineDraft(
  botId: string,
  id: string,
  defaultWorkId = "",
  now = Date.now(),
): RoutineDraft {
  return {
    id,
    botId,
    isNew: true,
    name: "",
    prompt: "",
    triggerKind: "schedule",
    nextRunText: formatRoutineTime(now + HOUR_MS),
    repeat: "once",
    customMinutes: "60",
    workId: defaultWorkId,
    enabled: true,
    settled: false,
    activePreset: "1h",
  };
}

export function routineToDraft(
  routine: Routine,
  fallbackWorkId = "",
  now = Date.now(),
): RoutineDraft {
  if (routine.trigger.kind === "schedule") {
    const { repeat, customMinutes } = repeatFromIntervalMs(routine.trigger.intervalMs);
    return {
      id: routine.id,
      botId: routine.botId,
      isNew: false,
      name: routine.name,
      prompt: routine.prompt,
      triggerKind: "schedule",
      nextRunText: formatRoutineTime(routine.trigger.nextRunAt),
      repeat,
      customMinutes,
      workId: fallbackWorkId,
      enabled: routine.enabled,
      settled: Boolean(routine.settlement),
    };
  }

  return {
    id: routine.id,
    botId: routine.botId,
    isNew: false,
    name: routine.name,
    prompt: routine.prompt,
    triggerKind: "work_done",
    nextRunText: formatRoutineTime(now + HOUR_MS),
    repeat: "once",
    customMinutes: "60",
    workId: routine.trigger.workId,
    enabled: routine.enabled,
    settled: Boolean(routine.settlement),
  };
}

export function applyRoutineSchedulePreset(
  draft: RoutineDraft,
  presetId: RoutineSchedulePresetId,
  now = Date.now(),
): RoutineDraft {
  switch (presetId) {
    case "15m":
      return {
        ...draft,
        triggerKind: "schedule",
        nextRunText: formatRoutineTime(now + 15 * MINUTE_MS),
        repeat: "once",
        activePreset: presetId,
      };
    case "1h":
      return {
        ...draft,
        triggerKind: "schedule",
        nextRunText: formatRoutineTime(now + HOUR_MS),
        repeat: "once",
        activePreset: presetId,
      };
    case "hourly":
      return {
        ...draft,
        triggerKind: "schedule",
        nextRunText: formatRoutineTime(now + HOUR_MS),
        repeat: "hourly",
        activePreset: presetId,
      };
    case "daily-morning":
      return {
        ...draft,
        triggerKind: "schedule",
        nextRunText: formatRoutineTime(nextLocalWallClock(9, 0, { now })),
        repeat: "daily",
        activePreset: presetId,
      };
    case "tomorrow-morning":
      return {
        ...draft,
        triggerKind: "schedule",
        nextRunText: formatRoutineTime(nextLocalWallClock(9, 0, { forceTomorrow: true, now })),
        repeat: "once",
        activePreset: presetId,
      };
  }
}

export interface RoutineDraftValidation {
  valid: boolean;
  timeError?: string;
  intervalError?: string;
  workError?: string;
}

export function validateRoutineDraft(
  draft: RoutineDraft,
  openWorkIds: ReadonlySet<string>,
  now = Date.now(),
  existing?: Routine,
): RoutineDraftValidation {
  if (draft.triggerKind === "work_done") {
    const workOk = draft.settled
      ? Boolean(draft.workId)
      : Boolean(draft.workId) && openWorkIds.has(draft.workId);
    const valid = Boolean(draft.name.trim() && draft.prompt.trim() && workOk);
    return {
      valid,
      ...(!workOk ? { workError: "请选择一个进行中的上游事项" } : {}),
    };
  }

  const parsedTime = parseRoutineTime(draft.nextRunText.trim());
  const unchangedScheduleTime =
    !draft.isNew &&
    existing?.trigger.kind === "schedule" &&
    formatRoutineTime(existing.trigger.nextRunAt) === draft.nextRunText.trim();

  let timeError: string | undefined;
  if (!Number.isFinite(parsedTime)) {
    timeError = "请填写有效的本地时间，格式为 YYYY-MM-DD HH:mm:ss";
  } else if (!unchangedScheduleTime && parsedTime <= now) {
    timeError = "下次运行时间须晚于当前时间";
  }

  const intervalMs = intervalMsFromDraft(draft);
  let intervalError: string | undefined;
  if (draft.repeat === "custom" && (!Number.isFinite(intervalMs) || (intervalMs ?? 0) < 1000)) {
    intervalError = "自定义间隔须大于 0 分钟";
  }

  const valid = Boolean(
    draft.name.trim() &&
      draft.prompt.trim() &&
      !timeError &&
      !intervalError,
  );
  return {
    valid,
    ...(timeError ? { timeError } : {}),
    ...(intervalError ? { intervalError } : {}),
  };
}

export function draftToRoutine(draft: RoutineDraft, existing?: Routine): Routine {
  const name = draft.name.trim();
  const prompt = draft.prompt.trim();
  const base = existing
    ? {
        ...(existing.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
        ...(existing.settlement ? { settlement: existing.settlement } : {}),
      }
    : {};

  if (draft.triggerKind === "work_done") {
    return {
      id: draft.id,
      botId: draft.botId,
      name,
      prompt,
      enabled: draft.enabled,
      ...base,
      trigger: {
        kind: "work_done",
        workId: draft.workId,
      },
    };
  }

  const nextRunAt = parseRoutineTime(draft.nextRunText.trim());
  const intervalMs = intervalMsFromDraft(draft);
  return {
    id: draft.id,
    botId: draft.botId,
    name,
    prompt,
    enabled: draft.enabled,
    ...base,
    trigger: {
      kind: "schedule",
      nextRunAt,
      ...(intervalMs && Number.isFinite(intervalMs) ? { intervalMs } : {}),
    },
  };
}

export function formatRoutineRepeatShort(intervalMs: number | undefined): string {
  if (!intervalMs || intervalMs <= 0) return "一次";
  if (intervalMs === DAY_MS) return "每天";
  if (intervalMs === HOUR_MS) return "每小时";
  const mins = Math.round(intervalMs / MINUTE_MS);
  if (mins >= 60 && mins % 60 === 0) return `每 ${mins / 60} 小时`;
  return `每 ${mins} 分钟`;
}

export function formatRoutineCompactCard(
  routine: Routine,
  worksById: ReadonlyMap<string, Work>,
): {
  mode: "schedule" | "work_done";
  modeLabel: string;
  summary: string;
  badge?: string;
  settled: boolean;
  canToggle: boolean;
} {
  const info = routineDisplay(routine, worksById, "manage");
  if (routine.trigger.kind === "schedule") {
    const repeatLabel = formatRoutineRepeatShort(routine.trigger.intervalMs);
    const timeShort = formatRoutineTime(routine.trigger.nextRunAt).slice(5, 16);
    const summary = routine.enabled
      ? `${timeShort} · ${repeatLabel}`
      : `已暂停 · ${repeatLabel}`;
    return {
      mode: "schedule",
      modeLabel: "定时",
      summary,
      ...(!routine.enabled ? { badge: "已暂停" } : {}),
      settled: false,
      canToggle: true,
    };
  }

  return {
    mode: "work_done",
    modeLabel: "事项接力",
    summary: info.description,
    ...(info.badge ? { badge: info.badge } : {}),
    settled: info.settled,
    canToggle: info.canToggle,
  };
}
