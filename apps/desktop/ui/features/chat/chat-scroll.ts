export type ChatScrollMetrics = {
  offsetY: number;
  viewportWidth: number;
  viewportHeight: number;
  contentHeight: number;
};

export type ChatScrollDecision = {
  scrollToEnd: boolean;
  followBottom: boolean;
  showJumpToBottom: boolean;
};

export interface ChatScrollController {
  isFollowingBottom(): boolean;
  lastOffsetY(): number;
  onThreadChange(): ChatScrollDecision;
  onJumpToBottom(): ChatScrollDecision;
  onLoadMoreStart(): void;
  onDragStart(): void;
  onScrollEnd(): void;
  /** 返回 true 表示应调用 scrollToEnd({ animated: false }) */
  onContentLayout(nextHeight: number): boolean;
  /** 返回 true 表示应调用 scrollToEnd({ animated: false }) */
  onViewportLayout(nextHeight: number): boolean;
  /** 仅记录 loadMore prepend 后的锚点同步偏移，不开启 followBottom */
  onPrependScroll(targetY: number): void;
  onScroll(event: ChatScrollMetrics): ChatScrollDecision;
}

const BOTTOM_EPSILON = 2;
const UPWARD_DELTA_EPSILON = 1;

export function createChatScrollController(): ChatScrollController {
  let followBottom = true;
  let settlingBottom = true;
  let userDragging = false;
  let lastY = 0;
  let lastSettledY = -1;
  let lastLayoutHeight = 0;
  let lastViewportHeight = 0;
  let lastScrollToEndGeometry = "";

  return {
    isFollowingBottom() {
      return followBottom;
    },

    lastOffsetY() {
      return lastY;
    },

    onThreadChange() {
      followBottom = true;
      settlingBottom = true;
      userDragging = false;
      lastY = 0;
      lastSettledY = -1;
      lastLayoutHeight = 0;
      lastScrollToEndGeometry = "";
      return { scrollToEnd: true, followBottom: true, showJumpToBottom: false };
    },

    onJumpToBottom() {
      followBottom = true;
      settlingBottom = true;
      userDragging = false;
      lastSettledY = -1;
      lastScrollToEndGeometry = "";
      return { scrollToEnd: true, followBottom: true, showJumpToBottom: false };
    },

    onLoadMoreStart() {
      followBottom = false;
      settlingBottom = false;
      lastScrollToEndGeometry = "";
    },

    onPrependScroll(targetY) {
      lastY = targetY;
      lastSettledY = Math.max(0, targetY);
      lastScrollToEndGeometry = "";
    },

    onDragStart() {
      userDragging = true;
      settlingBottom = false;
      lastScrollToEndGeometry = "";
    },

    onScrollEnd() {
      userDragging = false;
    },

    onContentLayout(nextHeight) {
      if (followBottom && lastLayoutHeight > 0 && nextHeight < lastLayoutHeight && lastSettledY >= 0) {
        lastSettledY = Math.max(0, lastSettledY - (lastLayoutHeight - nextHeight));
      }
      lastLayoutHeight = nextHeight;
      lastScrollToEndGeometry = "";
      return followBottom;
    },

    onViewportLayout(nextHeight) {
      if (lastViewportHeight > 0 && Math.abs(nextHeight - lastViewportHeight) > 0.5) {
        if (followBottom && nextHeight > lastViewportHeight && lastSettledY >= 0) {
          lastSettledY = Math.max(0, lastSettledY - (nextHeight - lastViewportHeight));
        }
        lastViewportHeight = nextHeight;
        if (followBottom) {
          lastScrollToEndGeometry = "";
          return true;
        }
        return false;
      }
      lastViewportHeight = nextHeight;
      return false;
    },

    onScroll(event) {
      const y = Math.max(0, event.offsetY);
      const maxScrollY = Math.max(0, event.contentHeight - event.viewportHeight);
      const atBottom = maxScrollY - y <= BOTTOM_EPSILON;
      const geometry = `${event.viewportWidth}:${event.viewportHeight}:${event.contentHeight}`;

      lastY = event.offsetY;
      lastViewportHeight = event.viewportHeight;

      if (atBottom) {
        settlingBottom = false;
        followBottom = true;
        lastSettledY = y;
        lastScrollToEndGeometry = geometry;
        return { scrollToEnd: false, followBottom: true, showJumpToBottom: false };
      }

      if (followBottom) {
        if (userDragging) {
          settlingBottom = false;
          followBottom = false;
          lastSettledY = y;
          lastScrollToEndGeometry = "";
          return { scrollToEnd: false, followBottom: false, showJumpToBottom: true };
        }

        if (settlingBottom) {
          const needScroll = geometry !== lastScrollToEndGeometry;
          if (needScroll) lastScrollToEndGeometry = geometry;
          return { scrollToEnd: needScroll, followBottom: true, showJumpToBottom: false };
        }

        const floorY = Math.min(lastSettledY, maxScrollY);
        const movedUp = lastSettledY >= 0 && y < floorY - UPWARD_DELTA_EPSILON;
        if (movedUp) {
          followBottom = false;
          lastSettledY = y;
          lastScrollToEndGeometry = "";
          return { scrollToEnd: false, followBottom: false, showJumpToBottom: true };
        }

        if (y > lastSettledY) lastSettledY = y;
        const needScroll = geometry !== lastScrollToEndGeometry;
        if (needScroll) lastScrollToEndGeometry = geometry;
        return { scrollToEnd: needScroll, followBottom: true, showJumpToBottom: false };
      }

      lastSettledY = y;
      return { scrollToEnd: false, followBottom: false, showJumpToBottom: true };
    },
  };
}
