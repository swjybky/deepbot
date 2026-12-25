import { signal, untracked } from "nsh";
import { number, oneOf, recordOf, shape } from "../../../../../packages/agent/src/wire-values";
import { readLocalJson, writeLocalJson } from "../../state/local-json";

export type HerdrWorkspaceExpandState = "expanded" | "collapsed";

export interface HerdrWorkspaceTreeMemory {
  version: 1;
  /** 仅记录用户显式展开或折叠过的活动空间（workspace_id -> 状态） */
  workspaces: Record<string, HerdrWorkspaceExpandState>;
  /** 仅记录用户显式展开或折叠过的历史已关闭空间（closed key -> 状态） */
  closedWorkspaces: Record<string, HerdrWorkspaceExpandState>;
}

export const HERDR_WORKSPACE_TREE_STORAGE_KEY = "herdrWorkspaceTree";

const expandStateGuard = oneOf("expanded", "collapsed");
const savedTreeShape = shape(
  {},
  {
    version: number,
    workspaces: recordOf(expandStateGuard),
    closedWorkspaces: recordOf(expandStateGuard),
  }
);

export function emptyHerdrWorkspaceTreeMemory(): HerdrWorkspaceTreeMemory {
  return {
    version: 1,
    workspaces: {},
    closedWorkspaces: {},
  };
}

function normalizeKey(raw: string): string {
  return raw.trim();
}

function sanitizeStateMap(raw: Record<string, HerdrWorkspaceExpandState> | undefined): Record<string, HerdrWorkspaceExpandState> {
  if (!raw) return {};
  const next: Record<string, HerdrWorkspaceExpandState> = {};
  for (const [key, value] of Object.entries(raw)) {
    const clean = normalizeKey(key);
    if (!clean) continue;
    if (value === "expanded" || value === "collapsed") {
      next[clean] = value;
    }
  }
  return next;
}

export function parseHerdrWorkspaceTreeMemory(raw: unknown): HerdrWorkspaceTreeMemory {
  if (!savedTreeShape(raw)) return emptyHerdrWorkspaceTreeMemory();
  return {
    version: 1,
    workspaces: sanitizeStateMap(raw.workspaces),
    closedWorkspaces: sanitizeStateMap(raw.closedWorkspaces),
  };
}

/**
 * 合并异步 Storage 恢复结果与加载完成前的本地手动操作，避免旧快照覆盖用户在启动初期刚点下的折叠/展开。
 */
export function mergeHydratedTreeMemory(
  saved: HerdrWorkspaceTreeMemory,
  current: HerdrWorkspaceTreeMemory,
  dirtyWorkspaces: ReadonlySet<string>,
  dirtyClosedWorkspaces: ReadonlySet<string>
): HerdrWorkspaceTreeMemory {
  const workspaces: Record<string, HerdrWorkspaceExpandState> = { ...saved.workspaces };
  for (const wsId of dirtyWorkspaces) {
    if (Object.hasOwn(current.workspaces, wsId)) {
      workspaces[wsId] = current.workspaces[wsId]!;
    }
  }
  const closedWorkspaces: Record<string, HerdrWorkspaceExpandState> = { ...saved.closedWorkspaces };
  for (const key of dirtyClosedWorkspaces) {
    if (Object.hasOwn(current.closedWorkspaces, key)) {
      closedWorkspaces[key] = current.closedWorkspaces[key]!;
    }
  }
  return { version: 1, workspaces, closedWorkspaces };
}

/**
 * 解析活动空间是否折叠：
 * - 搜索过滤中临时展开以展示命中项（不改写持久记忆）
 * - 有用户显式记录时严格遵循记录
 * - 首次出现且尚无记录的新空间默认展开，便于用户直接看到新空间内会话或空态引导
 */
export function resolveLiveWorkspaceCollapsed(
  state: HerdrWorkspaceTreeMemory,
  wsId: string,
  opts?: { searchActive?: boolean }
): boolean {
  if (opts?.searchActive) return false;
  const clean = normalizeKey(wsId);
  if (!clean) return false;
  const recorded = Object.hasOwn(state.workspaces, clean) ? state.workspaces[clean] : undefined;
  if (recorded === "collapsed") return true;
  if (recorded === "expanded") return false;
  return false;
}

/**
 * 解析历史已关闭空间是否展开：
 * - 搜索过滤中临时展开（不改写持久记忆）
 * - 有用户显式记录时严格遵循记录
 * - 首次出现且尚无记录时默认折叠（仅当前选中了该空间内归档对话时默认展开）
 */
export function resolveClosedWorkspaceOpen(
  state: HerdrWorkspaceTreeMemory,
  key: string,
  opts?: { searchActive?: boolean; hasSelected?: boolean }
): boolean {
  if (opts?.searchActive) return true;
  const clean = normalizeKey(key);
  if (!clean) return Boolean(opts?.hasSelected);
  const recorded = Object.hasOwn(state.closedWorkspaces, clean) ? state.closedWorkspaces[clean] : undefined;
  if (recorded === "expanded") return true;
  if (recorded === "collapsed") return false;
  return Boolean(opts?.hasSelected);
}

export function setLiveWorkspaceMemory(
  state: HerdrWorkspaceTreeMemory,
  wsId: string,
  nextState: HerdrWorkspaceExpandState
): HerdrWorkspaceTreeMemory {
  const clean = normalizeKey(wsId);
  if (!clean || state.workspaces[clean] === nextState) return state;
  return {
    ...state,
    workspaces: {
      ...state.workspaces,
      [clean]: nextState,
    },
  };
}

export function setClosedWorkspaceMemory(
  state: HerdrWorkspaceTreeMemory,
  key: string,
  nextState: HerdrWorkspaceExpandState
): HerdrWorkspaceTreeMemory {
  const clean = normalizeKey(key);
  if (!clean || state.closedWorkspaces[clean] === nextState) return state;
  return {
    ...state,
    closedWorkspaces: {
      ...state.closedWorkspaces,
      [clean]: nextState,
    },
  };
}

const treeMemory = signal<HerdrWorkspaceTreeMemory>(emptyHerdrWorkspaceTreeMemory());
const expandedMore = signal<Record<string, boolean>>({});
let hydrated = false;
const dirtyWorkspaces = new Set<string>();
const dirtyClosedWorkspaces = new Set<string>();

void readLocalJson(HERDR_WORKSPACE_TREE_STORAGE_KEY, savedTreeShape).then((saved) => {
  hydrated = true;
  if (!saved) {
    dirtyWorkspaces.clear();
    dirtyClosedWorkspaces.clear();
    return;
  }
  const parsed = parseHerdrWorkspaceTreeMemory(saved);
  const current = untracked(treeMemory);
  const merged = mergeHydratedTreeMemory(parsed, current, dirtyWorkspaces, dirtyClosedWorkspaces);
  treeMemory.set(merged);
  if (dirtyWorkspaces.size > 0 || dirtyClosedWorkspaces.size > 0) {
    writeLocalJson(HERDR_WORKSPACE_TREE_STORAGE_KEY, merged);
  }
  dirtyWorkspaces.clear();
  dirtyClosedWorkspaces.clear();
});

function persistTreeMemory(next: HerdrWorkspaceTreeMemory) {
  treeMemory.set(next);
  writeLocalJson(HERDR_WORKSPACE_TREE_STORAGE_KEY, next);
}

export function isLiveWorkspaceCollapsed(wsId: string, opts?: { searchActive?: boolean }): boolean {
  return resolveLiveWorkspaceCollapsed(treeMemory(), wsId, opts);
}

export function setLiveWorkspaceExpanded(wsId: string, expanded: boolean): void {
  const clean = normalizeKey(wsId);
  if (!clean) return;
  const cur = untracked(treeMemory);
  const next = setLiveWorkspaceMemory(cur, clean, expanded ? "expanded" : "collapsed");
  if (!hydrated) dirtyWorkspaces.add(clean);
  if (next !== cur) persistTreeMemory(next);
}

export function toggleLiveWorkspaceCollapsed(wsId: string): void {
  const clean = normalizeKey(wsId);
  if (!clean) return;
  const cur = untracked(treeMemory);
  const collapsed = resolveLiveWorkspaceCollapsed(cur, clean);
  const next = setLiveWorkspaceMemory(cur, clean, collapsed ? "expanded" : "collapsed");
  if (!hydrated) dirtyWorkspaces.add(clean);
  persistTreeMemory(next);
}

export function isClosedWorkspaceOpen(
  key: string,
  opts?: { searchActive?: boolean; hasSelected?: boolean }
): boolean {
  return resolveClosedWorkspaceOpen(treeMemory(), key, opts);
}

export function toggleClosedWorkspaceOpen(key: string, opts?: { hasSelected?: boolean }): void {
  const clean = normalizeKey(key);
  if (!clean) return;
  const cur = untracked(treeMemory);
  const open = resolveClosedWorkspaceOpen(cur, clean, opts);
  const next = setClosedWorkspaceMemory(cur, clean, open ? "collapsed" : "expanded");
  if (!hydrated) dirtyClosedWorkspaces.add(clean);
  persistTreeMemory(next);
}

export function isWorkspaceExpandedMore(wsId: string): boolean {
  const clean = normalizeKey(wsId);
  return clean ? Boolean(expandedMore()[clean]) : false;
}

export function toggleWorkspaceExpandedMore(wsId: string): void {
  const clean = normalizeKey(wsId);
  if (!clean) return;
  const cur = untracked(expandedMore);
  expandedMore.set({
    ...cur,
    [clean]: !cur[clean],
  });
}
