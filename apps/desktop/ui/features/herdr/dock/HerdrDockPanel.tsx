import { computed, effect, signal, Scroll, Text, token, untracked, View, type ScrollRef } from "nsh";
import { titleBar } from "nsh/desktop";
import { Icon, IconButton, Pressable } from "../../../components";
import type { IconName } from "../../../theme/icons";
import {
  activeHerdrDockCwd,
  activeHerdrDockScope,
  activeHerdrDockSection,
  activeHerdrDockTabId,
  closeHerdrDockTab,
  fetchWorkspaceGitStatus,
  herdrDockChangesBadge,
  herdrDockFocused,
  herdrDockOpen,
  herdrDockPinned,
  herdrDockTabs,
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
import { HerdrDockTerminal } from "./HerdrDockTerminal";

const sections: { kind: HerdrDockKind; label: string; icon: IconName }[] = [
  { kind: "files", label: "文件", icon: "folder" },
  { kind: "changes", label: "变更", icon: "diffSquare" },
  { kind: "terminal", label: "终端", icon: "terminalPrompt" },
  { kind: "browser", label: "浏览器", icon: "globe" },
];

export function HerdrDockPanel() {
  const width = signal(480);
  const leftInset = () => herdrDockFocused() ? titleBar().left : 0;
  const available = () => width() - titleBar().right - leftInset();
  const belowChrome = () => available() < 280 && titleBar().right > 0;
  const toolbarWidth = () => belowChrome() ? width() : available();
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
              <Pressable
                onPress={() => openHerdrDockKind(kind)}
                selected={active()}
                accessibilityLabel={label}
                tooltip={label}
                testID={`herdr-dock-tab-${kind}`}
                class={`h-8 min-w-0 flex-row items-center justify-center gap-1 rounded-control px-2 ${active() ? "bg-nav-active" : "hover:bg-chip"}`}
              >
                <Icon name={icon} size={15} color={active() ? token("foreground") : token("muted-foreground")} />
                <If when={toolbarWidth() >= 404 || (active() && toolbarWidth() >= 312)}>
                  <Text class={`text-caption ${active() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{label}</Text>
                </If>
                <If when={kind === "changes" && changes() > 0}>
                  <Text testID="herdr-dock-changes-count" class="text-[11px] font-semibold text-feedback-info">
                    {changes() > 99 ? "99+" : String(changes())}
                  </Text>
                </If>
              </Pressable>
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
      <Each of={[activeHerdrDockScope()]} key={(scope) => scope}>
        {() => <WorkspacePanels />}
      </Each>
    </View>
  );
}

function WorkspacePanels() {
  const filesVisited = signal(false);
  const filesVisible = () => activeHerdrDockSection() === "files";
  effect(() => {
    if (herdrDockOpen() && filesVisible()) filesVisited.set(true);
  });

  return (
    <View class="min-h-0 flex-1 overflow-hidden">
      <If when={!!activeHerdrDockTabId()}><SubTabs /></If>
      <View class="min-h-0 flex-1 overflow-hidden">
        <If when={filesVisited()}>
          <View class="absolute inset-0" style={layer(filesVisible())}>
            <HerdrDockFiles />
          </View>
        </If>
        <If when={activeHerdrDockSection() === "changes"}>
          <HerdrDockChanges />
        </If>
        <Each of={herdrDockTabs()} key={(tab) => tab.id}>
          {(tab) => (
            <View class="absolute inset-0" style={layer(activeHerdrDockTabId() === tab().id)}>
              <If when={tab().kind === "browser"} else={<HerdrDockTerminal tab={tab()} />}>
                <HerdrDockBrowser tab={tab()} />
              </If>
            </View>
          )}
        </Each>
      </View>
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
              <View class={`h-7 shrink-0 flex-row items-center gap-1 rounded-control pl-2 pr-1 ${active() ? "bg-nav-active" : "hover:bg-chip"}`}>
                <Pressable
                  onPress={() => selectHerdrDockTab(tab())}
                  selected={active()}
                  accessibilityLabel={`切换到 ${tab().title}`}
                  testID={`herdr-dock-subtab-${tab().id}`}
                >
                  <Text class="max-w-[140px] line-clamp-1 text-caption text-foreground">{tab().title}</Text>
                </Pressable>
                <Pressable
                  onPress={() => closeHerdrDockTab(tab())}
                  accessibilityLabel={`关闭 ${tab().title}`}
                  testID={`herdr-dock-tab-close-${tab().kind}`}
                  class="size-5 items-center justify-center rounded-full hover:bg-card"
                >
                  <Icon name="close" size={10} color={token("muted-foreground")} />
                </Pressable>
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
    </View>
  );
}
