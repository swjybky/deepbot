import assert from "node:assert/strict";
import { test } from "node:test";
import { emptySnapshot } from "../src/defaults.ts";
import { compactDirectory, doneCounts, emptyDirectory, expandDirectory, peerMessage, receiveDirectory } from "../src/multihost/peer-directory.ts";
import { isGuestCommand } from "../src/multihost/share-access.ts";
import type { Bot, Work } from "../src/protocol.ts";
import { migrateLedger } from "../src/runtime/app-setup.ts";
import { isAgentMessage } from "../src/wire.ts";
import { LedgerDoc } from "../src/work/ledger.ts";

const bot: Bot = { id: "bot", threadId: "dm:bot", name: "Bot", shape: "flower", color: "", instructions: "", folders: [], workspace: "", modelConfigId: "" };
function work(id: string, at: number, fields: Partial<Work> = {}): Work {
  return {
    id, updatedAt: at, state: "ended", outcome: "done", phase: "done", ownerBotId: bot.id, threadId: bot.threadId,
    title: "", goal: "", criteria: [], scope: "", artifactIds: [], progress: "", createdAt: 0, reviewAttempts: 0, sourceMessageIds: [], revision: 1, cwd: "", ...fields,
  };
}

test("directory publishes all done count and at most 50 most recent owner work IDs", () => {
  const items = Array.from({ length: 55 }, (_, i) => work(`w-${String(i).padStart(2, "0")}`, i));
  const summary = doneCounts([...items,
    work("review", 100, { state: "open", phase: "review" }),
    work("failed", 101, { outcome: "failed", phase: "failed" }),
    work("other-owner", 105, { ownerBotId: "other" }),
    work("not-done", 106, { phase: "done", outcome: "cancelled" }),
    work("tie", 54),
  ]).get(bot.id)!;
  const owner = emptyDirectory("owner", "电脑", 2, [{ ...bot, ...summary, runningWorkCount: 3 }]);
  assert.equal(summary.doneWorkCount, 56);
  assert.equal(summary.recentDoneWorkIds.length, 50);
  assert.deepEqual(summary.recentDoneWorkIds.slice(0, 2), [{ id: "tie", at: 54 }, { id: "w-54", at: 54 }]);
  assert.deepEqual(summary.recentDoneWorkIds.at(-1), { id: "w-06", at: 6 });

  const packet = compactDirectory(owner, "directory");
  const visible = receiveDirectory("owner", expandDirectory("owner", packet.label, packet.seq, packet.bots)).bots[0]!;
  assert.equal(visible.id, "peer/owner/bot");
  assert.equal(visible.runningWorkCount, 3);
  assert.equal(visible.doneWorkCount, 56);
  assert.deepEqual(visible.recentDoneWorkIds, summary.recentDoneWorkIds);
  const result = peerMessage("owner", visible, { id: "result", threadId: bot.threadId, author: { kind: "bot", id: bot.id },
    kind: "result", workId: "w-54", text: "交付", createdAt: 56, requestId: "delivery" });
  assert.equal(result.workId, visible.recentDoneWorkIds?.[1]?.id);
  assert.equal(result.kind, "result");
  const isValid = (entry: Bot) => isAgentMessage({ type: "snapshot", seq: 2, snapshot: { ...emptySnapshot(), bots: [entry] } });
  assert.equal(isValid(visible), true);
  assert.equal(isValid({ ...visible, doneWorkCount: -1 }), false);
  assert.equal(isValid({ ...visible, recentDoneWorkIds: Array(51).fill({ id: "w", at: 1 }) }), false);
});

test("legacy or invalid directory summaries are dropped without breaking running counts; zero survives", () => {
  const receive = (fields: Pick<Bot, "doneWorkCount" | "recentDoneWorkIds">) => receiveDirectory("owner",
    expandDirectory("owner", "电脑", 2, [{ ...bot, runningWorkCount: 2, ...fields }])).bots[0]!;
  for (const fields of [{}, { doneWorkCount: 4 }, { doneWorkCount: 2, recentDoneWorkIds: [{ id: "x", at: 1 }, { id: "x", at: 2 }] }]) {
    const legacy = receive(fields);
    assert.equal(legacy.runningWorkCount, 2);
    assert.equal(legacy.doneWorkCount, undefined);
    assert.equal(legacy.recentDoneWorkIds, undefined);
  }
  const packet = compactDirectory(emptyDirectory("owner", "电脑", 2, [{ ...bot, doneWorkCount: 0, recentDoneWorkIds: [] }]), "empty");
  assert.equal(packet.bots[0]!.doneWorkCount, 0);
  assert.deepEqual(packet.bots[0]!.recentDoneWorkIds, []);
});

test("directory projects owner readAt, markedUnread, and seenDoneWorkIds while dropping malformed values", () => {
  const owner = emptyDirectory("owner", "电脑", 3, [{
    ...bot,
    lastReplyAt: 300,
    readAt: 200,
    markedUnread: true,
    doneWorkCount: 2,
    recentDoneWorkIds: [{ id: "w2", at: 20 }, { id: "w1", at: 10 }],
    seenDoneWorkIds: ["w1", "w1"],
  }]);
  const packet = compactDirectory(owner, "dir-read");
  assert.equal(packet.bots[0]!.readAt, 200);
  assert.equal(packet.bots[0]!.markedUnread, true);
  assert.deepEqual(packet.bots[0]!.seenDoneWorkIds, ["w1"]);

  const visible = receiveDirectory("owner", expandDirectory("owner", packet.label, packet.seq, packet.bots)).bots[0]!;
  assert.equal(visible.readAt, 200);
  assert.equal(visible.markedUnread, true);
  assert.deepEqual(visible.seenDoneWorkIds, ["w1"]);
  const isValid = (entry: Bot) => isAgentMessage({ type: "snapshot", seq: 3, snapshot: { ...emptySnapshot(), bots: [entry] } });
  assert.equal(isValid(visible), true);
  assert.equal(isValid({ ...visible, readAt: -1 }), false);
  assert.equal(isValid({ ...visible, seenDoneWorkIds: [123 as unknown as string] }), false);

  const malformed = receiveDirectory("owner", expandDirectory("owner", "电脑", 4, [{
    ...bot,
    readAt: -5,
    markedUnread: false,
    seenDoneWorkIds: ["ok", 42 as unknown as string],
  }])).bots[0]!;
  assert.equal(malformed.readAt, undefined);
  assert.equal(malformed.markedUnread, undefined);
  assert.equal(malformed.seenDoneWorkIds, undefined);
  assert.equal(isGuestCommand({ type: "bot.read" }), false);
});

test("migrateLedger seeds readAt and seenDoneWorkIds from existing history without overwriting synced values", () => {
  const ledger = LedgerDoc.definition.initial();
  ledger.data.bots.push(
    { ...bot, id: "legacy", threadId: "dm:legacy" },
    { ...bot, id: "synced", threadId: "dm:synced", lastReplyAt: 500, readAt: 100, seenDoneWorkIds: ["s1"] },
  );
  ledger.data.messages.push({
    id: "m1", threadId: "dm:legacy", author: { kind: "bot", id: "legacy" }, kind: "text", text: "hi", createdAt: 321, requestId: "r1",
  });
  const { outcome: _openOutcome, ...openWork } = work("l-open", 20, { ownerBotId: "legacy", threadId: "dm:legacy", state: "open", phase: "running" });
  ledger.data.works.push(
    work("l1", 10, { ownerBotId: "legacy", threadId: "dm:legacy" }),
    openWork,
    work("s1", 10, { ownerBotId: "synced", threadId: "dm:synced" }),
    work("s2", 20, { ownerBotId: "synced", threadId: "dm:synced" }),
  );
  migrateLedger(ledger, (id) => `/tmp/${id}`);
  const legacy = ledger.data.bots.find((b) => b.id === "legacy")!;
  const synced = ledger.data.bots.find((b) => b.id === "synced")!;
  assert.equal(legacy.readAt, 321);
  assert.deepEqual(legacy.seenDoneWorkIds, ["l1"]);
  assert.equal(synced.readAt, 100);
  assert.deepEqual(synced.seenDoneWorkIds, ["s1"]);
});
