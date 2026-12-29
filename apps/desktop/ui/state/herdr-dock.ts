import { governBrowserTabs } from "../features/herdr/dock/browser-sleep";
import { fileMachine } from "../features/herdr/dock/herdr-remote-files";
import { computed, signal, untracked } from "nsh";
import { arrayOf, errorMessage, isRecord, number, string } from "../../../../packages/agent/src/wire-values";
import { readLocalJson, writeLocalJson } from "./local-json";
import { notify } from "./feedback";
import {
  herdrBridgeFetchJson,
  herdrAllPanes,
  isPendingHerdrPaneId,
  resolvePaneAgent,
  herdrWorkspaces,
  selectedHerdrArchive,
  selectedHerdrPane,
  selectedHerdrWorkspaceId,
} from "./herdr";

export type HerdrDockKind = "changes" | "browser" | "files" | "terminal" | "outputs" | "subagents";

export interface HerdrDockTab {
  id: string;
  kind: "browser" | "terminal";
  title: string;
  url?: string;
  preview?: boolean;
  pinned?: boolean;
  sleeping?: boolean;
  hiddenAt?: number | undefined;
  audio?: boolean;
  paneId?: string;
  terminal?: {
    owner: string;
    slot: "agent" | number;
    cwd: string;
    workspaceId: string;
    renamed?: boolean;
    spawning?: boolean;
    error?: string;
  };
}

export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
  originalPath?: string;
}

export interface WorkspaceGitStatus {
  isGitRepo: boolean;
  rebasing: boolean;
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
  | { kind: "openBrowser"; url: string; preview?: boolean; newTab?: boolean; label?: string }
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
  closedPages?: HerdrDockTab[];
  activeIds: Record<string, string | undefined>;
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
export const terminalOwner = computed(() => selectedHerdrArchive() ? "" : selectedHerdrPane()?.pane_id ?? "");
// Two agents can share the same cwd. Keep their active shell and tab strips separate.
const tabGroup = (tab: HerdrDockTab) => tab.terminal ? "terminal:" + tab.terminal.owner : "browser";
export const herdrDockTabs = computed(() => herdrDockWorkspace().tabs.filter(tab =>
  !tab.terminal || tab.terminal.owner === terminalOwner()
));
export const mountedTerminals = computed(() => [...workspaces().values()].flatMap(state =>
  state.tabs.filter(tab => tab.terminal)
));
export const activeHerdrDockTabId = computed(() => {
  const kind = activeHerdrDockSection();
  if (kind === "browser") return herdrDockWorkspace().activeIds.browser;
  if (kind !== "terminal") return;
  return herdrDockWorkspace().activeIds["terminal:" + terminalOwner()];
});

function patchWorkspace(patch: Partial<HerdrDockWorkspaceState>, state = untracked(herdrDockWorkspace)) {
  const next = { ...state, ...patch };
  const active = next.open && next.activeSection === "browser" ? next.activeIds.browser : undefined;
  next.tabs = governBrowserTabs(next.tabs, active, Date.now());
  if (next.tabs !== state.tabs || Object.keys(patch).length) {
    workspaces.update(all => new Map(all).set(state.scopeKey, next));
  }
}

export function expireBrowserTabs() {
  patchWorkspace({});
}

export function toggleBrowserPin(id: string) {
  const { tabs } = untracked(herdrDockWorkspace);
  const page = tabs.find(t => t.kind === "browser" && t.id === id);
  if (!page) return;
  if (!page.pinned && tabs.filter(t => t.pinned).length >= 16) return notify("info", "最多固定 16 个网页");
  patchWorkspace({ tabs: tabs.map(t => t === page ? { ...t, pinned: !t.pinned } : t) });
}

export function restoreBrowserTab() {
  const state = untracked(herdrDockWorkspace);
  const [page, ...closedPages] = state.closedPages ?? [];
  if (!page) return;
  const id = "dock-" + ++tabSeq;
  patchWorkspace({
    open: true, activeSection: "browser", activeIds: { ...state.activeIds, browser: id },
    tabs: [...state.tabs, { ...page, id }], closedPages,
  });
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

export function openHerdrDockKind(kind: HerdrDockKind, opts: { forceNew?: boolean; toggleIfActive?: boolean; url?: string; preview?: boolean; label?: string } = {}) {
  const state = untracked(herdrDockWorkspace);
  if (opts.toggleIfActive && state.open && state.activeSection === kind) {
    toggleHerdrDock();
    return;
  }
  const patch: Partial<HerdrDockWorkspaceState> = { open: true, activeSection: kind };
  if (kind === "terminal") {
    const owner = untracked(terminalOwner);
    const tabs = untracked(herdrDockTabs).filter(tab => tab.terminal);
    if (!tabs.length || opts.forceNew) {
      const slot = owner && !tabs.length ? "agent" : 1 + Math.max(0, ...tabs.map(tab => Number(tab.terminal?.slot) || 0));
      const id = `dock-${++tabSeq}`;
      const title = slot === "agent" ? (resolvePaneAgent(untracked(selectedHerdrPane)) ? "Agent" : "当前终端") : `终端 ${slot}`;
      patch.tabs = [...state.tabs, {
        id, title, kind, ...(slot === "agent" ? { paneId: owner } : {}),
        terminal: { owner, slot, cwd: untracked(activeHerdrFilesCwd), workspaceId: untracked(activeHerdrDockWorkspaceId) },
      }];
      patch.activeIds = { ...state.activeIds, ["terminal:" + owner]: id };
    }
  } else if (kind === "browser") {
    const previous = state.activeIds.browser;
    if (!previous || opts.forceNew || (opts.url && state.tabs.some(t => t.id === previous && t.pinned))) {
      const id = `dock-${++tabSeq}`;
      const tab: HerdrDockTab = { id, title: opts.label || "新标签页", kind, preview: !!opts.preview, ...(opts.url ? { url: opts.url } : {}) };
      patch.tabs = [...state.tabs, tab];
      patch.activeIds = { ...state.activeIds, browser: id };
    } else if (opts.url) {
      const url = opts.url;
      patch.tabs = state.tabs.map((tab) => tab.id === previous ? { ...tab, url, preview: !!opts.preview } : tab);
    }
  }
  patchWorkspace(patch);
}

type ReviewRequest = Extract<HerdrDockIntent, { kind: "openChanges" | "openBranchPicker" }>;
export const pendingReview = signal<{ scope: string; intent: ReviewRequest } | null>(null);

export function dispatchHerdrDockIntent(intent: HerdrDockIntent) {
  switch (intent.kind) {
    case "projectSearch":
      if (!activeHerdrDockCwd()) return notify("info", "请先选择本机工作区");
      return patchWorkspace({ open: true, activeSection: "files", files: { ...untracked(herdrDockFilesState), projectSearch: true } });
    case "openBrowser":
      return openHerdrDockKind("browser", { url: intent.url, preview: !!intent.preview, forceNew: !!intent.newTab, label: intent.label ?? "" });
    case "openChanges":
    case "openBranchPicker":
      pendingReview.set({ scope: activeHerdrDockScope(), intent });
      return openHerdrDockKind("changes");
    case "openTerminal": {
      openHerdrDockKind("terminal");
      const agent = untracked(herdrDockTabs).find(tab => tab.terminal?.slot === "agent");
      if (intent.focusAgent && agent) selectHerdrDockTab(agent);
      return;
    }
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
  patchWorkspace({ activeIds: { ...untracked(herdrDockWorkspace).activeIds, [tabGroup(tab)]: tab.id } });
}

export function updateHerdrDockTab(id: string, patch: Partial<Pick<HerdrDockTab, "title" | "url" | "paneId" | "preview" | "terminal" | "audio">>) {
  // Terminal creation can finish after switching workspaces. Keep its pane id with the original owner.
  for (const state of untracked(workspaces).values()) {
    if (!state.tabs.some((tab) => tab.id === id)) continue;
    patchWorkspace({ tabs: state.tabs.map((tab) => tab.id === id ? { ...tab, ...patch } : tab) }, state);
    return;
  }
}

export function closeHerdrDockTab(tab: HerdrDockTab) {
  if (tab.terminal?.slot === "agent" || tab.terminal?.spawning) return;
  const state = [...untracked(workspaces).values()].find(ws => ws.tabs.some(t => t.id === tab.id));
  const page = state?.tabs.find(t => t.id === tab.id);
  if (!state || !page || page.pinned) return;
  const closed = page.kind === "browser" ? {
    closedPages: [{ ...page, audio: false }, ...(state.closedPages ?? [])].slice(0, 20),
  } : {};
  const tabs = state.tabs.filter((t) => t.id !== tab.id);
  const group = tabGroup(tab);
  if (state.activeIds[group] !== tab.id) {
    patchWorkspace({ ...closed, tabs }, state);
    return;
  }
  const next = tabs.find(t => tabGroup(t) === group);
  const activeIds = { ...state.activeIds, [group]: next?.id };
  if (next || untracked(activeHerdrDockTabId) !== tab.id) {
    patchWorkspace({ ...closed, tabs, activeIds }, state);
  } else {
    const open = untracked(herdrDockPinned);
    patchWorkspace({ ...closed, tabs, activeIds, activeSection: "files", open, focused: open && state.focused }, state);
  }
}

export const herdrDockChangesBadge = signal({ cwd: "", count: 0 });

export async function fetchWorkspaceGitStatus(cwd: string): Promise<WorkspaceGitStatus> {
  const res = await herdrBridgeFetchJson(`/api/herdr/workspace/git/status?cwd=${encodeURIComponent(cwd)}`);
  if (typeof res.error === "string") throw new Error(res.error);
  const status = {
    isGitRepo: res.isGitRepo === true,
    rebasing: res.rebasing === true,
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

// Only the owner appears in Herdr snapshots. The bridge owns shell teardown.
export function forgetClosedTerminals() {
  const live = new Set(herdrAllPanes().map(pane => pane.pane_id));
  for (const state of untracked(workspaces).values()) {
    const tabs = state.tabs.filter(tab => !tab.terminal?.owner || live.has(tab.terminal.owner));
    if (tabs.length === state.tabs.length) continue;
    const activeIds = { ...state.activeIds };
    for (const tab of state.tabs) {
      if (tab.terminal?.owner && !live.has(tab.terminal.owner)) delete activeIds[tabGroup(tab)];
    }
    patchWorkspace({ tabs, activeIds }, state);
  }
}

async function terminalRequest(route: string, body?: object) {
  const res = await herdrBridgeFetchJson("/api/herdr/terminal/" + route, body && {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (res.error) throw new Error(String(isRecord(res.error) ? res.error.message : res.error));
  return res;
}

export async function spawnHerdrDockTerminal(tab: HerdrDockTab) {
  const meta = tab.terminal;
  if (!meta || meta.slot === "agent" || tab.paneId || meta.spawning || isPendingHerdrPaneId(meta.owner)) return;
  updateHerdrDockTab(tab.id, { terminal: { ...meta, spawning: true, error: "" } });
  try {
    const { cwd, workspaceId, owner } = meta;
    const { pane } = await terminalRequest("spawn", { cwd, workspaceId, ...(owner ? { owner } : {}) });
    if (typeof pane !== "string" || !pane) throw new Error("创建侧边终端失败");
    updateHerdrDockTab(tab.id, { paneId: pane, terminal: { ...meta, spawning: false, error: "" } });
  } catch (err) {
    updateHerdrDockTab(tab.id, { terminal: { ...meta, spawning: false, error: errorMessage(err) } });
  }
}

// A foreground command can start or change while the confirmation is open.
// Only remove the tab after the bridge has rechecked the command and closed it.
export async function requestTerminalClose(tab: HerdrDockTab, confirm?: string): Promise<string | null> {
  if (!tab.terminal || tab.terminal.slot === "agent" || tab.terminal.spawning) return null;
  const pane = tab.paneId;
  if (pane) {
    if (!confirm) {
      const res = await terminalRequest("fg?pane=" + encodeURIComponent(pane));
      if (typeof res.process === "string" && res.process) return res.process;
      if (res.process !== null) throw new Error("无法检查前台进程");
    }
    const res = await terminalRequest("close", { pane, confirm });
    if (res.closed !== true) {
      if (typeof res.process === "string" && res.process) return res.process;
      throw new Error("关闭终端失败");
    }
  }
  closeHerdrDockTab(tab);
  return null;
}
