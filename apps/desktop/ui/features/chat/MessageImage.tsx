import { computed, effect, Image, signal, Text, untracked, View, type ViewRef } from "nsh";
import type { ChatImage } from "../../../../../packages/agent/src/protocol";
import { openChatImagePreview } from "../../state/file-preview";
import { Button, measureRect, Pressable } from "../../components";
import { evictChatImage, getCachedChatImage, getPendingImagePreview, loadChatImage } from "../../state/chat-images";
import { connected } from "../../state/runtime";

export function MessageImage(props: {
  messageId: string;
  image: ChatImage;
  onSettled: () => void;
  threadId?: string | undefined;
  requestId?: string | undefined;
  imageIndex?: number | undefined;
  createdAt?: number | undefined;
  local?: boolean | undefined;
  localOnly?: boolean | undefined;
}) {
  const source = signal("");
  const failed = signal(false);
  const attempt = signal(0);
  const imageId = computed(() => props.image.id);
  const messageId = computed(() => props.messageId);
  let activeKey = "";
  let forceDataFallback = false;

  const showRetry = () => {
    evictChatImage(untracked(imageId));
    source.set("");
    failed.set(true);
    props.onSettled();
  };

  effect(() => {
    const ready = connected();
    const localOnly = Boolean(props.localOnly);
    const message = messageId();
    const image = imageId();
    const key = `${message}:${image}`;
    const cached = !forceDataFallback ? getCachedChatImage(image) : undefined;
    const optimistic = !forceDataFallback ? getPendingImagePreview(props.requestId, props.imageIndex ?? 0) : undefined;
    if (key !== activeKey) {
      activeKey = key;
      forceDataFallback = false;
      untracked(() => {
        const nextInitial = cached ?? optimistic ?? "";
        if (untracked(source) !== nextInitial) source.set(nextInitial);
        failed.set(false);
      });
    }
    attempt();
    if (cached) {
      if (untracked(source) !== cached) {
        untracked(() => {
          failed.set(false);
          source.set(cached);
        });
      }
      if (!localOnly) props.onSettled();
      return;
    }
    if (optimistic && !untracked(source)) {
      untracked(() => {
        failed.set(false);
        source.set(optimistic);
      });
    }
    if (localOnly || !ready) return;
    let active = true;
    untracked(() => failed.set(false));
    void loadChatImage({
      threadId: props.threadId ?? "",
      messageId: message,
      imageId: image,
      priority: props.createdAt ?? 0,
      local: props.local,
      forceData: forceDataFallback,
    }).then(
      (loaded) => {
        if (!active) return;
        if (!loaded) {
          showRetry();
          return;
        }
        if (untracked(source)) props.onSettled();
        else source.set(loaded);
      },
      (error: unknown) => {
        if (!active) return;
        if (error instanceof Error && error.message === "cancelled") return;
        showRetry();
      },
    );
    return () => { active = false; };
  });

  const handleImageError = () => {
    const current = untracked(source);
    const image = untracked(imageId);
    if (current.startsWith("file://") && !forceDataFallback) {
      forceDataFallback = true;
      evictChatImage(image);
      source.set("");
      attempt.set(attempt() + 1);
      return;
    }
    showRetry();
  };

  let boxRef: ViewRef | undefined;
  return <View ref={node => { boxRef = node; }} class="h-48 w-full items-center justify-center overflow-hidden rounded-control bg-card">
    {failed() ? <Button label="重试加载" variant="ghost" size="sm" disabled={!connected()} onPress={() => {
      forceDataFallback = false;
      evictChatImage(imageId());
      source.set("");
      attempt.set(attempt() + 1);
    }} /> : source() ? <Pressable class="h-full w-full" disabled={props.localOnly} accessibilityLabel={"预览已发送图片 " + props.image.name}
      onPress={() => { void measureRect(boxRef).then(rect => openChatImagePreview(props.messageId, props.image, rect)); }}><Image src={source()} class="h-full w-full object-contain"
      accessibilityLabel={props.image.name} testID={`chat-image-${props.messageId}`} onLoad={() => props.onSettled()} onError={handleImageError} /></Pressable>
      : <Text class="text-caption text-muted-foreground">{connected() ? "正在加载图片" : "等待连接后加载图片"}</Text>}
  </View>;
}
