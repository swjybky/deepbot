import { computed, Scroll, signal, Text, token, untracked, View, type JSX } from "nsh";
import { Popover, Switch as BaseSwitch, type Placement } from "nsh/base";
import { Icon, Pressable, pressCursor } from "../../components";
import { MOTION_MS, popoverAnchorStyle, popoverEdgeStyle } from "../../components/motion";
import {
  activeHerdrWorkspace,
  createHerdrAgentSession,
  fetchInstalledAgents,
  herdrQuickCreatingWorkspaceId,
  herdrWorkspaces,
  installedAgentsForWorkspace,
  resolveQuickAgentForWorkspace,
  setHerdrWorkspaceWorktree,
  type HerdrWorkspaceGroup,
} from "../../state/herdr";
import { openHerdrSpaceManage, openModal, openNewHerdrAgent, settingsSection } from "../../state/ui";
import { HerdrAgentIcon } from "./HerdrAgentIcon";
import {
  agentMenuLabel,
  resolveNewChatAgentEntries,
  type HerdrAgentCatalogEntry,
} from "./herdr-chat-model";

export interface HerdrNewChatMenuProps {
  /** "header": top-right big '+' menu (active workspace + other workspaces + new/manage space).
   *  "workspace": per-workspace row '+' menu (scoped to props.workspace). */
  mode: "header" | "workspace";
  /** Target workspace when mode === "workspace". */
  workspace?: HerdrWorkspaceGroup;
  open: boolean;
  busy?: boolean;
  onOpenChange: (next: boolean) => void;
  placement?: Placement;
  align?: "start" | "center" | "end";
  trigger: JSX.Element;
}

function CompactSwitch(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  testID?: string;
}) {
  return (
    <BaseSwitch
      checked={props.checked}
      onChange={({ checked }) => props.onChange(checked)}
      accessibilityLabel={props.label}
      testID={props.testID}
      class={pressCursor}
      trackClass="h-[18px] w-[32px] rounded-full p-[2px] transition-colors"
      trackStyle={{ backgroundColor: props.checked ? token("primary") : token("track") }}
      thumbClass="size-[14px] rounded-full bg-card shadow-thumb transition-transform checked:translate-x-[14px]"
    />
  );
}

/**
 * Unified Alma-aligned "New chat" popover menu for Herdr:
 * - Current workspace header
 * - Terminal + installed coding agents with brand marks
 * - Install more agents shortcut
 * - Per-workspace Worktree toggle
 * - "In another workspace" quick-launch list (header mode)
 * - Footer: "+ 新建空间…" and "管理空间…"
 */
export function HerdrNewChatMenu(props: HerdrNewChatMenuProps) {
  const placement = signal<Placement>(props.placement ?? (props.mode === "header" ? "bottom" : "right"));
  const currentWorkspace = computed<HerdrWorkspaceGroup | undefined>(() =>
    props.mode === "workspace" ? props.workspace : activeHerdrWorkspace()
  );
  const currentWsId = () => currentWorkspace()?.workspace_id ?? "";
  const entries = computed(() => resolveNewChatAgentEntries(installedAgentsForWorkspace(currentWsId() || undefined)));
  const otherWorkspaces = computed<HerdrWorkspaceGroup[]>(() => {
    if (props.mode !== "header") return [];
    const activeId = currentWsId();
    return herdrWorkspaces().filter((w) => w.workspace_id !== activeId);
  });
  const worktreeOn = () => currentWorkspace()?.worktreeOn === true;

  const launchInWorkspace = async (ws: HerdrWorkspaceGroup, agentId: string, useWorktree: boolean) => {
    if (untracked(herdrQuickCreatingWorkspaceId)) return;
    props.onOpenChange(false);
    herdrQuickCreatingWorkspaceId.set(ws.workspace_id);
    try {
      await createHerdrAgentSession({
        workspaceId: ws.workspace_id,
        cwd: ws.cwd,
        agent: agentId,
        prompt: "",
        worktree: useWorktree,
      });
    } finally {
      if (untracked(herdrQuickCreatingWorkspaceId) === ws.workspace_id) {
        herdrQuickCreatingWorkspaceId.set("");
      }
    }
  };

  const toggleWorktree = (next: boolean) => {
    const ws = untracked(currentWorkspace);
    if (!ws) return;
    void setHerdrWorkspaceWorktree(ws.workspace_id, next);
  };

  const openInstallAgents = () => {
    props.onOpenChange(false);
    settingsSection.set("agents");
    openModal("settings");
  };

  const openNewSpace = () => {
    props.onOpenChange(false);
    openModal("newHerdrSpace");
  };

  const openManageSpace = () => {
    const ws = untracked(currentWorkspace);
    props.onOpenChange(false);
    if (ws) openHerdrSpaceManage(ws.workspace_id);
  };

  const renderOtherWorkspaceRow = (ws: () => HerdrWorkspaceGroup) => {
    const quickAgent = () => resolveQuickAgentForWorkspace(ws());
    const agentLabel = () => agentMenuLabel(quickAgent());
    return (
      <Pressable
        disabled={Boolean(props.busy)}
        onPress={() => void launchInWorkspace(ws(), quickAgent(), ws().worktreeOn === true)}
        accessibilityLabel={`在 ${ws().name} 新建 ${agentLabel()} 对话`}
        testID={`herdr-new-chat-other-ws-${ws().workspace_id}`}
        class="h-8 flex-row items-center gap-2 rounded-control px-2.5 hover:bg-chip active:bg-muted"
      >
        <Text class="min-w-0 flex-1 line-clamp-1 text-label text-popover-foreground">
          {ws().name}
        </Text>
        <Text class="shrink-0 text-[11px] text-muted-foreground">
          {agentLabel()}
        </Text>
      </Pressable>
    );
  };

  const popupAlign = () => props.align ?? (props.mode === "header" ? "end" : "start");
  const popupPlacement = () => props.placement ?? (props.mode === "header" ? "bottom" : "right");

  return (
    <Popover
      open={props.open}
      onOpenChange={({ open: next }) => {
        if (next) {
          const wsId = untracked(currentWsId);
          void fetchInstalledAgents(wsId || undefined);
        }
        props.onOpenChange(next);
      }}
      onPosition={({ placement: side }) => placement.set(side)}
      placement={popupPlacement()}
      align={popupAlign()}
      offset={6}
      margin={10}
      popupClass="w-[244px] gap-0.5 rounded-[12px] border border-edge bg-popover p-1.5 shadow-popover"
      popupStyle={popoverAnchorStyle(placement(), popupAlign(), MOTION_MS.desktop.popover)}
      popupStartingStyle={popoverEdgeStyle(placement())}
      popupEndingStyle={popoverEdgeStyle(placement())}
      trigger={props.trigger}
    >
      <If when={props.open}>
        <View testID="herdr-new-chat-popover" class="gap-0.5 select-none">
          <If
            when={!!currentWorkspace()}
            else={
              <View class="gap-0.5">
                <Text
                  testID="herdr-new-chat-empty-title"
                  class="px-2.5 pb-1 pt-1 text-[11px] font-medium text-muted-foreground"
                >
                  暂无空间
                </Text>
                <Pressable
                  onPress={openNewSpace}
                  accessibilityLabel="新建空间"
                  testID="herdr-new-chat-new-space"
                  class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
                >
                  <Icon name="plus" size={14} color={token("foreground")} strokeWidth={1.9} />
                  <Text class="min-w-0 flex-1 line-clamp-1 text-label text-popover-foreground">
                    新建空间…
                  </Text>
                </Pressable>
                <Pressable
                  onPress={openInstallAgents}
                  accessibilityLabel="安装更多智能体"
                  testID="herdr-new-chat-install-agents"
                  class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
                >
                  <Icon name="download" size={14} color={token("muted-foreground")} strokeWidth={1.7} />
                  <Text class="min-w-0 flex-1 line-clamp-1 text-label text-muted-foreground">
                    安装更多智能体…
                  </Text>
                </Pressable>
              </View>
            }
          >
            <Text
              testID="herdr-new-chat-current-space"
              class="px-2.5 pb-1 pt-1 line-clamp-1 text-[11px] font-medium text-muted-foreground"
            >
              {currentWorkspace()!.name}
            </Text>

            <Each of={entries()} key={(entry: HerdrAgentCatalogEntry) => entry.id || "terminal"}>
              {(entry) => {
                const itemId = () => entry().id || "terminal";
                return (
                  <Pressable
                    disabled={Boolean(props.busy)}
                    onPress={() => void launchInWorkspace(currentWorkspace()!, entry().id, worktreeOn())}
                    accessibilityLabel={`新建 ${entry().menuLabel} 对话`}
                    testID={`herdr-new-chat-agent-${itemId()}`}
                    class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
                  >
                    <HerdrAgentIcon agent={entry().id} size={15} testID={`herdr-new-chat-icon-${itemId()}`} />
                    <Text class="min-w-0 flex-1 line-clamp-1 text-label text-popover-foreground">
                      {entry().menuLabel}
                    </Text>
                  </Pressable>
                );
              }}
            </Each>

            <Pressable
              onPress={openInstallAgents}
              accessibilityLabel="安装更多智能体"
              testID="herdr-new-chat-install-agents"
              class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
            >
              <Icon name="download" size={14} color={token("muted-foreground")} strokeWidth={1.7} />
              <Text class="min-w-0 flex-1 line-clamp-1 text-label text-muted-foreground">
                安装更多智能体…
              </Text>
            </Pressable>

            <View
              testID="herdr-new-chat-worktree-row"
              class="h-8 flex-row items-center justify-between gap-2 rounded-control px-2.5 hover:bg-chip/70"
            >
              <Pressable
                onPress={() => toggleWorktree(!worktreeOn())}
                accessibilityLabel="切换 Worktree 开关"
                class="min-w-0 flex-1 flex-row items-center gap-2.5 py-1"
              >
                <Icon name="gitBranch" size={14} color={token("muted-foreground")} strokeWidth={1.8} />
                <Text class="text-label text-popover-foreground">Worktree</Text>
              </Pressable>
              <CompactSwitch
                checked={worktreeOn()}
                onChange={toggleWorktree}
                label="在独立 Git Worktree 中运行"
                testID="herdr-new-chat-worktree"
              />
            </View>

            <If when={otherWorkspaces().length > 0}>
              <View class="my-1 h-[1px] bg-divider" />
              <Text
                testID="herdr-new-chat-other-spaces-label"
                class="px-2.5 pb-0.5 pt-0.5 text-[11px] font-medium text-muted-foreground"
              >
                在其他工作区
              </Text>
              <If
                when={otherWorkspaces().length > 5}
                else={
                  <View class="gap-0.5" testID="herdr-new-chat-other-spaces">
                    <Each of={otherWorkspaces()} key={(w: HerdrWorkspaceGroup) => w.workspace_id}>
                      {(ws) => renderOtherWorkspaceRow(ws)}
                    </Each>
                  </View>
                }
              >
                <Scroll class="h-[156px]" contentClass="gap-0.5" testID="herdr-new-chat-other-spaces">
                  <Each of={otherWorkspaces()} key={(w: HerdrWorkspaceGroup) => w.workspace_id}>
                    {(ws) => renderOtherWorkspaceRow(ws)}
                  </Each>
                </Scroll>
              </If>
            </If>

            <View class="my-1 h-[1px] bg-divider" />

            <If when={props.mode === "workspace"}>
              <Pressable
                onPress={() => {
                  const wsId = untracked(currentWsId);
                  props.onOpenChange(false);
                  openNewHerdrAgent(wsId);
                }}
                accessibilityLabel="在其他工作区或高级选项中新建对话"
                testID="herdr-new-chat-more"
                class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
              >
                <Icon name="folder" size={14} color={token("muted-foreground")} strokeWidth={1.7} />
                <Text class="min-w-0 flex-1 line-clamp-1 text-label text-muted-foreground">
                  其他工作区 / 更多选项…
                </Text>
              </Pressable>
            </If>

            <Pressable
              onPress={openNewSpace}
              accessibilityLabel="新建空间"
              testID="herdr-new-chat-new-space"
              class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
            >
              <Icon name="plus" size={14} color={token("foreground")} strokeWidth={1.9} />
              <Text class="min-w-0 flex-1 line-clamp-1 text-label text-popover-foreground">
                新建空间…
              </Text>
            </Pressable>

            <If when={props.mode === "header"}>
              <Pressable
                onPress={openManageSpace}
                accessibilityLabel={`管理空间 ${currentWorkspace()!.name}`}
                tooltip={`管理当前空间「${currentWorkspace()!.name}」与目录`}
                testID="herdr-new-chat-manage-space"
                class="h-8 flex-row items-center gap-2.5 rounded-control px-2.5 hover:bg-chip active:bg-muted"
              >
                <Icon name="settings" size={14} color={token("muted-foreground")} strokeWidth={1.7} />
                <Text class="min-w-0 flex-1 line-clamp-1 text-label text-muted-foreground">
                  管理空间…
                </Text>
              </Pressable>
            </If>
          </If>
        </View>
      </If>
    </Popover>
  );
}
