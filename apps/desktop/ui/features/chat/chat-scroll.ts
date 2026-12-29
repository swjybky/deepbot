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

export type ChatRowFrame = {
  top: number;
  height: number;
};

export type ChatScrollAnchor = {
  id: string;
  /** Anchor row's content-space top minus viewport scrollY when captured. */
  relY: number;
};

export interface ChatScrollController {
  isFollowingBottom(): boolean;
  lastOffsetY(): number;
  currentAnchor(): ChatScrollAnchor | null;
  onThreadChange(): ChatScrollDecision;
  onJumpToBottom(): ChatScrollDecision;
  onLoadMoreStart(orderedIds?: readonly string[]): void;
  onDragStart(): void;
  onScrollEnd(): void;
  /** 返回 true 表示应调用 scrollToEnd({ animated: false }) */
  onContentLayout(nextHeight: number): boolean;
  /** 返回 true 表示应调用 scrollToEnd({ animated: false }) */
  onViewportLayout(nextHeight: number): boolean;
  /** 更新滚动内容容器在 Scroll 内的顶部偏移（例如 pt-[76px]），必要时返回锚定补偿 targetY。 */
  setContentOriginY(originY: number): number | null;
  /** 更新消息列表容器在内容容器内的顶部偏移（如顶部加载条/横幅变化），必要时返回锚定补偿 targetY。 */
  setListOriginY(originY: number): number | null;
  /** 记录单行消息在列表容器内的布局帧；若当前锚定行位移，返回补偿后的 scrollTo targetY。 */
  onRowLayout(id: string, top: number, height: number): number | null;
  removeRow(id: string): void;
  captureAnchor(orderedIds: readonly string[]): ChatScrollAnchor | null;
  /** 仅记录 loadMore prepend 后的锚点同步偏移，不开启 followBottom */
  onPrependScroll(targetY: number): void;
  onScroll(event: ChatScrollMetrics, orderedIds?: readonly string[]): ChatScrollDecision;
}

const BOTTOM_EPSILON = 2;
const UPWARD_DELTA_EPSILON = 1;
const ANCHOR_DELTA_EPSILON = 0.5;
const MAX_PENDING_ANCHOR_STALE_EVENTS = 3;

export type ChatScrollControllerOptions = {
  /** Called only when a scroll movement originates from the user (never on programmatic follow-bottom or anchor reconciliation). */
  onUserScroll?: () => void;
};

export function createChatScrollController(options?: ChatScrollControllerOptions): ChatScrollController {
  let followBottom = true;
  let settlingBottom = true;
  let userDragging = false;
  let lastY = 0;
  let lastSettledY = -1;
  let lastLayoutHeight = 0;
  let lastViewportHeight = 0;
  let lastScrollToEndGeometry = "";
  let contentOriginY = 0;
  let listOriginY = 0;
  const rows = new Map<string, ChatRowFrame>();
  let anchor: ChatScrollAnchor | null = null;
  let pendingAnchor: { targetY: number; staleOffsets: number[]; staleCount: number } | null = null;

  const rowContentY = (id: string): number | null => {
    const frame = rows.get(id);
    return frame ? contentOriginY + listOriginY + frame.top : null;
  };

  const pickAnchor = (
    orderedIds: readonly string[],
    offsetY: number,
    viewportHeight: number,
  ): ChatScrollAnchor | null => {
    const viewTop = Math.max(0, offsetY);
    const viewBottom = viewportHeight > 0 ? viewTop + viewportHeight : Number.POSITIVE_INFINITY;
    let spanning: { id: string; top: number } | null = null;
    let fallback: { id: string; top: number; distance: number } | null = null;
    for (const id of orderedIds) {
      const frame = rows.get(id);
      if (!frame) continue;
      const top = contentOriginY + listOriginY + frame.top;
      const bottom = top + frame.height;
      if (top >= viewTop - 1 && top < viewBottom) {
        return { id, relY: top - viewTop };
      }
      if (top <= viewTop && bottom > viewTop) {
        spanning = { id, top };
      }
      const distance = Math.abs(top - viewTop);
      if (!fallback || distance < fallback.distance) {
        fallback = { id, top, distance };
      }
    }
    if (spanning) return { id: spanning.id, relY: spanning.top - viewTop };
    if (fallback) return { id: fallback.id, relY: fallback.top - viewTop };
    return null;
  };

  const recordPendingAnchor = (targetY: number, prevExpectedY: number) => {
    const staleOffsets = pendingAnchor ? [...pendingAnchor.staleOffsets] : [];
    const pushStale = (value: number) => {
      const clamped = Math.max(0, value);
      if (!staleOffsets.some((existing) => Math.abs(existing - clamped) <= BOTTOM_EPSILON)) {
        staleOffsets.push(clamped);
      }
    };
    pushStale(prevExpectedY);
    if (pendingAnchor) pushStale(pendingAnchor.targetY);
    while (staleOffsets.length > 4) staleOffsets.shift();
    pendingAnchor = { targetY, staleOffsets, staleCount: 0 };
  };

  const reconcileAnchor = (): number | null => {
    if (followBottom || userDragging || !anchor) return null;
    const nextContentY = rowContentY(anchor.id);
    if (nextContentY === null) return null;
    const targetY = Math.max(0, nextContentY - anchor.relY);
    const expectedY = pendingAnchor ? pendingAnchor.targetY : Math.max(0, lastY);
    if (Math.abs(targetY - expectedY) < ANCHOR_DELTA_EPSILON) return null;
    recordPendingAnchor(targetY, expectedY);
    lastY = targetY;
    lastSettledY = targetY;
    lastScrollToEndGeometry = "";
    return targetY;
  };

  const captureAnchorAt = (orderedIds: readonly string[], offsetY: number, viewportHeight: number): ChatScrollAnchor | null => {
    const next = pickAnchor(orderedIds, offsetY, viewportHeight);
    if (next) anchor = next;
    return anchor;
  };

  return {
    isFollowingBottom() {
      return followBottom;
    },

    lastOffsetY() {
      return lastY;
    },

    currentAnchor() {
      return anchor ? { ...anchor } : null;
    },

    onThreadChange() {
      followBottom = true;
      settlingBottom = true;
      userDragging = false;
      lastY = 0;
      lastSettledY = -1;
      lastLayoutHeight = 0;
      lastScrollToEndGeometry = "";
      contentOriginY = 0;
      listOriginY = 0;
      rows.clear();
      anchor = null;
      pendingAnchor = null;
      return { scrollToEnd: true, followBottom: true, showJumpToBottom: false };
    },

    onJumpToBottom() {
      followBottom = true;
      settlingBottom = true;
      userDragging = false;
      lastSettledY = -1;
      lastScrollToEndGeometry = "";
      anchor = null;
      pendingAnchor = null;
      return { scrollToEnd: true, followBottom: true, showJumpToBottom: false };
    },

    onLoadMoreStart(orderedIds) {
      followBottom = false;
      settlingBottom = false;
      lastScrollToEndGeometry = "";
      if (!anchor && orderedIds?.length) {
        captureAnchorAt(orderedIds, lastY, lastViewportHeight);
      }
    },

    onPrependScroll(targetY) {
      const clamped = Math.max(0, targetY);
      recordPendingAnchor(clamped, Math.max(0, lastY));
      lastY = clamped;
      lastSettledY = clamped;
      lastScrollToEndGeometry = "";
    },

    onDragStart() {
      userDragging = true;
      settlingBottom = false;
      pendingAnchor = null;
      lastScrollToEndGeometry = "";
      options?.onUserScroll?.();
    },

    onScrollEnd() {
      userDragging = false;
    },

    setContentOriginY(originY) {
      if (Math.abs(originY - contentOriginY) < 0.01) return null;
      contentOriginY = originY;
      return reconcileAnchor();
    },

    setListOriginY(originY) {
      if (Math.abs(originY - listOriginY) < 0.01) return null;
      listOriginY = originY;
      return reconcileAnchor();
    },

    onRowLayout(id, top, height) {
      const prev = rows.get(id);
      if (prev && Math.abs(prev.top - top) < 0.01 && Math.abs(prev.height - height) < 0.01) {
        return null;
      }
      rows.set(id, { top, height });
      if (anchor?.id === id) return reconcileAnchor();
      return null;
    },

    removeRow(id) {
      rows.delete(id);
      if (anchor?.id === id) anchor = null;
    },

    captureAnchor(orderedIds) {
      return captureAnchorAt(orderedIds, lastY, lastViewportHeight);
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

    onScroll(event, orderedIds) {
      const y = Math.max(0, event.offsetY);
      const maxScrollY = Math.max(0, event.contentHeight - event.viewportHeight);
      const atBottom = maxScrollY - y <= BOTTOM_EPSILON;
      const geometry = `${event.viewportWidth}:${event.viewportHeight}:${event.contentHeight}`;
      const prevY = Math.max(0, lastY);
      const wasFollowBottom = followBottom;
      const wasDragging = userDragging;

      if (pendingAnchor && !userDragging) {
        const clampedTarget = Math.max(0, Math.min(pendingAnchor.targetY, maxScrollY));
        if (Math.abs(y - clampedTarget) <= BOTTOM_EPSILON) {
          const wasClamped = Math.abs(clampedTarget - pendingAnchor.targetY) > BOTTOM_EPSILON;
          pendingAnchor = null;
          lastY = event.offsetY;
          lastViewportHeight = event.viewportHeight;
          lastSettledY = y;
          if (wasClamped && anchor) {
            const currentY = rowContentY(anchor.id);
            if (currentY !== null) anchor = { id: anchor.id, relY: currentY - y };
          }
          return { scrollToEnd: false, followBottom: false, showJumpToBottom: !atBottom };
        }
        const isStale =
          pendingAnchor.staleCount < MAX_PENDING_ANCHOR_STALE_EVENTS &&
          pendingAnchor.staleOffsets.some((stale) => Math.abs(y - Math.min(stale, maxScrollY)) <= BOTTOM_EPSILON);
        if (isStale) {
          pendingAnchor.staleCount++;
          lastViewportHeight = event.viewportHeight;
          return { scrollToEnd: false, followBottom: false, showJumpToBottom: !atBottom };
        }
        pendingAnchor = null;
      }

      lastY = event.offsetY;
      lastViewportHeight = event.viewportHeight;

      if (atBottom) {
        settlingBottom = false;
        followBottom = true;
        anchor = null;
        pendingAnchor = null;
        lastSettledY = y;
        lastScrollToEndGeometry = geometry;
        const userMovedToBottom =
          wasDragging || (!wasFollowBottom && y > prevY + ANCHOR_DELTA_EPSILON);
        if (userMovedToBottom) options?.onUserScroll?.();
        return { scrollToEnd: false, followBottom: true, showJumpToBottom: false };
      }

      if (followBottom) {
        if (userDragging) {
          settlingBottom = false;
          followBottom = false;
          lastSettledY = y;
          lastScrollToEndGeometry = "";
          if (orderedIds?.length) captureAnchorAt(orderedIds, y, event.viewportHeight);
          options?.onUserScroll?.();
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
          if (orderedIds?.length) captureAnchorAt(orderedIds, y, event.viewportHeight);
          options?.onUserScroll?.();
          return { scrollToEnd: false, followBottom: false, showJumpToBottom: true };
        }

        if (y > lastSettledY) lastSettledY = y;
        const needScroll = geometry !== lastScrollToEndGeometry;
        if (needScroll) lastScrollToEndGeometry = geometry;
        return { scrollToEnd: needScroll, followBottom: true, showJumpToBottom: false };
      }

      lastSettledY = y;
      if (orderedIds?.length) captureAnchorAt(orderedIds, y, event.viewportHeight);
      if (wasDragging || Math.abs(y - prevY) > ANCHOR_DELTA_EPSILON) {
        options?.onUserScroll?.();
      }
      return { scrollToEnd: false, followBottom: false, showJumpToBottom: true };
    },
  };
}
