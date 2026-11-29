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
