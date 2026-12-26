import { computed, Scroll, signal, Text, token, untracked, View, type Point } from "nsh";
import { Input, Popover, type Placement } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { Button, Icon, Pressable, Switch, UserAvatar } from "../../components";
import { MOTION_MS, popoverAnchorStyle, popoverEdgeStyle } from "../../components/motion";
import {
  archiveHerdrPane,
  closeHerdrPane,
  closeHerdrSearch,
  createHerdrAgentSession,
  fetchInstalledAgents,
  herdrArchivedChats,
  herdrConnected,
  herdrOfflineReason,
  herdrOnline,
  herdrQuickCreatingWorkspaceId,
  herdrSearchOpen,
  herdrSearchQuery,
  herdrStartingCore,
  herdrWorkspaces,
  installedAgentsForWorkspace,
  interruptHerdrPane,
  matchArchiveToWorkspace,
  paneDisplayTitle,
  refreshHerdr,
  restartHerdrAgent,
  selectHerdrArchive,
  selectedHerdrArchiveId,
  selectedHerdrPaneId,
  selectHerdrPane,
  startHerdrCore,
  switchHerdrViewMode,
  type HerdrArchivedChat,
  type HerdrPaneInfo,
  type HerdrWorkspaceGroup,
} from "../../state/herdr";
import { runtime } from "../../state/runtime";
import { openHerdrSpaceManage, openModal, openNewHerdrAgent } from "../../state/ui";
import { SidebarHeader } from "../sidebar/SidebarHeader";
import {
  abbreviateHome,
  agentDisplayName,
  agentVisual,
  effectivePaneAgent,
  formatSidebarTime,
  paneCanRestart,
  paneHasChat,
  resolveNewChatAgentEntries,
  shortFolderName,
  type HerdrAgentCatalogEntry,
} from "./herdr-chat-model";
import {
  isClosedWorkspaceOpen,
  isLiveWorkspaceCollapsed,
  isWorkspaceExpandedMore,
  toggleClosedWorkspaceOpen,
  toggleLiveWorkspaceCollapsed,
  toggleWorkspaceExpandedMore,
} from "./workspace-collapse";

const DEFAULT_VISIBLE_ITEMS = 6;

type WorkspaceChatItem =
  | { kind: "pane"; key: string; pane: HerdrPaneInfo; time: number }
  | { kind: "archive"; key: string; chat: HerdrArchivedChat; time: number };

interface LiveWorkspaceSection {
  workspace: HerdrWorkspaceGroup;
  items: WorkspaceChatItem[];
  hasBlocked: boolean;
  hasWorking: boolean;
  hasSelected: boolean;
}

interface ClosedWorkspaceSection {
  key: string;
  name: string;
  folder: string;
  items: HerdrArchivedChat[];
  hasSelected: boolean;
}

function showPaneMenu(pane: HerdrPaneInfo, at: Point) {
  const items: MenuItem[] = [
    {
      label: "对话视图",
      onSelect: () => {
        selectHerdrPane(pane.pane_id);
        switchHerdrViewMode("chat");
      },
    },
    {
      label: "终端视图",
      onSelect: () => {
        selectHerdrPane(pane.pane_id);
        switchHerdrViewMode("terminal");
      },
    },
    { type: "separator" },
  ];
  if (paneCanRestart(pane)) {
    items.push({
      label: "重启 Agent",
      onSelect: () => {
        selectHerdrPane(pane.pane_id);
        void restartHerdrAgent();
      },
    });
  }
  items.push({
    label: "发送中断 (Ctrl+C)",
    onSelect: () => {
      selectedHerdrPaneId.set(pane.pane_id);
      void interruptHerdrPane();
    },
  });
  if (paneHasChat(pane)) {
    items.push({
      label: "归档到以往的对话",
      onSelect: () => void archiveHerdrPane(pane.pane_id),
    });
  }
  items.push({
    label: "关闭会话",
    onSelect: () => void closeHerdrPane(pane.pane_id),
  });
  void Menu.popup(items, at);
}

function HerdrConversationRow(props: { pane: HerdrPaneInfo }) {
  const pane = () => props.pane;
  const active = () => !selectedHerdrArchiveId() && selectedHerdrPaneId() === pane().pane_id;
  const agent = () => effectivePaneAgent(pane());
  const vis = () => agentVisual(agent());
  const title = () => paneDisplayTitle(pane());
  const shortTime = () => formatSidebarTime(pane().last_active_at);
  const tip = () => {
    const parts = [title()];
    if (agent()) parts.push(vis().label);
    if (pane().cwd) parts.push(abbreviateHome(pane().cwd));
    return parts.join(" · ");
  };

  return (
    <View onContextMenu={(e) => showPaneMenu(pane(), e.pagePosition)}>
      <Pressable
        selected={active()}
        onPress={() => selectHerdrPane(pane().pane_id)}
        accessibilityLabel={`${vis().label} ${title()}`}
        tooltip={tip()}
        testID={`herdr-pane-row-${pane().pane_id}`}
        class={`h-8 flex-row items-center gap-2 rounded-row px-2 ${
          active()
            ? "bg-sidebar-accent"
            : "hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
        }`}
      >
        <Text
          class={`min-w-0 flex-1 line-clamp-1 text-label ${
            active() ? "font-medium text-foreground" : "text-sidebar-foreground"
          }`}
        >
          {title()}
        </Text>
        <If when={pane().status === "blocked"}>
          <View class="shrink-0 flex-row items-center gap-1">
            <View class="size-1.5 rounded-full bg-feedback-warning" />
            <Text class="text-[11px] font-medium text-feedback-warning">待处理</Text>
          </View>
        </If>
        <If when={pane().status === "working"}>
          <View class="shrink-0 flex-row items-center gap-1">
            <View class="size-1.5 rounded-full bg-online" />
            <Text class="text-[11px] font-medium text-feedback-success">运行中</Text>
          </View>
        </If>
        <If when={pane().status === "done"}>
          <View class="size-1.5 shrink-0 rounded-full bg-feedback-info" />
        </If>
        <If when={pane().status !== "blocked" && pane().status !== "working" && pane().status !== "done" && !agent()}>
          <Icon name="terminalPrompt" size={12} color={token("faint-foreground")} />
        </If>
        <If when={pane().status !== "blocked" && pane().status !== "working" && pane().status !== "done" && !!agent() && !!shortTime()}>
          <Text class="shrink-0 text-[11px] text-faint-foreground">{shortTime()}</Text>
        </If>
      </Pressable>
    </View>
  );
}

function HerdrArchivedRow(props: { chat: HerdrArchivedChat }) {
  const chat = () => props.chat;
  const active = () => selectedHerdrArchiveId() === chat().id;
  const dateLabel = () => formatSidebarTime(chat().last_active_at || chat().archived_at);

  return (
    <Pressable
      selected={active()}
      onPress={() => selectHerdrArchive(chat().id)}
      accessibilityLabel={`历史对话 ${chat().title}`}
      tooltip={`${chat().title}${chat().agent ? ` · ${agentDisplayName(chat().agent)}` : ""}`}
      testID={`herdr-archive-row-${chat().id}`}
      class={`h-8 flex-row items-center gap-2 rounded-row px-2 ${
        active()
          ? "bg-sidebar-accent"
          : "hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
      }`}
    >
      <Text
        class={`min-w-0 flex-1 line-clamp-1 text-label ${
          active() ? "font-medium text-foreground" : "text-muted-foreground"
        }`}
      >
        {chat().title}
      </Text>
      <If when={!!dateLabel()}>
        <Text class="shrink-0 text-[11px] text-faint-foreground">{dateLabel()}</Text>
      </If>
    </Pressable>
  );
}

function HerdrNewChatPopoverButton(props: {
  workspace: HerdrWorkspaceGroup;
  open: boolean;
  busy: boolean;
  onOpenChange: (next: boolean) => void;
  onContextMenu: (at: Point) => void;
}) {
  const worktree = signal(false);
  const placement = signal<Placement>("right");
  const ws = () => props.workspace;
  const wsId = () => ws().workspace_id;
  const entries = computed(() => resolveNewChatAgentEntries(installedAgentsForWorkspace(wsId())));

  const launchAgent = async (agentId: string) => {
    if (untracked(herdrQuickCreatingWorkspaceId)) return;
    const useWorktree = worktree();
    props.onOpenChange(false);
    worktree.set(false);
    herdrQuickCreatingWorkspaceId.set(wsId());
    try {
      await createHerdrAgentSession({
        workspaceId: wsId(),
        cwd: ws().cwd,
        agent: agentId,
        prompt: "",
        worktree: useWorktree,
      });
    } finally {
      if (untracked(herdrQuickCreatingWorkspaceId) === wsId()) {
        herdrQuickCreatingWorkspaceId.set("");
      }
    }
  };

  return (
    <Popover
      open={!props.busy && props.open}
      onOpenChange={({ open: next }) => {
        if (props.busy) return;
        if (next) void fetchInstalledAgents(wsId());
        else worktree.set(false);
        props.onOpenChange(next);
      }}
      onPosition={({ placement: side }) => placement.set(side)}
      placement="right"
      align="start"
      offset={6}
      margin={10}
      popupClass="w-[236px] gap-1 rounded-row border border-edge bg-popover p-1.5 shadow-popover"
      popupStyle={popoverAnchorStyle(placement(), "start", MOTION_MS.desktop.popover)}
      popupStartingStyle={popoverEdgeStyle(placement())}
      popupEndingStyle={popoverEdgeStyle(placement())}
      trigger={
        <View
          role="button"
          onContextMenu={(e) => props.onContextMenu(e.pagePosition)}
          accessibilityLabel={`在 ${ws().name} 新建对话`}
          tooltip="选择智能体新建对话"
          testID={`herdr-ws-new-chat-${wsId()}`}
          class={`size-6 cursor-pointer select-none items-center justify-center rounded-control hover:bg-chip active:bg-chip ${
            props.open ? "bg-chip" : ""
          }`}
        >
          <Icon name="plus" size={14} color={token("muted-foreground")} strokeWidth={1.9} />
        </View>
      }
    >
      <If when={props.open}>
        <View testID="herdr-new-chat-popover" class="gap-0.5 select-none">
          <Text class="px-2 pb-1 pt-0.5 text-[11px] font-medium text-muted-foreground">
            {`在「${ws().name}」新建对话`}
          </Text>

          <Each of={entries()} key={(entry: HerdrAgentCatalogEntry) => entry.id || "terminal"}>
            {(entry) => {
              const vis = () => agentVisual(entry().id);
              const itemId = () => entry().id || "terminal";
              return (
                <Pressable
                  disabled={props.busy}
                  onPress={() => void launchAgent(entry().id)}
                  accessibilityLabel={`新建 ${entry().menuLabel} 对话`}
                  testID={`herdr-new-chat-agent-${itemId()}`}
                  class="h-8 flex-row items-center gap-2 rounded-control px-2 hover:bg-chip active:bg-muted"
                >
                  <Icon
                    name={entry().id ? vis().icon : "terminalPrompt"}
                    size={13}
                    color={entry().id ? vis().color : token("muted-foreground")}
                    strokeWidth={1.8}
                  />
                  <Text class="min-w-0 flex-1 line-clamp-1 text-label text-popover-foreground">
                    {entry().menuLabel}
                  </Text>
                </Pressable>
              );
            }}
          </Each>

          <View class="my-1 h-[1px] bg-divider" />

          <View
            testID="herdr-new-chat-worktree-row"
            class="h-8 flex-row items-center justify-between gap-2 rounded-control px-2"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Icon name="gitBranch" size={13} color={token("muted-foreground")} strokeWidth={1.8} />
              <Text class="text-label text-popover-foreground">Worktree</Text>
            </View>
            <Switch
              checked={worktree()}
              onChange={(v) => worktree.set(v)}
              label="在独立 Git Worktree 中运行"
              testID="herdr-new-chat-worktree"
            />
          </View>

          <View class="my-1 h-[1px] bg-divider" />

          <Pressable
            onPress={() => {
              props.onOpenChange(false);
              worktree.set(false);
              openNewHerdrAgent(wsId());
            }}
            accessibilityLabel="在其他工作区或高级选项中新建对话"
            testID="herdr-new-chat-more"
            class="h-8 flex-row items-center gap-2 rounded-control px-2 hover:bg-chip active:bg-muted"
          >
            <Icon name="folder" size={13} color={token("muted-foreground")} strokeWidth={1.7} />
            <Text class="min-w-0 flex-1 line-clamp-1 text-label text-muted-foreground">
              其他工作区 / 更多选项…
            </Text>
          </Pressable>

          <Pressable
            onPress={() => {
              props.onOpenChange(false);
              worktree.set(false);
              openModal("newHerdrSpace");
            }}
            accessibilityLabel="新建工作区"
            testID="herdr-new-chat-new-space"
            class="h-8 flex-row items-center gap-2 rounded-control px-2 hover:bg-chip active:bg-muted"
          >
            <Icon name="plus" size={13} color={token("muted-foreground")} strokeWidth={1.8} />
            <Text class="min-w-0 flex-1 line-clamp-1 text-label text-muted-foreground">
              新建工作区…
            </Text>
          </Pressable>
        </View>
      </If>
    </Popover>
  );
}

/** Left sidebar shown when the top oval tab is switched to Herdr: Workspace -> Conversations tree. */
export function HerdrSidebar() {
  const hoveredWsId = signal("");
  const newChatMenuWsId = signal("");
  const accountName = () => runtime().account?.email?.split("@", 1)[0] || "deepbot";

  const showWorkspaceMenu = (ws: HerdrWorkspaceGroup, at: Point) => {
    void Menu.popup(
      [
        {
          label: "选择智能体新建对话…",
          onSelect: () => {
            void fetchInstalledAgents(ws.workspace_id);
            newChatMenuWsId.set(ws.workspace_id);
          },
        },
        {
          label: "选择智能体 / Worktree 新建对话…",
          onSelect: () => openNewHerdrAgent(ws.workspace_id),
        },
        { type: "separator" },
        {
          label: "管理工作区与目录…",
          onSelect: () => openHerdrSpaceManage(ws.workspace_id),
        },
      ],
      at
    );
  };

  const searchVisible = computed(() => herdrSearchOpen() || herdrSearchQuery().trim().length > 0);

  const groupedTree = computed<{
    live: LiveWorkspaceSection[];
    closed: ClosedWorkspaceSection[];
  }>(() => {
    const workspaces = herdrWorkspaces();
    const archives = herdrArchivedChats();
    const q = herdrSearchQuery().trim().toLowerCase();
    const selPaneId = selectedHerdrPaneId();
    const selArchiveId = selectedHerdrArchiveId();

    const archivesByWs = new Map<string, HerdrArchivedChat[]>();
    const orphanMap = new Map<string, ClosedWorkspaceSection>();

    for (const chat of archives) {
      const matchedWsId = matchArchiveToWorkspace(chat, workspaces);
      if (matchedWsId) {
        const arr = archivesByWs.get(matchedWsId) ?? [];
        arr.push(chat);
        archivesByWs.set(matchedWsId, arr);
      } else {
        const folder = chat.folder || chat.cwd || "";
        const name = chat.workspace.trim() || shortFolderName(folder) || "历史工作区";
        const key = `${name.toLowerCase()}::${folder.toLowerCase()}`;
        const existing = orphanMap.get(key);
        if (existing) {
          existing.items.push(chat);
          if (selArchiveId === chat.id) existing.hasSelected = true;
        } else {
          orphanMap.set(key, {
            key,
            name,
            folder,
            items: [chat],
            hasSelected: selArchiveId === chat.id,
          });
        }
      }
    }

    const live: LiveWorkspaceSection[] = [];
    for (const ws of workspaces) {
      const wsMatchesQuery =
        !q ||
        ws.name.toLowerCase().includes(q) ||
        ws.cwd.toLowerCase().includes(q) ||
        (ws.extraDirs ?? []).some((d) => d.toLowerCase().includes(q));

      const liveSessionIds = new Set(
        ws.panes.map((p) => p.session_id).filter((id): id is string => Boolean(id))
      );

      const paneItems: WorkspaceChatItem[] = ws.panes
        .filter((p) => {
          if (!q || wsMatchesQuery) return true;
          const title = paneDisplayTitle(p).toLowerCase();
          return (
            title.includes(q) ||
            p.agent.toLowerCase().includes(q) ||
            (p.session_agent ?? "").toLowerCase().includes(q) ||
            p.cwd.toLowerCase().includes(q)
          );
        })
        .sort((a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0))
        .map((pane) => ({
          kind: "pane" as const,
          key: `pane:${pane.pane_id}`,
          pane,
          time: pane.last_active_at ?? 0,
        }));

      const wsArchives = (archivesByWs.get(ws.workspace_id) ?? [])
        .filter((ch) => !ch.session || !liveSessionIds.has(ch.session))
        .filter((ch) => {
          if (!q || wsMatchesQuery) return true;
          return ch.title.toLowerCase().includes(q) || ch.agent.toLowerCase().includes(q);
        })
        .sort((a, b) => (b.last_active_at || b.archived_at) - (a.last_active_at || a.archived_at))
        .map((chat) => ({
          kind: "archive" as const,
          key: `arch:${chat.id}`,
          chat,
          time: chat.last_active_at || chat.archived_at,
        }));

      const items = [...paneItems, ...wsArchives];
      if (q && !wsMatchesQuery && items.length === 0) continue;

      live.push({
        workspace: ws,
        items,
        hasBlocked: ws.panes.some((p) => p.status === "blocked"),
        hasWorking: ws.panes.some((p) => p.status === "working"),
        hasSelected:
          (!selArchiveId && ws.panes.some((p) => p.pane_id === selPaneId)) ||
          Boolean(selArchiveId && wsArchives.some((a) => a.kind === "archive" && a.chat.id === selArchiveId)),
      });
    }

    const closed: ClosedWorkspaceSection[] = [];
    for (const sec of orphanMap.values()) {
      const wsMatchesQuery = !q || sec.name.toLowerCase().includes(q) || sec.folder.toLowerCase().includes(q);
      const filteredItems = sec.items
        .filter((ch) => !q || wsMatchesQuery || ch.title.toLowerCase().includes(q) || ch.agent.toLowerCase().includes(q))
        .sort((a, b) => (b.last_active_at || b.archived_at) - (a.last_active_at || a.archived_at));
      if (filteredItems.length === 0) continue;
      closed.push({ ...sec, items: filteredItems });
    }
    closed.sort(
      (a, b) =>
        (b.items[0]?.last_active_at || b.items[0]?.archived_at || 0) -
        (a.items[0]?.last_active_at || a.items[0]?.archived_at || 0)
    );

    return { live, closed };
  });

  const visibleItemsFor = (sec: LiveWorkspaceSection): WorkspaceChatItem[] => {
    const showAll = isWorkspaceExpandedMore(sec.workspace.workspace_id) || herdrSearchQuery().trim().length > 0;
    if (showAll || sec.items.length <= DEFAULT_VISIBLE_ITEMS) return sec.items;
    const sliced = sec.items.slice(0, DEFAULT_VISIBLE_ITEMS);
    const selPaneId = selectedHerdrPaneId();
    const selArchId = selectedHerdrArchiveId();
    const selectedItem = sec.items.find((it) =>
      it.kind === "pane" ? !selArchId && it.pane.pane_id === selPaneId : it.chat.id === selArchId
    );
    if (selectedItem && !sliced.some((it) => it.key === selectedItem.key)) {
      return [...sliced.slice(0, DEFAULT_VISIBLE_ITEMS - 1), selectedItem];
    }
    return sliced;
  };

  const hasAnyContent = computed(
    () => herdrWorkspaces().length > 0 || herdrArchivedChats().length > 0
  );

  const hasAnyVisible = computed(
    () => groupedTree().live.length > 0 || groupedTree().closed.length > 0
  );

  return (
    <View testID="herdr-sidebar" class="min-w-0 flex-1 bg-sidebar">
      <SidebarHeader />

      <If when={searchVisible()}>
        <View class="px-3 pb-2 pt-0.5" testID="herdr-search-bar">
          <View class="h-8 flex-row items-center gap-1.5 rounded-full border border-edge bg-card px-2.5">
            <Icon name="search" size={13} color={token("faint-foreground")} />
            <Input
              value={herdrSearchQuery()}
              onChange={({ value }) => herdrSearchQuery.set(value)}
              placeholder="搜索对话或工作区"
              accessibilityLabel="搜索 Herdr 对话"
              testID="herdr-search-input"
              class="h-7 min-w-0 flex-1 text-caption text-foreground placeholder:text-faint-foreground"
            />
            <Pressable
              onPress={() => closeHerdrSearch()}
              accessibilityLabel="关闭搜索"
              testID="herdr-search-close"
              class="size-5 items-center justify-center rounded-full hover:bg-chip"
            >
              <Icon name="close" size={11} color={token("muted-foreground")} />
            </Pressable>
          </View>
        </View>
      </If>

      <Scroll class="flex-1" contentClass="gap-1.5 px-2.5 pb-2 pt-0.5" testID="herdr-workspace-tree">
        <If when={!herdrOnline()}>
          <View
            testID="herdr-offline-card"
            class="mx-0.5 gap-2 rounded-card border border-edge bg-card p-3"
          >
            <View class="flex-row items-center gap-2">
              <View class="size-2 rounded-full bg-offline" />
              <Text class="text-label font-semibold text-foreground">
                {herdrConnected() ? "Herdr 未运行" : "正在连接 Herdr 桥接…"}
              </Text>
            </View>
            <Text class="text-caption text-muted-foreground">
              {herdrOfflineReason() || "启动本机 herdr-core (hc) 后即可在此管理全部编码 Agent 会话。"}
            </Text>
            <View class="flex-row items-center gap-2 pt-0.5">
              <Button
                label={herdrStartingCore() ? "启动中…" : "启动 Herdr"}
                size="sm"
                disabled={herdrStartingCore()}
                onPress={() => void startHerdrCore()}
                testID="herdr-start-core"
              />
              <Button
                label="重试"
                variant="ghost"
                size="sm"
                onPress={() => void refreshHerdr()}
                testID="herdr-retry-connect"
              />
            </View>
          </View>
        </If>

        <If when={herdrOnline() && !hasAnyContent()}>
          <View
            testID="herdr-empty-card"
            class="mx-0.5 gap-2 rounded-card border border-edge bg-card p-3"
          >
            <Text class="text-label font-medium text-foreground">暂无工作区</Text>
            <Text class="text-caption text-muted-foreground">
              点击右上角「+」新增工作区并绑定目录，再在工作区右侧点「+」快速开对话。
            </Text>
            <View class="self-start pt-0.5">
              <Button
                label="新增工作区"
                size="sm"
                onPress={() => openModal("newHerdrSpace")}
                testID="herdr-empty-new-space"
              />
            </View>
          </View>
        </If>

        <If when={herdrOnline() && hasAnyContent()}>
          <Each of={groupedTree().live} key={(s: LiveWorkspaceSection) => s.workspace.workspace_id}>
            {(sec) => {
              const ws = () => sec().workspace;
              const wsId = () => ws().workspace_id;
              const collapsed = () => isLiveWorkspaceCollapsed(wsId(), { searchActive: Boolean(herdrSearchQuery().trim()) });
              const visibleItems = () => visibleItemsFor(sec());
              const hiddenCount = () => Math.max(0, sec().items.length - visibleItems().length);
              const isExpandedAll = () => isWorkspaceExpandedMore(wsId());
              const quickBusy = () => herdrQuickCreatingWorkspaceId() === wsId();
              const menuOpen = () => newChatMenuWsId() === wsId();
              const extraCount = () => ws().extraDirs?.length ?? 0;
              const wsTooltip = () => {
                const parts = [abbreviateHome(ws().cwd)];
                if (extraCount() > 0) {
                  parts.push(`附加目录：${ws().extraDirs!.map((d) => abbreviateHome(d)).join("、")}`);
                }
                return parts.filter(Boolean).join("\n");
              };

              const rowHovered = () => hoveredWsId() === wsId();
              const showRowActions = () => rowHovered() || quickBusy() || menuOpen();

              return (
                <View testID={`herdr-ws-group-${wsId()}`} class="gap-0.5">
                  <View
                    testID={`herdr-ws-row-${wsId()}`}
                    onMouseEnter={() => hoveredWsId.set(wsId())}
                    onMouseLeave={() => {
                      if (hoveredWsId() === wsId()) hoveredWsId.set("");
                    }}
                    onContextMenu={(e) => showWorkspaceMenu(ws(), e.pagePosition)}
                    class={`h-8 flex-row items-center gap-1 rounded-row px-1.5 ${
                      rowHovered() ? "bg-sidebar-accent/70" : ""
                    }`}
                  >
                    <Pressable
                      onPress={() => toggleLiveWorkspaceCollapsed(wsId())}
                      accessibilityLabel={`${collapsed() ? "展开" : "收起"}工作区 ${ws().name}`}
                      tooltip={wsTooltip()}
                      testID={`herdr-ws-toggle-${wsId()}`}
                      class="min-w-0 flex-1 flex-row items-center gap-1.5 py-1"
                    >
                      <Icon name="folder" size={14} color={token("muted-foreground")} strokeWidth={1.7} />
                      <Text
                        class={`min-w-0 shrink line-clamp-1 text-label font-medium ${
                          sec().hasSelected ? "text-foreground" : "text-sidebar-foreground"
                        }`}
                      >
                        {ws().name}
                      </Text>
                      <If when={extraCount() > 0}>
                        <View testID={`herdr-ws-extra-${wsId()}`} class="shrink-0 rounded-full bg-secondary px-1.5 py-[1px]">
                          <Text class="text-[10px] text-muted-foreground">{`+${extraCount()}`}</Text>
                        </View>
                      </If>
                      <Icon
                        name={collapsed() ? "chevronRight" : "chevronDown"}
                        size={11}
                        color={token("faint-foreground")}
                      />
                      <If when={collapsed() && sec().hasBlocked}>
                        <View class="size-1.5 shrink-0 rounded-full bg-feedback-warning" />
                      </If>
                      <If when={collapsed() && !sec().hasBlocked && sec().hasWorking}>
                        <View class="size-1.5 shrink-0 rounded-full bg-online" />
                      </If>
                    </Pressable>

                    <If when={showRowActions()}>
                      <View class="shrink-0 flex-row items-center gap-0.5">
                        <Pressable
                          onPress={() => {
                            hoveredWsId.set("");
                            newChatMenuWsId.set("");
                            openHerdrSpaceManage(wsId());
                          }}
                          accessibilityLabel={`管理工作区 ${ws().name}`}
                          tooltip="管理工作区与目录"
                          testID={`herdr-ws-manage-${wsId()}`}
                          class="size-6 items-center justify-center rounded-control hover:bg-chip active:bg-chip"
                        >
                          <Icon name="settings" size={13} color={token("muted-foreground")} strokeWidth={1.7} />
                        </Pressable>
                        <HerdrNewChatPopoverButton
                          workspace={ws()}
                          open={menuOpen()}
                          busy={quickBusy()}
                          onOpenChange={(next) => {
                            if (next) newChatMenuWsId.set(wsId());
                            else if (newChatMenuWsId() === wsId()) newChatMenuWsId.set("");
                          }}
                          onContextMenu={(at) => showWorkspaceMenu(ws(), at)}
                        />
                      </View>
                    </If>
                  </View>

                  <If when={!collapsed()}>
                    <View class="gap-0.5 pl-4">
                      <Each of={visibleItems()} key={(item: WorkspaceChatItem) => item.key}>
                        {(item) => (
                          <If
                            when={item().kind === "pane"}
                            else={<HerdrArchivedRow chat={(item() as Extract<WorkspaceChatItem, { kind: "archive" }>).chat} />}
                          >
                            <HerdrConversationRow pane={(item() as Extract<WorkspaceChatItem, { kind: "pane" }>).pane} />
                          </If>
                        )}
                      </Each>

                      <If when={sec().items.length === 0}>
                        <Text class="px-2 py-1 text-caption text-faint-foreground">
                          暂无对话，点右侧 + 开始
                        </Text>
                      </If>

                      <If when={!herdrSearchQuery().trim() && (hiddenCount() > 0 || (isExpandedAll() && sec().items.length > DEFAULT_VISIBLE_ITEMS))}>
                        <Pressable
                          onPress={() => toggleWorkspaceExpandedMore(wsId())}
                          accessibilityLabel={isExpandedAll() ? "收起更多对话" : `展开其余 ${hiddenCount()} 条对话`}
                          testID={`herdr-ws-more-${wsId()}`}
                          class="self-start rounded-control px-2 py-1 hover:bg-sidebar-accent/50"
                        >
                          <Text class="text-caption text-faint-foreground">
                            {isExpandedAll() ? "收起" : `展开其余 ${hiddenCount()} 条`}
                          </Text>
                        </Pressable>
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>

          <If when={groupedTree().closed.length > 0}>
            <View class="gap-1 pt-2">
              <Each of={groupedTree().closed} key={(c: ClosedWorkspaceSection) => c.key}>
                {(sec) => {
                  const open = () =>
                    isClosedWorkspaceOpen(sec().key, {
                      searchActive: Boolean(herdrSearchQuery().trim()),
                      hasSelected: sec().hasSelected,
                    });
                  return (
                    <View testID={`herdr-closed-ws-${sec().key}`} class="gap-0.5">
                      <Pressable
                        onPress={() => toggleClosedWorkspaceOpen(sec().key, { hasSelected: sec().hasSelected })}
                        accessibilityLabel={`${open() ? "收起" : "展开"}历史工作区 ${sec().name}`}
                        tooltip={sec().folder ? `历史工作区 · ${abbreviateHome(sec().folder)}` : `历史工作区 · ${sec().name}`}
                        class="h-8 flex-row items-center gap-1.5 rounded-row px-1.5 hover:bg-sidebar-accent/50"
                      >
                        <Icon name="archive" size={13} color={token("faint-foreground")} />
                        <Text class="min-w-0 shrink line-clamp-1 text-label text-muted-foreground">
                          {sec().name}
                        </Text>
                        <Text class="shrink-0 text-[11px] text-faint-foreground">
                          {String(sec().items.length)}
                        </Text>
                        <Icon
                          name={open() ? "chevronDown" : "chevronRight"}
                          size={11}
                          color={token("faint-foreground")}
                        />
                      </Pressable>
                      <If when={open()}>
                        <View class="gap-0.5 pl-4">
                          <Each of={sec().items} key={(ch: HerdrArchivedChat) => ch.id}>
                            {(ch) => <HerdrArchivedRow chat={ch()} />}
                          </Each>
                        </View>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={herdrSearchQuery().trim().length > 0 && !hasAnyVisible()}>
            <Text class="px-2 py-6 text-center text-caption text-faint-foreground">
              没有匹配「{herdrSearchQuery().trim()}」的对话或工作区
            </Text>
          </If>
        </If>
      </Scroll>

      <View class="px-4 py-3">
        <Pressable
          onPress={() => openModal("settings")}
          accessibilityLabel={`账户 ${accountName()}，打开设置`}
          tooltip="打开设置"
          testID="sidebar-account"
          class="flex-row items-center gap-2.5 rounded-row px-1.5 py-1.5 hover:bg-sidebar-accent/70 active:bg-sidebar-accent"
        >
          <UserAvatar name={accountName()} />
          <Text class="min-w-0 flex-1 line-clamp-1 text-label font-semibold text-foreground">
            {accountName()}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
