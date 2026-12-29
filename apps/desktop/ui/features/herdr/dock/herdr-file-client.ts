import { computed, effect, signal, untracked } from "nsh";
import { herdrBridge, herdrBridgeFetchJson } from "../../../state/herdr";
import {
  activeHerdrFilesCwd, activeHerdrDockScope, activeHerdrMachineId, activeHerdrDockSection, herdrDockFilesState, herdrDockOpen,
  type WorkspaceFileEntry, type WorkspaceFileContent,
} from "../../../state/herdr-dock";
import { readLocalJson, writeLocalJson } from "../../../state/local-json";
import { indexTree } from "./herdr-files";
import { readFilePreview } from "./herdr-preview";
import { readRemoteFile, remoteDirectories } from "./herdr-remote-files";

const widthKey = "deepbot:herdr:explorerWidth";
const hiddenKey = "deepbot:herdr:showHidden";
export const showHidden = signal(false);
export const explorerWidth = signal(220);
const clampWidth = (value: number) => Math.max(180, Math.min(400, Math.round(value)));

void readLocalJson(widthKey, (v): v is number => typeof v === "number").then(value => {
  if (value !== undefined) explorerWidth.set(clampWidth(value));
});
void readLocalJson(hiddenKey, (v): v is boolean => typeof v === "boolean").then(value => {
  if (value !== undefined) showHidden.set(value);
});

export function resizeTree(size: number) {
  explorerWidth.set(clampWidth(size));
  writeLocalJson(widthKey, explorerWidth());
}

export function toggleHidden() {
  showHidden.set(!showHidden());
  writeLocalJson(hiddenKey, showHidden());
}

export type FileOperation =
  | { kind: "create" | "mkdir" | "delete" | "reveal"; path: string }
  | { kind: "rename" | "copy" | "move"; path: string; target: string }
  | { kind: "upload"; path: string; sources: string[] };

const base = "/api/herdr/workspace/";
export async function applyFileOperation(cwd: string, operation: FileOperation) {
  if (activeHerdrMachineId()) throw new Error("远端文件只读");
  const { kind, ...args } = operation;
  const res = await herdrBridgeFetchJson(base + "file/" + kind, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, ...args }),
  });
  if (res.ok !== true) throw new Error(String(res.error || "文件操作失败"));
}

export function workspaceFiles() {
  const remote = computed(() => !!activeHerdrMachineId());
  const active = computed(() => herdrDockOpen() && activeHerdrDockSection() === "files" && !!activeHerdrFilesCwd());
  const listing = signal<{ entries: WorkspaceFileEntry[]; reveal: string }>({ entries: [], reveal: "" });
  let pendingReveal = "";
  const loading = signal(false);
  const error = signal("");
  const watchError = signal("");
  const truncated = signal(false);
  const preview = signal<WorkspaceFileContent | null>(null);
  const previewError = signal("");
  const revision = signal(0);
  const fileRevision = signal(0);
  let previewScope = "";
  let listingScope = "";
  const forcePath = signal("");
  const selected = computed(() => herdrDockFilesState().selectedPath);
  const refresh = () => {
    revision.update(n => n + 1);
    fileRevision.update(n => n + 1);
  };
  const refreshAfterWrite = (target: string) => {
    pendingReveal = target;
    refresh();
  };

  const expanded = computed(() => herdrDockFilesState().expandedDirs);
  const directories = computed(() => {
    if (!active() || !remote() || !herdrBridge()) return null;
    revision();
    return remoteDirectories(activeHerdrMachineId(), activeHerdrFilesCwd(), showHidden(), herdrBridgeFetchJson);
  });

  effect(() => {
    const scope = activeHerdrDockScope();
    if (listingScope !== scope) {
      listingScope = scope;
      pendingReveal = "";
      listing.set({ entries: [], reveal: "" });
      truncated.set(false);
      watchError.set("");
    }
    if (!active() || !herdrBridge()) return;
    const load = directories();
    const cwd = encodeURIComponent(activeHerdrFilesCwd());
    const query = "cwd=" + cwd + "&hidden=" + Number(showHidden()) + "&refresh=" + Number(revision() > 0);
    let stale = false;
    loading.set(true);
    error.set("");
    const request: Promise<Record<string, unknown>> = load ? load(expanded(), () => stale) : herdrBridgeFetchJson(base + "tree?" + query);
    void request.then(res => {
      if (stale) return;
      if (!Array.isArray(res.entries)) throw new Error(String(res.error || "读取目录失败"));
      if (typeof res.error === "string") error.set(res.error);
      truncated.set(res.truncated === true);
      listing.set({ entries: res.entries as WorkspaceFileEntry[], reveal: pendingReveal });
      pendingReveal = "";
    }).catch(err => {
      if (!stale) {
        pendingReveal = "";
        error.set(String(err));
      }
    }).finally(() => { if (!stale) loading.set(false); });
    return () => { stale = true; };
  });

  effect(() => {
    const path = selected();
    const cwd = activeHerdrFilesCwd();
    const scope = activeHerdrDockScope();
    if (scope !== previewScope || path !== untracked(forcePath)) forcePath.set("");
    if (scope !== previewScope || !path || path !== untracked(preview)?.path) preview.set(null);
    previewScope = scope;
    previewError.set("");
    const bridge = herdrBridge();
    if (!path || !active() || !bridge) return;
    fileRevision();
    const machine = activeHerdrMachineId();
    const request = machine ? readRemoteFile(bridge, machine, cwd, path)
      : readFilePreview(path, forcePath() === path);
    let stale = false;
    void request.then(result => {
      if (!stale) preview.set(result);
    }).catch(err => {
      if (stale) return;
      preview.set(null);
      previewError.set(String(err));
    });
    return () => { stale = true; };
  });

  effect(() => {
    if (!active() || remote()) return;
    const bridge = herdrBridge();
    if (!bridge || typeof WebSocket === "undefined") return;
    const url = bridge.url.replace(/^http/, "ws") + "/ws/herdr/workspace?cwd="
      + encodeURIComponent(activeHerdrFilesCwd()) + "&hidden=" + Number(showHidden())
      + "&token=" + encodeURIComponent(bridge.token);
    let stopped = false;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    watchError.set("");
    const connect = () => {
      socket = new WebSocket(url);
      socket.onmessage = event => {
        if (stopped) return;
        const message = JSON.parse(String(event.data));
        if (message.type === "ready") {
          if (retry !== undefined) {
            watchError.set("");
            refresh();
          }
          delay = 1000;
        } else if (message.type === "error") watchError.set(message.error);
        else if (message.type === "tree_dirty") refresh();
        else if (message.type === "file_change" && message.path === selected()) fileRevision.update(n => n + 1);
      };
      socket.onclose = () => {
        if (stopped) return;
        watchError.set("文件监听已断开，正在重连");
        retry = setTimeout(connect, delay);
        delay = Math.min(30000, delay * 2);
      };
    };
    connect();
    return () => {
      stopped = true;
      if (retry !== undefined) clearTimeout(retry);
      socket.close();
    };
  });

  return {
    index: computed(() => {
      const index = indexTree(listing().entries);
      // NSH Tree expands only folders with children. The disabled row stays
      // outside searchOrder so a placeholder can never be opened as a file.
      if (remote()) {
        for (const id of index.dirs) {
          const children = index.byPath.get(id)!.children!;
          if (!children.length) children.push({ id: id + "/", label: loading() ? "读取中…" : error() ? "未读取到文件" : "空文件夹", disabled: true });
        }
      }
      return index;
    }), selected, remote, loading, error, watchError, truncated,
    refresh, refreshAfterWrite, writtenPath: () => listing().reveal,
    preview, previewError, forcePreview: () => forcePath.set(selected() ?? ""),
  };
}
