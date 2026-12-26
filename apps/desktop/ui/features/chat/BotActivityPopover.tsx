import { cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, View, windowSize, type ViewRef } from "nsh";
import { Popover, Tooltip, type Placement } from "nsh/base";
import type { PanelRow } from "../../../../../packages/agent/src/protocol";
import { measureRect, MOTION_MS, popoverAnchorStyle, popoverEdgeStyle, Pressable, PulsingDots, StaggerRow, Switch } from "../../components";
import { currentBot, currentBotId, currentRuntimeBot, currentWorks, setTaskEnabled } from "../../state/bots";
import { connected, phaseLabels, readPeerPanel } from "../../state/runtime";
import { modalCoversChat, openWorkDetail } from "../../state/ui";
import { botActivityListHeights, formatRunningBadge, selectRunningWorks } from "./bot-activity-model";
import { WorkContextMenu } from "../bot-info/WorkContextMenu";

const fallbackTopInset = 72;
const tabular = { fontVariant: "tabular-nums" } as const;

const PAUSED_ROUTINE_SUFFIX = " · 已暂停";
const WAIT_ROUTINE_MARKER = " · 等待「";

type PeerWorkRow = { id: string; title: string; state?: string };
type PeerRoutineRow = { key: string; title: string; description: string };
type PeerActivityState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "offline"; message: string }
  | { status: "error"; message: string }
  | { status: "ready"; works: readonly PeerWorkRow[]; routines: readonly PeerRoutineRow[] };

function isPeerRunningRow(row: PanelRow): boolean {
  return row.kind === "work" && (row.state === "进行中" || row.state === "执行中");
}

function parsePeerRoutine(raw: string): { title: string; description: string } {
  if (raw.endsWith(PAUSED_ROUTINE_SUFFIX)) {
    const base = raw.slice(0, -PAUSED_ROUTINE_SUFFIX.length) || raw;
    const waitIdx = base.indexOf(WAIT_ROUTINE_MARKER);
    if (waitIdx > 0) return { title: base.slice(0, waitIdx), description: `已暂停 · ${base.slice(waitIdx + 3)}` };
    return { title: base, description: "已暂停" };
  }
  const waitIdx = raw.indexOf(WAIT_ROUTINE_MARKER);
  if (waitIdx > 0 && raw.endsWith("」完成")) return { title: raw.slice(0, waitIdx), description: raw.slice(waitIdx + 3) };
  return { title: raw, description: "已启用" };
}

function parsePeerRoutines(rows: readonly string[]): PeerRoutineRow[] {
  const seen = new Map<string, number>();
  return rows.map((raw) => {
    const parsed = parsePeerRoutine(raw);
    const count = seen.get(parsed.title) ?? 0;
    seen.set(parsed.title, count + 1);
    return { ...parsed, key: `${parsed.title}#${count}` };
  });
}

function singleLine(text?: string): string {
  return text ? text.replace(/\s+/g, " ").trim() : "";
}

/** Circular running-work counter badge beside the chat BotPill with an anchored popover for works & upcoming routines. */
export function BotActivityBadge() {
  const open = signal(false);
  const placement = signal<Placement>("bottom");
  const topInset = signal(fallbackTopInset);
  const peerState = signal<PeerActivityState>({ status: "idle" });

  const isPeer = computed(() => {
    const bot = currentBot();
    return Boolean(bot.isRemote || bot.share?.role === "guest");
  });
  const localRunningWorks = computed(() => selectRunningWorks(currentWorks()));
  const localRoutines = computed(() => currentBot().tasks);
  const runningCount = computed(() => {
    if (isPeer()) return currentRuntimeBot()?.runningWorkCount ?? 0;
    return localRunningWorks().length;
  });
  const badge = computed(() => formatRunningBadge(runningCount()));
  const isActive = () => badge().tone === "active";

  const peerWorks = computed(() => {
    const state = peerState();
    return state.status === "ready" ? state.works : [];
  });
  const peerRoutines = computed(() => {
    const state = peerState();
    return state.status === "ready" ? state.routines : [];
  });
  const workCount = computed(() => (isPeer() ? peerWorks().length : localRunningWorks().length));
  const routineCount = computed(() => (isPeer() ? peerRoutines().length : localRoutines().length));

  const listHeights = computed(() => botActivityListHeights({
    availableHeight: Math.max(0, windowSize().height - topInset()),
    workRows: workCount(),
    routineRows: routineCount(),
  }));

  let lastBotId = untracked(currentBotId);
  effect(() => {
    const nextBotId = currentBotId();
    if (nextBotId !== lastBotId) {
      lastBotId = nextBotId;
      open.set(false);
    }
  });

  effect(() => {
    if (modalCoversChat()) open.set(false);
  });

  effect(() => {
    if (open()) cleanup(keymap.bind("escape", () => open.set(false), { when: "always" }));
  });

  let peerRequestSeq = 0;
  effect(() => {
    const isOpen = open();
    const peer = isPeer();
    const bot = currentBot();
    const isOnline = connected() && bot.ownershipStatus === "remote_online";
    if (!isOpen || !peer) {
      peerRequestSeq++;
      peerState.set({ status: "idle" });
      return;
    }
    if (!isOnline) {
      peerRequestSeq++;
      peerState.set({ status: "offline", message: "所属电脑当前离线，暂无法查看实时列表" });
      return;
    }
    const seq = ++peerRequestSeq;
    const watch = crypto.randomUUID();
    peerState.set({ status: "loading" });
    void readPeerPanel(bot.id, { topic: "activity", watch }).then(
      (result) => {
        if (seq !== peerRequestSeq) return;
        const works = (result.rows ?? []).filter(isPeerRunningRow).map((row) => ({
          id: row.id,
          title: row.title,
          ...(row.state ? { state: row.state } : {}),
        }));
        const upcoming = result.sections?.find((section) => section.title === "即将进行")?.rows ?? [];
        peerState.set({ status: "ready", works, routines: parsePeerRoutines(upcoming) });
      },
      (error) => {
        if (seq !== peerRequestSeq) return;
        peerState.set({ status: "error", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      void readPeerPanel(bot.id, { topic: "activity", watch, close: true }).catch(() => {});
    };
  });

  const badgeLabel = () => `查看 ${currentBot().name} 的正在执行事项与即将进行的例行，当前正在执行 ${badge().count} 件`;
  const tooltipLabel = () => `正在执行 ${badge().count} 件 · 查看事项与例行`;

  const worksEmptyText = () => {
    if (!isPeer()) return "暂无正在执行的事项";
    const state = peerState();
    if (state.status === "loading") return "正在读取远端事项…";
    if (state.status === "offline" || state.status === "error") return state.message;
    return "暂无正在执行的事项";
  };

  const routinesEmptyText = () => {
    if (!isPeer()) return "暂无即将进行的例行";
    const state = peerState();
    if (state.status === "loading") return "正在读取远端例行…";
    if (state.status === "offline" || state.status === "error") return state.message;
    return "暂无即将进行的例行";
  };

  const openLocalWork = (workId: string, node?: ViewRef) => {
    void measureRect(node).then((rect) => {
      open.set(false);
      openWorkDetail(workId, rect);
    });
  };

  const triggerCircle = (
    <View
      testID="chat-header-work-badge"
      role="button"
      accessibilityLabel={badgeLabel()}
      class="size-10 cursor-pointer select-none items-center justify-center rounded-full border border-edge bg-card shadow-float transition-colors duration-150 motion-reduce:transition-none hover:bg-secondary active:bg-chip"
    >
      <Text
        testID="chat-header-work-badge-count"
        style={tabular}
        class={`leading-none ${badge().text.length >= 3 ? "text-caption" : "text-label"} ${
          isActive()
            ? "font-semibold text-foreground"
            : open()
              ? "font-medium text-foreground"
              : "font-medium text-muted-foreground"
        }`}
      >
        {badge().text}
      </Text>
    </View>
  );

  const popover = (
    <Popover
      open={open()}
      onOpenChange={({ open: next }) => {
        open.set(next && !modalCoversChat());
      }}
      onPosition={({ placement: side, available }) => {
        placement.set(side);
        if (side === "bottom" && available.height > 0) {
          const inset = windowSize().height - available.height;
          if (inset >= 0) topInset.set(inset);
        }
      }}
      placement="bottom"
      align="center"
      offset={8}
      margin={12}
      popupClass="w-[320px] rounded-row border border-edge bg-popover p-2.5 shadow-popover"
      popupStyle={popoverAnchorStyle(placement(), "center", MOTION_MS.desktop.popover)}
      popupStartingStyle={popoverEdgeStyle(placement())}
      popupEndingStyle={popoverEdgeStyle(placement())}
      trigger={triggerCircle}
    >
      <If when={open()}>
        <View testID="chat-header-activity-popover" class="gap-2 select-none">
          <View testID="chat-header-works-section" class="gap-1">
            <SectionHeader title="正在执行的事项" countText={workCount() > 0 ? `${workCount()} 件` : ""} />
            <If when={workCount() > 0} else={<EmptySection testID="chat-header-works-empty" text={worksEmptyText()} />}>
              <Scroll testID="chat-header-works-scroll" style={{ height: listHeights().worksHeight }}>
                <If when={!isPeer()} else={
                  <Each of={peerWorks()} key={(item) => item.id}>
                    {(item, index) => (
                      <StaggerRow index={index()} baseDelay={60}>
                        <View testID={`chat-header-work-${item().id}`} class="h-[52px] flex-row items-center gap-2.5 rounded-control px-2.5">
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="line-clamp-1 text-body font-medium text-popover-foreground">{item().title}</Text>
                            <Text class="line-clamp-1 text-caption text-muted-foreground">{item().state ?? "执行中"}</Text>
                          </View>
                          <PulsingDots testID={`chat-header-work-${item().id}-running`} />
                        </View>
                      </StaggerRow>
                    )}
                  </Each>
                }>
                  <Each of={localRunningWorks()} key={(work) => work.id}>
                    {(work, index) => {
                      let rowRef: ViewRef | undefined;
                      return (
                        <StaggerRow index={index()} baseDelay={60}>
                          <WorkContextMenu work={work()} onBeforeJump={() => open.set(false)}>
                            <View ref={(node) => { rowRef = node; }}>
                              <Pressable
                                testID={`chat-header-work-${work().id}`}
                                accessibilityLabel={`查看正在执行的事项 ${work().title}`}
                                onPress={() => openLocalWork(work().id, rowRef)}
                                class="h-[52px] flex-row items-center gap-2.5 rounded-control px-2.5 transition-colors duration-100 motion-reduce:transition-none hover:bg-chip active:bg-nav-active"
                              >
                                <View class="min-w-0 flex-1 gap-0.5">
                                  <Text class="line-clamp-1 text-body font-medium text-popover-foreground">{work().title}</Text>
                                  <Text class="line-clamp-1 text-caption text-muted-foreground">{singleLine(work().progress) || phaseLabels[work().phase]}</Text>
                                </View>
                                <PulsingDots testID={`chat-header-work-${work().id}-running`} />
                              </Pressable>
                            </View>
                          </WorkContextMenu>
                        </StaggerRow>
                      );
                    }}
                  </Each>
                </If>
              </Scroll>
            </If>
          </View>

          <View class="mx-1 h-px bg-divider" />

          <View testID="chat-header-routines-section" class="gap-1">
            <SectionHeader title="即将进行的例行" countText={routineCount() > 0 ? `${routineCount()} 条` : ""} />
            <If when={routineCount() > 0} else={<EmptySection testID="chat-header-routines-empty" text={routinesEmptyText()} />}>
              <Scroll testID="chat-header-routines-scroll" style={{ height: listHeights().routinesHeight }}>
                <If when={!isPeer()} else={
                  <Each of={peerRoutines()} key={(item) => item.key}>
                    {(item, index) => (
                      <StaggerRow index={index()} baseDelay={60}>
                        <View testID={`chat-header-routine-${index()}`} class="h-[52px] justify-center gap-0.5 rounded-control px-2.5">
                          <Text class="line-clamp-1 text-body text-popover-foreground">{item().title}</Text>
                          <Text class="line-clamp-1 text-caption text-muted-foreground">{item().description}</Text>
                        </View>
                      </StaggerRow>
                    )}
                  </Each>
                }>
                  <Each of={localRoutines()} key={(task) => task.id}>
                    {(task, index) => (
                      <StaggerRow index={index()} baseDelay={60}>
                        <View testID={`chat-header-routine-${task().id}`} class="h-[52px] flex-row items-center gap-2.5 rounded-control px-2.5">
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="line-clamp-1 text-body text-popover-foreground">{task().name}</Text>
                            <Text class="line-clamp-1 text-caption text-muted-foreground">{task().description}</Text>
                          </View>
                          <Switch
                            label={`切换例行 ${task().name}`}
                            checked={task().enabled}
                            disabled={!task().canToggle}
                            onChange={(on) => setTaskEnabled(currentBot().id, task().id, on)}
                          />
                        </View>
                      </StaggerRow>
                    )}
                  </Each>
                </If>
              </Scroll>
            </If>
          </View>
        </View>
      </If>
    </Popover>
  );

  // Keep the tooltip on its own anchor so the Popover trigger's overlay does not replace it.
  return (
    <View
      tooltip={
        <Tooltip placement="bottom" align="center" disabled={open()} class="rounded-control bg-primary px-2 py-1">
          <Text class="text-caption text-primary-foreground">{tooltipLabel()}</Text>
        </Tooltip>
      }
    >
      {popover}
    </View>
  );
}

function SectionHeader(props: { title: string; countText: string }) {
  return (
    <View class="h-9 flex-row items-center justify-between gap-2 px-2">
      <Text role="header" class="text-body font-semibold text-popover-foreground">{props.title}</Text>
      <If when={!!props.countText}>
        <Text style={tabular} class="rounded-full bg-chip px-2 py-0.5 text-caption font-medium text-foreground">
          {props.countText}
        </Text>
      </If>
    </View>
  );
}

function EmptySection(props: { testID: string; text: string }) {
  return (
    <View testID={props.testID} class="min-h-11 justify-center rounded-control bg-secondary px-3">
      <Text class="text-label text-muted-foreground">{props.text}</Text>
    </View>
  );
}
