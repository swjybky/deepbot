import type { Routine, Work } from "./runtime";
import { formatRoutineTime } from "./routine-time";

export type RoutineDisplayInfo = {
  description: string;
  badge?: string;
  canToggle: boolean;
  settled: boolean;
  upstreamWork?: Work;
};

export function routineDisplay(
  routine: Routine,
  worksById: ReadonlyMap<string, Work>,
  mode: "upcoming" | "manage",
): RoutineDisplayInfo {
  if (routine.trigger.kind === "schedule") {
    const suffix = routine.trigger.intervalMs
      ? ` · 每 ${routine.trigger.intervalMs / 60000} 分钟`
      : " · 一次";
    const base = routine.enabled ? formatRoutineTime(routine.trigger.nextRunAt) : "已暂停";
    return {
      description: mode === "manage" ? `${base}${suffix}` : base,
      canToggle: true,
      settled: false,
    };
  }

  const work = worksById.get(routine.trigger.workId);
  const title = work?.title ?? "关联事项";
  const upstreamOpen = work?.state === "open";
  const withWork = work ? { upstreamWork: work } : {};

  if (routine.settlement) {
    switch (routine.settlement.reason) {
      case "triggered":
        return {
          description: `已触发 · 「${title}」已完成`,
          badge: "已触发",
          canToggle: upstreamOpen,
          settled: true,
          ...withWork,
        };
      case "work_failed":
        return {
          description: `已停用 · 「${title}」已失败`,
          badge: "已停用",
          canToggle: upstreamOpen,
          settled: true,
          ...withWork,
        };
      case "work_cancelled":
        return {
          description: `已停用 · 「${title}」已取消`,
          badge: "已停用",
          canToggle: upstreamOpen,
          settled: true,
          ...withWork,
        };
      case "work_missing":
        return {
          description: "已停用 · 关联事项不存在",
          badge: "已停用",
          canToggle: false,
          settled: true,
        };
    }
  }

  if (routine.enabled) {
    return {
      description: `等待「${title}」完成 · 一次`,
      badge: "等待中",
      canToggle: true,
      settled: false,
      ...withWork,
    };
  }

  return {
    description: `已暂停 · 等待「${title}」`,
    badge: "已暂停",
    canToggle: upstreamOpen,
    settled: false,
    ...withWork,
  };
}
