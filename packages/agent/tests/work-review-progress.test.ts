import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import type { Report } from "../src/protocol.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";
import { createDeterministicTestModels } from "../test/multihost-models.ts";

for (const partitioned of [true, false]) {
  test(`review accepts concurrent executor progress and rejects changed evidence (${partitioned ? "board" : "legacy ledger"})`, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), "deepbot-review-progress-"));
    const env = { DEEPBOT_HOST_GUARD_DIR: join(dataDir, "guard") };
    const herdr = new HerdrConnector({
      dataDir, run: fakeHerdr().run, observeMs: 0,
      config: { hc: process.execPath, app: process.execPath, controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: process.execPath, models: [] }] },
    });
    const app = await DeepBotApp.open({
      storage: new MemoryStorage(), partitioned, dataDir, hostGuardEnv: env, multihost: { env },
      connectors: [herdr], models: createDeterministicTestModels("review").models, provider: "test", modelId: "test-model",
    });
    t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
    const work = await app.createWork("xiaocai", {
      title: "核对结果", goal: "交付已核对的结果", criteria: ["结果正确"], assignee: "herdr",
    }, "review-progress");
    const assignmentId = work.assignmentId!;
    await t.waitFor(async () => assert.ok((await app.ledgerSnapshot()).data.assignments.find(a => a.id === assignmentId)?.sessionRef));
    const report = (kind: Report["kind"], id: string, text: string, evidence?: Report["evidence"]) =>
      app.acceptReport({ id, assignmentId, kind, text, createdAt: Date.now(), ...(evidence ? { evidence } : {}) });
    const getWork = async () => (await app.ledgerSnapshot()).data.works.find(w => w.id === work.id)!;
    const running = await getWork();
    await app.syncWorkerProgress(assignmentId, "执行器正在运行");
    assert.equal((await getWork()).revision, running.revision);
    await report("blocked", "paused", "等待执行器恢复");
    const waiting = await getWork();
    assert.equal(waiting.phase, "waiting");
    await report("progress", "resumed", "执行器恢复");
    const resumed = await getWork();
    assert.equal(resumed.phase, "running");
    assert.ok(resumed.revision > waiting.revision);
    await report("ready", "ready-1", "已生成结果");

    // Insert the executor event after the owner's checks, before committing the delivery.
    const prepare = app.prepareOutboundHostedImages.bind(app);
    let duringReview: () => Promise<unknown>;
    t.mock.method(app, "prepareOutboundHostedImages", async (input: Parameters<typeof prepare>[0]) => {
      await duringReview();
      return prepare(input);
    });
    const review = (id: string) => app.reviewWork(work.id, true, ["结果正确"], "已交付核对结果", id);
    duringReview = () => report("progress", "new-evidence", "补交证据", [{ text: "新增产物" }]);
    await assert.rejects(review("changed-evidence"), /事项状态已变化/);
    duringReview = () => report("ready", "ready-2", "更新后的结果");
    await assert.rejects(review("changed-ready"), /事项状态已变化/);

    duringReview = async () => {
      const previous = await getWork();
      const { seq } = await app.ledgerSnapshot();
      await report("progress", "executor-exit", "Herdr 智能体已退出");
      const current = await getWork();
      assert.equal(current.progress, "Herdr 智能体已退出");
      assert.equal(current.phase, "review");
      assert.equal(current.revision, previous.revision);
      assert.ok(current.updatedAt > previous.updatedAt);
      assert.ok((await app.ledgerSnapshot()).seq > seq);
    };
    assert.equal(await review("final"), true);
    await report("progress", "late", "迟到的执行器状态");
    assert.equal(await review("final"), true);
    const { data } = await app.ledgerSnapshot();
    assert.equal(data.works.find(w => w.id === work.id)?.phase, "done");
    assert.equal(data.works.find(w => w.id === work.id)?.progress, "结果正确");
    assert.equal(data.assignments.find(a => a.id === assignmentId)?.outcome, "completed");
    assert.deepEqual(data.messages.filter(m => m.workId === work.id && m.workRole === "delivery").map(m => m.text), ["已交付核对结果"]);
    assert.equal(await app.hasReport("executor-exit", assignmentId), true);
    assert.equal(await app.hasReport("late", assignmentId), true);
  });
}
