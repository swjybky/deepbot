import type { Work } from "../../state/runtime";

export const ACTIVITY_ROW_HEIGHT = 52;
export const ACTIVITY_MAX_POPOVER_HEIGHT = 460;
const popoverChromeHeight = 28;
const sectionHeaderHeight = 36;
const sectionGap = 17;
const emptySectionHeight = 44;
const heightSafetyMargin = 4;

export type BadgeTone = "idle" | "active";

export type RunningBadgeDisplay = {
  count: number;
  text: string;
  tone: BadgeTone;
};

export function formatRunningBadge(rawCount: number): RunningBadgeDisplay {
  const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  if (count === 0) return { count: 0, text: "0", tone: "idle" };
  return { count, text: count > 99 ? "99+" : String(count), tone: "active" };
}

export function selectRunningWorks(works: readonly Work[]): Work[] {
  return works.filter((work) => work.state === "open" && work.phase === "running");
}

export type ActivityLayoutInput = {
  availableHeight: number;
  workRows: number;
  routineRows: number;
};

function fitSectionHeight(rows: number, budget: number) {
  if (rows <= 0 || budget <= 0) return 0;
  const natural = rows * ACTIVITY_ROW_HEIGHT;
  if (natural <= budget) return natural;
  return budget >= ACTIVITY_ROW_HEIGHT ? Math.floor(budget / ACTIVITY_ROW_HEIGHT) * ACTIVITY_ROW_HEIGHT : budget;
}

export function botActivityListHeights({ availableHeight, workRows, routineRows }: ActivityLayoutInput) {
  const usableHeight = Math.min(ACTIVITY_MAX_POPOVER_HEIGHT, Math.max(0, availableHeight));
  let fixedHeight = popoverChromeHeight + sectionHeaderHeight * 2 + sectionGap + heightSafetyMargin;
  if (workRows === 0) fixedHeight += emptySectionHeight;
  if (routineRows === 0) fixedHeight += emptySectionHeight;

  const budget = Math.max(0, Math.floor(usableHeight - fixedHeight));
  const workNeed = workRows * ACTIVITY_ROW_HEIGHT;
  const routineNeed = routineRows * ACTIVITY_ROW_HEIGHT;
  if (workNeed === 0) return { worksHeight: 0, routinesHeight: fitSectionHeight(routineRows, budget) };
  if (routineNeed === 0) return { worksHeight: fitSectionHeight(workRows, budget), routinesHeight: 0 };

  const half = Math.floor(budget / 2);
  if (workNeed <= half) return { worksHeight: workNeed, routinesHeight: fitSectionHeight(routineRows, budget - workNeed) };
  if (routineNeed <= half) return { worksHeight: fitSectionHeight(workRows, budget - routineNeed), routinesHeight: routineNeed };
  const worksHeight = fitSectionHeight(workRows, half);
  return { worksHeight, routinesHeight: fitSectionHeight(routineRows, budget - worksHeight) };
}
