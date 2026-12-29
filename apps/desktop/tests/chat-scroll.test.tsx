import { expect, open, test } from "nsh/test";
import { previewImageKey } from "../../../packages/agent/src/protocol";
import { createChatScrollController, type ChatScrollMetrics } from "../ui/features/chat/chat-scroll";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

function metrics(offsetY: number, contentHeight: number, viewportHeight = 600, viewportWidth = 900): ChatScrollMetrics {
  return { offsetY, viewportWidth, viewportHeight, contentHeight };
}

test("keeps following bottom through staged reflows and repeated stale onScroll events after bot switch", () => {
  const ctrl = createChatScrollController();

  expect(ctrl.onThreadChange()).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onContentLayout(2000)).toBe(true);

  // Stale onScroll arrives at same geometry twice before the native scroll view lands at the bottom.
  expect(ctrl.onScroll(metrics(0, 2000))).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onScroll(metrics(0, 2000))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);

  // Content grows again (e.g. tables/images finishing layout) before landing at the previous bottom.
  expect(ctrl.onContentLayout(3200)).toBe(true);
  expect(ctrl.onScroll(metrics(1400, 3200))).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onScroll(metrics(1400, 3200))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);

  // Another image settles and grows the content further, then the scroll view finally reaches bottom.
  expect(ctrl.onContentLayout(4000)).toBe(true);
  expect(ctrl.onScroll(metrics(2600, 4000))).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onScroll(metrics(3400, 4000))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);
});

test("ignores decreasing stale offsets while settling after switching from a scrolled-up bot, then restores upward detection after landing", () => {
  const ctrl = createChatScrollController();

  // Start settled at bottom of old bot, then user scrolls up.
  expect(ctrl.onScroll(metrics(2400, 3000))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onScroll(metrics(1800, 3000))).toEqual({ scrollToEnd: false, followBottom: false, showJumpToBottom: true });

  // Switch to a new long-history bot.
  expect(ctrl.onThreadChange()).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onContentLayout(3600)).toBe(true);

  // Stale offsets from previous scroll position or clamping (even decreasing) must not disable followBottom while settling.
  expect(ctrl.onScroll(metrics(1800, 3600))).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onScroll(metrics(900, 3600))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onScroll(metrics(0, 3600))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);

  // Once landed at bottom (within BOTTOM_EPSILON), settling ends and subsequent upward scroll is detected.
  expect(ctrl.onScroll(metrics(2999, 3600))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onScroll(metrics(2959, 3600))).toEqual({ scrollToEnd: false, followBottom: false, showJumpToBottom: true });
  expect(ctrl.isFollowingBottom()).toBe(false);
});

test("clicking jump-to-bottom stays pinned through stale onScroll events until settled", () => {
  const ctrl = createChatScrollController();

  // Settle at bottom, then scroll up.
  ctrl.onScroll(metrics(2400, 3000));
  expect(ctrl.onScroll(metrics(1200, 3000))).toEqual({ scrollToEnd: false, followBottom: false, showJumpToBottom: true });

  // User presses jump-to-bottom.
  expect(ctrl.onJumpToBottom()).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });

  // Stale scroll events from the previous offset must not snap back to scrolled-up state.
  expect(ctrl.onScroll(metrics(1200, 3000))).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.onScroll(metrics(1150, 3000))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);

  // Reaches bottom and settles cleanly.
  expect(ctrl.onScroll(metrics(2400, 3000))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);
});

test("does not mistake content shrink-then-grow (e.g. ThinkingIndicator disappearing) for an upward user scroll", () => {
  const ctrl = createChatScrollController();

  // Settled at bottom with ThinkingIndicator visible (contentHeight = 2000, y = 1400).
  expect(ctrl.onContentLayout(2000)).toBe(true);
  expect(ctrl.onScroll(metrics(1400, 2000))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });

  // ThinkingIndicator disappears: content shrinks by 60px -> native clamps offsetY to 1340.
  expect(ctrl.onContentLayout(1940)).toBe(true);
  // Immediately followed by reply content expanding to 2100 before onScroll for 1940 finishes.
  expect(ctrl.onContentLayout(2100)).toBe(true);
  expect(ctrl.onScroll(metrics(1340, 2100))).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);

  // Scroll catches up to the new bottom.
  expect(ctrl.onScroll(metrics(1500, 2100))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);
});

test("viewport shrinking while following bottom triggers scrollToEnd and keeps following", () => {
  const ctrl = createChatScrollController();

  expect(ctrl.onViewportLayout(600)).toBe(false);
  expect(ctrl.onContentLayout(2000)).toBe(true);
  expect(ctrl.onScroll(metrics(1400, 2000, 600))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });

  // Composer grows or panel opens, shrinking viewport height from 600 to 520.
  expect(ctrl.onViewportLayout(520)).toBe(true);
  // Native reports old offsetY=1400 against new maxScrollY=1480.
  expect(ctrl.onScroll(metrics(1400, 2000, 520))).toEqual({ scrollToEnd: true, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);

  // Scroll lands at new bottom (1480).
  expect(ctrl.onScroll(metrics(1480, 2000, 520))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);
});

test("user drag upward and discrete wheel/keyboard scroll upward both disable followBottom and resist subsequent content growth", () => {
  // Case 1: drag upward (even while still settling).
  const dragCtrl = createChatScrollController();
  dragCtrl.onThreadChange();
  dragCtrl.onContentLayout(2400);
  dragCtrl.onDragStart();
  expect(dragCtrl.onScroll(metrics(1200, 2400))).toEqual({ scrollToEnd: false, followBottom: false, showJumpToBottom: true });
  dragCtrl.onScrollEnd();
  expect(dragCtrl.isFollowingBottom()).toBe(false);
  expect(dragCtrl.onContentLayout(2600)).toBe(false);
  expect(dragCtrl.onViewportLayout(540)).toBe(false);

  // Case 2: discrete wheel / keyboard scroll upward without onDragStart.
  const wheelCtrl = createChatScrollController();
  wheelCtrl.onContentLayout(2400);
  expect(wheelCtrl.onScroll(metrics(1800, 2400))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(wheelCtrl.onScroll(metrics(1760, 2400))).toEqual({ scrollToEnd: false, followBottom: false, showJumpToBottom: true });
  expect(wheelCtrl.isFollowingBottom()).toBe(false);
  expect(wheelCtrl.onContentLayout(2700)).toBe(false);
  expect(wheelCtrl.onScroll(metrics(1760, 2700))).toEqual({ scrollToEnd: false, followBottom: false, showJumpToBottom: true });
});

test("manually scrolling back to the bottom re-enables followBottom", () => {
  const ctrl = createChatScrollController();
  ctrl.onScroll(metrics(1800, 2400));
  expect(ctrl.onScroll(metrics(1200, 2400))).toEqual({ scrollToEnd: false, followBottom: false, showJumpToBottom: true });
  expect(ctrl.isFollowingBottom()).toBe(false);

  // Scroll manually back down to within BOTTOM_EPSILON.
  expect(ctrl.onScroll(metrics(1798, 2400))).toEqual({ scrollToEnd: false, followBottom: true, showJumpToBottom: false });
  expect(ctrl.isFollowingBottom()).toBe(true);
  expect(ctrl.onContentLayout(2600)).toBe(true);
});

test("loadMore start and prepend scroll keep followBottom disabled and preserve anchor offset", () => {
  const ctrl = createChatScrollController();
  ctrl.onScroll(metrics(1800, 2400));
  ctrl.onScroll(metrics(40, 2400));
  expect(ctrl.lastOffsetY()).toBe(40);

  ctrl.onLoadMoreStart();
  expect(ctrl.isFollowingBottom()).toBe(false);

  // Prepend inserts 1200px above, shifting targetY to 1240.
  ctrl.onPrependScroll(1240);
  expect(ctrl.lastOffsetY()).toBe(1240);
  expect(ctrl.isFollowingBottom()).toBe(false);
  expect(ctrl.onContentLayout(3600)).toBe(false);
  expect(ctrl.onScroll(metrics(1240, 3600))).toEqual({ scrollToEnd: false, followBottom: false, showJumpToBottom: true });
  expect(ctrl.isFollowingBottom()).toBe(false);
});

test("long-history chat pins to bottom on switch, stays anchored when scrolled up during deltas, and jumps back on click", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { longHistory: true } } });
  await app.waitFor("id:message-long-xiaocai-119");

  // Initial long-history thread lands at the bottom.
  expect(app.shows("id:chat-jump-to-bottom")).toBe(false);

  // Scrolling up reveals jump-to-bottom and stays anchored when new delta messages arrive.
  await app.scroll("id:chat-scroll", -1200);
  await app.waitFor("id:chat-jump-to-bottom");

  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [
      { id: "scroll-delta-1", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "新到达消息 1", createdAt: 9001, requestId: "scroll-delta-1" },
      { id: "scroll-delta-2", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "新到达消息 2", createdAt: 9002, requestId: "scroll-delta-2" },
      { id: "scroll-delta-3", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "新到达消息 3", createdAt: 9003, requestId: "scroll-delta-3" },
    ],
  });
  await app.waitFor("id:message-scroll-delta-3");
  expect(app.shows("id:chat-jump-to-bottom")).toBe(true);

  // Switching to another long-history bot pins to its bottom and hides jump-to-bottom.
  await app.press("id:bot-other");
  await app.waitFor("id:message-long-other-089");
  await app.waitFor("id:chat-jump-to-bottom", { state: "gone" });
  expect(app.shows("id:message-long-other-089")).toBe(true);

  // Scrolling up in other, then switching back to xiaocai pins xiaocai to bottom.
  await app.scroll("id:chat-scroll", -1200);
  await app.waitFor("id:chat-jump-to-bottom");
  await app.press("id:bot-xiaocai");
  await app.waitFor("id:message-scroll-delta-3");
  await app.waitFor("id:chat-jump-to-bottom", { state: "gone" });

  // Scrolling up again and pressing jump-to-bottom restores pinned-to-bottom state.
  await app.scroll("id:chat-scroll", -1200);
  await app.waitFor("id:chat-jump-to-bottom");
  await app.press("id:chat-jump-to-bottom");
  await app.waitFor("id:chat-jump-to-bottom", { state: "gone" });
});

const TALL_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAWgAAALQCAIAAAAy9n0HAAADCUlEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC+DeD1AAF/RkK+AAAAAElFTkSuQmCC";

function doneWork(id: string) {
  return {
    id,
    ownerBotId: "xiaocai",
    threadId: "dm:xiaocai",
    title: id,
    goal: id,
    criteria: [],
    scope: "当前目录",
    state: "ended" as const,
    phase: "done" as const,
    outcome: "done" as const,
    revision: 1,
    artifactIds: [],
    createdAt: 1,
    updatedAt: 1,
    reviewAttempts: 0,
    sourceMessageIds: [],
    cwd: "/tmp/deepbot-project",
  };
}

test("keeps reading position anchored when pending Markdown images above the viewport finish loading", async () => {
  const imageIndices = [1, 3, 5, 7, 9, 11, 13, 15];
  const inlineImages: Record<string, { pending: boolean; name: string }> = {};
  for (const idx of imageIndices) {
    const path = `/tmp/deepbot-project/async-above-${idx}.png`;
    inlineImages[await previewImageKey(path)] = { pending: true, name: `async-above-${idx}.png` };
  }
  const messages = Array.from({ length: 48 }, (_, i) => {
    const isBot = i % 2 === 1;
    if (i === 16) {
      return {
        id: `img-msg-${String(i).padStart(2, "0")}`,
        threadId: "dm:xiaocai",
        author: { kind: "bot" as const, id: "xiaocai" },
        kind: "result" as const,
        workId: "w-above-images",
        text: "上方结果信标消息 #16",
        createdAt: 1000 + i * 10,
        requestId: `img-req-${i}`,
      };
    }
    const text = imageIndices.includes(i)
      ? `上方图片消息 #${i}\n\n![图片 ${i}](/tmp/deepbot-project/async-above-${i}.png)\n\n说明 #${i}`
      : `普通消息 #${String(i).padStart(2, "0")}：用于检查异步图片加载时阅读位置不跳动。`;
    return {
      id: `img-msg-${String(i).padStart(2, "0")}`,
      threadId: "dm:xiaocai",
      author: isBot ? { kind: "bot" as const, id: "xiaocai" } : { kind: "person" as const, id: "me" },
      kind: "text" as const,
      text,
      createdAt: 1000 + i * 10,
      requestId: `img-req-${i}`,
    };
  });

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    storage: { workSeen: JSON.stringify({ xiaocai: { seen: [] } }) },
    host: {
      params: {
        previewImage: TALL_PNG_DATA_URL,
        works: [doneWork("w-above-images")],
        messages,
        inlineImages,
      },
    },
  });
  await app.waitFor("id:message-img-msg-47");
  await app.waitFor("id:message-img-msg-01 >> id:markdown-image-loading");

  // Scroll up moderately so we are reading around #28-#38 while #16 stays well above the viewport.
  await app.scroll("id:chat-scroll", -600);
  await app.waitFor("id:chat-jump-to-bottom");
  await app.wait(120);
  expect(app.storage().workSeen?.includes("w-above-images") ?? false).toBe(false);

  // Release all pending tall images above the viewport in waves so they expand in height.
  for (let wave = 0; wave < 3; wave++) {
    await app.host.send("release-pending-inline-images", {});
    await app.wait(80);
  }
  await app.waitFor("id:message-img-msg-01 >> id:markdown-image-img");
  await app.waitFor("id:message-img-msg-15 >> id:markdown-image-img");
  await app.wait(200);

  // Viewport must remain anchored around #28-#38 and must NOT jump up onto #16.
  expect(app.storage().workSeen?.includes("w-above-images") ?? false).toBe(false);

  // Manually scrolling up into #16 proves the visibility beacon works.
  await app.scroll("id:chat-scroll", -1600);
  await app.waitUntil(() => app.storage().workSeen?.includes("w-above-images") === true);
});

test("keeps reading position anchored across load-more history prepends containing async Markdown images", async () => {
  const archivedImageIndices = [11, 15, 19, 23, 27, 31, 35];
  const inlineImages: Record<string, { pending: boolean; name: string }> = {};
  for (const idx of archivedImageIndices) {
    const path = `/tmp/deepbot-project/archived-img-${idx}.png`;
    inlineImages[await previewImageKey(path)] = { pending: true, name: `archived-img-${idx}.png` };
  }
  const makeMsg = (i: number) => {
    const isBot = i % 2 === 1;
    if (i === 30) {
      return {
        id: `hist-msg-${String(i).padStart(2, "0")}`,
        threadId: "dm:xiaocai",
        author: { kind: "bot" as const, id: "xiaocai" },
        kind: "result" as const,
        workId: "w-archived-above",
        text: "历史高位信标消息 #30",
        createdAt: 1000 + i * 10,
        requestId: `hist-req-${i}`,
      };
    }
    const text = archivedImageIndices.includes(i)
      ? `历史带图消息 #${i}\n\n![历史图 ${i}](/tmp/deepbot-project/archived-img-${i}.png)\n\n历史说明 #${i}`
      : `历史文本消息 #${String(i).padStart(2, "0")}：用于验证向上翻页并加载图片时不跳到很上面。`;
    return {
      id: `hist-msg-${String(i).padStart(2, "0")}`,
      threadId: "dm:xiaocai",
      author: isBot ? { kind: "bot" as const, id: "xiaocai" } : { kind: "person" as const, id: "me" },
      kind: "text" as const,
      text,
      createdAt: 1000 + i * 10,
      requestId: `hist-req-${i}`,
    };
  };
  const archived = Array.from({ length: 40 }, (_, i) => makeMsg(i));
  const recent = Array.from({ length: 25 }, (_, i) => makeMsg(40 + i));

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    storage: { workSeen: JSON.stringify({ xiaocai: { seen: [] } }) },
    host: {
      params: {
        previewImage: TALL_PNG_DATA_URL,
        works: [doneWork("w-archived-above")],
        messages: recent,
        archivedMessages: { "dm:xiaocai": archived },
        inlineImages,
      },
    },
  });
  await app.waitFor("id:message-hist-msg-64");
  await app.scroll("id:chat-scroll", -2400);
  await app.waitFor("id:chat-load-more");

  // Load older history while viewing hist-msg-40 at top of the recent window.
  await app.press("id:chat-load-more");
  await app.waitFor("id:message-hist-msg-39");
  await app.waitFor("id:message-hist-msg-35 >> id:markdown-image-loading");

  // Release all prepended tall images across concurrency waves.
  for (let wave = 0; wave < 3; wave++) {
    await app.host.send("release-pending-inline-images", {});
    await app.wait(80);
  }
  await app.waitFor("id:message-hist-msg-35 >> id:markdown-image-img");
  await app.waitFor("id:message-hist-msg-11 >> id:markdown-image-img");
  await app.wait(200);

  // Reading position must remain near hist-msg-40 and must NOT jump way up onto hist-msg-22.
  expect(app.storage().workSeen?.includes("w-archived-above") ?? false).toBe(false);

  // Manually scrolling up into the loaded history reaches hist-msg-22.
  await app.scroll("id:chat-scroll", -1800);
  await app.waitUntil(() => app.storage().workSeen?.includes("w-archived-above") === true);
});

test("row anchor compensates height growth and shrink above viewport while ignoring changes below anchor", () => {
  const ctrl = createChatScrollController();
  const ids = ["m1", "m2", "m3", "m4", "m5"];

  ctrl.setContentOriginY(76);
  ctrl.setListOriginY(46);
  ctrl.onRowLayout("m1", 0, 200);
  ctrl.onRowLayout("m2", 210, 200);
  ctrl.onRowLayout("m3", 420, 200);
  ctrl.onRowLayout("m4", 630, 200);
  ctrl.onRowLayout("m5", 840, 200);

  // Settle at bottom first (contentHeight = 1200, viewport = 600, maxY = 600), then scroll up to y = 500.
  ctrl.onScroll(metrics(600, 1200, 600), ids);
  expect(ctrl.onScroll(metrics(500, 1200, 600), ids)).toEqual({
    scrollToEnd: false,
    followBottom: false,
    showJumpToBottom: true,
  });
  // First row starting at or below y=500 is m3: contentY = 76 + 46 + 420 = 542 -> relY = 42.
  expect(ctrl.currentAnchor()).toEqual({ id: "m3", relY: 42 });

  // Image in m1 (above m3) loads and expands by +300px: m3 shifts from 420 -> 720.
  expect(ctrl.onRowLayout("m1", 0, 500)).toBeNull();
  expect(ctrl.onRowLayout("m2", 510, 200)).toBeNull();
  expect(ctrl.onRowLayout("m3", 720, 200)).toBe(800);

  // Stale pre-scrollTo onScroll (500) must not corrupt the anchor or drop subsequent deltas.
  expect(ctrl.onScroll(metrics(500, 1500, 600), ids)).toEqual({
    scrollToEnd: false,
    followBottom: false,
    showJumpToBottom: true,
  });
  expect(ctrl.currentAnchor()).toEqual({ id: "m3", relY: 42 });

  // Second image in m2 expands by +160px BEFORE native reports 800: m3 shifts 720 -> 880 -> targetY = 960.
  expect(ctrl.onRowLayout("m2", 510, 360)).toBeNull();
  expect(ctrl.onRowLayout("m3", 880, 200)).toBe(960);

  // Stale 500 and intermediate 800 are both ignored until 960 lands.
  ctrl.onScroll(metrics(800, 1660, 600), ids);
  expect(ctrl.currentAnchor()).toEqual({ id: "m3", relY: 42 });
  ctrl.onScroll(metrics(960, 1660, 600), ids);
  expect(ctrl.lastOffsetY()).toBe(960);

  // Image BELOW anchor (m4) expands by +300px: m3 does not move -> no scroll compensation!
  expect(ctrl.onRowLayout("m4", 1090, 500)).toBeNull();
  expect(ctrl.onRowLayout("m5", 1600, 200)).toBeNull();
  expect(ctrl.lastOffsetY()).toBe(960);

  // Image above anchor (m2) fails and shrinks by -120px: m3 shifts 880 -> 760 -> targetY = 840.
  expect(ctrl.onRowLayout("m3", 760, 200)).toBe(840);
  ctrl.onScroll(metrics(840, 1840, 600), ids);
  expect(ctrl.lastOffsetY()).toBe(840);
});

test("row anchor handles listOriginY drop plus prepend in one pass and never fights user drag", () => {
  const ctrl = createChatScrollController();
  const initialIds = ["m40", "m41"];

  ctrl.setContentOriginY(76);
  ctrl.setListOriginY(46);
  ctrl.onRowLayout("m40", 0, 80);
  ctrl.onRowLayout("m41", 90, 80);
  ctrl.onScroll(metrics(600, 1200, 600), initialIds);
  ctrl.onScroll(metrics(100, 1200, 600), initialIds);
  // m40 contentY = 122 >= 100 -> anchor is m40 with relY = 22.
  expect(ctrl.currentAnchor()).toEqual({ id: "m40", relY: 22 });

  // Last history page loads: chat-history-bar disappears (listOriginY 46 -> 0) and 2000px prepends above m40.
  expect(ctrl.setListOriginY(0)).toBe(54);
  expect(ctrl.onRowLayout("m40", 2000, 80)).toBe(2054);
  expect(ctrl.currentAnchor()).toEqual({ id: "m40", relY: 22 });

  // Active user drag cancels pending anchor compensation and updates anchor as user scrolls.
  ctrl.onDragStart();
  expect(ctrl.onRowLayout("m40", 2200, 80)).toBeNull();
  ctrl.onScroll(metrics(1500, 4000, 600), ["m00", "m40", "m41"]);
  ctrl.onScrollEnd();
  expect(ctrl.lastOffsetY()).toBe(1500);
});

test("short-thread loadMore captures anchor from followBottom state and adjusts relY cleanly when clamped", () => {
  const ctrl = createChatScrollController();
  const initialIds = ["m40", "m41"];

  ctrl.setContentOriginY(76);
  ctrl.setListOriginY(46);
  ctrl.onRowLayout("m40", 0, 80);
  ctrl.onRowLayout("m41", 90, 80);
  ctrl.onScroll(metrics(0, 300, 600), initialIds);
  expect(ctrl.isFollowingBottom()).toBe(true);

  // User presses loadMore without having scrolled up first.
  ctrl.onLoadMoreStart(initialIds);
  expect(ctrl.isFollowingBottom()).toBe(false);
  expect(ctrl.currentAnchor()).toEqual({ id: "m40", relY: 122 });

  // 2500px prepends above m40; total contentHeight = 2800 -> maxScrollY = 2200, so native clamps 2500 -> 2200.
  expect(ctrl.onRowLayout("m40", 2500, 80)).toBe(2500);
  expect(ctrl.onScroll(metrics(2200, 2800, 600), ["m00", "m40", "m41"])).toEqual({
    scrollToEnd: false,
    followBottom: false,
    showJumpToBottom: false,
  });
  // After clamping at 2200, relY synced to 2622 - 2200 = 422, so later image expansion (+300) moves to 2500.
  expect(ctrl.currentAnchor()).toEqual({ id: "m40", relY: 422 });
  expect(ctrl.onRowLayout("m40", 2800, 80)).toBe(2500);
});

test("onUserScroll fires only on user scroll gestures and never on programmatic follow-bottom or anchor reconciliation", () => {
  let userScrollCount = 0;
  const ctrl = createChatScrollController({ onUserScroll: () => { userScrollCount++; } });

  // Initial thread change & programmatic follow-bottom when new replies arrive must NOT trigger onUserScroll.
  ctrl.onThreadChange();
  ctrl.onContentLayout(2000);
  ctrl.onScroll(metrics(0, 2000));
  ctrl.onScroll(metrics(1400, 2000));
  ctrl.onContentLayout(2400);
  ctrl.onScroll(metrics(1400, 2400));
  ctrl.onScroll(metrics(1800, 2400));
  // Viewport resize while following bottom must NOT trigger onUserScroll.
  ctrl.onViewportLayout(520);
  ctrl.onScroll(metrics(1800, 2400, 520));
  ctrl.onScroll(metrics(1880, 2400, 520));
  expect(userScrollCount).toBe(0);

  // Discrete upward wheel scroll MUST trigger onUserScroll.
  ctrl.onScroll(metrics(1600, 2400, 520));
  expect(userScrollCount).toBe(1);

  // Content growth while scrolled up without offset change must NOT trigger onUserScroll.
  ctrl.onContentLayout(2800);
  ctrl.onScroll(metrics(1600, 2800, 520));
  expect(userScrollCount).toBe(1);

  // Programmatic prepend anchor reconciliation must NOT trigger onUserScroll.
  ctrl.onLoadMoreStart();
  ctrl.onPrependScroll(2100);
  ctrl.onScroll(metrics(2100, 3300, 520));
  expect(userScrollCount).toBe(1);

  // Manual scroll while scrolled up MUST trigger onUserScroll.
  ctrl.onScroll(metrics(1900, 3300, 520));
  expect(userScrollCount).toBe(2);

  // Manual scroll back down to bottom MUST trigger onUserScroll.
  ctrl.onScroll(metrics(2780, 3300, 520));
  expect(userScrollCount).toBe(3);

  // Explicit drag start MUST trigger onUserScroll.
  ctrl.onDragStart();
  expect(userScrollCount).toBe(4);
});
