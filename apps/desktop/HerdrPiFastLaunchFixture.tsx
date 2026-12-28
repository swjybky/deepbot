/** Isolated UI fixture proving 0ms optimistic Pi launch, draft preservation on promotion, and snapshot race safety. */
import { host, mount, Storage, View } from "nsh";
import { HerdrPane } from "./ui/features/herdr/HerdrPane";
import { HerdrSidebar } from "./ui/features/herdr/HerdrSidebar";
import {
  herdrBridge,
  herdrComposerDrafts,
  herdrConnected,
  herdrInstalledAgents,
  herdrOnline,
  herdrViewMode,
  herdrWorkspaces,
  loadAndFollowPaneChat,
  selectedHerdrPaneId,
} from "./ui/state/herdr";
import { appSurface } from "./ui/state/ui";

let pendingLaunchResolve: ((res: Response) => void) | null = null;

globalThis.fetch = ((input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.includes("/api/herdr/launch")) {
    return new Promise<Response>((resolve) => {
      pendingLaunchResolve = resolve;
    });
  }
  if (url.includes("/api/herdr/chat")) {
    return Promise.resolve(
      new Response(
        JSON.stringify({ error: { code: "transcript_not_found", message: "no chat transcript for this pane" } }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
  }
  return Promise.resolve(
    new Response(
      JSON.stringify({
        installed: ["claude", "codex", "pi"],
        models: [{ id: "openai/gpt-5", label: "GPT-5" }],
        efforts: ["low", "medium", "high"],
        current: { model: "openai/gpt-5", effort: "medium" },
        commands: [],
        prompt: null,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    )
  );
}) as typeof fetch;

appSurface.set("herdr");
herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-fixture" });
herdrConnected.set(true);
herdrOnline.set(true);
herdrInstalledAgents.set(["claude", "codex", "pi"]);
herdrWorkspaces.set([
  {
    workspace_id: "hc:ws1",
    name: "deepbot",
    cwd: "/home/swj/project/deepbot",
    panes: [
      {
        pane_id: "hc:p1",
        tab_id: "hc:t1",
        workspace_id: "hc:ws1",
        workspace_name: "deepbot",
        tab_title: "Claude",
        title: "已有会话",
        cwd: "/home/swj/project/deepbot",
        agent: "claude",
        session_agent: "claude",
        session_kind: "id",
        session_id: "sess-1",
        last_active_at: Date.now() - 60_000,
        status: "idle",
      },
    ],
  },
]);
selectedHerdrPaneId.set("hc:p1");
herdrViewMode.set("chat");

host.on("resolve-launch", (payload) => {
  const rec = (payload && typeof payload === "object" ? payload : {}) as { pane_id?: string };
  const paneId = rec.pane_id || "hc:pi-live-ui";
  const fn = pendingLaunchResolve;
  pendingLaunchResolve = null;
  if (fn) {
    fn(
      new Response(JSON.stringify({ state: "starting", pane_id: paneId }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
  }
});

host.on("simulate-empty-agent-snapshot", (payload) => {
  const rec = (payload && typeof payload === "object" ? payload : {}) as { pane_id?: string };
  const paneId = rec.pane_id || selectedHerdrPaneId();
  herdrWorkspaces.update((groups) =>
    groups.map((g) => ({
      ...g,
      panes: g.panes.map((p) => (p.pane_id === paneId ? { ...p, agent: "", status: "unknown" } : p)),
    }))
  );
  void loadAndFollowPaneChat(paneId);
});

host.on("read-state", () => {
  void Storage.setItem(
    "state",
    JSON.stringify({
      selectedPaneId: selectedHerdrPaneId(),
      viewMode: herdrViewMode(),
      drafts: herdrComposerDrafts(),
    })
  );
});

mount(() => (
  <View class="flex-1 flex-row bg-background">
    <View class="w-[260px] border-r border-edge bg-sidebar">
      <HerdrSidebar />
    </View>
    <HerdrPane />
  </View>
));
