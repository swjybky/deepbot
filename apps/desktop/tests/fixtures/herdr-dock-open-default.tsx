import { host, mount, Storage, View } from "nsh";
import { FeedbackHost } from "../../ui/components/FeedbackHost";
import { HerdrDockFiles } from "../../ui/features/herdr/dock/HerdrDockFiles";
import { setLocalFileSource, type LocalFileOpenResult, type LocalFileProbeResult } from "../../ui/services/local-file";
import { herdrBridge, herdrWorkspaces, parseHerdrSnapshot, selectedHerdrPaneId } from "../../ui/state/herdr";
import { toggleHerdrDock } from "../../ui/state/herdr-dock";

interface FixtureParams {
  remote?: boolean;
  cwd?: string;
  entries?: { name: string; path: string; type: "file" | "directory" }[];
  probeResults?: Record<string, LocalFileProbeResult>;
  openResults?: Record<string, LocalFileOpenResult>;
}

const g = globalThis as unknown as { fetch: typeof fetch };
const params = host.params as FixtureParams;
const remote = Boolean(params.remote);
const cwd = params.cwd ?? "/tmp/deepbot-ws";
const entries = params.entries ?? [
  { name: "src", path: "src", type: "directory" },
  { name: "main.ts", path: "src/main.ts", type: "file" },
  { name: "demo.html", path: "demo.html", type: "file" },
  { name: "archive.bin", path: "archive.bin", type: "file" },
  { name: "missing.txt", path: "missing.txt", type: "file" },
  { name: "denied.pdf", path: "denied.pdf", type: "file" },
  { name: "symlink-dir", path: "symlink-dir", type: "file" },
];

const probeMap = new Map<string, LocalFileProbeResult>(Object.entries(params.probeResults ?? {}));
const openMap = new Map<string, LocalFileOpenResult>(Object.entries(params.openResults ?? {}));
const openedPaths: string[] = [];

const persistOpened = () => {
  void Storage.setItem("workspaceDefaultAppOpens", JSON.stringify(openedPaths));
};
persistOpened();

host.on("set-probe", payload => {
  const item = payload as unknown as { path: string; result: LocalFileProbeResult };
  probeMap.set(item.path, item.result);
});

host.on("set-open", payload => {
  const item = payload as unknown as { path: string; result: LocalFileOpenResult };
  openMap.set(item.path, item.result);
});

setLocalFileSource({
  probe: path => probeMap.get(path) ?? { accessible: false, errorCode: "not_found", message: "本机找不到该文件" },
  openWithDefaultApp: async path => {
    openedPaths.push(path);
    persistOpened();
    const override = openMap.get(path);
    if (override) return override;
    const probed = probeMap.get(path);
    if (!probed?.accessible) {
      return {
        ok: false,
        errorCode: probed?.errorCode ?? "not_found",
        message: probed?.message ?? "本机找不到该文件",
      };
    }
    return { ok: true, resolvedPath: probed.resolvedPath ?? path };
  },
});

const bridge = { url: "http://127.0.0.1:41118", token: "fixture" };
g.fetch = async input => {
  const url = String(input).slice(bridge.url.length);
  if (url.startsWith("/api/herdr/workspace/tree")) {
    return new Response(JSON.stringify({ entries, truncated: false }));
  }
  if (url.startsWith("/api/herdr/workspace/file?")) {
    const parsed = new URL(String(input));
    const rel = parsed.searchParams.get("path") ?? "";
    return new Response(JSON.stringify({ path: rel, size: 16, content: "// " + rel, truncated: false, tooLarge: false, binary: rel.endsWith(".bin") }));
  }
  if (url.startsWith("/api/herdr/machine/list?")) {
    return new Response(JSON.stringify({ entries: [{ name: "remote.ts", dir: false }, { name: "src", dir: true }] }));
  }
  if (url.startsWith("/api/herdr/machine/read?")) {
    return new Response("export const remote = true;");
  }
  return new Response(JSON.stringify({ ok: true }));
};

herdrWorkspaces.set(parseHerdrSnapshot({
  workspaces: [{ workspace_id: "hc:ws", folder: cwd }],
  panes: [
    {
      pane_id: remote ? "hc:box/t1" : "hc:t1",
      workspace_id: "hc:ws",
      cwd,
      machine_id: remote ? "remote-core-id" : "local-core-id",
    },
  ],
}, []));
selectedHerdrPaneId.set(remote ? "hc:box/t1" : "hc:t1");
herdrBridge.set(bridge);
toggleHerdrDock();

mount(() => (
  <View class="flex-1">
    <HerdrDockFiles />
    <FeedbackHost />
  </View>
));
