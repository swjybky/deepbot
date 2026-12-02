import { cleanup, computed, effect, keymap, Scroll, signal, Text, token, View } from "nsh";
import { Popover, Tooltip } from "nsh/base";
import { BotAvatar, Icon, Pressable } from "../../components";
import { useWorkOverview, type WorkOverviewRow } from "../../state/work-overview";
import { modalCoversChat, openBot, type OverviewWorkList } from "../../state/ui";

const shortcut = "mod+shift+o";
const rowHeight = 44;
const visibleRows = 5;
const tabular = { fontVariant: "tabular-nums" } as const;

export function WorkOverview() {
  const open = signal(false);
  const overview = useWorkOverview();
  const running = () => overview().available ? String(overview().runningTotal) : "–";
  const unseen = () => overview().available ? String(overview().unseenTotal) : "–";
  const label = () => `运行概览：进行中 ${running()} 件，已完成未看 ${unseen()} 件（${keymap.label(shortcut)}）`;
  effect(() => {
    if (modalCoversChat()) {
      open.set(false);
      return;
    }
    cleanup(keymap.bind(shortcut, () => open.set(!open()), { when: "always" }));
  });
  effect(() => {
    if (open()) cleanup(keymap.bind("escape", () => open.set(false), { when: "always" }));
  });

  const selectBot = (id: string, kind: OverviewWorkList) => {
    open.set(false);
    openBot(id, kind);
  };
  const popover = (
    <Popover
      open={open()}
      onOpenChange={({ open: next }) => open.set(next && !modalCoversChat())}
      align="start"
      offset={8}
      margin={12}
      popupClass="w-[296px] rounded-row border border-edge bg-popover p-2 shadow-popover transition-opacity duration-150 motion-reduce:transition-none"
      popupStartingClass="opacity-0"
      popupEndingClass="opacity-0"
      trigger={
        <View testID="sidebar-work-overview" accessibilityLabel={label()} class="flex-row items-center gap-2">
          <CountCircle testID="work-overview-running-total" icon="activity" label={`进行中 ${running()} 件`}
            value={running()} active={overview().runningTotal > 0} />
          <CountCircle testID="work-overview-unseen-total" icon="check" label={`已完成未看 ${unseen()} 件`}
            value={unseen()} active={overview().unseenTotal > 0} />
        </View>
      }
    >
      <View testID="work-overview" class="gap-1.5 select-none">
        <OverviewSection kind="running" rows={overview().running} total={overview().runningTotal} onSelect={selectBot}
          emptyLabel={overview().available ? "暂无正在执行的事项" : "暂无法读取运行状态"} />
        <If when={overview().available}>
          <OverviewSection kind="done" rows={overview().done} total={overview().doneTotal} unseen={overview().unseenTotal}
            onSelect={selectBot} emptyLabel="暂无已完成的事项" />
        </If>
        <If when={overview().partial}>
          <Text class="px-2 py-1 text-caption text-muted-foreground">部分 Bot 状态暂不可用</Text>
        </If>
      </View>
    </Popover>
  );
  // Keep the tooltip on its own anchor so the Popover trigger's overlay does not replace it.
  return (
    <View tooltip={<Tooltip placement="bottom" align="start" disabled={open()} class="rounded-control bg-primary px-2 py-1">
      <Text class="text-caption text-primary-foreground">{label()}</Text>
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
  kind: OverviewWorkList; rows: WorkOverviewRow[]; total: number; unseen?: number;
  emptyLabel: string; onSelect: (id: string, kind: OverviewWorkList) => void;
}) {
  const title = props.kind === "running" ? "正在执行" : "已完成";
  const hasRows = computed(() => props.rows.length > 0);
  const hasUnseen = computed(() => (props.unseen ?? 0) > 0);
  return (
    <View testID={`work-overview-${props.kind}`} class="gap-1">
      <View class="h-9 flex-row items-center justify-between gap-2 px-2">
        <Text role="header" class="text-body font-semibold text-popover-foreground">{title}</Text>
        <If when={hasRows()}>
          <Text class="rounded-full bg-chip px-2 py-0.5 text-caption font-medium text-foreground">
            {hasUnseen() ? `${props.unseen} 未看` : `${props.total} 件`}
          </Text>
        </If>
      </View>
      <If when={hasRows()} else={
        <View class="min-h-11 justify-center rounded-control bg-secondary px-2">
          <Text class="text-label text-muted-foreground">{props.emptyLabel}</Text>
        </View>
      }>
        <Scroll style={{ height: Math.min(props.rows.length, visibleRows) * rowHeight }}>
          <Each of={props.rows} key={bot => bot.id}>
            {(bot) => (
              <Pressable testID={`work-overview-${props.kind}-bot-${bot().id}`}
                onPress={() => props.onSelect(bot().id, props.kind)}
                class="h-11 flex-row items-center gap-2.5 rounded-control px-2 hover:bg-chip active:bg-nav-active">
                <BotAvatar size={30} shape={bot().shape} color={bot().color} />
                <View class="min-w-0 flex-1">
                  <Text class="line-clamp-1 text-body text-popover-foreground">{bot().name}</Text>
                  <If when={!!bot().hostLabel}>
                    <Text class="line-clamp-1 text-caption text-muted-foreground">{bot().hostLabel}</Text>
                  </If>
                </View>
                <View class="shrink-0 flex-row items-center">
                  <View class="flex-row items-baseline gap-1">
                    <Text class="text-heading font-semibold text-popover-foreground" style={tabular}>{String(bot().count)}</Text>
                    <Text class="text-caption text-muted-foreground">件</Text>
                  </View>
                  <If when={bot().unseen > 0}>
                    <View testID={`work-overview-done-unseen-${bot().id}`} class="ml-2 h-5 flex-row items-center gap-0.5 rounded-full bg-chip px-[7px]">
                      <Text style={tabular} class="text-caption font-medium text-foreground">{String(bot().unseen)}</Text>
                      <Text class="text-caption text-muted-foreground">未看</Text>
                    </View>
                  </If>
                </View>
              </Pressable>
            )}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
