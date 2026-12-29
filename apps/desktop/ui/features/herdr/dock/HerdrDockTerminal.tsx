import { computed, effect, signal, Text, View, WebView } from "nsh";
import { Button, EmptyState } from "../../../components";
import {
  herdrOnline,
  herdrRpc,
  herdrStartingCore,
  herdrTerminalUrl,
  startHerdrCore,
} from "../../../state/herdr";
import {
  activeHerdrDockCwd,
  activeHerdrDockWorkspaceId,
  spawnHerdrDockTerminal,
  updateHerdrDockTab,
  type HerdrDockTab,
} from "../../../state/herdr-dock";

export function HerdrDockTerminal(props: { tab: HerdrDockTab }) {
  const paneId = signal(props.tab.paneId ?? "");
  const spawning = signal(false);
  const error = signal("");
  const reloadSeq = signal(0);

  const spawnShell = async () => {
    if (spawning() || !herdrOnline()) return;
    spawning.set(true);
    error.set("");
    try {
      const id = await spawnHerdrDockTerminal(activeHerdrDockCwd(), activeHerdrDockWorkspaceId());
      paneId.set(id);
      updateHerdrDockTab(props.tab.id, { paneId: id });
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      spawning.set(false);
    }
  };

  effect(() => {
    if (props.tab.paneId && props.tab.paneId !== paneId()) {
      paneId.set(props.tab.paneId);
    }
    if (!paneId() && herdrOnline() && !spawning()) {
      void spawnShell();
    }
  });

  const src = computed(() => {
    const base = herdrTerminalUrl(paneId());
    if (!base) return "";
    const seq = reloadSeq();
    return seq > 0 ? `${base}&r=${seq}` : base;
  });

  const sendKey = (key: string) => {
    const id = paneId();
    if (!id) return;
    void herdrRpc("pane.send_keys", { pane_id: id, keys: [key] }).catch(() => {});
  };

  return (
    <View testID="herdr-dock-terminal" class="min-h-0 flex-1 bg-background">
      <If when={!herdrOnline()}>
        <View class="flex-1 items-center justify-center gap-3 px-6">
          <EmptyState text="本机 Herdr (herdr-core) 尚未运行，启动后即可使用侧边终端" />
          <Button
            label={herdrStartingCore() ? "启动中…" : "一键启动 Herdr"}
            disabled={herdrStartingCore()}
            onPress={() => void startHerdrCore()}
          />
        </View>
      </If>

      <If when={herdrOnline() && !src()}>
        <View class="flex-1 items-center justify-center gap-3 px-6">
          <EmptyState text={error() || (spawning() ? "正在启动侧边终端…" : "准备终端连接…")} />
          <If when={!!error()}>
            <Button label="重试" size="sm" onPress={() => void spawnShell()} />
          </If>
        </View>
      </If>

      <If when={herdrOnline() && !!src()}>
        <View class="min-h-0 flex-1 overflow-hidden">
          <WebView
            src={src()}
            javaScriptEnabled
            scrollable
            class="flex-1"
            testID="herdr-dock-terminal-webview"
          />
        </View>
        <View class="flex-row items-center justify-between border-t border-edge bg-secondary/40 px-3 py-1.5">
          <Text class="text-[11px] text-muted-foreground line-clamp-1">
            {activeHerdrDockCwd() || "Herdr Terminal"}
          </Text>
          <View class="flex-row items-center gap-1">
            <Button label="Esc" variant="ghost" size="sm" onPress={() => sendKey("Escape")} />
            <Button label="Ctrl+C" variant="ghost" size="sm" onPress={() => sendKey("Ctrl+c")} />
            <Button label="刷新" variant="ghost" size="sm" onPress={() => reloadSeq.set(reloadSeq() + 1)} />
          </View>
        </View>
      </If>
    </View>
  );
}
