import { computed, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Menu, titleBar, type MenuItem } from "nsh/desktop";
import { IconButton, Pressable } from "../../components";
import { bots } from "../../state/bots";
import {
  closeHerdrSearch,
  herdrAttentionCount,
  herdrSearchOpen,
  herdrWorkingCount,
  herdrWorkspaces,
  openHerdrSearch,
  refreshHerdr,
  selectedHerdrPane,
} from "../../state/herdr";
import { isUnread } from "../../state/unread";
import { appSurface, openHerdrSpaceManage, openModal, setAppSurface, sidebarMode, type AppSurface } from "../../state/ui";

export interface SidebarHeaderProps {
  onTeamModePress?: () => void;
  onCreateBotPress?: () => void;
  onSurfaceChange?: (surface: AppSurface) => void;
  surfaceTabsRef?: (node: ViewRef | undefined) => void;
  teamModeRef?: (node: ViewRef | undefined) => void;
  createRef?: (node: ViewRef | undefined) => void;
}

/**
 * Shared top toolbar of the left sidebar:
 * - Left: oval pill switcher (Bot <-> Herdr)
 * - Right: contextual actions (Bot: Team + Create Bot; Herdr: Refresh + New Agent)
 */
export function SidebarHeader(props: SidebarHeaderProps) {
  const toolbarWidth = signal(280);
  const belowChrome = () => titleBar().left > 0 && toolbarWidth() < titleBar().left + 220;
  const surface = () => appSurface();
  const teamMode = () => sidebarMode() === "team";
  const botHasUnread = computed(() => bots().some((b) => isUnread(b)));

  const switchSurface = (next: AppSurface) => {
    if (surface() === next) return;
    props.onSurfaceChange?.(next);
    setAppSurface(next);
  };

  const surfaceTabClass = (active: boolean) =>
    `group h-[28px] flex-row items-center gap-1.5 rounded-full border px-3 transition-colors duration-150 motion-reduce:transition-none ${
      active
        ? "border-edge/80 bg-card shadow-float dark:border-[#424248] dark:bg-[#323236]"
        : "border-transparent bg-transparent active:bg-card/45 dark:active:bg-[#323236]/50"
    }`;

  const surfaceTabTextClass = (active: boolean) =>
    `text-caption transition-colors duration-150 motion-reduce:transition-none ${
      active
        ? "font-semibold text-foreground dark:text-[#F2F2F0]"
        : "font-medium text-muted-foreground group-hover:text-icon-foreground dark:text-[#9A9AA0] dark:group-hover:text-[#D4D4D8]"
    }`;

  const openHerdrHeaderMenu = () => {
    const spaces = untracked(herdrWorkspaces);
    const activeWsId = untracked(selectedHerdrPane)?.workspace_id || spaces[0]?.workspace_id || "";
    const activeWs = spaces.find((w) => w.workspace_id === activeWsId);
    const searchActive = untracked(herdrSearchOpen);
    const items: MenuItem[] = [
      {
        label: searchActive ? "关闭搜索" : "搜索对话",
        onSelect: () => {
          if (searchActive) closeHerdrSearch();
          else openHerdrSearch();
        },
      },
      {
        label: "刷新状态",
        onSelect: () => void refreshHerdr(),
      },
      {
        label: activeWs ? `管理工作区（${activeWs.name}）` : "管理工作区",
        disabled: !activeWs,
        onSelect: () => {
          if (activeWs) openHerdrSpaceManage(activeWs.workspace_id);
        },
      },
    ];
    void Menu.popup(items);
  };

  return (
    <View
      desktop={{ windowDrag: true }}
      class={`flex-row items-center justify-between gap-2 px-4 ${belowChrome() ? "pb-2" : "h-16"}`}
      onLayout={(e) => toolbarWidth.set(e.bounds.size.width)}
      style={
        titleBar().left > 0
          ? belowChrome()
            ? { paddingTop: titleBar().height }
            : { paddingLeft: titleBar().left + 16 }
          : undefined
      }
    >
      <View
        ref={(node) => props.surfaceTabsRef?.(node)}
        testID="sidebar-surface-tabs"
        role="tablist"
        accessibilityLabel="切换 Bot 与 Herdr 页面"
        class="h-9 flex-row items-center rounded-full border border-input/75 bg-sidebar-accent p-[3px] dark:border-[#323236] dark:bg-[#1E1E21]"
      >
        <Pressable
          role="tab"
          selected={surface() === "bot"}
          onPress={() => switchSurface("bot")}
          accessibilityLabel="切换到 Bot 页面"
          testID="surface-tab-bot"
          class={surfaceTabClass(surface() === "bot")}
        >
          <Text class={surfaceTabTextClass(surface() === "bot")}>Bot</Text>
          <If when={surface() !== "bot" && botHasUnread()}>
            <View testID="surface-tab-bot-badge" class="size-1.5 rounded-full bg-feedback-error dark:bg-[#E05A50]" />
          </If>
        </Pressable>
        <Pressable
          role="tab"
          selected={surface() === "herdr"}
          onPress={() => switchSurface("herdr")}
          accessibilityLabel="切换到 Herdr 页面"
          testID="surface-tab-herdr"
          class={surfaceTabClass(surface() === "herdr")}
        >
          <Text class={surfaceTabTextClass(surface() === "herdr")}>Herdr</Text>
          <If when={surface() !== "herdr" && herdrAttentionCount() > 0}>
            <View testID="surface-tab-herdr-attention" class="size-1.5 rounded-full bg-feedback-error dark:bg-[#E05A50]" />
          </If>
          <If when={(surface() === "herdr" || herdrAttentionCount() === 0) && herdrWorkingCount() > 0}>
            <View testID="surface-tab-herdr-working" class="size-1.5 rounded-full bg-[#34A86B] dark:bg-[#49C181]" />
          </If>
        </Pressable>
      </View>

      <View class="flex-row items-center gap-2">
        <If when={surface() === "bot"}>
          <View ref={(node) => props.teamModeRef?.(node)}>
            <IconButton
              icon="users"
              variant={teamMode() ? "solid" : "outline"}
              selected={teamMode()}
              label={teamMode() ? "切回常规列表" : "切换到团队模式"}
              onPress={() => props.onTeamModePress?.()}
              testID="sidebar-team-mode"
            />
          </View>
          <View ref={(node) => props.createRef?.(node)}>
            <IconButton
              icon="plus"
              label="创建新 Bot"
              onPress={() => (props.onCreateBotPress ? props.onCreateBotPress() : openModal("createBot"))}
              testID="sidebar-create"
            />
          </View>
        </If>
        <If when={surface() === "herdr"}>
          <IconButton
            icon="more"
            label="更多操作"
            onPress={() => openHerdrHeaderMenu()}
            testID="herdr-header-menu"
          />
          <IconButton
            icon="plus"
            label="新增工作区"
            onPress={() => openModal("newHerdrSpace")}
            testID="herdr-new-space"
          />
        </If>
      </View>
    </View>
  );
}
