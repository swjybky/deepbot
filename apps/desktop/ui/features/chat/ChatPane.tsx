import { computed, effect, Scroll, signal, Text, untracked, View, type ScrollRef } from "nsh";
import { titleBar } from "nsh/desktop";
import { avatarHover, BotAvatar, Button, EmptyState, FloatingHeader, IconButton, Pressable, ThinkingIndicator } from "../../components";
import { conversationItems, currentBot, currentMessages, reverifyBot } from "../../state/bots";
import { cancelThreadImageQueue, clearPendingImagePreviews } from "../../state/chat-images";
import { loadMoreHistory, loadRecentRemoteHistory, setThreadScrolledUp, threadHistoryState } from "../../state/history";
import { pendingSendsForThread } from "../../state/pending-sends";
import { infoPanelOpen, setInfoPanel } from "../../state/ui";
import { command, connectAgent, connected, conversationActivity, hydrated, runtime } from "../../state/runtime";
import { CHAT_ACTIVITY_LABELS } from "../../../../../packages/agent/src/protocol";
import { AttentionCard } from "./AttentionCard";
import { Composer } from "./Composer";
import { MessageBubble } from "./MessageBubble";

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
    const host = runtime().bots.find(b => b.id === bot.id)?.homeHostId;
    return hydrated() && connected() && bot.ownershipStatus === "remote_online" && !runtime().hosts?.find(h => h.hostId === host)?.snapshotPending ? bot.threadId ?? "" : "";
  });
  const chosenRemote = computed(() => {
    const bot = currentBot();
    const entry = bot.isRemote ? runtime().bots.find(b => b.id === bot.id) : undefined;
    return entry ? JSON.stringify([entry.homeHostId, entry.threadId, entry.ownerEpoch]) : "";
  });
  let openedThread = "", openedKey = "", requested = false;
  effect(() => {
    const key = chosenRemote(), localReady = connected(), thread = remoteThread();
    if (key !== openedKey) {
      if (openedThread && localReady) command({ type: "message.history.close", threadId: openedThread });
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
  const settledByMessage = new Map<string, Set<number>>();
  const onImageSettled = (messageId: string, index: number) => {
    const message = runtime().messages.find((item) => item.id === messageId);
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
  let followBottom = true;
  const showJumpToBottom = signal(false);
  let lastBotId = "";
  let lastThreadId = "";
  let scrollGeometry = "";
  let lastScrollY = 0;
  let lastContentHeight = 0;
  let prependAnchor: { threadId: string; prevScrollY: number; prevHeight: number; firstId?: string | undefined } | null = null;
  effect(() => {
    const bot = currentBot();
    if (bot.id !== lastBotId || (bot.threadId ?? "") !== lastThreadId) {
      if (lastThreadId) {
        cancelThreadImageQueue(lastThreadId);
        setThreadScrolledUp(lastThreadId, false);
      }
      lastBotId = bot.id;
      lastThreadId = bot.threadId ?? "";
      setThreadScrolledUp(lastThreadId, false);
      followBottom = true;
      showJumpToBottom.set(false);
      scroll?.scrollToEnd({ animated: false });
      scrollGeometry = "";
      lastScrollY = 0;
      prependAnchor = null;
    }
  });
  const requestLoadMore = () => {
    const threadId = currentBot().threadId;
    if (!threadId) return;
    if (remoteThread() && history().error?.request === "recent") { void loadRecentRemoteHistory(threadId); return; }
    followBottom = false;
    setThreadScrolledUp(threadId, true);
    prependAnchor = {
      threadId,
      prevScrollY: lastScrollY,
      prevHeight: lastContentHeight,
      firstId: currentMessages()[0]?.id,
    };
    void loadMoreHistory(threadId).then(
      (added) => {
        if (added === 0 && prependAnchor?.threadId === threadId) prependAnchor = null;
      },
      () => {
        if (prependAnchor?.threadId === threadId) prependAnchor = null;
      },
    );
  };
  const handleContentLayout = (event: { bounds: { size: { height: number } } }) => {
    const nextHeight = event.bounds.size.height;
    const threadId = currentBot().threadId ?? "";
    if (prependAnchor && prependAnchor.threadId === threadId) {
      const firstId = currentMessages()[0]?.id;
      if (firstId === prependAnchor.firstId) {
        lastContentHeight = nextHeight;
        prependAnchor.prevHeight = nextHeight;
        return;
      }
      const delta = nextHeight - prependAnchor.prevHeight;
      const targetY = Math.max(0, prependAnchor.prevScrollY + delta);
      prependAnchor = null;
      lastContentHeight = nextHeight;
      lastScrollY = targetY;
      scroll?.scrollTo({ y: targetY, animated: false });
      return;
    }
    lastContentHeight = nextHeight;
    if (followBottom) scroll?.scrollToEnd({ animated: false });
  };
  const jumpToBottom = () => {
    prependAnchor = null;
    followBottom = true;
    setThreadScrolledUp(lastThreadId, false);
    scroll?.scrollToEnd({ animated: false });
  };
  const shareInset = () => (infoPanelOpen() ? 16 : titleBar().right + 16);
  return (
    <View class="min-w-0 flex-1 bg-background">
      <View class="min-h-0 flex-1">
        <Scroll ref={(node) => { scroll = node; }} testID="chat-scroll" onScroll={(e) => {
          lastScrollY = e.offset.y;
          const geometry = `${e.size.width}:${e.size.height}:${e.contentSize.height}`;
          const atBottom = e.contentSize.height - e.size.height - Math.max(0, e.offset.y) <= 1;
          if (geometry !== scrollGeometry) {
            scrollGeometry = geometry;
            // Reflow is not a user scroll away from the bottom.
            if (followBottom && !atBottom) {
              scroll?.scrollToEnd({ animated: false });
              return;
            }
          }
          showJumpToBottom.set(!atBottom);
          followBottom = atBottom;
          if (lastThreadId) setThreadScrolledUp(lastThreadId, !followBottom);
        }} class="flex-1" contentClass="px-6 pb-4 pt-[76px]">
          <View onLayout={handleContentLayout} class="w-full min-w-0 max-w-[960px] gap-2.5 self-center">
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
            <View selectable class="w-full min-w-0 gap-2.5">
              <Each of={conversationItems()} key={(item) => item.id}>
                {(item) => {
                  // The row key includes its kind. Keep the bubble mounted as snapshots update its props.
                  if (untracked(() => !!item().attention)) return <AttentionCard attention={item().attention!} />;
                  return <MessageBubble threadId={currentBot().threadId ?? ""} message={item().message!} onImageSettled={onImageSettled} />;
                }}
              </Each>
              <If when={replyPending()}><ThinkingIndicator color={currentBot().color} label={activityLabel()} /></If>
            </View>
          </View>
        </Scroll>
        <If when={showJumpToBottom()}>
          <View class="absolute bottom-1 self-center">
            <IconButton icon="chevronDown" label="回到底部" onPress={jumpToBottom} testID="chat-jump-to-bottom" />
          </View>
        </If>
      </View>

      <Composer />
      <FloatingHeader>
        <BotPill />
        <View class="absolute top-3.5" style={{ right: shareInset() }}>
          <If when={disconnected()}><Button label="重连" size="sm" onPress={connectAgent} testID="agent-reconnect" /></If>
        </View>
      </FloatingHeader>
    </View>
  );
}

function BotPill() {
  const hover = avatarHover();
  return (
    <View {...hover.handlers}>
      <Pressable
        onPress={() => setInfoPanel(!infoPanelOpen())}
        selected={infoPanelOpen()}
        accessibilityLabel={`查看 ${currentBot().name} 的信息`}
        testID="bot-pill"
        class="h-10 flex-row items-center gap-2 rounded-full border border-edge bg-card pl-2 pr-4 shadow-float hover:bg-secondary active:bg-chip"
      >
        <BotAvatar shape={currentBot().shape} color={currentBot().color} size={30} hover={hover} />
        <Text class="text-body font-medium text-foreground">{currentBot().name}</Text>
      </Pressable>
    </View>
  );
}
