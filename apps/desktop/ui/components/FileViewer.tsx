import { Animated, AnimatedValue, cleanup, Clipboard, computed, effect, Image, keymap, nativeComponent, PanResponder, platform, reduceMotion, Scroll, signal, Text, untracked, Video, View, type NativeComponentRef, type VideoRef } from "nsh";
import { Slider, TextView } from "nsh/base";
import { isAvailable as hasDesktopWindow, titleBar, Window } from "nsh/desktop";
import { classifyTextFormat, type FileTextFormat, type PreviewState, type PreviewUpdate, type ViewedFile } from "../../../../packages/agent/src/protocol";
import { resolvePreviewDefaultAppAction } from "../state/file-preview";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { IconButton } from "./IconButton";
import { MarkdownImage, type MarkdownImageSource } from "./MarkdownImage";
import { sanitizeMarkdownDocument } from "./markdown-image";
import { CONTINUOUS_EASE, MOTION_MS } from "./motion";

function TextBody(p: { file: ViewedFile; maxImageWidth: number; markdownImageSource?: MarkdownImageSource | undefined; raw: boolean; doc: ReturnType<typeof sanitizeMarkdownDocument> }) {
  return (
    <If when={p.raw} else={<TextView document={p.doc} links="report" selectable testID="preview-markdown"
        renderImage={(image) => <MarkdownImage image={image} maxWidth={p.maxImageWidth} maxHeight={420} source={p.markdownImageSource} />}
        classes={{ root: "text-body text-foreground", heading1: "text-heading font-semibold", heading2: "text-title font-semibold",
          codeBlock: "rounded-control border border-edge bg-secondary p-2", tableHeaderCell: "font-semibold" }} />}>
      <View selectable><Text class="text-body text-foreground" testID="preview-raw">{p.file.content || "文件为空"}</Text></View>
    </If>
  );
}

const TEXT_FORMAT_LABELS: Record<FileTextFormat, string> = {
  markdown: "Markdown",
  json: "JSON",
  code: "代码",
  text: "纯文本",
};

function TextFile(p: {
  file: ViewedFile;
  maxImageWidth: number;
  markdownImageSource?: MarkdownImageSource | undefined;
  fill?: boolean | undefined;
  onDownload?: (() => void) | undefined;
  onOpenWithDefaultApp?: (() => void) | undefined;
}) {
  const md = p.file.meta.mime === "text/markdown" && !p.file.meta.truncated;
  const doc = md ? sanitizeMarkdownDocument(p.file.content, { html: false }) : null;
  const raw = signal(!doc), copied = signal("");
  const format: FileTextFormat = p.file.meta.mime === "text/markdown" ? "markdown" : classifyTextFormat(p.file.meta.name);
  const formatLabel = p.file.meta.truncated
    ? `${TEXT_FORMAT_LABELS[format]} · 仅显示文件开头，非全文`
    : md && !doc
      ? "Markdown · 结构复杂，已显示原文"
      : TEXT_FORMAT_LABELS[format];
  return <View class={p.fill ? "min-h-0 flex-1 gap-3" : "gap-3"} testID="library-preview-text">
    <View class="shrink-0 flex-row flex-wrap items-center justify-between gap-2">
      <Text class="text-label font-semibold text-muted-foreground" testID="preview-text-format">{formatLabel}</Text>
      <View class="flex-row flex-wrap gap-2">
        {doc ? <Button size="sm" label={raw() ? "查看排版" : "查看原文"} testID="preview-toggle-raw" onPress={() => raw.set(!raw())}/> : null}
        <Button size="sm" label={copied() || "复制原文"} testID="preview-copy" onPress={() => {
          void Clipboard.writeText(p.file.content).then(() => copied.set("已复制"), () => copied.set("请选中文本复制"));
        }}/>
        <If when={!!p.onOpenWithDefaultApp}><Button size="sm" label="使用默认应用打开" testID="preview-open-default" onPress={() => p.onOpenWithDefaultApp?.()} /></If>
        <If when={!!p.onDownload}><Button size="sm" label="下载到本地" testID="preview-download" onPress={() => p.onDownload?.()} /></If>
      </View>
    </View>
    {p.fill
      ? <Scroll class="min-h-0 flex-1"><TextBody file={p.file} maxImageWidth={p.maxImageWidth} markdownImageSource={p.markdownImageSource} raw={raw()} doc={doc} /></Scroll>
      : <TextBody file={p.file} maxImageWidth={p.maxImageWidth} markdownImageSource={p.markdownImageSource} raw={raw()} doc={doc} />}
  </View>;
}
export interface FileViewerNavigation {
  index: number;
  total: number;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
}

function NavigationControls(p: { navigation: FileViewerNavigation }) {
  return <>
    <IconButton icon="chevronLeft" label="上一张" testID="preview-image-prev" disabled={!p.navigation.canPrev} onPress={p.navigation.onPrev} />
    <Text class="px-1 text-label text-muted-foreground" testID="preview-image-position">{`${p.navigation.index + 1} / ${p.navigation.total}`}</Text>
    <IconButton icon="chevronRight" label="下一张" testID="preview-image-next" disabled={!p.navigation.canNext} onPress={p.navigation.onNext} />
  </>;
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
function Picture(p: {
  file: ViewedFile;
  identity: string;
  fill?: boolean | undefined;
  navigation?: FileViewerNavigation | undefined;
  onDownload?: (() => void) | undefined;
  onOpenWithDefaultApp?: (() => void) | undefined;
}) {
  const z = signal(1), x = signal(0), y = signal(0), failed = signal(false);
  const animZ = new AnimatedValue(1), animX = new AnimatedValue(0), animY = new AnimatedValue(0);
  let lastIdentity = untracked(() => p.identity);
  effect(() => {
    const identity = p.identity;
    if (identity === lastIdentity) return;
    lastIdentity = identity;
    untracked(() => {
      z.set(1); x.set(0); y.set(0);
      animZ.set(1); animX.set(0); animY.set(0);
      failed.set(false);
    });
  });
  const fullscreen = signal<"entering" | "active" | "exiting" | null>(null);
  const expanded = () => fullscreen() === "active" || fullscreen() === "exiting";
  // DeepBot uses hidden native chrome. NSH reports a zero-height title bar in system fullscreen.
  const windowFullscreen = () => titleBar().height === 0;
  let restoreWindow = false, cancelEntry = false;
  const exitFullscreen = () => {
    if (fullscreen() === "entering") {
      cancelEntry = true;
    } else if (fullscreen() === "active") {
      if (restoreWindow && windowFullscreen()) {
        fullscreen.set("exiting");
        Window.toggleFullScreen();
      } else {
        fullscreen.set(null);
      }
    }
  };
  const toggleFullscreen = () => {
    if (fullscreen()) {
      exitFullscreen();
      return;
    }
    restoreWindow = !windowFullscreen();
    cancelEntry = false;
    fullscreen.set(restoreWindow ? "entering" : "active");
    if (restoreWindow) Window.toggleFullScreen();
  };
  effect(() => {
    const mode = fullscreen();
    if (!mode) return;
    if (mode === "entering" && windowFullscreen()) {
      fullscreen.set("active");
      if (cancelEntry) exitFullscreen();
    } else if (mode !== "entering" && !windowFullscreen()) {
      fullscreen.set(null);
    }
  });
  effect(() => {
    if (fullscreen()) cleanup(keymap.bind("escape", exitFullscreen, { when: "always" }));
  });
  cleanup(() => {
    if (restoreWindow && fullscreen() === "active" && windowFullscreen()) Window.toggleFullScreen();
  });

  let width = 1, height = 1, startX = 0, startY = 0, pinch = 1;
  const clampPan = (a: number, b: number, scale = z()) => {
    const w = width * (scale - 1) / 2, h = height * (scale - 1) / 2;
    return {
      nx: w <= 0 ? 0 : clamp(a, -w, w),
      ny: h <= 0 ? 0 : clamp(b, -h, h),
    };
  };
  const pan = (a: number, b: number, scale = z(), animate = false) => {
    const { nx, ny } = clampPan(a, b, scale);
    x.set(nx); y.set(ny);
    if (!animate || reduceMotion()) {
      animX.set(nx); animY.set(ny);
    } else {
      void Animated.parallel([
        Animated.timing(animX, { toValue: nx, duration: MOTION_MS.desktop.zoom, easing: CONTINUOUS_EASE }),
        Animated.timing(animY, { toValue: ny, duration: MOTION_MS.desktop.zoom, easing: CONTINUOUS_EASE }),
      ]).start();
    }
  };
  const gesture = PanResponder.create({ onStartShouldSetPanResponder: () => z() > 1,
    onPanResponderGrant: () => { startX = x(); startY = y(); }, onPanResponderMove: (_, g) => pan(startX + g.dx, startY + g.dy) });
  const zoom = (n: number) => {
    const clamped = clamp(n, 1, 8);
    const next = clamped < 1.01 ? 1 : clamped;
    const { nx, ny } = clampPan(x(), y(), next);
    z.set(next);
    x.set(nx);
    y.set(ny);
    if (reduceMotion()) {
      animZ.set(next); animX.set(nx); animY.set(ny);
    } else {
      void Animated.parallel([
        Animated.timing(animZ, { toValue: next, duration: MOTION_MS.desktop.zoom, easing: CONTINUOUS_EASE }),
        Animated.timing(animX, { toValue: nx, duration: MOTION_MS.desktop.zoom, easing: CONTINUOUS_EASE }),
        Animated.timing(animY, { toValue: ny, duration: MOTION_MS.desktop.zoom, easing: CONTINUOUS_EASE }),
      ]).start();
    }
  };
  return <View class={expanded() ? "fixed inset-0 gap-3 bg-card pb-4" : p.fill ? "min-h-0 flex-1 gap-3" : "gap-3"}>
    <If when={!!p.onOpenWithDefaultApp || !!p.onDownload}>
      <View class={expanded() ? "shrink-0 flex-row items-center justify-end gap-2 px-4 pt-4" : "shrink-0 flex-row items-center justify-end gap-2"} testID="preview-image-actions">
        <If when={!!p.onOpenWithDefaultApp}><Button size="sm" label="使用默认应用打开" testID="preview-open-default" onPress={() => p.onOpenWithDefaultApp?.()} /></If>
        <If when={!!p.onDownload}><Button size="sm" label="下载到本地" testID="preview-download" onPress={() => p.onDownload?.()} /></If>
      </View>
    </If>
    <If when={!failed()} else={<View class={expanded() || p.fill ? "min-h-0 flex-1 items-center justify-center" : ""}>
      <Text class="text-body text-destructive">无法解码此图片</Text>
    </View>}>
      <View class={`${expanded() || p.fill ? "min-h-0 flex-1" : "h-72"} ${expanded() ? "" : "rounded-control"} w-full items-center justify-center overflow-hidden bg-secondary`}
        testID="preview-image-stage"
        onLayout={e => {
          width = e.bounds.size.width;
          height = e.bounds.size.height;
          if (hasDesktopWindow) pan(x(), y());
        }}
        {...gesture.panHandlers}
        onPinchStart={() => { pinch = z(); }} onPinchEnd={e => zoom(pinch * e.scale)}>
        <Image src={p.file.content} accessibilityLabel={p.file.meta.name} testID="library-preview-image" class="h-full w-full object-contain"
          style={{ pointerEvents: "none", transform: [{ translateX: animX }, { translateY: animY }, { scale: animZ }] }} onError={() => failed.set(true)} />
      </View>
    </If>
    <If when={!failed() || Boolean(p.navigation)}>
      <View class="shrink-0 flex-row flex-wrap items-center justify-center gap-2" testID="preview-image-controls">
        <If when={p.navigation}>{nav => <>
          <NavigationControls navigation={nav()} />
          <If when={!failed()}><View class="mx-1 h-4 w-px bg-divider" /></If>
        </>}</If>
        <If when={!failed()}>
          <IconButton icon="zoomOut" label="缩小" testID="preview-zoom-out" disabled={z() <= 1} onPress={() => zoom(z() / 1.5)} />
          <IconButton icon="zoomIn" label="放大" testID="preview-zoom-in" disabled={z() >= 8} onPress={() => zoom(z() * 1.5)} />
          {hasDesktopWindow ? <IconButton icon={fullscreen() ? "exitFullscreen" : "fullscreen"} label={fullscreen() ? "退出全屏" : "全屏"}
            testID="preview-fullscreen" disabled={fullscreen() === "exiting"} onPress={toggleFullscreen} /> : null}
          <IconButton icon="rotateCcw" label="复位" testID="preview-zoom-reset" disabled={z() <= 1 && x() === 0 && y() === 0} onPress={() => zoom(1)} />
          <Text class="ml-1 text-label text-muted-foreground" testID="preview-zoom-value">{Math.round(z() * 100) + "%" + (p.file.meta.scaled ? " · 显示副本已缩小" : "")}</Text>
        </If>
      </View>
    </If>
  </View>;
}
const PrivateVideo = nativeComponent<{ handle: string; paused: boolean }, {
  loaded: { duration: number }; tick: { currentTime: number }; ended: {}; failed: {};
}>("DeepBotPreviewVideo", { props: ["handle","paused"], events: ["loaded","tick","ended","failed"] });
const time = (n: number) => Math.floor(n / 60) + ":" + String(Math.floor(n % 60)).padStart(2, "0");
function Movie(p: { file: ViewedFile; fill?: boolean | undefined; onDownload?: (() => void) | undefined; onOpenWithDefaultApp?: (() => void) | undefined }) {
  const audio = () => p.file.meta.mime.startsWith("audio/");
  const paused = signal(true), duration = signal(0), position = signal(0), drag = signal<number | null>(null), error = signal("");
  let desktop: VideoRef | undefined, phone: NativeComponentRef | undefined;
  const seek = (n: number) => { desktop?.seek(n); phone?.command("seek", n); position.set(n); };
  const loaded = (e: { duration: number }) => { if (Number.isFinite(e.duration) && e.duration > 0) duration.set(e.duration); else error.set(audio() ? "音频不可定位" : "视频不可定位"); };
  const tick = (e: { currentTime: number }) => { if (drag() === null && Number.isFinite(e.currentTime)) position.set(e.currentTime); };
  const end = () => { paused.set(true); position.set(duration()); };
  const fail = () => { paused.set(true); error.set(audio() ? "当前设备无法解码此音频" : "当前设备无法解码此视频"); };
  return <View class={p.fill ? "min-h-0 flex-1 gap-3" : "gap-3"}>
    <If when={!!p.onOpenWithDefaultApp || !!p.onDownload}>
      <View class="shrink-0 flex-row items-center justify-end gap-2" testID="preview-video-actions">
        <If when={!!p.onOpenWithDefaultApp}><Button size="sm" label="使用默认应用打开" testID="preview-open-default" onPress={() => p.onOpenWithDefaultApp?.()} /></If>
        <If when={!!p.onDownload}><Button size="sm" label="下载到本地" testID="preview-download" onPress={() => p.onDownload?.()} /></If>
      </View>
    </If>
    <If when={!error()} else={<View class={p.fill ? "min-h-0 flex-1 items-center justify-center" : ""}>
      <Text class="text-body text-destructive">{error()}</Text>
    </View>}>
      <View class={p.fill ? "min-h-0 flex-1 gap-3" : "gap-3"}>
        <View class={`${p.fill ? "min-h-0 flex-1" : "h-64"} w-full items-center justify-center overflow-hidden rounded-control ${audio() ? "bg-secondary" : "bg-primary"}`}
          testID="preview-video-stage">
          <If when={audio()}>
            <View class="w-full items-center gap-2 px-4">
              <Icon name="waveform" size={32} />
              <Text class="line-clamp-1 text-label text-muted-foreground">{p.file.meta.name}</Text>
            </View>
          </If>
          {platform.os === "android" ?
            <PrivateVideo ref={n => { phone = n; }} handle={p.file.content} paused={paused()} class="h-full w-full bg-primary"
              onLoaded={loaded} onTick={tick} onEnded={end} onFailed={fail} /> :
            <Video ref={n => { desktop = n; }} src={p.file.content} controls={false} paused={paused()} class={audio() ? "absolute size-px opacity-0" : "h-full w-full object-contain bg-primary"} testID="library-preview-video"
              onLoad={loaded} onError={fail} onProgress={tick} onEnd={end} progressUpdateInterval={250}/>}
        </View>
        <View class="shrink-0 flex-row items-center gap-3" testID="preview-video-controls">
          <IconButton icon={paused() ? "play" : "pause"} label={paused() ? "播放" : "暂停"} testID="preview-play" disabled={!duration()} onPress={() => {
            if (paused() && position() >= duration()) seek(0); paused.set(!paused());
          }}/>
          <View class="min-w-0 flex-1">
            <Slider accessibilityLabel="播放进度" testID="preview-seek" value={drag() ?? position()} min={0} max={duration()} step={0}
              disabled={!duration()} trackClass="h-8 cursor-pointer justify-center px-2" indicatorClass="h-1.5 rounded-full bg-track"
              rangeClass="h-full rounded-full bg-primary" thumbClass="h-4 w-4 rounded-full border border-edge bg-card"
              onChange={e => { if (typeof e.value === "number") drag.set(e.value); }}
              onChangeEnd={e => { if (typeof e.value === "number") seek(e.value); drag.set(null); }}/>
          </View>
          <Text class="shrink-0 text-label text-muted-foreground" testID="preview-time">{time(drag() ?? position()) + " / " + time(duration())}</Text>
        </View>
      </View>
    </If>
  </View>;
}
/** Shared rendering only. Its caller owns navigation; its read lease ends on unmount or identity change. */
export function FileViewer(p: {
  identity: string;
  start(update: PreviewUpdate): () => void;
  markdownImageSource: MarkdownImageSource | undefined;
  fill?: boolean | undefined;
  frameless?: boolean | undefined;
  navigation?: FileViewerNavigation | undefined;
  onDownload?: (() => void) | undefined;
  onOpenWithDefaultApp?: (() => void) | undefined;
}) {
  const state = signal<PreviewState>({ status: "loading" }), attempt = signal(0), viewerWidth = signal(0);
  const hasNavigation = computed(() => Boolean(p.navigation));
  const openWithDefaultApp = computed(() => p.onOpenWithDefaultApp ?? resolvePreviewDefaultAppAction(p.identity));
  effect(() => {
    p.identity; attempt(); let active = true;
    const stop = untracked(() => { state.set({ status: "loading" }); return p.start(next => { if (active) state.set(next); }); });
    return () => { active = false; stop(); };
  });
  effect(() => {
    if (!hasNavigation()) return;
    cleanup(keymap.bind({
      left: () => {
        const nav = untracked(() => p.navigation);
        if (nav?.canPrev) nav.onPrev();
      },
      right: () => {
        const nav = untracked(() => p.navigation);
        if (nav?.canNext) nav.onNext();
      },
    }, { when: "notEditing" }));
  });
  const file = computed(() => { const s = state(); return s.status === "ready" ? s.file : null; });
  const failure = () => { const s = state(); return s.status === "error" ? s.message : ""; };
  const pct = () => { const s = state(); return s.status === "loading" && s.total ? Math.floor((s.received ?? 0) * 100 / s.total) : 0; };
  const progress = () => { const s = state(); return s.status === "loading" && s.received !== undefined; };
  const maxImageWidth = () => viewerWidth() > 32 ? Math.min(640, Math.max(160, viewerWidth() - 32)) : 320;
  const frameClass = p.frameless ? "gap-3" : "gap-3 rounded-card border border-edge bg-card p-4";
  return <View class={p.fill ? `min-h-0 flex-1 ${frameClass}` : frameClass} testID="file-viewer" onLayout={e => viewerWidth.set(e.bounds.size.width)}>
    <If when={state().status === "loading"}>
      <View class={p.fill ? "min-h-0 flex-1 items-center justify-center gap-3" : "gap-3"}>
        <Text class="text-body text-muted-foreground">{progress() ? `正在接收 · ${pct()}%` : "正在读取文件"}</Text>
        <If when={progress()}><View class={p.fill ? "h-1.5 w-full max-w-[320px] overflow-hidden rounded-full bg-track" : "h-1.5 overflow-hidden rounded-full bg-track"} role="progressbar">
          <View class="h-full bg-primary" style={{ width: `${pct()}%` }}/></View></If>
      </View>
    </If>
    <If when={!!failure()}>
      <View class={p.fill ? "min-h-0 flex-1 items-center justify-center gap-3" : "gap-3"} testID="preview-error">
        <Text class="text-body text-destructive">{failure()}</Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <Button size="sm" label="重试" onPress={() => attempt.set(attempt() + 1)}/>
          <If when={!!openWithDefaultApp()}><Button size="sm" label="使用默认应用打开" testID="preview-open-default" onPress={() => openWithDefaultApp()?.()} /></If>
          <If when={!!p.onDownload}><Button size="sm" label="下载到本地" testID="preview-download" onPress={() => p.onDownload?.()} /></If>
        </View>
      </View>
    </If>
    <If when={file()}>{f => f().meta.kind === "text" ? <TextFile file={f()} maxImageWidth={maxImageWidth()} markdownImageSource={p.markdownImageSource} fill={p.fill} onDownload={p.onDownload} onOpenWithDefaultApp={openWithDefaultApp()}/> : f().meta.kind === "image" ? <Picture file={f()} identity={p.identity} fill={p.fill} navigation={p.navigation} onDownload={p.onDownload} onOpenWithDefaultApp={openWithDefaultApp()}/> : <Movie file={f()} fill={p.fill} onDownload={p.onDownload} onOpenWithDefaultApp={openWithDefaultApp()}/>}</If>
    <If when={state().status !== "ready" ? p.navigation : undefined}>
      {nav => <View class="shrink-0 flex-row flex-wrap items-center justify-center gap-2" testID="preview-image-controls">
        <NavigationControls navigation={nav()} />
      </View>}
    </If>
  </View>;
}
