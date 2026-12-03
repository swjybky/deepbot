import { expect, open, test } from "nsh/test";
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
