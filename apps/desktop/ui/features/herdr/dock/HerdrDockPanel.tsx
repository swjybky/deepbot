import { cleanup, keymap, computed, effect, signal, Scroll, Text, token, untracked, View, type ScrollRef } from "nsh";
import { Menu, titleBar } from "nsh/desktop";
import { Button, Icon, IconButton, Modal, ModalBody, ModalFooter, ModalHeader, Pressable, TextField } from "../../../components";
import { notify } from "../../../state/feedback";
import { herdrOnline } from "../../../state/herdr";
import type { IconName } from "../../../theme/icons";
import {
  activeHerdrDockCwd,
  activeHerdrDockScope,
  activeHerdrDockSection,
  activeHerdrDockTabId,
  closeHerdrDockTab,
  fetchWorkspaceGitStatus,
  expireBrowserTabs,
  toggleBrowserPin,
  restoreBrowserTab,
  herdrDockChangesBadge,
  herdrDockFocused,
  herdrDockOpen,
  herdrDockPinned,
  herdrDockTabs,
  forgetClosedTerminals,
  mountedTerminals,
  terminalOwner,
  requestTerminalClose,
  updateHerdrDockTab,
  type HerdrDockTab,
  openHerdrDockKind,
  selectHerdrDockTab,
  toggleHerdrDock,
  toggleHerdrDockFocus,
  toggleHerdrDockPin,
  type HerdrDockKind,
} from "../../../state/herdr-dock";
import { HerdrDockBrowser } from "./HerdrDockBrowser";
import { HerdrDockChanges } from "./HerdrDockChanges";
import { HerdrDockFiles } from "./HerdrDockFiles";
import { HerdrDockOutputs } from "./HerdrDockOutputs";
import { HerdrDockSubagents } from "./HerdrDockSubagents";
import { HerdrDockTerminal } from "./HerdrDockTerminal";
import { conversationKey, dockAgents, dockOutputs } from "./herdr-output-state";

const sections: { kind: HerdrDockKind; label: string; icon: IconName }[] = [
  { kind: "files", label: "文件", icon: "folder" },
  { kind: "changes", label: "变更", icon: "diffSquare" },
  { kind: "terminal", label: "终端", icon: "terminalPrompt" },
  { kind: "browser", label: "浏览器", icon: "globe" },
  { kind: "outputs", label: "交付物", icon: "layers" },
  { kind: "subagents", label: "子智能体", icon: "users" },
];

export function HerdrDockPanel() {
  const width = signal(480);
  const timer = setInterval(expireBrowserTabs, 5000);
  cleanup(() => clearInterval(timer));
  cleanup(keymap.bind("mod+shift+t", restoreBrowserTab, { when: "always" }));
  const leftInset = () => herdrDockFocused() ? titleBar().left : 0;
  const available = () => width() - titleBar().right - leftInset();
  const belowChrome = () => available() < 280 && titleBar().right > 0;
  const toolbarWidth = () => belowChrome() ? width() : available();
  const hasAgents = computed(() => dockAgents().length > 0);
  const compact = () => toolbarWidth() < (hasAgents() ? 400 : 360);
  const showLabel = (active: boolean) => toolbarWidth() >= (active
    ? (hasAgents() ? 320 : 310)
    : (hasAgents() ? 568 : 480));
  effect(() => {
    if (herdrDockOpen() && activeHerdrDockSection() === "subagents" && !hasAgents()) openHerdrDockKind("outputs");
  });
  const changes = computed(() => {
    const badge = herdrDockChangesBadge();
    return badge.cwd === activeHerdrDockCwd() ? badge.count : 0;
  });

  effect(() => {
    const cwd = activeHerdrDockCwd();
    if (cwd && herdrDockOpen() && untracked(activeHerdrDockSection) !== "changes") {
      void fetchWorkspaceGitStatus(cwd).catch(() => herdrDockChangesBadge.set({ cwd, count: 0 }));
    }
  });

  effect(() => {
    if (herdrOnline()) forgetClosedTerminals();
  });
  effect(() => {
    if (herdrDockOpen() && activeHerdrDockSection() === "terminal" && !activeHerdrDockTabId()) {
      // Losing the last session must not automatically launch an ownerless shell.
      openHerdrDockKind(terminalOwner() ? "terminal" : "files");
    }
  });

  return (
    <View testID="herdr-dock-panel" class="min-w-0 flex-1 border-l border-edge bg-background">
      <View
        desktop={{ windowDrag: true }}
        class={`flex-row items-center gap-1 border-b border-edge ${belowChrome() ? "px-2 pb-2" : "h-16"}`}
        style={belowChrome()
          ? { paddingTop: titleBar().height }
          : { paddingLeft: leftInset() + 8, paddingRight: Math.max(8, titleBar().right) }}
        onLayout={({ bounds }) => width.set(bounds.size.width)}
      >
        <View class="min-w-0 flex-1 flex-row items-center">
          {sections.map(({ kind, label, icon }) => {
            const active = () => activeHerdrDockSection() === kind;
            return (
              <If when={kind !== "subagents" || hasAgents()}>
                <Pressable
                  onPress={() => openHerdrDockKind(kind)}
                  selected={active()}
                  accessibilityLabel={label}
                  tooltip={label}
                  testID={`herdr-dock-tab-${kind}`}
                  class={`h-8 min-w-0 flex-row items-center justify-center gap-1 rounded-control ${compact() ? "px-1" : "px-2"} ${active() ? "bg-nav-active" : "hover:bg-chip"}`}
                >
                  <Icon name={icon} size={15} color={active() ? token("foreground") : token("muted-foreground")} />
                  <If when={showLabel(active())}>
                    <Text class={`text-caption ${active() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{label}</Text>
                  </If>
                  <If when={kind === "changes" && changes() > 0}>
                    <Text testID="herdr-dock-changes-count" class="text-[11px] font-semibold text-feedback-info">
                      {changes() > 99 ? "99+" : String(changes())}
                    </Text>
                  </If>
                </Pressable>
              </If>
            );
          })}
        </View>
        <IconButton
          icon="pin"
          variant={herdrDockPinned() ? "soft" : "ghost"}
          selected={herdrDockPinned()}
          label={herdrDockPinned() ? "取消固定工作区" : "固定工作区"}
          onPress={toggleHerdrDockPin}
          testID="herdr-dock-pin"
        />
        <IconButton
          icon={herdrDockFocused() ? "exitFullscreen" : "fullscreen"}
          variant="ghost"
          label={herdrDockFocused() ? "退出全宽" : "全宽显示"}
          onPress={toggleHerdrDockFocus}
          testID="herdr-dock-focus"
        />
        <IconButton icon="panelRight" variant="ghost" label="收起右侧视图" onPress={toggleHerdrDock} testID="herdr-dock-collapse" />
      </View>
      <If when={!!activeHerdrDockTabId()}><SubTabs /></If>
      <View class="min-h-0 flex-1 overflow-hidden">
        <Each of={[activeHerdrDockScope()]} key={(scope) => scope}>
          {() => <WorkspacePanels />}
        </Each>
        <Each of={mountedTerminals()} key={tab => tab.id}>
          {tab => (
            <View class="absolute inset-0" style={layer(activeHerdrDockTabId() === tab().id)}>
              <HerdrDockTerminal tab={tab()} />
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

function ConversationPanels() {
  const agent = signal("");
  const counts = computed(() => {
    const map = new Map<string, number>();
    for (const file of dockOutputs()) for (const id of file.agents) map.set(id, (map.get(id) ?? 0) + 1);
    return map;
  });
  return <View class="min-h-0 flex-1">
    <If when={activeHerdrDockSection() === "outputs"}>
      <HerdrDockOutputs agent={agent()} clear={() => agent.set("")} />
    </If>
    <If when={activeHerdrDockSection() === "subagents"}>
      <HerdrDockSubagents agents={dockAgents()} count={id => counts().get(id) ?? 0}
        showOutputs={id => { agent.set(id); openHerdrDockKind("outputs"); }} />
    </If>
  </View>;
}

function WorkspacePanels() {
  const filesVisited = signal(false);
  const filesVisible = () => activeHerdrDockSection() === "files";
  effect(() => {
    if (herdrDockOpen() && filesVisible()) filesVisited.set(true);
  });

  return (
    <View class="min-h-0 flex-1 overflow-hidden" style={layer(activeHerdrDockSection() !== "terminal")}>
      <If when={activeHerdrDockSection() === "outputs" || activeHerdrDockSection() === "subagents"}>
        <Each of={[conversationKey()]} key={key => key}>{() => <ConversationPanels />}</Each>
      </If>
      <If when={filesVisited()}>
        <View class="absolute inset-0" style={layer(filesVisible())}>
          <HerdrDockFiles />
        </View>
      </If>
      <If when={activeHerdrDockSection() === "changes"}>
        <HerdrDockChanges />
      </If>
      <Each of={herdrDockTabs().filter(tab => tab.kind === "browser" && !tab.sleeping)} key={(tab) => tab.id}>
        {(tab) => (
          <View class="absolute inset-0" style={layer(activeHerdrDockTabId() === tab().id)}>
            <HerdrDockBrowser tab={tab()} />
          </View>
        )}
      </Each>
    </View>
  );
}

function layer(active: boolean) {
  return {
    visibility: active ? "visible" : "hidden",
    pointerEvents: active ? "auto" : "none",
  } as const;
}

function SubTabs() {
  const tabs = computed(() => herdrDockTabs().filter((tab) => tab.kind === activeHerdrDockSection()));
  let scroll: ScrollRef | undefined;
  const dialog = signal<{ tab: HerdrDockTab; process?: string } | null>(null);
  const name = signal("");
  const busy = signal(false);
  const dismiss = () => { if (!busy()) dialog.set(null); };
  const close = async (tab: HerdrDockTab, process?: string) => {
    if (tab.kind === "browser") return closeHerdrDockTab(tab);
    if (busy()) return;
    busy.set(true);
    try {
      const command = await requestTerminalClose(tab, process);
      dialog.set(command && untracked(tabs).some(t => t.id === tab.id) ? { tab, process: command } : null);
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };
  const confirm = () => {
    const action = dialog();
    if (!action || busy()) return;
    const tab = tabs().find(t => t.id === action.tab.id);
    if (!tab?.terminal) return dismiss();
    if (action.process) return void close(tab, action.process);
    if (!name().trim()) return;
    updateHerdrDockTab(tab.id, { title: name().trim(), terminal: { ...tab.terminal, renamed: true } });
    dismiss();
  };
  effect(() => {
    const items = tabs();
    if (items.length && items[items.length - 1]!.id === activeHerdrDockTabId()) {
      requestAnimationFrame(() => scroll?.scrollToEnd({ animated: false }));
    }
  });
  return (
    <View class="flex-row items-center gap-1 border-b border-edge px-2 py-1">
      <Scroll
        ref={(node) => { scroll = node; }}
        horizontal
        scrollbar={false}
        class="min-w-0 flex-1"
        contentClass="flex-row items-center gap-1"
      >
        <Each of={tabs()} key={(tab) => tab.id}>
          {(tab) => {
            const active = () => activeHerdrDockTabId() === tab().id;
            return (
              <View class={`h-7 shrink-0 flex-row items-center gap-1 rounded-control pl-2 pr-1 ${active() ? "bg-nav-active" : "hover:bg-chip"}`}
                onContextMenu={e => {
                  const current = tab();
                  if (!current.terminal || current.terminal.slot === "agent" || current.terminal.spawning) return;
                  void Menu.popup([{ label: "重命名终端", onSelect: () => {
                    name.set(current.title);
                    dialog.set({ tab: current });
                  }}], e.pagePosition);
                }}>
                <If when={tab().terminal?.slot === "agent"}>
                  <Icon name="pin" size={12} color={token("muted-foreground")} />
                </If>
                <If when={tab().kind === "browser" && (active() || !!tab().pinned)}>
                  <Pressable onPress={() => toggleBrowserPin(tab().id)}
                    class="size-5 items-center justify-center rounded-full hover:bg-card"
                    accessibilityLabel={tab().pinned ? "取消固定网页" : "固定网页"}
                    tooltip={tab().pinned ? "取消固定网页" : "固定网页"}
                    testID={"herdr-browser-pin-" + tab().id}>
                    <Icon name="pin" size={13} color={token(tab().pinned ? "foreground" : "muted-foreground")} />
                  </Pressable>
                </If>
                <If when={!!tab().sleeping}>
                  <Text testID={"herdr-browser-asleep-" + tab().id} class="text-[11px] text-muted-foreground">休眠</Text>
                </If>
                <Pressable
                  onPress={() => selectHerdrDockTab(tab())}
                  selected={active()}
                  accessibilityLabel={`切换到 ${tab().title}`}
                  testID={`herdr-dock-subtab-${tab().terminal?.slot ?? tab().id}`}
                >
                  <Text class="max-w-[140px] line-clamp-1 text-caption text-foreground">{tab().title}</Text>
                </Pressable>
                <If when={tab().terminal?.slot !== "agent" && !tab().pinned}>
                  <Pressable
                    onPress={() => void close(tab())}
                    disabled={busy() || !!tab().terminal?.spawning}
                    accessibilityLabel={`关闭 ${tab().title}`}
                    testID={`herdr-dock-tab-close-${tab().terminal?.slot ?? tab().kind}`}
                    class="size-5 items-center justify-center rounded-full hover:bg-card disabled:opacity-40"
                  >
                    <Icon name="close" size={10} color={token("muted-foreground")} />
                  </Pressable>
                </If>
              </View>
            );
          }}
        </Each>
      </Scroll>
      <IconButton
        icon="plus"
        variant="ghost"
        label={activeHerdrDockSection() === "browser" ? "新建网页" : "新建终端"}
        onPress={() => openHerdrDockKind(activeHerdrDockSection(), { forceNew: true })}
        testID="herdr-dock-add"
      />
      <Modal open={!!dialog()} onClose={dismiss} width={390} testID="herdr-dock-terminal-dialog">
        <ModalHeader title={dialog()?.process ? "关闭终端？" : "重命名终端"} onClose={dismiss} />
        <ModalBody>
          <If when={!!dialog()?.process} else={
            <TextField value={name()} onChange={value => name.set(value)} onSubmit={confirm} maxLength={48}
              autoFocus accessibilityLabel="终端名称" testID="herdr-dock-terminal-name" />
          }>
            <Text class="text-body text-foreground">{`前台进程 ${dialog()?.process} 正在运行，关闭终端会终止该进程。`}</Text>
          </If>
        </ModalBody>
        <ModalFooter>
          <Button label="取消" onPress={dismiss} disabled={busy()} testID="herdr-dock-terminal-cancel" />
          <Button label={dialog()?.process ? "终止并关闭" : "确定"} variant="primary" onPress={confirm}
            disabled={busy() || !dialog()?.process && !name().trim()} testID="herdr-dock-terminal-confirm" />
        </ModalFooter>
      </Modal>
    </View>
  );
}
