import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { ctx } from "../src/runtime/conversation-values.ts";
import { archivedWork, RECENT_ENDED_WORKS } from "../src/runtime/work-archive.ts";
import { LedgerDoc, type Ledger } from "../src/work/ledger.ts";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";
import { createDeterministicTestModels } from "../test/multihost-models.ts";

const OLD = 5;
const id = (i: number) => `old-${i}`;

async function fixture(t: TestContext, partitioned: boolean) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-work-archive-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dataDir, "guard") };
  const run = fakeHerdr().run;
  const open = () => DeepBotApp.open({
    partitioned, dataDir, hostGuardEnv: env, multihost: { env },
    connectors: [new HerdrConnector({
      dataDir, run, observeMs: 0,
      config: { hc: process.execPath, app: process.execPath, controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: process.execPath, models: [] }] },
    })],
    models: createDeterministicTestModels("archive").models, provider: "test", modelId: "test-model",
  });
  const state = { app: await open() };
  t.after(async () => { await state.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const work = await state.app.createWork("xiaocai", { title: "live", goal: "live", criteria: ["完成"], assignee: "herdr" }, "live");
  await t.waitFor(async () => assert.ok((await state.app.ledgerSnapshot()).data.assignments.find(a => a.id === work.assignmentId)?.sessionRef), { timeout: 10_000 });
  /** Ended works old-0 (oldest) … old-(count-1), each with one assignment, artifact and result. */
  const seed = (l: Ledger, count: number) => {
    const plain = <T>(v: T) => JSON.parse(JSON.stringify(v)) as T;
    const w = l.data.works.find(x => x.id === work.id)!, a = l.data.assignments.find(x => x.id === work.assignmentId)!;
    for (let i = 0; i < count; i++) {
      l.data.works.push({ ...plain(w), id: id(i), title: `旧事项 ${i}`, state: "ended", outcome: "done", phase: "done",
        assignmentId: `a-${i}`, artifactIds: [`f-${i}`], progress: "已验收交付", createdAt: 1000 + i, updatedAt: 1000 + i });
      l.data.assignments.push({ ...plain(a), id: `a-${i}`, workId: id(i), state: "ended", outcome: "completed" });
      l.data.artifacts.push({ id: `f-${i}`, workId: id(i), assignmentId: `a-${i}`, name: `报告${i}.md`, text: `正文关键字${i}号`, createdAt: 1000 + i } as Ledger["data"]["artifacts"][number]);
      l.reports.push({ id: `ready-${i}`, assignmentId: `a-${i}`, kind: "ready", text: `结果 ${i}`, createdAt: 1000 + i });
    }
    l.seq++;
  };
  const works = async () => new Set((await state.app.ledgerSnapshot()).data.works.map(w => w.id));
  const tool = async (name: string, args: Record<string, unknown>) => {
    const cid = (await state.app.ledgerSnapshot()).data.threads.find(x => x.id === "dm:xiaocai")!.conversationId;
    const found = state.app.frontBridge.map(make => make(cid, () => "task")).find(x => x.name === name)!;
    return (await found.execute(args, `${name}-${JSON.stringify(args).length}`)).text;
  };
  /** Live archive documents, straight from SQLite. */
  const stored = (kind: string) => {
    const db = new DatabaseSync(join(dataDir, "session.sqlite"), { readOnly: true });
    try { return (db.prepare("SELECT count(*) AS n FROM documents WHERE kind = ? AND retired_at IS NULL").get(JSON.stringify(kind)) as { n: number }).n; } finally { db.close(); }
  };
  const reopen = async () => { await state.app.close(); state.app = await open(); };
  return { state, dataDir, seed, works, tool, stored, reopen };
}

for (const partitioned of [false, true]) {
  const mode = partitioned ? "board" : "legacy";

  test(`older ended works leave the ledger but stay readable, searchable and reopenable (${mode})`, async t => {
    const f = await fixture(t, partitioned);
    await f.state.app.mutate(l => {
      f.seed(l, RECENT_ENDED_WORKS + OLD);
      l.data.bots[0]!.seenDoneWorkIds = [id(0), id(OLD)];
    });
    const check = async () => {
      const l = await f.state.app.ledger(), ids = await f.works();
      assert.equal(l.data.works.length, RECENT_ENDED_WORKS + 1);
      for (let i = 0; i < OLD; i++) assert.ok(!ids.has(id(i)));
      assert.ok(ids.has(id(OLD)));
      assert.ok(!l.data.assignments.some(a => a.id === "a-0") && !l.data.artifacts.some(a => a.id === "f-0"));
      assert.deepEqual(l.data.bots[0]!.seenDoneWorkIds, [id(OLD)]);
      assert.equal(f.stored("deepbot.work-archive"), OLD);
    };
    await check();
    await f.reopen();
    await check();

    const detail = await f.tool("work_detail", { workId: id(0) });
    for (const part of ["旧事项 0", "报告0.md", "结果 0"]) assert.match(detail, new RegExp(part));
    const search = async (query: string) => await f.tool("history_search", { query, scope: "works" });
    assert.match(await search("正文关键字0号"), /"id":"old-0"/);
    assert.match(await search("正文关键字50号"), /"id":"old-50"/);
    await check();

    // A cancellation finds it already ended, so the same commit files it away again.
    await f.tool("work_cancel", { workId: id(1), reply: "好的" });
    await check();

    await f.tool("work_send", { workId: id(0), text: "按新要求重做" });
    const l = await f.state.app.ledger();
    const w = l.data.works.find(w => w.id === id(0))!;
    assert.equal(w.state, "open");
    assert.notEqual(w.assignmentId, "a-0");
    assert.ok(l.data.assignments.some(a => a.id === "a-0") && l.data.artifacts.some(a => a.id === "f-0"));
    assert.ok(l.reports.some(r => r.id === "ready-0"));
    assert.equal(await archivedWork(f.state.app, id(0)), undefined);
    assert.equal(f.stored("deepbot.work-archive"), OLD - 1);
  });

  test(`works something still depends on are not archived (${mode})`, async t => {
    const f = await fixture(t, partitioned);
    await f.state.app.mutate(l => {
      f.seed(l, RECENT_ENDED_WORKS + OLD);
      const live = l.data.works.find(w => w.state === "open")!;
      l.data.works.find(w => w.id === id(0))!.parentWorkId = live.id;
      l.data.routines.push({ id: "relay", botId: "xiaocai", name: "接力", prompt: "继续", enabled: false, trigger: { kind: "work_done", workId: id(1) } });
      l.data.attentions.push({ id: "ask", botId: "xiaocai", threadId: "dm:xiaocai", kind: "decision", question: "?", options: [], state: "open", workId: id(2), createdAt: 1 } as unknown as Ledger["data"]["attentions"][number]);
    });
    const ids = await f.works();
    assert.deepEqual([0, 1, 2, 3, 4].map(i => ids.has(id(i))), [true, true, true, false, false]);
    await f.state.app.mutateState(l => { l.data.routines = []; l.seq++; });
    assert.ok(!(await f.works()).has(id(1)), "released works follow on the next change");
  });

  test(`replying to a message of an archived work still reaches the Bot (${mode})`, async t => {
    const f = await fixture(t, partitioned);
    await f.state.app.mutate(l => {
      f.seed(l, RECENT_ENDED_WORKS + OLD);
      l.data.messages.push({ id: "m-old", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "result", text: "旧结果", workId: id(0), requestId: "m-old", createdAt: 1000 } as Ledger["data"]["messages"][number]);
    });
    const base = { type: "message.send", botId: "xiaocai", threadId: "dm:xiaocai", text: "这份再改一下" };
    await f.state.app.command({ ...base, requestId: "reply-old", replyTo: "m-old" });
    assert.equal((await f.state.app.ledger()).data.messages.find(m => m.requestId === "reply-old")?.workId, id(0));
    await assert.rejects(f.state.app.command({ ...base, requestId: "reply-none", workId: "missing" }), /事项不属于当前会话/);
  });

  test(`deleting, moving and promoting a Bot take its archived works along (${mode})`, async t => {
    const f = await fixture(t, partitioned);
    const app = () => f.state.app;
    await app().command({ type: "bot.upsert", requestId: "stay", bot: { id: "stay", name: "留下" } });
    await app().mutate(l => {
      f.seed(l, RECENT_ENDED_WORKS + OLD);
      // Only finished work may move or be deleted.
      const live = l.data.works.find(w => w.state === "open")!;
      Object.assign(live, { state: "ended", outcome: "done", phase: "done" });
      for (const a of l.data.assignments) { a.state = "ended"; a.outcome = "completed"; }
    });
    const total = RECENT_ENDED_WORKS + OLD + 1;
    await app().promoteLocalBot({ oldBotId: "xiaocai", newBotId: "moved", localHostId: app().multihost.hostId, migratable: true, ownerEpoch: 1 });
    assert.equal((await app().ledgerSnapshot()).data.works.filter(w => w.ownerBotId === "moved").length, RECENT_ENDED_WORKS);
    assert.equal(f.stored("deepbot.work-archive"), total - RECENT_ENDED_WORKS);
    const kept = await archivedWork(app(), id(0));
    assert.equal(kept?.work.ownerBotId, "moved");
    assert.equal(kept?.artifacts[0]?.id, "f-0");

    const move = { botId: "moved", migrationId: "mig-1", fromHostId: "host-a", toHostId: "host-b", expectedEpoch: 1 };
    const { bundle } = await app().exportBotBundle({ ...move, targetEpoch: 2 });
    assert.equal(bundle.works.length, total);
    assert.equal(new Set(bundle.works.map(w => w.id)).size, total);
    assert.ok(bundle.artifacts.some(a => a.id === "f-0") && bundle.reports.some(r => r.id === "ready-0"));

    await app().archiveAndEvictBot({ botId: "moved", migrationId: "mig-1", targetHostId: "host-b", targetEpoch: 2 });
    assert.equal(f.stored("deepbot.work-archive"), 0);
    assert.equal(f.stored("deepbot.work-archive-ids"), 0);
    const gone = await app().ledger();
    assert.ok(!gone.data.works.length && !gone.data.assignments.length && !gone.data.artifacts.length && !gone.reports.length);

    await app().activateStagedBot({
      migrationId: "mig-1", bundle, stagedDir: f.dataDir, localHostId: "host-b",
      freezeReceipt: { ...move, inFlightCount: 0, frozenAt: 1 },
      cutoverReceipt: { migrationId: "mig-1", botId: "moved", fromHostId: "host-a", homeHostId: "host-b", ownerEpoch: 2, committedAt: 1 },
    });
    assert.equal((await app().ledgerSnapshot()).data.works.length, RECENT_ENDED_WORKS);
    assert.equal(f.stored("deepbot.work-archive"), total - RECENT_ENDED_WORKS);

    await app().mutate(l => { l.data.bots.find(b => b.id === "moved")!.homeHostId = app().multihost.hostId; });
    await app().command({ type: "bot.delete", requestId: "delete", botId: "moved" });
    assert.equal(f.stored("deepbot.work-archive"), 0);
    const after = await app().ledger();
    assert.ok(!after.data.works.length && !after.data.assignments.length && !after.reports.length);
  });
}

test("an existing legacy ledger is archived once at startup", async t => {
  const f = await fixture(t, false);
  const root = f.state.app["root"];
  await root.commit(async tx => {
    const draft = await tx.doc(LedgerDoc, root.id) as Ledger;
    const next = JSON.parse(JSON.stringify(draft)) as Ledger;
    f.seed(next, 1500);
    Object.assign(draft, next);
  }, ctx);
  const started = performance.now();
  await f.reopen();
  t.diagnostic(`first start with 1400 works to archive: ${Math.round(performance.now() - started)} ms`);
  assert.equal((await f.works()).size, RECENT_ENDED_WORKS + 1);
  assert.equal(f.stored("deepbot.work-archive"), 1400);
  for (const i of [0, 1399]) assert.equal((await archivedWork(f.state.app, id(i)))?.reports[0]?.id, `ready-${i}`, "results move with their work");
  const log = t.mock.method(console, "error", () => {});
  await f.reopen();
  assert.ok(!log.mock.calls.some(c => String(c.arguments[0]).startsWith("deepbot archived")));
  const searched = performance.now();
  assert.match(await f.tool("history_search", { query: "正文关键字0号", scope: "works" }), /"id":"old-0"/);
  t.diagnostic(`search through 1400 archived works: ${Math.round(performance.now() - searched)} ms`);
});
