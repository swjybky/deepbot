import { Animated, AnimatedValue, cleanup, effect, lifecycle, PanResponder, reduceMotion, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Tab, Tabs } from "nsh/base";
import type { PanelTab } from "../../../../packages/agent/src/protocol";
import { FileViewer } from "../../../desktop/ui/components/FileViewer";
import { computeFlip, CONTINUOUS_EASE, DirectionalPane, type ScreenRect } from "../../../desktop/ui/components/motion";
import { PeerPanel } from "../../../desktop/ui/components/PeerPanel";
import * as m from "../client";
import { Avatar, Back, detailStageProgress, HeaderBar, MOBILE_MOTION_MS, Notice, safeBottom, safeLeft, safeRight } from "./shared";

const tabs: { key: PanelTab; label: string }[] = [
  { key: "activity", label: "动态" },
  { key: "library", label: "资料库" },
  { key: "configuration", label: "配置" },
];

export function DetailScreen() {
  const opened = m.selected()!;
  const bot = () => m.selected() ?? opened;
  const tabDir = signal(1);
  const selectTab = (next: PanelTab) => {
    const prevIdx = tabs.findIndex(t => t.key === m.tab());
    const nextIdx = tabs.findIndex(t => t.key === next);
    if (nextIdx >= 0 && nextIdx !== prevIdx) tabDir.set(nextIdx > prevIdx ? 1 : -1);
    m.setDetailTab(next);
  };
  const readWork = (id: string) => {
    if (m.page() === "detail" && !m.previewEntry() && lifecycle() === "active") m.markWorkResultsSeen(bot(), new Set([id]));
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
          <Notice/><If when={lifecycle() === "active"}><PeerPanel scope={JSON.stringify([m.session()?.credentials.hostId, bot().hostId, bot().id, bot().epoch])}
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
  return <View class="absolute inset-0 bg-background" testID="mobile-file-view" style={{ opacity: progress }}>
    <View style={reduceMotion() ? undefined : { opacity: chromeOpacity }} {...dragDismiss.panHandlers}>
      <HeaderBar><Back/><Text class="min-w-0 flex-1 px-3 text-center line-clamp-1 text-nav font-semibold text-foreground">{p.entry.name}</Text><View class="w-11"/></HeaderBar>
    </View>
    <View class="min-h-0 flex-1" style={reduceMotion() ? undefined : { transform: [{ translateX: tx }, { translateY: ty }, { scale }] }}>
      <Scroll class="flex-1" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: 24 + safeBottom() }}>
        <FileViewer identity={JSON.stringify(p.entry.ref)} start={update => m.viewFile(p.entry.ref, update, p.entry.name)} markdownImageSource={m.markdownImageSourceForParent(p.entry.ref)} />
      </Scroll>
    </View>
  </View>;
}
