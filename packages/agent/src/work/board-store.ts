import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, type ConversationId, type DocumentReader, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { Assignment, Attention, Bot, Message, Report, SessionRef, Thread, Work } from "../protocol.ts";
import { copy, CoreDoc, isPlainProgress, markWorkUpdated, reportInputText, type Ledger } from "./ledger.ts";

const semantics = { version: 1, scope: "conversation", history: "latest", fork: "initial" } as const;
export function boardMember<T extends JsonObject>(kind: string, initial: () => T, maxDeltas = 32) {
  return defineDocFamily<T, null>({ ...semantics, kind: `deepbot.board.${kind}`, family: true, initial,
    checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= maxDeltas });
}
const member = boardMember;
export const FormatDoc = defineDoc<{ active: boolean; offset: number; verified: number; source: string }>({ ...semantics, kind: "deepbot.board.format", initial: () => ({ active: false, offset: 0, verified: 0, source: "" }), checkpointWhen: () => true });
export const VisibleDoc = defineDoc({ ...semantics, kind: "deepbot.board.visible", initial: (): { seq: number; previous: number; workId: string } => ({ seq: 0, previous: -1, workId: "" }), checkpointWhen: () => true });
const WorkflowPage = member("workflow-page", (): { ids: string[] } => ({ ids: [] }));
const WorkflowCount = member("workflow-count", () => ({ count: 0 }));
export const snapshotCollections = ["artifacts", "attentions", "routines", "messages", "bots", "threads", "rules", "memories", "modelConfigs", "connectors", "teams"] as const;
export const workflowCollections = ["inbox", "effects", "approvals", ...snapshotCollections] as const;
type WorkflowRow = Ledger["inbox"][number] | Ledger["effects"][number] | Ledger["approvals"][number] | NonNullable<Ledger["data"][typeof snapshotCollections[number]]>[number];
const WorkflowItem = member("workflow-item", (): { value?: WorkflowRow } => ({}));
type Collection = typeof workflowCollections[number];
function collection(l: Ledger, name: Collection) {
  return (name === "inbox" || name === "effects" || name === "approvals" ? l[name] : l.data[name]) ?? [];
}
async function readIds(count: number, name: string, pageAt: (index: number) => Promise<{ readonly ids: readonly string[] } | undefined>) {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 32) {
    const page = await pageAt(i / 32);
    if (!page || page.ids.length !== Math.min(32, count - i)) throw new Error(`分页索引损坏 ${name}`);
    ids.push(...page.ids);
  }
  return ids;
}
const RequestValue = member("request-value", (): { response?: string } => ({}));
const markerNames = ["selfSeen", "notifiedReports"] as const;
const WorkBody = member("work-body", (): Partial<Work> => ({}));
const WorkState = member("work-state", (): Partial<Work> & { progressKey?: string; liveStatus?: string } => ({}), 4);
const AssignmentBody = member("assignment-body", (): Partial<Assignment> => ({}));
const AssignmentState = member("assignment-state", (): Partial<Assignment> => ({}), 4);
const workFields = ["phase", "state", "outcome", "progress", "revision", "updatedAt", "assignmentId", "reviewAttempts"] as const;
const assignmentFields = ["workId", "assignee", "state", "outcome", "sessionRef", "taskId", "cursor", "attempt"] as const;
const AuditSequence = member("audit-sequence", () => ({ next: 0 }), 0);
const AuditHead = member("audit-head", (): { count: number; nonProgress?: number; manual?: string; ready?: string; progress?: string[] } => ({ count: 0 }), 0);
const AuditPage = member("audit-page", (): { keys: string[] } => ({ keys: [] }));
/** Plain progress kept per assignment, outside the audit pages; each new line replaces the oldest. */
const RECENT_PROGRESS = 20;
type Payload = { report?: Report; blocks?: number; digest?: string };
const Source = member("source-report", (): Payload => ({}));
const AuditRecord = member("report", (): Payload & { ordinal?: number; owner?: string; id?: string; source?: string } => ({}));
const Block = member("report-block", () => ({ bytes: "" }));
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const pageKey = (owner: string, i: number) => `${digest(owner)}/${Math.floor(i / 32)}`;
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const arrA = Array.isArray(a);
  if (arrA !== Array.isArray(b)) return false;
  if (arrA) {
    const x = a as unknown[], y = b as unknown[];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (!same(x[i], y[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  const keysX = Object.keys(x);
  let countX = 0;
  for (const k of keysX) {
    if (x[k] === undefined) continue;
    countX++;
    if (!same(x[k], y[k])) return false;
  }
  let countY = 0;
  for (const k of Object.keys(y)) if (y[k] !== undefined) countY++;
  return countX === countY;
}

// Change only fields owned by this document. A periodic base can contain at most this member.
function replaceFields<T extends object>(target: T, next: Partial<T>) {
  for (const key of Object.keys(target) as (keyof T)[]) if (!(key in next)) delete target[key];
  for (const key of Object.keys(next) as (keyof T)[]) if (!same(target[key], next[key])) target[key] = next[key]!;
}
function split<T extends object>(value: T, fields: readonly (keyof T)[]) {
  const body: Partial<T> = { ...value }, state: Partial<T> = {};
  for (const key of fields) if (key in body) { state[key] = body[key]!; delete body[key]; }
  return { body, state };
}
export type ReportFeed = { assignmentId: string; taskId: string; ref: SessionRef; expectedCursor: string | undefined };
// The cursor is opaque. An old duplicate can repair a lagging cursor only if both positions are proven ordered.
export async function advanceReport(report: Report, a: Pick<Assignment, "taskId" | "sessionRef" | "cursor">, feed: ReportFeed | undefined, positionOf: (id: string) => Promise<number | undefined>) {
  if (feed && (feed.assignmentId !== report.assignmentId || a.taskId !== feed.taskId || JSON.stringify(a.sessionRef) !== JSON.stringify(feed.ref) || a.cursor !== feed.expectedCursor))
    throw new Error("汇报的派工、会话或游标已变更");
  const previous = await positionOf(report.id);
  if (feed && a.cursor !== report.id) {
    const position = previous !== undefined && a.cursor ? await positionOf(a.cursor) : undefined;
    if (previous === undefined || !a.cursor || (position !== undefined && position < previous)) a.cursor = report.id;
  }
  return previous === undefined;
}
function clonePlain<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(clonePlain) as T;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = clonePlain(v);
  }
  return out as T;
}

export class BoardStore {
  readonly root: ConversationId;
  private cached: { seq: number; ledger: Ledger } | undefined;
  private pendingCache: { seq: number; ledger: Ledger } | undefined;
  private cacheDirty = false;
  constructor(root: ConversationId) { this.root = root; }
  invalidateCache() {
    this.cached = undefined;
    this.pendingCache = undefined;
    this.cacheDirty = false;
  }
  commitCache() {
    if (this.pendingCache) {
      this.cached = this.pendingCache;
      this.pendingCache = undefined;
      this.cacheDirty = false;
    } else if (this.cacheDirty) {
      this.cached = undefined;
      this.cacheDirty = false;
    }
  }
  onCommit(changes: readonly { type: string; record?: { kind?: string } }[]) {
    let touchesBoard = false;
    for (const c of changes) {
      if (c.type !== "document") continue;
      const kind = c.record?.kind;
      if (!kind) continue;
      if (
        kind === CoreDoc.definition.kind ||
        kind === VisibleDoc.definition.kind ||
        kind.startsWith("deepbot.board.workflow-") ||
        kind.startsWith("deepbot.board.work-") ||
        kind.startsWith("deepbot.board.assignment-") ||
        kind.startsWith("deepbot.board.request-")
      ) {
        touchesBoard = true;
        break;
      }
    }
    if (!touchesBoard) return;
    if (this.pendingCache) {
      this.cached = this.pendingCache;
      this.pendingCache = undefined;
      this.cacheDirty = false;
    } else {
      this.cached = undefined;
      this.cacheDirty = false;
    }
  }
  async snapshotCached(reader: DocumentReader, ctx: Context): Promise<Ledger | undefined> {
    const visible = await reader.snapshot(VisibleDoc, this.root, ctx);
    const seq = visible?.seq ?? 0;
    if (this.cached && !this.cacheDirty && this.cached.seq === seq) return this.cached.ledger;
    const loaded = await this.readState(reader, ctx);
    if (loaded && loaded.seq === seq) this.cached = { seq, ledger: loaded };
    return loaded;
  }
  async updateThreadRunState<T>(
    tx: Tx,
    action: (l: Ledger) => { result: T; touched: boolean },
  ): Promise<T | undefined> {
    const visible = await tx.doc(VisibleDoc, this.root);
    if (!this.cached || this.cacheDirty || this.cached.seq !== visible.seq) return undefined;
    const base = this.cached.ledger;
    const nextData = {
      ...base.data,
      typing: { ...base.data.typing },
      ...(base.data.chatActivity ? { chatActivity: { ...base.data.chatActivity } } : {}),
      ...(base.data.chatTools ? { chatTools: { ...base.data.chatTools } } : {}),
    };
    const nextLedger: Ledger = { ...base, data: nextData };
    const { result, touched } = action(nextLedger);
    if (!touched) return result;
    const core = await tx.doc(CoreDoc, this.root);
    core.data = {
      ...core.data,
      typing: nextLedger.data.typing,
      ...(nextLedger.data.chatActivity ? { chatActivity: nextLedger.data.chatActivity } : {}),
      ...(nextLedger.data.chatTools ? { chatTools: nextLedger.data.chatTools } : {}),
    };
    if (!nextLedger.data.chatActivity) delete core.data.chatActivity;
    if (!nextLedger.data.chatTools) delete core.data.chatTools;
    await this.publish(tx, nextLedger.seq);
    this.pendingCache = { seq: nextLedger.seq, ledger: nextLedger };
    return result;
  }
  private doc<T extends JsonObject>(tx: Tx, token: ReturnType<typeof member<T>>, key: string) {
    return tx.doc(token, this.root, key, null);
  }
  async ids(tx: Tx, name: string) {
    return readIds((await this.doc(tx, WorkflowCount, name)).count, name, i => this.doc(tx, WorkflowPage, `${name}/${i}`));
  }
  async addId(tx: Tx, name: string, id: string) {
    const head = await this.doc(tx, WorkflowCount, name);
    (await this.doc(tx, WorkflowPage, `${name}/${Math.floor(head.count / 32)}`)).ids.push(id);
    head.count++;
  }
  async saveIds(tx: Tx, name: string, ids: string[], previous: string[]) {
    for (let i = 0; i < Math.max(ids.length, previous.length); i += 32) {
      const next = ids.slice(i, i + 32);
      if (same(next, previous.slice(i, i + 32))) continue;
      if (!next.length) await tx.retireDoc(WorkflowPage, this.root, `${name}/${i / 32}`);
      else (await this.doc(tx, WorkflowPage, `${name}/${i / 32}`)).ids = next;
    }
    if (ids.length !== previous.length) (await this.doc(tx, WorkflowCount, name)).count = ids.length;
  }
  // Session publishes stored commits synchronously. Hold the exact projection until its durable visible revision arrives.
  readonly pendingWorks = new Map<number, Work>();
  async work(tx: Tx, id: string, progress?: string) {
    const body = await this.doc(tx, WorkBody, id);
    if (body.id !== id) throw new Error(`事项索引不匹配 ${id}`);
    const { progressKey, liveStatus, ...state } = await this.doc(tx, WorkState, id);
    if (progress !== undefined) state.progress = progress;
    else if (progressKey) {
      const manual = (await this.readRecord(tx, progressKey)).report.text;
      state.progress = liveStatus ? [manual, liveStatus].filter(Boolean).join("\n") : manual;
    }
    return { ...body, ...state, artifactIds: await this.ids(tx, `artifacts/${id}`), sourceMessageIds: await this.ids(tx, `sources/${id}`) } as Work;
  }
  async assignment(tx: Tx, id: string) {
    const body = await this.doc(tx, AssignmentBody, id);
    if (body.id !== id) throw new Error(`派工索引不匹配 ${id}`);
    return { ...body, ...await this.doc(tx, AssignmentState, id), inputIds: await this.ids(tx, `inputs/${id}`) } as Assignment;
  }
  async saveWork(tx: Tx, value: Work, previous?: Work, report?: Report) {
    const { body, state } = split(value, workFields);
    delete body.artifactIds;
    delete body.sourceMessageIds;
    await this.saveIds(tx, `artifacts/${value.id}`, value.artifactIds, previous?.artifactIds ?? []);
    await this.saveIds(tx, `sources/${value.id}`, value.sourceMessageIds, previous?.sourceMessageIds ?? []);
    replaceFields(await this.doc(tx, WorkBody, value.id), body);
    const hot = await this.doc(tx, WorkState, value.id);
    const accepted = report && value.assignmentId === report.assignmentId && value.progress === report.text;
    const key = accepted ? digest(report.id) : value.progress === previous?.progress ? hot.progressKey : undefined;
    if (key) delete state.progress;
    const keepStatus = !accepted && key && hot.liveStatus ? { liveStatus: hot.liveStatus } : {};
    replaceFields(hot, key ? { ...state, progressKey: key, ...keepStatus } : state);
  }
  async saveAssignment(tx: Tx, value: Assignment, previous?: Assignment) {
    const { body, state } = split(value, assignmentFields);
    delete body.inputIds;
    await this.saveIds(tx, `inputs/${value.id}`, value.inputIds, previous?.inputIds ?? []);
    replaceFields(await this.doc(tx, AssignmentBody, value.id), body);
    replaceFields(await this.doc(tx, AssignmentState, value.id), state);
  }
  async reportPosition(tx: Tx, id: string, owner: string) {
    const row = await this.doc(tx, AuditRecord, digest(id));
    if (row.ordinal !== undefined && (row.id !== id || row.owner !== owner)) throw new Error(`汇报 ID 或派工冲突 ${id}`);
    return row.ordinal;
  }
  private async readPayload(tx: Tx, row: Payload, key: string) {
    return this.decodePayload(row, key, async i => (await this.doc(tx, Block, `${key}/${i}`)).bytes);
  }
  private async decodePayload(row: Payload, key: string, bytesAt: (i: number) => Promise<string>) {
    let report = row.report;
    if (row.blocks) {
      const blocks: Buffer[] = [];
      for (let i = 0; i < row.blocks; i++) blocks.push(Buffer.from(await bytesAt(i), "base64"));
      const json = Buffer.concat(blocks);
      if (digest(json) !== row.digest) throw new Error(`汇报分块校验失败 ${key}`);
      report = JSON.parse(json.toString()) as Report;
    }
    if (!report) throw new Error(`汇报正文丢失 ${key}`);
    return report;
  }
  async receive(tx: Tx, report: Report) {
    const key = digest(report.id);
    const row = await this.doc(tx, Source, key);
    if (!row.blocks && !row.report) await this.writePayload(tx, row, `source/${key}`, report);
    else {
      const existing = await this.source(tx, key);
      if (existing.id !== report.id || existing.assignmentId !== report.assignmentId) throw new Error(`来源报告冲突 ${report.id}`);
    }
    return key;
  }
  async source(tx: Tx, key: string) {
    return this.readPayload(tx, await this.doc(tx, Source, key), `source/${key}`);
  }
  private async readRecord(tx: Tx, key: string) {
    const row = await this.doc(tx, AuditRecord, key);
    const report = row.source ? await this.source(tx, row.source) : await this.readPayload(tx, row, key);
    if (row.ordinal === undefined || digest(report.id) !== key || row.owner !== report.assignmentId) throw new Error(`汇报索引损坏 ${key}`);
    return { report, ordinal: row.ordinal };
  }
  async progress(tx: Tx, report: Report, feed: ReportFeed | undefined, sourceKey?: string) {
    const a = await this.doc(tx, AssignmentState, report.assignmentId);
    if (!a.workId) {
      if (feed) throw new Error(`派工不存在 ${report.assignmentId}`);
      return;
    }
    if (!await advanceReport(report, a, feed, id => this.reportPosition(tx, id, report.assignmentId))) return a.cursor;
    await this.append(tx, report, sourceKey);
    const work = await this.doc(tx, WorkState, a.workId);
    if (a.state !== "ended" && work.state === "open" && work.assignmentId === report.assignmentId) {
      const previousPhase = work.phase;
      if (work.phase === "waiting") {
        const attentions = await this.workflow(tx, "attentions") as { assignmentId?: string; workId?: string; state?: string }[];
        if (!attentions.some(q => (q.assignmentId === report.assignmentId || q.workId === a.workId) && q.state === "open")) {
          work.phase = "running";
        }
      }
      delete work.progress;
      delete work.liveStatus;
      work.progressKey = digest(report.id);
      markWorkUpdated(work, work.phase === previousPhase ? "progress" : "revision");
      await this.publishProgress(tx, a.workId, report.text);
    }
    return a.cursor;
  }
  async hasReport(reader: DocumentReader, ctx: Context, id: string, owner: string) {
    const row = await reader.snapshot(AuditRecord, this.root, digest(id), ctx);
    return row?.ordinal !== undefined && row.id === id && row.owner === owner;
  }
  async syncLive(tx: Tx, assignmentId: string, status: string) {
    const a = await this.doc(tx, AssignmentState, assignmentId);
    if (a.state !== "running" || !a.workId) return;
    const work = await this.doc(tx, WorkState, a.workId);
    if (work.state !== "open" || work.phase !== "running" || work.assignmentId !== assignmentId) return;
    const manual = (await this.doc(tx, AuditHead, assignmentId)).manual;
    if (manual) {
      if (work.progressKey === manual && work.liveStatus === status) return;
      delete work.progress;
      work.progressKey = manual;
      work.liveStatus = status;
    } else {
      if (work.progress === status && !work.progressKey) return;
      delete work.progressKey;
      delete work.liveStatus;
      work.progress = status;
    }
    markWorkUpdated(work, "progress");
    await this.publishProgress(tx, a.workId);
  }
  private async publishProgress(tx: Tx, workId: string, progress?: string) {
    const visible = await tx.doc(VisibleDoc, this.root);
    const seq = visible.seq + 1;
    await this.publish(tx, seq, workId);
    this.cacheDirty = true;
    this.pendingCache = undefined;
    this.pendingWorks.set(seq, copy(await this.work(tx, workId, progress)));
  }
  async append(tx: Tx, report: Report, sourceKey?: string) {
    const key = digest(report.id), row = await this.doc(tx, AuditRecord, key);
    if (row.ordinal !== undefined) throw new Error(`汇报 ID 重复 ${report.id}`);
    const head = await this.doc(tx, AuditHead, report.assignmentId);
    if (!head.count && !head.progress?.length) await this.addId(tx, "report-owners", report.assignmentId);
    const sequence = await this.doc(tx, AuditSequence, "global");
    row.ordinal = sequence.next++;
    row.id = report.id;
    row.owner = report.assignmentId;
    if (sourceKey && same(await this.source(tx, sourceKey), report)) row.source = sourceKey;
    else await this.writePayload(tx, row, key, report);
    if (report.kind === "progress") head.manual = key;
    if (isPlainProgress(report)) {
      head.progress = await this.retainProgress(tx, report.assignmentId, [...(head.progress ?? []), key]);
      return;
    }
    const page = await this.doc(tx, AuditPage, pageKey(report.assignmentId, head.count));
    if (page.keys.length !== head.count % 32) throw new Error("汇报页计数错误");
    page.keys.push(key);
    head.count++;
    if (report.kind === "ready") head.ready = key;
    if (report.kind !== "progress") {
      const index = head.nonProgress ?? 0;
      (await this.doc(tx, AuditPage, `detail/${pageKey(report.assignmentId, index)}`)).keys.push(key);
      head.nonProgress = index + 1;
    }
  }
  private async retireRecord(tx: Tx, key: string) {
    const row = await this.doc(tx, AuditRecord, key);
    for (let j = 0; j < (row.blocks ?? 0); j++) await tx.retireDoc(Block, this.root, `${key}/${j}`);
    await tx.retireDoc(AuditRecord, this.root, key);
  }
  private async retainProgress(tx: Tx, owner: string, keys: string[]) {
    if (keys.length <= RECENT_PROGRESS) return keys;
    // The work may still show an older line, and the feed resumes from its cursor.
    const { workId, cursor } = await this.doc(tx, AssignmentState, owner);
    const shown = workId ? (await this.doc(tx, WorkState, workId)).progressKey : undefined;
    const resume = cursor ? digest(cursor) : undefined;
    const oldest = keys.findIndex(key => key !== shown && key !== resume);
    await this.retireRecord(tx, keys[oldest]!);
    return keys.filter((_, i) => i !== oldest);
  }
  private async writePayload(tx: Tx, row: Payload, key: string, report: Report) {
    const json = Buffer.from(JSON.stringify(report));
    if (json.length <= 48 * 1024) row.report = report;
    else {
      row.digest = digest(json);
      row.blocks = Math.ceil(json.length / (48 * 1024));
      for (let i = 0; i < row.blocks; i++) (await this.doc(tx, Block, `${key}/${i}`)).bytes = json.subarray(i * 49152, (i + 1) * 49152).toString("base64");
    }
  }
  async owner(tx: Tx, id: string) {
    const row = await this.doc(tx, AuditRecord, digest(id));
    return row.ordinal !== undefined && row.id === id ? row.owner : undefined;
  }
  async ready(tx: Tx, assignmentId: string) {
    const key = (await this.doc(tx, AuditHead, assignmentId)).ready;
    return key ? (await this.readRecord(tx, key)).report : undefined;
  }
  async recent(tx: Tx, owners: string[], limit: number, detail: boolean) {
    const rows = [];
    for (const owner of owners) {
      const head = await this.doc(tx, AuditHead, owner);
      const count = detail ? head.nonProgress ?? 0 : head.count;
      for (let i = Math.max(0, count - limit); i < count;) {
        const page = await this.doc(tx, AuditPage, `${detail ? "detail/" : ""}${pageKey(owner, i)}`);
        const keys = page.keys.slice(i % 32);
        if (!keys.length) throw new Error(`汇报页不完整 ${owner}`);
        for (const key of keys) rows.push(await this.readRecord(tx, key));
        i += keys.length;
      }
    }
    return rows.sort((a, b) => a.ordinal - b.ordinal).slice(-limit).map(row => row.report);
  }
  async history(tx: Tx, owners?: readonly string[]) {
    const rows = [];
    for (const owner of owners ?? await this.ids(tx, "report-owners")) {
      const head = await this.doc(tx, AuditHead, owner);
      for (let i = 0; i < head.count; i += 32) {
        const page = await this.doc(tx, AuditPage, pageKey(owner, i));
        if (page.keys.length !== Math.min(32, head.count - i)) throw new Error(`汇报页不完整 ${owner}/${i}`);
        for (const key of page.keys) rows.push(await this.readRecord(tx, key));
      }
      for (const key of head.progress ?? []) rows.push(await this.readRecord(tx, key));
    }
    return rows.sort((a, b) => a.ordinal - b.ordinal).map(r => r.report);
  }
  async pollBinding(reader: DocumentReader, ctx: Context, id: string) {
    const head = await reader.snapshot(AssignmentState, this.root, id, ctx);
    if (!head || head.state === "ended") return undefined;
    return { id, state: head.state, assignee: head.assignee!, sessionRef: head.sessionRef, cursor: head.cursor };
  }
  private async expandInput(row: WorkflowRow, load: (id: string) => Promise<Report>) {
    if (!("reportText" in row) || !row.reportText) return row;
    const { reportText, ...input } = row;
    const report = await load(reportText.reportId);
    if (report.id !== reportText.reportId) throw new Error(`待处理汇报索引错误 ${reportText.reportId}`);
    return { ...input, text: reportInputText(reportText.workId, report) };
  }
  async readState(reader: DocumentReader, ctx: Context): Promise<Ledger | undefined> {
    // Extension hooks receive a reader from the current invocation. Opening a new commit here can deadlock its transaction.
    const read = <T extends JsonObject>(token: ReturnType<typeof member<T>>, key: string) => reader.snapshot(token, this.root, key, ctx);
    const ids = async (name: string) => readIds((await read(WorkflowCount, name))?.count ?? 0, name, i => read(WorkflowPage, `${name}/${i}`));
    const core = await reader.snapshot(CoreDoc, this.root, ctx);
    if (!core) return undefined;
    const loadReport = async (address: string) => {
      const row = await read(AuditRecord, address);
      const data = row?.source ? await read(Source, row.source) : row;
      if (!data) throw new Error(`缺少汇报正文 ${address}`);
      const key = row?.source ? `source/${row.source}` : address;
      return this.decodePayload(data, key, async i => (await read(Block, `${key}/${i}`))!.bytes);
    };
    const [workIds, assignmentIds, requestIds, visibleDoc, ...markerLists] = await Promise.all([
      ids("works"),
      ids("assignments"),
      ids("requests"),
      reader.snapshot(VisibleDoc, this.root, ctx),
      ...markerNames.map(name => ids(name)),
    ]);
    const [worksRaw, assignmentsRaw, requestsRaw] = await Promise.all([
      Promise.all(workIds.map(async id => {
        const [body, head, artifactIds, sourceMessageIds] = await Promise.all([
          read(WorkBody, id),
          read(WorkState, id),
          ids(`artifacts/${id}`),
          ids(`sources/${id}`),
        ]);
        if (!body || !head) return undefined;
        const { progressKey, liveStatus, ...state } = head;
        if (progressKey) {
          const manual = (await loadReport(progressKey)).text;
          state.progress = liveStatus ? [manual, liveStatus].filter(Boolean).join("\n") : manual;
        }
        return { ...body, ...state, artifactIds, sourceMessageIds } as Work;
      })),
      Promise.all(assignmentIds.map(async id => {
        const [body, head, inputIds] = await Promise.all([
          read(AssignmentBody, id),
          read(AssignmentState, id),
          ids(`inputs/${id}`),
        ]);
        return body && head ? { ...body, ...head, inputIds } as Assignment : undefined;
      })),
      Promise.all(requestIds.map(async id => {
        const value = await read(RequestValue, digest(id));
        if (value?.response === undefined) throw new Error(`请求回执缺失 ${id}`);
        return [id, value.response] as [string, string];
      })),
    ]);
    const works = worksRaw.filter((w): w is Work => w !== undefined);
    const assignments = assignmentsRaw.filter((a): a is Assignment => a !== undefined);
    const ledger = { ...core, requests: Object.fromEntries(requestsRaw), data: { ...core.data, works, assignments }, seq: visibleDoc?.seq ?? 0 };
    markerNames.forEach((name, idx) => { ledger[name] = markerLists[idx]!; });
    await Promise.all(workflowCollections.map(async name => {
      if (!(name in core) && !(name in core.data)) return;
      const count = (await read(WorkflowCount, name))?.count ?? 0;
      const pageCount = Math.ceil(count / 32);
      const pages = await Promise.all(Array.from({ length: pageCount }, (_, idx) => read(WorkflowPage, `${name}/${idx}`)));
      const itemIds = pages.flatMap(page => page?.ids ?? []);
      const loaded = await Promise.all(itemIds.map(async id => {
        const row = await read(WorkflowItem, `${name}/${digest(id)}`);
        return row?.value ? this.expandInput(row.value, rid => loadReport(digest(rid))) : undefined;
      }));
      const rows = loaded.filter((r): r is WorkflowRow => r !== undefined);
      Object.assign(name in ledger ? ledger : ledger.data, { [name]: rows });
    }));
    if (ledger.data.teams === undefined) ledger.data.teams = [];
    return ledger;
  }
  private async workflow(tx: Tx, name: Collection) {
    const size = (await this.doc(tx, WorkflowCount, name)).count, rows = [];
    for (let i = 0; i < size; i += 32) {
      const page = await this.doc(tx, WorkflowPage, `${name}/${i / 32}`);
      if (page.ids.length !== Math.min(32, size - i)) throw new Error(`工作流索引不完整 ${name}`);
      for (const id of page.ids) {
        const row = (await this.doc(tx, WorkflowItem, `${name}/${digest(id)}`)).value;
        if (!row || row.id !== id) throw new Error(`缺少工作流记录 ${name}/${id}`);
        rows.push(await this.expandInput(row, async id => (await this.readRecord(tx, digest(id))).report));
      }
    }
    return rows;
  }
  async importWorkflow(tx: Tx, name: Collection, value: WorkflowRow) {
    (await this.doc(tx, WorkflowItem, `${name}/${digest(value.id)}`)).value = value;
    await this.addId(tx, name, value.id);
  }
  private async saveWorkflow(tx: Tx, name: Collection, rows: WorkflowRow[], previous: WorkflowRow[]) {
    const old = new Map(previous.map(v => [v.id, v]));
    for (const v of rows) {
      if (!same(v, old.get(v.id))) (await this.doc(tx, WorkflowItem, `${name}/${digest(v.id)}`)).value = v;
      old.delete(v.id);
    }
    for (const id of old.keys()) await tx.retireDoc(WorkflowItem, this.root, `${name}/${digest(id)}`);
    await this.saveIds(tx, name, rows.map(v => v.id), previous.map(v => v.id));
  }
  async chatHeader(tx: Tx, threadId: string) {
    const core = await tx.doc(CoreDoc, this.root);
    const seq = (await tx.doc(VisibleDoc, this.root)).seq;
    const bots = "bots" in core.data ? await this.workflow(tx, "bots") as Bot[] : [];
    return { core, seq, bot: bots.find(b => b.threadId === threadId) };
  }
  async chatData(tx: Tx, threadId: string, core: Ledger) {
    // Use the same rows/order as view(), without loading work, requests or unrelated collections.
    const [threads, messages, attentions] = await Promise.all((["threads", "messages", "attentions"] as const)
      .map(name => name in core.data ? this.workflow(tx, name) : []));
    return {
      threads: (threads as Thread[]).filter(t => t.id === threadId),
      messages: (messages as Message[]).filter(m => m.threadId === threadId),
      attentions: (attentions as Attention[]).filter(a => a.threadId === threadId),
      typing: core.data.typing, errors: core.data.errors,
      ...(core.data.chatActivity ? { chatActivity: core.data.chatActivity } : {}),
      ...(core.data.chatTools ? { chatTools: core.data.chatTools } : {}),
    };
  }
  async view(tx: Tx, history: boolean): Promise<Ledger> {
    const core = await tx.doc(CoreDoc, this.root);
    const assignments = await Promise.all((await this.ids(tx, "assignments")).map(id => this.assignment(tx, id)));
    const workIds = await this.ids(tx, "works");
    const works = await Promise.all(workIds.map(id => this.work(tx, id)));
    const requests: [string, string][] = [];
    for (const id of await this.ids(tx, "requests")) {
      const entry = await this.doc(tx, RequestValue, digest(id));
      if (entry.response === undefined) throw new Error(`请求回执缺失 ${id}`);
      requests.push([id, entry.response]);
    }
    const ledger = { ...core, requests: Object.fromEntries(requests), seq: (await tx.doc(VisibleDoc, this.root)).seq, data: { ...core.data, works, assignments }, reports: history ? await this.history(tx) : [] };
    for (const name of markerNames) ledger[name] = await this.ids(tx, name);
    for (const name of workflowCollections) {
      if (!(name in core) && !(name in core.data)) continue;
      const target = name in ledger ? ledger : ledger.data;
      Object.assign(target, { [name]: await this.workflow(tx, name) });
    }
    if (ledger.data.teams === undefined) ledger.data.teams = [];
    return ledger;
  }
  async importRow(tx: Tx, value: Assignment | Work) {
    const name = "brief" in value ? "assignments" : "works";
    if ("brief" in value) await this.saveAssignment(tx, value); else await this.saveWork(tx, value);
    await this.addId(tx, name, value.id);
  }
  async verifyReport(tx: Tx, expected: Report, ordinal: number) {
    const row = await this.readRecord(tx, digest(expected.id));
    if (row.ordinal !== ordinal || !same(row.report, expected)) throw new Error(`汇报核验失败 ${ordinal} ${expected.id}`);
  }
  async publish(tx: Tx, seq: number, workId = "") {
    const visible = await tx.doc(VisibleDoc, this.root);
    if (seq !== visible.seq) Object.assign(visible, { previous: visible.seq, seq, workId });
  }
  async save(tx: Tx, ledger: Ledger, before: Ledger, history: boolean, report?: Report) {
    for (const [name, values, previous] of [["works", ledger.data.works, before.data.works], ["assignments", ledger.data.assignments, before.data.assignments]] as const) {
      const ids = values.map(v => v.id);
      await this.saveIds(tx, name, ids, previous.map(v => v.id));
      const old = new Map<string, Work | Assignment>(previous.map(v => [v.id, v]));
      for (const v of values) {
        if (!same(v, old.get(v.id))) {
          if ("brief" in v) await this.saveAssignment(tx, v, old.get(v.id) as Assignment | undefined);
          else await this.saveWork(tx, v, old.get(v.id) as Work | undefined, report);
        }
        old.delete(v.id);
      }
      for (const [id, removed] of old) {
        if ("brief" in removed) await this.saveIds(tx, `inputs/${id}`, [], removed.inputIds);
        else {
          await this.saveIds(tx, `sources/${id}`, [], removed.sourceMessageIds);
          await this.saveIds(tx, `artifacts/${id}`, [], removed.artifactIds);
        }
        if (name === "works") { await tx.retireDoc(WorkBody, this.root, id); await tx.retireDoc(WorkState, this.root, id); }
        else { await tx.retireDoc(AssignmentBody, this.root, id); await tx.retireDoc(AssignmentState, this.root, id); }
      }
    }
    if (history) {
      const retained = new Set(ledger.reports.map(r => r.id));
      const removedOwners = new Set(before.reports.filter(r => !retained.has(r.id)).map(r => r.assignmentId));
      for (const owner of removedOwners) {
        if (ledger.reports.some(r => r.assignmentId === owner)) throw new Error("不能部分删除派工审计");
        const head = await this.doc(tx, AuditHead, owner);
        for (let i = 0; i < head.count; i += 32) {
          const page = await this.doc(tx, AuditPage, pageKey(owner, i));
          for (const key of page.keys) await this.retireRecord(tx, key);
          await tx.retireDoc(AuditPage, this.root, pageKey(owner, i));
        }
        for (const key of head.progress ?? []) await this.retireRecord(tx, key);
        for (let i = 0; i < (head.nonProgress ?? 0); i += 32) await tx.retireDoc(AuditPage, this.root, `detail/${pageKey(owner, i)}`);
        await tx.retireDoc(AuditHead, this.root, owner);
        const owners = await this.ids(tx, "report-owners");
        await this.saveIds(tx, "report-owners", owners.filter(id => id !== owner), owners);
      }
      const old = new Map(before.reports.map(r => [r.id, r]));
      for (const report of ledger.reports) {
        if (!old.has(report.id)) await this.append(tx, report);
        else if (!same(report, old.get(report.id))) throw new Error(`不可修改已接收汇报 ${report.id}`);
      }
    }
    const core = await tx.doc(CoreDoc, this.root);
    const { data, seq, reports: _reports, ...rest } = ledger;
    for (const name of workflowCollections) await this.saveWorkflow(tx, name, collection(ledger, name), collection(before, name));
    const dataHeader = { ...data, works: [], assignments: [] };
    for (const name of snapshotCollections) if (name in data) dataHeader[name] = [];
    const requestIds = Object.keys(ledger.requests);
    await this.saveIds(tx, "requests", requestIds, Object.keys(before.requests));
    for (const id of requestIds) if (ledger.requests[id] !== before.requests[id]) (await this.doc(tx, RequestValue, digest(id))).response = ledger.requests[id]!;
    for (const id of Object.keys(before.requests)) if (!Object.hasOwn(ledger.requests, id)) await tx.retireDoc(RequestValue, this.root, digest(id));
    for (const name of markerNames) await this.saveIds(tx, name, ledger[name], before[name]);
    replaceFields(core, { ...rest, requests: {}, selfSeen: [], notifiedReports: [], inbox: [], effects: [], approvals: [], seq: 0, reports: [], data: dataHeader });
    await this.publish(tx, seq);
  }
  async edit<T>(tx: Tx, history: boolean, action: (ledger: Ledger, tx: Tx) => Promise<T> | T, report?: Report) {
    const visibleSeq = (await tx.doc(VisibleDoc, this.root)).seq;
    const fromCache = !history && this.cached && !this.cacheDirty && this.cached.seq === visibleSeq;
    const before = fromCache ? this.cached!.ledger : clonePlain(await this.view(tx, history));
    const ledger = structuredClone(before);
    try {
      const result = await action(ledger, tx);
      if (!history && same(ledger, before)) {
        if (!fromCache) {
          this.pendingCache = { seq: visibleSeq, ledger: before };
        }
        return result;
      }
      await this.save(tx, ledger, before, history, report);
      if (ledger.inbox.some(row => row.reportText)) {
        ledger.inbox = await Promise.all(
          ledger.inbox.map(row => this.expandInput(row, async id => (await this.readRecord(tx, digest(id))).report) as Promise<Ledger["inbox"][number]>),
        );
      }
      this.pendingCache = {
        seq: ledger.seq,
        ledger: history ? { ...ledger, reports: [] } : ledger,
      };
      return result;
    } catch (error) {
      this.pendingCache = undefined;
      throw error;
    }
  }
}
