import { expect, open, test } from "nsh/test";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Bot, Snapshot, Work, WorkPhase } from "../../../packages/agent/src/protocol";

const viewport = { width: 400, height: 780, platform: "linux" } as const;
const trigger = "id:sidebar-work-overview";
const overview = "id:work-overview";
const row = (botId: string) => `id:work-overview-bot-${botId}`;
const count = (botId: string, value: number) => `${row(botId)} >> text:${value}`;

function work(id: string, phase: WorkPhase, ownerBotId = "xiaocai"): Work {
  return {
    id, ownerBotId, threadId: `dm:${ownerBotId}`, title: id, goal: "合成事项", criteria: [], scope: "",
    state: ["done", "failed", "cancelled"].includes(phase) ? "ended" : "open", phase, revision: 1,
    artifactIds: [], progress: "", createdAt: 1, updatedAt: 1, reviewAttempts: 0, sourceMessageIds: [], cwd: "/tmp",
  };
}

function bot(id: string, fields: Partial<Bot> = {}): Bot {
  return {
    id, threadId: `dm:${id}`, name: id, shape: "jelly", color: "#14B3A0", instructions: "",
    modelConfigId: "default", folders: [], workspace: "/tmp", ...fields,
  };
}

test("running overview counts current work by owner through quick updates", async () => {
  const app = await open("../FixtureApp.tsx", viewport);
  const update = (item: Work) => app.host.send("agent", { type: "work.updated", work: item });
  await app.waitFor("id:bot-xiaocai");
  await app.press(trigger);
  await app.waitFor(count("xiaocai", 1));
  for (const phase of ["queued", "waiting", "review", "done", "failed", "cancelled"] as const) {
    await update(work(phase, phase));
  }
  await update(work("unlisted", "running", "no-visible-owner"));
  await update(work("second", "running"));
  await update(work("other", "running", "other"));
  await app.waitFor(`${overview} >> text:2 个 Bot`);
  await app.waitFor(count("xiaocai", 2));
  await app.waitFor(count("other", 1));
  expect(app.texts().slice(-6)).toEqual(["另一个 Bot", "1", "件", "小菜", "2", "件"]);

  await update(work("second", "waiting"));
  await update(work("second", "running"));
  await update(work("second", "review"));
  await app.waitFor(count("xiaocai", 1));
  expect(app.texts().slice(-6)).toEqual(["另一个 Bot", "1", "件", "小菜", "1", "件"]);
  await update(work("w1", "done"));
  await app.waitFor(row("xiaocai"), { state: "gone" });
  await update(work("other", "cancelled", "other"));
  await app.waitFor(`${overview} >> text:暂无正在执行的事项`);
  await app.press(trigger);
  await app.waitFor(overview, { state: "gone" });
});

test("running overview waits for current snapshots and omits stale peer counts", async () => {
  const app = await open("../FixtureApp.tsx", { ...viewport, host: { params: { manualSync: true } } });
  const local = bot("xiaocai", { homeHostId: "local" });
  const remote = bot("peer", { homeHostId: "remote", ownershipStatus: "remote_online", hidden: true });
  const peer = { hostId: "remote", label: "便携电脑", self: false, online: true, transport: "relay", platform: "linux", lastSeenAt: 0, botCount: 1 } as const;
  const snapshot = {
    ...emptySnapshot(), localHost: { hostId: "local", label: "本机", platform: "linux" },
    account: { loggedIn: true, connected: true },
    bots: [local, remote], works: [work("peer-work", "running", "peer"), work("local-work", "running")],
  } satisfies Snapshot;
  const setSnapshot = (fields: Partial<Snapshot>) => app.host.send("agent", { type: "snapshot", snapshot: { ...snapshot, ...fields } });
  await app.waitFor("id:bot-xiaocai");
  await app.press(trigger);
  await setSnapshot({ hosts: [peer] });
  await app.waitFor(count("peer", 1));
  expect(app.shows(`${row("peer")} >> text:便携电脑`)).toBe(true);

  await setSnapshot({ hosts: [{ ...peer, online: false }], bots: [local, { ...remote, ownershipStatus: "remote_offline" }] });
  await app.waitFor(`${overview} >> text:部分 Bot 状态暂不可用`);
  expect(app.shows(row("peer"))).toBe(false);
  expect(app.shows(count("xiaocai", 1))).toBe(true);
  await setSnapshot({ hosts: [{ ...peer, snapshotPending: true }], works: [snapshot.works[0]!] });
  await app.waitFor(row("xiaocai"), { state: "gone" });
  expect(app.shows(row("peer"))).toBe(false);
  expect(app.shows(`${overview} >> text:暂无正在执行的事项`)).toBe(false);

  await app.host.send("fatal");
  await app.waitFor(`${overview} >> text:暂无法读取运行状态`);
  await app.host.send("agent", { type: "ready", version: 2, storage: "fixture" });
  await app.waitFor("id:feedback-error", { state: "gone" });
  expect(app.shows(`${overview} >> text:暂无法读取运行状态`)).toBe(true);
  await setSnapshot({ hosts: [peer], works: [] });
  await app.waitFor(`${overview} >> text:暂无正在执行的事项`);
});
