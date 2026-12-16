import assert from "node:assert/strict";
import test from "node:test";
import { emptySnapshot } from "../src/defaults.ts";
import type { Bot, Message, PanelQuery, Report, Work } from "../src/protocol.ts";
import type { DirectoryEntry } from "../src/multihost/types.ts";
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
    assert.equal(detail.sections?.some(section => section.title === "验收标准"), false);
    s.works[1] = { ...s.works[1]!, criteria: ["保留历史标准"] };
    const legacyDetail = await read({ topic: "work", item: "w1" });
    assert.deepEqual(legacyDetail.sections?.find(section => section.title === "验收标准")?.rows, ["保留历史标准"]);
    const guestEmpty = await hub.read(bridge, "guest", "pc", "电脑", "owner", 3,
      { watch: "guest-empty", topic: "work", item: "w0" }, { kind: "guest", active: () => true, assertOwner: () => {} });
    assert.equal(guestEmpty.sections?.some(section => section.title === "验收标准"), false);
    const guestLegacy = await hub.read(bridge, "guest", "pc", "电脑", "owner", 3,
      { watch: "guest-legacy", topic: "work", item: "w1" }, { kind: "guest", active: () => true, assertOwner: () => {} });
    assert.deepEqual(guestLegacy.sections?.find(section => section.title === "验收标准")?.rows, ["保留历史标准"]);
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

test("peer directories preserve message previews, omit empty threads, and ignore malformed previews", () => {
  const makeBot = (id: string): Bot => ({
    id, threadId: `dm:${id}`, name: id, shape: "cloud", color: "#aaa",
    instructions: "", modelConfigId: "", folders: [], workspace: "",
  });
  const plain = makeBot("plain");
  const multiline = makeBot("multiline");
  const fileOnly = makeBot("file-only");
  const imageOnly = makeBot("image-only");
  const empty = makeBot("empty");
  const messages: Message[] = [
    { id: "m0", threadId: "dm:plain", author: { kind: "person", id: "me" }, kind: "text", text: "更早消息", createdAt: 50, requestId: "r0" },
    { id: "m1", threadId: "dm:plain", author: { kind: "bot", id: "plain" }, kind: "text", text: "纯文本最新消息", createdAt: 100, requestId: "r1" },
    { id: "m2", threadId: "dm:multiline", author: { kind: "bot", id: "multiline" }, kind: "text", text: "第一行\n  第二行\t第三行", createdAt: 200, requestId: "r2" },
    { id: "m3", threadId: "dm:file-only", author: { kind: "person", id: "me" }, kind: "text", text: "", createdAt: 300, requestId: "r3",
      files: [{ id: "f1", name: "总结.pdf", size: 128 }] },
    { id: "m4", threadId: "dm:image-only", author: { kind: "person", id: "me" }, kind: "text", text: "", createdAt: 400, requestId: "r4",
      images: [{ id: "i1", name: "shot.png", mimeType: "image/png" }] },
  ];

  const packet = compactDirectory(emptyDirectory("owner", "PC", 7, [plain, multiline, fileOnly, imageOnly, empty]), "preview", messages);
  assert.ok(packet.kind === "directory.page");
  assert.equal("preview" in packet.bots[4]!, false);

  const remote = receiveDirectory("owner", expandDirectory("owner", "PC", packet.seq, packet.bots)).bots;
  assert.deepEqual(remote[0]!.preview, { text: "纯文本最新消息", time: 100 });
  assert.deepEqual(remote[1]!.preview, { text: "第一行 第二行 第三行", time: 200 });
  assert.deepEqual(remote[2]!.preview, { text: "总结.pdf", time: 300 });
  assert.deepEqual(remote[3]!.preview, { text: "图片", time: 400 });
  assert.equal(remote[4]!.preview, undefined);

  const malformed = receiveDirectory("owner", expandDirectory("owner", "PC", 8, [
    { id: "no-text", threadId: "dm:no-text", name: "NoText", shape: "cloud", color: "#aaa",
      preview: { time: 100 } as unknown as NonNullable<DirectoryEntry["preview"]> },
    { id: "nan-time", threadId: "dm:nan-time", name: "NanTime", shape: "cloud", color: "#aaa",
      preview: { text: "坏时间", time: Number.NaN } },
    { id: "bad-type", threadId: "dm:bad-type", name: "BadType", shape: "cloud", color: "#aaa",
      preview: "invalid" as unknown as NonNullable<DirectoryEntry["preview"]> },
  ])).bots;
  assert.equal(malformed.length, 3);
  for (const bot of malformed) assert.equal(bot.preview, undefined);
});
