import { computed, signal, Text, View, WebView } from "nsh";
import { Button, EmptyState } from "../../components";
import { herdrRpc, herdrTerminalUrl, interruptHerdrPane, selectedHerdrPaneId } from "../../state/herdr";

/** Interactive Terminal view powered by xterm.js inside NSH's native <WebView>. */
export function HerdrTerminalView() {
  const reloadSeq = signal(0);
  const loadError = signal("");
  const paneId = () => selectedHerdrPaneId();

  const src = computed(() => {
    const base = herdrTerminalUrl(paneId());
    if (!base) return "";
    const seq = reloadSeq();
    return seq > 0 ? `${base}&r=${seq}` : base;
  });

  const sendQuickKey = (key: string) => {
    const id = paneId();
    if (!id) return;
    void herdrRpc("pane.send_keys", { pane_id: id, keys: [key] }).catch(() => {});
  };

  return (
    <View testID="herdr-terminal-view" class="min-h-0 flex-1 bg-background">
      <If when={!!src()} else={<EmptyState text="正在准备终端连接…" />}>
        <View class="min-h-0 flex-1 overflow-hidden">
          <WebView
            src={src()}
            javaScriptEnabled
            scrollable
            onLoad={() => loadError.set("")}
            onError={(e) => loadError.set(e.message || "终端视图加载失败")}
            class="flex-1"
            testID="herdr-terminal-webview"
          />
        </View>
      </If>

      <If when={!!loadError()}>
        <View class="flex-row items-center justify-between border-t border-edge bg-feedback-error-bg px-4 py-2">
          <Text class="text-caption text-feedback-error">{loadError()}</Text>
          <Button label="重新加载" size="sm" variant="ghost" onPress={() => reloadSeq.set(reloadSeq() + 1)} />
        </View>
      </If>

      <View class="flex-row items-center justify-between gap-2 border-t border-edge bg-secondary/50 px-4 py-1.5">
        <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-muted-foreground">可直接点击终端区域输入，支持中文输入法、复制粘贴与窗口自适应</Text>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <Button label="Esc" variant="ghost" size="sm" onPress={() => sendQuickKey("Escape")} testID="herdr-term-esc" />
          <Button label="Enter" variant="ghost" size="sm" onPress={() => sendQuickKey("Enter")} testID="herdr-term-enter" />
          <Button label="Ctrl+C" variant="ghost" size="sm" onPress={() => void interruptHerdrPane()} testID="herdr-term-ctrlc" />
          <Button label="刷新" variant="ghost" size="sm" onPress={() => reloadSeq.set(reloadSeq() + 1)} testID="herdr-term-reload" />
        </View>
      </View>
    </View>
  );
}
