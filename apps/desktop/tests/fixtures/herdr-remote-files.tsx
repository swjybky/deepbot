import { mount, signal, Text, View } from "nsh";
import { HerdrDockFiles } from "../../ui/features/herdr/dock/HerdrDockFiles";
import { herdrBridge, herdrWorkspaces, parseHerdrSnapshot, selectedHerdrPaneId } from "../../ui/state/herdr";
import { toggleHerdrDock } from "../../ui/state/herdr-dock";

const bridge = { url: "http://127.0.0.1:41116", token: "fixture" };
const calls = signal<string[]>([]);
const globals = globalThis as unknown as { fetch: typeof fetch };
globals.fetch = async (input, init) => {
  const url = String(input).slice(bridge.url.length);
  calls.update(previous => [...previous, url]);
  if ((init?.headers as Record<string, string>)?.authorization !== "Bearer " + bridge.token) return new Response("", { status: 401 });
  if (url === "/api/herdr/machine/list?machine=box&dir=%2Fproject") {
    return new Response(JSON.stringify({ entries: [{ name: "src", dir: true }, { name: ".hidden", dir: false }] }));
  }
  if (url === "/api/herdr/machine/list?machine=box&dir=%2Fproject%2Fsrc") {
    return new Response(JSON.stringify({ entries: [{ name: "测试 &.md", dir: false }] }));
  }
  if (url === "/api/herdr/machine/read?machine=box&path=%2Fproject%2Fsrc%2F%E6%B5%8B%E8%AF%95%20%26.md") {
    return new Response("# 远端预览");
  }
  return new Response("", { status: 404 });
};
herdrWorkspaces.set(parseHerdrSnapshot({
  workspaces: [{ workspace_id: "hc:ws", folder: "/project" }],
  panes: [{ pane_id: "hc:box/t7", workspace_id: "hc:ws", cwd: "/project", machine_id: "core-permanent" }],
}, []));
selectedHerdrPaneId.set("hc:box/t7");
herdrBridge.set(bridge);
toggleHerdrDock();

mount(() => <View class="flex-1">
  <Text>{"requests " + calls().length}</Text>
  <HerdrDockFiles />
</View>);
