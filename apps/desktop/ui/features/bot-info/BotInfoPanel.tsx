import { Animated, AnimatedValue, computed, effect, lifecycle, reduceMotion, signal, Scroll, Text, untracked, View } from "nsh";
import { BotAvatar, CONTINUOUS_EASE, DirectionalPane, IconButton, MOTION_MS, SegmentedTabs } from "../../components";
import { botAvatarMood, currentBot, currentBotId } from "../../state/bots";
import { connected, readPeerPanel, runtime } from "../../state/runtime";
import { botPillOriginRect, infoPanelOpen, infoTab, modalCoversChat, setInfoPanel, sharedWorkList, type InfoTab } from "../../state/ui";
import { markDoneWorksSeen } from "../../state/work-seen";
import { PeerPanel } from "../../components/PeerPanel";
import { showFile } from "../../state/file-preview";
import { ActivityTab } from "./ActivityTab";
import { BotConfiguration } from "./BotConfiguration";
import { LibraryTab } from "./LibraryTab";

const tabOrder: readonly InfoTab[] = ["activity", "library", "configuration"];

export function BotInfoPanel() {
  const tabDirection = signal(1);
  const headerProgress = new AnimatedValue(infoPanelOpen() ? 1 : 0);
  const headerScale = headerProgress.interpolate({ inputRange: [0, 1], outputRange: [0.58, 1], extrapolate: "clamp" });
  const headerShiftY = headerProgress.interpolate({ inputRange: [0, 1], outputRange: [-22, 0], extrapolate: "clamp" });
  const headerShiftX = headerProgress.interpolate({ inputRange: [0, 1], outputRange: [-54, 0], extrapolate: "clamp" });
  const secondaryOpacity = headerProgress.interpolate({ inputRange: [0.4, 1], outputRange: [0, 1], extrapolate: "clamp" });
  const secondaryShiftY = headerProgress.interpolate({ inputRange: [0.4, 1], outputRange: [8, 0], extrapolate: "clamp" });

  effect(() => {
    const open = infoPanelOpen();
    if (reduceMotion()) {
      headerProgress.set(open ? 1 : 0);
      return;
    }
    if (open) {
      const fromPill = Boolean(untracked(botPillOriginRect));
      if (fromPill) {
        headerProgress.set(0);
        botPillOriginRect.set(null);
      }
      const anim = Animated.timing(headerProgress, { toValue: 1, duration: MOTION_MS.desktop.panel, easing: CONTINUOUS_EASE });
      void anim.start();
      return () => { anim.stop(); };
    }
    const anim = Animated.timing(headerProgress, { toValue: 0, duration: Math.round(MOTION_MS.desktop.panel * 0.85), easing: CONTINUOUS_EASE });
    void anim.start();
    return () => { anim.stop(); };
  });

  const selectTab = (next: InfoTab) => {
    const prevIdx = tabOrder.indexOf(infoTab());
    const nextIdx = tabOrder.indexOf(next);
    if (nextIdx !== prevIdx) tabDirection.set(nextIdx > prevIdx ? 1 : -1);
    sharedWorkList.set(null);
    infoTab.set(next);
  };

  const guest = computed(() => {
    const share = currentBot().share;
    return share?.role === "guest" ? share : undefined;
  });
  const workList = computed(() => {
    const target = sharedWorkList();
    return guest() && infoTab() === "activity" && target?.botId === currentBot().id ? target : undefined;
  });
  const peerScope = computed(() => {
    const bot = runtime().bots.find(b => b.id === currentBotId());
    return JSON.stringify([runtime().account?.accountId, bot?.id, bot?.homeHostId, bot?.ownerEpoch, workList()?.selection]);
  });
  const canInspectPeerRoutine = computed(() => {
    if (guest()) return false;
    const rtBot = runtime().bots.find(b => b.id === currentBotId());
    if (!rtBot?.homeHostId) return false;
    const host = runtime().hosts?.find(h => h.hostId === rtBot.homeHostId);
    return host?.panelVersion === 2;
  });
  const readWork = (id: string) => {
    if (guest() && infoPanelOpen() && !modalCoversChat() && (typeof lifecycle !== "function" || lifecycle() !== "background")) {
      markDoneWorksSeen(currentBot().id, new Set([id]));
    }
  };
  return <View class="min-w-0 flex-1 overflow-hidden bg-card" testID="bot-info">
    <View desktop={{ windowDrag: true }} class="px-4 pt-3.5" testID="bot-info-navigation"><IconButton icon="close" label="关闭 Bot 信息" onPress={() => setInfoPanel(false)} /></View>
    <View class="items-center gap-2.5 px-4 pb-3 pt-1">
      <View class="items-center gap-2.5" style={{ transform: [{ translateX: headerShiftX }, { translateY: headerShiftY }, { scale: headerScale }] }}>
        <BotAvatar
          shape={currentBot().shape}
          color={currentBot().color}
          style={currentBot().avatarStyle}
          expression={currentBot().avatarExpression}
          material={currentBot().avatarMaterial}
          view={currentBot().avatarView}
          image={currentBot().avatarImage}
          size={84}
          mood={botAvatarMood(currentBot(), { selected: true })}
          seed={currentBot().id}
        />
        <Text role="header" class="text-heading font-semibold text-foreground">{currentBot().name}</Text>
      </View>
      <If when={!!guest()}>
        <View class="items-center gap-0.5" style={{ opacity: secondaryOpacity }} testID="shared-bot-info">
          <Text class="text-label text-muted-foreground">{`${guest()?.ownerName} 分享`}</Text>
          <Text class="text-label text-muted-foreground">{`所属电脑 · ${guest()?.hostLabel}`}</Text>
          <Text class="text-caption text-muted-foreground">{`设置由 ${guest()?.ownerName} 管理`}</Text>
        </View>
      </If>
      <View style={{ opacity: secondaryOpacity, transform: [{ translateY: secondaryShiftY }] }}>
        <SegmentedTabs items={[
          { value: "activity", label: "动态", testID: "bot-info-tab-activity" },
          { value: "library", label: "资料库", testID: "bot-info-tab-library" },
          { value: "configuration", label: "配置", testID: "bot-info-tab-configuration" },
        ]} value={infoTab()} onChange={selectTab} />
      </View>
    </View>
    <Scroll class="flex-1 border-t border-divider bg-panel" contentClass="gap-2 px-3.5 pb-6 pt-3.5" testID="bot-info-scroll">
      <View class="gap-2" style={{ opacity: secondaryOpacity, transform: [{ translateY: secondaryShiftY }] }}>
        <DirectionalPane keyValue={`${currentBotId()}:${infoTab()}`} direction={tabDirection()} distance={18} duration={MOTION_MS.desktop.tab} class="gap-2">
          <If when={!currentBot().isRemote && !guest()}>
            {infoTab() === "activity" ? <ActivityTab /> : infoTab() === "library" ? <LibraryTab /> : <BotConfiguration />}
          </If>
          <If when={(currentBot().isRemote || !!guest()) && infoPanelOpen()}><PeerPanel scope={peerScope()}
              tab={infoTab()} online={connected() && currentBot().ownershipStatus === "remote_online"}
              workList={workList()?.topic} exitWorkList={() => sharedWorkList.set(null)} onWorkRead={guest() ? readWork : undefined}
              canInspectRoutine={canInspectPeerRoutine()}
              openFile={guest() ? undefined : (id, name) => showFile(name, { kind: "artifact", artifactId: id })}
              reader={() => { const id = currentBot().id; return q => readPeerPanel(id, q); }} /></If>
        </DirectionalPane>
      </View>
    </Scroll>
  </View>;
}
