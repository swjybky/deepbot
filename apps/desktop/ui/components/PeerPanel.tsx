import { cleanup, computed, effect, Image, signal, Text, untracked, View } from "nsh";
import type { PanelQuery, PanelResult, PanelRow, PanelSection, PanelTab, PanelTopic } from "../../../../packages/agent/src/protocol";
import { ActivityCard } from "./ActivityCard";
import { ActionRow, EmptyState, Group, ListRow, SectionLabel } from "./List";
import { Pressable } from "./Pressable";
import { PulsingDots } from "./PulsingDots";

export type PanelReader = (q: PanelQuery) => Promise<PanelResult>;
type Props = { scope: string; tab: PanelTab; online: boolean; reader: () => PanelReader;
  openFile?: (id: string, name: string) => void; registerBack?: (back?: () => boolean) => void };
const key = (row: PanelRow) => row.kind + ":" + row.id;
const list = (topic: PanelTopic) => topic === "activity" || topic === "ended" || topic === "routines" || topic === "library";
const label = "text-[16px] font-semibold text-foreground";
const PAUSED_ROUTINE_SUFFIX = " · 已暂停";
const isRunningWork = (row: PanelRow) => row.state === "进行中" || row.state === "执行中";
function parseUpcomingRoutine(raw: string): { title: string; description: string } {
  if (raw.endsWith(PAUSED_ROUTINE_SUFFIX)) {
    return { title: raw.slice(0, -PAUSED_ROUTINE_SUFFIX.length) || raw, description: "已暂停" };
  }
  return { title: raw, description: "已启用" };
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
function PeerWorkCard(props: { row: PanelRow; onPress: () => void }) {
  return <ActivityCard
    title={props.row.title}
    statusIndicator={isRunningWork(props.row) ? <PulsingDots testID={`peer-work-${props.row.id}-running`} /> : null}
    onPress={props.onPress}
    accessibilityLabel={props.row.state ? `查看事项 ${props.row.title}，${props.row.state}` : `查看事项 ${props.row.title}`}
    testID={`peer-work-${props.row.id}`}
  />;
}
function PeerRoutineRow(props: { title: string; description?: string | undefined; testID: string }) {
  return <Group density="compact"><ListRow title={props.title} description={props.description} testID={props.testID} /></Group>;
}
function PeerRoutineEmpty() {
  return <View class="rounded-card border border-border bg-card px-3.5 py-[13px]" testID="peer-routines-empty">
    <Text class="line-clamp-1 text-body text-foreground">暂无例行</Text>
  </View>;
}
function LinkRow(p: { title: string; status?: string | undefined; id: string; press: () => void }) {
  return <Pressable class="min-h-11 flex-row items-center justify-between gap-2 rounded-[14px] border border-edge bg-card px-3.5 py-2"
    accessibilityLabel={p.title} testID={p.id} onPress={p.press}>
    <Text class="min-w-0 flex-1 line-clamp-2 text-[15px] text-foreground">{p.title}</Text>
    <Text class="text-[13px] text-muted-foreground">{p.status || "›"}</Text>
  </Pressable>;
}
function Section(p: { section: PanelSection }) {
  return <View class="gap-2"><Text class={label}>{p.section.title}</Text>
    <View class="gap-1.5 rounded-[14px] border border-edge bg-card px-3.5 py-2.5">
      <If when={!p.section.rows.length}><Text class="text-[14px] text-muted-foreground">暂无</Text></If>
      <Each of={p.section.rows}>{row => <Text class="text-[15px] text-foreground">{row()}</Text>}</Each>
    </View></View>;
}
export function PeerPanel(p: Props) {
  const rows = signal<PanelRow[]>([]), sections = signal<PanelSection[]>([]), picture = signal(""), more = signal(false);
  const files = signal<NonNullable<PanelResult["files"]>>([]);
  const moreRoutines = signal(false), loading = signal(true), error = signal("");
  const path = signal<{ topic: PanelTopic; item?: string }[]>([]);
  const scope = computed(() => JSON.stringify([p.scope, p.tab]));
  let lastScope = "", lastView = "", generation = 0, readMore: (() => void) | undefined, retry: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let leave: (() => void) | undefined;
  const clear = () => { rows.set([]); sections.set([]); files.set([]); picture.set(""); more.set(false); moreRoutines.set(false); error.set(""); loading.set(true); };
  const back = () => { if (!path().length) return false; path.set(path().slice(0, -1)); return true; };
  const enter = (topic: PanelTopic, item?: string) => path.set([...path(), { topic, ...(item ? { item } : {}) }]);
  const topic = () => path()[path().length - 1]?.topic ?? p.tab;
  p.registerBack?.(back);
  function start() {
    const n = ++generation;
    clearTimeout(retryTimer); leave?.(); leave = undefined; readMore = undefined;
    clear();
    if (!p.online) { loading.set(false); error.set("归属电脑离线"); return; }
    const read = p.reader(), target = path()[path().length - 1] ?? { topic: p.tab };
    const watch = crypto.randomUUID(), watching = list(target.topic);
    let version = "", request = 0, retryMs = 700;
    const base: PanelQuery = { ...target, watch };
    if (watching) leave = () => { ++request; void read({ ...base, close: true }).catch(() => {}); };
    async function update(next = false) {
      const turn = ++request;
      if (next) loading.set(true);
      try {
        for (;;) {
          const result = await read({ ...base, ...(version ? { after: version } : {}), ...(next ? { next: true } : {}) });
          if (n !== generation || turn !== request) return;
          if (!result.version) throw new Error("页面订阅已失效，请重试");
          version = result.version;
          if (result.reset) rows.set(result.rows ?? []);
          else if (result.rows || result.order || result.remove) {
            const byId = new Map(rows().map(r => [key(r), r]));
            for (const k of result.remove ?? []) byId.delete(k);
            for (const row of result.rows ?? []) byId.set(key(row), row);
            rows.set((result.order ?? [...byId.keys()]).flatMap(k => byId.get(k) ?? []));
          }
          if (result.files) files.set(result.files);
          if (result.sections) sections.set(result.sections);
          if (result.image) picture.set(result.image);
          if (result.more !== undefined) more.set(result.more);
          if (result.moreRoutines !== undefined) moreRoutines.set(result.moreRoutines);
          loading.set(false); error.set(""); next = false; retryMs = 700;
          if (!watching) return;
        }
      } catch (e) {
        if (n !== generation || turn !== request) return;
        const message = e instanceof Error ? e.message : String(e);
        loading.set(false); error.set(message);
        if (p.online && /连接|离线|回执|超时|响应|重试|未收到/.test(message)) {
          retryTimer = setTimeout(() => { if (n === generation && turn === request) void update(); }, retryMs);
          retryMs = Math.min(6000, retryMs * 2);
        }
      }
    }
    readMore = () => { if (!loading() && more()) void update(true); };
    void update();
  }
  retry = start;
  effect(() => {
    const value = scope(), trail = path();
    const view = JSON.stringify([value, p.online, trail]);
    if (view === lastView) return;
    lastView = view;
    if (value !== lastScope) {
      lastScope = value;
      if (trail.length) { path.set([]); return; }
    }
    untracked(start);
  });
  cleanup(() => { ++generation; clearTimeout(retryTimer); leave?.(); p.registerBack?.(); });
  const title = () => ({ activity: "事项", ended: "已结束", library: "资料库", routines: "即将进行" } as Record<string, string>)[topic()] ?? "";
  const groupRows = (kind: PanelRow["kind"]) => rows().filter(r => r.kind === kind);
  const isActivityTopic = computed(() => topic() === "activity");
  const isRoutinesTopic = computed(() => topic() === "routines");
  const isUnifiedActivityView = computed(() => isActivityTopic() || isRoutinesTopic());
  const activeWorkRows = computed(() => groupRows("work"));
  const noActiveWorkRows = computed(() => !loading() && !error() && activeWorkRows().length === 0);
  const upcomingSection = computed(() => sections().find(s => s.title === "即将进行"));
  const hasUpcomingSection = computed(() => isActivityTopic() && !!upcomingSection());
  const upcomingRoutines = computed(() => upcomingRoutineItems(upcomingSection()?.rows ?? []));
  const noUpcomingRoutines = computed(() => upcomingRoutines().length === 0);
  const otherSections = computed(() => isActivityTopic() ? sections().filter(s => s.title !== "即将进行") : sections());
  const hasOtherSections = computed(() => otherSections().length > 0);
  const showEndedEntry = computed(() => isActivityTopic() && !loading() && !error());
  const routineTopicRows = computed(() => groupRows("routine"));
  const noRoutineTopicRows = computed(() => !loading() && !error() && routineTopicRows().length === 0);
  return <View class={isUnifiedActivityView() ? "gap-2" : "gap-4 pb-3"} testID="peer-panel">
    <If when={path().length > 0}><LinkRow title="返回上一级" id="peer-panel-back" press={back}/></If>
    <If when={isActivityTopic()}>
      <SectionLabel title="事项" first />
      <View class="gap-2" testID="peer-works-active">
        <Each of={activeWorkRows()} key={key}>{row => <PeerWorkCard row={row()} onPress={() => enter("work", row().id)} />}</Each>
        <If when={noActiveWorkRows()}><EmptyState text="暂无进行中的事项" /></If>
        <If when={more()}><ActionRow title="加载更多" testID="peer-panel-more" onPress={() => readMore?.()} /></If>
      </View>
      <If when={loading()}><Text class="text-label text-muted-foreground">正在读取…</Text></If>
      <If when={!!error()}><Text class="text-body text-destructive">{error()}</Text><LinkRow title="重试" id="peer-panel-retry" press={() => retry?.()}/></If>
      <If when={hasUpcomingSection()}>
        <SectionLabel title="即将进行" />
        <View class="gap-2" testID="peer-upcoming">
          <Each of={upcomingRoutines()} key={item => item.key}>{item => <PeerRoutineRow title={item().title} description={item().description} testID={`peer-upcoming-routine-${item().index}`} />}</Each>
          <If when={noUpcomingRoutines()}><PeerRoutineEmpty /></If>
          <If when={moreRoutines()}><ActionRow title="全部例行" testID="peer-routines" onPress={() => enter("routines")} /></If>
        </View>
      </If>
      <If when={hasOtherSections()}><View class="gap-4 pt-2"><Each of={otherSections()} key={s => s.title}>{s => <Section section={s()} />}</Each></View></If>
      <If when={showEndedEntry()}><View class="pt-2"><LinkRow title="已结束" id="peer-ended" press={() => enter("ended")}/></View></If>
    </If>
    <If when={isRoutinesTopic()}>
      <SectionLabel title="即将进行" />
      <View class="gap-2" testID="peer-routines-list">
        <Each of={routineTopicRows()} key={key}>{row => <PeerRoutineRow title={row().title} description={row().state} testID={`peer-routine-${row().id}`} />}</Each>
        <If when={noRoutineTopicRows()}><PeerRoutineEmpty /></If>
        <If when={more()}><ActionRow title="加载更多" testID="peer-panel-more" onPress={() => readMore?.()} /></If>
      </View>
      <If when={loading()}><Text class="text-label text-muted-foreground">正在读取…</Text></If>
      <If when={!!error()}><Text class="text-body text-destructive">{error()}</Text><LinkRow title="重试" id="peer-panel-retry" press={() => retry?.()}/></If>
    </If>
    <If when={!isUnifiedActivityView()}>
      <Each of={topic() === "library" ? ["memory", "artifact"] as const : list(topic()) ? ["work"] as const : []}>{kind =>
        <View class="gap-2">
          <Text class={label}>{topic() === "library" ? kind() === "memory" ? "记住的事" : "保存的资料" : title()}</Text>
          <Each of={groupRows(kind())} key={key}>{row => <LinkRow title={row().title} status={row().state} id={`peer-${row().kind}-${row().id}`}
            press={() => { const r = row(); if (r.kind !== "routine") enter(r.kind, r.id); }} />}</Each>
          <If when={!loading() && !error() && !groupRows(kind()).length}><View class="rounded-[14px] border border-edge bg-card px-3.5 py-2.5">
            <Text class="text-[14px] text-muted-foreground">暂无</Text></View></If>
        </View>}</Each>
      <If when={loading()}><Text class="text-[14px] text-muted-foreground">正在读取…</Text></If>
      <If when={!!error()}><Text class="text-[14px] text-destructive">{error()}</Text><LinkRow title="重试" id="peer-panel-retry" press={() => retry?.()}/></If>
      <If when={more()}><LinkRow title="加载更多" id="peer-panel-more" press={() => readMore?.()}/></If>
      <Each of={sections()} key={s => s.title}>{s => <Section section={s()} />}</Each>
      <Each of={files()} key={f => f.artifactId}>{f => <LinkRow title={topic() === "work" ? f().name : (f().hasFile ? "查看文件 · " : "查看正文 · ") + f().name} id={`peer-file-${f().artifactId}`}
        press={() => { if (topic() === "work") enter("artifact", f().artifactId); else p.openFile?.(f().artifactId, f().name); }}/>}</Each>
      <If when={!!picture()}><Image src={picture()} class="h-64 w-full object-contain" accessibilityLabel="资料预览" /></If>
      <If when={moreRoutines()}><LinkRow title="全部例行" id="peer-routines" press={() => enter("routines")}/></If>
    </If>
  </View>;
}
