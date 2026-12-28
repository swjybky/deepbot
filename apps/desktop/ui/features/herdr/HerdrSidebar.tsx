import { cleanup, computed, effect, Scroll, signal, Text, token, View, type Point } from "nsh";
import { Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { Button, Icon, Pressable, UserAvatar } from "../../components";
import {
  archiveHerdrPane,
  askHerdrFixPrCi,
  closeHerdrPane,
  closeHerdrSearch,
  fetchInstalledAgents,
  forgetArchivedHerdrChat,
  herdrAllPanes,
  herdrArchivedChats,
  herdrComposerDrafts,
  herdrConnected,
  herdrContentSearchExecutedQuery,
  herdrContentSearchHits,
  herdrContentSearching,
  herdrLanded,
  herdrMutes,
  herdrOfflineReason,
  herdrOnline,
  herdrPaneLastSeen,
  herdrPins,
  herdrPrs,
  herdrQuickCreatingWorkspaceId,
  herdrSearchOpen,
  herdrSearchQuery,
  herdrSidebarMode,
  herdrStartingCore,
  herdrUnreadOnly,
  herdrWorkspaces,
  interruptHerdrPane,
  isHerdrPaneMuted,
  isHerdrPanePinned,
  isHerdrWorkspaceMuted,
  isHerdrWorkspacePinned,
  markAllHerdrRead,
  matchArchiveToWorkspace,
  openHerdrDeletePaneDialog,
  openHerdrPrMergeDialog,
  openHerdrRenamePaneDialog,
  openHerdrRewindDialog,
  paneDisplayTitle,
  refreshHerdr,
  reopenArchivedHerdrChat,
  restartHerdrAgent,
  searchHerdrContent,
  selectHerdrArchive,
  selectedHerdrArchiveId,
  selectedHerdrPaneId,
  selectHerdrPane,
  setHerdrSidebarMode,
  startHerdrCore,
  switchHerdrViewMode,
  toggleHerdrPaneMute,
  toggleHerdrPanePin,
  toggleHerdrWorkspaceMute,
  toggleHerdrWorkspacePin,
  type HerdrArchivedChat,
  type HerdrContentSearchHit,
  type HerdrLandedInfo,
  type HerdrPaneInfo,
  type HerdrPRInfo,
  type HerdrWorkspaceGroup,
} from "../../state/herdr";
import { openExternal, runtime } from "../../state/runtime";
import { openHerdrSpaceManage, openModal, openNewHerdrAgent } from "../../state/ui";
import { SidebarHeader } from "../sidebar/SidebarHeader";
import { HerdrAgentIcon } from "./HerdrAgentIcon";
import { HerdrNewChatMenu } from "./HerdrNewChatMenu";
import {
  abbreviateHome,
  agentDisplayName,
  agentVisual,
  classifyHerdrAttentionBucket,
  describeHerdrLanded,
  describeHerdrPr,
  effectivePaneAgent,
  formatSidebarTime,
  HERDR_ATTENTION_BUCKET_LABELS,
  HERDR_ATTENTION_BUCKET_ORDER,
  isHerdrPaneUnread,
  matchesSearchTerms,
  paneCanRestart,
  paneHasChat,
  paneOpensAsChat,
  shortFolderName,
  type HerdrAttentionBucketId,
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

function showPrMenu(pane: HerdrPaneInfo, pr: HerdrPRInfo, at?: Point) {
  const meta = describeHerdrPr(pr);
  const items: MenuItem[] = [
    {
      label: `打开 PR #${pr.number}`,
      onSelect: () => void openExternal(pr.url),
    },
  ];
  if (meta.canFixCi) {
    items.push({
      label: `修复 PR #${pr.number} CI`,
      onSelect: () => void askHerdrFixPrCi(pane.pane_id, pr),
    });
  }
  if (meta.canMerge) {
    items.push({
      label: `合并 PR #${pr.number}…`,
      onSelect: () => openHerdrPrMergeDialog(pane, pr),
    });
  }
  void Menu.popup(items, at);
}

function prBadgeClass(pr: HerdrPRInfo): string {
  const tone = describeHerdrPr(pr).tone;
  switch (tone) {
    case "merged":
      return "bg-secondary text-muted-foreground";
    case "closed":
      return "bg-secondary/70 text-faint-foreground";
    case "failed":
      return "bg-feedback-error/15 text-feedback-error";
    case "pending":
      return "bg-feedback-warning/15 text-feedback-warning";
    case "draft":
      return "bg-secondary text-muted-foreground";
    default:
      return "bg-online/15 text-feedback-success";
  }
}

function landedBadgeClass(info: HerdrLandedInfo): string {
  switch (info.state) {
    case "dirty":
      return "bg-feedback-warning/15 text-feedback-warning";
    case "ahead":
      return "bg-feedback-info/15 text-feedback-info";
    default:
      return "bg-online/15 text-feedback-success";
  }
}

function showPaneMenu(pane: HerdrPaneInfo, at: Point) {
  const pinned = isHerdrPanePinned(pane, herdrPins());
  const muted = isHerdrPaneMuted(pane, herdrMutes());
  const pr = herdrPrs()[pane.pane_id];
  const items: MenuItem[] = [
    {
      label: "重命名对话…",
      onSelect: () => openHerdrRenamePaneDialog(pane),
    },
    {
      label: pinned ? "取消置顶" : "置顶对话",
      onSelect: () => void toggleHerdrPanePin(pane),
    },
    {
      label: muted ? "恢复通知" : "静音通知",
      onSelect: () => void toggleHerdrPaneMute(pane),
    },
    { type: "separator" },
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
  if (paneOpensAsChat(pane)) {
    items.push({
      label: "回退检查点…",
      onSelect: () => {
        selectHerdrPane(pane.pane_id);
        openHerdrRewindDialog(pane.pane_id);
      },
    });
  }
  if (pr) {
    const meta = describeHerdrPr(pr);
    items.push({ type: "separator" });
    items.push({
      label: `打开 PR #${pr.number}`,
      onSelect: () => void openExternal(pr.url),
    });
    if (meta.canFixCi) {
      items.push({
        label: `修复 PR #${pr.number} CI`,
        onSelect: () => void askHerdrFixPrCi(pane.pane_id, pr),
      });
    }
    if (meta.canMerge) {
      items.push({
        label: `合并 PR #${pr.number}…`,
        onSelect: () => openHerdrPrMergeDialog(pane, pr),
      });
    }
  }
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
  items.push({ type: "separator" });
  items.push({
    label: "关闭会话",
    onSelect: () => void closeHerdrPane(pane.pane_id),
  });
  items.push({
    label: "删除会话…",
    onSelect: () => openHerdrDeletePaneDialog(pane),
  });
  void Menu.popup(items, at);
}

function showArchiveMenu(chat: HerdrArchivedChat, at: Point) {
  void Menu.popup(
    [
      {
        label: "预览历史对话",
        onSelect: () => selectHerdrArchive(chat.id),
      },
      {
        label: "恢复并继续对话",
        onSelect: () => void reopenArchivedHerdrChat(chat.id),
      },
      { type: "separator" },
      {
        label: "从历史列表移除",
        onSelect: () => void forgetArchivedHerdrChat(chat.id),
      },
    ],
    at
  );
}

function HerdrConversationRow(props: { pane: HerdrPaneInfo; showWorkspaceHint?: boolean; testIDPrefix?: string }) {
  const pane = () => props.pane;
  const active = () => !selectedHerdrArchiveId() && selectedHerdrPaneId() === pane().pane_id;
  const pinned = () => isHerdrPanePinned(pane(), herdrPins());
  const muted = () => isHerdrPaneMuted(pane(), herdrMutes());
  const pr = () => herdrPrs()[pane().pane_id];
  const landed = () => herdrLanded()[pane().pane_id];
  const hasDraft = () => Boolean((herdrComposerDrafts()[pane().pane_id] ?? "").trim());
  const unread = () => isHerdrPaneUnread(pane(), herdrPaneLastSeen(), selectedHerdrPaneId());
  const agent = () => effectivePaneAgent(pane());
  const vis = () => agentVisual(agent());
  const title = () => paneDisplayTitle(pane());
  const shortTime = () => formatSidebarTime(pane().last_active_at);
  const needsAttention = () => pane().status === "blocked" || Boolean(pane().disconnected) || Boolean(pane().usage_limit);
  const tip = () => {
    const parts = [title()];
    if (pinned()) parts.push("已置顶");
    if (muted()) parts.push("已静音");
    if (hasDraft()) parts.push("有未发送草稿");
    if (props.showWorkspaceHint && pane().workspace_name) parts.push(pane().workspace_name);
    if (agent()) parts.push(vis().label);
    if (pr()) {
      const meta = describeHerdrPr(pr()!);
      parts.push(`PR #${pr()!.number} (${meta.stateLabel} · ${meta.checksLabel})`);
    }
    if (landed()) {
      parts.push(describeHerdrLanded(landed()!).tooltip);
    }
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
        testID={`${props.testIDPrefix ?? "herdr-pane-row"}-${pane().pane_id}`}
        class={`h-8 flex-row items-center gap-1.5 rounded-row px-2 ${
          active()
            ? "bg-sidebar-accent"
            : "hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
        }`}
      >
        <View
          testID={`${props.testIDPrefix ?? "herdr-pane-row"}-icon-${pane().pane_id}`}
          class={`shrink-0 ${active() || unread() ? "opacity-100" : "opacity-75"}`}
        >
          <HerdrAgentIcon agent={agent()} size={13} />
        </View>
        <If when={pinned()}>
          <View testID={`herdr-pane-pin-badge-${pane().pane_id}`} class="shrink-0">
            <Icon name="star" size={10} color={token("feedback-warning")} strokeWidth={1.9} />
          </View>
        </If>
        <Text
          class={`min-w-0 flex-1 line-clamp-1 text-label ${
            unread()
              ? "font-semibold text-foreground"
              : active()
                ? "font-medium text-foreground"
                : "text-sidebar-foreground"
          }`}
        >
          {title()}
        </Text>
        <If when={hasDraft()}>
          <View
            testID={`herdr-pane-draft-${pane().pane_id}`}
            class="shrink-0 rounded-full bg-secondary px-1.5 py-[1px]"
          >
            <Text class="text-[10px] text-muted-foreground">草稿</Text>
          </View>
        </If>
        <If when={muted()}>
          <View testID={`herdr-pane-muted-${pane().pane_id}`} class="shrink-0">
            <Icon name="bellOff" size={11} color={token("faint-foreground")} strokeWidth={1.7} />
          </View>
        </If>
        <If when={Boolean(props.showWorkspaceHint && pane().workspace_name)}>
          <Text class="max-w-[68px] shrink-0 line-clamp-1 text-[10.5px] text-faint-foreground">
            {pane().workspace_name}
          </Text>
        </If>
        <If when={Boolean(landed())}>
          <View
            tooltip={describeHerdrLanded(landed()!).tooltip}
            testID={`herdr-pane-landed-${pane().pane_id}`}
            class={`shrink-0 rounded-full px-1.5 py-[1px] ${landedBadgeClass(landed()!)}`}
          >
            <Text class="text-[10px] font-medium">{describeHerdrLanded(landed()!).badgeText}</Text>
          </View>
        </If>
        <If when={Boolean(pr())}>
          <Pressable
            onPress={() => showPrMenu(pane(), pr()!)}
            accessibilityLabel={`PR #${pr()!.number}`}
            tooltip={`PR #${pr()!.number}: ${pr()!.title || pr()!.branch}`}
            testID={`herdr-pane-pr-${pane().pane_id}`}
            class={`shrink-0 rounded-full px-1.5 py-[1px] ${prBadgeClass(pr()!)}`}
          >
            <Text class="text-[10px] font-medium">{`#${pr()!.number}`}</Text>
          </Pressable>
        </If>
        <If when={needsAttention()}>
          <View class="shrink-0 flex-row items-center gap-1">
            <View class="size-1.5 rounded-full bg-feedback-warning" />
            <Text class="text-[11px] font-medium text-feedback-warning">
              {pane().disconnected ? "已断连" : pane().usage_limit ? "限额" : "待处理"}
            </Text>
          </View>
        </If>
        <If when={!needsAttention() && pane().status === "working"}>
          <View class="shrink-0 flex-row items-center gap-1">
            <View class="size-1.5 rounded-full bg-online" />
            <Text class="text-[11px] font-medium text-feedback-success">运行中</Text>
          </View>
        </If>
        <If when={!needsAttention() && pane().status === "done" && unread()}>
          <View testID={`herdr-pane-unread-dot-${pane().pane_id}`} class="size-2 shrink-0 rounded-full bg-online" />
        </If>
        <If when={!needsAttention() && pane().status !== "working" && !(pane().status === "done" && unread()) && !!shortTime() && !pr() && !landed()}>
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
    <View onContextMenu={(e) => showArchiveMenu(chat(), e.pagePosition)}>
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
    </View>
  );
}

function HerdrNewChatPopoverButton(props: {
  workspace: HerdrWorkspaceGroup;
  open: boolean;
  busy: boolean;
  onOpenChange: (next: boolean) => void;
  onContextMenu: (at: Point) => void;
}) {
  const ws = () => props.workspace;
  const wsId = () => ws().workspace_id;

  return (
    <HerdrNewChatMenu
      mode="workspace"
      workspace={ws()}
      open={props.open}
      busy={props.busy}
      onOpenChange={props.onOpenChange}
      placement="right"
      align="start"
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
    />
  );
}

/** Left sidebar shown when the top oval tab is switched to Herdr: Workspace -> Conversations tree. */
export function HerdrSidebar() {
  const hoveredWsId = signal("");
  const newChatMenuWsId = signal("");
  const accountName = () => runtime().account?.email?.split("@", 1)[0] || "deepbot";

  const showWorkspaceMenu = (ws: HerdrWorkspaceGroup, at: Point) => {
    const pinned = isHerdrWorkspacePinned(ws.workspace_id, herdrPins());
    const muted = isHerdrWorkspaceMuted(ws.workspace_id, herdrMutes());
    void Menu.popup(
      [
        {
          label: pinned ? "取消置顶工作区" : "置顶工作区",
          onSelect: () => void toggleHerdrWorkspacePin(ws.workspace_id),
        },
        {
          label: muted ? "恢复工作区通知" : "静音工作区通知",
          onSelect: () => void toggleHerdrWorkspaceMute(ws.workspace_id),
        },
        { type: "separator" },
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
  const trimmedSearch = computed(() => herdrSearchQuery().trim());

  effect(() => {
    const q = trimmedSearch();
    if (q.length < 2) {
      void searchHerdrContent("");
      return;
    }
    const timer = setTimeout(() => {
      void searchHerdrContent(q);
    }, 220);
    cleanup(() => clearTimeout(timer));
  });

  const pinnedPanes = computed<HerdrPaneInfo[]>(() => {
    const pins = herdrPins();
    const all = herdrAllPanes();
    const pinnedList = all.filter((p) => isHerdrPanePinned(p, pins));
    const order = (p: HerdrPaneInfo) => {
      const ti = p.tab_id ? pins.tabs.indexOf(p.tab_id) : -1;
      if (ti >= 0) return ti;
      const pi = pins.tabs.indexOf(p.pane_id);
      return pi >= 0 ? pi : 9999;
    };
    return pinnedList.sort((a, b) => {
      const diff = order(a) - order(b);
      if (diff !== 0) return diff;
      return (b.last_active_at ?? 0) - (a.last_active_at ?? 0);
    });
  });

  const resolvedContentHits = computed<{ hit: HerdrContentSearchHit; pane: HerdrPaneInfo }[]>(() => {
    const all = herdrAllPanes();
    const byId = new Map(all.map((p) => [p.pane_id, p]));
    const out: { hit: HerdrContentSearchHit; pane: HerdrPaneInfo }[] = [];
    for (const hit of herdrContentSearchHits()) {
      const pane = byId.get(hit.pane);
      if (pane) out.push({ hit, pane });
    }
    return out;
  });

  const unreadCount = computed(() => {
    const lastSeen = herdrPaneLastSeen();
    const selId = selectedHerdrPaneId();
    return herdrAllPanes().filter((p) => isHerdrPaneUnread(p, lastSeen, selId)).length;
  });

  const attentionBuckets = computed<{ id: HerdrAttentionBucketId; label: string; panes: HerdrPaneInfo[] }[]>(() => {
    const q = trimmedSearch();
    const onlyUnread = herdrUnreadOnly();
    const lastSeen = herdrPaneLastSeen();
    const selId = selectedHerdrPaneId();
    const byBucket = new Map<HerdrAttentionBucketId, HerdrPaneInfo[]>();

    for (const p of herdrAllPanes()) {
      if (onlyUnread && !isHerdrPaneUnread(p, lastSeen, selId)) continue;
      if (q) {
        const hay = [paneDisplayTitle(p), p.workspace_name, p.agent, p.session_agent ?? "", p.cwd].join(" ");
        if (!matchesSearchTerms(hay, q)) continue;
      }
      const bucket = classifyHerdrAttentionBucket(p);
      const list = byBucket.get(bucket) ?? [];
      list.push(p);
      byBucket.set(bucket, list);
    }

    const out: { id: HerdrAttentionBucketId; label: string; panes: HerdrPaneInfo[] }[] = [];
    for (const id of HERDR_ATTENTION_BUCKET_ORDER) {
      const panes = byBucket.get(id);
      if (!panes || panes.length === 0) continue;
      panes.sort((a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0));
      out.push({ id, label: HERDR_ATTENTION_BUCKET_LABELS[id], panes });
    }
    return out;
  });

  const groupedTree = computed<{
    live: LiveWorkspaceSection[];
    closed: ClosedWorkspaceSection[];
  }>(() => {
    const workspaces = herdrWorkspaces();
    const pins = herdrPins();
    const archives = herdrArchivedChats();
    const q = trimmedSearch();
    const onlyUnread = herdrUnreadOnly();
    const lastSeen = herdrPaneLastSeen();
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
      const wsSearchText = [ws.name, ws.cwd, ...(ws.extraDirs ?? [])].join(" ");
      const wsMatchesQuery = !q || matchesSearchTerms(wsSearchText, q);

      const liveSessionIds = new Set(
        ws.panes.map((p) => p.session_id).filter((id): id is string => Boolean(id))
      );

      const paneItems: WorkspaceChatItem[] = ws.panes
        .filter((p) => {
          if (onlyUnread && !isHerdrPaneUnread(p, lastSeen, selPaneId)) return false;
          if (!q || wsMatchesQuery) return true;
          const haystack = [paneDisplayTitle(p), p.agent, p.session_agent ?? "", p.cwd].join(" ");
          return matchesSearchTerms(haystack, q);
        })
        .sort((a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0))
        .map((pane) => ({
          kind: "pane" as const,
          key: `pane:${pane.pane_id}`,
          pane,
          time: pane.last_active_at ?? 0,
        }));

      const wsArchives = onlyUnread
        ? []
        : (archivesByWs.get(ws.workspace_id) ?? [])
        .filter((ch) => !ch.session || !liveSessionIds.has(ch.session))
        .filter((ch) => {
          if (!q || wsMatchesQuery) return true;
          return matchesSearchTerms(`${ch.title} ${ch.agent}`, q);
        })
        .sort((a, b) => (b.last_active_at || b.archived_at) - (a.last_active_at || a.archived_at))
        .map((chat) => ({
          kind: "archive" as const,
          key: `arch:${chat.id}`,
          chat,
          time: chat.last_active_at || chat.archived_at,
        }));

      const items = [...paneItems, ...wsArchives];
      if ((onlyUnread || (q && !wsMatchesQuery)) && items.length === 0) continue;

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

    live.sort((a, b) => {
      const pa = pins.workspaces.indexOf(a.workspace.workspace_id);
      const pb = pins.workspaces.indexOf(b.workspace.workspace_id);
      const aPinned = pa >= 0;
      const bPinned = pb >= 0;
      if (aPinned && bPinned) return pa - pb;
      if (aPinned) return -1;
      if (bPinned) return 1;
      return 0;
    });

    const closed: ClosedWorkspaceSection[] = [];
    if (!onlyUnread) {
      for (const sec of orphanMap.values()) {
        const wsMatchesQuery = !q || matchesSearchTerms(`${sec.name} ${sec.folder}`, q);
        const filteredItems = sec.items
          .filter((ch) => !q || wsMatchesQuery || matchesSearchTerms(`${ch.title} ${ch.agent}`, q))
          .sort((a, b) => (b.last_active_at || b.archived_at) - (a.last_active_at || a.archived_at));
        if (filteredItems.length === 0) continue;
        closed.push({ ...sec, items: filteredItems });
      }
      closed.sort(
        (a, b) =>
          (b.items[0]?.last_active_at || b.items[0]?.archived_at || 0) -
          (a.items[0]?.last_active_at || a.items[0]?.archived_at || 0)
      );
    }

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

  const hasAnyVisible = computed(() =>
    herdrSidebarMode() === "attention"
      ? attentionBuckets().length > 0 || resolvedContentHits().length > 0
      : groupedTree().live.length > 0 || groupedTree().closed.length > 0 || resolvedContentHits().length > 0
  );

  return (
    <View testID="herdr-sidebar" class="min-w-0 flex-1 bg-sidebar">
      <SidebarHeader />

      <If when={herdrOnline() && hasAnyContent()}>
        <View
          testID="herdr-sidebar-controls"
          class="flex-row items-center justify-between gap-1.5 px-3 pb-1.5"
        >
          <View class="h-7 flex-row items-center rounded-full border border-edge bg-secondary/70 p-[2px]">
            <Pressable
              selected={herdrSidebarMode() === "workspaces"}
              onPress={() => setHerdrSidebarMode("workspaces")}
              accessibilityLabel="按工作区视图"
              testID="herdr-sidebar-mode-workspaces"
              class={`h-[22px] justify-center rounded-full px-2.5 ${
                herdrSidebarMode() === "workspaces" ? "bg-card shadow-float" : "hover:bg-card/50"
              }`}
            >
              <Text
                class={`text-[11px] ${
                  herdrSidebarMode() === "workspaces"
                    ? "font-semibold text-foreground"
                    : "text-muted-foreground"
                }`}
              >
                工作区
              </Text>
            </Pressable>
            <Pressable
              selected={herdrSidebarMode() === "attention"}
              onPress={() => setHerdrSidebarMode("attention")}
              accessibilityLabel="按注意力视图"
              testID="herdr-sidebar-mode-attention"
              class={`h-[22px] justify-center rounded-full px-2.5 ${
                herdrSidebarMode() === "attention" ? "bg-card shadow-float" : "hover:bg-card/50"
              }`}
            >
              <Text
                class={`text-[11px] ${
                  herdrSidebarMode() === "attention"
                    ? "font-semibold text-foreground"
                    : "text-muted-foreground"
                }`}
              >
                注意力
              </Text>
            </Pressable>
          </View>

          <View class="flex-row items-center gap-1">
            <Pressable
              selected={herdrUnreadOnly()}
              onPress={() => herdrUnreadOnly.set(!herdrUnreadOnly())}
              accessibilityLabel="仅看未读会话"
              tooltip={herdrUnreadOnly() ? "显示全部会话" : "仅看未读/待处理会话"}
              testID="herdr-sidebar-unread-toggle"
              class={`h-7 flex-row items-center gap-1 rounded-full border px-2 ${
                herdrUnreadOnly()
                  ? "border-accent bg-sidebar-accent"
                  : "border-edge bg-card hover:bg-secondary"
              }`}
            >
              <Text
                class={`text-[11px] ${
                  herdrUnreadOnly() ? "font-semibold text-foreground" : "text-muted-foreground"
                }`}
              >
                未读
              </Text>
              <If when={unreadCount() > 0}>
                <View class="rounded-full bg-online/20 px-1 py-[0.5px]">
                  <Text class="text-[10px] font-semibold text-feedback-success">
                    {String(unreadCount())}
                  </Text>
                </View>
              </If>
            </Pressable>

            <If when={unreadCount() > 0}>
              <Pressable
                onPress={() => markAllHerdrRead()}
                accessibilityLabel="全部标为已读"
                tooltip="全部标为已读"
                testID="herdr-sidebar-mark-all-read"
                class="size-7 items-center justify-center rounded-full hover:bg-secondary"
              >
                <Icon name="check" size={12} color={token("muted-foreground")} strokeWidth={2} />
              </Pressable>
            </If>
          </View>
        </View>
      </If>

      <If when={searchVisible()}>
        <View class="px-3 pb-2 pt-0.5" testID="herdr-search-bar">
          <View class="h-8 flex-row items-center gap-1.5 rounded-full border border-edge bg-card px-2.5">
            <Icon name="search" size={13} color={token("faint-foreground")} />
            <Input
              value={herdrSearchQuery()}
              onChange={({ value }) => herdrSearchQuery.set(value)}
              placeholder="搜索对话、工作区或消息内容"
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
          <If when={!trimmedSearch() && pinnedPanes().length > 0}>
            <View testID="herdr-pinned-section" class="gap-0.5 pb-1.5">
              <View class="flex-row items-center gap-1.5 px-2 py-1">
                <Icon name="star" size={11} color={token("feedback-warning")} strokeWidth={1.9} />
                <Text class="text-[11px] font-medium text-muted-foreground">已置顶</Text>
              </View>
              <Each of={pinnedPanes()} key={(p: HerdrPaneInfo) => p.pane_id}>
                {(p) => (
                  <HerdrConversationRow
                    pane={p()}
                    showWorkspaceHint
                    testIDPrefix="herdr-pinned-row"
                  />
                )}
              </Each>
            </View>
          </If>

          <If when={trimmedSearch().length >= 2 && (herdrContentSearching() || resolvedContentHits().length > 0)}>
            <View testID="herdr-search-content-section" class="gap-1 pb-2">
              <View class="flex-row items-center justify-between px-2 py-1">
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {herdrContentSearching() ? "正在搜索消息内容…" : `消息内容匹配 (${resolvedContentHits().length})`}
                </Text>
              </View>
              <Each of={resolvedContentHits()} key={(entry) => entry.hit.pane}>
                {(entry) => {
                  const pane = () => entry().pane;
                  const hit = () => entry().hit;
                  const active = () => !selectedHerdrArchiveId() && selectedHerdrPaneId() === pane().pane_id;
                  return (
                    <Pressable
                      selected={active()}
                      onPress={() => {
                        selectHerdrPane(pane().pane_id);
                        switchHerdrViewMode("chat");
                      }}
                      testID={`herdr-search-hit-${hit().pane}`}
                      class={`gap-0.5 rounded-row px-2 py-1.5 ${
                        active()
                          ? "bg-sidebar-accent"
                          : "hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
                      }`}
                    >
                      <View class="flex-row items-center gap-1.5">
                        <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-medium text-foreground">
                          {paneDisplayTitle(pane())}
                        </Text>
                        <If when={Boolean(pane().workspace_name)}>
                          <Text class="shrink-0 text-[10.5px] text-faint-foreground">
                            {pane().workspace_name}
                          </Text>
                        </If>
                      </View>
                      <Text class="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                        {hit().snippet}
                      </Text>
                    </Pressable>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={herdrSidebarMode() === "attention"}>
            <View testID="herdr-attention-list" class="gap-2">
              <Each of={attentionBuckets()} key={(b) => b.id}>
                {(bucket) => (
                  <View testID={`herdr-attention-bucket-${bucket().id}`} class="gap-0.5">
                    <View class="flex-row items-center justify-between px-2 py-1">
                      <Text
                        class={`text-[11px] font-medium ${
                          bucket().id === "needs_you"
                            ? "text-feedback-warning"
                            : bucket().id === "working"
                              ? "text-feedback-success"
                              : "text-muted-foreground"
                        }`}
                      >
                        {bucket().label}
                      </Text>
                      <Text class="text-[10.5px] text-faint-foreground">
                        {String(bucket().panes.length)}
                      </Text>
                    </View>
                    <View class={bucket().id === "working" ? "gap-0.5 opacity-80" : "gap-0.5"}>
                      <Each of={bucket().panes} key={(p: HerdrPaneInfo) => p.pane_id}>
                        {(p) => (
                          <HerdrConversationRow
                            pane={p()}
                            showWorkspaceHint
                            testIDPrefix="herdr-attn-row"
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                )}
              </Each>
              <If when={attentionBuckets().length === 0 && herdrUnreadOnly() && !trimmedSearch()}>
                <Text class="px-2 py-6 text-center text-caption text-faint-foreground">
                  暂无未读或待处理会话
                </Text>
              </If>
            </View>
          </If>

          <If when={herdrSidebarMode() === "workspaces"}>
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
                      <If when={isHerdrWorkspacePinned(wsId(), herdrPins())}>
                        <View testID={`herdr-ws-pin-badge-${wsId()}`} class="shrink-0">
                          <Icon name="star" size={11} color={token("feedback-warning")} strokeWidth={1.9} />
                        </View>
                      </If>
                      <Text
                        class={`min-w-0 shrink line-clamp-1 text-label font-medium ${
                          sec().hasSelected ? "text-foreground" : "text-sidebar-foreground"
                        }`}
                      >
                        {ws().name}
                      </Text>
                      <If when={isHerdrWorkspaceMuted(wsId(), herdrMutes())}>
                        <View testID={`herdr-ws-muted-${wsId()}`} class="shrink-0">
                          <Icon name="bellOff" size={11} color={token("faint-foreground")} strokeWidth={1.7} />
                        </View>
                      </If>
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
          </If>

          <If when={herdrSidebarMode() === "workspaces" && herdrUnreadOnly() && !trimmedSearch() && groupedTree().live.length === 0}>
            <Text class="px-2 py-6 text-center text-caption text-faint-foreground">
              暂无未读或待处理会话
            </Text>
          </If>

          <If when={trimmedSearch().length > 0 && !herdrContentSearching() && !hasAnyVisible() && (trimmedSearch().length < 2 || herdrContentSearchExecutedQuery() === trimmedSearch())}>
            <Text class="px-2 py-6 text-center text-caption text-faint-foreground">
              没有匹配「{trimmedSearch()}」的对话、工作区或消息内容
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
