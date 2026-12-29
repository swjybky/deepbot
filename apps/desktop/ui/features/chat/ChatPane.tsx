import { cleanup, computed, effect, Scroll, signal, Text, untracked, View, type ScrollRef, type ViewRef } from "nsh";
import { titleBar } from "nsh/desktop";
import { avatarHover, BotAvatar, Button, EmptyState, FloatingHeader, IconButton, measureRect, Pressable, ThinkingIndicator } from "../../components";
import { botAvatarMood, bots, conversationItems, currentBot, currentBotId, currentMessages, reverifyBot } from "../../state/bots";
import { cancelThreadImageQueue, clearPendingImagePreviews } from "../../state/chat-images";
import { loadMoreHistory, loadRecentRemoteHistory, setThreadScrolledUp, threadHistoryState } from "../../state/history";
import { clearThreadSendEntrances, consumeSendEntrance, pendingSendsForThread } from "../../state/pending-sends";
import { botPillOriginRect, chatScrollToBottomSeq, infoPanelOpen, openBot, setInfoPanel } from "../../state/ui";
import { markCurrentBotRead } from "../../state/unread";
import { command, connectAgent, connected, conversationActivity, hydrated, rtBots, rtHosts, rtMessagesByThread } from "../../state/runtime";
import { CHAT_ACTIVITY_LABELS } from "../../../../../packages/agent/src/protocol";
import { AttentionCard, HeldAttentionCard } from "./AttentionCard";
import { ShareMarker } from "../../components/ShareMarker";
import { sharedBotLabel } from "../../state/sharing";
import { Composer } from "./Composer";
import { MessageBubble } from "./MessageBubble";
import { BotActivityBadge } from "./BotActivityPopover";
import { createChatScrollController, type ChatScrollDecision } from "./chat-scroll";
import { watchVisibleResults } from "./visible-results";

/** Middle column: the bot pill (opens the info panel), the conversation and the composer. */
export function ChatPane() {
  const activityLabel = computed(() => {
    const activity = conversationActivity(currentBot().threadId ?? "");
    return activity ? CHAT_ACTIVITY_LABELS[activity] : "";
  });
  const replyPending = computed(() => !!activityLabel());
  const history = computed(() => threadHistoryState(currentBot().threadId ?? ""));
  const remoteThread = computed(() => {
    const bot = currentBot();
    const host = rtBots().find(b => b.id === bot.id)?.homeHostId;
    return hydrated() && connected() && bot.ownershipStatus === "remote_online" && !rtHosts()?.find(h => h.hostId === host)?.snapshotPending ? bot.threadId ?? "" : "";
  });
  const chosenRemote = computed(() => {
    const bot = currentBot();
    const entry = bot.isRemote ? rtBots().find(b => b.id === bot.id) : undefined;
    return entry ? JSON.stringify([entry.homeHostId, entry.threadId, entry.ownerEpoch]) : "";
  });
  let openedThread = "", openedKey = "", requested = false;
  effect(() => {
    const key = chosenRemote(), localReady = connected(), thread = remoteThread();
    if (key !== openedKey) {
      if (openedThread && localReady && rtBots().some(bot => bot.threadId === openedThread)) command({ type: "message.history.close", threadId: openedThread });
      openedKey = key;
      openedThread = key ? currentBot().threadId ?? "" : "";
      requested = false;
    }
    // Relay availability is not navigation; the sidecar resumes the selected watch on directory sync.
    if (!localReady) requested = false;
    if (thread && !requested) {
      requested = true;
      untracked(() => { void loadRecentRemoteHistory(thread); });
    }
  });
  const showLoadMore = computed(() => hydrated() && (!currentBot().isRemote || !!remoteThread()) && (history().hasMore || !!history().error));
  const historyLoading = computed(() => history().loading);
  const historyError = computed(() => history().error);
  const hasHistoryError = computed(() => !!historyError());
  const showConnecting = computed(() => !hydrated());
  const showReadOnly = computed(() => hydrated() && !!currentBot().readOnlyReason);
  const showReverify = computed(() => currentBot().ownershipStatus === "offline_unverified" || currentBot().ownershipStatus === "frozen_migrating");
  const showEmpty = computed(() => hydrated() && currentMessages().length === 0 && pendingSendsForThread(currentBot().threadId ?? "").length === 0 && !history().hasMore && !history().loading && !history().error);
  const disconnected = computed(() => !connected());
  const sharedThread = computed(() => {
    const share = currentBot().share;
    return share?.role === "guest" || (share?.role === "owner" && share.guests > 0);
  });
  const viewportHeight = signal(0);
  const contentWidth = signal(0);
  const maxImageWidth = computed(() => {
    const w = contentWidth();
    if (w <= 0) return 480;
    return Math.min(560, Math.max(160, Math.floor(Math.min(640, w * 0.85 - 80) - 30)));
  });
  const settledByMessage = new Map<string, Set<number>>();
  const onImageSettled = (messageId: string, index: number) => {
    const tid = currentBot().threadId ?? "";
    const message = rtMessagesByThread().get(tid)?.find((item) => item.id === messageId);
    if (!message || !message.requestId || !message.images?.length) return;
    let settled = settledByMessage.get(messageId);
    if (!settled) {
      settled = new Set();
      settledByMessage.set(messageId, settled);
    }
    settled.add(index);
    if (settled.size >= message.images.length) {
      clearPendingImagePreviews(message.requestId);
      settledByMessage.delete(messageId);
    }
  };
  // While the info panel is closed, the window's own controls sit over this pane's top right corner.
  let scroll: ScrollRef | undefined;
  const visibleResults = watchVisibleResults(() => scroll);
  const scrollState = createChatScrollController({ onUserScroll: markCurrentBotRead });
  const showJumpToBottom = signal(false);
  let lastBotId = "";
  let lastBotWasGuest = false;
  let previousUnsharedBotId = "";
  let lastThreadId = "";
  const orderedItemIds = () => untracked(conversationItems).map((item) => item.id);
  const applyAnchorScroll = (targetY: number | null) => {
    if (targetY !== null) scroll?.scrollTo({ y: targetY, animated: false });
  };
  const applyScrollDecision = (decision: ChatScrollDecision, threadId = lastThreadId) => {
    showJumpToBottom.set(decision.showJumpToBottom);
    if (threadId) setThreadScrolledUp(threadId, !decision.followBottom);
    if (decision.scrollToEnd) scroll?.scrollToEnd({ animated: false });
  };
  effect(() => {
    const bot = currentBot();
    if (bot.id !== lastBotId || (bot.threadId ?? "") !== lastThreadId) {
      const removedSelection = lastBotWasGuest && currentBotId() === lastBotId && bot.id !== lastBotId;
      if (removedSelection) {
        const previous = bots().find(entry => entry.id === previousUnsharedBotId);
        untracked(() => openBot(previous?.id ?? bot.id));
        if (previous && previous.id !== bot.id) return;
      }
      if (lastThreadId) {
        cancelThreadImageQueue(lastThreadId);
        clearThreadSendEntrances(lastThreadId);
        setThreadScrolledUp(lastThreadId, false);
        settledByMessage.clear();
      }
      lastBotId = bot.id;
      lastBotWasGuest = bot.share?.role === "guest";
      if (!lastBotWasGuest && bot.id === currentBotId()) previousUnsharedBotId = bot.id;
      lastThreadId = bot.threadId ?? "";
      applyScrollDecision(scrollState.onThreadChange(), lastThreadId);
    }
  });
  const requestLoadMore = () => {
    markCurrentBotRead();
    const threadId = currentBot().threadId;
    if (!threadId) return;
    if (remoteThread() && history().error?.request === "recent") { void loadRecentRemoteHistory(threadId); return; }
    scrollState.onLoadMoreStart(orderedItemIds());
    setThreadScrolledUp(threadId, true);
    void loadMoreHistory(threadId).catch(() => {});
  };
  const handleContentLayout = (event: { bounds: { origin: { y: number }; size: { width: number; height: number } } }) => {
    visibleResults.schedule();
    const nextWidth = event.bounds.size.width;
    if (Math.abs(nextWidth - untracked(contentWidth)) >= 1) contentWidth.set(nextWidth);
    const nextHeight = event.bounds.size.height;
    applyAnchorScroll(scrollState.setContentOriginY(event.bounds.origin.y));
    if (!scrollState.isFollowingBottom() && !scrollState.currentAnchor()) {
      scrollState.captureAnchor(orderedItemIds());
    }
    if (scrollState.onContentLayout(nextHeight)) scroll?.scrollToEnd({ animated: false });
  };
  const jumpToBottom = () => {
    applyScrollDecision(scrollState.onJumpToBottom(), lastThreadId);
  };
  let handledScrollSeq = untracked(chatScrollToBottomSeq);
  effect(() => {
    const seq = chatScrollToBottomSeq();
    if (seq === handledScrollSeq) return;
    handledScrollSeq = seq;
    jumpToBottom();
  });
  const shareInset = () => (infoPanelOpen() ? 16 : titleBar().right + 16);
  return (
    <View testID="chat-pane" onTouchStartCapture={markCurrentBotRead} class="min-w-0 flex-1 bg-background">
      <View class="min-h-0 flex-1" focusable={false} onPress={markCurrentBotRead} onPressDown={markCurrentBotRead}>
        <Scroll ref={(node) => { scroll = node; visibleResults.schedule(); }} testID="chat-scroll" onLayout={event => {
          const nextHeight = event.bounds.size.height;
          viewportHeight.set(nextHeight);
          if (scrollState.onViewportLayout(nextHeight)) scroll?.scrollToEnd({ animated: false });
          visibleResults.schedule();
        }} onScrollDragStart={() => scrollState.onDragStart()} onScrollEnd={() => scrollState.onScrollEnd()} onScroll={(e) => {
          visibleResults.schedule();
          applyScrollDecision(scrollState.onScroll({
            offsetY: e.offset.y,
            viewportWidth: e.size.width,
            viewportHeight: e.size.height,
            contentHeight: e.contentSize.height,
          }, orderedItemIds()));
        }} class="flex-1" contentClass="px-6 pb-4 pt-[76px]">
          <View onLayout={handleContentLayout}
            class={`w-full min-w-0 gap-2.5 self-center ${sharedThread() ? "max-w-[760px]" : "max-w-[960px]"}`}
            style={sharedThread() ? { minHeight: Math.max(0, viewportHeight() - 92) } : undefined}>
            <If when={showLoadMore()}>
              <View class="items-center gap-1 pb-1" testID="chat-history-bar">
                <Button
                  label={historyLoading() ? "正在加载更多…" : hasHistoryError() ? "重试加载" : "加载更多"}
                  variant="ghost"
                  size="sm"
                  disabled={!connected() || historyLoading()}
                  onPress={requestLoadMore}
                  testID="chat-load-more"
                />
                <If when={hasHistoryError()}>
                  <Text class="text-caption text-destructive" testID="chat-history-error">{historyError()?.message ?? ""}</Text>
                </If>
              </View>
            </If>
            <If when={showConnecting()}><EmptyState text="正在连接本机服务" /></If>
            <If when={showReadOnly()}>
              <View
                testID="bot-readonly-banner"
                class="flex-row items-center justify-between gap-3 rounded-card border border-edge bg-card px-3.5 py-2.5"
              >
                <Text class="min-w-0 flex-1 text-caption text-muted-foreground">{currentBot().readOnlyReason ?? ""}</Text>
                <If when={showReverify()}>
                  <Button
                    label="重新核验"
                    size="sm"
                    onPress={() => reverifyBot(currentBot().id)}
                    testID="bot-reverify"
                  />
                </If>
              </View>
            </If>
            <If when={showEmpty()}><EmptyState text="开始聊天，或把一件事交给 Bot" /></If>
            <View selectable onLayout={(e) => applyAnchorScroll(scrollState.setListOriginY(e.bounds.origin.y))} class={`w-full min-w-0 ${sharedThread() ? "mt-auto gap-3.5" : "gap-2.5"}`}>
              <Each of={conversationItems()} key={(item) => item.id}>
                {(item) => {
                  // The row key includes its kind. Keep the bubble mounted as snapshots update its props.
                  const rowId = untracked(() => item().id);
                  cleanup(() => scrollState.removeRow(rowId));
                  const onRowLayout = (e: { bounds: { origin: { y: number }; size: { height: number } } }) => {
                    applyAnchorScroll(scrollState.onRowLayout(rowId, e.bounds.origin.y, e.bounds.size.height));
                  };
                  if (untracked(() => !!item().attention)) return <View class="w-full min-w-0" onLayout={onRowLayout}><AttentionCard attention={item().attention!} /></View>;
                  if (untracked(() => !!item().placeholder)) return <View class="w-full min-w-0" onLayout={onRowLayout}><HeldAttentionCard placeholder={item().placeholder!} /></View>;
                  const hasResult = untracked(() => !!item().message?.resultWorkId);
                  const animateEnter = untracked(() => consumeSendEntrance(rowId));
                  const contentRef = hasResult ? visibleResults.register(() => item().message!.id) : undefined;
                  return <View class="w-full min-w-0" onLayout={onRowLayout}>
                    <MessageBubble threadId={currentBot().threadId ?? ""} message={item().message!} maxImageWidth={maxImageWidth()} onImageSettled={onImageSettled}
                      animateEnter={animateEnter}
                      {...(contentRef ? { contentRef, onGeometryChange: visibleResults.schedule } : {})} />
                  </View>;
                }}
              </Each>
              <If when={replyPending()}><ThinkingIndicator color={currentBot().color} label={activityLabel()} /></If>
            </View>
          </View>
        </Scroll>
        <If when={showJumpToBottom()}>
          <View class="absolute bottom-1 self-center">
            <IconButton icon="chevronDown" label="回到底部" onPress={() => { markCurrentBotRead(); jumpToBottom(); }} testID="chat-jump-to-bottom" />
          </View>
        </If>
      </View>

      <Composer />
      <FloatingHeader>
        <View class="flex-row items-center gap-2" style={{ pointerEvents: "box-none" }}>
          <BotPill />
          <BotActivityBadge />
        </View>
        <View class="absolute top-3.5" style={{ right: shareInset() }}>
          <If when={disconnected()}><Button label="重连" size="sm" onPress={connectAgent} testID="agent-reconnect" /></If>
        </View>
      </FloatingHeader>
    </View>
  );
}

function BotPill() {
  const hover = avatarHover();
  let pillRef: ViewRef | undefined;
  const togglePanel = () => {
    const nextOpen = !infoPanelOpen();
    if (nextOpen) {
      void measureRect(pillRef).then((rect) => {
        botPillOriginRect.set(rect);
        setInfoPanel(true);
      });
    } else {
      setInfoPanel(false);
    }
  };
  return (
    <View ref={node => { pillRef = node; }} {...hover.handlers}>
      <Pressable
        onPress={togglePanel}
        selected={infoPanelOpen()}
        accessibilityLabel={`查看 ${currentBot().name} 的信息`}
        testID="bot-pill"
        class="h-10 flex-row items-center gap-2 rounded-full border border-edge bg-card pl-2 pr-4 shadow-float transition-colors duration-150 motion-reduce:transition-none hover:bg-secondary active:bg-chip"
      >
        <BotAvatar
          shape={currentBot().shape}
          color={currentBot().color}
          style={currentBot().avatarStyle}
          expression={currentBot().avatarExpression}
          material={currentBot().avatarMaterial}
          view={currentBot().avatarView}
          image={currentBot().avatarImage}
          size={30}
          mood={botAvatarMood(currentBot(), { selected: true })}
          seed={currentBot().id}
          hover={hover}
        />
        <Text class="text-body font-medium text-foreground">{currentBot().name}</Text>
        <ShareMarker label={sharedBotLabel(currentBot())} testID="bot-pill-share-mark" />
      </Pressable>
    </View>
  );
}
