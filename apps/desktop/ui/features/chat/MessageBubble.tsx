import { Clipboard, computed, signal, Text, token, View, type ViewRef } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, Icon, IconButton, MarkdownText, UserAvatar } from "../../components";
import { accentColor, currentBot, currentBotOwner } from "../../state/bots";
import { notify } from "../../state/feedback";
import { discardPendingSend, retryPendingSend } from "../../state/pending-sends";
import { botAccentTone, botFill } from "../../theme/avatar";
import { markdownImageSourceForMessage, openMessageImagePreview, openMessageLink } from "../../state/file-preview";
import { canSend, replyTarget } from "../../state/runtime";
import type { ChatMessage } from "../../state/types";
import { buildMessageMoreMenuItems, resolveMessageJumpWork } from "../../state/work-context-menu";
import { MessageImage } from "./MessageImage";
import { ChatFileRow } from "./ChatFileRow";
import { formatMessageTime } from "./message-time";

async function copyReply(text: string): Promise<void> {
  try {
    await Clipboard.writeText(text);
    notify("success", "已复制回复");
  } catch (error) {
    notify("error", `复制失败：${String(error)}`);
  }
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function MessageBubble(props: {
  message: ChatMessage; threadId?: string; maxImageWidth?: number; onImageSettled?: (messageId: string, index: number) => void;
  contentRef?: (node: ViewRef) => void; onGeometryChange?: () => void;
}) {
  const hovered = signal(false);
  const menuOpen = signal(false);
  // Every snapshot hands the bubble a new message object. Branches switch on these stable values so a refresh
  // updates the mounted texts instead of rebuilding them, which would drop a text selection made across them.
  const mine = computed(() => props.message.role === "user");
  const participant = computed(() => props.message.role === "participant");
  const markdown = computed(() => !mine() && !participant());
  const authorName = () => props.message.authorName ?? "";
  const text = () => props.message.text;
  const imageSource = computed(() => {
    if (!markdown() || !text().includes("![")) return undefined;
    const { hostId, botId, epoch } = currentBotOwner();
    return markdownImageSourceForMessage(botId, props.message.id, hostId, epoch, props.message.createdAt);
  });
  const maxImageWidth = () => props.maxImageWidth ?? 480;
  const images = () => props.message.images ?? [];
  const files = () => props.message.files ?? [];
  const hasFiles = computed(() => files().length > 0);
  const showText = computed(() => !!text() || (!images().length && !hasFiles()));
  const canCopy = computed(() => !mine() && text().length > 0);
  const hasMore = computed(() =>
    !mine() &&
    (canCopy() ||
      Boolean(resolveMessageJumpWork(props.message, { threadId: props.threadId, isRemote: currentBot().isRemote }))),
  );
  const actionSlotWidth = () => (hasMore() ? "w-[68px]" : "w-8");
  const workTitle = () => !mine() && props.message.workTitle ? singleLine(props.message.workTitle) : undefined;
  const workRole = computed(() => (workTitle() ? (props.message.workRole ?? "receipt") : undefined));
  const isWorkDelivery = computed(() => workRole() === "delivery");
  const isWorkReceipt = computed(() => workRole() === "receipt");
  const workTone = computed(() => botAccentTone(accentColor()));
  const replyText = () => props.message.replyText ? singleLine(props.message.replyText) : undefined;
  const hasReplyText = computed(() => !!replyText());
  const reactions = () => props.message.reactions ?? [];
  const hasReactions = computed(() => reactions().length > 0);
  const pendingStatus = () => props.message.pendingStatus;
  const isSending = computed(() => pendingStatus() === "sending");
  const isFailed = computed(() => pendingStatus() === "failed");
  const pendingError = () => props.message.pendingError ?? "发送失败";
  const requestId = () => props.message.requestId ?? "";
  const allowHoverActions = computed(() => (hovered() || menuOpen()) && pendingStatus() === undefined);
  const timeLabel = computed(() => (allowHoverActions() ? formatMessageTime(props.message.createdAt) : ""));
  const retryDisabled = () => !canSend() || !!currentBot().readOnlyReason;
  const reply = () => {
    const message = props.message;
    const workId = message.workId;
    replyTarget.set({
      threadId: currentBot().threadId ?? "", messageId: message.id, text: singleLine(text()) || files()[0]?.name || (images().length ? "图片" : ""),
      ...(workId === undefined ? {} : { workId }),
    });
  };
  const showMore = () => {
    const body = text();
    const work = resolveMessageJumpWork(props.message, {
      threadId: props.threadId,
      isRemote: currentBot().isRemote,
    });
    const items = buildMessageMoreMenuItems({
      canCopy: canCopy(),
      onCopy: () => { void copyReply(body); },
      ...(work ? { work } : {}),
    });
    if (!items.length) return;
    menuOpen.set(true);
    void Menu.popup(items).finally(() => menuOpen.set(false));
  };
  return <View class={`w-full gap-1 ${mine() ? "items-end" : "items-start"}`} testID={`message-${props.message.id}`}>
    <If when={participant()}><View class="flex-row items-center gap-1.5 px-1" testID={`message-author-${props.message.id}`}>
      <UserAvatar name={authorName()} size={18} />
      <Text class="text-caption font-semibold text-muted-foreground">{authorName()}</Text>
    </View></If>
    <If when={hasReplyText()}><View class={`max-w-[85%] ${mine() ? "flex-row-reverse" : "flex-row"} gap-2`}>
      <View class="min-w-0 max-w-[320px] shrink rounded-card border border-edge bg-secondary px-3 py-1.5" testID={`message-reply-${props.message.id}`}>
        <Text class="min-w-0 line-clamp-1 text-label text-muted-foreground">{replyText() ?? ""}</Text>
      </View>
      <View class={`shrink-0 ${actionSlotWidth()}`} />
    </View></If>
    <View class={`w-full ${mine() ? "flex-row-reverse" : "flex-row"} items-center`}>
      <View
        class={`max-w-[85%] shrink-0 ${mine() ? "flex-row-reverse" : "flex-row"} items-center gap-2`}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
      >
        <View
          class={`min-w-0 max-w-[640px] shrink rounded-[18px] ${mine() ? "px-[15px] py-2.5" : isWorkDelivery() ? "overflow-hidden border bg-muted" : participant() ? "border border-edge bg-card px-[15px] py-2.5" : "bg-muted px-[15px] py-2.5"}`}
          style={mine() ? { backgroundColor: botFill(accentColor()) } : isWorkDelivery() ? { borderColor: workTone().border } : undefined}
          testID={`message-content-${props.message.id}`}
          ref={(node) => props.contentRef?.(node)}
          onLayout={props.onGeometryChange}
        >
          <If when={isWorkDelivery()}>
            <View
              class="min-w-0 flex-row items-center gap-2 border-b px-3.5 py-2"
              style={{ backgroundColor: workTone().surface, borderBottomColor: workTone().divider }}
              testID={`message-work-header-${props.message.id}`}
            >
              <View class="h-4 w-[3.5px] shrink-0 rounded-full" style={{ backgroundColor: workTone().bar }} />
              <View class="shrink-0"><Icon name="check" size={14} strokeWidth={2.4} color={workTone().ink} /></View>
              <Text class="min-w-0 max-w-[520px] shrink line-clamp-1 text-body font-bold" style={{ color: workTone().ink }} testID={`message-work-title-${props.message.id}`}>{`事项交付 · ${workTitle()}`}</Text>
            </View>
          </If>
          <View class={isWorkDelivery() ? "min-w-0 gap-2 px-[15px] py-2.5" : "min-w-0 gap-2"}>
            <If when={isWorkReceipt()}>
              <View
                class="min-w-0 max-w-full flex-row items-center gap-1.5 self-start rounded-full border border-edge bg-card px-2.5 py-0.5"
                testID={`message-work-tag-${props.message.id}`}
              >
                <View class="shrink-0"><Icon name="activity" size={11} strokeWidth={2} color={token("muted-foreground")} /></View>
                <Text class="min-w-0 max-w-[480px] shrink line-clamp-1 text-caption font-medium text-muted-foreground" testID={`message-work-title-${props.message.id}`}>{`事项动态 · ${workTitle()}`}</Text>
              </View>
            </If>
            <If when={images().length}><View class="w-[360px] max-w-full min-w-0 gap-2">
              <Each of={images()} key="index">
                {(image, index) => <MessageImage messageId={props.message.id} image={image()}
                  threadId={props.threadId}
                  requestId={props.message.requestId}
                  createdAt={props.message.createdAt}
                  imageIndex={index()}
                  local={!currentBot().isRemote}
                  localOnly={pendingStatus() !== undefined}
                  onSettled={() => props.onImageSettled?.(props.message.id, index())} />}
              </Each>
            </View></If>
            <If when={hasFiles()}><View class="min-w-0 gap-1.5" testID={`message-files-${props.message.id}`}>
              <Each of={files()} key="index">{file => <ChatFileRow name={file().name} />}</Each>
            </View></If>
            <If when={showText()}><If when={markdown()} else={<Text class={`text-message font-medium ${mine() ? "text-primary-foreground" : "text-foreground"}`}>{text()}</Text>}>
              <MarkdownText
                text={text()}
                imageSource={imageSource()}
                imageReady={canSend()}
                maxImageWidth={maxImageWidth()}
                onLinkPress={(url, action) => { void openMessageLink(props.message.id, url, action); }}
                onImagePress={(image) => { void openMessageImagePreview(props.message.id, image.src, image.alt); }}
                testID={`message-markdown-${props.message.id}`}
              />
            </If></If>
            <If when={isSending()}><Text class="text-caption text-primary-foreground opacity-80" testID={`pending-sending-${requestId()}`}>正在发送…</Text></If>
            <If when={isFailed()}><View class="gap-1.5 rounded-control bg-card/90 px-2.5 py-2" testID={`pending-failed-${requestId()}`}>
              <Text class="text-caption text-destructive">{pendingError()}</Text>
              <View class="flex-row gap-2">
                <Button label="重试" variant="ghost" size="sm" disabled={retryDisabled()} testID={`pending-retry-${requestId()}`} onPress={() => { if (requestId()) retryPendingSend(requestId()); }} />
                <Button label="移除" variant="ghost" size="sm" testID={`pending-discard-${requestId()}`} onPress={() => { if (requestId()) discardPendingSend(requestId()); }} />
              </View>
            </View></If>
          </View>
        </View>
        <View class={`h-8 shrink-0 flex-row items-center gap-1 ${actionSlotWidth()} ${mine() ? "justify-end" : ""}`}>
          {allowHoverActions() ? <IconButton icon="reply" label="回复" variant="ghost" onPress={reply} testID={`reply-${props.message.id}`} /> : null}
          {allowHoverActions() && hasMore() ? <IconButton icon="more" label="更多" variant="ghost" onPress={showMore} testID={`message-more-${props.message.id}`} /> : null}
        </View>
      </View>
      {allowHoverActions() && timeLabel() ? (
        <View class={`min-w-0 shrink ${mine() ? "pr-1.5" : "pl-1.5"}`}>
          <Text class="line-clamp-1 text-caption text-faint-foreground" testID={`message-time-${props.message.id}`}>{timeLabel()}</Text>
        </View>
      ) : null}
    </View>
    <If when={hasReactions()}><Text class="text-caption text-muted-foreground">{reactions().join(" ")}</Text></If>
  </View>;
}
