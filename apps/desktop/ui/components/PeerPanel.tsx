import { cleanup, computed, effect, Image, signal, Text, token, untracked, View, type JSX } from "nsh";
import { PANEL_LIST_TOPICS, type PanelQuery, type PanelResult, type PanelRow, type PanelSection, type PanelTab, type PanelTopic } from "../../../../packages/agent/src/protocol";
import type { IconName } from "../theme/icons";
import { Icon } from "./Icon";
import { IconButton } from "./IconButton";
import { Pressable } from "./Pressable";
import { PulsingDots } from "./PulsingDots";

export type PanelReader = (q: PanelQuery) => Promise<PanelResult>;
type Props = {
  scope: string;
  tab: PanelTab;
  online: boolean;
  reader: () => PanelReader;
  openFile?: ((id: string, name: string) => void) | undefined;
  registerBack?: (back?: () => boolean) => void;
  workList?: "running" | "done" | undefined;
  exitWorkList?: () => void;
  onWorkRead?: ((id: string) => void) | undefined;
  canInspectRoutine?: boolean | undefined;
};

type PeerBadgeTone = "running" | "warn" | "success" | "danger" | "neutral";

const tabular = { fontVariant: "tabular-nums" } as const;
const key = (row: PanelRow) => row.kind + ":" + row.id;
const list = (topic: PanelTopic) => PANEL_LIST_TOPICS.some((t) => t === topic);
const PAUSED_ROUTINE_SUFFIX = " · 已暂停";
const WAIT_ROUTINE_MARKER = " · 等待「";

const badgeToneClass: Record<PeerBadgeTone, { box: string; text: string }> = {
  running: { box: "bg-feedback-info-bg", text: "text-feedback-info" },
  warn: { box: "bg-feedback-warning-bg", text: "text-feedback-warning" },
  success: { box: "bg-feedback-success-bg", text: "text-feedback-success" },
  danger: { box: "bg-feedback-error-bg", text: "text-feedback-error" },
  neutral: { box: "bg-surface-subtle", text: "text-muted-foreground" },
};

const isRunningWork = (row: PanelRow) => row.state === "进行中" || row.state === "执行中";

function workStateBadge(state: string | undefined): { label: string; tone: PeerBadgeTone; pulsing: boolean } | undefined {
  if (!state) return undefined;
  if (state === "进行中" || state === "执行中") return { label: state, tone: "running", pulsing: true };
  if (state === "等待" || state === "待检查" || state === "待确认") return { label: state, tone: "warn", pulsing: false };
  if (state === "完成" || state === "已完成") return { label: state, tone: "success", pulsing: false };
  if (state === "失败" || state === "已失败") return { label: state, tone: "danger", pulsing: false };
  return { label: state, tone: "neutral", pulsing: false };
}

function routineStateTone(state: string | undefined): PeerBadgeTone {
  if (!state) return "neutral";
  if (state.includes("等待")) return "running";
  if (state.includes("已启用")) return "success";
  if (state.includes("失败") || state.includes("缺失")) return "danger";
  return "neutral";
}

function parseUpcomingRoutine(raw: string): {
  title: string;
  description: string;
  mode: "schedule" | "work_done";
  paused: boolean;
} {
  if (raw.endsWith(PAUSED_ROUTINE_SUFFIX)) {
    const base = raw.slice(0, -PAUSED_ROUTINE_SUFFIX.length) || raw;
    const waitIdx = base.indexOf(WAIT_ROUTINE_MARKER);
    if (waitIdx > 0) {
      return {
        title: base.slice(0, waitIdx),
        description: `已暂停 · ${base.slice(waitIdx + 3)}`,
        mode: "work_done",
        paused: true,
      };
    }
    return { title: base, description: "已暂停", mode: "schedule", paused: true };
  }
  const waitIdx = raw.indexOf(WAIT_ROUTINE_MARKER);
  if (waitIdx > 0 && raw.endsWith("」完成")) {
    return {
      title: raw.slice(0, waitIdx),
      description: raw.slice(waitIdx + 3),
      mode: "work_done",
      paused: false,
    };
  }
  return { title: raw, description: "已启用", mode: "schedule", paused: false };
}

function upcomingRoutineItems(rows: readonly string[]) {
  const seen = new Map<string, number>();
  return rows.map((raw, index) => {
    const parsed = parseUpcomingRoutine(raw);
    const count = seen.get(parsed.title) ?? 0;
    seen.set(parsed.title, count + 1);
    return { ...parsed, key: `${parsed.title}#${count}`, index };
  });
}

function sectionIcon(title: string): IconName | undefined {
  if (title === "电脑") return "monitor";
  if (title === "主管") return "users";
  if (title === "名字" || title === "人设与工作要求") return "edit";
  if (title === "模型配置") return "model";
  if (title === "事项并发上限") return "activity";
  if (title === "规矩") return "layers";
  if (title === "已启用技能") return "skill";
  if (title === "文件夹") return "folder";
  if (title === "完成后接力") return "gitBranch";
  return undefined;
}

function PeerSectionHead(props: { title: string; count?: number | undefined; trailing?: JSX.Element | undefined }) {
  return (
    <View class="flex-row items-center justify-between gap-2 px-0.5">
      <View class="flex-row items-center gap-1.5">
        <Text role="header" class="text-caption font-semibold text-faint-foreground">
          {props.title}
        </Text>
        <If when={props.count !== undefined && props.count > 0}>
          <Text style={tabular} class="text-[11px] font-medium text-faint-foreground">
            {String(props.count)}
          </Text>
        </If>
      </View>
      {props.trailing}
    </View>
  );
}

function PeerEmptyCard(props: { text: string; testID?: string | undefined }) {
  return (
    <View class="rounded-xl border border-dashed border-input bg-card px-3 py-3.5" testID={props.testID}>
      <Text class="text-center text-caption text-muted-foreground">{props.text}</Text>
    </View>
  );
}

function PeerWorkCard(props: { row: PanelRow; onPress: () => void }) {
  const badge = () => workStateBadge(props.row.state);
  const pill = () => (badge() ? badgeToneClass[badge()!.tone] : undefined);
  const highlightBorder = () => {
    const tone = badge()?.tone;
    if (tone === "danger") return "border-feedback-error-border";
    if (tone === "warn") return "border-feedback-warning-border";
    return "border-border-subtle";
  };

  return (
    <Pressable
      onPress={props.onPress}
      accessibilityLabel={props.row.state ? `查看事项 ${props.row.title}，${props.row.state}` : `查看事项 ${props.row.title}`}
      testID={`peer-work-${props.row.id}`}
      class={`gap-1.5 rounded-xl border ${highlightBorder()} bg-card p-3 hover:bg-secondary active:bg-chip`}
    >
      <View class="flex-row items-start justify-between gap-2">
        <Text class="min-w-0 flex-1 line-clamp-2 text-label font-semibold text-foreground">{props.row.title}</Text>
        <If when={Boolean(badge())}>
          <View class={`shrink-0 flex-row items-center gap-1 rounded-full px-2 py-0.5 ${pill()!.box}`}>
            <If when={isRunningWork(props.row)}>
              <PulsingDots testID={`peer-work-${props.row.id}-running`} />
            </If>
            <Text class={`text-[11px] font-semibold ${pill()!.text}`}>{badge()!.label}</Text>
          </View>
        </If>
      </View>
    </Pressable>
  );
}

function PeerRoutineItem(props: {
  title: string;
  description?: string | undefined;
  mode: "schedule" | "work_done";
  paused?: boolean;
  separated?: boolean;
  testID: string;
  onPress?: (() => void) | undefined;
}) {
  const tone = () => badgeToneClass[routineStateTone(props.description)];
  const inner = (
    <>
      <View class="size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
        <Icon
          name={props.mode === "schedule" ? "clock" : "gitBranch"}
          size={13}
          color={token(props.paused ? "faint-foreground" : "icon-foreground")}
        />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`line-clamp-1 text-label font-medium ${props.paused ? "text-muted-foreground" : "text-foreground"}`}>
          {props.title}
        </Text>
        <If when={Boolean(props.description)}>
          <Text class="line-clamp-1 text-caption text-muted-foreground">{props.description}</Text>
        </If>
      </View>
      <If when={Boolean(props.onPress)}>
        <Icon name="chevronRight" size={13} color={token("faint-foreground")} />
      </If>
      <If when={!props.onPress && Boolean(props.description)}>
        <View class={`shrink-0 rounded-full px-1.5 py-0.5 ${tone().box}`}>
          <Text class={`text-[10px] font-medium ${tone().text}`}>
            {props.paused ? "已暂停" : props.mode === "work_done" ? "接力" : "定时"}
          </Text>
        </View>
      </If>
    </>
  );

  if (props.onPress) {
    return (
      <Pressable
        onPress={props.onPress}
        accessibilityLabel={props.title}
        testID={props.testID}
        class={`${props.separated ? "border-t border-divider" : ""} flex-row items-center gap-2.5 px-3 py-2.5 hover:bg-secondary active:bg-chip`}
      >
        {inner}
      </Pressable>
    );
  }
  return (
    <View
      testID={props.testID}
      class={`${props.separated ? "border-t border-divider" : ""} flex-row items-center gap-2.5 px-3 py-2.5`}
    >
      {inner}
    </View>
  );
}

function PeerRowLink(props: {
  title: string;
  subtitle?: string | undefined;
  status?: string | undefined;
  icon?: IconName | undefined;
  separated?: boolean;
  standalone?: boolean;
  id: string;
  press: () => void;
}) {
  const badge = () => (props.status ? workStateBadge(props.status) : undefined);
  const pill = () => (badge() ? badgeToneClass[badge()!.tone] : undefined);
  return (
    <Pressable
      onPress={props.press}
      accessibilityLabel={props.title}
      testID={props.id}
      class={`${
        props.standalone
          ? "rounded-xl border border-border-subtle bg-card"
          : props.separated
            ? "border-t border-divider"
            : ""
      } flex-row items-center gap-2.5 px-3 py-2.5 hover:bg-secondary active:bg-chip`}
    >
      <If when={Boolean(props.icon)}>
        <View class="size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
          <Icon name={props.icon!} size={13} color={token("icon-foreground")} />
        </View>
      </If>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="line-clamp-2 text-label font-medium text-foreground">{props.title}</Text>
        <If when={Boolean(props.subtitle)}>
          <Text class="line-clamp-1 text-caption text-muted-foreground">{props.subtitle}</Text>
        </If>
      </View>
      <If when={Boolean(badge())}>
        <View class={`shrink-0 rounded-full px-2 py-0.5 ${pill()!.box}`}>
          <Text class={`text-[11px] font-medium ${pill()!.text}`}>{badge()!.label}</Text>
        </View>
      </If>
      <Icon name="chevronRight" size={13} color={token("faint-foreground")} />
    </Pressable>
  );
}

function PeerSectionCard(props: { section: PanelSection; configStyle?: boolean }) {
  const iconName = () => sectionIcon(props.section.title);
  const isMono = () => props.section.title === "文件夹";

  return (
    <View class="gap-1.5" testID={`peer-section-${props.section.title}`}>
      <PeerSectionHead
        title={props.section.title}
        count={props.configStyle && props.section.rows.length > 1 ? props.section.rows.length : undefined}
      />
      <View class="rounded-xl border border-border-subtle bg-card">
        <If
          when={props.section.rows.length > 0}
          else={
            <View class="px-3 py-2.5">
              <Text class="text-caption text-muted-foreground">暂无</Text>
            </View>
          }
        >
          <Each of={props.section.rows}>
            {(row, index) => (
              <View class={`${index() > 0 ? "border-t border-divider" : ""} flex-row items-start gap-2.5 px-3 py-2.5`}>
                <If when={index() === 0 && Boolean(iconName())}>
                  <View class="mt-0.5 size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
                    <Icon name={iconName()!} size={13} color={token("icon-foreground")} />
                  </View>
                </If>
                <Text
                  class={`min-w-0 flex-1 ${
                    isMono() ? "font-mono text-[11.5px] text-muted-foreground" : "text-label text-foreground"
                  }`}
                >
                  {row()}
                </Text>
              </View>
            )}
          </Each>
        </If>
      </View>
    </View>
  );
}

export function PeerPanel(p: Props) {
  const rows = signal<PanelRow[]>([]);
  const sections = signal<PanelSection[]>([]);
  const picture = signal("");
  const more = signal(false);
  const files = signal<NonNullable<PanelResult["files"]>>([]);
  const moreRoutines = signal(false);
  const loading = signal(true);
  const error = signal("");
  const path = signal<{ topic: PanelTopic; item?: string }[]>([]);

  const rootTopic = () => p.workList ?? p.tab;
  const scope = computed(() => JSON.stringify([p.scope, rootTopic()]));
  let lastScope = "";
  let lastView = "";
  let generation = 0;
  let readMore: (() => void) | undefined;
  let retry: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let leave: (() => void) | undefined;

  const clear = () => {
    rows.set([]);
    sections.set([]);
    files.set([]);
    picture.set("");
    more.set(false);
    moreRoutines.set(false);
    error.set("");
    loading.set(true);
  };

  const back = () => {
    if (path().length) path.set(path().slice(0, -1));
    else if (p.workList && p.exitWorkList) p.exitWorkList();
    else return false;
    return true;
  };

  const enter = (topic: PanelTopic, item?: string) =>
    path.set([...path(), { topic, ...(item ? { item } : {}) }]);

  const topic = () => path()[path().length - 1]?.topic ?? rootTopic();
  p.registerBack?.(back);

  function start() {
    const n = ++generation;
    clearTimeout(retryTimer);
    leave?.();
    leave = undefined;
    readMore = undefined;
    clear();
    if (!p.online) {
      loading.set(false);
      error.set("归属电脑离线");
      return;
    }
    const read = p.reader();
    const target = path()[path().length - 1] ?? { topic: rootTopic() };
    const readScope = scope();
    const watch = crypto.randomUUID();
    const watching = list(target.topic) || (target.topic === "work" && !!p.onWorkRead);
    let version = "";
    let request = 0;
    let retryMs = 700;
    const base: PanelQuery = { ...target, watch };
    if (watching) {
      leave = () => {
        ++request;
        void read({ ...base, close: true }).catch(() => {});
      };
    }

    async function update(next = false) {
      const turn = ++request;
      if (next) loading.set(true);
      try {
        for (;;) {
          const result = await read({
            ...base,
            ...(version ? { after: version } : {}),
            ...(next ? { next: true } : {}),
          });
          if (n !== generation || turn !== request || readScope !== scope() || !p.online) return;
          if (!result.version) throw new Error("页面订阅已失效，请重试");
          version = result.version;
          if (result.reset) rows.set(result.rows ?? []);
          else if (result.rows || result.order || result.remove) {
            const byId = new Map(rows().map((r) => [key(r), r]));
            for (const k of result.remove ?? []) byId.delete(k);
            for (const row of result.rows ?? []) byId.set(key(row), row);
            rows.set((result.order ?? [...byId.keys()]).flatMap((k) => byId.get(k) ?? []));
          }
          if (result.files) files.set(result.files);
          if (result.sections) sections.set(result.sections);
          if (result.image) picture.set(result.image);
          if (result.more !== undefined) more.set(result.more);
          if (result.moreRoutines !== undefined) moreRoutines.set(result.moreRoutines);
          loading.set(false);
          error.set("");
          next = false;
          retryMs = 700;
          if (result.workDone && target.topic === "work" && target.item) p.onWorkRead?.(target.item);
          if (!watching) return;
        }
      } catch (e) {
        if (n !== generation || turn !== request) return;
        const message = e instanceof Error ? e.message : String(e);
        loading.set(false);
        error.set(message);
        if (p.online && /连接|离线|回执|超时|响应|重试|未收到/.test(message)) {
          retryTimer = setTimeout(() => {
            if (n === generation && turn === request) void update();
          }, retryMs);
          retryMs = Math.min(6000, retryMs * 2);
        }
      }
    }

    readMore = () => {
      if (!loading() && more()) void update(true);
    };
    void update();
  }

  retry = start;

  effect(() => {
    const value = scope();
    const trail = path();
    const view = JSON.stringify([value, p.online, trail]);
    if (view === lastView) return;
    lastView = view;
    if (value !== lastScope) {
      lastScope = value;
      if (trail.length) {
        path.set([]);
        return;
      }
    }
    untracked(start);
  });

  cleanup(() => {
    ++generation;
    clearTimeout(retryTimer);
    leave?.();
    p.registerBack?.();
  });

  const title = () => ({ ended: "已结束", done: "已完成" } as Record<string, string>)[topic()] ?? "";
  const groupRows = (kind: PanelRow["kind"]) => rows().filter((r) => r.kind === kind);
  const isActivityTopic = computed(() => topic() === "activity");
  const isRunningTopic = computed(() => topic() === "running");
  const isWorkList = computed(() => isActivityTopic() || isRunningTopic());
  const isRoutinesTopic = computed(() => topic() === "routines");
  const isConfigTopic = computed(() => topic() === "configuration");
  const isUnifiedActivityView = computed(() => isWorkList() || isRoutinesTopic());
  const activeWorkRows = computed(() => groupRows("work"));
  const noActiveWorkRows = computed(() => !loading() && !error() && activeWorkRows().length === 0);
  const upcomingSection = computed(() => sections().find((s) => s.title === "即将进行"));
  const hasUpcomingSection = computed(() => isActivityTopic() && !!upcomingSection());
  const upcomingRoutines = computed(() => upcomingRoutineItems(upcomingSection()?.rows ?? []));
  const noUpcomingRoutines = computed(() => upcomingRoutines().length === 0);
  const otherSections = computed(() =>
    isActivityTopic() ? sections().filter((s) => s.title !== "即将进行") : sections(),
  );
  const hasOtherSections = computed(() => otherSections().length > 0);
  const showEndedEntry = computed(() => isActivityTopic() && !loading() && !error());
  const routineTopicRows = computed(() => groupRows("routine"));
  const noRoutineTopicRows = computed(() => !loading() && !error() && routineTopicRows().length === 0);
  const backLabel = () =>
    path().length > 1 && topic() === "artifact" && path().at(-2)?.topic === "work"
      ? "返回事项"
      : path().length
        ? "返回上一级"
        : "返回动态";

  const renderStatusMessages = () => (
    <>
      <If when={loading()}>
        <View class="rounded-xl border border-border-subtle bg-card px-3 py-2.5">
          <Text class="text-caption text-muted-foreground">正在读取…</Text>
        </View>
      </If>
      <If when={!!error()}>
        <View class="gap-2 rounded-xl border border-feedback-error-border bg-feedback-error-bg px-3 py-2.5" testID="peer-panel-error">
          <Text class="text-caption font-medium text-feedback-error">{error()}</Text>
          <Pressable
            onPress={() => retry?.()}
            accessibilityLabel="重试"
            testID="peer-panel-retry"
            class="self-start rounded-full border border-feedback-error-border bg-card px-2.5 py-1 hover:bg-secondary active:bg-chip"
          >
            <Text class="text-caption font-medium text-feedback-error">重试</Text>
          </Pressable>
        </View>
      </If>
    </>
  );

  return (
    <View class="gap-3.5 pb-3" testID="peer-panel">
      <If when={path().length > 0 || !!p.workList}>
        <If
          when={!!p.onWorkRead}
          else={
            <Pressable
              onPress={back}
              accessibilityLabel="返回上一级"
              testID="peer-panel-back"
              class="flex-row items-center gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2 hover:bg-secondary active:bg-chip"
            >
              <Icon name="arrowLeft" size={14} color={token("icon-foreground")} />
              <Text class="text-label font-medium text-foreground">返回上一级</Text>
            </Pressable>
          }
        >
          <View class="flex-row">
            <IconButton icon="arrowLeft" label={backLabel()} testID="peer-panel-back" onPress={back} />
          </View>
        </If>
      </If>

      {/* Activity & Running Works View */}
      <If when={isWorkList()}>
        <View class="gap-2">
          <PeerSectionHead title={isRunningTopic() ? "正在执行" : "事项"} count={activeWorkRows().length} />
          <View class="gap-2" testID={isRunningTopic() ? "peer-works-running" : "peer-works-active"}>
            <Each of={activeWorkRows()} key={key}>
              {(row) => <PeerWorkCard row={row()} onPress={() => enter("work", row().id)} />}
            </Each>
            <If when={noActiveWorkRows()}>
              <PeerEmptyCard text="暂无进行中的事项" />
            </If>
            <If when={more()}>
              <PeerRowLink title="加载更多" id="peer-panel-more" standalone press={() => readMore?.()} />
            </If>
          </View>
        </View>

        {renderStatusMessages()}

        <If when={hasUpcomingSection()}>
          <View class="gap-2" testID="peer-upcoming">
            <PeerSectionHead
              title="即将进行"
              count={upcomingRoutines().length}
              trailing={
                <If when={moreRoutines()}>
                  <Pressable
                    onPress={() => enter("routines")}
                    testID="peer-routines"
                    accessibilityLabel="全部例行"
                    class="flex-row items-center gap-0.5 rounded-control px-1.5 py-0.5 hover:bg-chip active:bg-nav-active"
                  >
                    <Text class="text-caption font-medium text-muted-foreground">全部例行</Text>
                    <Icon name="chevronRight" size={12} color={token("faint-foreground")} />
                  </Pressable>
                </If>
              }
            />
            <If
              when={noUpcomingRoutines()}
              else={
                <View class="rounded-xl border border-border-subtle bg-card" testID="peer-upcoming-card">
                  <Each of={upcomingRoutines()} key={(item) => item.key}>
                    {(item, idx) => (
                      <PeerRoutineItem
                        title={item().title}
                        description={item().description}
                        mode={item().mode}
                        paused={item().paused}
                        separated={idx() > 0}
                        testID={`peer-upcoming-routine-${item().index}`}
                      />
                    )}
                  </Each>
                </View>
              }
            >
              <PeerEmptyCard text="暂无例行" testID="peer-routines-empty" />
            </If>
          </View>
        </If>

        <If when={isActivityTopic() && hasOtherSections()}>
          <View class="gap-3">
            <Each of={otherSections()} key={(s) => s.title}>
              {(s) => <PeerSectionCard section={s()} />}
            </Each>
          </View>
        </If>

        <If when={showEndedEntry()}>
          <PeerRowLink title="已结束" icon="archive" id="peer-ended" standalone press={() => enter("ended")} />
        </If>
      </If>

      {/* Routines List Subview */}
      <If when={isRoutinesTopic()}>
        <View class="gap-2">
          <PeerSectionHead title="全部例行" count={routineTopicRows().length} />
          <View class="gap-2" testID="peer-routines-list">
            <If
              when={noRoutineTopicRows()}
              else={
                <If when={routineTopicRows().length > 0}>
                  <View class="rounded-xl border border-border-subtle bg-card">
                    <Each of={routineTopicRows()} key={key}>
                      {(row, idx) => {
                        const isRelay = () =>
                          Boolean(row().state?.includes("等待") || row().state?.includes("已触发") || row().state?.includes("上游"));
                        const isPaused = () => Boolean(row().state?.includes("暂停") || row().state?.includes("停用"));
                        return (
                          <PeerRoutineItem
                            title={row().title}
                            description={row().state}
                            mode={isRelay() ? "work_done" : "schedule"}
                            paused={isPaused()}
                            separated={idx() > 0}
                            testID={`peer-routine-${row().id}`}
                            onPress={p.canInspectRoutine ? () => enter("routine", row().id) : undefined}
                          />
                        );
                      }}
                    </Each>
                  </View>
                </If>
              }
            >
              <PeerEmptyCard text="暂无例行" testID="peer-routines-empty" />
            </If>
            <If when={more()}>
              <PeerRowLink title="加载更多" id="peer-panel-more" standalone press={() => readMore?.()} />
            </If>
          </View>
        </View>
        {renderStatusMessages()}
      </If>

      {/* Library, Ended/Done, Configuration, and Item Detail Views */}
      <If when={!isUnifiedActivityView()}>
        <If when={isConfigTopic() && !loading() && !error()}>
          <View
            class="flex-row items-center gap-2 rounded-xl border border-border-subtle bg-surface-subtle/70 px-3 py-2"
            testID="peer-readonly-banner"
          >
            <Icon name="lock" size={13} color={token("muted-foreground")} />
            <Text class="min-w-0 flex-1 text-caption text-muted-foreground">
              {p.onWorkRead ? "只读视图 · 仅展示已脱敏配置" : "只读视图 · 在归属电脑上修改配置"}
            </Text>
          </View>
        </If>

        <Each of={topic() === "library" ? (["memory", "artifact"] as const) : list(topic()) ? (["work"] as const) : []}>
          {(kind) => {
            const items = () => groupRows(kind());
            const heading = () =>
              topic() === "library" ? (kind() === "memory" ? "记住的事" : "保存的资料") : title();
            const rowIcon = (): IconName =>
              kind() === "memory" ? "edit" : kind() === "artifact" ? "file" : "archive";
            return (
              <View class="gap-2" testID={topic() === "done" ? "peer-works-done" : undefined}>
                <PeerSectionHead title={heading()} count={items().length} />
                <If
                  when={items().length > 0}
                  else={
                    <If when={!loading() && !error()}>
                      <PeerEmptyCard text="暂无" />
                    </If>
                  }
                >
                  <View class="rounded-xl border border-border-subtle bg-card">
                    <Each of={items()} key={key}>
                      {(row, idx) => (
                        <PeerRowLink
                          title={row().title}
                          status={row().state}
                          icon={rowIcon()}
                          separated={idx() > 0}
                          id={`peer-${row().kind}-${row().id}`}
                          press={() => {
                            const r = row();
                            if (r.kind !== "routine") enter(r.kind, r.id);
                          }}
                        />
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            );
          }}
        </Each>

        {renderStatusMessages()}

        <If when={more()}>
          <PeerRowLink title="加载更多" id="peer-panel-more" standalone press={() => readMore?.()} />
        </If>

        <Each of={sections()} key={(s) => s.title}>
          {(s) => <PeerSectionCard section={s()} configStyle={isConfigTopic()} />}
        </Each>

        <If when={files().length > 0}>
          <View class="rounded-xl border border-border-subtle bg-card">
            <Each of={files()} key={(f) => f.artifactId}>
              {(f, idx) => (
                <PeerRowLink
                  title={
                    topic() === "work"
                      ? f().name
                      : (f().hasFile ? "查看文件 · " : "查看正文 · ") + f().name
                  }
                  icon="file"
                  separated={idx() > 0}
                  id={`peer-file-${f().artifactId}`}
                  press={() => {
                    if (topic() === "work") enter("artifact", f().artifactId);
                    else p.openFile?.(f().artifactId, f().name);
                  }}
                />
              )}
            </Each>
          </View>
        </If>

        <If when={!!picture()}>
          <Image src={picture()} class="h-64 w-full object-contain" accessibilityLabel="资料预览" />
        </If>

        <If when={moreRoutines()}>
          <PeerRowLink title="全部例行" icon="clock" id="peer-routines" standalone press={() => enter("routines")} />
        </If>
      </If>
    </View>
  );
}
