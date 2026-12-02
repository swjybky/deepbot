import { computed, effect, lifecycle, signal, Scroll, Text, View } from "nsh";
import { ActionRow, ActivityCard, BotAvatar, DisclosureRow, EmptyState, Group, IconButton, ListRow, PulsingDots, SectionLabel, SegmentedTabs, Switch, TextField } from "../../components";
import { currentBot, currentBotId, currentWorks, setTaskEnabled } from "../../state/bots";
import { command, connected, phaseLabels, requestId, runtime, type Work } from "../../state/runtime";
import { infoPanelOpen, infoTab, modalCoversChat, openBotConfiguration, openLibraryPreview, openWorkDetail, setInfoPanel, sharedWorkList } from "../../state/ui";
import { markDoneWorksSeen } from "../../state/work-seen";
import { PeerPanel } from "../../components/PeerPanel";
import { readPeerPanel } from "../../state/runtime";
import { showFile } from "../../state/file-preview";
import { ArtifactCard } from "./ArtifactCard";
import { BotConfiguration } from "./BotConfiguration";
import { RoutineContextMenu } from "./RoutineContextMenu";
export function BotInfoPanel() {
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
      <BotAvatar shape={currentBot().shape} color={currentBot().color} size={84} />
      <Text role="header" class="text-heading font-semibold text-foreground">{currentBot().name}</Text>
      <If when={!!guest()}>
        <View class="items-center gap-0.5" testID="shared-bot-info">
          <Text class="text-label text-muted-foreground">{`${guest()?.ownerName} 分享`}</Text>
          <Text class="text-label text-muted-foreground">{`所属电脑 · ${guest()?.hostLabel}`}</Text>
          <Text class="text-caption text-muted-foreground">{`设置由 ${guest()?.ownerName} 管理`}</Text>
        </View>
      </If>
      <SegmentedTabs items={[
        { value: "activity", label: "动态", testID: "bot-info-tab-activity" },
        { value: "library", label: "资料库", testID: "bot-info-tab-library" },
        { value: "configuration", label: "配置", testID: "bot-info-tab-configuration" },
      ]} value={infoTab()} onChange={tab => { sharedWorkList.set(null); infoTab.set(tab); }} />
    </View>
    <Scroll class="flex-1" contentClass="gap-2 px-4 pb-5 pt-1">
      <If when={!currentBot().isRemote && !guest()}>
        {infoTab() === "activity" ? <Activity /> : infoTab() === "library" ? <Library /> : <BotConfiguration />}
      </If>
      <If when={(currentBot().isRemote || !!guest()) && infoPanelOpen()}><PeerPanel scope={peerScope()}
          tab={infoTab()} online={connected() && currentBot().ownershipStatus === "remote_online"}
          workList={workList()?.topic} exitWorkList={() => sharedWorkList.set(null)} onWorkRead={guest() ? readWork : undefined}
          canInspectRoutine={canInspectPeerRoutine()}
          openFile={guest() ? undefined : (id, name) => showFile(name, { kind: "artifact", artifactId: id })}
          reader={() => { const id = currentBot().id; return q => readPeerPanel(id, q); }} /></If>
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
    <DisclosureRow title="已结束" verticalChevron open={endedExpanded()} onPress={() => endedExpanded.set(!endedExpanded())} testID="works-ended-toggle" />
    <If when={endedExpanded()}><View class="gap-2" testID="works-ended">
      <Each of={endedWorks()} key={(w) => w.id}>{(work) => <WorkListCard work={work()} />}</Each>
      <If when={noEndedWorks()}><EmptyState text="暂无已结束的事项" /></If>
    </View></If>
  </>;
}
function WorkListCard(props: { work: Work }) {
  return <ActivityCard
    title={props.work.title}
    statusIndicator={infoPanelOpen() && props.work.phase === "running" ? <PulsingDots testID={`work-${props.work.id}-running`} /> : null}
    onPress={() => openWorkDetail(props.work.id)}
    accessibilityLabel={`查看事项 ${props.work.title}，${phaseLabels[props.work.phase]}`}
    testID={`work-${props.work.id}`}
  />;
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
      <Each of={memories()} key={(m) => m.id}>{(memory) => <ActionRow
        title={memory().text.replace(/\s*\n\s*/g, " ")}
        accessibilityLabel={`预览记忆 ${memory().text}`}
        testID={`library-memory-${memory().id}`}
        onPress={() => openLibraryPreview({ kind: "memory", item: memory() })}
      />}</Each>
      <If when={noMemories()}><EmptyState text="还没有长期记忆，可以在下面添加或在聊天里交代" /></If>
      <View class="flex-row items-center gap-2">
        <View class="min-w-0 flex-1"><TextField value={text()} onChange={(v) => text.set(v)} onSubmit={add} accessibilityLabel="新记忆" placeholder="希望 Bot 长期记住的事实" testID="memory-input" /></View>
        <IconButton icon="plus" label="记住" disabled={!text().trim()} onPress={add} testID="memory-add" />
      </View>
    </View>
  </>;
}
