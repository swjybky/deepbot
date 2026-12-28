import { Animated, AnimatedValue, cleanup, effect, lifecycle, PanResponder, reduceMotion, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { Tab, Tabs } from "nsh/base";
import type { FileInspectResult } from "../../../../packages/agent/src/preview";
import type { PanelTab } from "../../../../packages/agent/src/protocol";
import { FileViewer } from "../../../desktop/ui/components/FileViewer";
import { Icon } from "../../../desktop/ui/components/Icon";
import { computeFlip, CONTINUOUS_EASE, DirectionalPane, type ScreenRect } from "../../../desktop/ui/components/motion";
import { PeerPanel } from "../../../desktop/ui/components/PeerPanel";
import { Pressable } from "../../../desktop/ui/components/Pressable";
import { resolveBotBloub, type BloubAvatarPreset, type BloubPhase1MaterialId } from "../../../desktop/ui/theme/avatar";
import * as m from "../client";
import { MobileBloubPicker } from "../components/MobileBloubPicker";
import { Action, Avatar, Back, detailStageProgress, HeaderBar, MOBILE_MOTION_MS, Notice, round, safeBottom, safeLeft, safeRight, safeTop } from "./shared";

const tabs: { key: PanelTab; label: string }[] = [
  { key: "activity", label: "动态" },
  { key: "library", label: "资料库" },
  { key: "configuration", label: "配置" },
];

export function DetailScreen() {
  const opened = m.selected()!;
  const bot = () => m.selected() ?? opened;
  const tabDir = signal(1);
  const editingAvatar = signal(false);
  const resolvedBotPreset = (): BloubAvatarPreset => {
    const r = resolveBotBloub(bot());
    const mat: BloubPhase1MaterialId = r.material === "sticker" || r.material === "matrix" ? r.material : "flat";
    return { shape: r.shape, color: r.color, expression: r.expression, material: mat };
  };
  const avatarDraft = signal<BloubAvatarPreset>(resolvedBotPreset());
  const canEditAvatar = () => !bot().share && m.connected() && m.canUseBot(bot());
  const toggleBotAvatarEditor = () => {
    if (!editingAvatar()) avatarDraft.set(resolvedBotPreset());
    editingAvatar.set(!editingAvatar());
  };
  const saveBotAvatar = async () => {
    const ok = await m.updateBotAvatar(bot(), avatarDraft(), { clearImage: Boolean(bot().avatarImage) });
    if (ok) editingAvatar.set(false);
  };
  const selectTab = (next: PanelTab) => {
    const prevIdx = tabs.findIndex(t => t.key === m.tab());
    const nextIdx = tabs.findIndex(t => t.key === next);
    if (nextIdx >= 0 && nextIdx !== prevIdx) tabDir.set(nextIdx > prevIdx ? 1 : -1);
    m.setDetailTab(next);
  };
  const readWork = (id: string) => {
    if (m.page() === "detail" && !m.previewEntry() && !m.fileLinkDialog() && lifecycle() === "active") m.markWorkResultsSeen(bot(), new Set([id]));
  };
  const sourceRect = untracked(m.detailSourceRect);
  const win = untracked(windowSize);
  const fullTarget: ScreenRect = { x: 0, y: 0, width: win.width, height: win.height };
  const sheetFlip = sourceRect ? computeFlip(sourceRect, fullTarget) : null;
  const sheetTx = detailStageProgress.interpolate({ inputRange: [0, 1], outputRange: [sheetFlip ? sheetFlip.dx * 0.15 : 0, 0], extrapolate: "clamp" });
  const sheetTy = detailStageProgress.interpolate({ inputRange: [0, 1], outputRange: [sheetFlip ? Math.max(-220, Math.min(220, sheetFlip.dy * 0.25)) : 80, 0], extrapolate: "clamp" });
  const sheetScale = detailStageProgress.interpolate({ inputRange: [0, 1], outputRange: [0.82, 1], extrapolate: "clamp" });
  const contentOpacity = detailStageProgress.interpolate({ inputRange: [0.1, 0.75], outputRange: [0, 1], extrapolate: "clamp" });

  effect(() => {
    const dur = reduceMotion() ? MOBILE_MOTION_MS.reduced : MOBILE_MOTION_MS.screen;
    detailStageProgress.set(0);
    const anim = Animated.timing(detailStageProgress, { toValue: 1, duration: dur, easing: CONTINUOUS_EASE });
    void anim.start();
    return () => { anim.stop(); };
  });
  cleanup(() => { detailStageProgress.set(0); m.detailSourceRect.set(null); });

  const dismissDrag = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !reduceMotion() && g.dy > 10 && Math.abs(g.dy) > Math.abs(g.dx) * 1.2,
    onPanResponderMove: (_, g) => {
      const next = Math.max(0, Math.min(1, 1 - Math.max(0, g.dy) / 340));
      detailStageProgress.set(next);
    },
    onPanResponderRelease: (_, g) => {
      if (g.dy > 96 || g.vy > 0.7) {
        void detailStageProgress.timing(0, { duration: MOBILE_MOTION_MS.close, easing: CONTINUOUS_EASE }).then(({ finished }) => {
          if (finished && m.page() === "detail") m.back();
        });
      } else {
        void detailStageProgress.spring(1, { stiffness: 320, damping: 30, velocity: -g.vy });
      }
    },
    onPanResponderTerminate: () => {
      void detailStageProgress.spring(1, { stiffness: 320, damping: 30 });
    },
  });

  return <View class="absolute inset-0 overflow-hidden bg-background"
    style={reduceMotion()
      ? { opacity: detailStageProgress }
      : { transform: [{ translateX: sheetTx }, { translateY: sheetTy }, { scale: sheetScale }] }}>
    <View {...dismissDrag.panHandlers}>
      <HeaderBar testID="mobile-detail-header"><Back/><View class="min-w-0 flex-1 flex-row items-center justify-center gap-2">
        <Avatar bot={bot()} size={30}/><Text class="min-w-0 shrink line-clamp-1 text-nav font-semibold text-foreground">{bot().name}</Text></View><View class="w-11"/></HeaderBar>
    </View>
    <View class="shrink-0 pb-3 pt-1" style={[{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight() }, reduceMotion() ? undefined : { opacity: contentOpacity }]}>
      <Tabs class="flex-row rounded-full bg-muted p-1" indicatorClass="inset-y-1 rounded-full bg-card shadow-float">
        <Each of={tabs} key={t => t.key}>{t => <Tab accessibilityLabel={t().label} testID={`mobile-tab-${t().key}`} selected={t().key === m.tab()}
          class="h-10 flex-1 items-center justify-center rounded-full" onPress={() => selectTab(t().key)}>
          <Text class={`text-label ${t().key === m.tab() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{t().label}</Text></Tab>}</Each>
      </Tabs>
    </View>
    <Scroll class="flex-1" contentClass="gap-3" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: safeBottom() + 24 }}>
      <View style={reduceMotion() ? undefined : { opacity: contentOpacity }}>
        <DirectionalPane keyValue={m.tab()} direction={tabDir()} distance={22} duration={MOBILE_MOTION_MS.tab} class="gap-3">
          <Notice/>
          <If when={m.tab() === "configuration" && !bot().share}>
            <View class="gap-2.5" testID="mobile-bot-avatar-config">
              <View class="rounded-card border border-edge bg-card">
                <Pressable
                  class="min-h-[60px] flex-row items-center gap-3 rounded-card px-3.5 py-2.5 active:bg-chip"
                  testID="mobile-edit-bot-avatar-toggle"
                  accessibilityLabel="定制 Bot Bloub 头像"
                  disabled={!canEditAvatar()}
                  onPress={toggleBotAvatarEditor}
                >
                  <Avatar bot={bot()} size={40} mood="awake" />
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-label font-semibold text-foreground">Bloub 头像与配色</Text>
                    <Text class="text-meta text-muted-foreground">
                      {!canEditAvatar() ? "电脑离线，暂不可修改" : bot().avatarImage ? "当前为自定义图片，点此切换 Bloub 形象" : "点此修改轮廓、配色、表情与材质"}
                    </Text>
                  </View>
                  <Icon name={editingAvatar() ? "chevronUp" : "chevronRight"} size={16} color={token("faint-foreground")} />
                </Pressable>
              </View>
              <If when={editingAvatar()}>
                <View class="gap-3">
                  <MobileBloubPicker
                    testIdPrefix="mobile-edit-avatar"
                    shape={avatarDraft().shape}
                    color={avatarDraft().color}
                    expression={avatarDraft().expression}
                    material={avatarDraft().material}
                    disabled={m.savingBotAvatar()}
                    onChange={(next) => avatarDraft.set(next)}
                  />
                  <Action
                    label={m.savingBotAvatar() ? "正在保存…" : bot().avatarImage ? "切换为该 Bloub 头像" : "保存头像"}
                    disabled={m.savingBotAvatar() || !canEditAvatar()}
                    testID="mobile-edit-bot-avatar-save"
                    press={() => { void saveBotAvatar(); }}
                  />
                </View>
              </If>
            </View>
          </If>
          <If when={lifecycle() === "active"}><PeerPanel scope={JSON.stringify([m.session()?.credentials.hostId, bot().hostId, bot().id, bot().epoch])}
            tab={m.tab()} online={m.connected() && m.canUseBot(bot())} reader={m.panelReader} registerBack={m.registerPanelBack}
            workList={m.detailWorkList()} exitWorkList={() => m.setDetailTab("activity")} onWorkRead={bot().share ? readWork : undefined}
            canInspectRoutine={m.canInspectRoutine(bot())}
            openFile={(id, name) => m.showFile(name, { kind: "artifact", artifactId: id })}/></If>
        </DirectionalPane>
      </View>
    </Scroll></View>;
}

export function FilePreviewOverlay(p: { entry: NonNullable<ReturnType<typeof m.previewEntry>> }) {
  const progress = new AnimatedValue(0);
  const win = untracked(windowSize);
  const target: ScreenRect = { x: 0, y: 0, width: win.width, height: win.height };
  const flip = p.entry.sourceRect ? computeFlip(p.entry.sourceRect, target) : null;
  const tx = progress.interpolate({ inputRange: [0, 1], outputRange: [flip ? flip.dx : 0, 0], extrapolate: "clamp" });
  const ty = progress.interpolate({ inputRange: [0, 1], outputRange: [flip ? flip.dy : 40, 0], extrapolate: "clamp" });
  const scale = progress.interpolate({ inputRange: [0, 1], outputRange: [flip ? Math.max(0.42, Math.min(0.88, flip.uniformScale)) : 0.94, 1], extrapolate: "clamp" });
  const chromeOpacity = progress.interpolate({ inputRange: [0.1, 0.75], outputRange: [0, 1], extrapolate: "clamp" });
  const dragDismiss = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !reduceMotion() && g.dy > 12 && Math.abs(g.dy) > Math.abs(g.dx) * 1.2,
    onPanResponderMove: (_, g) => {
      const next = Math.max(0, Math.min(1, 1 - Math.max(0, g.dy) / 340));
      progress.set(next);
    },
    onPanResponderRelease: (_, g) => {
      if (g.dy > 96 || g.vy > 0.7) {
        void progress.timing(0, { duration: MOBILE_MOTION_MS.close, easing: CONTINUOUS_EASE }).then(({ finished }) => {
          if (finished && m.previewEntry()) m.back();
        });
      } else {
        void progress.spring(1, { stiffness: 320, damping: 30, velocity: -g.vy });
      }
    },
    onPanResponderTerminate: () => {
      void progress.spring(1, { stiffness: 320, damping: 30 });
    },
  });
  effect(() => {
    const dur = reduceMotion() ? MOBILE_MOTION_MS.reduced : MOBILE_MOTION_MS.sheet;
    progress.set(0);
    const anim = Animated.timing(progress, { toValue: 1, duration: dur, easing: CONTINUOUS_EASE });
    void anim.start();
    return () => { anim.stop(); };
  });
  const canDownload = () => Boolean(p.entry.inspect?.downloadable && m.owner(p.entry.ref.ownerHostId)?.fileTransfer);
  return <View class="absolute inset-0 bg-background" testID="mobile-file-view" style={{ opacity: progress }}>
    <View style={reduceMotion() ? undefined : { opacity: chromeOpacity }} {...dragDismiss.panHandlers}>
      <HeaderBar>
        <Back/>
        <Text class="min-w-0 flex-1 px-3 text-center line-clamp-1 text-nav font-semibold text-foreground">{p.entry.name}</Text>
        <If when={canDownload()} else={<View class="w-11"/>}>
          <Pressable
            class={round}
            accessibilityLabel="下载到本地"
            testID="mobile-preview-download"
            onPress={() => { m.downloadCurrentPreview(); }}
          >
            <Icon name="download" size={20} />
          </Pressable>
        </If>
      </HeaderBar>
    </View>
    <View class="min-h-0 flex-1" style={reduceMotion() ? undefined : { transform: [{ translateX: tx }, { translateY: ty }, { scale }] }}>
      <Scroll class="flex-1" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: 24 + safeBottom() }}>
        <FileViewer identity={JSON.stringify(p.entry.ref)} start={update => m.viewFile(p.entry.ref, update, p.entry.name)} markdownImageSource={m.markdownImageSourceForParent(p.entry.ref)} />
      </Scroll>
    </View>
  </View>;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  }
  const gb = bytes / (1024 * 1024 * 1024);
  return `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB`;
}

export function FileLinkDownloadModal(p: {
  state: m.FileLinkDialogState;
  onConfirm?: () => void;
  onCancel?: () => void;
  onClose?: () => void;
}) {
  const onConfirm = () => (p.onConfirm ?? m.startFileLinkDownload)();
  const onCancel = () => (p.onCancel ?? m.cancelFileLinkDownload)();
  const onClose = () => (p.onClose ?? m.closeFileLinkDialog)();
  const phase = () => p.state.phase;
  const readyInfo = () => (p.state.phase === "ready" ? p.state.info : null);
  const downloadingState = () => (p.state.phase === "downloading" ? p.state : null);
  const doneState = () => (p.state.phase === "done" ? p.state : null);
  const errorState = () => (p.state.phase === "error" ? p.state : null);
  const title = () => {
    const s = p.state;
    if ((s.phase === "downloading" || s.phase === "done") && s.info.entryType === "directory") {
      return s.info.downloadName;
    }
    return s.name;
  };
  const readySummary = (info: FileInspectResult) => {
    if (info.entryType === "directory") {
      const count = info.fileCount ?? 0;
      return count === 0
        ? `空文件夹 · 将打包为 ${info.downloadName}`
        : `文件夹 · 共 ${count} 个文件，约 ${formatFileSize(info.bytes)} · 将打包为 ${info.downloadName}`;
    }
    return `文件 · ${formatFileSize(info.bytes)} · 暂不支持直接预览，可下载到本地`;
  };
  const onBackdropPress = () => {
    if (phase() !== "downloading") onClose();
  };

  return (
    <View
      class="absolute inset-0 items-center justify-center"
      style={{
        paddingTop: safeTop() + 16,
        paddingBottom: safeBottom() + 16,
        paddingLeft: 20 + safeLeft(),
        paddingRight: 20 + safeRight(),
      }}
    >
      <View
        testID="mobile-file-link-backdrop"
        class="absolute inset-0"
        style={{ backgroundColor: token("overlay") }}
        accessibilityLabel="关闭弹窗"
        onPress={onBackdropPress}
      />
      <View
        testID="mobile-file-link-dialog"
        class="w-full max-w-[360px] gap-4 rounded-sheet border border-edge bg-card p-5 shadow-popover"
        android={{ elevation: 12 }}
      >
        <View class="flex-row items-start gap-3">
          <View class="h-10 w-10 shrink-0 items-center justify-center rounded-control border border-edge bg-secondary">
            <Icon name={phase() === "done" ? "check" : "download"} size={20} color={token(phase() === "done" ? "feedback-success" : "foreground")} />
          </View>
          <View class="min-w-0 flex-1 gap-1">
            <Text role="header" class="line-clamp-2 text-title font-semibold text-foreground" testID="mobile-file-link-title">
              {title()}
            </Text>
            <If when={phase() === "inspecting"}>
              <Text class="text-body text-muted-foreground">正在读取文件信息…</Text>
            </If>
            <If when={readyInfo()}>
              {info => <Text class="text-body text-muted-foreground" testID="mobile-file-link-summary">{readySummary(info())}</Text>}
            </If>
          </View>
        </View>

        <If when={phase() === "inspecting"}>
          <View class="pt-1">
            <Action label="取消" tone="neutral" testID="mobile-file-link-cancel" press={onClose} />
          </View>
        </If>

        <If when={readyInfo()}>
          {info => (
            <View class="gap-3">
              <If when={!info().downloadable}>
                <View class="rounded-control border border-feedback-error bg-feedback-error-bg px-3 py-2.5" testID="mobile-file-link-blocked">
                  <Text class="text-body text-feedback-error">{info().downloadBlockedReason || "当前文件暂不支持下载"}</Text>
                </View>
              </If>
              <If when={info().downloadable} else={
                <Action label="关闭" tone="neutral" testID="mobile-file-link-close" press={onClose} />
              }>
                <View class="gap-2">
                  <Action
                    label={info().entryType === "directory" ? "打包并下载 (.zip)" : "下载到本地"}
                    testID="mobile-file-download-confirm"
                    press={onConfirm}
                  />
                  <Action label="取消" tone="neutral" testID="mobile-file-link-cancel" press={onClose} />
                </View>
              </If>
            </View>
          )}
        </If>

        <If when={downloadingState()}>
          {dl => {
            const pct = () => dl().total > 0 ? Math.min(100, Math.max(0, Math.floor((dl().received * 100) / dl().total))) : 0;
            const statusText = () => dl().info.entryType === "directory" && dl().received === 0
              ? "正在打包并准备下载…"
              : "正在下载到本地…";
            return (
              <View class="gap-3">
                <View class="gap-2">
                  <Text class="text-body text-muted-foreground">{statusText()}</Text>
                  <View class="h-2 w-full overflow-hidden rounded-full bg-track" role="progressbar" testID="mobile-file-download-progress">
                    <View class="h-full bg-primary" style={{ width: `${pct()}%` }} />
                  </View>
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-meta font-semibold text-foreground" style={{ fontVariant: "tabular-nums" }} testID="mobile-file-download-pct">
                      {`${pct()}%`}
                    </Text>
                    <Text class="text-meta text-muted-foreground" style={{ fontVariant: "tabular-nums" }} testID="mobile-file-download-bytes">
                      {`${formatFileSize(dl().received)} / ${formatFileSize(dl().total)}`}
                    </Text>
                  </View>
                </View>
                <Action label="取消下载" tone="neutral" testID="mobile-file-download-cancel" press={onCancel} />
              </View>
            );
          }}
        </If>

        <If when={doneState()}>
          {done => (
            <View class="gap-3">
              <View class="gap-1 rounded-control border border-edge bg-secondary px-3 py-2.5">
                <Text class="text-body font-semibold text-feedback-success">已保存到本地</Text>
                <Text class="text-meta text-muted-foreground" testID="mobile-file-download-path">{done().savedPath}</Text>
              </View>
              <Action label="完成" testID="mobile-file-download-done" press={onClose} />
            </View>
          )}
        </If>

        <If when={errorState()}>
          {err => (
            <View class="gap-3">
              <View class="rounded-control border border-feedback-error bg-feedback-error-bg px-3 py-2.5" testID="mobile-file-link-error">
                <Text class="text-body text-feedback-error">{err().message}</Text>
              </View>
              <View class="gap-2">
                <If when={Boolean(err().info?.downloadable)}>
                  <Action label="重试" testID="mobile-file-download-retry" press={onConfirm} />
                </If>
                <Action
                  label="关闭"
                  tone="neutral"
                  testID="mobile-file-link-close"
                  press={onClose}
                />
              </View>
            </View>
          )}
        </If>
      </View>
    </View>
  );
}
