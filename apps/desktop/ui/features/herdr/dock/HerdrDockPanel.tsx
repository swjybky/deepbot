import { effect, platform, Scroll, Text, token, View, type ScrollRef } from "nsh";
import { titleBar } from "nsh/desktop";
import { Icon, IconButton, Pressable } from "../../../components";
import type { IconName } from "../../../theme/icons";
import {
  activeHerdrDockTab,
  closeHerdrDockTab,
  herdrDockActiveTabId,
  herdrDockTabs,
  openHerdrDockKind,
  openHerdrDockLauncher,
  selectHerdrDockTab,
  toggleHerdrDock,
  type HerdrDockKind,
  type HerdrDockTab,
} from "../../../state/herdr-dock";
import { HerdrDockBrowser } from "./HerdrDockBrowser";
import { HerdrDockChanges } from "./HerdrDockChanges";
import { HerdrDockFiles } from "./HerdrDockFiles";
import { HerdrDockTerminal } from "./HerdrDockTerminal";

const isMac = platform.os === "macos";

interface LauncherEntry {
  kind: HerdrDockKind;
  label: string;
  icon: IconName;
  shortcut: string;
}

const LAUNCHER_ITEMS: LauncherEntry[] = [
  { kind: "changes", label: "Changes", icon: "diffSquare", shortcut: isMac ? "⌘⇧D" : "Ctrl+Shift+D" },
  { kind: "browser", label: "Browser", icon: "globe", shortcut: isMac ? "⌘⇧B" : "Ctrl+Shift+B" },
  { kind: "files", label: "Files", icon: "folder", shortcut: isMac ? "⌘⇧F" : "Ctrl+Shift+F" },
  { kind: "terminal", label: "Terminal", icon: "terminalPrompt", shortcut: isMac ? "⌘`" : "Ctrl+`" },
];

function kindIcon(kind: HerdrDockKind): IconName {
  switch (kind) {
    case "changes":
      return "diffSquare";
    case "browser":
      return "globe";
    case "files":
      return "folder";
    case "terminal":
      return "terminalPrompt";
  }
}

/** Right-side dock panel for Herdr mode: + tabs bar, collapse toggle, and Changes/Browser/Files/Terminal views. */
export function HerdrDockPanel() {
  const activeTab = () => activeHerdrDockTab();
  const rightInset = () => Math.max(14, titleBar().right);
  let tabScroll: ScrollRef | undefined;

  effect(() => {
    const _len = herdrDockTabs().length;
    const _active = herdrDockActiveTabId();
    if (_len > 0 && _active) {
      requestAnimationFrame(() => tabScroll?.scrollToEnd({ animated: false }));
    }
  });

  return (
    <View testID="herdr-dock-panel" class="min-w-0 flex-1 border-l border-edge bg-background">
      <View
        desktop={{ windowDrag: true }}
        class="h-16 flex-row items-center justify-between gap-2 border-b border-edge bg-background px-3.5"
        style={{ paddingRight: rightInset() }}
      >
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <IconButton
            icon="plus"
            label="新建侧边视图标签"
            onPress={() => openHerdrDockLauncher()}
            testID="herdr-dock-add"
          />

          <If when={herdrDockTabs().length > 0}>
            <Scroll
              ref={(node) => {
                tabScroll = node;
              }}
              horizontal
              scrollbar={false}
              class="min-w-0 flex-1"
              contentClass="flex-row items-center gap-1.5 py-1"
            >
              <Each of={herdrDockTabs()} key={(t: HerdrDockTab) => t.id}>
                {(tab) => {
                  const active = () => herdrDockActiveTabId() === tab().id;
                  return (
                    <View
                      class={`h-9 shrink-0 flex-row items-center gap-1.5 rounded-full border pl-3 pr-1.5 ${
                        active()
                          ? "border-edge bg-card"
                          : "border-transparent bg-secondary/70 hover:bg-secondary"
                      }`}
                    >
                      <Pressable
                        selected={active()}
                        onPress={() => selectHerdrDockTab(tab().id)}
                        accessibilityLabel={`切换到 ${tab().title}`}
                        testID={`herdr-dock-tab-${tab().kind}`}
                        class="flex-row items-center gap-1.5"
                      >
                        <Icon
                          name={kindIcon(tab().kind)}
                          size={14}
                          color={active() ? token("foreground") : token("muted-foreground")}
                        />
                        <Text
                          class={`max-w-[84px] line-clamp-1 text-caption ${
                            active() ? "font-semibold text-foreground" : "text-muted-foreground"
                          }`}
                        >
                          {tab().title}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => closeHerdrDockTab(tab().id)}
                        accessibilityLabel={`关闭 ${tab().title}`}
                        testID={`herdr-dock-tab-close-${tab().kind}`}
                        class="size-5 items-center justify-center rounded-full hover:bg-chip"
                      >
                        <Icon name="close" size={10} color={token("muted-foreground")} />
                      </Pressable>
                    </View>
                  );
                }}
              </Each>
            </Scroll>
          </If>
        </View>

        <IconButton
          icon="panelRight"
          label="收起右侧视图"
          onPress={() => toggleHerdrDock()}
          testID="herdr-dock-collapse"
        />
      </View>

      <If when={!activeTab()}>
        <View testID="herdr-dock-launcher" class="flex-1 items-center justify-center px-6">
          <View class="w-full max-w-[270px] gap-1">
            {LAUNCHER_ITEMS.map((item) => (
              <Pressable
                onPress={() =>
                  openHerdrDockKind(item.kind, {
                    forceNew: item.kind === "browser" || item.kind === "terminal",
                  })
                }
                accessibilityLabel={`打开 ${item.label}`}
                testID={`herdr-dock-launch-${item.kind}`}
                class="flex-row items-center justify-between rounded-row px-3.5 py-2.5 hover:bg-secondary active:bg-chip"
              >
                <View class="flex-row items-center gap-3">
                  <Icon name={item.icon} size={16} color={token("foreground")} strokeWidth={1.7} />
                  <Text class="text-body font-medium text-foreground">{item.label}</Text>
                </View>
                <Text class="text-caption text-faint-foreground">{item.shortcut}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      </If>

      <If when={!!activeTab()}>
        {() => {
          const tab = activeTab()!;
          if (tab.kind === "changes") return <HerdrDockChanges />;
          if (tab.kind === "files") return <HerdrDockFiles />;
          if (tab.kind === "browser") return <HerdrDockBrowser tab={tab} />;
          return <HerdrDockTerminal tab={tab} />;
        }}
      </If>
    </View>
  );
}
