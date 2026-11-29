import { cleanup, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { Popover } from "nsh/base";
import { BotAvatar, IconButton } from "../../components";
import { useWorkOverview } from "../../state/work-overview";
import { modal } from "../../state/ui";

const shortcut = "mod+shift+o";
const rowHeight = 44;
const visibleRows = 5;

export function WorkOverview() {
  const open = signal(false);
  effect(() => {
    if (modal() !== null) {
      open.set(false);
      return;
    }
    cleanup(keymap.bind(shortcut, () => open.set(!open()), { when: "always" }));
  });
  effect(() => {
    if (open()) cleanup(keymap.bind("escape", () => open.set(false), { when: "always" }));
  });

  return (
    <Popover
      open={open()}
      onOpenChange={({ open: next }) => open.set(next)}
      align="end"
      offset={8}
      margin={12}
      popupClass="w-[268px] rounded-row border border-edge bg-popover p-2 shadow-popover transition-opacity duration-150 motion-reduce:transition-none"
      popupStartingClass="opacity-0"
      popupEndingClass="opacity-0"
      trigger={<IconButton icon="activity" label={`查看 Bot 运行概览（${keymap.label(shortcut)}）`} testID="sidebar-work-overview" />}
    >
      <WorkOverviewContent />
    </Popover>
  );
}

function WorkOverviewContent() {
  const overview = useWorkOverview();
  const rows = () => overview().rows;
  const hasRows = () => rows().length > 0;
  const emptyLabel = () => !overview().available ? "暂无法读取运行状态"
    : overview().partial ? "部分 Bot 状态暂不可用"
    : "暂无正在执行的事项";

  return (
    <View testID="work-overview" class="gap-1 select-none">
      <View class="h-9 flex-row items-center justify-between gap-2 px-2">
        <Text role="header" class="text-body font-semibold text-popover-foreground">正在执行</Text>
        <If when={hasRows()}>
          <Text testID="work-overview-bot-count" class="rounded-full bg-chip px-2 py-0.5 text-caption font-medium text-foreground">
            {`${rows().length} 个 Bot`}
          </Text>
        </If>
      </View>
      <If when={hasRows()} else={
        <View class="min-h-11 justify-center rounded-control bg-secondary px-2">
          <Text class="text-label text-muted-foreground">{emptyLabel()}</Text>
        </View>
      }>
        <Scroll style={{ height: Math.min(rows().length, visibleRows) * rowHeight }}>
          <Each of={rows()} key={bot => bot.id}>
            {(bot) => (
              <View testID={`work-overview-bot-${bot().id}`} class="h-11 flex-row items-center gap-2.5 rounded-control px-2">
                <BotAvatar size={30} shape={bot().shape} color={bot().color} />
                <View class="min-w-0 flex-1">
                  <Text class="line-clamp-1 text-body text-popover-foreground">{bot().name}</Text>
                  <If when={!!bot().hostLabel}>
                    <Text class="line-clamp-1 text-caption text-muted-foreground">{bot().hostLabel}</Text>
                  </If>
                </View>
                <View class="w-16 shrink-0 flex-row items-baseline justify-end gap-1">
                  <Text class="text-heading font-semibold text-popover-foreground" style={{ fontVariant: "tabular-nums" }}>{String(bot().count)}</Text>
                  <Text class="text-caption text-muted-foreground">件</Text>
                </View>
              </View>
            )}
          </Each>
        </Scroll>
        <If when={overview().partial}>
          <Text class="px-2 py-1 text-caption text-muted-foreground">部分 Bot 状态暂不可用</Text>
        </If>
      </If>
    </View>
  );
}
