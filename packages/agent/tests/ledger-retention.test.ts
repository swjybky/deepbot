import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import type { Report } from "../src/protocol.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { ctx } from "../src/runtime/conversation-values.ts";
import { LedgerDoc, type Ledger } from "../src/work/ledger.ts";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";
import { createDeterministicTestModels } from "../test/multihost-models.ts";

async function fixture(t: TestContext, partitioned: boolean) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-retention-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dataDir, "guard") };
  const run = fakeHerdr().run;
  const open = () => DeepBotApp.open({
    partitioned, dataDir, hostGuardEnv: env, multihost: { env },
    connectors: [new HerdrConnector({
      dataDir, run, observeMs: 0,
      config: { hc: process.execPath, app: process.execPath, controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: process.execPath, models: [] }] },
    })],
    models: createDeterministicTestModels("retention").models, provider: "test", modelId: "test-model",
  });
  const state = { app: await open() };
  t.after(async () => { await state.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const dispatch = async (key: string) => {
    const work = await state.app.createWork("xiaocai", { title: key, goal: key, criteria: ["完成"], assignee: "herdr" }, key);
    await t.waitFor(async () => assert.ok((await state.app.ledgerSnapshot()).data.assignments.find(a => a.id === work.assignmentId)?.sessionRef), { timeout: 10_000 });
    return { workId: work.id, assignmentId: work.assignmentId! };
  };
  const report = (assignmentId: string, kind: Report["kind"], id: string, text: string, extra: Partial<Report> = {}) =>
    state.app.acceptReport({ id, assignmentId, kind, text, createdAt: Date.now(), ...extra });
  const sql = <T>(query: string) => {
    const db = new DatabaseSync(join(dataDir, "session.sqlite"), { readOnly: true });
    try { return db.prepare(query).get() as T; } finally { db.close(); }
  };
  const reopen = async () => { await state.app.close(); state.app = await open(); return state.app; };
  return { state, dataDir, dispatch, report, sql, reopen };
}
const legacyRevisions = `SELECT count(*) AS n, coalesce(sum(length(content)), 0) AS bytes, max(CASE WHEN r.kind = 'base' THEN r.seq END) AS base
  FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind LIKE '%deepbot.ledger%' AND d.retired_at IS NULL`;

for (const partitioned of [false, true]) {
  test(`progress stays bounded while key reports survive a restart (${partitioned ? "board" : "legacy"})`, async t => {
    const f = await fixture(t, partitioned);
    const { workId, assignmentId } = await f.dispatch("stream");
    await f.report(assignmentId, "question", "ask", "需要确认的问题");
    for (let i = 0; i < 300; i++) await f.report(assignmentId, "progress", `screen:${i}`, `第 ${i} 屏 ${"x".repeat(500)}`);
    const check = async () => {
      const l = await f.state.app.ledger();
      const own = l.reports.filter(r => r.assignmentId === assignmentId);
      assert.ok(own.filter(r => r.kind === "progress").length <= 25, `progress ${own.length}`);
      assert.ok(own.some(r => r.id === "ask"));
      assert.ok(own.some(r => r.id === "screen:299"));
      assert.match(l.data.works.find(w => w.id === workId)!.progress, /^第 299 屏/);
      assert.equal(l.data.assignments.find(a => a.id === assignmentId)!.state, "running");
    };
    await check();
    await f.reopen();
    // The live terminal may report again after the restart, so only the retained history is compared.
    const l = await f.state.app.ledger();
    assert.ok(l.reports.some(r => r.id === "ask"));
    assert.ok(l.reports.length <= 40);
    assert.equal(l.data.works.find(w => w.id === workId)!.state, "open");
  });
}

test("a small legacy ledger change writes a delta instead of the whole document", async t => {
  const f = await fixture(t, false);
  await f.state.app.updateLedger(l => { l.data.settings.connectedFolders = ["x".repeat(400_000)]; });
  const before = f.sql<{ n: number; bytes: number; base: number }>(legacyRevisions);
  for (let i = 0; i < 20; i++) await f.state.app.mutateState(l => { l.data.errors["dm:xiaocai"] = `e${i}`; l.seq++; });
  const after = f.sql<{ n: number; bytes: number; base: number }>(legacyRevisions);
  assert.equal(after.base, before.base, "small changes rewrote the base");
  assert.ok(after.bytes - before.bytes < 40_000, `20 small changes wrote ${after.bytes - before.bytes} bytes`);
});

test("startup slims a bloated legacy ledger without losing open work or pending reports", async t => {
  const f = await fixture(t, false);
  const { workId, assignmentId } = await f.dispatch("live");
  const root = f.state.app["root"];
  await root.commit(async tx => {
    const l = await tx.doc(LedgerDoc, root.id) as Ledger;
    const a = l.data.assignments.find(a => a.id === assignmentId)!, w = l.data.works.find(w => w.id === workId)!;
    const plain = <T>(v: T) => JSON.parse(JSON.stringify(v)) as T;
    const works = [], assignments = [], reports: Report[] = [];
    for (let i = 0; i < 40; i++) {
      works.push({ ...plain(w), id: `old-${i}`, state: "ended" as const, outcome: "done" as const, phase: "done" as const, assignmentId: `old-a-${i}` });
      assignments.push({ ...plain(a), id: `old-a-${i}`, workId: `old-${i}`, state: "ended" as const, outcome: "completed" as const,
        brief: { ...plain(a.brief), instructions: "i".repeat(20_000), context: "c".repeat(5_000) } });
      reports.push({ id: `old-ready-${i}`, assignmentId: `old-a-${i}`, kind: "ready", text: `结果 ${i}`, createdAt: i });
      for (let j = 0; j < 250; j++) reports.push({ id: `old-p-${i}-${j}`, assignmentId: `old-a-${i}`, kind: "progress", text: "p".repeat(300), createdAt: i });
    }
    reports.push({ id: "live-ask", assignmentId, kind: "blocked", text: "等待处理", createdAt: 1 });
    l.data.works = [...works, ...plain(l.data.works)];
    l.data.assignments = [...assignments, ...plain(l.data.assignments)];
    l.reports = [...reports, ...plain(l.reports)];
  }, ctx);
  assert.ok(f.sql<{ bytes: number }>(legacyRevisions).bytes > 4_000_000);
  await f.reopen();
  const l = await f.state.app.ledger();
  assert.ok(l.reports.length < 200, `reports ${l.reports.length}`);
  for (let i = 0; i < 40; i++) assert.ok(l.reports.some(r => r.id === `old-ready-${i}`));
  assert.ok(l.reports.some(r => r.id === "live-ask"));
  assert.equal(l.data.works.length, 41);
  const live = l.data.assignments.find(a => a.id === assignmentId)!;
  assert.equal(live.state, "running");
  assert.ok(live.brief.goal);
  assert.ok(f.sql<{ bytes: number }>(legacyRevisions).bytes < 600_000);
  const log = t.mock.method(console, "error", () => {});
  await f.reopen();
  assert.ok(!log.mock.calls.some(c => String(c.arguments[0]).startsWith("deepbot ledger slimmed")), "slimming must be a one-time repair");
  assert.ok((await f.state.app.ledger()).reports.some(r => r.id === "live-ask"));
});
