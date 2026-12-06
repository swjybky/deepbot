import { cleanup, computed, effect, Scroll, signal, Text, token, untracked, View } from "nsh";
import { Popover, type Placement } from "nsh/base";
import { Icon } from "../../../desktop/ui/components/Icon";
import { popoverAnchorStyle, popoverEdgeStyle, StaggerRow } from "../../../desktop/ui/components/motion";
import { Pressable } from "../../../desktop/ui/components/Pressable";
import { activeWorkRows, activityCountBadge, applyActivityPanelResult, emptyActivityMenuState, parseMobileRoutineRow, type ActivityMenuState } from "../activity-menu";
import * as m from "../client";
import { MOBILE_MOTION_MS, round } from "./shared";

/** Top-right running-work count trigger: opens current Bot's works and routines, read when opened and kept live while open. */
export function ActivityMenu(p: { bot: m.BotItem; open: boolean; setOpen: (value: boolean) => void }) {
  const scope = () => JSON.stringify([p.bot.hostId, p.bot.id, p.bot.epoch]);
  const placement = signal<Placement>("bottom");
  let last = scope();
  effect(() => { const next = scope(); if (next !== last) { last = next; untracked(() => p.setOpen(false)); } });
  effect(() => { if (m.page() !== "chat") untracked(() => p.setOpen(false)); });
  const badge = computed(() => activityCountBadge(p.bot, m.connected() && m.canUseBot(p.bot)));
  return <Popover open={p.open} onOpenChange={e => p.setOpen(e.open)} onPosition={e => placement.set(e.placement)} placement="bottom" align="end" offset={6} margin={12}
    popupClass="w-[300px] gap-1 rounded-sheet border border-edge bg-popover p-2 shadow-popover"
    popupStyle={popoverAnchorStyle(placement(), "end", MOBILE_MOTION_MS.popover)}
    popupStartingStyle={popoverEdgeStyle(placement())}
    popupEndingStyle={popoverEdgeStyle(placement())}
    trigger={<View
      class={`${round} shadow-float`}
      accessibilityLabel={badge().accessibilityLabel}
      role="button"
      testID="mobile-chat-activity">
      <Text
        style={{ fontVariant: "tabular-nums" }}
        class={`leading-none ${badge().text.length > 2 ? "text-meta" : "text-title"} ${badge().active ? "font-bold text-foreground" : "font-medium text-faint-foreground"}`}
        testID="mobile-chat-activity-count">
        {badge().text}
      </Text>
    </View>}>
    <ActivityList bot={p.bot} done={() => p.setOpen(false)}/>
  </Popover>;
}

function ActivityList(p: { bot: m.BotItem; done: () => void }) {
  const state = signal<ActivityMenuState>(emptyActivityMenuState), loading = signal(true), error = signal("");
  const online = () => m.connected() && m.canUseBot(p.bot);
  let generation = 0, leave: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  function start() {
    const n = ++generation;
    clearTimeout(timer); leave?.(); leave = undefined;
    state.set(emptyActivityMenuState); error.set(""); loading.set(true);
    if (!online()) { loading.set(false); error.set("归属电脑离线"); return; }
    const read = m.panelReader(), watch = crypto.randomUUID();
    let version = "", wait = 700;
    leave = () => { void read({ watch, topic: "activity", close: true }).catch(() => {}); };
    void (async () => {
      for (;;) {
        try {
          const r = await read({ watch, topic: "activity", ...(version ? { after: version } : {}) });
          if (n !== generation) return;
          if (!r.version) throw new Error("事项订阅已失效");
          version = r.version; wait = 700;
          state.set(applyActivityPanelResult(state(), r));
          loading.set(false); error.set("");
        } catch (e) {
          if (n !== generation) return;
          loading.set(false); error.set(e instanceof Error ? e.message : String(e));
          await new Promise(resolve => { timer = setTimeout(resolve, wait); });
          wait = Math.min(6000, wait * 2);
          if (n !== generation || !online()) return;
        }
      }
    })();
  }
  let view = "";
  effect(() => { const next = JSON.stringify([p.bot.hostId, p.bot.id, p.bot.epoch, online()]); if (next !== view) { view = next; untracked(start); } });
  cleanup(() => { ++generation; clearTimeout(timer); leave?.(); });
  const works = () => activeWorkRows(state());
  const routines = () => state().routines;
  const routineRows = computed(() => routines().map((raw, index) => ({ ...parseMobileRoutineRow(raw), raw, key: `${index}:${raw}`, index })));
  const moreRoutines = () => state().moreRoutines;
  return <View class="gap-1" testID="mobile-activity-list">
    <If when={loading()}><Text class="px-2 py-3 text-body text-muted-foreground">正在读取…</Text></If>
    <If when={!loading() && !!error()}><Text class="px-2 py-3 text-body text-destructive">{error()}</Text></If>
    <If when={!loading() && !error()}>
      <Scroll class="max-h-[380px]" contentClass="gap-1">
        <View class="gap-0.5" testID="mobile-activity-works">
          <View class="flex-row items-center justify-between px-2 pb-1 pt-1">
            <Text class="text-meta font-semibold text-muted-foreground">事项</Text>
            <If when={works().length > 0}><Text class="text-caption text-muted-foreground">{`${works().length} 件`}</Text></If>
          </View>
          <If when={!works().length}><Text class="px-2 py-2.5 text-body text-muted-foreground">暂无进行中的事项</Text></If>
          <Each of={works()} key={r => r.id}>{(r, index) => <StaggerRow index={index()} baseDelay={24} stepMs={MOBILE_MOTION_MS.stagger}><Pressable class="min-h-11 flex-row items-center gap-2.5 rounded-control px-2 py-2 active:bg-chip"
            accessibilityLabel={r().title} testID={`mobile-activity-${r().id}`} onPress={() => { p.done(); m.showDetails("activity"); }}>
            <View class={`h-2 w-2 shrink-0 rounded-full ${r().state === "进行中" ? "bg-online" : "bg-offline"}`}/>
            <Text class="min-w-0 flex-1 line-clamp-2 text-label text-foreground">{r().title}</Text>
            <Text class="shrink-0 text-caption text-muted-foreground">{r().state ?? ""}</Text></Pressable></StaggerRow>}</Each>
        </View>
        <View class="mx-2 my-1 h-[1px] bg-divider" />
        <View class="gap-0.5" testID="mobile-activity-routines">
          <View class="flex-row items-center justify-between px-2 pb-1 pt-1">
            <Text class="text-meta font-semibold text-muted-foreground">例行</Text>
            <If when={routines().length > 0}><Text class="text-caption text-muted-foreground">{`${routines().length}${moreRoutines() ? "+" : ""} 项`}</Text></If>
          </View>
          <If when={!routines().length}><Text class="px-2 py-2.5 text-body text-muted-foreground">暂无例行</Text></If>
          <Each of={routineRows()} key={r => r.key}>{(r, index) => <StaggerRow index={index()} baseDelay={32} stepMs={MOBILE_MOTION_MS.stagger}><Pressable
            class="min-h-11 flex-row items-center gap-2.5 rounded-control px-2 py-2 active:bg-chip"
            accessibilityLabel={r().raw} testID={`mobile-routine-${r().index}`} onPress={() => { p.done(); m.showDetails("activity"); }}>
            <Icon name={r().kind === "work_done" ? "link" : "clock"} size={16} color={token("muted-foreground")}/>
            <View class="min-w-0 flex-1">
              <Text class="line-clamp-1 text-label text-foreground">{r().title}</Text>
              <If when={!!r().subtitle}><Text class="line-clamp-1 text-caption text-muted-foreground">{r().subtitle}</Text></If>
            </View>
          </Pressable></StaggerRow>}</Each>
          <If when={moreRoutines()}><Pressable class="min-h-11 flex-row items-center justify-center rounded-control active:bg-chip"
            accessibilityLabel="查看全部例行" testID="mobile-routines-all" onPress={() => { p.done(); m.showDetails("activity"); }}>
            <Text class="text-meta font-medium text-muted-foreground">查看全部例行</Text></Pressable></If>
        </View>
      </Scroll>
    </If>
    <Pressable class="min-h-11 flex-row items-center justify-center gap-1 rounded-control active:bg-chip" accessibilityLabel="查看全部动态" testID="mobile-activity-all"
      onPress={() => { p.done(); m.showDetails("activity"); }}><Text class="text-label font-semibold text-foreground">查看全部动态</Text></Pressable>
  </View>;
}
