import assert from "node:assert/strict";
import test from "node:test";
import { emptySnapshot } from "../src/defaults.ts";
import type { Bot, PanelQuery, Report, Work } from "../src/protocol.ts";
import { compactDirectory, emptyDirectory, expandDirectory, receiveDirectory } from "../src/multihost/peer-directory.ts";
import { PanelHub } from "../src/multihost/panel.ts";

test("panel windows page and update only visible summaries; subjects, epochs, documents and config remain scoped", async () => {
  const hub = new PanelHub(), s = emptySnapshot();
  const bot: Bot = { id: "owner", name: "Owner", homeHostId: "pc", ownerEpoch: 3, folders: ["/private"], workspace: "/private",
    instructions: "token=synthetic-secret", modelConfigId: "demo", shape: "cloud", color: "#aaa", threadId: "dm:owner" };
  s.bots = [bot, { ...bot, id: "other" }];
  s.settings.permissions.files = false;
  s.modelConfigs = [{ id: "demo", name: "公开模型名", apiKeyEnv: "SECRET_ENV", baseUrl: "https://private", model: "secret-model",
    api: "openai-completions", provider: "local", hasApiKey: true, useCodexAuth: false }];
  const work: Work = { id: "w", ownerBotId: "owner", threadId: bot.threadId, state: "open", phase: "waiting", title: "摘要",
    progress: "PRIVATE-LONG-".repeat(15000), goal: "目标", criteria: [], scope: "", artifactIds: [], createdAt: 80,
    updatedAt: 80, revision: 1, reviewAttempts: 0, sourceMessageIds: [], cwd: "/private" };
  s.works = Array.from({ length: 40 }, (_, i) => ({ ...work, id: "w" + i, createdAt: 80 - i }));
  s.memories = [{ id: "m", botId: "owner", text: "简要".repeat(40) + work.progress, revision: 1, sourceMessageIds: [] }];
  s.artifacts = [{ id: "a", name: "文档", workId: "w0", text: work.progress, createdAt: 1 }];
  let reportReads = 0;
  const bridge = { readLocalState: async () => ({ snapshot: s, seq: 0, localBootstrapped: true, knownRemoteBotIds: [] }),
    readLocalArtifactPreview: async () => { throw new Error("unexpected file access"); }, readPanelState: async () => s,
    readPanelReports: async (): Promise<Report[]> => {
      ++reportReads;
      return [{ id: "report", assignmentId: "a", kind: "ready", text: "报告正文", createdAt: 1 }];
    } };
  const read = (q: Partial<PanelQuery> = {}, b = "owner", epoch = 3, authorized = true) => hub.read(bridge, "viewer", "pc", "电脑", b, epoch,
    { watch: "view-123456", topic: "activity", ...q }, { kind: "account", active: () => authorized, fileRefs: false });
  try {
    const first = await read();
    assert.equal(first.rows?.length, 16); assert.equal(first.more, true);
    const next = await read({ after: first.version, next: true });
    assert.equal(next.rows?.length, 16); assert.equal(next.order?.length, 32);
    s.works[0] = { ...s.works[0]!, title: "新标题", revision: 2 };
    const update = await read({ after: next.version });
    assert.deepEqual(update.rows?.map(r => r.id), ["w0"]); assert.equal(update.order, undefined);
    const library = await read({ topic: "library", watch: "library-watch" });
    assert.deepEqual(library.rows?.map(r => r.kind), ["memory", "artifact"]);
    assert.doesNotMatch(JSON.stringify([first, next, update, library]), /PRIVATE-LONG|报告正文|private|secret/);
    assert.equal(reportReads, 0);
    const detail = await read({ topic: "work", item: "w0" });
    assert.match(JSON.stringify(detail), /报告正文/); assert.equal(reportReads, 1);
    assert.match(JSON.stringify(await read({ topic: "artifact", item: "a" })), /PRIVATE-LONG/);
    for (const [topic, item] of [["work", "w0"], ["memory", "m"], ["artifact", "a"]] as const)
      await assert.rejects(read({ topic, item }, "other"));
    const config = JSON.stringify(await read({ topic: "configuration" }));
    assert.match(config, /公开模型名/); assert.doesNotMatch(config, /synthetic-secret|SECRET_ENV|private|secret-model/);
    await assert.rejects(read({}, "owner", 2)); await assert.rejects(read({}, "owner", 3, false));
    const pending = read({ after: update.version });
    await read({ close: true });
    assert.equal((await pending).version, "");
    assert.equal((await read()).version, "");
  } finally { hub.forget(); }
});

test("negotiated peer directories retain pin state and time when pinning and unpinning", () => {
  const bot: Bot = { id: "qa", threadId: "dm:qa", name: "QA", shape: "cloud", color: "#aaa",
    instructions: "local only", modelConfigId: "", folders: [], workspace: "" };
  for (const pin of [{ pinned: true, pinnedAt: 70 }, { pinned: false }, {}]) {
    const packet = compactDirectory(emptyDirectory("owner", "PC", 7, [{ ...bot, ...pin }]), "qa");
    assert.ok(packet.kind === "directory.page");
    assert.ok(!("instructions" in packet.bots[0]!));
    const remote = receiveDirectory("owner", expandDirectory("owner", "PC", packet.seq, packet.bots)).bots[0]!;
    assert.equal(remote.pinned, pin.pinned);
    assert.equal(remote.pinnedAt, pin.pinnedAt);
  }
});

test("peer directories carry the owner's reply time and older directories omit it", () => {
  const bot: Bot = { id: "qa", threadId: "dm:qa", name: "QA", shape: "cloud", color: "#aaa",
    instructions: "", modelConfigId: "", folders: [], workspace: "", createdAt: 10 };
  for (const reply of [{ lastReplyAt: 90 }, {}]) {
    const view = emptyDirectory("owner", "PC", 7, [{ ...bot, ...reply }]);
    const packet = compactDirectory(view, "qa");
    assert.ok(packet.kind === "directory.page");
    const compact = receiveDirectory("owner", expandDirectory("owner", "PC", packet.seq, packet.bots)).bots[0]!;
    const full = receiveDirectory("owner", view).bots[0]!;
    for (const remote of [compact, full]) {
      assert.equal(remote.lastReplyAt, reply.lastReplyAt);
      assert.equal(remote.createdAt, 10);
    }
  }
});
