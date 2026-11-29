import { createHash } from "node:crypto";
import type { Conversation, Session } from "@earendil-works/pi-durable";
import { ctx } from "../runtime/conversation-values.ts";
import { boardMember, BoardStore } from "../work/board-store.ts";
import { copy } from "../work/ledger.ts";
import type { Brief, Report } from "../protocol.ts";
import type { T3Record } from "./t3code.ts";
import { DurableRecords } from "./support.ts";

type Incoming = Omit<Report, "id" | "assignmentId" | "createdAt">;
export interface T3Records {
  readonly boardBacked?: boolean;
  get(owner: string): Promise<T3Record | undefined> | T3Record | undefined;
  put(record: T3Record): Promise<void> | void;
  report(record: T3Record, input: Incoming, key: string): Promise<Report> | Report;
  after(record: T3Record, cursor?: string): Promise<Report[]> | Report[];
  length(record: T3Record): number;
  unresolved(record: T3Record, resolved: string[]): Promise<string[]> | string[];
}
const keyOf = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const metadata = (r: T3Record) => { const { reports, lastPollAt, ...rest } = r; return rest; };
export class T3FileRecords extends DurableRecords<T3Record> implements T3Records {
  private before = new WeakMap<T3Record, string>();
  private signature(r: T3Record) { return JSON.stringify([metadata(r), r.reports.length]); }
  override get(owner: string) {
    const record = super.get(owner);
    if (record) this.before.set(record, this.signature(record));
    return record;
  }
  override put(record: T3Record) {
    const signature = this.signature(record);
    if (this.before.get(record) === signature) return;
    super.put(record);
    this.before.set(record, signature);
  }
  override report(record: T3Record, input: Incoming, key: string) {
    const id = `${record.assignmentId}:${key}`;
    const old = record.reports.find(r => r.id === id);
    if (old) return old;
    const report = { ...input, id, assignmentId: record.assignmentId, createdAt: Date.now() };
    record.reports.push(report);
    return report;
  }
  length(record: T3Record) { return record.reports.length; }
  unresolved(record: T3Record, resolved: string[]) {
    const candidates = [...resolved, ...record.reports.filter(r => r.id.startsWith(`${record.assignmentId}:waiting:`)).map(r => r.id)];
    return candidates.filter(id => !record.reports.some(r => r.resolvedRequests?.some(e => e.reportId === id)));
  }
}
const Header = boardMember("t3-state", (): { count: number; meta?: Omit<T3Record, "brief" | "lastPollAt" | "inputs" | "reports" | "pendingRequests">; hasRequests?: boolean } => ({ count: 0 }));
const BriefDoc = boardMember("t3-brief", (): { brief?: Brief } => ({}));
const Request = boardMember("t3-request", (): { value?: NonNullable<T3Record["pendingRequests"]>[number] } => ({}));
const Input = boardMember("t3-input", (): { input?: T3Record["inputs"][number] } => ({}));
const Page = boardMember("t3-feed-page", (): { keys: string[] } => ({ keys: [] }));
const Item = boardMember("t3-feed-item", (): { owner?: string; ordinal?: number; source?: string; resolved?: boolean } => ({}));
export class T3BoardRecords implements T3Records {
  readonly boardBacked = true;
  readonly connector: string;
  readonly session: Session;
  readonly root: Conversation;
  readonly board: BoardStore;
  private loaded = new WeakMap<T3Record, { count: number; signature: string; waiting: string[] }>();
  constructor(connector: string, session: Session, root: Conversation, board: BoardStore) {
    this.connector = connector; this.session = session; this.root = root; this.board = board;
  }
  private key(owner: string) { return keyOf(this.connector, owner); }
  async get(owner: string) {
    const key = this.key(owner);
    if (!(await this.session.snapshot(Header, this.root.id, key, ctx))?.meta) return undefined;
    return this.root.commit(async tx => {
      const head = await tx.doc(Header, this.root.id, key, null);
      const brief = (await tx.doc(BriefDoc, this.root.id, key, null)).brief;
      if (!head.meta || head.meta.assignmentId !== owner || !brief) throw new Error(`T3 派工索引损坏 ${owner}`);
      const inputs = [];
      for (const id of await this.board.ids(tx, `t3-inputs/${key}`)) {
        const input = (await tx.doc(Input, this.root.id, keyOf(key, id), null)).input;
        if (input?.inputId !== id) throw new Error(`T3 输入缺失 ${id}`);
        inputs.push(input);
      }
      const pendingRequests = [];
      for (const id of await this.board.ids(tx, `t3-requests/${key}`)) {
        const request = (await tx.doc(Request, this.root.id, keyOf(key, id), null)).value;
        if (request?.reportId !== id) throw new Error(`T3 请求缺失 ${id}`);
        pendingRequests.push(request);
      }
      const record: T3Record = copy({ ...head.meta, brief, inputs, reports: [], ...(head.hasRequests ? { pendingRequests } : {}) });
      this.loaded.set(record, { count: head.count, waiting: await this.board.ids(tx, `t3-waiting/${key}`), signature: JSON.stringify(metadata(record)) });
      return record;
    }, ctx);
  }
  length(r: T3Record) { return (this.loaded.get(r)?.count ?? 0) + r.reports.length; }
  async report(r: T3Record, input: Incoming, key: string) {
    const id = `${r.assignmentId}:${key}`;
    const staged = r.reports.find(item => item.id === id);
    if (staged) return staged;
    const stored = await this.session.snapshot(Item, this.root.id, keyOf(this.key(r.assignmentId), id), ctx);
    // Callers only need the stable ID for an existing feed item.
    const report = { ...input, assignmentId: r.assignmentId, id, createdAt: Date.now() };
    if (stored?.ordinal === undefined) r.reports.push(report);
    return report;
  }
  async unresolved(record: T3Record, resolved: string[]) {
    const candidates = [...new Set([...resolved, ...(this.loaded.get(record)?.waiting ?? [])])];
    const out = [];
    for (const id of candidates) {
      const item = await this.session.snapshot(Item, this.root.id, keyOf(this.key(record.assignmentId), id), ctx);
      if (!item?.resolved && !record.reports.some(r => r.resolvedRequests?.some(e => e.reportId === id))) out.push(id);
    }
    return out;
  }
  async put(r: T3Record) {
    const key = this.key(r.assignmentId), state = metadata(r), signature = JSON.stringify(state);
    const prior = this.loaded.get(r);
    if (prior?.signature === signature && !r.reports.length) return;
    const end = await this.root.commit(async tx => {
      const head = await tx.doc(Header, this.root.id, key, null);
      if (!head.meta) {
        const directory = `t3-assignments/${this.connector}`;
        if (!(await this.board.ids(tx, directory)).length) await this.board.addId(tx, "t3-connectors", this.connector);
        await this.board.addId(tx, directory, r.assignmentId);
      }
      const { brief, inputs, pendingRequests, ...meta } = state;
      if (JSON.stringify(head.meta) !== JSON.stringify(meta)) head.meta = meta;
      const content = await tx.doc(BriefDoc, this.root.id, key, null);
      if (!content.brief) content.brief = brief;
      if (prior?.signature !== signature) {
        const previous = await this.board.ids(tx, `t3-requests/${key}`);
        const requests = pendingRequests ?? [];
        await this.board.saveIds(tx, `t3-requests/${key}`, requests.map(v => v.reportId), previous);
        const keep = new Set(requests.map(v => v.reportId));
        for (const id of previous) if (!keep.has(id)) await tx.retireDoc(Request, this.root.id, keyOf(key, id));
        for (const request of requests) {
          const entry = await tx.doc(Request, this.root.id, keyOf(key, request.reportId), null);
          if (JSON.stringify(entry.value) !== JSON.stringify(request)) entry.value = request;
        }
        if (pendingRequests) head.hasRequests = true; else delete head.hasRequests;
        for (const input of inputs) {
          const entry = await tx.doc(Input, this.root.id, keyOf(key, input.inputId), null);
          if (!entry.input) await this.board.addId(tx, `t3-inputs/${key}`, input.inputId);
          if (JSON.stringify(entry.input) !== JSON.stringify(input)) entry.input = input;
        }
      }
      const before = prior?.waiting ?? await this.board.ids(tx, `t3-waiting/${key}`);
      const waiting = [...before];
      for (const report of r.reports) {
        if (report.assignmentId !== r.assignmentId) throw new Error("T3 汇报派工不匹配");
        const address = keyOf(key, report.id);
        const item = await tx.doc(Item, this.root.id, address, null);
        if (item.ordinal !== undefined) continue;
        item.source = await this.board.receive(tx, report);
        item.owner = r.assignmentId;
        item.ordinal = head.count++;
        const page = await tx.doc(Page, this.root.id, `${key}/${Math.floor(item.ordinal / 32)}`, null);
        page.keys.push(item.source);
        if (report.id.startsWith(`${r.assignmentId}:waiting:`)) waiting.push(report.id);
        for (const { reportId } of report.resolvedRequests ?? []) {
          (await tx.doc(Item, this.root.id, keyOf(key, reportId), null)).resolved = true;
          const idx = waiting.indexOf(reportId);
          if (idx >= 0) waiting.splice(idx, 1);
        }
      }
      await this.board.saveIds(tx, `t3-waiting/${key}`, waiting, before);
      return { count: head.count, waiting, signature };
    }, ctx);
    r.reports = [];
    this.loaded.set(r, end);
  }
  async after(r: T3Record, cursor?: string) {
    const key = this.key(r.assignmentId);
    const prior = cursor ? await this.session.snapshot(Item, this.root.id, keyOf(key, cursor), ctx) : undefined;
    const start = (prior?.ordinal ?? -1) + 1, count = this.loaded.get(r)?.count ?? 0;
    if (start >= count) return [];
    return this.root.commit(async tx => {
      const reports: Report[] = [];
      for (let i = start; i < count;) {
        const page = await tx.doc(Page, this.root.id, `${key}/${Math.floor(i / 32)}`, null);
        const keys = page.keys.slice(i % 32, Math.min(32, count - i + i % 32));
        if (!keys.length) throw new Error("T3 汇报页不完整");
        for (const source of keys) reports.push(copy(await this.board.source(tx, source)));
        i += keys.length;
      }
      return reports;
    }, ctx);
  }
}
