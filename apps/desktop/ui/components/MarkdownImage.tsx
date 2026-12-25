import { computed, effect, Image, signal, Text, untracked, View } from "nsh";
import type { TextViewImage } from "nsh/base";
import { parseMarkdownImageTarget, previewImageKey, type PreviewState, type PreviewUpdate, type ViewedFile } from "../../../../packages/agent/src/protocol";
import { Button } from "./Button";
import {
  evictMarkdownImage,
  fitMarkdownImageBox,
  getCachedMarkdownImage,
  getCachedMarkdownImageSize,
  rememberMarkdownImage,
  rememberMarkdownImageSize,
  type ImageBoxSize,
} from "./markdown-image";

export interface MarkdownImageSource {
  readonly scopeKey: string;
  /** True when `file://` or `http(s)://` URLs returned by this source remain valid after unmount/release. */
  readonly persistentFileUrls?: boolean | undefined;
  load(
    imageKey: string,
    update: PreviewUpdate,
    options?: { delivery?: "file" | "data"; src?: string; path?: string },
  ): () => void;
}

function canCacheViewedImage(file: ViewedFile, source: MarkdownImageSource): boolean {
  if (file.meta.kind !== "image" || !file.content) return false;
  if (file.content.startsWith("data:")) return true;
  return Boolean(
    source.persistentFileUrls &&
      (file.content.startsWith("file://") || /^https?:\/\//i.test(file.content)),
  );
}

function failureCaption(alt: string | undefined, reason: string): string {
  const cleanAlt = alt?.trim();
  return cleanAlt ? `${cleanAlt}：${reason}` : reason;
}

/**
 * Renders one Markdown image in place: web URLs load directly, local/remote owner files fetch
 * through the authenticated preview channel, and failures stay isolated to this image box.
 */
export function MarkdownImage(props: {
  image: TextViewImage;
  maxWidth: number;
  maxHeight: number;
  source?: MarkdownImageSource | undefined;
  ready?: boolean | undefined;
  onStateChange?: ((src: string, loaded: boolean) => void) | undefined;
  testID?: string | undefined;
}) {
  const state = signal<PreviewState>({ status: "loading" });
  const natural = signal<ImageBoxSize | null>(null);
  const attempt = signal(0);
  const forceData = signal(false);
  const webError = signal("");
  const webAttempt = signal(0);
  const refreshing = signal(false);
  const target = computed(() => parseMarkdownImageTarget(props.image.src));
  const sizeCacheKey = computed(() => {
    const parsed = target();
    if (parsed.kind === "web") return `web::${parsed.url}`;
    if (parsed.kind === "file") return `${props.source?.scopeKey ?? ""}::${props.image.src}`;
    return "";
  });
  let loadedKey = "";
  let loadedFromCache = false;

  effect(() => {
    const parsed = target();
    const src = props.image.src;
    const cacheKey = untracked(sizeCacheKey);
    const cachedSize = getCachedMarkdownImageSize(cacheKey);
    if (parsed.kind === "invalid") {
      loadedKey = "";
      loadedFromCache = false;
      untracked(() => {
        natural.set(null);
        webError.set("");
        state.set({ status: "error", message: parsed.reason });
        props.onStateChange?.(src, false);
      });
      return;
    }
    if (parsed.kind === "web") {
      webAttempt();
      loadedKey = "";
      loadedFromCache = false;
      untracked(() => {
        natural.set(cachedSize);
        webError.set("");
        state.set({ status: "loading" });
        props.onStateChange?.(src, false);
      });
      return;
    }
    const ready = props.ready ?? true;
    const scopeKey = props.source?.scopeKey ?? "";
    const hasSource = Boolean(props.source);
    const retryCount = attempt();
    const useData = forceData();
    const nextKey = `${scopeKey}::${src}::${retryCount}::${useData ? "data" : "auto"}::${hasSource}`;
    if (loadedKey === nextKey && untracked(state).status === "ready") return;
    const source = untracked(() => props.source);
    if (!source) {
      loadedKey = "";
      loadedFromCache = false;
      untracked(() => {
        natural.set(null);
        state.set({ status: "error", message: "无法加载内嵌图片" });
        props.onStateChange?.(src, false);
      });
      return;
    }
    const cachedFile = !useData && scopeKey ? getCachedMarkdownImage(cacheKey) : null;
    if (cachedFile) {
      loadedKey = nextKey;
      loadedFromCache = true;
      untracked(() => {
        natural.set(cachedSize);
        state.set({ status: "ready", file: cachedFile });
        props.onStateChange?.(src, true);
      });
      return;
    }
    if (!ready) {
      if (untracked(state).status === "ready") return;
      untracked(() => {
        natural.set(cachedSize);
        state.set({ status: "loading" });
        props.onStateChange?.(src, false);
      });
      return;
    }
    let active = true;
    let stopLoad: (() => void) | undefined;
    untracked(() => {
      loadedKey = "";
      loadedFromCache = false;
      natural.set(cachedSize);
      state.set({ status: "loading" });
      props.onStateChange?.(src, false);
      void previewImageKey(src).then(
        (imageKey) => {
          if (!active) return;
          if (!imageKey) {
            state.set({ status: "error", message: "无法识别图片路径" });
            return;
          }
          stopLoad = source.load(
            imageKey,
            (next) => {
              if (!active) return;
              if (next.status === "ready" && next.file.meta.kind !== "image") {
                loadedKey = "";
                loadedFromCache = false;
                state.set({ status: "error", message: "目标不是支持的图片格式" });
                props.onStateChange?.(src, false);
                return;
              }
              if (next.status === "ready") {
                loadedKey = nextKey;
                loadedFromCache = false;
                if (scopeKey && canCacheViewedImage(next.file, source)) {
                  rememberMarkdownImage(cacheKey, next.file);
                }
                props.onStateChange?.(src, true);
              } else if (next.status === "error") {
                loadedKey = "";
                loadedFromCache = false;
                props.onStateChange?.(src, false);
              }
              state.set(next);
            },
            { ...(useData ? { delivery: "data" as const } : {}), src, path: parsed.path },
          );
        },
        () => {
          if (!active) return;
          loadedKey = "";
          loadedFromCache = false;
          state.set({ status: "error", message: "无法解析图片引用" });
          props.onStateChange?.(src, false);
        },
      );
    });
    return () => {
      active = false;
      stopLoad?.();
    };
  });

  const retry = () => {
    const parsed = untracked(target);
    if (parsed.kind === "web") {
      webError.set("");
      webAttempt.set(untracked(webAttempt) + 1);
      refreshing.set(true);
      setTimeout(() => refreshing.set(false), 0);
      return;
    }
    evictMarkdownImage(untracked(sizeCacheKey));
    loadedKey = "";
    loadedFromCache = false;
    forceData.set(false);
    attempt.set(untracked(attempt) + 1);
  };

  const handleFileImageError = (content: string) => {
    const src = untracked(() => props.image.src);
    evictMarkdownImage(untracked(sizeCacheKey));
    if (loadedFromCache) {
      loadedFromCache = false;
      loadedKey = "";
      attempt.set(untracked(attempt) + 1);
      return;
    }
    if ((content.startsWith("file://") || /^https?:\/\//i.test(content)) && !untracked(forceData)) {
      loadedKey = "";
      forceData.set(true);
      return;
    }
    loadedKey = "";
    state.set({ status: "error", message: "无法解码此图片" });
    props.onStateChange?.(src, false);
  };

  const pct = () => {
    const s = state();
    return s.status === "loading" && s.total ? Math.floor(((s.received ?? 0) * 100) / s.total) : 0;
  };
  const hasProgress = () => {
    const s = state();
    return s.status === "loading" && s.received !== undefined && (s.total ?? 0) > 0;
  };
  const box = computed(() =>
    fitMarkdownImageBox(
      natural(),
      { width: props.image.width, height: props.image.height },
      props.maxWidth,
      props.maxHeight,
    ),
  );
  const altText = () => props.image.alt?.trim() || "";
  const isError = () => {
    const parsed = target();
    if (parsed.kind === "invalid") return true;
    if (parsed.kind === "web") return Boolean(webError());
    return state().status === "error";
  };
  const errorText = () => {
    const parsed = target();
    if (parsed.kind === "invalid") return parsed.reason;
    if (parsed.kind === "web") return webError();
    const s = state();
    return s.status === "error" ? s.message : "";
  };
  const canRetry = () => {
    const parsed = target();
    if (parsed.kind === "invalid") return false;
    if (parsed.kind === "file") return Boolean(props.source);
    return true;
  };
  const imageSrc = () => {
    const parsed = target();
    if (parsed.kind === "web" && !webError()) return parsed.url;
    const s = state();
    return parsed.kind === "file" && s.status === "ready" ? s.file.content : "";
  };
  const readyLabel = () => {
    const parsed = target();
    if (parsed.kind === "web") return altText() || parsed.url;
    const s = state();
    return altText() || (s.status === "ready" ? s.file.meta.name : "") || "图片";
  };
  const loadingMessage = () => {
    if (target().kind === "file" && props.ready === false) return "等待连接后加载图片";
    return hasProgress() ? `正在加载图片 · ${pct()}%` : "正在加载图片…";
  };

  return (
    <View class="my-1 max-w-full" testID={props.testID ?? "markdown-image-view"}>
      <If when={isError()}>
        <View
          class="max-w-full gap-1.5 rounded-control border border-edge bg-card px-3 py-2.5"
          style={{ width: Math.min(Math.max(160, props.maxWidth), 360) }}
          testID="markdown-image-error"
        >
          <Text class="text-label font-medium text-destructive">{failureCaption(altText(), errorText())}</Text>
          <If when={canRetry()}>
            <View class="items-start">
              <Button label="重试" variant="ghost" size="sm" onPress={retry} testID="markdown-image-retry" />
            </View>
          </If>
        </View>
      </If>
      <If when={!isError() && Boolean(imageSrc()) && !refreshing()}>
        <View
          class="max-w-full overflow-hidden rounded-control border border-edge bg-card"
          style={{ width: box().width, height: box().height }}
        >
          <Image
            src={imageSrc()}
            class="h-full w-full object-contain"
            accessibilityLabel={readyLabel()}
            testID="markdown-image-img"
            onLoad={(e) => {
              if (e.size.width > 0 && e.size.height > 0) {
                rememberMarkdownImageSize(untracked(sizeCacheKey), e.size);
                natural.set(e.size);
              }
            }}
            onError={(e) => {
              const parsed = untracked(target);
              if (parsed.kind === "web") {
                webError.set(e.message || "网页图片加载失败");
              } else {
                handleFileImageError(untracked(imageSrc));
              }
            }}
          />
        </View>
      </If>
      <If when={!isError() && (!imageSrc() || refreshing())}>
        <View
          class="max-w-full items-center justify-center gap-1 rounded-control border border-edge bg-secondary px-3 py-2.5"
          style={{ width: box().width, height: box().height }}
          testID="markdown-image-loading"
        >
          <Text class="text-label text-muted-foreground">{loadingMessage()}</Text>
          <If when={Boolean(altText())}>
            <Text class="line-clamp-1 text-caption text-muted-foreground">{altText()}</Text>
          </If>
        </View>
      </If>
    </View>
  );
}
