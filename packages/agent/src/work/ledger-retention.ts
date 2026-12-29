import { same } from "./board-store.ts";
import { copy, isPlainProgress, type Ledger } from "./ledger.ts";
import type { Assignment } from "../protocol.ts";

/** Reports kept per assignment, newest first. Key reports are everything a later step can still depend on. */
const LIVE_QUOTA = { progress: 20, key: 200 };
const ENDED_QUOTA = { progress: 3, key: 25 };
/** Hard cap of the monolithic ledger. Only reports something still waits on may exceed it. */
export const MAX_LEDGER_REPORTS = 1000;
export const LEDGER_WARN_CHARS = 8 * 1024 * 1024;
const WARN_INTERVAL_MS = 10 * 60_000;

/** Reports still referenced by queued inputs, effects, open requests, a feed cursor or an unfinished review. */
function pinnedReports(l: Ledger, assignments: Map<string, Assignment>): Set<string> {
  const pinned = new Set<string>();
  for (const i of l.inbox) if (i.id.startsWith("report:")) pinned.add(i.id.slice("report:".length));
  for (const e of l.effects) if (e.reportId) pinned.add(e.reportId);
  for (const q of l.data.attentions)
    if (q.state === "open" && q.id.startsWith("report-attention:")) pinned.add(q.id.slice("report-attention:".length));
  for (const a of assignments.values()) if (a.state !== "ended" && a.cursor) pinned.add(a.cursor);
  const current = new Set<string>();
  for (const w of l.data.works) if (w.state === "open" && w.assignmentId) current.add(w.assignmentId);
  for (let i = l.reports.length - 1; i >= 0; i--) {
    const r = l.reports[i]!;
    if (r.kind === "ready" && current.delete(r.assignmentId)) pinned.add(r.id);
  }
  return pinned;
}

/** Drops reports nothing depends on any more. Returns how many were removed. */
export function pruneReports(l: Ledger, max = MAX_LEDGER_REPORTS): number {
  const assignments = new Map(l.data.assignments.map(a => [a.id, a]));
  const pinned = pinnedReports(l, assignments);
  const counts = new Map<string, { progress: number; key: number }>();
  const drop = new Set<number>();
  // Oldest first within each rank: ended progress, ended key reports, live progress, live key reports.
  const spare: number[][] = [[], [], [], []];
  for (let i = l.reports.length - 1; i >= 0; i--) {
    const r = l.reports[i]!;
    const type = isPlainProgress(r) ? "progress" : "key";
    const owner = assignments.get(r.assignmentId);
    const live = owner !== undefined && owner.state !== "ended";
    let count = counts.get(r.assignmentId);
    if (!count) counts.set(r.assignmentId, count = { progress: 0, key: 0 });
    const position = count[type]++;
    if (pinned.has(r.id)) continue;
    if (position >= (live ? LIVE_QUOTA : ENDED_QUOTA)[type]) drop.add(i);
    else spare[(live ? 2 : 0) + (type === "key" ? 1 : 0)]!.push(i);
  }
  for (const rank of spare)
    while (rank.length && l.reports.length - drop.size > max) drop.add(rank.pop()!);
  if (!drop.size) return 0;
  if (drop.size > 64) l.reports = copy(l.reports.filter((_, i) => !drop.has(i)));
  // Single removals stay small deltas on a document draft.
  else for (const i of [...drop].sort((a, b) => b - a)) l.reports.splice(i, 1);
  return drop.size;
}

/**
 * Releases what only an unfinished assignment needs. Works, artifacts and messages stay; a brief keeps its goal,
 * launch options and folder, but not the copies of the Bot instructions and context sent to the executor.
 */
export function slimEndedAssignments(l: Ledger): void {
  const waiting = new Set(l.effects.map(e => e.assignmentId));
  const live = new Set<string>();
  for (const a of l.data.assignments) {
    if (a.state !== "ended" || waiting.has(a.id)) { live.add(a.id); continue; }
    const { brief } = a;
    if (brief.instructions) brief.instructions = "";
    if (brief.context) brief.context = "";
    const dispatch = brief.dispatch;
    if (dispatch && dispatch.kind !== "new" && dispatch.artifacts) delete dispatch.artifacts;
    if (dispatch && dispatch.kind !== "reopen" && dispatch.context) delete dispatch.context;
  }
  for (const id of Object.keys(l.selfSubmissions)) if (!live.has(id)) delete l.selfSubmissions[id];
  if (l.selfSeen.some(id => !live.has(id.slice("self:".length, id.lastIndexOf(":")))))
    l.selfSeen = l.selfSeen.filter(id => live.has(id.slice("self:".length, id.lastIndexOf(":"))));
  if (l.approvals.some(a => !live.has(a.assignmentId)))
    l.approvals = copy(l.approvals.filter(a => live.has(a.assignmentId)));
}

type Json = null | string | number | boolean | Json[] | { [key: string]: Json | undefined };
const isObject = (v: unknown): v is { [key: string]: Json | undefined } => v !== null && typeof v === "object" && !Array.isArray(v);
const idsOf = (rows: Json[]) => {
  const ids = rows.map(row => isObject(row) && typeof row.id === "string" ? row.id : undefined);
  return ids.includes(undefined) || new Set(ids).size !== ids.length ? undefined : ids as string[];
};

function writeArray(draft: Json[], before: Json[], after: Json[]) {
  const oldIds = idsOf(before), newIds = idsOf(after);
  if (oldIds && newIds) {
    // Rows with an id: remove, then edit in place, then insert, so an edit never rewrites its neighbours.
    const wanted = new Set(newIds), rows = [...before];
    for (let i = rows.length - 1; i >= 0; i--) if (!wanted.has(oldIds[i]!)) { draft.splice(i, 1); rows.splice(i, 1); }
    const known = new Set(oldIds);
    const kept = after.filter((_, i) => known.has(newIds[i]!));
    if (kept.every((row, i) => (row as { id: string }).id === (rows[i] as { id: string }).id)) {
      kept.forEach((row, i) => { if (!same(rows[i], row)) writeObject(draft[i] as object, rows[i] as object, row as object); });
      after.forEach((row, i) => { if (!known.has(newIds[i]!)) draft.splice(i, 0, row); });
      return;
    }
    draft.splice(0, draft.length, ...after);
    return;
  }
  let start = 0, end = 0;
  const shared = Math.min(before.length, after.length);
  while (start < shared && same(before[start], after[start])) start++;
  while (end < shared - start && same(before[before.length - 1 - end], after[after.length - 1 - end])) end++;
  draft.splice(start, before.length - end - start, ...after.slice(start, after.length - end));
}

function writeObject(draft: object, before: object, after: object) {
  const target = draft as Record<string, Json>, old = before as Record<string, Json>, next = after as Record<string, Json>;
  for (const key of Object.keys(old)) if (!Object.hasOwn(next, key)) delete target[key];
  for (const key of Object.keys(next)) {
    const a = old[key], b = next[key]!;
    if (a !== undefined && same(a, b)) continue;
    if (Array.isArray(a) && Array.isArray(b)) writeArray(target[key] as Json[], a, b);
    else if (isObject(a) && isObject(b)) writeObject(target[key] as object, a, b);
    else target[key] = b;
  }
}

/** Writes only what changed between two JSON states, so storage appends a small delta instead of a new base. */
export function writeLedgerChanges(draft: Ledger, before: string, next: string): void {
  writeObject(draft, JSON.parse(before) as Ledger, JSON.parse(next) as Ledger);
}

/** Warns when the ledger grows past what the main thread can serialize without stalls. */
export class LedgerSizeMonitor {
  private lastWarnAt = -Infinity;
  check(l: Readonly<Ledger>, chars: number, now = Date.now()): void {
    if ((chars < LEDGER_WARN_CHARS && l.reports.length <= MAX_LEDGER_REPORTS) || now - this.lastWarnAt < WARN_INTERVAL_MS) return;
    this.lastWarnAt = now;
    const { data, ...rest } = l;
    const largest = [...Object.entries(rest), ...Object.entries(data)]
      .map(([name, value]) => ({ name, chars: JSON.stringify(value)?.length ?? 0, ...(Array.isArray(value) ? { count: value.length } : {}) }))
      .sort((a, b) => b.chars - a.chars).slice(0, 5);
    console.error("deepbot ledger size warning:", JSON.stringify({ chars, reports: l.reports.length, largest }));
  }
}
