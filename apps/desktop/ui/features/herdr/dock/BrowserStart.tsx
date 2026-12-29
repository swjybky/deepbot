import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Pressable } from "../../../components";
import { herdrBridgeFetchJson, herdrChat, selectedHerdrArchiveId, selectedHerdrPaneId } from "../../../state/herdr";
import { activeHerdrDockCwd } from "../../../state/herdr-dock";
import { detectedPorts } from "./browser-address";
import { isHtml } from "./herdr-links";
import { workspaceApi } from "./herdr-preview";

const common = [3000, 5173, 8080];

export function BrowserStart(props: { active: boolean; navigate: (url: string) => void; preview: (path: string) => void }) {
  const entries = signal<string[]>([]);
  const ports = computed(() => {
    const chat = herdrChat();
    return props.active && chat.paneId === selectedHerdrPaneId() && !selectedHerdrArchiveId() ? detectedPorts(chat.items) : [];
  });
  effect(() => {
    const cwd = activeHerdrDockCwd();
    if (!props.active || !cwd) return;
    let stale = false;
    void herdrBridgeFetchJson(workspaceApi + "tree?hidden=0&cwd=" + encodeURIComponent(cwd)).then(res => {
      if (stale || !Array.isArray(res.entries)) return;
      entries.set(res.entries.filter(e => e.type === "file" && isHtml(e.path)).map(e => e.path));
    }).catch(() => { if (!stale) entries.set([]); });
    return () => { stale = true; };
  });
  return (
    <Scroll class="min-h-0 flex-1" contentClass="gap-4 px-5 py-6">
      <Text class="text-label font-semibold text-foreground">本地开发</Text>
      <View class="flex-row flex-wrap gap-2">
        {common.map(port => <Button size="sm" label={"localhost:" + port} onPress={() => props.navigate("localhost:" + port)} />)}
      </View>
      <If when={ports().length > 0}>
        <Text class="text-caption font-medium text-muted-foreground">当前对话中的服务</Text>
        <View class="flex-row flex-wrap gap-2">
          <Each of={ports()} key={port => port}>
            {port => <Button label={"localhost:" + port()} onPress={() => props.navigate("localhost:" + port())} size="sm" />}
          </Each>
        </View>
      </If>
      <If when={entries().length > 0}>
        <Text class="text-caption font-medium text-muted-foreground">工作区 HTML</Text>
        <View class="gap-1">
          <Each of={entries()} key={path => path}>
            {path => <Pressable testID={"herdr-browser-entry-" + path()} onPress={() => props.preview(path())}
              class="rounded-control bg-secondary/40 px-3 py-2 hover:bg-chip">
              <Text class="text-caption text-foreground line-clamp-1">{path()}</Text>
            </Pressable>}
          </Each>
        </View>
      </If>
    </Scroll>
  );
}
