import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyImmutable, track } from "@earendil-works/chord/delta";
import { DurableRecords } from "../src/connectors/support.ts";
import type { Assignment, Report, Work } from "../src/protocol.ts";
import { LedgerDoc, type Ledger } from "../src/work/ledger.ts";
import { LEDGER_WARN_CHARS, LedgerSizeMonitor, MAX_LEDGER_REPORTS, pruneReports, slimEndedAssignments, writeLedgerChanges } from "../src/work/ledger-retention.ts";

const emptyLedger = () => LedgerDoc.definition.initial() as Ledger;
const report = (id: string, assignmentId: string, kind: Report["kind"], extra: Partial<Report> = {}): Report =>
  ({ id, assignmentId, kind, text: id, createdAt: 0, ...extra });
const assignment = (id: string, state: Assignment["state"], extra: Record<string, unknown> = {}) =>
  ({ id, workId: `w-${id}`, state, inputIds: [], brief: { goal: "g", instructions: "i", context: "c" }, ...extra }) as unknown as Assignment;

test("writing ledger changes reproduces random edits exactly and keeps deltas local", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  type Row = { id?: string; v: number; tags: number[]; deep?: { x: number } | undefined };
  const row = (id: number): Row => ({ id: `r${id}`, v: random(5), tags: [random(3), random(3)] });
  let next = 100;
  let state: Record<string, unknown> = { rows: [row(1), row(2), row(3)], plain: [1, 2, 3], map: { a: 1 }, seq: 0 };
  for (let round = 0; round < 400; round++) {
    const before = JSON.stringify(state);
    const edited = JSON.parse(before) as { rows: Row[]; plain: unknown[]; map: Record<string, unknown>; seq: number };
    for (let step = 0; step <= random(4); step++) {
      const at = random(edited.rows.length + 1);
      switch (random(9)) {
        case 0: edited.rows.push(row(next++)); break;
        case 1: edited.rows.splice(at, 0, row(next++)); break;
        case 2: edited.rows.splice(at, 1); break;
        case 3: if (edited.rows[at]) edited.rows[at]!.v = random(9); break;
        case 4: if (edited.rows[at]) edited.rows[at]!.deep = random(2) ? { x: random(4) } : undefined; break;
        case 5: edited.rows.reverse(); break;
        case 6: edited.plain.splice(random(edited.plain.length + 1), random(3), random(9), { n: random(3) }); break;
        case 7: if (random(2)) edited.map[`k${random(6)}`] = [random(4)]; else delete edited.map[`k${random(6)}`]; break;
        case 8: edited.seq++; if (random(4) === 0 && edited.rows[at]) delete edited.rows[at]!.id; break;
      }
    }
    const after = JSON.stringify(edited);
    const tracker = track(JSON.parse(before));
    const change = tracker.beginChange();
    writeLedgerChanges(change.state as never, before, after);
    const prepared = change.prepare();
    assert.deepEqual(prepared.value, JSON.parse(after));
    assert.deepEqual(applyImmutable(JSON.parse(before), prepared.ops), JSON.parse(after));
    state = JSON.parse(after) as Record<string, unknown>;
  }
});

test("retention keeps what is still pending and enforces the hard cap", () => {
  const l = emptyLedger();
  l.data.assignments = [assignment("live", "running", { cursor: "live-p-0" }), ...Array.from({ length: 80 }, (_, i) => assignment(`old${i}`, "ended"))];
  l.data.works = [{ id: "w-old0", state: "open", assignmentId: "old0" } as unknown as Work];
  l.reports.push(report("review-me", "old0", "ready"), report("queued", "old1", "blocked"), report("asked", "old2", "permission"));
  for (let i = 0; i < 80; i++) for (let j = 0; j < 40; j++) l.reports.push(report(`old${i}-${j}`, `old${i}`, "blocked"));
  for (let i = 0; i < 500; i++) l.reports.push(report(`live-p-${i}`, "live", "progress"));
  l.reports.push(report("live-key", "live", "question"), report("settled", "live", "progress", { resolvedRequests: [{ reportId: "x", value: "y" }] }));
  l.inbox.push({ id: "report:queued" } as Ledger["inbox"][number]);
  l.data.attentions.push({ id: "report-attention:asked", state: "open" } as Ledger["data"]["attentions"][number]);
  pruneReports(l);
  const ids = new Set(l.reports.map(r => r.id));
  assert.ok(l.reports.length <= MAX_LEDGER_REPORTS);
  for (const id of ["review-me", "queued", "asked", "live-p-0", "live-p-499", "live-key", "settled"]) assert.ok(ids.has(id), id);
  assert.equal(pruneReports(l), 0);
});

test("ended assignments release executor text but keep what the interface shows", () => {
  const l = emptyLedger();
  l.data.assignments = [assignment("run", "running"), assignment("stopping", "ended"),
    assignment("done", "ended", { brief: { goal: "g", instructions: "i", context: "c", herdrAgent: "claude", dispatch: { kind: "reopen", goal: "again", artifacts: [{ name: "n", text: "t" }] } } })];
  l.effects.push({ id: "cancel", kind: "cancel", assignmentId: "stopping", text: "" });
  l.selfSubmissions = { run: ["1"], done: ["2"] };
  l.selfSeen = ["self:run:1", "self:done:2"];
  slimEndedAssignments(l);
  const [run, stopping, done] = l.data.assignments;
  assert.equal(run!.brief.instructions, "i");
  assert.equal(stopping!.brief.instructions, "i");
  assert.deepEqual(done!.brief, { goal: "g", instructions: "", context: "", herdrAgent: "claude", dispatch: { kind: "reopen", goal: "again" } });
  assert.deepEqual([l.selfSubmissions, l.selfSeen], [{ run: ["1"] }, ["self:run:1"]]);
});

test("connector record files stay bounded and resume from the latest cursor", async t => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-records-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const records = new DurableRecords<{ assignmentId: string; reports: Report[] }>(dir, "x");
  const record = { assignmentId: "a:1", reports: [] as Report[] };
  records.report(record, { kind: "progress", text: "started" }, "started");
  records.report(record, { kind: "question", text: "ask" }, "ask");
  for (let i = 0; i < 400; i++) records.report(record, { kind: "progress", text: `s${i}` }, i % 2 ? `screen:1:${i}` : undefined);
  const stored = JSON.parse(await readFile(records.path("a:1"), "utf8")) as { reports: Report[] };
  assert.equal(stored.reports.length, 102);
  assert.deepEqual(stored.reports.slice(0, 2).map(r => r.id), ["a:1:started", "a:1:ask"]);
  const cursor = record.reports.at(-3)!.id;
  assert.deepEqual(records.after(record, cursor).map(r => r.text), ["s398", "s399"]);
  records.report(record, { kind: "progress", text: "again" }, "started");
  assert.equal(record.reports.length, 102);
});

test("a ledger past the threshold is reported once per interval with its largest fields", t => {
  const log = t.mock.method(console, "error", () => {});
  const monitor = new LedgerSizeMonitor(), l = emptyLedger();
  monitor.check(l, 1000, 0);
  assert.equal(log.mock.callCount(), 0);
  l.reports.push(report("big", "a", "ready", { text: "x".repeat(1000) }));
  monitor.check(l, LEDGER_WARN_CHARS, 1);
  monitor.check(l, LEDGER_WARN_CHARS, 2);
  assert.equal(log.mock.callCount(), 1);
  assert.match(String(log.mock.calls[0]!.arguments[1]), /"largest":\[\{"name":"reports"/);
});
