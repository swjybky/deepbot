// Headless fixture for mobile chat bubble Markdown images with sourceForMessage, normalizeImageBlocks, and preview tap handling.
import { computed, effect, host, mount, Scroll, signal, Text, untracked, View } from "nsh";
import { TextView, type TextViewImage } from "nsh/base";
import type { PreviewRef, PreviewUpdate } from "../../packages/agent/src/preview.ts";
import { MarkdownImage } from "../desktop/ui/components/MarkdownImage";
import { Pressable } from "../desktop/ui/components/Pressable";
import { INLINE_IMAGE_MAX_HEIGHT } from "./ui/chat-images.ts";
import { prepareMobileMarkdown } from "./ui/markdown-document.ts";
import {
  createMarkdownImageLoader,
  markdownBubbleImageMaxWidth,
  resolveMessageImagePreview,
} from "./ui/markdown-preview.ts";

const fixturePngDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC";

type ImageRule = { name?: string; failOnce?: boolean; error?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const rawRules = isRecord(host.params.inlineImages) ? host.params.inlineImages : {};
const rules: Record<string, ImageRule> = {};
for (const [k, v] of Object.entries(rawRules)) {
  if (isRecord(v)) rules[k] = v as ImageRule;
}

const initialOnline = host.params.initialOnline === true;
const initialText = typeof host.params.markdown === "string" ? host.params.markdown : "";
const initialMessageId = typeof host.params.messageId === "string" ? host.params.messageId : "msg-1";

const failedOnce = new Set<string>();
const fetchRefs = signal<PreviewRef[]>([]);

const loader = createMarkdownImageLoader((ref: PreviewRef, update: PreviewUpdate) => {
  fetchRefs.set([...untracked(fetchRefs), ref]);
  let cancelled = false;
  update({ status: "loading", received: 1, total: 2 });
  const timer = setTimeout(() => {
    if (cancelled) return;
    if (ref.source.kind !== "messageImage") {
      update({ status: "error", message: "非消息图片请求" });
      return;
    }
    const key = ref.source.imageKey;
    const rule = rules[key];
    if (rule?.failOnce && !failedOnce.has(key)) {
      failedOnce.add(key);
      update({ status: "error", message: rule.error || "图片暂时不可用" });
      return;
    }
    if (rule?.error && !rule.failOnce) {
      update({ status: "error", message: rule.error });
      return;
    }
    update({
      status: "ready",
      file: {
        meta: {
          name: rule?.name || "image.png",
          kind: "image",
          mime: "image/png",
          bytes: 68,
          originalBytes: 68,
          truncated: false,
          version: "1",
        },
        content: fixturePngDataUrl,
      },
    });
  }, 10);
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}, 3);

function Fixture() {
  const online = signal(initialOnline);
  const bot = signal({ hostId: "host-pc", id: "xiaocai", epoch: 1, summary: "initial" });
  const msg = signal({ id: initialMessageId, text: initialText, time: 100 });
  const openedPreview = signal<string>("none");
  const alertText = signal("");

  const ownerIdentity = computed(() => JSON.stringify([bot().hostId, bot().id, bot().epoch, msg().id]));
  const markdownImageSource = computed(() => {
    ownerIdentity();
    const b = untracked(bot);
    const m = untracked(msg);
    return loader.sourceForMessage({
      ownerHostId: b.hostId,
      botId: b.id,
      ownerEpoch: b.epoch,
      messageId: m.id,
    });
  });
  const markdownText = computed(() => msg().text);
  const preparedMarkdown = computed(() => prepareMobileMarkdown(markdownText()));
  const readyMarkdownImages = new Set<string>();
  effect(() => {
    ownerIdentity();
    readyMarkdownImages.clear();
  });

  const button = (id: string, press: () => void) => (
    <Pressable testID={id} accessibilityLabel={id} onPress={press}>
      <Text class="text-body text-foreground">{id}</Text>
    </Pressable>
  );

  const normalizedBlockInfo = computed(() => {
    const doc = preparedMarkdown().document;
    if (!doc) return "markdown-raw";
    const first = doc.blocks[0];
    if (first?.type !== "paragraph") return "doc-other";
    return `doc-paragraph:${first.content.map((c) => c.type).join(",")}`;
  });

  return (
    <View class="flex-1 bg-background p-4">
      <View class="flex-row flex-wrap gap-2 pb-2">
        {button("go-online", () => online.set(true))}
        {button("go-offline", () => online.set(false))}
        {button("refresh-snapshot", () => {
          const b = untracked(bot);
          const m = untracked(msg);
          bot.set({ ...b, summary: b.summary + "!" });
          msg.set({ ...m, time: m.time + 1 });
        })}
        {button("clear-preview", () => openedPreview.set("none"))}
      </View>
      <Text testID="fetch-count" class="text-caption text-muted-foreground">{`fetches:${fetchRefs().length}`}</Text>
      <Text testID="fetch-kinds" class="text-caption text-muted-foreground">
        {`kinds:${fetchRefs().map((r) => r.source.kind).join(",")}`}
      </Text>
      <Text testID="normalized-info" class="text-caption text-muted-foreground">{`norm:${normalizedBlockInfo()}`}</Text>
      <Text testID="opened-preview" class="text-caption text-foreground">{`preview:${openedPreview()}`}</Text>
      <Text testID="alert-text" class="text-caption text-destructive">{`alert:${alertText()}`}</Text>
      <Scroll class="min-h-0 flex-1 pt-2">
        <View class="rounded-bubble bg-muted px-4 py-2.5" testID={`mobile-message-${msg().id}`}>
          <TextView
            markdown={preparedMarkdown().markdown}
            document={preparedMarkdown().document}
            testID={`mobile-message-markdown-${msg().id}`}
            links="report"
            renderImage={(image: TextViewImage) => (
              <MarkdownImage
                image={image}
                maxWidth={markdownBubbleImageMaxWidth(390)}
                maxHeight={INLINE_IMAGE_MAX_HEIGHT}
                source={markdownImageSource()}
                ready={online()}
                testID={image.alt ? `md-img-${image.alt}` : undefined}
                onStateChange={(src, loaded) => {
                  if (loaded) readyMarkdownImages.add(src);
                  else readyMarkdownImages.delete(src);
                }}
              />
            )}
            onImagePress={({ image }) => {
              if (!readyMarkdownImages.has(image.src)) return;
              const messageId = msg().id;
              void resolveMessageImagePreview(messageId, image.src, image.alt)
                .then((resolved) => {
                  if (resolved) {
                    openedPreview.set(JSON.stringify(resolved));
                  }
                })
                .catch(() => alertText.set("无法识别此图片引用"));
            }}
            classes={{
              root: "text-message font-medium text-foreground",
              paragraph: "text-message font-medium text-foreground",
              strong: "font-semibold",
              heading: "text-nav font-semibold text-foreground",
            }}
          />
        </View>
      </Scroll>
    </View>
  );
}

mount(Fixture);
