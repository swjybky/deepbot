import { expect, open, test } from "nsh/test";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Bot, Message, Snapshot, Work, WorkPhase } from "../../../packages/agent/src/protocol";

const viewport = { width: 900, height: 540, platform: "linux" } as const;
const fixture = "../FixtureApp.tsx";
const trigger = "id:sidebar-work-overview";
const overview = "id:work-overview";
const running = (botId: string) => `id:work-overview-running-bot-${botId}`;
const done = (botId: string) => `id:work-overview-done-bot-${botId}`;
const badge = (botId: string) => `id:work-overview-done-unseen-${botId}`;
const clearAll = "id:work-overview-clear-unseen";
const total = (kind: "running" | "unseen", value: number | "–") => `id:work-overview-${kind}-total >> text:${value}`;

function work(id: string, phase: WorkPhase, ownerBotId = "xiaocai"): Work {
  const ended = phase === "done" || phase === "failed" || phase === "cancelled";
  return {
    id, ownerBotId, threadId: `dm:${ownerBotId}`, title: id, goal: "合成事项", criteria: [], scope: "",
    state: ended ? "ended" : "open", phase, ...(ended ? { outcome: phase } : {}), revision: 1,
    artifactIds: [], progress: "", createdAt: 1, updatedAt: 1, reviewAttempts: 0, sourceMessageIds: [], cwd: "/tmp",
  };
}

function bot(id: string, fields: Partial<Bot> = {}): Bot {
  return {
    id, threadId: `dm:${id}`, name: id, shape: "jelly", color: "#14B3A0", instructions: "",
    modelConfigId: "default", folders: [], workspace: "/tmp", ...fields,
  };
}

const result = (id: string, owner = "other", workId = id): Message => ({
  id, threadId: `dm:${owner}`, author: { kind: "bot", id: owner }, kind: "result", text: `交付 ${id}`, workId, createdAt: 2, requestId: id,
});
const local = bot("xiaocai", { homeHostId: "local" });
const peer = { hostId: "remote", label: "便携电脑", self: false, online: true, transport: "relay", platform: "linux", lastSeenAt: 0, botCount: 1 } as const;
const snapshot = { ...emptySnapshot(), localHost: { hostId: "local", label: "本机", platform: "linux" }, bots: [local, bot("other")], works: [] } satisfies Snapshot;
const manual = { ...viewport, host: { params: { manualSync: true, noReady: true } } };
async function openManual() {
  const app = await open(fixture, manual);
  await app.host.send("agent", { type: "ready", version: 2, storage: "fixture" });
  return app;
}

function sync(app: Awaited<ReturnType<typeof open>>, fields: Partial<Snapshot>) {
  return app.host.send("agent", { type: "snapshot", snapshot: { ...snapshot, ...fields } });
}

test("overview updates both sections in place, including a hidden Bot and a Bot in both sections", async () => {
  const app = await open(fixture, viewport);
  const update = (item: Work) => app.host.send("agent", { type: "work.updated", work: item });
  await app.waitFor(total("running", 1));
  await app.waitUntil(() => app.storage().workSeen?.includes("xiaocai") === true);
  await app.press(trigger);
  await app.waitFor(`${running("xiaocai")} >> text:1`);
  await app.hover(running("xiaocai"));
  for (const phase of ["queued", "waiting", "review", "done", "failed", "cancelled"] as const) await update(work(phase, phase));
  await update({ ...work("no-outcome", "done"), outcome: "failed" });
  await update(work("unlisted", "running", "no-visible-owner"));
  await update(work("second", "running"));
  await update(work("other", "running", "other"));
  await app.waitFor("id:work-overview-running >> text:3 件");
  await app.waitFor(`${running("xiaocai")} >> text:2`);
  await app.waitFor(`${running("other")} >> text:1`);
  await app.waitFor(done("xiaocai"));
  await app.waitFor(`${badge("xiaocai")} >> text:1`);
  await app.waitFor(total("unseen", 1));
  expect(app.texts().slice(-16)).toEqual(["正在执行", "3 件", "另一个 Bot", "1", "件", "小菜", "2", "件", "已完成", "1 未看", "清空未看", "小菜", "1", "件", "1", "未看"]);

  for (const phase of ["waiting", "running", "review"] as const) await update(work("second", phase));
  await app.waitFor(`${running("xiaocai")} >> text:1`);
  await update(work("w1", "done"));
  await app.waitFor(running("xiaocai"), { state: "gone" });
  await app.waitFor(`${badge("xiaocai")} >> text:2`);
  await update(work("other", "cancelled", "other"));
  await app.waitFor(`${overview} >> text:暂无正在执行的事项`);
  await app.press(trigger);
  await app.waitFor(overview, { state: "gone" });
  await app.waitFor(total("unseen", 2));
});

test("result offscreen and linked text do not clear a badge; clicking navigates and scrolling into view clears it", async () => {
  const app = await openManual();
  const historic = work("historic", "done", "other");
  const fresh = work("fresh", "done", "other");
  await sync(app, { works: [historic] });
  await app.waitUntil(() => app.storage().workSeen?.includes("historic") === true);
  await app.waitFor(total("unseen", 0));
  const filler = Array.from({ length: 22 }, (_, i): Message => ({ ...result(`later${i}`), kind: "text", workId: fresh.id, createdAt: 3 + i }));
  const delivery = result("fresh");
  await sync(app, { works: [historic, fresh], messages: [delivery, ...filler] });
  await app.waitFor(total("unseen", 1));
  await app.press(trigger);
  await app.waitFor(`${done("other")} >> text:2`);
  await app.waitFor(badge("other"));
  await app.press(`${done("other")} >> text:other`);
  await app.waitFor(overview, { state: "gone" });
  await app.waitFor("label:查看 other 的信息");
  expect(app.shows(total("unseen", 1))).toBe(true);
  await app.scroll("id:chat-scroll", -2000);
  await app.waitFor(total("unseen", 0));
  await app.press(trigger);
  await app.waitFor("id:work-overview-done >> text:2 件");
  expect(app.shows(badge("other"))).toBe(false);
});

test("result behind a modal or in a background window cannot clear unseen", async () => {
  const app = await openManual();
  await sync(app, {});
  await app.waitUntil(() => app.storage().workSeen?.includes("xiaocai") === true);
  const newWork = work("covered", "done");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-bot");
  await sync(app, { works: [newWork], messages: [result("covered", "xiaocai")] });
  expect(app.storage().workSeen?.includes("covered")).toBe(false);
  await app.setLifecycle("background");
  await app.press("id:create-bot >> label:关闭");
  await app.waitFor(total("unseen", 1));
  await app.setLifecycle("active");
  await app.waitFor(total("unseen", 0));
});

test("two viewing installations keep independent NSH Storage and prune absent work and Bots", async () => {
  const a = await openManual();
  const b = await openManual();
  await sync(a, {});
  await sync(b, {});
  for (const app of [a, b]) await app.waitUntil(() => app.storage().workSeen?.includes("other") === true);
  const facts = { works: [work("independent", "done", "other")], messages: [result("independent")] };
  for (const app of [a, b]) { await sync(app, facts); await app.waitFor(total("unseen", 1)); }
  await a.press("id:bot-other");
  await a.waitFor(total("unseen", 0));
  expect(b.shows(total("unseen", 1))).toBe(true);
  expect(a.storage().workSeen?.includes("independent")).toBe(true);
  expect(b.storage().workSeen?.includes("independent")).toBe(false);
  await sync(a, {});
  await a.waitUntil(() => a.storage().workSeen?.includes("independent") === false);
  await sync(a, { bots: [local] });
  await a.waitUntil(() => a.storage().workSeen?.includes("other") === false);
});

test("old and pending peers do not start done state; a fresh peer summary and result use the owner's work ID", async () => {
  const app = await openManual();
  const remote = bot("peer", { homeHostId: "remote", ownershipStatus: "remote_online", runningWorkCount: 1, hidden: true });
  const account = { loggedIn: true, connected: true };
  const peerFacts = { account, hosts: [peer], bots: [local, remote], works: [work("old-peer-work", "done", "peer"), work("local-work", "running")] };
  await sync(app, peerFacts);
  await app.press(trigger);
  await app.waitFor(`${running("peer")} >> text:便携电脑`);
  expect(app.shows(done("peer"))).toBe(false);
  expect(app.storage().workSeen?.includes("peer")).toBe(false);
  const refs = [{ id: "old-peer-work", at: 1 }];
  const withDone = { ...remote, doneWorkCount: 1, recentDoneWorkIds: refs };
  await sync(app, { ...peerFacts, hosts: [{ ...peer, snapshotPending: true }], bots: [local, withDone] });
  await app.waitFor(`${overview} >> text:部分 Bot 状态暂不可用`);
  expect(app.shows(running("peer"))).toBe(false);
  expect(app.shows(done("peer"))).toBe(false);
  expect(app.storage().workSeen?.includes("peer")).toBe(false);
  await sync(app, { ...peerFacts, bots: [local, withDone] });
  await app.waitUntil(() => app.storage().workSeen?.includes("old-peer-work") === true);
  await app.waitFor(done("peer"));
  await app.waitFor(total("unseen", 0));

  const news = { ...withDone, doneWorkCount: 2, recentDoneWorkIds: [{ id: "owner-work", at: 2 }, ...refs] };
  await sync(app, { ...peerFacts, bots: [local, news], messages: [result("peer/remote/result", "peer", "owner-work")] });
  await app.waitFor(badge("peer"));
  await app.press(done("peer"));
  await app.waitFor(overview, { state: "gone" });
  await app.waitFor("label:查看 peer 的信息");
  await app.waitFor(total("unseen", 0));

  await app.press(trigger);
  await app.host.send("fatal");
  await app.waitFor(`${overview} >> text:暂无法读取运行状态`);
  await app.waitFor(total("running", "–"));
  await app.waitFor(total("unseen", "–"));
  expect(app.shows("id:work-overview-done")).toBe(false);
  await app.host.send("agent", { type: "ready", version: 2, storage: "fixture" });
  expect(app.shows(total("unseen", "–"))).toBe(true);
  await sync(app, { ...peerFacts, bots: [local, news] });
  await app.waitFor(done("peer"));
  expect(app.shows(total("unseen", 0))).toBe(true);
});

test("overview expands beyond five bots in a tall window and shrinks cleanly to scroll in a short window", async () => {
  const app = await open(fixture, { width: 900, height: 800, platform: "linux", host: { params: { manualSync: true, noReady: true } } });
  await app.host.send("agent", { type: "ready", version: 2, storage: "fixture" });
  const bots = Array.from({ length: 10 }, (_, i) => bot(`b${i}`, { name: `Bot ${i}`, createdAt: i + 1 }));
  const works = bots.map((item, i) => work(`w${i}`, "done", item.id));
  await sync(app, { bots, works });
  await app.press(trigger);
  await app.waitFor(done("b9"));
  // Ten done bots fit without scrolling in an 800px window (previously capped at 5 rows).
  await expect(app.scroll("id:work-overview-done-scroll", 40)).rejects.toThrow("at 0 of 0");

  // Shrinking the window keeps the panel inside the viewport and enables smooth scrolling.
  await app.setViewport(900, 360);
  await app.scroll("id:work-overview-done-scroll", 300);
  await app.press(done("b9"));
  await app.waitFor(overview, { state: "gone" });
  await app.waitFor("label:查看 Bot 9 的信息");
});

test("overview shares vertical space across running and done sections and scrolls when exceeding available height", async () => {
  const app = await open(fixture, { width: 900, height: 800, platform: "linux", host: { params: { manualSync: true, noReady: true } } });
  await app.host.send("agent", { type: "ready", version: 2, storage: "fixture" });
  const bots = Array.from({ length: 16 }, (_, i) => bot(`m${i}`, { name: `成员 ${i}`, createdAt: i + 1 }));
  const works = [
    work("r0", "running", "m0"),
    work("r1", "running", "m1"),
    ...bots.map((item, i) => work(`d${i}`, "done", item.id)),
  ];
  await sync(app, { bots, works });
  await app.press(trigger);
  await app.waitFor(running("m1"));
  await app.waitFor(done("m0"));
  // Short running section stays unclipped while the 16-bot done section scrolls to reach the end.
  await expect(app.scroll("id:work-overview-running-scroll", 40)).rejects.toThrow("at 0 of 0");
  await app.scroll("id:work-overview-done-scroll", 400);
  await app.press(done("m15"));
  await app.waitFor(overview, { state: "gone" });
  await app.waitFor("label:查看 成员 15 的信息");

  // When both sections are long, both scroll independently without overflowing a shorter window.
  const manyRunning = bots.slice(0, 10).map((item, i) => work(`mr${i}`, "running", item.id));
  await sync(app, { bots, works: [...manyRunning, ...bots.map((item, i) => work(`d${i}`, "done", item.id))] });
  await app.setViewport(900, 520);
  await app.press(trigger);
  await app.waitFor(running("m0"));
  await app.scroll("id:work-overview-running-scroll", 240);
  await app.scroll("id:work-overview-done-scroll", 300);
  await app.press(running("m9"));
  await app.waitFor(overview, { state: "gone" });
  await app.waitFor("label:查看 成员 9 的信息");
});

test("synced seenDoneWorkIds keeps desktop unseen count aligned across devices and sends bot.read when viewed", async () => {
  const app = await openManual();
  const commands = () => JSON.parse(app.storage().commands ?? "[]") as Record<string, unknown>[];
  const remoteDone = Array.from({ length: 25 }, (_, i) => ({ id: `rw-${i + 1}`, at: i + 1 }));
  const remoteBot = (seenDoneWorkIds: string[]) => bot("peer-synced", {
    homeHostId: "remote",
    ownershipStatus: "remote_online",
    doneWorkCount: remoteDone.length,
    recentDoneWorkIds: remoteDone,
    seenDoneWorkIds,
  });
  const localSynced = (seenDoneWorkIds: string[]) => bot("other", { homeHostId: "local", seenDoneWorkIds });
  const account = { loggedIn: true, connected: true };

  // 24 of 25 remote done works already seen on another device -> desktop shows 1 unseen, not 25 or 0.
  await sync(app, {
    account,
    hosts: [peer],
    bots: [local, localSynced(["lw-1"]), remoteBot(remoteDone.slice(0, 24).map(w => w.id))],
    works: [work("lw-1", "done", "other")],
  });
  await app.waitFor(total("unseen", 1));

  // Another device marks rw-25 seen -> desktop immediately drops to 0.
  await sync(app, {
    account,
    hosts: [peer],
    bots: [local, localSynced(["lw-1"]), remoteBot(remoteDone.map(w => w.id))],
    works: [work("lw-1", "done", "other")],
  });
  await app.waitFor(total("unseen", 0));

  // A new local done work arrives unseen; viewing its result bubble clears it and emits bot.read.
  await sync(app, {
    account,
    hosts: [peer],
    bots: [local, localSynced(["lw-1"]), remoteBot(remoteDone.map(w => w.id))],
    works: [work("lw-1", "done", "other"), work("lw-2", "done", "other")],
    messages: [result("lw-2", "other", "lw-2")],
  });
  await app.waitFor(total("unseen", 1));
  await app.press("id:bot-other");
  await app.waitFor(total("unseen", 0));
  expect(commands().some(c => c.type === "bot.read" && c.botId === "other" && Array.isArray(c.seenDoneWorkIds) && c.seenDoneWorkIds.includes("lw-2"))).toBe(true);
});

test("done section clears unseen per bot and all at once without losing history or hijacking row navigation", async () => {
  const app = await openManual();
  const commands = () => JSON.parse(app.storage().commands ?? "[]") as Record<string, unknown>[];
  const alpha = bot("alpha", { name: "助手甲", homeHostId: "local", createdAt: 1, seenDoneWorkIds: [] });
  const beta = bot("beta", { name: "助手乙", homeHostId: "local", createdAt: 2, seenDoneWorkIds: ["b-old"] });
  const baselineWorks = [work("b-old", "done", "beta")];

  // With only seen completed works, the clear-unseen button stays hidden.
  await sync(app, { bots: [local, alpha, beta], works: baselineWorks });
  await app.waitFor(total("unseen", 0));
  await app.press(trigger);
  await app.waitFor(done("beta"));
  expect(app.shows(clearAll)).toBe(false);
  expect(app.shows(badge("beta"))).toBe(false);

  // New unseen completed works arrive for two bots (2 for alpha, 1 for beta -> 3 total).
  const allWorks = [...baselineWorks, work("a-1", "done", "alpha"), work("a-2", "done", "alpha"), work("b-new", "done", "beta")];
  await sync(app, { bots: [local, alpha, beta], works: allWorks });
  await app.waitFor(total("unseen", 3));
  await app.waitFor(clearAll);
  await app.waitFor("id:work-overview-done >> text:3 未看");
  await app.waitFor(`${badge("alpha")} >> text:2`);
  await app.waitFor(`${badge("beta")} >> text:1`);

  // Clicking alpha's unseen pill clears only alpha, keeps popover open & active bot unchanged, and preserves count.
  await app.press(badge("alpha"));
  await app.waitFor(badge("alpha"), { state: "gone" });
  await app.waitFor(total("unseen", 1));
  await app.waitFor("id:work-overview-done >> text:1 未看");
  expect(app.shows(overview)).toBe(true);
  expect(app.shows(clearAll)).toBe(true);
  expect(app.shows(`${done("alpha")} >> text:2`)).toBe(true);
  expect(app.shows("label:查看 xiaocai 的信息")).toBe(true);
  expect(commands().some(c => c.type === "bot.read" && c.botId === "alpha" &&
    Array.isArray(c.seenDoneWorkIds) && c.seenDoneWorkIds.includes("a-1") && c.seenDoneWorkIds.includes("a-2"))).toBe(true);

  // Clicking the header clear button clears remaining unseen across all bots and hides itself.
  await app.press(clearAll);
  await app.waitFor(clearAll, { state: "gone" });
  await app.waitFor(badge("beta"), { state: "gone" });
  await app.waitFor(total("unseen", 0));
  await app.waitFor("id:work-overview-done >> text:4 件");
  expect(app.shows(overview)).toBe(true);
  expect(app.shows(`${done("alpha")} >> text:2`)).toBe(true);
  expect(app.shows(`${done("beta")} >> text:2`)).toBe(true);
  expect(commands().some(c => c.type === "bot.read" && c.botId === "beta" &&
    Array.isArray(c.seenDoneWorkIds) && c.seenDoneWorkIds.includes("b-new"))).toBe(true);

  // After a synced snapshot confirms seenDoneWorkIds, state stays cleared and row click still navigates to that bot.
  await sync(app, {
    bots: [
      local,
      { ...alpha, seenDoneWorkIds: ["a-1", "a-2"] },
      { ...beta, seenDoneWorkIds: ["b-old", "b-new"] },
    ],
    works: allWorks,
  });
  expect(app.shows(total("unseen", 0))).toBe(true);
  expect(app.shows(clearAll)).toBe(false);
  await app.press(done("alpha"));
  await app.waitFor(overview, { state: "gone" });
  await app.waitFor("label:查看 助手甲 的信息");
});

test("clear-unseen also persists for local-storage bots without synced seenDoneWorkIds", async () => {
  const app = await openManual();
  await sync(app, { bots: [local, bot("other", { name: "另一个" })], works: [] });
  await app.waitUntil(() => app.storage().workSeen?.includes("other") === true);

  await sync(app, { bots: [local, bot("other", { name: "另一个" })], works: [work("local-done", "done", "other")] });
  await app.waitFor(total("unseen", 1));
  await app.press(trigger);
  await app.waitFor(clearAll);
  await app.press(clearAll);
  await app.waitFor(clearAll, { state: "gone" });
  await app.waitFor(total("unseen", 0));
  await app.waitUntil(() => app.storage().workSeen?.includes("local-done") === true);
  expect(app.shows(`${done("other")} >> text:1`)).toBe(true);
});
