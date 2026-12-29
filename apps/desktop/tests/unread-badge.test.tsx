import { expect, open, test } from "nsh/test";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Bot, Message, Snapshot } from "../../../packages/agent/src/protocol";
import {
  resolveUnreadBadge,
  resolveUnreadBadgeColor,
  UNREAD_BADGE_BG,
  UNREAD_BADGE_COLORS,
  unreadBadgeAccessibilityLabel,
} from "../ui/components/UnreadBadge";

const makeBot = (id: string, name: string, fields: Partial<Bot> = {}): Bot => ({
  id,
  name,
  threadId: `dm:${id}`,
  color: "#E04A58",
  shape: "jelly",
  instructions: "",
  modelConfigId: "default",
  workspace: "",
  folders: [],
  ...fields,
});

// Tiny valid 1x1 PNG data URI for custom local avatar test coverage.
const SAMPLE_AVATAR_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

test("resolveUnreadBadge models WeChat circle, capsule, 99+, muted dot, and hidden states", () => {
  expect(UNREAD_BADGE_BG).toBe("#FA5151");
  expect(resolveUnreadBadge(0)).toEqual({ kind: "none" });
  expect(resolveUnreadBadge(-5)).toEqual({ kind: "none" });
  expect(resolveUnreadBadge(Number.NaN)).toEqual({ kind: "none" });
  expect(resolveUnreadBadge(0, true)).toEqual({ kind: "none" });

  // 1-9 render as a circle (pill: false).
  expect(resolveUnreadBadge(1)).toEqual({ kind: "count", label: "1", pill: false });
  expect(resolveUnreadBadge(9)).toEqual({ kind: "count", label: "9", pill: false });

  // 10-99 render as a capsule (pill: true).
  expect(resolveUnreadBadge(10)).toEqual({ kind: "count", label: "10", pill: true });
  expect(resolveUnreadBadge(42)).toEqual({ kind: "count", label: "42", pill: true });
  expect(resolveUnreadBadge(99)).toEqual({ kind: "count", label: "99", pill: true });

  // >99 caps at 99+ capsule.
  expect(resolveUnreadBadge(100)).toEqual({ kind: "count", label: "99+", pill: true });
  expect(resolveUnreadBadge(999)).toEqual({ kind: "count", label: "99+", pill: true });

  // Muted bots with any positive unread count render an unnumbered quiet gray dot.
  expect(resolveUnreadBadge(1, true)).toEqual({ kind: "dot" });
  expect(resolveUnreadBadge(12, true)).toEqual({ kind: "dot" });
  expect(resolveUnreadBadge(150, true)).toEqual({ kind: "dot" });

  expect(resolveUnreadBadgeColor({ kind: "count", label: "3", pill: false }, "light")).toBe(UNREAD_BADGE_COLORS.light.active);
  expect(resolveUnreadBadgeColor({ kind: "count", label: "3", pill: false }, "dark")).toBe(UNREAD_BADGE_COLORS.dark.active);
  expect(resolveUnreadBadgeColor({ kind: "dot" }, "light")).toBe("#9E9E9A");
  expect(resolveUnreadBadgeColor({ kind: "dot" }, "dark")).toBe("#6E717A");

  expect(unreadBadgeAccessibilityLabel({ kind: "none" })).toBeUndefined();
  expect(unreadBadgeAccessibilityLabel({ kind: "dot" })).toBe("未读（免打扰）");
  expect(unreadBadgeAccessibilityLabel({ kind: "count", label: "3", pill: false })).toBe("3 条未读");
  expect(unreadBadgeAccessibilityLabel({ kind: "count", label: "99+", pill: true })).toBe("超过 99 条未读");
});

test("sidebar renders WeChat numeric badges (1, 12, 99+), muted red dot, pinned & custom avatar badges, and clears on read", async () => {
  const app = await open("../FixtureApp.tsx", {
    platform: "linux",
    width: 1280,
    height: 800,
    host: { params: { manualSync: true } },
    storage: {
      preferences: JSON.stringify({ mutedNotificationBotIds: ["muted-bot"] }),
    },
  });
  await app.waitFor("id:bot-xiaocai");

  const bots: Bot[] = [
    makeBot("active-pin", "当前置顶", { pinned: true, pinnedAt: 1, readAt: 100, lastReplyAt: 100 }),
    makeBot("pin-one", "置顶一条", { pinned: true, pinnedAt: 2, readAt: 100, lastReplyAt: 200, unreadCount: 1 }),
    makeBot("list-twelve", "两位数助手", { createdAt: 30, readAt: 100, lastReplyAt: 300, unreadCount: 12, avatarImage: SAMPLE_AVATAR_PNG }),
    makeBot("list-overflow", "爆表助手", { createdAt: 20, readAt: 100, lastReplyAt: 400, unreadCount: 128 }),
    makeBot("muted-bot", "免打扰助手", { createdAt: 10, readAt: 100, lastReplyAt: 500, unreadCount: 18 }),
    makeBot("legacy-bot", "旧版统计", { createdAt: 5, readAt: 100, lastReplyAt: 603 }),
  ];

  const messages: Message[] = [
    { id: "leg-1", threadId: "dm:legacy-bot", author: { kind: "bot", id: "legacy-bot" }, kind: "text", text: "第一条", createdAt: 601, requestId: "leg-1" },
    { id: "leg-2", threadId: "dm:legacy-bot", author: { kind: "bot", id: "legacy-bot" }, kind: "text", text: "第二条", createdAt: 602, requestId: "leg-2" },
    { id: "leg-3", threadId: "dm:legacy-bot", author: { kind: "bot", id: "legacy-bot" }, kind: "text", text: "第三条", createdAt: 603, requestId: "leg-3" },
  ];

  const snap: Snapshot = { ...emptySnapshot(), bots, messages };
  await app.host.send("agent", { type: "snapshot", snapshot: snap });

  await app.waitFor("id:unread-pin-one >> text:1");
  await app.waitFor("id:unread-list-twelve >> text:12");
  await app.waitFor("id:unread-list-overflow >> text:99+");
  await app.waitFor("id:unread-legacy-bot >> text:3");
  await app.waitFor("id:unread-muted-bot");
  // Muted bot displays a red dot without numeric text.
  expect(app.shows("id:unread-muted-bot >> text:18")).toBe(false);
  expect(app.shows("label:未读（免打扰）")).toBe(true);
  // Active read bot shows no unread badge.
  expect(app.shows("id:unread-active-pin")).toBe(false);

  // Unmuting reveals the numeric badge "18" immediately.
  await app.rightClick("id:bot-muted-bot");
  await app.chooseMenuItem("取消消息免打扰");
  await app.waitFor("id:unread-muted-bot >> text:18");

  // Re-muting switches back to unnumbered red dot.
  await app.rightClick("id:bot-muted-bot");
  await app.chooseMenuItem("消息免打扰");
  await app.waitUntil(() => !app.shows("id:unread-muted-bot >> text:18"));
  expect(app.shows("id:unread-muted-bot")).toBe(true);

  // Opening a bot marks it read and clears the badge.
  await app.press("id:bot-list-twelve");
  await app.waitUntil(() => !app.shows("id:unread-list-twelve"));

  // Marking a read bot manually unread displays a "1" badge (WeChat style).
  await app.rightClick("id:bot-active-pin");
  await app.chooseMenuItem("标为未读");
  await app.waitFor("id:unread-active-pin >> text:1");
});

test("staying on active Bot accumulates unread count on new replies and clears on click, typing/send, scroll, or sidebar open with bot.read sync", async () => {
  const app = await open("../FixtureApp.tsx", {
    platform: "linux",
    width: 1280,
    height: 800,
    host: { params: { manualSync: true } },
  });
  await app.waitFor("id:bot-xiaocai");

  const readCommands = () =>
    (JSON.parse(app.storage().commands ?? "[]") as { type: string; botId?: string; readAt?: number; markedUnread?: boolean }[])
      .filter((c) => c.type === "bot.read");

  // Seed enough history on active-bot so chat-scroll is scrollable.
  const seedMessages: Message[] = Array.from({ length: 24 }, (_, idx) => ({
    id: `seed-${idx}`,
    threadId: "dm:active-bot",
    author: idx % 2 === 0 ? { kind: "person" as const, id: "me" } : { kind: "bot" as const, id: "active-bot" },
    kind: "text",
    text: `历史消息行 ${idx + 1} 用于撑满当前对话区域方便验证滚动清零未读红点逻辑`,
    createdAt: 100 + idx,
    requestId: `seed-${idx}`,
  }));
  const initialLastReply = 123;
  const activeBot = makeBot("active-bot", "当前助手", { pinned: true, pinnedAt: 1, readAt: initialLastReply, lastReplyAt: initialLastReply });
  const peerBot = makeBot("peer-bot", "未读助手", { createdAt: 10, readAt: 100, lastReplyAt: 200, unreadCount: 3 });

  await app.host.send("agent", {
    type: "snapshot",
    snapshot: { ...emptySnapshot(), bots: [activeBot, peerBot], messages: seedMessages },
  });
  await app.waitFor("id:bot-active-bot");
  await app.waitFor("id:unread-peer-bot >> text:3");
  expect(app.shows("id:unread-active-bot")).toBe(false);
  expect(readCommands()).toHaveLength(0);

  // Rule 1: Staying on active-bot while it sends 2 new replies accumulates 1 -> 2 without sending bot.read.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:active-bot",
    typing: false,
    lastReplyAt: 300,
    unreadCount: 1,
    messages: [{ id: "r1", threadId: "dm:active-bot", author: { kind: "bot", id: "active-bot" }, kind: "text", text: "实时回复一", createdAt: 300, requestId: "r1" }],
  });
  await app.waitFor("text:实时回复一");
  await app.waitFor("id:unread-active-bot >> text:1");
  expect(readCommands()).toHaveLength(0);

  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:active-bot",
    typing: false,
    lastReplyAt: 400,
    unreadCount: 2,
    messages: [{ id: "r2", threadId: "dm:active-bot", author: { kind: "bot", id: "active-bot" }, kind: "text", text: "实时回复二", createdAt: 400, requestId: "r2" }],
  });
  await app.waitFor("text:实时回复二");
  await app.waitFor("id:unread-active-bot >> text:2");
  expect(readCommands()).toHaveLength(0);

  // Rule 2a: Clicking the chat area immediately clears unread and syncs bot.read.
  await app.press("id:chat-scroll");
  await app.waitUntil(() => !app.shows("id:unread-active-bot"));
  expect(readCommands().at(-1)).toMatchObject({ type: "bot.read", botId: "active-bot", readAt: 400, markedUnread: false });

  // Simulate owner echoing readAt: 400 back via snapshot, then sending a new reply (r3) -> unread becomes 1 again.
  await app.host.send("agent", {
    type: "snapshot",
    snapshot: {
      ...emptySnapshot(),
      bots: [{ ...activeBot, readAt: 400, lastReplyAt: 400 }, peerBot],
      messages: [
        ...seedMessages,
        { id: "r1", threadId: "dm:active-bot", author: { kind: "bot", id: "active-bot" }, kind: "text", text: "实时回复一", createdAt: 300, requestId: "r1" },
        { id: "r2", threadId: "dm:active-bot", author: { kind: "bot", id: "active-bot" }, kind: "text", text: "实时回复二", createdAt: 400, requestId: "r2" },
      ],
    },
  });
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:active-bot",
    typing: false,
    lastReplyAt: 500,
    unreadCount: 1,
    messages: [{ id: "r3", threadId: "dm:active-bot", author: { kind: "bot", id: "active-bot" }, kind: "text", text: "实时回复三", createdAt: 500, requestId: "r3" }],
  });
  await app.waitFor("text:实时回复三");
  await app.waitFor("id:unread-active-bot >> text:1");

  // Rule 2b: Scrolling chat history clears unread and syncs bot.read.
  await app.scroll("id:chat-scroll", -160);
  await app.waitUntil(() => !app.shows("id:unread-active-bot"));
  expect(readCommands().at(-1)).toMatchObject({ type: "bot.read", botId: "active-bot", readAt: 500, markedUnread: false });

  // Rule 2c: Another reply arrives -> typing in composer clears unread and syncs bot.read.
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:active-bot",
    typing: false,
    lastReplyAt: 600,
    unreadCount: 1,
    messages: [{ id: "r4", threadId: "dm:active-bot", author: { kind: "bot", id: "active-bot" }, kind: "text", text: "实时回复四", createdAt: 600, requestId: "r4" }],
  });
  await app.waitFor("text:实时回复四");
  await app.waitFor("id:unread-active-bot >> text:1");

  await app.type("id:composer-input", "收到");
  await app.waitUntil(() => !app.shows("id:unread-active-bot"));
  expect(readCommands().at(-1)).toMatchObject({ type: "bot.read", botId: "active-bot", readAt: 600, markedUnread: false });

  // Rule 3: Clicking an unread Bot from sidebar clears its badge immediately, then new replies while staying in it accumulate again.
  await app.press("id:bot-peer-bot");
  await app.waitUntil(() => !app.shows("id:unread-peer-bot"));
  expect(readCommands().at(-1)).toMatchObject({ type: "bot.read", botId: "peer-bot", readAt: 200, markedUnread: false });

  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:peer-bot",
    typing: false,
    lastReplyAt: 700,
    unreadCount: 1,
    messages: [{ id: "p1", threadId: "dm:peer-bot", author: { kind: "bot", id: "peer-bot" }, kind: "text", text: "切入后新回复", createdAt: 700, requestId: "p1" }],
  });
  await app.waitFor("text:切入后新回复");
  await app.waitFor("id:unread-peer-bot >> text:1");
});
