import { cleanup, computed, effect, keymap, signal, Text, View, WebView, type WebViewRef } from "nsh";
import { Button, EmptyState, IconButton, Pressable } from "../../components";
import { herdrTerminalUrl, selectedHerdrPaneId } from "../../state/herdr";
import { herdrDockFocused } from "../../state/herdr-dock";
import { handleTerminalMessage } from "./herdr-terminal-message";

export function HerdrTerminalView() {
  return <View testID="herdr-terminal-view" class="min-h-0 flex-1 bg-background">
    <TerminalSurface paneId={selectedHerdrPaneId()} active={!herdrDockFocused()} />
  </View>;
}

export function TerminalSurface(props: {
  paneId: string;
  active: boolean;
  slot?: "agent" | number;
  onTitle?: (value: string) => void;
}) {
  let web: WebViewRef | undefined;
  const loadError = signal("");
  const focused = signal(false);
  const src = computed(() => herdrTerminalUrl(props.paneId));
  const id = (action: string) => props.slot
    ? `herdr-dock-terminal-${action}-${props.slot}`
    : action === "webview" ? "herdr-terminal-webview" : "herdr-term-" + action;
  const send = (type: string, data?: string) => web?.postMessage(JSON.stringify({ type, data }));
  const search = () => send("search");
  effect(() => {
    if (props.active) send("focus");
    else focused.set(false);
  });
  // GTK captures app shortcuts before the WebView sees them. Give these keys
  // back to the focused terminal while leaving composer and file shortcuts alone.
  effect(() => {
    if (!props.active || !focused()) return;
    cleanup(keymap.bind({
      "mod+f": search,
      "mod+shift+f": search,
      "ctrl+l": () => send("input", "\x0c"),
    }, { when: "always" }));
  });

  return <View class="min-h-0 flex-1 overflow-hidden">
    <If when={!!src()} else={<EmptyState text="正在准备终端连接…" />}>
      <View class="flex-row items-center justify-between border-b border-edge px-1">
        <View class="flex-row items-center">
          <IconButton icon="search" variant="ghost" label="搜索终端" onPress={search} testID={id("search")} />
          <IconButton icon="trash" variant="ghost" label="清屏" onPress={() => send("clear")} testID={id("clear")} />
          <IconButton icon="zoomOut" variant="ghost" label="缩小字号" onPress={() => send("zoomOut")} testID={id("zoom-out")} />
          <IconButton icon="zoomIn" variant="ghost" label="放大字号" onPress={() => send("zoomIn")} testID={id("zoom-in")} />
          <IconButton icon="reply" variant="ghost" label="引用到对话" onPress={() => send("quote")} testID={id("quote")} />
        </View>
        <View class="flex-row items-center">
          {[
            ["Esc", "esc", "\x1b"],
            ["Enter", "enter", "\r"],
            ["Ctrl+C", "ctrlc", "\x03"],
          ].map(([label, action, key]) => <Pressable onPress={() => send("input", key)}
            class="h-7 justify-center rounded-control px-1 hover:bg-chip" testID={id(action!)}>
            <Text class="text-[11px] text-muted-foreground">{label}</Text>
          </Pressable>)}
          <IconButton icon="rotateCcw" variant="ghost" label="重新连接" onPress={() => web?.reload()} testID={id("reload")} />
        </View>
      </View>
      <WebView ref={node => { web = node; }} src={src()!} javaScriptEnabled scrollable
        onLoad={() => loadError.set("")}
        onError={e => loadError.set(e.message || "终端视图加载失败")}
        onMessage={e => handleTerminalMessage(e.data, props.active, title => props.onTitle?.(title), value => focused.set(value))}
        class="flex-1" testID={id("webview")} />
    </If>
    <If when={!!loadError()}>
      <View class="flex-row items-center justify-between border-t border-edge bg-feedback-error-bg px-4 py-2">
        <Text class="text-caption text-feedback-error">{loadError()}</Text>
        <Button label="重新加载" size="sm" variant="ghost" onPress={() => web?.reload()} />
      </View>
    </If>
  </View>;
}
