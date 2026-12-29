import { expect, open, test } from "nsh/test";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Attention, Bot, Snapshot, Work } from "../../../packages/agent/src/protocol";
import {
  resolveWorkBadge,
  resolveWorkBadgeColor,
  WORK_BADGE_COLORS,
  workBadgeAccessibilityLabel,
} from "../ui/components/WorkBadge";
import { computeBotWorkBadges } from "../ui/state/work-badge";

const makeBot = (id: string, name: string, fields: Partial<Bot> = {}): Bot => ({
  id,
  name,
  threadId: `dm:${id}`,
  color: "#13C16F",
  shape: "jelly",
  instructions: "",
  modelConfigId: "default",
  workspace: "",
  folders: [],
  ...fields,
});

const makeWork = (id: string, ownerBotId: string, fields: Partial<Work> = {}): Work => ({
  id,
  ownerBotId,
  threadId: `dm:${ownerBotId}`,
  title: `事项 ${id}`,
  goal: `目标 ${id}`,
  criteria: ["完成"],
  scope: "当前目录",
  state: "open",
  phase: "running",
  revision: 1,
  artifactIds: [],
  progress: "推进中",
  createdAt: 100,
  updatedAt: 100,
  reviewAttempts: 0,
  sourceMessageIds: [],
  cwd: "/tmp/work",
  ...fields,
});

const makeAttention = (id: string, botId: string, workId?: string, fields: Partial<Attention> = {}): Attention => ({
  id,
  botId,
  threadId: `dm:${botId}`,
  ...(workId ? { workId } : {}),
  kind: "approval",
  question: "请确认是否继续",
  options: ["批准", "拒绝"],
  state: "open",
  createdAt: 100,
  ...fields,
});

test("resolveWorkBadge models hidden 0, 1-9 single digits, 9+ cap, tone colors, muted softening, and accessibility labels", () => {
  expect(resolveWorkBadge(0)).toEqual({ kind: "none" });
  expect(resolveWorkBadge(-3)).toEqual({ kind: "none" });
  expect(resolveWorkBadge(Number.NaN)).toEqual({ kind: "none" });
  expect(resolveWorkBadge(0, "attention")).toEqual({ kind: "none" });

  expect(resolveWorkBadge(1)).toEqual({ kind: "count", count: 1, label: "1", cap: false, tone: "running" });
  expect(resolveWorkBadge(9)).toEqual({ kind: "count", count: 9, label: "9", cap: false, tone: "running" });
  expect(resolveWorkBadge(10)).toEqual({ kind: "count", count: 10, label: "9+", cap: true, tone: "running" });
  expect(resolveWorkBadge(24, "attention")).toEqual({ kind: "count", count: 24, label: "9+", cap: true, tone: "attention" });

  // Light and dark palettes: muted softens green running badge, but never weakens amber attention badge.
  expect(resolveWorkBadgeColor("running", false, "light")).toBe(WORK_BADGE_COLORS.light.running);
  expect(resolveWorkBadgeColor("running", true, "light")).toBe(WORK_BADGE_COLORS.light.runningMuted);
  expect(resolveWorkBadgeColor("attention", false, "light")).toBe(WORK_BADGE_COLORS.light.attention);
  expect(resolveWorkBadgeColor("attention", true, "light")).toBe(WORK_BADGE_COLORS.light.attention);

  expect(resolveWorkBadgeColor("running", false, "dark")).toBe(WORK_BADGE_COLORS.dark.running);
  expect(resolveWorkBadgeColor("running", true, "dark")).toBe(WORK_BADGE_COLORS.dark.runningMuted);
  expect(resolveWorkBadgeColor("attention", false, "dark")).toBe(WORK_BADGE_COLORS.dark.attention);
  expect(resolveWorkBadgeColor("attention", true, "dark")).toBe(WORK_BADGE_COLORS.dark.attention);

  expect(workBadgeAccessibilityLabel({ kind: "none" })).toBeUndefined();
  expect(workBadgeAccessibilityLabel(resolveWorkBadge(2, "running"))).toBe("2 件进行中事项");
  expect(workBadgeAccessibilityLabel(resolveWorkBadge(12, "running"))).toBe("超过 9 件进行中事项");
  expect(workBadgeAccessibilityLabel(resolveWorkBadge(3, "attention"))).toBe("3 件进行中事项（有待审批或受阻）");
  expect(workBadgeAccessibilityLabel(resolveWorkBadge(11, "attention"))).toBe("超过 9 件进行中事项（有待审批或受阻）");
});

test("computeBotWorkBadges deduplicates running+attention, ignores review/ended, falls back for peer/guest, and hides when offline", () => {
  const localBot = makeBot("local", "本地助手", { homeHostId: "host-local" });
  const waitingBot = makeBot("waiting", "审批助手", { homeHostId: "host-local" });
  const overflowBot = makeBot("overflow", "高并发助手", { homeHostId: "host-local" });
  const idleBot = makeBot("idle", "空闲助手", { homeHostId: "host-local" });
  const peerBot = makeBot("peer", "远端助手", { homeHostId: "host-remote", ownershipStatus: "remote_online", runningWorkCount: 4 });
  const guestBot = makeBot("guest", "共享助手", {
    homeHostId: "share:g1",
    ownershipStatus: "remote_online",
    runningWorkCount: 12,
    share: { role: "guest", grantId: "g1", ownerAccountId: "u2", ownerName: "林夏", hostLabel: "林夏电脑" },
  });
  const offlineBot = makeBot("offline", "离线助手", { homeHostId: "host-offline", ownershipStatus: "remote_offline", runningWorkCount: 3 });

  const works: Work[] = [
    // Local bot: 2 running + 1 internal review (ignored) + 1 ended (ignored) + 1 plain queued (ignored).
    makeWork("w-run-1", "local", { phase: "running" }),
    makeWork("w-run-2", "local", { phase: "running" }),
    makeWork("w-review", "local", { phase: "review" }),
    makeWork("w-ended", "local", { state: "ended", phase: "done", outcome: "done" }),
    makeWork("w-queued", "local", { phase: "queued" }),
    // Waiting bot: 1 running work with open approval (deduplicated to 1) + 1 waiting work = total 2, attention tone.
    makeWork("w-att-1", "waiting", { phase: "running" }),
    makeWork("w-att-2", "waiting", { phase: "waiting" }),
    // Overflow bot: 11 running works -> 9+.
    ...Array.from({ length: 11 }, (_, i) => makeWork(`w-ov-${i}`, "overflow", { phase: "running" })),
  ];

  const attentions: Attention[] = [
    makeAttention("a-1", "waiting", "w-att-1"),
    // Resolved attention does not flip localBot to orange.
    makeAttention("a-resolved", "local", "w-run-1", { state: "resolved" }),
    // Chat-only attention without workId does not create a work count on idleBot.
    makeAttention("a-chat", "idle"),
  ];

  const badges = computeBotWorkBadges({
    available: true,
    bots: [localBot, waitingBot, overflowBot, idleBot, peerBot, guestBot, offlineBot],
    works,
    attentions,
    localHostId: "host-local",
    unavailableHostIds: new Set(["host-offline"]),
    accountOffline: false,
  });

  expect(badges.get("local")).toEqual({ kind: "count", count: 2, label: "2", cap: false, tone: "running" });
  expect(badges.get("waiting")).toEqual({ kind: "count", count: 2, label: "2", cap: false, tone: "attention" });
  expect(badges.get("overflow")).toEqual({ kind: "count", count: 11, label: "9+", cap: true, tone: "running" });
  expect(badges.get("idle")).toBeUndefined();
  expect(badges.get("peer")).toEqual({ kind: "count", count: 4, label: "4", cap: false, tone: "running" });
  expect(badges.get("guest")).toEqual({ kind: "count", count: 12, label: "9+", cap: true, tone: "running" });
  expect(badges.get("offline")).toBeUndefined();

  // Disconnected snapshot hides every badge so stale counts never mislead.
  expect(
    computeBotWorkBadges({
      available: false,
      bots: [localBot, peerBot],
      works,
      attentions,
      localHostId: "host-local",
      unavailableHostIds: new Set(),
      accountOffline: false,
    }).size,
  ).toBe(0);

  // Account offline hides peer/guest badges while keeping local work badges intact.
  const offlineAccountBadges = computeBotWorkBadges({
    available: true,
    bots: [localBot, peerBot, guestBot],
    works,
    attentions,
    localHostId: "host-local",
    unavailableHostIds: new Set(),
    accountOffline: true,
  });
  expect(offlineAccountBadges.get("local")).toEqual({ kind: "count", count: 2, label: "2", cap: false, tone: "running" });
  expect(offlineAccountBadges.get("peer")).toBeUndefined();
  expect(offlineAccountBadges.get("guest")).toBeUndefined();
});

test("sidebar renders dual avatar badges (running, running+unread, 9+, attention orange, muted, peer fallback) and updates reactively", async () => {
  const app = await open("../FixtureApp.tsx", {
    platform: "linux",
    width: 1280,
    height: 800,
    host: { params: { manualSync: true } },
    storage: {
      preferences: JSON.stringify({ mutedNotificationBotIds: ["muted-dual"] }),
    },
  });
  await app.waitFor("id:bot-xiaocai");

  const bots: Bot[] = [
    makeBot("pin-running", "置顶执行", { pinned: true, pinnedAt: 1, homeHostId: "host-local", readAt: 100, lastReplyAt: 100 }),
    makeBot("pin-dual", "置顶双标", { pinned: true, pinnedAt: 2, homeHostId: "host-local", readAt: 100, lastReplyAt: 200, unreadCount: 3 }),
    makeBot("list-blocked", "待批助手", { createdAt: 40, homeHostId: "host-local", readAt: 100, lastReplyAt: 100 }),
    makeBot("list-cap", "双上限助手", { createdAt: 30, homeHostId: "host-local", readAt: 100, lastReplyAt: 300, unreadCount: 120 }),
    makeBot("muted-dual", "静音双标", { createdAt: 20, homeHostId: "host-local", readAt: 100, lastReplyAt: 400, unreadCount: 7 }),
    makeBot("peer-bot", "远端节点", { createdAt: 10, homeHostId: "host-remote", ownershipStatus: "remote_online", runningWorkCount: 2 }),
    makeBot("zero-bot", "空闲助手", { createdAt: 5, homeHostId: "host-local", readAt: 100, lastReplyAt: 100 }),
  ];

  const works: Work[] = [
    makeWork("w-pr-1", "pin-running", { phase: "running" }),
    makeWork("w-pr-2", "pin-running", { phase: "running" }),
    makeWork("w-pd-1", "pin-dual", { phase: "running" }),
    makeWork("w-blk-1", "list-blocked", { phase: "waiting" }),
    makeWork("w-blk-2", "list-blocked", { phase: "running" }),
    ...Array.from({ length: 10 }, (_, i) => makeWork(`w-cap-${i}`, "list-cap", { phase: "running" })),
    makeWork("w-mut-1", "muted-dual", { phase: "running" }),
    makeWork("w-mut-2", "muted-dual", { phase: "running" }),
  ];

  const attentions: Attention[] = [
    makeAttention("att-blk", "list-blocked", "w-blk-1"),
  ];

  const snap: Snapshot = {
    ...emptySnapshot(),
    localHost: { hostId: "host-local", label: "本机", platform: "linux" },
    hosts: [
      { hostId: "host-local", label: "本机", platform: "linux", self: true, online: true, transport: "local", lastSeenAt: 100, botCount: 6 },
      { hostId: "host-remote", label: "实验室电脑", platform: "linux", self: false, online: true, transport: "relay", lastSeenAt: 100, botCount: 1 },
    ],
    bots,
    works,
    attentions,
  };
  await app.host.send("agent", { type: "snapshot", snapshot: snap });

  // Running only on pinned bot; 0 works hides badge on zero-bot.
  await app.waitFor("id:work-badge-pin-running >> text:2");
  expect(app.shows("id:unread-pin-running")).toBe(false);
  expect(app.shows("id:work-badge-zero-bot")).toBe(false);

  // Dual badges coexist on both pinned (1 + 3) and list (9+ + 99+).
  await app.waitFor("id:work-badge-pin-dual >> text:1");
  await app.waitFor("id:unread-pin-dual >> text:3");
  await app.waitFor("id:work-badge-list-cap >> text:9+");
  await app.waitFor("id:unread-list-cap >> text:99+");

  // Blocked / waiting bot counts both works and marks attention tone in accessibility label.
  await app.waitFor("id:work-badge-list-blocked >> text:2");
  expect(app.shows("label:2 件进行中事项（有待审批或受阻）")).toBe(true);

  // Muted bot keeps its left running count while collapsing unread to a quiet dot.
  await app.waitFor("id:work-badge-muted-dual >> text:2");
  await app.waitFor("id:unread-muted-dual");
  expect(app.shows("id:unread-muted-dual >> text:7")).toBe(false);

  // Peer remote bot renders green fallback count from runningWorkCount and updates when snapshot changes.
  await app.waitFor("id:work-badge-peer-bot >> text:2");
  await app.host.send("agent", {
    type: "snapshot",
    snapshot: {
      ...snap,
      bots: bots.map((b) => (b.id === "peer-bot" ? { ...b, runningWorkCount: 5 } : b)),
    },
  });
  await app.waitFor("id:work-badge-peer-bot >> text:5");

  // Completing a work updates the badge live (2 -> 1 -> hidden).
  await app.host.send("agent", {
    type: "work.updated",
    work: { ...works[0]!, state: "ended", phase: "done", outcome: "done", revision: 2, updatedAt: 200 },
  });
  await app.waitFor("id:work-badge-pin-running >> text:1");
  await app.host.send("agent", {
    type: "work.updated",
    work: { ...works[1]!, state: "ended", phase: "done", outcome: "done", revision: 2, updatedAt: 201 },
  });
  await app.waitUntil(() => !app.shows("id:work-badge-pin-running"));

  // Opening an attention on a running work flips tone to attention; resolving flips it back.
  await app.host.send("agent", {
    type: "attention.opened",
    attention: makeAttention("att-pd", "pin-dual", "w-pd-1"),
  });
  await app.waitFor("label:1 件进行中事项（有待审批或受阻）");
  await app.host.send("agent", { type: "attention.resolved", attentionId: "att-pd" });
  await app.waitFor("label:1 件进行中事项");
});
