import { effect, untracked, View } from "nsh";
import { Button, EmptyState } from "../../../components";
import { herdrOnline, herdrStartingCore, isPendingHerdrPaneId, startHerdrCore } from "../../../state/herdr";
import {
  activeHerdrDockTabId, herdrDockOpen, spawnHerdrDockTerminal,
  updateHerdrDockTab, type HerdrDockTab,
} from "../../../state/herdr-dock";
import { TerminalSurface } from "../HerdrTerminalView";

export function HerdrDockTerminal(props: { tab: HerdrDockTab }) {
  const meta = () => props.tab.terminal!;
  const active = () => herdrDockOpen() && activeHerdrDockTabId() === props.tab.id;
  const spawn = () => void spawnHerdrDockTerminal(props.tab);
  effect(() => {
    if (herdrOnline() && !props.tab.paneId && !meta().error && !meta().spawning) untracked(spawn);
  });
  const title = (name: string) => {
    if (meta().slot !== "agent" && !meta().renamed && name !== props.tab.title) {
      updateHerdrDockTab(props.tab.id, { title: name });
    }
  };
  return <View testID="herdr-dock-terminal" class="min-h-0 flex-1 bg-background">
    <If when={!!props.tab.paneId && !isPendingHerdrPaneId(meta().owner)}>
      <TerminalSurface paneId={props.tab.paneId!} slot={meta().slot} active={active()} onTitle={title} />
    </If>
    <If when={!props.tab.paneId || isPendingHerdrPaneId(meta().owner)}>
      <View class="flex-1 items-center justify-center gap-3 px-6">
        <If when={!herdrOnline()}>
          <EmptyState text="本机 Herdr (herdr-core) 尚未运行，启动后即可使用侧边终端" />
          <Button label={herdrStartingCore() ? "启动中…" : "一键启动 Herdr"}
            disabled={herdrStartingCore()} onPress={() => void startHerdrCore()} />
        </If>
        <If when={herdrOnline()}>
          <EmptyState text={meta().error || "正在启动终端…"} />
          <If when={!!meta().error}><Button label="重试" size="sm" onPress={spawn} /></If>
        </If>
      </View>
    </If>
  </View>;
}
