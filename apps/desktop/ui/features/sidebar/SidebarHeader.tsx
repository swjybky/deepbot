import { computed, signal, Text, token, untracked, View, type ViewRef } from "nsh";
import { Popover, type Placement } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { Icon, IconButton, Pressable } from "../../components";
import { MOTION_MS, popoverAnchorStyle, popoverEdgeStyle } from "../../components/motion";
import { bots } from "../../state/bots";
import {
  activeHerdrWorkspace,
  closeHerdrSearch,
  herdrAttentionCount,
  herdrQuickCreatingWorkspaceId,
  herdrSearchOpen,
  herdrWorkingCount,
  openHerdrSearch,
  refreshHerdr,
} from "../../state/herdr";
import { isUnread } from "../../state/unread";
import { appSurface, openHerdrSpaceManage, openModal, setAppSurface, sidebarMode, type AppSurface } from "../../state/ui";
import { HerdrNewChatMenu } from "../herdr/HerdrNewChatMenu";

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
  const herdrNewMenuOpen = signal(false);
  const herdrMoreMenuOpen = signal(false);
  const herdrMoreMenuPlacement = signal<Placement>("bottom");
  const belowChrome = () => titleBar().left > 0 && toolbarWidth() < titleBar().left + 220;
  const surface = () => appSurface();
  const teamMode = () => sidebarMode() === "team";
  const botHasUnread = computed(() => bots().some((b) => isUnread(b)));

  const switchSurface = (next: AppSurface) => {
    if (surface() === next) return;
    herdrNewMenuOpen.set(false);
    herdrMoreMenuOpen.set(false);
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

  const handleHerdrSearchToggle = () => {
    const searchActive = untracked(herdrSearchOpen);
    herdrMoreMenuOpen.set(false);
    if (searchActive) closeHerdrSearch();
    else openHerdrSearch();
  };

  const handleHerdrRefresh = () => {
    herdrMoreMenuOpen.set(false);
    void refreshHerdr();
  };

  const handleHerdrManageWorkspace = () => {
    const activeWs = untracked(activeHerdrWorkspace);
    herdrMoreMenuOpen.set(false);
    if (activeWs) openHerdrSpaceManage(activeWs.workspace_id);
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
          <Popover
            open={herdrMoreMenuOpen()}
            onOpenChange={({ open: next }) => {
              if (next) herdrNewMenuOpen.set(false);
              herdrMoreMenuOpen.set(next);
            }}
            onPosition={({ placement: side }) => herdrMoreMenuPlacement.set(side)}
            placement="bottom"
            align="start"
            offset={6}
            margin={10}
            popupClass="w-[208px] gap-0.5 rounded-[12px] border border-edge bg-popover p-1.5 shadow-popover"
            popupStyle={popoverAnchorStyle(herdrMoreMenuPlacement(), "start", MOTION_MS.desktop.popover)}
            popupStartingStyle={popoverEdgeStyle(herdrMoreMenuPlacement())}
            popupEndingStyle={popoverEdgeStyle(herdrMoreMenuPlacement())}
            trigger={
              <View
                role="button"
                accessibilityLabel="更多操作"
                tooltip="更多操作"
                testID="herdr-header-menu"
                class={`size-9 cursor-pointer select-none items-center justify-center rounded-full border border-edge hover:bg-secondary active:bg-chip ${
                  herdrMoreMenuOpen() ? "bg-chip" : "bg-card"
                }`}
              >
                <Icon name="more" size={18} color={token("foreground")} strokeWidth={1.8} />
              </View>
            }
          >
            <If when={herdrMoreMenuOpen()}>
              <View testID="herdr-header-menu-popover" class="gap-0.5 select-none">
                <Pressable
                  onPress={handleHerdrSearchToggle}
                  accessibilityLabel={herdrSearchOpen() ? "关闭搜索" : "搜索对话"}
                  testID="herdr-header-menu-search"
                  class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
                >
                  <Icon name="search" size={14} color={token("muted-foreground")} strokeWidth={1.8} />
                  <Text class="min-w-0 flex-1 line-clamp-1 text-label text-popover-foreground">
                    {herdrSearchOpen() ? "关闭搜索" : "搜索对话"}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={handleHerdrRefresh}
                  accessibilityLabel="刷新状态"
                  testID="herdr-header-menu-refresh"
                  class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
                >
                  <Icon name="rotateCcw" size={14} color={token("muted-foreground")} strokeWidth={1.8} />
                  <Text class="min-w-0 flex-1 line-clamp-1 text-label text-popover-foreground">
                    刷新状态
                  </Text>
                </Pressable>
                <Pressable
                  disabled={!activeHerdrWorkspace()}
                  onPress={handleHerdrManageWorkspace}
                  accessibilityLabel={
                    activeHerdrWorkspace() ? `管理工作区（${activeHerdrWorkspace()!.name}）` : "管理工作区"
                  }
                  testID="herdr-header-menu-manage"
                  class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted disabled:opacity-45"
                >
                  <Icon
                    name="settings"
                    size={14}
                    color={activeHerdrWorkspace() ? token("muted-foreground") : token("faint-foreground")}
                    strokeWidth={1.7}
                  />
                  <Text
                    class={`min-w-0 flex-1 line-clamp-1 text-label ${
                      activeHerdrWorkspace() ? "text-popover-foreground" : "text-faint-foreground"
                    }`}
                  >
                    {activeHerdrWorkspace() ? `管理工作区（${activeHerdrWorkspace()!.name}）` : "管理工作区"}
                  </Text>
                </Pressable>
              </View>
            </If>
          </Popover>
          <HerdrNewChatMenu
            mode="header"
            open={herdrNewMenuOpen()}
            busy={Boolean(herdrQuickCreatingWorkspaceId())}
            onOpenChange={(next) => {
              if (next) herdrMoreMenuOpen.set(false);
              herdrNewMenuOpen.set(next);
            }}
            placement="bottom"
            align="start"
            trigger={
              <View
                role="button"
                accessibilityLabel="新建对话或空间"
                tooltip="新建对话或空间"
                testID="herdr-new-space"
                class={`size-9 cursor-pointer select-none items-center justify-center rounded-full border border-edge hover:bg-secondary active:bg-chip ${
                  herdrNewMenuOpen() ? "bg-chip" : "bg-card"
                }`}
              >
                <Icon name="plus" size={18} color={token("foreground")} strokeWidth={1.8} />
              </View>
            }
          />
        </If>
      </View>
    </View>
  );
}
