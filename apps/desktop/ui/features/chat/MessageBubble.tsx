import { Clipboard, computed, signal, Text, View, type ViewRef } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, IconButton, MarkdownText, UserAvatar } from "../../components";
import { accentColor, currentBot } from "../../state/bots";
import { notify } from "../../state/feedback";
import { discardPendingSend, retryPendingSend } from "../../state/pending-sends";
import { botFill } from "../../theme/avatar";
import { markdownImageSourceForMessage, openMessageImagePreview, openMessageLink } from "../../state/file-preview";
import { canSend, replyTarget, runtime } from "../../state/runtime";
import type { ChatMessage } from "../../state/types";
import { MessageImage } from "./MessageImage";
import { ChatFileRow } from "./ChatFileRow";

async function copyReply(text: string) {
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
  message: ChatMessage; threadId?: string; onImageSettled?: (messageId: string, index: number) => void;
  contentRef?: (node: ViewRef) => void; onGeometryChange?: () => void;
}) {
  const hovered = signal(false);
  const rowWidth = signal(0);
  // Every snapshot hands the bubble a new message object. Branches switch on these stable values so a refresh
  // updates the mounted texts instead of rebuilding them, which would drop a text selection made across them.
  const mine = computed(() => props.message.role === "user");
  const participant = computed(() => props.message.role === "participant");
  const markdown = computed(() => !mine() && !participant());
  const authorName = () => props.message.kind === "text" ? props.message.authorName ?? "" : "";
  const ownerIdentity = computed(() => {
    const s = runtime();
    const bot = s.bots.find((b) => b.id === currentBot().id);
    return JSON.stringify([bot?.homeHostId || s.localHost?.hostId || "", bot?.id ?? currentBot().id, bot?.ownerEpoch ?? 0]);
  });
  const imageSource = computed(() => {
    const [hostId, botId, epoch] = JSON.parse(ownerIdentity()) as [string, string, number];
    return markdownImageSourceForMessage(botId, props.message.id, hostId, epoch);
  });
  const maxImageWidth = computed(() => {
    const w = rowWidth();
    if (w <= 0) return 480;
    return Math.min(560, Math.max(160, Math.floor(Math.min(640, w * 0.85 - 80) - 30)));
  });
  const text = () => props.message.kind === "text" ? props.message.text : props.message.url;
  const images = () => props.message.kind === "text" ? props.message.images ?? [] : [];
  const files = () => props.message.kind === "text" ? props.message.files ?? [] : [];
  const hasFiles = computed(() => files().length > 0);
  const showText = computed(() => !!text() || (!images().length && !hasFiles()));
  const workTitle = () => !mine() && props.message.kind === "text" && props.message.workTitle ? singleLine(props.message.workTitle) : undefined;
  const hasWorkTitle = computed(() => !!workTitle());
  const replyText = () => props.message.kind === "text" && props.message.replyText ? singleLine(props.message.replyText) : undefined;
  const hasReplyText = computed(() => !!replyText());
  const reactions = () => props.message.kind === "text" ? props.message.reactions ?? [] : [];
  const hasReactions = computed(() => reactions().length > 0);
  const pendingStatus = () => props.message.kind === "text" ? props.message.pendingStatus : undefined;
  const isSending = computed(() => pendingStatus() === "sending");
  const isFailed = computed(() => pendingStatus() === "failed");
  const pendingError = () => props.message.kind === "text" ? (props.message.pendingError ?? "发送失败") : "";
  const requestId = () => props.message.kind === "text" ? (props.message.requestId ?? "") : "";
  const allowHoverActions = computed(() => hovered() && pendingStatus() === undefined);
  const retryDisabled = () => !canSend() || !!currentBot().readOnlyReason;
  const reply = () => {
    const message = props.message;
    const workId = message.kind === "text" ? message.workId : undefined;
    replyTarget.set({
      threadId: currentBot().threadId ?? "", messageId: message.id, text: singleLine(text()) || files()[0]?.name || (images().length ? "图片" : ""),
      ...(workId === undefined ? {} : { workId }),
    });
  };
  const showMore = () => {
    const body = text();
    void Menu.popup([{ label: "复制", onSelect: () => void copyReply(body) }]);
  };
  return <View class={`gap-1 ${mine() ? "items-end" : "items-start"}`} testID={`message-${props.message.id}`} onLayout={(e) => { rowWidth.set(e.bounds.size.width); props.onGeometryChange?.(); }}>
    <If when={participant()}><View class="flex-row items-center gap-1.5 px-1" testID={`message-author-${props.message.id}`}>
      <UserAvatar name={authorName()} size={18} />
      <Text class="text-caption font-semibold text-muted-foreground">{authorName()}</Text>
    </View></If>
    <If when={hasReplyText()}><View class={`${mine() ? "max-w-full flex-row-reverse" : "max-w-[85%] flex-row"} gap-2`}>
      <View class="min-w-0 max-w-[320px] shrink rounded-card border border-edge bg-secondary px-3 py-1.5" testID={`message-reply-${props.message.id}`}>
        <Text class="min-w-0 line-clamp-1 text-label text-muted-foreground">{replyText() ?? ""}</Text>
      </View>
      <View class={`shrink-0 ${mine() ? "w-8" : "w-[72px]"}`} />
    </View></If>
    <View class={`${mine() ? "max-w-full flex-row-reverse" : "max-w-[85%] flex-row"} items-center gap-2`} onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
      <View class={`min-w-0 max-w-[640px] shrink gap-2 rounded-[18px] px-[15px] py-2.5 ${mine() ? "" : participant() ? "border border-edge bg-card" : "bg-muted"}`} style={mine() ? { backgroundColor: botFill(accentColor()) } : undefined} testID={`message-content-${props.message.id}`} ref={(node) => props.contentRef?.(node)} onLayout={props.onGeometryChange}>
        <If when={hasWorkTitle()}><Text class="min-w-0 max-w-[320px] line-clamp-1 text-caption font-semibold text-muted-foreground" testID={`message-work-title-${props.message.id}`}>{`事项 · ${workTitle()}`}</Text></If>
        <If when={images().length}><View class="w-[360px] max-w-full min-w-0 gap-2">
          <Each of={images()} key="index">
            {(image, index) => <MessageImage messageId={props.message.id} image={image()}
              threadId={props.threadId}
              requestId={props.message.kind === "text" ? props.message.requestId : undefined}
              createdAt={props.message.kind === "text" ? props.message.createdAt : undefined}
              imageIndex={index()}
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
      <View class={`h-8 shrink-0 flex-row gap-2 ${mine() ? "w-8" : "w-[72px]"}`}>
        {allowHoverActions() ? <IconButton icon="reply" label="回复" variant="ghost" onPress={reply} testID={`reply-${props.message.id}`} /> : null}
        {allowHoverActions() && !mine() ? <IconButton icon="more" label="更多" variant="ghost" onPress={showMore} testID={`message-more-${props.message.id}`} /> : null}
      </View>
    </View>
    <If when={hasReactions()}><Text class="text-caption text-muted-foreground">{reactions().join(" ")}</Text></If>
  </View>;
}
