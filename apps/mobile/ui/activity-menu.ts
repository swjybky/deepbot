import type { PanelResult, PanelRow } from "../../../packages/agent/src/protocol.ts";

export type ActivityMenuState = {
  rows: PanelRow[];
  routines: string[];
  moreRoutines: boolean;
};

export const emptyActivityMenuState: ActivityMenuState = {
  rows: [],
  routines: [],
  moreRoutines: false,
};

const rowKey = (row: PanelRow) => row.kind + ":" + row.id;

/** Applies a `panel.query` (`topic: "activity"`) snapshot or delta to the chat activity & routines popover state. */
export function applyActivityPanelResult(prev: ActivityMenuState, result: PanelResult): ActivityMenuState {
  let rows = prev.rows;
  if (result.reset) {
    rows = result.rows ?? [];
  } else if (result.rows || result.order || result.remove) {
    const byId = new Map(rows.map((row) => [rowKey(row), row]));
    for (const key of result.remove ?? []) byId.delete(key);
    for (const row of result.rows ?? []) byId.set(rowKey(row), row);
    rows = (result.order ?? [...byId.keys()]).flatMap((key) => byId.get(key) ?? []);
  }

  let routines = prev.routines;
  if (result.sections) {
    routines = [...(result.sections.find((section) => section.title === "即将进行")?.rows ?? [])];
  } else if (result.reset) {
    routines = [];
  }

  const moreRoutines = result.moreRoutines !== undefined
    ? result.moreRoutines
    : result.reset
      ? false
      : prev.moreRoutines;

  return { rows, routines, moreRoutines };
}

export function activeWorkRows(state: ActivityMenuState): PanelRow[] {
  return state.rows.filter((row) => row.kind === "work");
}

export type MobileRoutineRow = {
  title: string;
  subtitle?: string;
  kind: "schedule" | "work_done";
  paused: boolean;
};

const PAUSED_SUFFIX = " · 已暂停";
const WAIT_MARKER = " · 等待「";

/** Parses an Activity panel upcoming-routine string for mobile menu icon and subtitle display. */
export function parseMobileRoutineRow(raw: string): MobileRoutineRow {
  if (raw.endsWith(PAUSED_SUFFIX)) {
    const base = raw.slice(0, -PAUSED_SUFFIX.length) || raw;
    const waitIdx = base.indexOf(WAIT_MARKER);
    if (waitIdx > 0) {
      return {
        title: base.slice(0, waitIdx),
        subtitle: `已暂停 · ${base.slice(waitIdx + 3)}`,
        kind: "work_done",
        paused: true,
      };
    }
    return { title: base, subtitle: "已暂停", kind: "schedule", paused: true };
  }
  const waitIdx = raw.indexOf(WAIT_MARKER);
  if (waitIdx > 0 && raw.endsWith("」完成")) {
    return {
      title: raw.slice(0, waitIdx),
      subtitle: raw.slice(waitIdx + 3),
      kind: "work_done",
      paused: false,
    };
  }
  return { title: raw, kind: "schedule", paused: false };
}

export type ActivityCountBadge = {
  count: number | null;
  text: string;
  active: boolean;
  accessibilityLabel: string;
};

/** Derives the chat top-right trigger's running-work count display from the live Bot summary. */
export function activityCountBadge(
  bot: { runningWorkCount?: number; share?: unknown },
  available: boolean,
): ActivityCountBadge {
  if (!available || (bot.share && bot.runningWorkCount === undefined)) {
    return { count: null, text: "–", active: false, accessibilityLabel: "事项与例行" };
  }
  const count = typeof bot.runningWorkCount === "number" && Number.isSafeInteger(bot.runningWorkCount) && bot.runningWorkCount > 0
    ? bot.runningWorkCount
    : 0;
  return {
    count,
    text: count > 99 ? "99+" : String(count),
    active: count > 0,
    accessibilityLabel: `事项与例行，进行中 ${count} 件`,
  };
}
