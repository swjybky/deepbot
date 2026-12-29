import { computed, signal, untracked } from "nsh";
import { errorMessage, isRecord } from "../../../../packages/agent/src/wire-values";
import { notify } from "./feedback";
import { herdrBridgeFetchJson, herdrRpc, herdrWorkspaces, selectedHerdrPane } from "./herdr";

export type HerdrDockKind = "changes" | "browser" | "files" | "terminal";

export interface HerdrDockTab {
  id: string;
  kind: HerdrDockKind;
  title: string;
  url?: string;
  paneId?: string;
}

export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
  originalPath?: string;
}

export interface WorkspaceGitStatus {
  isGitRepo: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  conflicted: GitFileChange[];
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
}

export interface WorkspaceFileContent {
  content: string;
  path: string;
  size: number;
  truncated: boolean;
  binary: boolean;
}

export const herdrDockOpen = signal(false);
export const herdrDockTabs = signal<HerdrDockTab[]>([]);
/** Empty string means the centered launcher view (Changes / Browser / Files / Terminal). */
export const herdrDockActiveTabId = signal("");

export const activeHerdrDockTab = computed<HerdrDockTab | undefined>(() => {
  const id = herdrDockActiveTabId();
  if (!id) return undefined;
  return herdrDockTabs().find((t) => t.id === id);
});

export const activeHerdrDockCwd = computed<string>(() => {
  return selectedHerdrPane()?.cwd || herdrWorkspaces()[0]?.cwd || "";
});

export const activeHerdrDockWorkspaceId = computed<string>(() => {
  return selectedHerdrPane()?.workspace_id || herdrWorkspaces()[0]?.workspace_id || "";
});

const TAB_DEFAULT_TITLES: Record<HerdrDockKind, string> = {
  changes: "Changes",
  browser: "Browser",
  files: "Files",
  terminal: "Terminal",
};

let tabSeq = 1;

export function toggleHerdrDock() {
  herdrDockOpen.set(!untracked(herdrDockOpen));
}

export function setHerdrDockOpen(open: boolean) {
  herdrDockOpen.set(open);
}

export function openHerdrDockLauncher() {
  herdrDockOpen.set(true);
  herdrDockActiveTabId.set("");
}

export function selectHerdrDockTab(id: string) {
  herdrDockOpen.set(true);
  herdrDockActiveTabId.set(id);
}

export function openHerdrDockKind(kind: HerdrDockKind, opts?: { forceNew?: boolean; toggleIfActive?: boolean; url?: string }) {
  const tabs = untracked(herdrDockTabs);
  const existing = !opts?.forceNew ? tabs.find((t) => t.kind === kind) : undefined;
  if (
    opts?.toggleIfActive &&
    untracked(herdrDockOpen) &&
    existing &&
    untracked(herdrDockActiveTabId) === existing.id
  ) {
    herdrDockOpen.set(false);
    return;
  }
  herdrDockOpen.set(true);
  if (existing) {
    if (opts?.url && kind === "browser") {
      updateHerdrDockTab(existing.id, { url: opts.url });
    }
    herdrDockActiveTabId.set(existing.id);
    return;
  }
  const sameKindCount = tabs.filter((t) => t.kind === kind).length;
  const baseTitle = TAB_DEFAULT_TITLES[kind];
  const title = sameKindCount > 0 ? `${baseTitle} ${sameKindCount + 1}` : baseTitle;
  const id = `dock-${kind}-${tabSeq++}`;
  const tab: HerdrDockTab = {
    id,
    kind,
    title,
    ...(opts?.url ? { url: opts.url } : {}),
  };
  herdrDockTabs.set([...tabs, tab]);
  herdrDockActiveTabId.set(id);
}

export function updateHerdrDockTab(id: string, patch: Partial<HerdrDockTab>) {
  herdrDockTabs.update((list) => list.map((t) => (t.id === id ? { ...t, ...patch } : t)));
}

export function closeHerdrDockTab(id: string) {
  const list = untracked(herdrDockTabs);
  const idx = list.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const next = list.filter((t) => t.id !== id);
  herdrDockTabs.set(next);
  if (untracked(herdrDockActiveTabId) === id) {
    const fallback = next[Math.min(idx, next.length - 1)]?.id ?? "";
    herdrDockActiveTabId.set(fallback);
  }
}

export async function fetchWorkspaceGitStatus(cwd: string): Promise<WorkspaceGitStatus> {
  const res = await herdrBridgeFetchJson(`/api/herdr/workspace/git/status?cwd=${encodeURIComponent(cwd)}`);
  if (typeof res.error === "string") throw new Error(res.error);
  return {
    isGitRepo: res.isGitRepo === true,
    branch: typeof res.branch === "string" ? res.branch : null,
    upstream: typeof res.upstream === "string" ? res.upstream : null,
    ahead: typeof res.ahead === "number" ? res.ahead : 0,
    behind: typeof res.behind === "number" ? res.behind : 0,
    staged: Array.isArray(res.staged) ? (res.staged as GitFileChange[]) : [],
    unstaged: Array.isArray(res.unstaged) ? (res.unstaged as GitFileChange[]) : [],
    conflicted: Array.isArray(res.conflicted) ? (res.conflicted as GitFileChange[]) : [],
  };
}

export async function fetchWorkspaceGitDiff(cwd: string, filePath: string, staged: boolean): Promise<string> {
  const qs = `cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(filePath)}&staged=${staged ? "1" : "0"}`;
  const res = await herdrBridgeFetchJson(`/api/herdr/workspace/git/diff?${qs}`);
  if (typeof res.error === "string") throw new Error(res.error);
  return typeof res.diff === "string" ? res.diff : "";
}

export async function workspaceGitAction(
  cwd: string,
  action: "stage" | "unstage" | "stage-all" | "unstage-all" | "discard" | "commit",
  extra: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const res = await herdrBridgeFetchJson(`/api/herdr/workspace/git/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, ...extra }),
    });
    if (typeof res.error === "string") throw new Error(res.error);
    return true;
  } catch (err) {
    notify("error", `Git 操作失败：${errorMessage(err)}`);
    return false;
  }
}

export async function fetchWorkspaceFiles(cwd: string, sub = "", hidden = false): Promise<WorkspaceFileEntry[]> {
  const qs = `cwd=${encodeURIComponent(cwd)}&sub=${encodeURIComponent(sub)}&hidden=${hidden ? "1" : "0"}`;
  const res = await herdrBridgeFetchJson(`/api/herdr/workspace/files?${qs}`);
  if (typeof res.error === "string") throw new Error(res.error);
  return Array.isArray(res.entries) ? (res.entries as WorkspaceFileEntry[]) : [];
}

export async function fetchWorkspaceFileContent(cwd: string, relPath: string): Promise<WorkspaceFileContent> {
  const qs = `cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(relPath)}`;
  const res = await herdrBridgeFetchJson(`/api/herdr/workspace/file?${qs}`);
  if (typeof res.error === "string") throw new Error(res.error);
  return {
    content: typeof res.content === "string" ? res.content : "",
    path: typeof res.path === "string" ? res.path : relPath,
    size: typeof res.size === "number" ? res.size : 0,
    truncated: res.truncated === true,
    binary: res.binary === true,
  };
}

function extractPaneId(res: Record<string, unknown>): string {
  const root = isRecord(res.root_pane) ? res.root_pane : isRecord(res.pane) ? res.pane : res;
  const id = root.pane_id ?? root.id;
  return typeof id === "string" ? id.trim() : "";
}

/** Spawns a companion shell pane in the active Herdr workspace for the right-side Terminal tab. */
export async function spawnHerdrDockTerminal(cwd: string, workspaceId: string): Promise<string> {
  let wsId = workspaceId.trim();
  const targetCwd = cwd.trim() || "/tmp";
  if (!wsId) {
    const created = await herdrRpc("workspace.create", {
      cwd: targetCwd,
      name: targetCwd.replace(/\/+$/, "").split("/").pop() || "workspace",
    });
    const paneId = extractPaneId(created);
    if (paneId) return paneId;
    const wsObj = isRecord(created.workspace) ? created.workspace : created;
    wsId = typeof wsObj.workspace_id === "string" ? wsObj.workspace_id : typeof wsObj.id === "string" ? wsObj.id : "";
  }
  if (!wsId) throw new Error("无法确定目标工作区");
  const createdTab = await herdrRpc("tab.create", {
    workspace_id: wsId,
    ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
    focus: false,
  });
  const paneId = extractPaneId(createdTab);
  if (!paneId) throw new Error("创建侧边终端失败");
  return paneId;
}
