import { computed, effect, signal, untracked } from "nsh";
import { herdrBridge, herdrBridgeFetchJson } from "../../../state/herdr";
import {
  activeHerdrDockCwd, activeHerdrDockSection, herdrDockFilesState, herdrDockOpen,
  type WorkspaceFileEntry, type WorkspaceFileContent,
} from "../../../state/herdr-dock";
import { readLocalJson, writeLocalJson } from "../../../state/local-json";
import { indexTree } from "./herdr-files";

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
  const { kind, ...args } = operation;
  const res = await herdrBridgeFetchJson(base + "file/" + kind, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, ...args }),
  });
  if (res.ok !== true) throw new Error(String(res.error || "文件操作失败"));
}

export function workspaceFiles() {
  const active = computed(() => herdrDockOpen() && activeHerdrDockSection() === "files" && !!activeHerdrDockCwd());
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
  let previewCwd = "";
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

  effect(() => {
    if (!active() || !herdrBridge()) return;
    const cwd = encodeURIComponent(activeHerdrDockCwd());
    const query = "cwd=" + cwd + "&hidden=" + Number(showHidden()) + "&refresh=" + Number(revision() > 0);
    let stale = false;
    loading.set(true);
    error.set("");
    void herdrBridgeFetchJson(base + "tree?" + query).then(res => {
      if (stale) return;
      if (!Array.isArray(res.entries)) throw new Error(String(res.error || "读取目录失败"));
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
    const cwd = activeHerdrDockCwd();
    if (cwd !== previewCwd || path !== untracked(forcePath)) forcePath.set("");
    if (cwd !== previewCwd || !path || path !== untracked(preview)?.path) preview.set(null);
    previewCwd = cwd;
    previewError.set("");
    if (!path || !active() || !herdrBridge()) return;
    fileRevision();
    const query = "cwd=" + encodeURIComponent(cwd) + "&path=" + encodeURIComponent(path)
      + (forcePath() === path ? "&maxBytes=5242880" : "");
    let stale = false;
    void herdrBridgeFetchJson(base + "file?" + query).then(res => {
      if (stale) return;
      if (res.path !== path || typeof res.content !== "string") throw new Error(String(res.error || "读取文件失败"));
      preview.set({
        path, content: res.content, size: Number(res.size), tooLarge: res.tooLarge === true,
        truncated: res.truncated === true, binary: res.binary === true,
      });
    }).catch(err => {
      if (stale) return;
      preview.set(null);
      previewError.set(String(err));
    });
    return () => { stale = true; };
  });

  effect(() => {
    if (!active()) return;
    const bridge = herdrBridge();
    if (!bridge || typeof WebSocket === "undefined") return;
    const url = bridge.url.replace(/^http/, "ws") + "/ws/herdr/workspace?cwd="
      + encodeURIComponent(activeHerdrDockCwd()) + "&hidden=" + Number(showHidden())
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
    index: computed(() => indexTree(listing().entries)), selected, loading, error, watchError, truncated,
    refresh, refreshAfterWrite, writtenPath: () => listing().reveal,
    preview, previewError, forcePreview: () => forcePath.set(selected() ?? ""),
  };
}
