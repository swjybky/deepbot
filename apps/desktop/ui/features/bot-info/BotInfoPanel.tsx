import { Animated, AnimatedValue, computed, effect, lifecycle, reduceMotion, signal, Scroll, Text, untracked, View, type ViewRef } from "nsh";
import { ActionRow, ActivityCard, BotAvatar, configureSectionLayout, CONTINUOUS_EASE, DirectionalPane, DisclosureRow, EmptyState, Group, IconButton, ListRow, measureRect, MOTION_MS, PulsingDots, SectionLabel, SegmentedTabs, Switch, TextField } from "../../components";
import { botAvatarMood, currentBot, currentBotId, currentWorks, setTaskEnabled } from "../../state/bots";
import { command, connected, phaseLabels, requestId, runtime, type Work } from "../../state/runtime";
import { botPillOriginRect, infoPanelOpen, infoTab, modalCoversChat, openBotConfiguration, openLibraryPreview, openWorkDetail, setInfoPanel, sharedWorkList, type InfoTab } from "../../state/ui";
import { markDoneWorksSeen } from "../../state/work-seen";
import { PeerPanel } from "../../components/PeerPanel";
import { readPeerPanel } from "../../state/runtime";
import { showFile } from "../../state/file-preview";
import { ArtifactCard } from "./ArtifactCard";
import { BotConfiguration } from "./BotConfiguration";
import { RoutineContextMenu } from "./RoutineContextMenu";
import { WorkContextMenu } from "./WorkContextMenu";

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
    <Scroll class="flex-1" contentClass="gap-2 px-4 pb-5 pt-1" testID="bot-info-scroll">
      <View class="gap-2" style={{ opacity: secondaryOpacity, transform: [{ translateY: secondaryShiftY }] }}>
        <DirectionalPane keyValue={`${currentBotId()}:${infoTab()}`} direction={tabDirection()} distance={18} duration={MOTION_MS.desktop.tab} class="gap-2">
          <If when={!currentBot().isRemote && !guest()}>
            {infoTab() === "activity" ? <Activity /> : infoTab() === "library" ? <Library /> : <BotConfiguration />}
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
function Activity() {
  const endedExpanded = signal(false);
  effect(() => {
    currentBotId();
    if (infoPanelOpen()) endedExpanded.set(false);
  });
  const activeWorks = computed(() => currentWorks().filter((w) => w.state !== "ended"));
  const endedWorks = computed(() => currentWorks().filter((w) => w.state === "ended"));
  const noActiveWorks = computed(() => activeWorks().length === 0);
  const noTasks = computed(() => currentBot().tasks.length === 0);
  const hasAnyRoutine = computed(() => runtime().routines.some((r) => r.botId === currentBot().id));
  const noEndedWorks = computed(() => endedWorks().length === 0);
  const manageRoutines = () => openBotConfiguration("routines");
  return <>
    <SectionLabel title="事项" first />
    <View class="gap-2" testID="works-active">
      <Each of={activeWorks()} key={(w) => w.id}>{(work) => <WorkListCard work={work()} />}</Each>
      <If when={noActiveWorks()}><EmptyState text="暂无进行中的事项" /></If>
    </View>
    <SectionLabel title="即将进行" />
    <Each of={currentBot().tasks} key={(t) => t.id}>{(task) =>
      <RoutineContextMenu botId={currentBot().id} routineId={task().id} name={task().name} testID={`upcoming-routine-${task().id}`}>
        <Group density="compact"><ListRow title={task().name} description={task().description} trailing={<Switch label={task().name} checked={task().enabled} disabled={!task().canToggle} onChange={(on) => setTaskEnabled(currentBot().id, task().id, on)} />} /></Group>
      </RoutineContextMenu>
    }</Each>
    <If when={noTasks() && !hasAnyRoutine()} else={<ActionRow title="管理例行" testID="routines-manage" onPress={manageRoutines} />}><ActionRow title="暂无例行" accessibilityLabel="暂无例行，管理例行" tooltip="管理例行" testID="routines-empty" onPress={manageRoutines} /></If>
    <SectionLabel title="电脑" /><Group density="compact"><ListRow title={currentBot().hostLabel || (currentBot().isRemote ? "远端电脑" : "这台电脑")} description={currentBot().readOnlyReason ?? (currentBot().isRemote ? "远端主机在线，消息与派工在其本机执行" : connected() ? "本机服务已连接" : "本机服务未连接")} /></Group>
    <DisclosureRow title="已结束" verticalChevron open={endedExpanded()} onPress={() => { configureSectionLayout(); endedExpanded.set(!endedExpanded()); }} testID="works-ended-toggle" />
    <If when={endedExpanded()}><View class="gap-2" testID="works-ended">
      <Each of={endedWorks()} key={(w) => w.id}>{(work) => <WorkListCard work={work()} />}</Each>
      <If when={noEndedWorks()}><EmptyState text="暂无已结束的事项" /></If>
    </View></If>
  </>;
}
function WorkListCard(props: { work: Work }) {
  let cardRef: ViewRef | undefined;
  return <WorkContextMenu work={props.work}>
    <View ref={node => { cardRef = node; }}>
      <ActivityCard
        title={props.work.title}
        statusIndicator={infoPanelOpen() && props.work.phase === "running" ? <PulsingDots testID={`work-${props.work.id}-running`} /> : null}
        onPress={() => { void measureRect(cardRef).then(rect => openWorkDetail(props.work.id, rect)); }}
        accessibilityLabel={`查看事项 ${props.work.title}，${phaseLabels[props.work.phase]}`}
        testID={`work-${props.work.id}`}
      />
    </View>
  </WorkContextMenu>;
}
function Library() {
  const workIds = computed(() => new Set(currentWorks().map((w) => w.id)));
  const artifacts = computed(() => {
    const ids = workIds();
    return runtime().artifacts.filter((a) => ids.has(a.workId));
  });
  const noArtifacts = computed(() => artifacts().length === 0);
  return <>
    <Memories />
    <SectionLabel title={`${currentBot().name} 保存的资料`} />
    <Each of={artifacts()} key={(a) => a.id}>{(artifact) => <ArtifactCard artifact={artifact()} />}</Each>
    <If when={noArtifacts()}><EmptyState text="还没有资料，工作产物会出现在这里" /></If>
  </>;
}
/** The current bot's long-term memories and a row to add one. */
function Memories() {
  const text = signal("");
  const memories = computed(() => runtime().memories.filter((m) => m.botId === currentBot().id));
  const noMemories = computed(() => memories().length === 0);
  const add = () => { if (!text().trim()) return; command({ type: "memory.upsert", memory: { id: `memory-${requestId()}`, botId: currentBot().id, text: text().trim(), revision: 1, sourceMessageIds: [] } }); text.set(""); };
  return <>
    <SectionLabel title={`${currentBot().name} 记住的事`} first />
    <View class="w-full min-w-0 self-stretch gap-2" testID="memories">
      <Each of={memories()} key={(m) => m.id}>{(memory) => {
        let rowRef: ViewRef | undefined;
        return <View ref={node => { rowRef = node; }}>
          <ActionRow
            title={memory().text.replace(/\s*\n\s*/g, " ")}
            accessibilityLabel={`预览记忆 ${memory().text}`}
            testID={`library-memory-${memory().id}`}
            onPress={() => { void measureRect(rowRef).then(rect => openLibraryPreview({ kind: "memory", item: memory() }, rect)); }}
          />
        </View>;
      }}</Each>
      <If when={noMemories()}><EmptyState text="还没有长期记忆，可以在下面添加或在聊天里交代" /></If>
      <View class="flex-row items-center gap-2">
        <View class="min-w-0 flex-1"><TextField value={text()} onChange={(v) => text.set(v)} onSubmit={add} accessibilityLabel="新记忆" placeholder="希望 Bot 长期记住的事实" testID="memory-input" /></View>
        <IconButton icon="plus" label="记住" disabled={!text().trim()} onPress={add} testID="memory-add" />
      </View>
    </View>
  </>;
}
