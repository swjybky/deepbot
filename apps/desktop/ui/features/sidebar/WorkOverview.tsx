import { cleanup, computed, effect, keymap, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { Popover, Tooltip, type Placement } from "nsh/base";
import { BotAvatar, Icon, MOTION_MS, popoverAnchorStyle, popoverEdgeStyle, Pressable, StaggerRow } from "../../components";
import { useWorkOverview, type WorkOverviewRow } from "../../state/work-overview";
import { markAllDoneWorksSeen, markDoneWorksSeen, unseenDoneWorkIds } from "../../state/work-seen";
import { modalCoversChat, openBot, workOverviewRequest, type OverviewWorkList, type WorkOverviewKind } from "../../state/ui";

const shortcut = "mod+shift+o";
const rowHeight = 44;
const popoverChromeHeight = 18;
const sectionHeaderHeight = 40;
const sectionGap = 6;
const emptySectionHeight = 44;
const partialNoticeHeight = 38;
const heightSafetyMargin = 4;
const fallbackTopInset = 72;
const tabular = { fontVariant: "tabular-nums" } as const;

type OverviewLayoutInput = {
  availableHeight: number;
  runningRows: number;
  doneRows: number;
  showDone: boolean;
  partial: boolean;
};

function fitSectionHeight(rows: number, budget: number) {
  if (rows <= 0 || budget <= 0) return 0;
  const natural = rows * rowHeight;
  if (natural <= budget) return natural;
  return budget >= rowHeight ? Math.floor(budget / rowHeight) * rowHeight : budget;
}

function overviewListHeights({ availableHeight, runningRows, doneRows, showDone, partial }: OverviewLayoutInput) {
  let fixedHeight = popoverChromeHeight + sectionHeaderHeight + heightSafetyMargin;
  if (runningRows === 0) fixedHeight += emptySectionHeight;
  if (showDone) {
    fixedHeight += sectionGap + sectionHeaderHeight;
    if (doneRows === 0) fixedHeight += emptySectionHeight;
  }
  if (partial) fixedHeight += partialNoticeHeight;

  const budget = Math.max(0, Math.floor(availableHeight - fixedHeight));
  const runningNeed = runningRows * rowHeight;
  const doneNeed = showDone ? doneRows * rowHeight : 0;
  if (runningNeed === 0) return { runningHeight: 0, doneHeight: fitSectionHeight(doneRows, budget) };
  if (doneNeed === 0) return { runningHeight: fitSectionHeight(runningRows, budget), doneHeight: 0 };

  const half = Math.floor(budget / 2);
  if (runningNeed <= half) return { runningHeight: runningNeed, doneHeight: fitSectionHeight(doneRows, budget - runningNeed) };
  if (doneNeed <= half) return { runningHeight: fitSectionHeight(runningRows, budget - doneNeed), doneHeight: doneNeed };
  const runningHeight = fitSectionHeight(runningRows, half);
  return { runningHeight, doneHeight: fitSectionHeight(doneRows, budget - runningHeight) };
}

export type WorkOverviewController = ReturnType<typeof createWorkOverview>;

export function createWorkOverview() {
  const openTarget = signal<WorkOverviewKind | null>(null);
  const openedByKey = signal(false);
  const overview = useWorkOverview();
  const running = () => overview().available ? String(overview().runningTotal) : "–";
  const unseen = () => overview().available ? String(overview().unseenTotal) : "–";
  const label = () => `运行概览：进行中 ${running()} 件，已完成未看 ${unseen()} 件（${keymap.label(shortcut)}）`;
  let handledRequestSeq = untracked(workOverviewRequest).seq;

  effect(() => {
    const req = workOverviewRequest();
    if (req.seq <= handledRequestSeq) return;
    handledRequestSeq = req.seq;
    if (modalCoversChat()) return;
    openedByKey.set(false);
    openTarget.set(req.kind);
  });

  effect(() => {
    if (modalCoversChat()) {
      openTarget.set(null);
      return;
    }
    cleanup(keymap.bind(shortcut, () => {
      openedByKey.set(true);
      openTarget.set(openTarget() ? null : "running");
    }, { when: "always" }));
  });
  effect(() => {
    if (openTarget()) cleanup(keymap.bind("escape", () => openTarget.set(null), { when: "always" }));
  });

  const selectBot = (id: string, kind: OverviewWorkList) => {
    openTarget.set(null);
    openBot(id, kind);
  };
  const clearAllUnseen = () => {
    markAllDoneWorksSeen();
  };
  const clearBotUnseen = (botId: string) => {
    untracked(() => {
      const ids = unseenDoneWorkIds(botId);
      if (ids.size > 0) markDoneWorksSeen(botId, new Set(ids.keys()));
    });
  };

  return { openTarget, openedByKey, overview, running, unseen, label, selectBot, clearAllUnseen, clearBotUnseen };
}

export function WorkOverviewButton(props: { controller: WorkOverviewController; kind: WorkOverviewKind }) {
  const { controller, kind } = props;
  const placement = signal<Placement>("bottom");
  const topInset = signal(fallbackTopInset);
  const align = kind === "running" ? "start" : "end";
  const isOpen = () => controller.openTarget() === kind;
  const listHeights = computed(() => overviewListHeights({
    availableHeight: Math.max(0, windowSize().height - topInset()),
    runningRows: controller.overview().running.length,
    doneRows: controller.overview().done.length,
    showDone: controller.overview().available,
    partial: controller.overview().partial,
  }));

  const circle = kind === "running"
    ? (
      <View testID="sidebar-work-overview" accessibilityLabel={controller.label()}>
        <CountCircle testID="work-overview-running-total" icon="activity" label={`进行中 ${controller.running()} 件`}
          value={controller.running()} active={controller.overview().runningTotal > 0} />
      </View>
    )
    : (
      <CountCircle testID="work-overview-unseen-total" icon="check" label={`已完成未看 ${controller.unseen()} 件`}
        value={controller.unseen()} active={controller.overview().unseenTotal > 0} />
    );

  const popover = (
    <Popover
      open={isOpen()}
      onOpenChange={({ open: next }) => {
        if (next) {
          controller.openedByKey.set(false);
          controller.openTarget.set(modalCoversChat() ? null : kind);
        } else if (controller.openTarget() === kind) {
          controller.openTarget.set(null);
        }
      }}
      onPosition={({ placement: side, available }) => {
        placement.set(side);
        if (side === "bottom" && available.height > 0) {
          const inset = windowSize().height - available.height;
          if (inset >= 0) topInset.set(inset);
        }
      }}
      align={align}
      offset={8}
      margin={12}
      popupClass="w-[296px] rounded-row border border-edge bg-popover p-2 shadow-popover"
      popupStyle={popoverAnchorStyle(placement(), align, controller.openedByKey() ? MOTION_MS.desktop.popoverKey : MOTION_MS.desktop.popover)}
      popupStartingStyle={popoverEdgeStyle(placement())}
      popupEndingStyle={popoverEdgeStyle(placement())}
      trigger={circle}
    >
      <If when={isOpen()}>
        <View testID="work-overview" class="gap-1.5 select-none">
          <OverviewSection kind="running" rows={controller.overview().running} total={controller.overview().runningTotal}
            listHeight={listHeights().runningHeight} onSelect={controller.selectBot}
            emptyLabel={controller.overview().available ? "暂无正在执行的事项" : "暂无法读取运行状态"} />
          <If when={controller.overview().available}>
            <OverviewSection kind="done" rows={controller.overview().done} total={controller.overview().doneTotal} unseen={controller.overview().unseenTotal}
              listHeight={listHeights().doneHeight} onSelect={controller.selectBot}
              onClearAll={controller.clearAllUnseen} onClearBot={controller.clearBotUnseen} emptyLabel="暂无已完成的事项" />
          </If>
          <If when={controller.overview().partial}>
            <Text class="px-2 py-1 text-caption text-muted-foreground">部分 Bot 状态暂不可用</Text>
          </If>
        </View>
      </If>
    </Popover>
  );
  // Keep the tooltip on its own anchor so the Popover trigger's overlay does not replace it.
  return (
    <View tooltip={<Tooltip placement="bottom" align={align} disabled={isOpen()} class="rounded-control bg-primary px-2 py-1">
      <Text class="text-caption text-primary-foreground">{controller.label()}</Text>
    </Tooltip>}>
      {popover}
    </View>
  );
}

/** One round count: its icon above the number, both inside the circle. Running and unseen share the same look. */
function CountCircle(props: { testID: string; icon: "activity" | "check"; label: string; value: string; active: boolean }) {
  return (
    <View testID={props.testID} accessibilityLabel={props.label}
      class="size-9 items-center justify-center gap-px rounded-full border border-edge bg-card hover:bg-secondary active:bg-chip">
      <Icon name={props.icon} size={12} strokeWidth={2} color={token(props.active ? "foreground" : "faint-foreground")} />
      <Text style={tabular}
        class={`text-caption leading-none ${props.active ? "font-semibold text-foreground" : "font-medium text-faint-foreground"}`}>{props.value}</Text>
    </View>
  );
}

function OverviewSection(props: {
  kind: OverviewWorkList; rows: WorkOverviewRow[]; total: number; unseen?: number; listHeight: number;
  emptyLabel: string; onSelect: (id: string, kind: OverviewWorkList) => void;
  onClearAll?: () => void; onClearBot?: (id: string) => void;
}) {
  const title = props.kind === "running" ? "正在执行" : "已完成";
  const hasRows = computed(() => props.rows.length > 0);
  const hasUnseen = computed(() => (props.unseen ?? 0) > 0);
  return (
    <View testID={`work-overview-${props.kind}`} class="gap-1">
      <View class="h-9 flex-row items-center justify-between gap-2 px-2">
        <Text role="header" class="text-body font-semibold text-popover-foreground">{title}</Text>
        <If when={hasRows()}>
          <View class="flex-row items-center gap-1.5">
            <Text class="rounded-full bg-chip px-2 py-0.5 text-caption font-medium text-foreground">
              {hasUnseen() ? `${props.unseen} 未看` : `${props.total} 件`}
            </Text>
            <If when={props.kind === "done" && hasUnseen() && !!props.onClearAll}>
              <Pressable
                testID="work-overview-clear-unseen"
                accessibilityLabel="清空全部已完成未看"
                tooltip="将全部已完成未看标为已看"
                onPress={() => props.onClearAll?.()}
                class="h-6 flex-row items-center gap-1 rounded-full border border-edge bg-card px-2 transition-colors duration-100 motion-reduce:transition-none hover:bg-chip active:bg-nav-active"
              >
                <Icon name="check" size={11} strokeWidth={2.2} color={token("foreground")} />
                <Text class="text-caption font-medium text-foreground">清空未看</Text>
              </Pressable>
            </If>
          </View>
        </If>
      </View>
      <If when={hasRows()} else={
        <View class="min-h-11 justify-center rounded-control bg-secondary px-2">
          <Text class="text-label text-muted-foreground">{props.emptyLabel}</Text>
        </View>
      }>
        <Scroll testID={`work-overview-${props.kind}-scroll`} style={{ height: props.listHeight }}>
          <Each of={props.rows} key={bot => bot.id}>
            {(bot, index) => (
              <StaggerRow index={index()} baseDelay={75}>
                <View class="h-11 flex-row items-center gap-1">
                  <Pressable testID={`work-overview-${props.kind}-bot-${bot().id}`}
                    onPress={() => props.onSelect(bot().id, props.kind)}
                    class="h-11 min-w-0 flex-1 flex-row items-center gap-2.5 rounded-control px-2 transition-colors duration-100 motion-reduce:transition-none hover:bg-chip active:bg-nav-active">
                    <BotAvatar size={30} shape={bot().shape} color={bot().color} />
                    <View class="min-w-0 flex-1">
                      <Text class="line-clamp-1 text-body text-popover-foreground">{bot().name}</Text>
                      <If when={!!bot().hostLabel}>
                        <Text class="line-clamp-1 text-caption text-muted-foreground">{bot().hostLabel}</Text>
                      </If>
                    </View>
                    <View class="shrink-0 flex-row items-baseline gap-1">
                      <Text class="text-heading font-semibold text-popover-foreground" style={tabular}>{String(bot().count)}</Text>
                      <Text class="text-caption text-muted-foreground">件</Text>
                    </View>
                  </Pressable>
                  <If when={props.kind === "done" && bot().unseen > 0}>
                    <Pressable
                      testID={`work-overview-done-unseen-${bot().id}`}
                      accessibilityLabel={`将 ${bot().name} 的 ${bot().unseen} 件已完成未看标为已看`}
                      tooltip="点击标为已看"
                      onPress={() => props.onClearBot?.(bot().id)}
                      class="mr-1 h-6 shrink-0 flex-row items-center gap-1 rounded-full border border-edge bg-chip px-2 transition-colors duration-100 motion-reduce:transition-none hover:bg-nav-active active:bg-track"
                    >
                      <Text style={tabular} class="text-caption font-medium text-foreground">{String(bot().unseen)}</Text>
                      <Text class="text-caption text-muted-foreground">未看</Text>
                      <Icon name="check" size={11} strokeWidth={2.2} color={token("muted-foreground")} />
                    </Pressable>
                  </If>
                </View>
              </StaggerRow>
            )}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
