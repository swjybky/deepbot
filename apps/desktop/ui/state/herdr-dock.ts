import { fileMachine } from "../features/herdr/dock/herdr-remote-files";
import { computed, signal, untracked } from "nsh";
import { arrayOf, errorMessage, isRecord, number, string } from "../../../../packages/agent/src/wire-values";
import { readLocalJson, writeLocalJson } from "./local-json";
import { notify } from "./feedback";
import {
  herdrBridgeFetchJson,
  herdrRpc,
  herdrWorkspaces,
  selectedHerdrArchive,
  selectedHerdrPane,
  selectedHerdrWorkspaceId,
} from "./herdr";

export type HerdrDockKind = "changes" | "browser" | "files" | "terminal";

export interface HerdrDockTab {
  id: string;
  kind: "browser" | "terminal";
  title: string;
  url?: string;
  html?: string | undefined;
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
  dataUrl?: string;
  content: string;
  path: string;
  size: number;
  truncated: boolean;
  binary: boolean;
  tooLarge: boolean;
}

export type HerdrDockIntent =
  | { kind: "openFile"; path: string; line?: number; endLine?: number; collapseTree?: boolean; external?: boolean }
  | { kind: "revealInTree"; path: string }
  | { kind: "openBrowser"; url: string; html?: string; newTab?: boolean; label?: string }
  | { kind: "openChanges"; filePath?: string; staged?: boolean; subView?: "git" | "ai" }
  | { kind: "openTerminal"; focusAgent?: boolean }
  | { kind: "projectSearch" }
  | { kind: "focusFileSearch" }
  | { kind: "openBranchPicker" };

export interface HerdrReplyQuote {
  text: string;
  source?: "chat" | "file" | "diff" | "terminal" | "browser";
  filePath?: string;
  startLine?: number;
  endLine?: number;
  isDiff?: boolean;
  language?: string;
}

export interface HerdrFileReference {
  id: string;
  path: string;
  label: string;
  kind: "file" | "codeRange" | "diffRange" | "webPage" | "webElement";
  startLine?: number;
  endLine?: number;
  snippet?: string;
}

export interface HerdrDockFilesState {
  selectedPath: string | null;
  expandedDirs: string[];
  explorerOpen: boolean;
  projectSearch?: boolean;
  jump?: { line: number; endLine: number; id: number } | undefined;
  searchRequest: number;
  revealRequest: number;
}

export interface HerdrDockWorkspaceState {
  scopeKey: string;
  open: boolean;
  focused: boolean;
  activeSection: HerdrDockKind;
  files: HerdrDockFilesState;
  tabs: HerdrDockTab[];
  activeIds: Partial<Record<HerdrDockTab["kind"], string>>;
}

const dockOwner = computed(() => {
  // Selecting an archive leaves the previously active live pane selected in the background.
  const archive = selectedHerdrArchive();
  const pane = archive ? undefined : selectedHerdrPane();
  const id = archive ? archive.workspace_id : pane?.workspace_id || selectedHerdrWorkspaceId();
  const workspace = id ? herdrWorkspaces().find((ws) => ws.workspace_id === id) : !archive ? herdrWorkspaces()[0] : undefined;
  const workspaceId = id || workspace?.workspace_id || "";
  // A remote core's cwd may coincide with an unrelated directory on this machine.
  const machine = fileMachine(pane?.pane_id, workspace?.machine_id, workspaceId, pane?.machine_id);
  const cwd = archive?.cwd || archive?.folder || pane?.cwd || workspace?.cwd || "";
  return { workspaceId, cwd, machine };
});

export const activeHerdrDockWorkspaceId = computed(() => dockOwner().workspaceId);
export const activeHerdrMachineId = computed(() => dockOwner().machine);
export const activeHerdrFilesCwd = computed(() => dockOwner().cwd);
export const activeHerdrDockCwd = computed(() => activeHerdrMachineId() ? "" : activeHerdrFilesCwd());
export const activeHerdrDockScope = computed(() => JSON.stringify([activeHerdrDockWorkspaceId(), activeHerdrFilesCwd(), ...(activeHerdrMachineId() ? [activeHerdrMachineId()] : [])]));

export const DEFAULT_DOCK_WIDTH = 480;
const WIDTH_KEY = "deepbot:herdr:dockWidth";
const PINS_KEY = "deepbot:herdr:dockPins";
export const herdrDockWidth = signal(DEFAULT_DOCK_WIDTH);
const pinnedScopes = signal<string[]>([]);
void readLocalJson(WIDTH_KEY, number).then((width) => {
  if (width !== undefined) herdrDockWidth.set(Math.max(320, width));
});
void readLocalJson(PINS_KEY, arrayOf(string)).then((keys) => {
  if (keys) pinnedScopes.set(keys);
});

export function saveHerdrDockWidth(width: number) {
  const value = Math.max(320, Math.round(width));
  herdrDockWidth.set(value);
  writeLocalJson(WIDTH_KEY, value);
}

export const herdrDockPinned = computed(() => pinnedScopes().includes(activeHerdrDockScope()));

export function toggleHerdrDockPin() {
  const key = activeHerdrDockScope();
  const next = herdrDockPinned() ? pinnedScopes().filter((k) => k !== key) : [...pinnedScopes(), key];
  patchWorkspace({ open: true });
  pinnedScopes.set(next);
  writeLocalJson(PINS_KEY, next);
}

const workspaces = signal(new Map<string, HerdrDockWorkspaceState>());
export const herdrDockWorkspace = computed<HerdrDockWorkspaceState>(() => {
  const scopeKey = activeHerdrDockScope();
  return workspaces().get(scopeKey) ?? {
    scopeKey,
    open: herdrDockPinned(),
    focused: false,
    activeSection: "files",
    files: { selectedPath: null, expandedDirs: [], explorerOpen: true, searchRequest: 0, revealRequest: 0 },
    tabs: [],
    activeIds: {},
  };
});
export const herdrDockOpen = computed(() => herdrDockWorkspace().open);
export const herdrDockFocused = computed(() => herdrDockWorkspace().focused);
export const activeHerdrDockSection = computed(() => herdrDockWorkspace().activeSection);
export const herdrDockFilesState = computed(() => herdrDockWorkspace().files);
export const herdrDockTabs = computed(() => herdrDockWorkspace().tabs);
export const activeHerdrDockTabId = computed(() => {
  const kind = activeHerdrDockSection();
  return kind === "terminal" || kind === "browser" ? herdrDockWorkspace().activeIds[kind] : undefined;
});

function patchWorkspace(patch: Partial<HerdrDockWorkspaceState>, state = untracked(herdrDockWorkspace)) {
  workspaces.update((all) => new Map(all).set(state.scopeKey, { ...state, ...patch }));
}

export function patchHerdrDockFiles(patch: Partial<HerdrDockFilesState>) {
  const files = untracked(herdrDockFilesState);
  const changed = "selectedPath" in patch && patch.selectedPath !== files.selectedPath;
  patchWorkspace({ files: { ...files, ...(changed ? { jump: undefined } : {}), ...patch } });
}

export function toggleHerdrDock() {
  patchWorkspace({ open: !untracked(herdrDockOpen), focused: false });
}

export function toggleHerdrDockFocus() {
  patchWorkspace({ open: true, focused: !untracked(herdrDockFocused) });
}

let tabSeq = 0;
let jumpSeq = 0;

export function openHerdrDockKind(kind: HerdrDockKind, opts: { forceNew?: boolean; toggleIfActive?: boolean; url?: string; html?: string | undefined; label?: string } = {}) {
  const state = untracked(herdrDockWorkspace);
  if (opts.toggleIfActive && state.open && state.activeSection === kind) {
    toggleHerdrDock();
    return;
  }
  const patch: Partial<HerdrDockWorkspaceState> = { open: true, activeSection: kind };
  if (kind === "browser" || kind === "terminal") {
    const previous = state.activeIds[kind];
    if (!previous || opts.forceNew) {
      const id = `dock-${++tabSeq}`;
      const title = opts.label || (kind === "browser" ? "Browser" : "Terminal");
      const tab: HerdrDockTab = { id, title, kind, html: opts.html, ...(opts.url ? { url: opts.url } : {}) };
      patch.tabs = [...state.tabs, tab];
      patch.activeIds = { ...state.activeIds, [kind]: id };
    } else if (opts.url) {
      const url = opts.url;
      patch.tabs = state.tabs.map((tab) => tab.id === previous ? { ...tab, url, html: opts.html } : tab);
    }
  }
  patchWorkspace(patch);
}

export function dispatchHerdrDockIntent(intent: HerdrDockIntent) {
  switch (intent.kind) {
    case "projectSearch":
      if (!activeHerdrDockCwd()) return notify("info", "请先选择本机工作区");
      return patchWorkspace({ open: true, activeSection: "files", files: { ...untracked(herdrDockFilesState), projectSearch: true } });
    case "openBrowser":
      return openHerdrDockKind("browser", { url: intent.url, html: intent.html, forceNew: !!intent.newTab, label: intent.label ?? "" });
    case "openChanges":
    case "openBranchPicker":
      return openHerdrDockKind("changes");
    case "openTerminal":
      return openHerdrDockKind("terminal");
    default: {
      const files = { ...untracked(herdrDockFilesState), explorerOpen: true };
      if (intent.kind === "focusFileSearch") {
        files.searchRequest++;
      } else {
        files.projectSearch = false;
        files.jump = intent.kind === "openFile" && intent.line
          ? { id: ++jumpSeq, line: intent.line, endLine: intent.endLine ?? intent.line } : undefined;
        files.selectedPath = intent.path;
        if (intent.kind === "revealInTree") files.revealRequest++;
        else files.explorerOpen = !intent.collapseTree;
      }
      patchWorkspace({ open: true, activeSection: "files", files });
    }
  }
}

export function selectHerdrDockTab(tab: HerdrDockTab) {
  patchWorkspace({ activeIds: { ...untracked(herdrDockWorkspace).activeIds, [tab.kind]: tab.id } });
}

export function updateHerdrDockTab(id: string, patch: Partial<Pick<HerdrDockTab, "title" | "url" | "paneId" | "html">>) {
  // Terminal creation can finish after switching workspaces. Keep its pane id with the original owner.
  for (const state of untracked(workspaces).values()) {
    if (!state.tabs.some((tab) => tab.id === id)) continue;
    patchWorkspace({ tabs: state.tabs.map((tab) => tab.id === id ? { ...tab, ...patch } : tab) }, state);
    return;
  }
}

export function closeHerdrDockTab(tab: HerdrDockTab) {
  const state = untracked(herdrDockWorkspace);
  const tabs = state.tabs.filter((t) => t.id !== tab.id);
  if (state.activeIds[tab.kind] !== tab.id) {
    patchWorkspace({ tabs });
    return;
  }
  const next = tabs.find((t) => t.kind === tab.kind);
  const activeIds = { ...state.activeIds, [tab.kind]: next?.id };
  if (next) patchWorkspace({ tabs, activeIds });
  else {
    const open = untracked(herdrDockPinned);
    patchWorkspace({ tabs, activeIds, activeSection: "files", open, focused: open && state.focused });
  }
}

export const herdrDockChangesBadge = signal({ cwd: "", count: 0 });

export async function fetchWorkspaceGitStatus(cwd: string): Promise<WorkspaceGitStatus> {
  const res = await herdrBridgeFetchJson(`/api/herdr/workspace/git/status?cwd=${encodeURIComponent(cwd)}`);
  if (typeof res.error === "string") throw new Error(res.error);
  const status = {
    isGitRepo: res.isGitRepo === true,
    branch: typeof res.branch === "string" ? res.branch : null,
    upstream: typeof res.upstream === "string" ? res.upstream : null,
    ahead: typeof res.ahead === "number" ? res.ahead : 0,
    behind: typeof res.behind === "number" ? res.behind : 0,
    staged: Array.isArray(res.staged) ? (res.staged as GitFileChange[]) : [],
    unstaged: Array.isArray(res.unstaged) ? (res.unstaged as GitFileChange[]) : [],
    conflicted: Array.isArray(res.conflicted) ? (res.conflicted as GitFileChange[]) : [],
  };
  if (cwd === untracked(activeHerdrDockCwd)) {
    const paths = [...status.staged, ...status.unstaged, ...status.conflicted].map((change) => change.path);
    herdrDockChangesBadge.set({ cwd, count: new Set(paths).size });
  }
  return status;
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
