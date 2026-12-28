import { Clipboard, computed, Text, token, View, type Point } from "nsh";
import { Menu, titleBar, type MenuItem } from "nsh/desktop";
import { Button, EmptyState, Icon, IconButton, Pressable } from "../../components";
import { notify } from "../../state/feedback";
import {
  archiveHerdrPane,
  askHerdrFixPrCi,
  branchHerdrConversation,
  herdrAllPanes,
  herdrChat,
  herdrChatFindOpen,
  herdrMutes,
  herdrOfflineReason,
  herdrOnline,
  herdrPins,
  herdrPrs,
  herdrStartingCore,
  herdrViewMode,
  isHerdrPaneMuted,
  isHerdrPanePinned,
  openHerdrDeletePaneDialog,
  openHerdrPrMergeDialog,
  openHerdrRenamePaneDialog,
  openHerdrRewindDialog,
  paneDisplayTitle,
  restartHerdrAgent,
  selectedHerdrArchive,
  selectedHerdrPane,
  startHerdrCore,
  switchHerdrViewMode,
  toggleHerdrChatFind,
  toggleHerdrPaneMute,
  toggleHerdrPanePin,
} from "../../state/herdr";
import { openExternal } from "../../state/runtime";
import {
  herdrDockOpen,
  toggleHerdrDock,
} from "../../state/herdr-dock";
import { openModal } from "../../state/ui";
import {
  abbreviateHome,
  agentDisplayName,
  describeHerdrPr,
  effectivePaneAgent,
  paneCanRestart,
  paneHasChat,
  paneOpensAsChat,
} from "./herdr-chat-model";
import { HerdrChatView } from "./HerdrChatView";
import { HerdrDialogs } from "./HerdrDialogs";
import { HerdrTerminalView } from "./HerdrTerminalView";

/** Main area shown when the top oval tab is switched to Herdr. */
export function HerdrPane() {
  const pane = () => selectedHerdrPane();
  const archive = () => selectedHerdrArchive();
  const hasSelection = computed(() => Boolean(archive() || pane()));
  const mode = () => (archive() ? "chat" : herdrViewMode());
  const rightInset = () => (herdrDockOpen() ? 16 : Math.max(16, titleBar().right));

  const workspaceLabel = computed(() => {
    const a = archive();
    if (a) return a.workspace;
    return pane()?.workspace_name ?? "";
  });

  const titleText = computed(() => {
    const a = archive();
    if (a) return a.title;
    const p = pane();
    return p ? paneDisplayTitle(p) : "";
  });

  const gitBranch = computed(() => herdrChat().settings?.gitBranch ?? "");
  const isPinned = computed(() => {
    const p = pane();
    return Boolean(!archive() && p && isHerdrPanePinned(p, herdrPins()));
  });
  const isMuted = computed(() => {
    const p = pane();
    return Boolean(!archive() && p && isHerdrPaneMuted(p, herdrMutes()));
  });
  const activePr = computed(() => {
    const p = pane();
    return !archive() && p ? herdrPrs()[p.pane_id] ?? null : null;
  });
  const canRewindPane = computed(() => {
    const p = pane();
    return Boolean(!archive() && p && paneOpensAsChat(p));
  });
  const headerTip = computed(() => {
    const a = archive();
    if (a) return [a.workspace, abbreviateHome(a.cwd)].filter(Boolean).join(" · ");
    const p = pane();
    if (!p) return "";
    return [p.workspace_name, abbreviateHome(p.cwd, herdrChat().home)].filter(Boolean).join(" · ");
  });

  const openPrActionMenu = (at?: Point) => {
    const p = pane();
    const pr = activePr();
    if (!p || !pr) return;
    const meta = describeHerdrPr(pr);
    const items: MenuItem[] = [
      { label: `打开 PR #${pr.number}`, onSelect: () => void openExternal(pr.url) },
    ];
    if (meta.canFixCi) {
      items.push({
        label: `修复 PR #${pr.number} CI`,
        onSelect: () => void askHerdrFixPrCi(p.pane_id, pr),
      });
    }
    if (meta.canMerge) {
      items.push({
        label: `合并 PR #${pr.number}…`,
        onSelect: () => openHerdrPrMergeDialog(p, pr),
      });
    }
    void Menu.popup(items, at);
  };

  const openTitleMenu = (at?: Point) => {
    const p = pane();
    if (!p) return;
    const agentName = agentDisplayName(effectivePaneAgent(p));
    const pinned = isHerdrPanePinned(p, herdrPins());
    const muted = isHerdrPaneMuted(p, herdrMutes());
    const pr = herdrPrs()[p.pane_id];
    const items: MenuItem[] = [
      {
        label: "重命名对话…",
        onSelect: () => openHerdrRenamePaneDialog(p),
      },
      {
        label: pinned ? "取消置顶" : "置顶对话",
        onSelect: () => void toggleHerdrPanePin(p),
      },
      {
        label: muted ? "恢复通知" : "静音通知",
        onSelect: () => void toggleHerdrPaneMute(p),
      },
    ];
    if (paneOpensAsChat(p)) {
      items.push(
        {
          label: "在对话中查找…",
          onSelect: () => toggleHerdrChatFind(),
        },
        {
          label: "回退检查点…",
          onSelect: () => openHerdrRewindDialog(p.pane_id),
        },
        {
          label: "分叉新会话",
          onSelect: () => void branchHerdrConversation(p.pane_id),
        }
      );
    }
    if (pr) {
      const meta = describeHerdrPr(pr);
      items.push({ type: "separator" });
      items.push({ label: `打开 PR #${pr.number}`, onSelect: () => void openExternal(pr.url) });
      if (meta.canFixCi) {
        items.push({
          label: `修复 PR #${pr.number} CI`,
          onSelect: () => void askHerdrFixPrCi(p.pane_id, pr),
        });
      }
      if (meta.canMerge) {
        items.push({
          label: `合并 PR #${pr.number}…`,
          onSelect: () => openHerdrPrMergeDialog(p, pr),
        });
      }
    }
    if (paneCanRestart(p)) {
      items.push(
        { type: "separator" },
        { label: `重启 ${agentName}`, onSelect: () => void restartHerdrAgent() },
        { label: `重启并继续`, onSelect: () => void restartHerdrAgent("继续") }
      );
    }
    if (p.cwd) {
      items.push({ type: "separator" });
      items.push({
        label: "复制工作目录路径",
        onSelect: () => {
          void Clipboard.writeText(p.cwd).then(() => notify("success", "已复制目录路径"));
        },
      });
    }
    if (paneHasChat(p)) {
      items.push({
        label: "归档到以往的对话",
        onSelect: () => void archiveHerdrPane(p.pane_id),
      });
    }
    items.push({ type: "separator" });
    items.push({
      label: "删除会话…",
      onSelect: () => openHerdrDeletePaneDialog(p),
    });
    if (items.length > 0) {
      void Menu.popup(items, at);
    }
  };

  return (
    <View testID="herdr-pane" class="min-w-0 flex-1 bg-background">
      <If when={hasSelection()}>
        <View
          desktop={{ windowDrag: true }}
          class="h-16 flex-row items-center justify-between gap-3 border-b border-edge bg-background px-5"
          style={{ paddingRight: rightInset() }}
        >
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <Pressable
              onPress={() => openTitleMenu()}
              disabled={Boolean(archive())}
              accessibilityLabel={titleText()}
              tooltip={headerTip()}
              testID="herdr-pane-title-button"
              class="min-w-0 shrink flex-row items-center gap-1.5 rounded-control px-1.5 py-1 hover:bg-secondary active:bg-chip"
            >
              <If when={isPinned()}>
                <View testID="herdr-pane-pinned-icon" class="shrink-0">
                  <Icon name="star" size={12} color={token("feedback-warning")} strokeWidth={1.9} />
                </View>
              </If>
              <If when={isMuted()}>
                <View testID="herdr-pane-muted-icon" class="shrink-0">
                  <Icon name="bellOff" size={12} color={token("faint-foreground")} strokeWidth={1.7} />
                </View>
              </If>
              <If when={!!workspaceLabel()}>
                <Text class="shrink-0 text-label text-muted-foreground">{workspaceLabel()}</Text>
                <Text class="shrink-0 text-caption text-faint-foreground">/</Text>
              </If>
              <Text
                class="min-w-0 shrink line-clamp-1 text-label font-semibold text-foreground"
                testID="herdr-pane-title"
              >
                {titleText()}
              </Text>
              <If when={!archive() && !!pane()}>
                <Icon name="chevronDown" size={11} color={token("faint-foreground")} />
              </If>
            </Pressable>

            <If when={!!gitBranch()}>
              <View
                testID="herdr-pane-branch"
                tooltip={`Git 分支：${gitBranch()}`}
                class="shrink-0 flex-row items-center gap-1 rounded-full px-1.5 py-0.5"
              >
                <Icon name="gitBranch" size={11} color={token("faint-foreground")} />
                <Text class="max-w-[120px] line-clamp-1 text-caption text-muted-foreground">
                  {gitBranch()}
                </Text>
              </View>
            </If>

            <If when={Boolean(activePr())}>
              <Pressable
                onPress={() => openPrActionMenu()}
                accessibilityLabel={`PR #${activePr()!.number}`}
                tooltip={`PR #${activePr()!.number}: ${activePr()!.title || activePr()!.branch}（点击查看操作）`}
                testID="herdr-pane-pr-chip"
                class={`shrink-0 flex-row items-center gap-1 rounded-full border border-edge/70 px-2 py-0.5 hover:opacity-85 ${
                  describeHerdrPr(activePr()!).tone === "failed"
                    ? "bg-feedback-error/10"
                    : describeHerdrPr(activePr()!).tone === "open"
                      ? "bg-online/10"
                      : "bg-secondary"
                }`}
              >
                <Icon name="gitBranch" size={11} color={token("muted-foreground")} />
                <Text class="text-[11px] font-medium text-foreground">
                  {`PR #${activePr()!.number}`}
                </Text>
                <Text class="text-[10.5px] text-muted-foreground">
                  {describeHerdrPr(activePr()!).stateLabel}
                </Text>
              </Pressable>
            </If>
          </View>

          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={mode() === "chat"}>
              <IconButton
                icon="search"
                variant="ghost"
                selected={herdrChatFindOpen()}
                label="在当前对话中查找 (Cmd/Ctrl+F)"
                onPress={() => toggleHerdrChatFind()}
                testID="herdr-pane-find-btn"
              />
            </If>
            <If when={!archive() && !!pane()}>
              <IconButton
                icon="star"
                variant="ghost"
                selected={isPinned()}
                label={isPinned() ? "取消置顶对话" : "置顶对话"}
                onPress={() => {
                  const p = pane();
                  if (p) void toggleHerdrPanePin(p);
                }}
                testID="herdr-pane-pin-toggle"
              />
            </If>
            <If when={canRewindPane()}>
              <IconButton
                icon="rotateCcw"
                variant="ghost"
                label="回退检查点"
                onPress={() => {
                  const p = pane();
                  if (p) openHerdrRewindDialog(p.pane_id);
                }}
                testID="herdr-pane-rewind-btn"
              />
            </If>
            <If when={!archive()}>
              <View
                testID="herdr-view-mode-tabs"
                class="h-8 flex-row items-center rounded-full border border-edge bg-secondary p-[2px]"
              >
                <Pressable
                  selected={mode() === "chat"}
                  onPress={() => switchHerdrViewMode("chat")}
                  accessibilityLabel="切换到对话视图"
                  testID="herdr-mode-chat"
                  class={`h-[26px] justify-center rounded-full px-3 ${
                    mode() === "chat"
                      ? "bg-card shadow-float"
                      : "hover:bg-card/50 active:bg-chip"
                  }`}
                >
                  <Text
                    class={`text-caption ${
                      mode() === "chat"
                        ? "font-semibold text-foreground"
                        : "text-muted-foreground"
                    }`}
                  >
                    对话
                  </Text>
                </Pressable>
                <Pressable
                  selected={mode() === "terminal"}
                  disabled={Boolean(pane()?.sleeping)}
                  onPress={() => switchHerdrViewMode("terminal")}
                  accessibilityLabel="切换到终端视图"
                  tooltip={pane()?.sleeping ? "会话休眠中，唤醒后可进入终端" : "切换到终端视图"}
                  testID="herdr-mode-terminal"
                  class={`h-[26px] justify-center rounded-full px-3 disabled:opacity-40 ${
                    mode() === "terminal"
                      ? "bg-card shadow-float"
                      : "hover:bg-card/50 active:bg-chip"
                  }`}
                >
                  <Text
                    class={`text-caption ${
                      mode() === "terminal"
                        ? "font-semibold text-foreground"
                        : "text-muted-foreground"
                    }`}
                  >
                    终端
                  </Text>
                </Pressable>
              </View>
            </If>

            <If when={!herdrDockOpen()}>
              <IconButton
                icon="panelRight"
                label="展开右侧视图"
                onPress={() => toggleHerdrDock()}
                testID="herdr-dock-toggle"
              />
            </If>
          </View>
        </View>

        <If when={mode() === "chat"} else={<HerdrTerminalView />}>
          <HerdrChatView />
        </If>
      </If>

      <If when={!hasSelection()}>
        <View
          desktop={{ windowDrag: true }}
          class="h-16 flex-row items-center justify-end border-b border-edge/60 bg-background px-5"
          style={{ paddingRight: rightInset() }}
        >
          <If when={!herdrDockOpen()}>
            <IconButton
              icon="panelRight"
              label="展开右侧视图"
              onPress={() => toggleHerdrDock()}
              testID="herdr-dock-toggle"
            />
          </If>
        </View>
        <View class="flex-1 items-center justify-center gap-3 px-6">
          <If when={!herdrOnline()}>
            <EmptyState text={herdrOfflineReason() || "本机 Herdr (herdr-core) 尚未运行"} />
            <Button
              label={herdrStartingCore() ? "启动中…" : "一键启动 Herdr"}
              disabled={herdrStartingCore()}
              onPress={() => void startHerdrCore()}
              testID="herdr-pane-start-core"
            />
          </If>
          <If when={herdrOnline() && herdrAllPanes().length === 0}>
            <EmptyState text="还没有打开的 Herdr 工作区或对话" />
            <Button
              label="新增工作区"
              onPress={() => openModal("newHerdrSpace")}
              testID="herdr-pane-new-space"
            />
          </If>
          <If when={herdrOnline() && herdrAllPanes().length > 0}>
            <EmptyState text="在左侧选择一个对话即可查看内容或操作终端" />
          </If>
        </View>
      </If>
      <HerdrDialogs />
    </View>
  );
}
