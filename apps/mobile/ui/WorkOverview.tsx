import { safeArea, Scroll, signal, Text, token, View, windowSize, type JSX } from "nsh";
import { Popover, type Placement } from "nsh/base";
import { BotAvatar } from "../../desktop/ui/components/BotAvatar";
import { Icon } from "../../desktop/ui/components/Icon";
import { popoverAnchorStyle, popoverEdgeStyle, StaggerRow } from "../../desktop/ui/components/motion";
import { Pressable } from "../../desktop/ui/components/Pressable";
import { resolveBloubShape } from "../../desktop/ui/theme/avatar";
import { chat, workOverview } from "./client";
import { MOBILE_MOTION_MS } from "./screens/shared";
import { workRowKey, type WorkList, type WorkOverviewRow } from "./work-overview";

const tabular = { fontVariant: "tabular-nums" } as const;
const countCircle = "h-11 w-11 shrink-0 items-center justify-center gap-px rounded-full border border-edge bg-card active:bg-chip";

export function WorkOverview(p: { accountButton: JSX.Element; children: JSX.Element; createButton: JSX.Element }) {
  const open = signal(false);
  const placement = signal<Placement>("bottom");
  const running = () => workOverview().available ? String(workOverview().runningTotal) : "–";
  const unseen = () => workOverview().available ? String(workOverview().unseenTotal) : "–";
  const maxListHeight = () => windowSize().height - safeArea().top - safeArea().bottom - 100;
  return <>
    <View class="shrink-0 flex-row items-center gap-2" testID="mobile-work-overview-trigger">
      {p.accountButton}
      <Popover open={open()} onOpenChange={event => open.set(event.open)} onPosition={event => placement.set(event.placement)} placement="bottom" align="start" offset={6} margin={12}
        popupClass="rounded-sheet border border-edge bg-popover p-2 shadow-popover"
        popupStyle={[
          popoverAnchorStyle(placement(), "start", MOBILE_MOTION_MS.popover),
          { width: Math.min(296, windowSize().width - safeArea().left - safeArea().right - 24) },
        ]}
        popupStartingStyle={popoverEdgeStyle(placement())}
        popupEndingStyle={popoverEdgeStyle(placement())}
        trigger={<View class={countCircle} role="button" testID="mobile-work-overview-running-total" accessibilityLabel={`进行中 ${running()} 件`}>
          <CountContents icon="activity" value={running()} active={workOverview().runningTotal > 0}/>
        </View>}>
        <Scroll style={{ maxHeight: maxListHeight() }} contentClass="gap-1.5" testID="mobile-work-overview">
          <WorkSection kind="running" rows={workOverview().running} total={workOverview().runningTotal}
            emptyLabel={workOverview().available ? "暂无正在执行的事项" : "暂无法读取运行状态"} close={() => open.set(false)}/>
          <If when={workOverview().available}>
            <WorkSection kind="done" rows={workOverview().done} total={workOverview().doneTotal} unseen={workOverview().unseenTotal}
              emptyLabel="暂无已完成的事项" close={() => open.set(false)}/>
            <If when={workOverview().partial}>
              <Text class="px-2 py-1 text-caption text-muted-foreground">部分 Bot 状态暂不可用</Text>
            </If>
          </If>
        </Scroll>
      </Popover>
    </View>
    {p.children}
    <View class="shrink-0 flex-row items-center gap-2">
      <Pressable class={countCircle} testID="mobile-work-overview-unseen-total" accessibilityLabel={`已完成未看 ${unseen()} 件`}
        onPress={() => open.set(!open())}>
        <CountContents icon="check" value={unseen()} active={workOverview().unseenTotal > 0}/>
      </Pressable>
      {p.createButton}
    </View>
  </>;
}

function CountContents(p: { icon: "activity" | "check"; value: string; active: boolean }) {
  return <>
    <Icon name={p.icon} size={12} strokeWidth={2} color={token(p.active ? "foreground" : "faint-foreground")}/>
    <Text style={tabular} class={`text-caption leading-none ${p.active ? "font-semibold text-foreground" : "font-medium text-faint-foreground"}`}>{p.value}</Text>
  </>;
}

function WorkSection(p: { kind: WorkList; rows: WorkOverviewRow[]; total: number; unseen?: number; emptyLabel: string; close: () => void }) {
  return <View class="gap-1" testID={`mobile-work-overview-${p.kind}`}>
    <View class="min-h-9 flex-row items-center justify-between gap-2 px-2">
      <Text role="header" class="text-body font-semibold text-popover-foreground">{p.kind === "running" ? "正在执行" : "已完成"}</Text>
      <If when={p.rows.length > 0}>
        <Text class="rounded-full bg-chip px-2 py-0.5 text-caption font-medium text-foreground">
          {p.unseen ? `${p.unseen} 未看` : `${p.total} 件`}
        </Text>
      </If>
    </View>
    <If when={p.rows.length === 0}>
      <View class="min-h-11 justify-center rounded-control bg-secondary px-2">
        <Text class="text-body text-muted-foreground">{p.emptyLabel}</Text>
      </View>
    </If>
    <Each of={p.rows} key={row => workRowKey(row.bot)}>{(row, index) => {
      const bot = () => row().bot;
      return <StaggerRow index={index()} baseDelay={24} stepMs={MOBILE_MOTION_MS.stagger}>
        <Pressable class="min-h-11 flex-row items-center gap-2.5 rounded-control px-2 py-1 active:bg-chip"
          accessibilityLabel={`${bot().name}，${row().hostLabel}，${row().count} 件${row().unseen ? `，${row().unseen} 未看` : ""}`}
          testID={`mobile-work-overview-${p.kind}-bot-${bot().id}`}
          onPress={() => { p.close(); chat(bot(), p.kind); }}>
          <BotAvatar
            shape={resolveBloubShape(bot().shape, bot().id)}
            color={bot().color}
            style={bot().avatarStyle}
            expression={bot().avatarExpression}
            material={bot().avatarMaterial}
            view={bot().avatarView}
            image={bot().avatarImage}
            size={30}
            mood={p.kind === "running" ? "working" : row().unseen > 0 ? "attention" : "awake"}
            seed={bot().id}
          />
          <View class="min-w-0 flex-1">
            <Text class="line-clamp-1 text-body text-popover-foreground">{bot().name}</Text>
            <Text class="line-clamp-1 text-caption text-muted-foreground">{row().hostLabel}</Text>
          </View>
          <Text style={tabular} class="shrink-0 text-body font-semibold text-popover-foreground">{`${row().count} 件`}</Text>
          <If when={row().unseen > 0}>
            <Text style={tabular} class="shrink-0 rounded-full bg-chip px-2 py-0.5 text-caption font-medium text-foreground">{`${row().unseen} 未看`}</Text>
          </If>
        </Pressable>
      </StaggerRow>;
    }}</Each>
  </View>;
}
