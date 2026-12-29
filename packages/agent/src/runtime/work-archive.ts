import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import type { Artifact, Assignment, Report, Work } from "../protocol.ts";
import { copy, type Ledger } from "../work/ledger.ts";
import type { DeepBotApp } from "./app.ts";
import { ctx } from "./conversation-values.ts";

/** Ended works kept in the ledger, and so in the default lists, per Bot. Older ones live in their own document. */
export const RECENT_ENDED_WORKS = 100;

/** `reports` is empty on a partitioned board, whose report records are already separate documents. */
export type ArchivedWork = { work: Work; assignments: Assignment[]; artifacts: Artifact[]; reports: Report[] };

const family = { version: 1, scope: "conversation", history: "latest", fork: "initial", family: true } as const;
/** Key: work id. */
const ArchivedWorkDoc = defineDocFamily<Partial<ArchivedWork>, null>({
  ...family, kind: "deepbot.work-archive", initial: () => ({}), checkpointWhen: () => true,
});
/** Key: Bot id. Archive order, oldest first. */
const ArchivedWorkIdsDoc = defineDocFamily<{ ids: string[] }, null>({
  ...family, kind: "deepbot.work-archive-ids", initial: () => ({ ids: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
});

/** Works that something unfinished still reads or writes. */
function pinnedWorks(l: Ledger): Set<string> {
  const pinned = new Set<string>();
  const byAssignment = new Map(l.data.assignments.map(a => [a.id, a.workId]));
  for (const a of l.data.assignments) if (a.state !== "ended") pinned.add(a.workId);
  for (const e of l.effects) pinned.add(byAssignment.get(e.assignmentId) ?? "");
  for (const i of l.inbox) if (i.workId) pinned.add(i.workId);
  for (const q of l.data.attentions) if (q.state === "open" && q.workId) pinned.add(q.workId);
  for (const r of l.data.routines) if (r.trigger.kind === "work_done") pinned.add(r.trigger.workId);
  // Accepting a parent checks its children, and a child may still hand its result to the parent.
  const open = new Set(l.data.works.filter(w => w.state === "open").map(w => w.id));
  for (const w of l.data.works) if (w.parentWorkId) {
    if (open.has(w.parentWorkId)) pinned.add(w.id);
    if (open.has(w.id)) pinned.add(w.parentWorkId);
  }
  return pinned;
}

/** Moves the oldest ended works beyond each Bot's window out of the ledger. Safe to repeat. */
export async function archiveOldWorks(app: DeepBotApp, tx: Tx, l: Ledger): Promise<number> {
  const ended = new Map<string, Work[]>();
  for (const w of l.data.works) if (w.state === "ended") {
    const list = ended.get(w.ownerBotId);
    if (list) list.push(w); else ended.set(w.ownerBotId, [w]);
  }
  if (![...ended.values()].some(list => list.length > RECENT_ENDED_WORKS)) return 0;
  const pinned = pinnedWorks(l);
  const moved = new Map<string, ArchivedWork>();
  for (const bot of l.data.bots) {
    const old = (ended.get(bot.id) ?? []).sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(RECENT_ENDED_WORKS).filter(w => !pinned.has(w.id)).reverse();
    if (!old.length) continue;
    for (const w of old) moved.set(w.id, { work: copy(w), assignments: [], artifacts: [], reports: [] });
    const index = await tx.doc(ArchivedWorkIdsDoc, app.root.id, bot.id, null);
    const known = new Set(index.ids);
    index.ids.push(...old.map(w => w.id).filter(id => !known.has(id)));
    if (bot.seenDoneWorkIds?.some(id => moved.has(id))) bot.seenDoneWorkIds = copy(bot.seenDoneWorkIds.filter(id => !moved.has(id)));
  }
  if (!moved.size) return 0;
  const owner = new Map<string, ArchivedWork>();
  for (const a of l.data.assignments) {
    const entry = moved.get(a.workId);
    if (entry) { entry.assignments.push(copy(a)); owner.set(a.id, entry); }
  }
  for (const a of l.data.artifacts) moved.get(a.workId)?.artifacts.push(copy(a));
  if (!app.board) {
    for (const r of l.reports) owner.get(r.assignmentId)?.reports.push(copy(r));
    l.reports = copy(l.reports.filter(r => !owner.has(r.assignmentId)));
  }
  for (const [id, entry] of moved) Object.assign(await tx.doc(ArchivedWorkDoc, app.root.id, id, null), entry);
  l.data.works = copy(l.data.works.filter(w => !moved.has(w.id)));
  l.data.assignments = copy(l.data.assignments.filter(a => !moved.has(a.workId)));
  l.data.artifacts = copy(l.data.artifacts.filter(a => !moved.has(a.workId)));
  return moved.size;
}

/** Outside a transaction only. */
export async function archivedWork(app: DeepBotApp, workId: string): Promise<ArchivedWork | undefined> {
  const entry = await app.harness.snapshot(ArchivedWorkDoc, app.root.id, workId, ctx);
  return entry?.work ? copy(entry as ArchivedWork) : undefined;
}

/** A Bot's archived works, newest first. Outside a transaction only. */
export async function* archivedWorks(app: DeepBotApp, botId: string): AsyncGenerator<ArchivedWork> {
  const ids = (await app.harness.snapshot(ArchivedWorkIdsDoc, app.root.id, botId, ctx))?.ids ?? [];
  for (const id of ids.toReversed()) {
    const entry = await archivedWork(app, id);
    if (entry) yield entry;
  }
}

/** The ledger as if this one work had never been archived, for read-only use. */
export async function ledgerWithWork(app: DeepBotApp, workId: string | undefined): Promise<Readonly<Ledger>> {
  const l = await app.ledgerSnapshot();
  if (!workId || l.data.works.some(w => w.id === workId)) return l;
  const entry = await archivedWork(app, workId);
  if (!entry) return l;
  return {
    ...l,
    reports: [...entry.reports, ...l.reports],
    data: {
      ...l.data,
      works: [entry.work, ...l.data.works],
      assignments: [...entry.assignments, ...l.data.assignments],
      artifacts: [...entry.artifacts, ...l.data.artifacts],
    },
  };
}

function putBack(app: DeepBotApp, l: Ledger, entries: ArchivedWork[]) {
  l.data.works = [...entries.map(e => e.work), ...l.data.works];
  l.data.assignments = [...entries.flatMap(e => e.assignments), ...l.data.assignments];
  l.data.artifacts = [...entries.flatMap(e => e.artifacts), ...l.data.artifacts];
  if (!app.board) l.reports = [...entries.flatMap(e => e.reports), ...l.reports];
}

/**
 * Puts an archived work back before a mutation touches it. If the mutation leaves it ended, the same commit
 * archives it again, so clients only ever see it return as reopened.
 */
export async function restoreWork(app: DeepBotApp, tx: Tx, l: Ledger, botId: string, workId: string): Promise<void> {
  if (l.data.works.some(w => w.id === workId)) return;
  const index = await tx.doc(ArchivedWorkIdsDoc, app.root.id, botId, null);
  const at = index.ids.indexOf(workId);
  if (at < 0) return;
  index.ids.splice(at, 1);
  putBack(app, l, [copy(await tx.doc(ArchivedWorkDoc, app.root.id, workId, null)) as ArchivedWork]);
  await tx.retireDoc(ArchivedWorkDoc, app.root.id, workId);
}

/** Puts every archived work of a Bot back, so deleting or moving the Bot covers them like any other work. */
export async function restoreAllWorks(app: DeepBotApp, tx: Tx, l: Ledger, botId: string): Promise<void> {
  const { ids } = await tx.doc(ArchivedWorkIdsDoc, app.root.id, botId, null);
  const entries: ArchivedWork[] = [];
  for (const id of ids) {
    entries.push(copy(await tx.doc(ArchivedWorkDoc, app.root.id, id, null)) as ArchivedWork);
    await tx.retireDoc(ArchivedWorkDoc, app.root.id, id);
  }
  putBack(app, l, entries);
  await tx.retireDoc(ArchivedWorkIdsDoc, app.root.id, botId);
}
