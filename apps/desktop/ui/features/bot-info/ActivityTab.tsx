import { AnimatedValue, computed, effect, reduceMotion, signal, Text, token, View, type ViewRef } from "nsh";
import { configureSectionLayout, Icon, measureRect, MOTION_MS, MOVE_EASE, Pressable, PulsingDots, Switch } from "../../components";
import { currentBot, currentBotId, currentWorks, setTaskEnabled } from "../../state/bots";
import { connected, phaseLabels, rtAttentions, runtime, type Attention, type Work } from "../../state/runtime";
import { workAssignment } from "../../state/t3-thread";
import { infoPanelOpen, openBotConfiguration, openWorkDetail } from "../../state/ui";
import {
  filterEndedWorks,
  openAttentionByWork,
  partitionActivityWorks,
  presentWorkCard,
  type EndedWorkFilter,
  type WorkStatusTone,
} from "./activity-model";
import { RoutineContextMenu } from "./RoutineContextMenu";
import { WorkContextMenu } from "./WorkContextMenu";

const tabular = { fontVariant: "tabular-nums" } as const;

const pillToneClass: Record<WorkStatusTone, { box: string; text: string }> = {
  running: { box: "bg-feedback-info-bg", text: "text-feedback-info" },
  warn: { box: "bg-feedback-warning-bg", text: "text-feedback-warning" },
  success: { box: "bg-feedback-success-bg", text: "text-feedback-success" },
  danger: { box: "bg-feedback-error-bg", text: "text-feedback-error" },
  neutral: { box: "bg-surface-subtle", text: "text-muted-foreground" },
};

const ENDED_FILTER_ITEMS: readonly { value: EndedWorkFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "done", label: "已完成" },
  { value: "stopped", label: "失败/停止" },
];

export function ActivityTab() {
  const endedExpanded = signal(false);
  const endedFilter = signal<EndedWorkFilter>("all");

  effect(() => {
    currentBotId();
    if (infoPanelOpen()) {
      endedExpanded.set(false);
      endedFilter.set("all");
    }
  });

  const attentionsByWork = computed(() => {
    const tid = currentBot().threadId;
    if (!tid) return new Map<string, Attention>();
    return openAttentionByWork(rtAttentions().filter((a) => a.threadId === tid));
  });

  const partitioned = computed(() => partitionActivityWorks(currentWorks(), attentionsByWork()));
  const attentionWorks = computed(() => partitioned().attention);
  const inProgressWorks = computed(() => partitioned().inProgress);
  const endedWorks = computed(() => partitioned().ended);
  const filteredEndedWorks = computed(() => filterEndedWorks(endedWorks(), endedFilter()));

  const statusBannerText = computed(() => {
    const reason = currentBot().readOnlyReason?.trim();
    if (reason) return reason;
    if (!connected()) return "本机服务未连接，动态可能不是最新状态";
    return "";
  });

  const tasks = computed(() => currentBot().tasks);
  const hasAnyRoutine = computed(() => runtime().routines.some((r) => r.botId === currentBot().id));
  const isRoutinesCompletelyEmpty = computed(() => tasks().length === 0 && !hasAnyRoutine());
  const manageRoutines = () => openBotConfiguration("routines");

  const chevronProgress = new AnimatedValue(0);
  effect(() => {
    const target = endedExpanded() ? 1 : 0;
    if (reduceMotion()) chevronProgress.set(target);
    else void chevronProgress.timing(target, { duration: MOTION_MS.desktop.zoom, easing: MOVE_EASE });
    return () => { void chevronProgress.stop(); };
  });
  const chevronRotate = chevronProgress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "180deg"] });

  return (
    <View class="gap-3.5" testID="activity-tab">
      <If when={!!statusBannerText()}>
        <View
          class="flex-row items-center gap-2 rounded-row border border-feedback-warning-border bg-feedback-warning-bg px-3 py-2"
          testID="activity-status-banner"
        >
          <View class="size-2 shrink-0 rounded-full bg-feedback-warning" />
          <Text class="min-w-0 flex-1 text-caption text-feedback-warning">{statusBannerText()}</Text>
        </View>
      </If>

      {/* Keep all active works (attention + in-progress) inside works-active for selector compatibility. */}
      <View class="gap-3.5" testID="works-active">
        <If when={attentionWorks().length > 0}>
          <View class="gap-2" testID="works-attention">
            <View class="flex-row items-center justify-between gap-2 px-0.5">
              <View class="flex-row items-center gap-1.5">
                <View class="size-2 rounded-full bg-feedback-warning" />
                <Text role="header" class="text-caption font-semibold text-feedback-warning">需要关注</Text>
                <Text style={tabular} class="rounded-full bg-feedback-warning-bg px-1.5 py-0.5 text-[11px] font-semibold text-feedback-warning">
                  {String(attentionWorks().length)}
                </Text>
              </View>
            </View>
            <View class="gap-2">
              <Each of={attentionWorks()} key={(w) => w.id}>
                {(work) => <WorkSummaryCard work={work()} attention={attentionsByWork().get(work().id)} highlight />}
              </Each>
            </View>
          </View>
        </If>

        <If when={inProgressWorks().length > 0 || attentionWorks().length === 0}>
          <View class="gap-2" testID="works-in-progress">
            <View class="flex-row items-center justify-between gap-2 px-0.5">
              <View class="flex-row items-center gap-1.5">
                <Text role="header" class="text-caption font-semibold text-faint-foreground">正在推进</Text>
                <If when={inProgressWorks().length > 0}>
                  <Text style={tabular} class="text-[11px] font-medium text-faint-foreground">
                    {String(inProgressWorks().length)}
                  </Text>
                </If>
              </View>
            </View>
            <If when={inProgressWorks().length > 0} else={
              <CompactEmptyCard text="暂无进行中的事项" />
            }>
              <View class="gap-2">
                <Each of={inProgressWorks()} key={(w) => w.id}>
                  {(work) => <WorkSummaryCard work={work()} attention={attentionsByWork().get(work().id)} />}
                </Each>
              </View>
            </If>
          </View>
        </If>
      </View>

      <View class="gap-2" testID="upcoming-routines">
        <View class="flex-row items-center justify-between gap-2 px-0.5">
          <View class="flex-row items-center gap-1.5">
            <Text role="header" class="text-caption font-semibold text-faint-foreground">即将触发</Text>
            <If when={tasks().length > 0}>
              <Text style={tabular} class="text-[11px] font-medium text-faint-foreground">
                {String(tasks().length)}
              </Text>
            </If>
          </View>
          <If when={!isRoutinesCompletelyEmpty()}>
            <Pressable
              onPress={manageRoutines}
              testID="routines-manage"
              accessibilityLabel="管理例行"
              class="flex-row items-center gap-0.5 rounded-control px-1.5 py-0.5 hover:bg-chip active:bg-nav-active"
            >
              <Text class="text-caption font-medium text-muted-foreground">管理例行</Text>
              <Icon name="chevronRight" size={12} color={token("faint-foreground")} />
            </Pressable>
          </If>
        </View>

        <If when={tasks().length > 0} else={
          <If when={isRoutinesCompletelyEmpty()} else={<CompactEmptyCard text="暂无即将触发的例行" />}>
            <Pressable
              onPress={manageRoutines}
              testID="routines-empty"
              accessibilityLabel="暂无例行，管理例行"
              tooltip="管理例行"
              class="flex-row items-center justify-between gap-2 rounded-row border border-dashed border-input bg-card px-3 py-3 hover:bg-secondary active:bg-chip"
            >
              <Text class="text-label text-muted-foreground">暂无例行</Text>
              <View class="flex-row items-center gap-1 rounded-control bg-surface-subtle px-2 py-1">
                <Icon name="plus" size={12} color={token("muted-foreground")} />
                <Text class="text-caption font-medium text-muted-foreground">新建</Text>
              </View>
            </Pressable>
          </If>
        }>
          <View class="rounded-row border border-border-subtle bg-card" testID="upcoming-routines-card">
            <Each of={tasks()} key={(t) => t.id}>
              {(task, index) => (
                <RoutineContextMenu
                  botId={currentBot().id}
                  routineId={task().id}
                  name={task().name}
                  testID={`upcoming-routine-${task().id}`}
                >
                  <View class={`${index() > 0 ? "border-t border-divider" : ""} flex-row items-center gap-2.5 px-3 py-2.5`}>
                    <View class="size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
                      <Icon
                        name={task().triggerKind === "schedule" ? "clock" : "gitBranch"}
                        size={14}
                        color={token("muted-foreground")}
                      />
                    </View>
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="line-clamp-1 text-label font-medium text-foreground">{task().name}</Text>
                      <Text class="line-clamp-1 text-caption text-muted-foreground">{task().description}</Text>
                    </View>
                    <Switch
                      label={task().name}
                      checked={task().enabled}
                      disabled={!task().canToggle}
                      onChange={(on) => setTaskEnabled(currentBot().id, task().id, on)}
                    />
                  </View>
                </RoutineContextMenu>
              )}
            </Each>
          </View>
        </If>
      </View>

      <View class="gap-2" testID="works-ended-section">
        <Pressable
          selected={endedExpanded()}
          onPress={() => {
            configureSectionLayout();
            endedExpanded.set(!endedExpanded());
          }}
          accessibilityLabel={`${endedExpanded() ? "收起" : "展开"}已结束`}
          testID="works-ended-toggle"
          class="flex-row items-center justify-between gap-2 rounded-control px-1.5 py-2 hover:bg-chip active:bg-nav-active selected:bg-chip"
        >
          <View class="flex-row items-center gap-1.5">
            <Text class="text-caption font-semibold text-muted-foreground">已结束</Text>
            <Text
              testID="works-ended-count"
              style={tabular}
              class="rounded-full bg-surface-subtle px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
            >
              {String(endedWorks().length)}
            </Text>
          </View>
          <View style={{ transform: [{ rotate: chevronRotate }] }}>
            <Icon name="chevronDown" size={12} color={token("faint-foreground")} />
          </View>
        </Pressable>

        <If when={endedExpanded()}>
          <View class="gap-2" testID="works-ended">
            <If when={endedWorks().length > 0}>
              <View class="flex-row flex-wrap items-center gap-1.5" testID="works-ended-filters">
                {ENDED_FILTER_ITEMS.map((item) => {
                  const active = () => endedFilter() === item.value;
                  return (
                    <Pressable
                      selected={active()}
                      onPress={() => endedFilter.set(item.value)}
                      testID={`works-ended-filter-${item.value}`}
                      accessibilityLabel={`筛选已结束事项：${item.label}`}
                      class={`rounded-full px-2.5 py-1 ${active() ? "bg-primary" : "bg-surface-subtle hover:bg-chip"}`}
                    >
                      <Text class={`text-[11px] font-medium ${active() ? "text-primary-foreground" : "text-muted-foreground"}`}>
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </If>

            <If when={filteredEndedWorks().length > 0} else={
              <CompactEmptyCard text={endedWorks().length === 0 ? "暂无已结束的事项" : "该筛选下暂无已结束事项"} />
            }>
              <View class="rounded-row border border-border-subtle bg-card" testID="works-ended-card">
                <Each of={filteredEndedWorks()} key={(w) => w.id}>
                  {(work, index) => <EndedWorkRow work={work()} separated={index() > 0} />}
                </Each>
              </View>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

function WorkSummaryCard(props: { work: Work; attention?: Attention | undefined; highlight?: boolean }) {
  let cardRef: ViewRef | undefined;
  const view = computed(() =>
    presentWorkCard(props.work, {
      assignment: workAssignment(props.work),
      attention: props.attention,
      connectors: runtime().connectors,
    }),
  );
  const pill = () => pillToneClass[view().badge.tone];
  const isDanger = () => view().badge.tone === "danger";
  const borderClass = () =>
    props.highlight
      ? isDanger()
        ? "border-feedback-error-border"
        : "border-feedback-warning-border"
      : "border-border-subtle";

  return (
    <WorkContextMenu work={props.work}>
      <View ref={(node) => { cardRef = node; }}>
        <Pressable
          onPress={() => {
            void measureRect(cardRef).then((rect) => openWorkDetail(props.work.id, rect));
          }}
          accessibilityLabel={`查看事项 ${props.work.title}，${phaseLabels[props.work.phase]}`}
          testID={`work-${props.work.id}`}
          class={`gap-1.5 rounded-row border ${borderClass()} bg-card p-3 hover:bg-secondary active:bg-chip`}
        >
          <View class="flex-row items-start justify-between gap-2">
            <Text class="min-w-0 flex-1 line-clamp-2 text-label font-semibold text-foreground">{view().title}</Text>
            <View class={`shrink-0 flex-row items-center gap-1 rounded-full px-2 py-0.5 ${pill().box}`}>
              <If when={infoPanelOpen() && view().badge.pulsing}>
                <PulsingDots testID={`work-${props.work.id}-running`} />
              </If>
              <Text class={`text-[11px] font-semibold ${pill().text}`}>{view().badge.label}</Text>
            </View>
          </View>

          <If when={!!view().summary}>
            <Text class="line-clamp-2 text-caption text-muted-foreground">{view().summary}</Text>
          </If>

          <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
            <View class="rounded-md bg-surface-subtle px-1.5 py-0.5">
              <Text class="text-[11px] font-medium text-muted-foreground">{view().assigneeLabel}</Text>
            </View>
            <If when={!!view().folderLabel}>
              <View class="flex-row items-center gap-1 rounded-md bg-surface-subtle px-1.5 py-0.5">
                <Icon name="folder" size={11} color={token("faint-foreground")} />
                <Text class="line-clamp-1 text-[11px] font-medium text-muted-foreground">{view().folderLabel}</Text>
              </View>
            </If>
            <If when={!!view().timeLabel}>
              <Text style={tabular} class="ml-auto text-[11px] text-faint-foreground">{view().timeLabel}</Text>
            </If>
          </View>
        </Pressable>
      </View>
    </WorkContextMenu>
  );
}

function EndedWorkRow(props: { work: Work; separated: boolean }) {
  let rowRef: ViewRef | undefined;
  const view = computed(() =>
    presentWorkCard(props.work, {
      assignment: workAssignment(props.work),
      connectors: runtime().connectors,
    }),
  );
  const pill = () => pillToneClass[view().badge.tone];
  const metaText = () => [view().assigneeLabel, view().timeLabel].filter(Boolean).join(" · ");

  return (
    <WorkContextMenu work={props.work}>
      <View ref={(node) => { rowRef = node; }}>
        <Pressable
          onPress={() => {
            void measureRect(rowRef).then((rect) => openWorkDetail(props.work.id, rect));
          }}
          accessibilityLabel={`查看事项 ${props.work.title}，${phaseLabels[props.work.phase]}`}
          testID={`work-${props.work.id}`}
          class={`${props.separated ? "border-t border-divider" : ""} flex-row items-center gap-2.5 px-3 py-2.5 hover:bg-secondary active:bg-chip`}
        >
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="line-clamp-1 text-label font-medium text-foreground">{view().title}</Text>
            <If when={!!metaText()}>
              <Text class="line-clamp-1 text-[11px] text-faint-foreground">{metaText()}</Text>
            </If>
          </View>
          <View class={`shrink-0 rounded-full px-2 py-0.5 ${pill().box}`}>
            <Text class={`text-[11px] font-medium ${pill().text}`}>{view().badge.label}</Text>
          </View>
        </Pressable>
      </View>
    </WorkContextMenu>
  );
}

function CompactEmptyCard(props: { text: string }) {
  return (
    <View class="rounded-row border border-dashed border-input bg-card px-3 py-3.5">
      <Text class="text-center text-caption text-muted-foreground">{props.text}</Text>
    </View>
  );
}
