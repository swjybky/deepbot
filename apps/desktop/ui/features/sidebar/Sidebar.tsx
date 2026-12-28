import { Animated, AnimatedValue, cleanup, Clipboard, computed, effect, reduceMotion, Scroll, signal, Text, token, View, type Point, type ViewRef, type GestureResponderEvent, type Accessor, type JSX } from "nsh";
import { DragPreview, DragSource } from "../../components/DragSource";
import { AlertDialog, Tooltip } from "nsh/base";
import { Menu, titleBar } from "nsh/desktop";
import { avatarHover, BotAvatar, computeFlip, configureSectionLayout, Icon, IconButton, measureRect, MOTION_MS, MOVE_EASE, Pressable, UnreadBadge, UserAvatar, type ScreenRect } from "../../components";
import { ShareMarker } from "../../components/ShareMarker";
import { botAvatarMood, bots, currentBotId, deleteBot, hiddenBots, lastLine, otherBots, pinnedBots, setBotHidden, setBotPinned, setBotSupervisor, supervisorOfBot, teams } from "../../state/bots";
import { petAvailability, resumeDesktopPet } from "../../state/desktop-pet";
import { notify } from "../../state/feedback";
import { clearFocusDnd, isBotNotificationMuted, preferences, setBotNotificationMuted } from "../../state/preferences";
import { isUnread, markRead, markUnread, unreadCount } from "../../state/unread";
import { requestShare, runtime, type BotTeam } from "../../state/runtime";
import { canShareBot, sharedBotLabel, shareErrorMessage } from "../../state/sharing";
import { openBot, openBotConfigurationPanel, openModal, openShareBot, openSupervisorMembers, openTeamManagement, renamingBotId, setSidebarMode, sidebarMode, duringNativeModal } from "../../state/ui";
import type { Bot } from "../../state/types";
import { createWorkOverview, WorkOverviewButton } from "./WorkOverview";

const sidebarBotNodes = new Map<string, ViewRef>();
const pendingBotFlips = new Map<string, ScreenRect>();

async function captureSidebarFlips(ids?: readonly string[]) {
  if (reduceMotion()) return;
  const entries = ids
    ? ids.map(id => [id, sidebarBotNodes.get(id)] as const).filter((pair): pair is readonly [string, ViewRef] => !!pair[1])
    : [...sidebarBotNodes.entries()];
  const measured = await Promise.all(entries.map(async ([id, ref]) => [id, await measureRect(ref)] as const));
  for (const [id, rect] of measured) {
    if (rect) pendingBotFlips.set(id, rect);
  }
}

function FlipBotSlot(props: { botId: string; children: JSX.Element }) {
  const tx = new AnimatedValue(0);
  const ty = new AnimatedValue(0);
  const scale = new AnimatedValue(1);
  let nodeRef: ViewRef | undefined;
  let frame = 0;

  effect(() => {
    const id = props.botId;
    const origin = pendingBotFlips.get(id);
    if (!origin) return;
    pendingBotFlips.delete(id);
    if (reduceMotion()) return;
    let active = true;
    frame = requestAnimationFrame(() => {
      frame = 0;
      void measureRect(nodeRef).then((dest) => {
        if (!active || !dest) return;
        const flip = computeFlip(origin, dest);
        if (Math.hypot(flip.dx, flip.dy) < 2 && Math.abs(flip.uniformScale - 1) < 0.02) return;
        if (Math.abs(flip.dy) > 640 || Math.abs(flip.dx) > 400) return;
        tx.set(flip.dx);
        ty.set(flip.dy);
        scale.set(Math.max(0.65, Math.min(1.35, flip.uniformScale)));
        void Animated.parallel([
          Animated.timing(tx, { toValue: 0, duration: MOTION_MS.desktop.panel, easing: MOVE_EASE }),
          Animated.timing(ty, { toValue: 0, duration: MOTION_MS.desktop.panel, easing: MOVE_EASE }),
          Animated.timing(scale, { toValue: 1, duration: MOTION_MS.desktop.panel, easing: MOVE_EASE }),
        ]).start();
      });
    });
    return () => {
      active = false;
      if (frame) cancelAnimationFrame(frame);
      void tx.stop();
      void ty.stop();
      void scale.stop();
    };
  });

  cleanup(() => {
    if (nodeRef && sidebarBotNodes.get(props.botId) === nodeRef) sidebarBotNodes.delete(props.botId);
  });

  return (
    <View
      ref={(node) => {
        nodeRef = node;
        if (node) sidebarBotNodes.set(props.botId, node);
      }}
      style={{ transform: [{ translateX: tx }, { translateY: ty }, { scale }] }}
    >
      {props.children}
    </View>
  );
}

/** Left column: actions, pinned bots, the bot list, team groups, hidden bots and the account. Right-click a bot for its menu. */
export function Sidebar() {
  const hiddenOpen = signal(false);
  const ungroupedOpen = signal(true);
  const collapsedTeams = signal<Record<string, boolean>>({});
  const teamMode = () => sidebarMode() === "team";
  const isTeamCollapsed = (id: string) => !!collapsedTeams()[id];
  const toggleTeamCollapsed = (id: string) => {
    configureSectionLayout(220);
    collapsedTeams.set({ ...collapsedTeams(), [id]: !collapsedTeams()[id] });
  };
  const visibleBotsById = computed(() => new Map(bots().map((b) => [b.id, b])));
  const groupedBotIds = computed(() => new Set(teams().flatMap((t) => t.memberBotIds)));
  const ungroupedBots = computed(() => [...pinnedBots(), ...otherBots()].filter((b) => !groupedBotIds().has(b.id)));
  const ungroupedHiddenBots = computed(() => hiddenBots().filter((b) => !groupedBotIds().has(b.id)));
  const accountName = () => runtime().account?.email?.split("@", 1)[0] || "deepbot";
  const toolbarWidth = signal(280);
  // The native macOS controls are on the left. At narrow widths put the row below them.
  const belowChrome = () => titleBar().left > 0 && toolbarWidth() < titleBar().left + 220;
  const workOverview = createWorkOverview();
  let root: ViewRef | undefined;
  let pins: ViewRef | undefined;
  let list: ViewRef | undefined;
  let teamModeAction: ViewRef | undefined;
  let runningOverviewAction: ViewRef | undefined;
  let unseenOverviewAction: ViewRef | undefined;
  let createAction: ViewRef | undefined;
  type Box = { pagePosition: Point; bounds: { size: { width: number; height: number } } };
  let boxes: (Box | null | undefined)[] = [];
  let preparation: Promise<void> = Promise.resolve();
  const drag = signal<{ bot: Bot; x: number; y: number } | null>(null);
  const target = signal<"pin" | "list" | null>(null);
  const contains = (box: Box | null | undefined, x: number, y: number) => !!box && x >= box.pagePosition.x && x <= box.pagePosition.x + box.bounds.size.width && y >= box.pagePosition.y && y <= box.pagePosition.y + box.bounds.size.height;
  const destination = (event: GestureResponderEvent) => {
    const active = drag();
    if (!active) return null;
    const [sidebar, pinnedZone, listZone, ...toolbarActions] = boxes;
    const { pageX: x, pageY: y } = event;
    // The pin grid stays above the scroller. An upward drag can overshoot it into the empty title bar,
    // but only after all toolbar cancel zones have been measured.
    const overTop = pinnedZone && contains(sidebar, x, y) && y < pinnedZone.pagePosition.y &&
      toolbarActions.length === 4 && toolbarActions.every(box => box && !contains(box, x, y));
    if (contains(pinnedZone, x, y) || overTop) return active.bot.pinned ? null : "pin";
    return active.bot.pinned && contains(listZone, x, y) ? "list" : null;
  };
  const cancel = () => { drag.set(null); target.set(null); };
  const measure = () => Promise.all([root?.measure(), pins?.measure(), list?.measure(), teamModeAction?.measure(), runningOverviewAction?.measure(), unseenOverviewAction?.measure(), createAction?.measure()]).then((value) => { boxes = value; });
  const source = (bot: Accessor<Bot>, child: JSX.Element) => <DragSource testID={`drag-${bot().id}`}
    onPrepare={() => { preparation = measure(); }}
    onMove={(event) => {
      if (!drag()) preparation = new Promise<void>((resolve) => requestAnimationFrame(() => { void measure().then(resolve); }));
      drag.set({ bot: bot(), x: event.pageX - (boxes[0]?.pagePosition.x ?? 0), y: event.pageY - (boxes[0]?.pagePosition.y ?? 0) }); target.set(destination(event));
      void preparation.then(() => { if (drag()) target.set(destination(event)); });
    }}
    onDrop={(event) => {
      void preparation.then(async () => {
        const zone = destination(event);
        const dropPreview = drag();
        const rootBox = boxes[0];
        if (zone && (zone === "pin") !== !!bot().pinned && dropPreview && !reduceMotion()) {
          pendingBotFlips.set(bot().id, {
            x: (rootBox?.pagePosition.x ?? 0) + dropPreview.x - 48,
            y: (rootBox?.pagePosition.y ?? 0) + dropPreview.y - 32,
            width: 96,
            height: 92,
          });
        }
        cancel();
        if (zone && (zone === "pin") !== !!bot().pinned) setBotPinned(bot().id, zone === "pin");
      });
    }}
    onCancel={cancel}>{child}</DragSource>;
  return (
    <View ref={(node) => { root = node; }} class="min-w-0 flex-1 bg-sidebar">
      <View desktop={{ windowDrag: true }} class="flex-row items-center justify-between px-4 pb-2 pt-4"
        onLayout={(e) => toolbarWidth.set(e.bounds.size.width)}
        style={titleBar().left > 0 ? (belowChrome() ? { paddingTop: titleBar().height } : { paddingLeft: titleBar().left + 16 }) : undefined}>
        <View class="flex-row items-center gap-2">
          <View ref={(node) => { teamModeAction = node; }}>
            <IconButton
              icon="users"
              variant={teamMode() ? "solid" : "outline"}
              selected={teamMode()}
              label={teamMode() ? "切回常规列表" : "切换到团队模式"}
              onPress={() => {
                cancel();
                const nextMode = teamMode() ? "list" : "team";
                void captureSidebarFlips().then(() => setSidebarMode(nextMode));
              }}
              testID="sidebar-team-mode"
            />
          </View>
          <View ref={(node) => { runningOverviewAction = node; }}>
            <WorkOverviewButton controller={workOverview} kind="running" />
          </View>
        </View>
        <View class="flex-row items-center gap-2">
          <View ref={(node) => { unseenOverviewAction = node; }}>
            <WorkOverviewButton controller={workOverview} kind="unseen" />
          </View>
          <View ref={(node) => { createAction = node; }}>
            <IconButton icon="plus" label="创建新 Bot" onPress={() => openModal("createBot")} testID="sidebar-create" />
          </View>
        </View>
      </View>

      <If when={!teamMode()}>
        <View ref={(node) => { pins = node; }} testID="sidebar-pinned-zone" class={`rounded-card ${target() === "pin" && !drag()?.bot.pinned ? "bg-sidebar-accent" : drag() ? "bg-sidebar" : ""}`}>
          <If when={pinnedBots().length > 0 || !!drag()}>
            <View class="min-h-[96px] flex-row flex-wrap justify-center gap-1 px-2.5 pb-3.5 pt-2">
              <Each of={pinnedBots()} key={(b: Bot) => b.id}>
                {(bot) => <FlipBotSlot botId={bot().id}>{source(bot, <PinnedBot bot={bot()} dragging={drag()?.bot.id === bot().id} />)}</FlipBotSlot>}
              </Each>
            </View>
          </If>
        </View>

        <View ref={(node) => { list = node; }} testID="sidebar-list-zone" class={`min-h-[64px] flex-1 rounded-row ${target() === "list" && drag()?.bot.pinned ? "bg-sidebar-accent/60" : ""}`}>
        <Scroll class="flex-1" contentClass="gap-0.5 px-2.5 pb-2 pt-0.5">
          <Each of={otherBots()} key={(b: Bot) => b.id}>
            {(bot) => <FlipBotSlot botId={bot().id}>{source(bot, <BotRow bot={bot()} dragging={drag()?.bot.id === bot().id} />)}</FlipBotSlot>}
          </Each>
          <If when={hiddenBots().length > 0}>
            <Pressable
              onPress={() => { configureSectionLayout(220); hiddenOpen.set(!hiddenOpen()); }}
              selected={hiddenOpen()}
              accessibilityLabel={hiddenOpen() ? "收起已隐藏的 Bot" : "展开已隐藏的 Bot"}
              testID="sidebar-hidden-toggle"
              class="mt-2 flex-row items-center gap-1 rounded-row px-2.5 py-1.5 hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
            >
              <Text class="text-label text-muted-foreground">已隐藏的 Bot</Text>
              <Icon name={hiddenOpen() ? "chevronDown" : "chevronRight"} size={12} color={token("faint-foreground")} />
            </Pressable>
            <If when={hiddenOpen()}>
              <Each of={hiddenBots()} key={(b: Bot) => b.id}>
                {(bot) => <BotRow bot={bot()} />}
              </Each>
            </If>
          </If>
        </Scroll>
        </View>
      </If>

      <If when={teamMode()}>
        <View testID="sidebar-team-zone" class="min-h-0 flex-1">
          <View class="flex-row items-center justify-between px-4 pb-1.5 pt-0.5">
            <Text class="text-label font-semibold text-muted-foreground">
              {teams().length > 0 ? `Bot 团队 (${teams().length})` : "Bot 团队"}
            </Text>
            <Pressable
              onPress={() => openTeamManagement({ mode: "create" })}
              accessibilityLabel="新建团队"
              testID="sidebar-team-create"
              class="rounded-full px-2 py-0.5 hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
            >
              <Text class="text-caption font-medium text-primary">+ 新建团队</Text>
            </Pressable>
          </View>
          <Scroll class="flex-1" contentClass="gap-1.5 px-2.5 pb-2">
            <If when={teams().length === 0}>
              <View class="mx-0.5 mb-1 rounded-row border border-edge/60 bg-card/50 px-3 py-2.5">
                <Text class="text-caption text-muted-foreground">暂无团队，点击「新建团队」或右键 Bot 组建团队</Text>
              </View>
            </If>
            <Each of={teams()} key={(t: BotTeam) => t.id}>{(team) => {
              const collapsed = () => isTeamCollapsed(team().id);
              const members = () => team().memberBotIds
                .map((id) => visibleBotsById().get(id))
                .filter((b): b is Bot => !!b);
              return (
                <View testID={`team-group-${team().id}`} class="gap-0.5">
                  <View class="flex-row items-center gap-1">
                    <Pressable
                      onPress={() => toggleTeamCollapsed(team().id)}
                      selected={!collapsed()}
                      accessibilityLabel={collapsed() ? `展开团队 ${team().name}` : `收起团队 ${team().name}`}
                      testID={`team-group-toggle-${team().id}`}
                      class="min-w-0 flex-1 flex-row items-center gap-1.5 rounded-row px-2 py-1.5 hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
                    >
                      <Icon name={collapsed() ? "chevronRight" : "chevronDown"} size={12} color={token("faint-foreground")} />
                      <Icon name="users" size={14} color={token("muted-foreground")} />
                      <Text class="min-w-0 shrink line-clamp-1 text-label font-semibold text-sidebar-foreground">{team().name}</Text>
                      <Text class="shrink-0 text-caption text-muted-foreground">{String(members().length)}</Text>
                    </Pressable>
                    <IconButton
                      icon="settings"
                      variant="ghost"
                      label={`管理团队 ${team().name}`}
                      onPress={() => openTeamManagement({ teamId: team().id })}
                      testID={`team-group-manage-${team().id}`}
                    />
                  </View>
                  <If when={!collapsed()}>
                    <If when={members().length === 0}>
                      <Text class="px-3 py-1 text-caption text-muted-foreground">暂无成员</Text>
                    </If>
                    <Each of={members()} key={(b: Bot) => b.id}>
                      {(bot) => <FlipBotSlot botId={bot().id}><BotRow bot={bot()} testID={`team-bot-${team().id}-${bot().id}`} /></FlipBotSlot>}
                    </Each>
                  </If>
                </View>
              );
            }}</Each>
            <If when={ungroupedBots().length > 0}>
              <View testID="team-ungrouped-group" class="mt-1 gap-0.5">
                <Pressable
                  onPress={() => { configureSectionLayout(220); ungroupedOpen.set(!ungroupedOpen()); }}
                  selected={ungroupedOpen()}
                  accessibilityLabel={ungroupedOpen() ? "收起未分组 Bot" : "展开未分组 Bot"}
                  testID="team-ungrouped-toggle"
                  class="flex-row items-center gap-1.5 rounded-row px-2 py-1.5 hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
                >
                  <Icon name={ungroupedOpen() ? "chevronDown" : "chevronRight"} size={12} color={token("faint-foreground")} />
                  <Text class="text-label font-semibold text-muted-foreground">未分组 Bot</Text>
                  <Text class="text-caption text-muted-foreground">{String(ungroupedBots().length)}</Text>
                </Pressable>
                <If when={ungroupedOpen()}>
                  <Each of={ungroupedBots()} key={(b: Bot) => b.id}>
                    {(bot) => <FlipBotSlot botId={bot().id}><BotRow bot={bot()} testID={`team-ungrouped-bot-${bot().id}`} /></FlipBotSlot>}
                  </Each>
                </If>
              </View>
            </If>
            <If when={ungroupedHiddenBots().length > 0}>
              <Pressable
                onPress={() => { configureSectionLayout(220); hiddenOpen.set(!hiddenOpen()); }}
                selected={hiddenOpen()}
                accessibilityLabel={hiddenOpen() ? "收起已隐藏的 Bot" : "展开已隐藏的 Bot"}
                testID="sidebar-hidden-toggle"
                class="mt-2 flex-row items-center gap-1 rounded-row px-2.5 py-1.5 hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
              >
                <Text class="text-label text-muted-foreground">已隐藏的 Bot</Text>
                <Icon name={hiddenOpen() ? "chevronDown" : "chevronRight"} size={12} color={token("faint-foreground")} />
              </Pressable>
              <If when={hiddenOpen()}>
                <Each of={ungroupedHiddenBots()} key={(b: Bot) => b.id}>
                  {(bot) => <BotRow bot={bot()} />}
                </Each>
              </If>
            </If>
          </Scroll>
        </View>
      </If>

      <If when={preferences().desktopPetEnabled && petAvailability().status === "paused"}>
        {() => {
          const state = petAvailability();
          const reason = state.status === "paused" ? state.reason : "manual_hide";
          const label =
            reason === "focus_dnd"
              ? "专注免打扰 · 点击恢复宠物"
              : reason === "fullscreen"
                ? "全屏自动隐藏 · 退出全屏恢复"
                : "宠物已隐藏 · 点击恢复";
          return (
            <View class="px-3 pb-1">
              <Pressable
                onPress={() => {
                  if (reason === "focus_dnd") {
                    clearFocusDnd();
                    notify("info", "已结束专注免打扰并恢复桌面宠物");
                  } else if (reason === "manual_hide") {
                    resumeDesktopPet();
                    notify("info", "已恢复桌面宠物显示");
                  } else {
                    openModal("settings");
                  }
                }}
                accessibilityLabel={label}
                testID="sidebar-pet-paused-pill"
                class="flex-row items-center gap-1.5 rounded-full border border-edge bg-card px-2.5 py-1 hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
              >
                <Icon name={reason === "focus_dnd" ? "bellOff" : "clock"} size={13} color={token("muted-foreground")} />
                <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-muted-foreground">{label}</Text>
              </Pressable>
            </View>
          );
        }}
      </If>

      <View class="px-2 py-3.5">
        <Pressable
          onPress={() => openModal("settings")}
          accessibilityLabel="打开我的设置"
          testID="sidebar-account"
          class="w-full flex-row items-center gap-2.5 rounded-field px-2 py-1 hover:bg-sidebar-accent/60 active:bg-sidebar-accent"
        >
          <UserAvatar name={accountName()} seed={runtime().account?.accountId || runtime().account?.email || accountName()} />
          <Text class="min-w-0 line-clamp-1 text-body font-semibold text-sidebar-foreground">{accountName()}</Text>
        </Pressable>
      </View>
      <If when={drag()}>{() => <DragPreview testID="sidebar-drag-preview" x={(drag()?.x ?? 0) - 48} y={(drag()?.y ?? 0) - 32}>
        <BotAvatar
          shape={drag()!.bot.shape}
          color={drag()!.bot.color}
          style={drag()!.bot.avatarStyle}
          expression={drag()!.bot.avatarExpression}
          material={drag()!.bot.avatarMaterial}
          view={drag()!.bot.avatarView}
          image={drag()!.bot.avatarImage}
          size={64}
          mood="awake"
          seed={drag()!.bot.id}
        />
        <Text class="line-clamp-1 text-label text-sidebar-foreground">{drag()!.bot.name}</Text>
      </DragPreview>}</If>
    </View>
  );
}

/** The native context menu shared by pinned, regular and hidden Bots. */
function showBotMenu(bot: Bot, at: Point) {
  const state = runtime();
  const list = state.bots;
  const rtBot = list.find((b) => b.id === bot.id);
  const supervisor = rtBot?.supervisor === true;
  const unread = isUnread(bot) ? { label: "标为已读", onSelect: () => markRead(bot.id) } : { label: "标为未读", onSelect: () => markUnread(bot.id) };
  const muted = isBotNotificationMuted(bot.id);
  const mute = { label: muted ? "取消消息免打扰" : "消息免打扰", onSelect: () => setBotNotificationMuted(bot.id, !muted) };
  const share = bot.share;
  if (share?.role === "guest") {
    void Menu.popup([
      unread,
      mute,
      { label: "复制对话 ID", onSelect: () => void copyThreadId(bot) },
      { type: "separator" },
      { label: "退出共享", onSelect: () => void leaveShare(bot, share.grantId) },
    ], at);
    return;
  }
  const items: Parameters<typeof Menu.popup>[0] = [
    { label: bot.pinned ? "取消置顶" : "置顶", onSelect: () => { void captureSidebarFlips().then(() => setBotPinned(bot.id, !bot.pinned)); } },
    unread,
    mute,
    { type: "separator" },
    { label: "重命名 Bot", onSelect: () => { renamingBotId.set(bot.id); openModal("renameBot"); } },
    supervisor ? { label: "管理成员", onSelect: () => openSupervisorMembers(bot.id) }
      : supervisorOfBot(list, bot.id) ? { label: "设为主管", disabled: true }
      : { label: "设为主管", onSelect: () => { setBotSupervisor(bot.id, true); openBotConfigurationPanel(bot.id); } },
    ...(canShareBot(bot) ? [{ label: "分享 Bot…", onSelect: () => openShareBot(bot.id) }] : []),
    { label: "组建/管理团队", onSelect: () => openTeamManagement({ focusBotId: bot.id }) },
    { type: "separator" },
    { label: "复制对话 ID", onSelect: () => void copyThreadId(bot) },
    { type: "separator" },
    { label: bot.hidden ? "在侧边栏显示" : "从侧边栏隐藏", onSelect: () => setBotHidden(bot.id, !bot.hidden) },
    { label: "删除", onSelect: () => void confirmDelete(bot) },
  ];
  void Menu.popup(items, at);
}

async function leaveShare(bot: Bot, grantId: string) {
  try {
    const result = await duringNativeModal(() => AlertDialog.show({
      title: "退出共享",
      description: `退出后将无法继续查看「${bot.name}」的对话或发送消息`,
      actions: [{ id: "cancel", label: "取消", role: "cancel" }, { id: "leave", label: "退出共享", role: "destructive" }],
    }));
    if (result.action === "leave") await requestShare({ type: "share.revoke", grantId }, "share.revoked");
  } catch (error) { notify("error", shareErrorMessage(error)); }
}

async function copyThreadId(bot: Bot) {
  try { await Clipboard.writeText(bot.threadId ?? bot.id); notify("success", "已复制对话 ID"); }
  catch (error) { notify("error", `复制失败：${String(error)}`); }
}

async function confirmDelete(bot: Bot) {
  const result = await duringNativeModal(() => AlertDialog.show({
    title: "删除 Bot",
    description: `删除「${bot.name}」及它的对话、事项、例行和记忆，删除后无法恢复`,
    actions: [{ id: "cancel", label: "取消", role: "cancel" }, { id: "delete", label: "删除", role: "destructive" }],
  }));
  if (result.action === "delete") deleteBot(bot.id);
}

function BotName(props: { bot: Bot; compact?: boolean }) {
  const hostLabel = () => props.bot.hostLabel || "远端电脑";
  return (
    <View testID={`bot-name-${props.bot.id}`} class={`min-w-0 flex-row items-center ${props.compact ? "max-w-full justify-center gap-1 px-1" : "gap-1.5"}`}>
      <Text class={`line-clamp-1 shrink text-sidebar-foreground ${props.compact ? "text-label font-medium" : "text-body font-semibold"}`}>{props.bot.name}</Text>
      <ShareMarker label={sharedBotLabel(props.bot)} testID={`bot-share-mark-${props.bot.id}`} />
      <If when={props.bot.isRemote && props.bot.share?.role !== "guest"}>
        <View
          testID={`bot-host-${props.bot.id}`}
          class="shrink-0"
          accessible role="image" accessibilityLabel={`所属电脑：${hostLabel()}`}
          tooltip={
            <Tooltip class="rounded-control border border-edge bg-card px-2 py-1 shadow-popover">
              <Text class="text-caption text-foreground">{hostLabel()}</Text>
            </Tooltip>
          }
        >
          <Icon name="monitor" size={16} color={token("muted-foreground")} />
        </View>
      </If>
      <If when={!!props.bot.supervisor}>
        <Text testID={`bot-supervisor-badge-${props.bot.id}`} class="shrink-0 text-caption text-muted-foreground">主管</Text>
      </If>
      <If when={isBotNotificationMuted(props.bot.id)}>
        <View
          testID={`bot-muted-${props.bot.id}`}
          class="shrink-0"
          accessible role="image" accessibilityLabel="已开启消息免打扰"
          tooltip={
            <Tooltip class="rounded-control border border-edge bg-card px-2 py-1 shadow-popover">
              <Text class="text-caption text-foreground">已开启消息免打扰</Text>
            </Tooltip>
          }
        >
          <Icon name="bellOff" size={props.compact ? 12 : 14} color={token("faint-foreground")} />
        </View>
      </If>
    </View>
  );
}

function PinnedBot(props: { bot: Bot; dragging?: boolean }) {
  const hover = avatarHover();
  const count = () => unreadCount(props.bot);
  const muted = () => isBotNotificationMuted(props.bot.id);
  return (
    <View onContextMenu={(e) => showBotMenu(props.bot, e.pagePosition)} {...hover.handlers}>
      <Pressable
        onPress={() => openBot(props.bot.id)}
        selected={currentBotId() === props.bot.id}
        accessibilityLabel={`打开 ${props.bot.name}`}
        testID={`bot-${props.bot.id}`}
        class={`h-[96px] w-24 items-center justify-center gap-1.5 rounded-card ${props.dragging ? "" : "hover:bg-sidebar-accent/60 selected:bg-sidebar-accent"}`}
      >
        <View class="relative size-16">
          <BotAvatar
            shape={props.bot.shape}
            color={props.bot.color}
            style={props.bot.avatarStyle}
            expression={props.bot.avatarExpression}
            material={props.bot.avatarMaterial}
            view={props.bot.avatarView}
            image={props.bot.avatarImage}
            size={64}
            mood={botAvatarMood(props.bot, { selected: currentBotId() === props.bot.id, unread: count() > 0, muted: muted() })}
            seed={props.bot.id}
            hover={hover}
          />
          <View class="absolute -bottom-0.5 -right-1 size-[18px] items-center justify-center rounded-full border-2 border-card bg-pin">
            <Icon name="star" size={10} color={token("primary-foreground")} filled />
          </View>
          <UnreadBadge count={count()} muted={muted()} size="md" testID={`unread-${props.bot.id}`} />
        </View>
        <BotName bot={props.bot} compact />
      </Pressable>
    </View>
  );
}

function BotRow(props: { bot: Bot; dragging?: boolean; testID?: string }) {
  const hover = avatarHover();
  const count = () => unreadCount(props.bot);
  const muted = () => isBotNotificationMuted(props.bot.id);
  const dimmed = () =>
    props.bot.ownershipStatus === "remote_offline" ||
    props.bot.ownershipStatus === "offline_unverified" ||
    props.bot.ownershipStatus === "frozen_migrating" ||
    props.bot.ownershipStatus === "fenced_out";
  return (
    <View onContextMenu={(e) => showBotMenu(props.bot, e.pagePosition)} {...hover.handlers}>
      <Pressable
        onPress={() => openBot(props.bot.id)}
        selected={currentBotId() === props.bot.id}
        testID={props.testID ?? `bot-${props.bot.id}`}
        class={`flex-row items-center gap-3 rounded-row px-2.5 py-[9px] ${dimmed() ? "opacity-60 " : ""}${props.dragging ? "" : "hover:bg-sidebar-accent/60 selected:bg-sidebar-accent"}`}
      >
        <View class="relative size-[42px] shrink-0">
          <BotAvatar
            shape={props.bot.shape}
            color={props.bot.color}
            style={props.bot.avatarStyle}
            expression={props.bot.avatarExpression}
            material={props.bot.avatarMaterial}
            view={props.bot.avatarView}
            image={props.bot.avatarImage}
            size={42}
            mood={botAvatarMood(props.bot, { selected: currentBotId() === props.bot.id, unread: count() > 0, muted: muted() })}
            seed={props.bot.id}
            hover={hover}
          />
          <UnreadBadge count={count()} muted={muted()} size="sm" testID={`unread-${props.bot.id}`} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <BotName bot={props.bot} />
          <Text class="line-clamp-1 text-meta text-muted-foreground">
            {lastLine(props.bot)}
          </Text>
        </View>
      </Pressable>
    </View>
  );
}
