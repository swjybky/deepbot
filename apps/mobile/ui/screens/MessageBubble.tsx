import { computed, effect, Image, signal, Text, token, untracked, View, type ViewRef } from "nsh";
import { TextView, type TextViewImage } from "nsh/base";
import { linkPath, previewLinkKey } from "../../../../packages/agent/src/preview";
import type { ChatImage } from "../../../../packages/agent/src/protocol";
import { Icon } from "../../../desktop/ui/components/Icon";
import { MarkdownImage } from "../../../desktop/ui/components/MarkdownImage";
import { measureRect } from "../../../desktop/ui/components/motion";
import { PulsingDots } from "../../../desktop/ui/components/PulsingDots";
import { botAccentTone, botFill } from "../../../desktop/ui/theme/avatar";
import { fitChatImageBox, INLINE_IMAGE_MAX_HEIGHT, inlineImageMaxWidth, type ChatImageState, type ImageDimensions } from "../chat-images";
import * as m from "../client";
import { prepareMobileMarkdown } from "../markdown-document";
import { fileLinkDisplayName, markdownBubbleImageMaxWidth, resolveMessageImagePreview } from "../markdown-preview";
import { resolveMessageWorkBadge } from "../messages";
import { hasBlockMarkdown } from "../text";
import { ChatFileLabel } from "./shared";

function WorkDeliveryHeader(props: {
  label: string;
  accent: string;
  headerTestID?: string;
  titleTestID?: string;
}) {
  const tone = computed(() => botAccentTone(props.accent));
  return (
    <View
      class="min-w-0 flex-row items-center gap-2 border-b px-3.5 py-2"
      style={{ backgroundColor: tone().surface, borderBottomColor: tone().divider }}
      testID={props.headerTestID}
    >
      <View class="h-4 w-[3.5px] shrink-0 rounded-full" style={{ backgroundColor: tone().bar }} />
      <View class="shrink-0">
        <Icon name="check" size={14} strokeWidth={2.4} color={tone().ink} />
      </View>
      <Text
        class="min-w-0 shrink line-clamp-1 text-body font-bold"
        style={{ color: tone().ink }}
        testID={props.titleTestID}
      >
        {props.label}
      </Text>
    </View>
  );
}

function WorkReceiptTag(props: {
  label: string;
  insetForImages?: boolean;
  tagTestID?: string;
  titleTestID?: string;
}) {
  return (
    <View
      class={`min-w-0 max-w-full flex-row items-center gap-1.5 self-start rounded-full border border-edge bg-card px-2.5 py-0.5 ${props.insetForImages ? "mx-2 mt-0.5" : ""}`}
      testID={props.tagTestID}
    >
      <View class="shrink-0">
        <Icon name="activity" size={11} strokeWidth={2} color={token("muted-foreground")} />
      </View>
      <Text
        class="min-w-0 shrink line-clamp-1 text-caption font-medium text-muted-foreground"
        testID={props.titleTestID}
      >
        {props.label}
      </Text>
    </View>
  );
}

function Attachment(p: {
  hostId: string;
  botId: string;
  messageId: string;
  createdAt: number;
  image: ChatImage;
  maxWidth: number;
  maxHeight: number;
  imageOnly: boolean;
  singlePureImage: boolean;
  mine: boolean;
  online: boolean;
  onLongPress: (e: { pagePosition: { y: number } }) => void;
}) {
  const state = signal<ChatImageState>({ status: "loading" });
  const natural = signal<ImageDimensions | null>(null);
  const attempt = signal(0);
  let loadedKey = "";

  effect(() => {
    const hostId = p.hostId;
    const botId = p.botId;
    const botRef = { hostId, id: botId };
    const messageId = p.messageId;
    const image = p.image;
    const online = p.online;
    const retryAttempt = attempt();
    const key = `${hostId}:${botId}:${messageId}:${image.id}`;
    if (loadedKey === key && untracked(state).status === "ready") return;
    const cached = m.getCachedChatImage(botRef, image.id);
    if (cached) {
      loadedKey = key;
      untracked(() => {
        if (cached.dimensions) natural.set(cached.dimensions);
        state.set({ status: "ready", entry: cached });
      });
      return;
    }
    if (!online) {
      untracked(() => {
        natural.set(null);
        state.set({ status: "loading" });
      });
      return;
    }
    void retryAttempt;
    loadedKey = "";
    let active = true;
    let stopLoad: (() => void) | undefined;
    untracked(() => {
      natural.set(null);
      stopLoad = m.loadChatImageInline(botRef, messageId, image, p.createdAt, next => {
        if (!active) return;
        if (next.status === "ready") {
          loadedKey = key;
          if (next.entry.dimensions) natural.set(next.entry.dimensions);
        } else if (next.status === "error") {
          loadedKey = "";
        }
        state.set(next);
      });
    });
    return () => {
      active = false;
      stopLoad?.();
    };
  });

  const box = computed(() =>
    fitChatImageBox(natural(), {
      maxWidth: p.maxWidth,
      maxHeight: p.maxHeight,
    }),
  );
  const radiusClass = () =>
    p.singlePureImage
      ? p.mine
        ? "rounded-bubble rounded-br-[6px]"
        : "rounded-bubble rounded-bl-[6px]"
      : "rounded-control";
  let thumbRef: ViewRef | undefined;
  const openPreview = () => {
    const uri = readyEntry()?.uri;
    void measureRect(thumbRef).then(rect => {
      m.showFile(p.image.name, { kind: "chatImage", messageId: p.messageId, imageId: p.image.id }, { sourceRect: rect, previewSrc: uri });
    });
  };
  const retry = () => {
    loadedKey = "";
    m.evictChatImage({ hostId: p.hostId, id: p.botId }, p.image.id);
    natural.set(null);
    state.set({ status: "loading" });
    attempt.set(untracked(attempt) + 1);
  };
  const readyEntry = () => {
    const s = state();
    return s.status === "ready" ? s.entry : null;
  };
  const errorMessage = () => {
    const s = state();
    return s.status === "error" ? s.message : "";
  };
  const shortId = () => p.image.id.slice(0, 8);

  return (
    <View class="max-w-full">
      <If when={readyEntry()}>
        {entry => (
          <View
            ref={n => { thumbRef = n; }}
            role="button"
            accessible
            accessibilityLabel={`放大图片 ${p.image.name}`}
            testID={`mobile-chat-image-${p.messageId}-${shortId()}`}
            onPress={openPreview}
            onLongPress={p.onLongPress}
            class={`overflow-hidden ${radiusClass()} ${p.imageOnly ? "border border-edge bg-card" : "bg-card"}`}
            style={{ width: box().width, height: box().height }}
          >
            <Image
              src={entry().uri}
              accessibilityLabel={p.image.name}
              fadeDuration={0}
              class="h-full w-full object-contain"
              onLoad={e => {
                if (e.size.width > 0 && e.size.height > 0) {
                  const dims = { width: e.size.width, height: e.size.height };
                  natural.set(dims);
                  m.updateChatImageDimensions({ hostId: p.hostId, id: p.botId }, p.image.id, dims);
                }
              }}
              onError={() => {
                loadedKey = "";
                m.evictChatImage({ hostId: p.hostId, id: p.botId }, p.image.id);
                natural.set(null);
                state.set({ status: "error", message: "无法解码此图片" });
              }}
            />
          </View>
        )}
      </If>
      <If when={errorMessage()}>
        {msg => (
          <View
            role="button"
            accessible
            accessibilityLabel={`重新加载图片 ${p.image.name}`}
            testID={`mobile-chat-image-error-${p.messageId}-${shortId()}`}
            onPress={retry}
            onLongPress={p.onLongPress}
            class={`items-center justify-center gap-1.5 px-3 py-3 ${radiusClass()} border border-edge bg-card`}
            style={{ width: Math.min(p.maxWidth, 200), minHeight: 112 }}
          >
            <Text class="text-center text-caption text-destructive">{msg()}</Text>
            <View class="rounded-full border border-edge bg-secondary px-3 py-1">
              <Text class="text-caption font-medium text-foreground">点击重试</Text>
            </View>
          </View>
        )}
      </If>
      <If when={state().status === "loading"}>
        <View
          accessible
          accessibilityLabel={p.online ? `正在加载图片 ${p.image.name}` : `等待连接后加载图片 ${p.image.name}`}
          testID={`mobile-chat-image-loading-${p.messageId}-${shortId()}`}
          onLongPress={p.onLongPress}
          class={`items-center justify-center gap-2 px-3 py-3 ${radiusClass()} border border-edge bg-secondary`}
          style={{ width: Math.min(p.maxWidth, 200), height: 150 }}
        >
          <If when={p.online}>
            <PulsingDots color={token("faint-foreground")} testID={`mobile-chat-image-dots-${p.messageId}-${shortId()}`} />
          </If>
          <Text class="text-center text-caption text-muted-foreground">
            {p.online ? "正在加载图片…" : "等待连接后加载图片"}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function MobileMessageBubble(props: {
  msg: m.Line;
  bot: m.BotItem;
  online: boolean;
  listWidth: number;
  accent: string;
  replySummary?: string;
  selected?: boolean;
  onLongPress: (line: m.Line, node: ViewRef | undefined, pressY: number) => void;
  resultRef: (node: ViewRef) => void;
}) {
  let bubbleRef: ViewRef | undefined;
  const isMine = computed(() => props.msg.mine);
  const isPerson = computed(() => isMine() || !!props.msg.authorName);
  const hasReply = computed(() => !!props.replySummary);
  const workBadge = computed(() => resolveMessageWorkBadge(props.msg));
  const hasWorkTitle = computed(() => workBadge() !== null);
  const isWorkDelivery = computed(() => workBadge()?.role === "delivery");
  const isWorkReceipt = computed(() => workBadge()?.role === "receipt");
  const workTone = computed(() => botAccentTone(props.accent));
  const hasText = computed(() => !!props.msg.text);
  const images = () => props.msg.images ?? [];
  const files = () => props.msg.files ?? [];
  const hasImages = computed(() => images().length > 0);
  const hasFiles = computed(() => files().length > 0);
  const imageOnly = computed(() => hasImages() && !hasFiles() && !hasText() && !hasWorkTitle());
  const imageMaxWidth = computed(() => inlineImageMaxWidth(props.listWidth, imageOnly()));
  const ownerIdentity = computed(() => JSON.stringify([props.bot.hostId, props.bot.id, props.bot.epoch, props.msg.id]));
  const markdownImageSource = computed(() => {
    ownerIdentity();
    return m.markdownImageSourceForMessage(
      untracked(() => props.bot),
      untracked(() => props.msg.id),
    );
  });
  const markdownImageMaxWidth = computed(() => markdownBubbleImageMaxWidth(props.listWidth));
  const markdownText = computed(() => (isPerson() ? "" : props.msg.text));
  const blockMarkdown = computed(() => !isPerson() && hasBlockMarkdown(props.msg.text));
  const preparedMarkdown = computed(() => (markdownText() ? prepareMobileMarkdown(markdownText()) : null));
  const readyMarkdownImages = new Set<string>();
  effect(() => {
    ownerIdentity();
    readyMarkdownImages.clear();
  });
  const bubbleClass = () => {
    if (imageOnly()) {
      return `max-w-[85%] gap-1.5 ${isMine() ? "self-end items-end" : "self-start items-start"}`;
    }
    if (isWorkDelivery()) {
      return `max-w-[85%] self-start overflow-hidden rounded-bubble rounded-bl-[6px] border bg-muted ${blockMarkdown() ? "w-[85%]" : ""}`;
    }
    const padding = hasImages() ? "p-2" : "px-4 py-2.5";
    return `max-w-[85%] gap-2 rounded-bubble ${padding} ${isMine() ? "self-end rounded-br-[6px]" : `self-start rounded-bl-[6px] bg-muted ${blockMarkdown() ? "w-[85%]" : ""}`}`;
  };
  const bubbleStyle = () => ({
    ...(!imageOnly() && isMine() ? { backgroundColor: botFill(props.accent) } : {}),
    ...(!imageOnly() && isWorkDelivery() ? { borderColor: workTone().border } : {}),
    ...(props.selected ? { opacity: 0 } : {}),
  });
  return <View class={`w-full gap-1 ${isMine() ? "items-end" : "items-start"}`} testID={`mobile-message-row-${props.msg.id}`}>
    <If when={!!props.msg.authorName}><Text class="px-1 text-caption font-semibold text-muted-foreground">{props.msg.authorName}</Text></If>
    <If when={hasReply()}><View class="max-w-[78%] rounded-[14px] border border-edge bg-secondary px-3 py-1.5" testID={`mobile-message-reply-${props.msg.id}`}>
      <Text class="line-clamp-1 text-meta text-muted-foreground">{props.replySummary ?? ""}</Text>
    </View></If>
    <View
      ref={n => { bubbleRef = n; if (props.msg.kind === "result") props.resultRef(n); }}
      testID={`mobile-message-${props.msg.id}`}
      onLongPress={e => props.onLongPress(props.msg, bubbleRef, e.pagePosition.y)}
      class={bubbleClass()}
      style={bubbleStyle()}>
      <If when={isWorkDelivery()}>
        <WorkDeliveryHeader
          label={workBadge()?.label ?? ""}
          accent={props.accent}
          headerTestID={`mobile-message-work-header-${props.msg.id}`}
          titleTestID={`mobile-message-work-title-${props.msg.id}`}
        />
      </If>
      <View class={isWorkDelivery() ? (hasImages() ? "min-w-0 max-w-full gap-2 p-2" : "min-w-0 max-w-full gap-2 px-4 py-2.5") : imageOnly() ? "min-w-0 max-w-full gap-1.5" : "min-w-0 max-w-full gap-2"}>
      <If when={isWorkReceipt()}>
        <WorkReceiptTag
          label={workBadge()?.label ?? ""}
          insetForImages={hasImages()}
          tagTestID={`mobile-message-work-tag-${props.msg.id}`}
          titleTestID={`mobile-message-work-title-${props.msg.id}`}
        />
      </If>
      <If when={hasImages()}><View class="gap-1.5">
        <Each of={images()} key={i => i.id}>{i => <Attachment
          hostId={props.bot.hostId}
          botId={props.bot.id}
          messageId={props.msg.id}
          createdAt={props.msg.time}
          image={i()}
          maxWidth={imageMaxWidth()}
          maxHeight={INLINE_IMAGE_MAX_HEIGHT}
          imageOnly={imageOnly()}
          singlePureImage={imageOnly() && images().length === 1}
          mine={isMine()}
          online={props.online}
          onLongPress={e => props.onLongPress(props.msg, bubbleRef, e.pagePosition.y)}
        />}</Each>
      </View></If>
      <If when={hasFiles()}><View class="min-w-0 gap-1.5">
        <Each of={files()} key="index">{file => <ChatFileLabel name={file().name}/>}</Each>
      </View></If>
      <If when={hasText()}><View class={hasImages() ? "px-2 pb-0.5" : undefined}><If when={isPerson()} else={<TextView
        markdown={preparedMarkdown()?.markdown}
        document={preparedMarkdown()?.document}
        testID={`mobile-message-markdown-${props.msg.id}`}
        links="report"
        renderImage={(image: TextViewImage) => (
          <MarkdownImage
            image={image}
            maxWidth={markdownImageMaxWidth()}
            maxHeight={INLINE_IMAGE_MAX_HEIGHT}
            source={markdownImageSource()}
            ready={props.online}
            onStateChange={(src, loaded) => {
              if (loaded) readyMarkdownImages.add(src);
              else readyMarkdownImages.delete(src);
            }}
          />
        )}
        onImagePress={({ image }) => {
          if (!readyMarkdownImages.has(image.src)) return;
          const messageId = props.msg.id, bot = m.selected();
          if (!bot) return;
          void resolveMessageImagePreview(messageId, image.src, image.alt).then(resolved => {
            if (resolved && m.selected()?.id === bot.id && m.selected()?.hostId === bot.hostId && m.page() === "chat") {
              m.showFile(resolved.name, resolved.source);
            }
          }).catch(() => m.alert.set("无法识别此图片引用"));
        }}
        onLinkPress={e => {
          const path = linkPath(e.url), messageId = props.msg.id, bot = m.selected();
          if (!path || !bot) return;
          const linkName = fileLinkDisplayName(path);
          void previewLinkKey(e.url).then(linkKey => {
            if (m.selected()?.id === bot.id && m.selected()?.hostId === bot.hostId && m.page() === "chat") {
              m.openMessageFileLink(linkName, messageId, linkKey);
            }
          }).catch(() => m.alert.set("无法识别文件链接"));
        }}
        classes={{ root: "text-message font-medium text-foreground",
          paragraph: "text-message font-medium text-foreground", strong: "font-semibold", heading: "text-nav font-semibold text-foreground",
          link: "text-message font-medium text-foreground underline" }} />}>
        <Text class={`text-message font-medium ${isMine() ? "text-white" : "text-foreground"}`}>{props.msg.text}</Text></If></View></If>
      </View>
    </View>
  </View>;
}

export function FloatingMessagePreview(props: {
  msg: m.Line;
  accent: string;
  maxBubbleHeight: number;
  maxLines: number;
  truncated: boolean;
  previewText: string;
  onHeight: (height: number) => void;
}) {
  const isMine = computed(() => props.msg.mine);
  const isPerson = computed(() => isMine() || !!props.msg.authorName);
  const workBadge = computed(() => resolveMessageWorkBadge(props.msg));
  const isWorkDelivery = computed(() => workBadge()?.role === "delivery");
  const isWorkReceipt = computed(() => workBadge()?.role === "receipt");
  const workTone = computed(() => botAccentTone(props.accent));
  const imageCount = computed(() => props.msg.images?.length ?? 0);
  const hasText = computed(() => !!props.msg.text);
  const isTruncated = computed(() => props.truncated);
  const displayPreview = () => props.previewText || props.msg.text;
  const previewClass = () => {
    const widthClass = isTruncated() ? "max-w-[82%]" : "max-w-[85%]";
    if (isWorkDelivery()) {
      return `${widthClass} self-start overflow-hidden rounded-bubble rounded-bl-[6px] border bg-muted shadow-popover ${!isTruncated() && hasBlockMarkdown(props.msg.text) ? "w-[85%]" : ""}`;
    }
    return `${widthClass} gap-2 rounded-bubble px-4 py-2.5 shadow-popover ${isMine() ? "self-end rounded-br-[6px]" : `self-start rounded-bl-[6px] bg-muted ${!isTruncated() && hasBlockMarkdown(props.msg.text) ? "w-[85%]" : ""}`}`;
  };
  return <View
    testID="mobile-message-menu-preview"
    onLayout={e => props.onHeight(e.bounds.size.height)}
    class={previewClass()}
    android={{ elevation: 10 }}
    style={{
      maxHeight: props.maxBubbleHeight,
      overflow: "hidden",
      pointerEvents: "none",
      ...(isMine() ? { backgroundColor: botFill(props.accent) } : {}),
      ...(isWorkDelivery() ? { borderColor: workTone().border } : {}),
    }}
  >
    <If when={isWorkDelivery()}>
      <WorkDeliveryHeader
        label={workBadge()?.label ?? ""}
        accent={props.accent}
        headerTestID="mobile-message-menu-work-header"
        titleTestID="mobile-message-menu-work-title"
      />
    </If>
    <View class={isWorkDelivery() ? "min-w-0 max-w-full gap-2 px-4 py-2.5" : "min-w-0 max-w-full gap-2"}>
      <If when={!!props.msg.authorName}><Text class="text-caption font-semibold text-muted-foreground">{props.msg.authorName}</Text></If>
      <If when={isWorkReceipt()}>
        <WorkReceiptTag
          label={workBadge()?.label ?? ""}
          tagTestID="mobile-message-menu-work-tag"
          titleTestID="mobile-message-menu-work-title"
        />
      </If>
      <If when={imageCount() > 0}><View class="flex-row items-center gap-1.5">
        <Icon name="image" size={16} color={isMine() ? token("primary-foreground") : token("muted-foreground")} />
        <Text class={`text-meta font-medium ${isMine() ? "text-white" : "text-muted-foreground"}`}>{imageCount() > 1 ? `${imageCount()} 张图片` : "图片"}</Text>
      </View></If>
      <If when={hasText()}><If when={isTruncated()} else={
        <If when={isPerson()} else={<TextView markdown={props.msg.text} links="report" classes={{ root: "text-message font-medium text-foreground",
          paragraph: "text-message font-medium text-foreground", strong: "font-semibold", heading: "text-nav font-semibold text-foreground",
          link: "text-message font-medium text-foreground underline" }} />}>
          <Text class={`text-message font-medium ${isMine() ? "text-white" : "text-foreground"}`}>{props.msg.text}</Text>
        </If>
      }>
        <Text
          testID="mobile-message-menu-preview-text"
          style={{ numberOfLines: props.maxLines, textOverflow: "ellipsis" }}
          class={`text-message font-medium ${isMine() ? "text-white" : "text-foreground"}`}
        >
          {displayPreview()}
        </Text>
      </If></If>
    </View>
  </View>;
}
