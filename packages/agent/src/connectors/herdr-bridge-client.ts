import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { errorMessage, isRecord } from "../wire-values.ts";
import { isSafeAutoTrustPath } from "./herdr-startup.ts";
import { remoteWithin, validateRemoteFolder, type HerdrPathContext } from "./herdr-agents.ts";

export type HerdrBridgeConfig = {
  url: string;
  token: string;
};

export type HerdrSpacePaneSummary = {
  paneId: string;
  tabId: string;
  terminal: string;
  agent: string;
  status: string;
  title: string;
  cwd: string;
  sleeping?: boolean;
};

export type HerdrSpaceCounts = {
  total: number;
  working: number;
  blocked: number;
  done: number;
  idle: number;
};

export type HerdrSpaceView = {
  /** Full bridge workspace ID, e.g. `hc:sp1a2b3c`. */
  id: string;
  /** Bare core space key without `hc:`, e.g. `sp1a2b3c`. */
  spaceKey: string;
  name: string;
  /** Primary folder of the space. */
  folder?: string;
  /** Additional mounted folders (`extra_dirs`). */
  extraDirs: string[];
  /** Optional git worktree root when the space represents a worktree checkout. */
  worktreeRepoRoot?: string;
  /** Undefined for local spaces; remote machine name for remote spaces. */
  machine?: string;
  panes: HerdrSpacePaneSummary[];
  counts: HerdrSpaceCounts;
};

export type HerdrSpaceFolderAction = "add" | "remove" | "set";

export type HerdrSpaceMatchKind =
  | "explicit"
  | "main_exact"
  | "main_sub"
  | "extra_exact"
  | "extra_sub";

export type HerdrSpaceMatchResult = {
  matched?: HerdrSpaceView;
  matchKind?: HerdrSpaceMatchKind;
  ambiguous?: HerdrSpaceView[];
};

export type HerdrSpaceGitSummary = {
  cwd: string;
  isGitRepo: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  stagedCount: number;
  unstagedCount: number;
  conflictedCount: number;
  changedFiles: string[];
};

export type HerdrSpaceInspectPane = HerdrSpacePaneSummary & {
  recentMessages?: { kind: string; text: string }[];
};

export type HerdrBridgeAgentModel = {
  id: string;
  label?: string;
  efforts?: string[];
  defaultEffort?: string;
};

export type HerdrBridgeAgentModelsResult = {
  agent: string;
  models: HerdrBridgeAgentModel[];
  efforts: string[];
  currentModel?: string;
  currentEffort?: string;
  loading: boolean;
  supportsModel: boolean;
  supportsThinkingLevel: boolean;
};

export type HerdrSpaceInspectResult = {
  id: string;
  spaceKey: string;
  name: string;
  folder?: string;
  extraDirs: string[];
  machine?: string;
  counts: HerdrSpaceCounts;
  panes: HerdrSpaceInspectPane[];
  git?: HerdrSpaceGitSummary[];
};

const ADD_DIR_AGENTS = new Set(["claude", "codex", "agy", "omp", "grok"]);
const AGENT_PROGRAM_KIND: Record<string, string> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  agy: "agy",
  antigravity: "agy",
  "antigravity-cli": "agy",
  omp: "omp",
  grok: "grok",
};

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function shortFolderName(cwd: string): string {
  if (!cwd) return "";
  const cleaned = cwd.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

export function normalizeHerdrSpaceId(raw: string): { full: string; key: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("hc:")) {
    return { full: trimmed, key: trimmed.slice(3) };
  }
  return { full: `hc:${trimmed}`, key: trimmed };
}

function stripCorePrefix(id: string): string {
  return id.startsWith("hc:") ? id.slice(3) : id;
}

export function normalizeFolderKey(folder: string, homeDir?: string): string {
  let s = folder.trim().replace(/\\/g, "/");
  if (!s) return "";
  if (homeDir) {
    const normHome = homeDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (s === "~") s = normHome;
    else if (s.startsWith("~/")) s = `${normHome}/${s.slice(2)}`;
  }
  s = s.replace(/\/{2,}/g, "/");
  if (s === "/") return "/";
  if (/^[A-Za-z]:\/?$/.test(s)) return `${s[0]!.toLowerCase()}:/`;
  const trimmed = s.replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(trimmed) ? `${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}` : trimmed;
}

function isFolderWithin(root: string, target: string, homeDir?: string): boolean {
  const normRoot = normalizeFolderKey(root, homeDir);
  const normTarget = normalizeFolderKey(target, homeDir);
  if (!normRoot || !normTarget) return false;
  if (normRoot === normTarget) return true;
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  return normTarget.startsWith(prefix);
}

function countPanes(panes: readonly HerdrSpacePaneSummary[]): HerdrSpaceCounts {
  const counts: HerdrSpaceCounts = { total: panes.length, working: 0, blocked: 0, done: 0, idle: 0 };
  for (const pane of panes) {
    if (pane.status === "working") counts.working += 1;
    else if (pane.status === "blocked") counts.blocked += 1;
    else if (pane.status === "done") counts.done += 1;
    else counts.idle += 1;
  }
  return counts;
}

/** Parse Herdr bridge snapshot payload into structured HerdrSpaceView records. */
export function parseBridgeSpaces(rawSnapshot: unknown): HerdrSpaceView[] {
  if (!isRecord(rawSnapshot) || !Array.isArray(rawSnapshot.workspaces)) return [];
  const spaces: HerdrSpaceView[] = [];
  const byId = new Map<string, HerdrSpaceView>();

  for (const wsRaw of rawSnapshot.workspaces) {
    if (!isRecord(wsRaw)) continue;
    const id = str(wsRaw.workspace_id || wsRaw.id);
    if (!id) continue;
    const spaceKey = stripCorePrefix(id);
    const folder = str(wsRaw.folder || wsRaw.cwd || wsRaw.path) || undefined;
    const name = str(wsRaw.label || wsRaw.name || wsRaw.title) || (folder ? shortFolderName(folder) : "") || spaceKey;
    const machine = str(wsRaw.machine || wsRaw.machine_id) || undefined;
    const rawExtra = Array.isArray(wsRaw.extra_dirs)
      ? wsRaw.extra_dirs
      : Array.isArray(wsRaw.extraDirs)
        ? wsRaw.extraDirs
        : [];
    const extraDirs: string[] = [];
    const seenExtra = new Set<string>(folder ? [normalizeFolderKey(folder)] : []);
    for (const item of rawExtra) {
      const dir = str(item);
      if (!dir) continue;
      const key = normalizeFolderKey(dir);
      if (seenExtra.has(key)) continue;
      seenExtra.add(key);
      extraDirs.push(dir);
    }
    const worktreeRepoRoot = isRecord(wsRaw.worktree) ? str(wsRaw.worktree.repo_root) || undefined : undefined;
    const space: HerdrSpaceView = {
      id,
      spaceKey,
      name,
      ...(folder ? { folder } : {}),
      extraDirs,
      ...(worktreeRepoRoot ? { worktreeRepoRoot } : {}),
      ...(machine ? { machine } : {}),
      panes: [],
      counts: { total: 0, working: 0, blocked: 0, done: 0, idle: 0 },
    };
    spaces.push(space);
    byId.set(id, space);
  }

  const tabMeta = new Map<string, { title: string; status: string; workspaceId: string }>();
  if (Array.isArray(rawSnapshot.tabs)) {
    for (const tabRaw of rawSnapshot.tabs) {
      if (!isRecord(tabRaw)) continue;
      const tabId = str(tabRaw.tab_id || tabRaw.id);
      if (!tabId) continue;
      tabMeta.set(tabId, {
        title: str(tabRaw.label || tabRaw.title || tabRaw.name),
        status: str(tabRaw.agent_status),
        workspaceId: str(tabRaw.workspace_id),
      });
    }
  }

  const addPane = (
    paneRaw: Record<string, unknown>,
    fallbackWsId?: string,
    fallbackTabId?: string,
    fallbackTabTitle?: string,
    fallbackTabStatus?: string,
  ) => {
    const paneId = str(paneRaw.pane_id || paneRaw.id);
    if (!paneId) return;
    const tabId = str(paneRaw.tab_id) || fallbackTabId || "";
    const meta = tabId ? tabMeta.get(tabId) : undefined;
    const wsId = str(paneRaw.workspace_id) || meta?.workspaceId || fallbackWsId || "";
    const space = byId.get(wsId);
    if (!space) return;
    if (space.panes.some((pane) => pane.paneId === paneId)) return;
    const terminal = str(paneRaw.terminal_id) || stripCorePrefix(paneId);
    const agent = str(paneRaw.agent);
    const status = str(paneRaw.agent_status || meta?.status || fallbackTabStatus || "idle").toLowerCase() || "idle";
    const cwd = str(paneRaw.foreground_cwd || paneRaw.cwd || space.folder);
    const tabTitle = meta?.title || fallbackTabTitle || "";
    const title =
      str(paneRaw.turn_title || paneRaw.label || paneRaw.terminal_title_stripped || tabTitle || paneRaw.title) ||
      (agent ? `${agent} · ${shortFolderName(cwd) || terminal}` : shortFolderName(cwd) || terminal);
    space.panes.push({
      paneId,
      tabId,
      terminal,
      agent,
      status,
      title,
      cwd,
      ...(paneRaw.sleeping === true ? { sleeping: true } : {}),
    });
  };

  if (Array.isArray(rawSnapshot.panes)) {
    for (const paneRaw of rawSnapshot.panes) {
      if (isRecord(paneRaw)) addPane(paneRaw);
    }
  }

  for (const wsRaw of rawSnapshot.workspaces) {
    if (!isRecord(wsRaw) || !Array.isArray(wsRaw.tabs)) continue;
    const wsId = str(wsRaw.workspace_id || wsRaw.id);
    for (const tabRaw of wsRaw.tabs) {
      if (!isRecord(tabRaw) || !Array.isArray(tabRaw.panes)) continue;
      const tabId = str(tabRaw.tab_id || tabRaw.id);
      const tabTitle = str(tabRaw.label || tabRaw.title || tabRaw.name);
      const tabStatus = str(tabRaw.agent_status);
      for (const paneRaw of tabRaw.panes) {
        if (isRecord(paneRaw)) addPane(paneRaw, wsId, tabId, tabTitle, tabStatus);
      }
    }
  }

  for (const space of spaces) {
    space.counts = countPanes(space.panes);
  }
  return spaces;
}

/**
 * Resolve a target Herdr space on `query.machine` (`undefined` = local machine).
 * Explicit space lookup matches by full ID, bare spaceKey, or exact name.
 * Folder lookup prioritizes: main_exact > main_sub (including worktree root) > extra_exact > extra_sub.
 */
export function resolveSpaceMatch(
  spaces: readonly HerdrSpaceView[],
  query: { space?: string; cwd?: string; machine?: string; homeDir?: string },
): HerdrSpaceMatchResult {
  const targetMachine = query.machine?.trim() || undefined;
  const scoped = spaces.filter((s) => (targetMachine ? s.machine === targetMachine : !s.machine));
  const homeDir = query.homeDir;

  const explicit = query.space?.trim();
  if (explicit) {
    const bare = stripCorePrefix(explicit);
    const byId = scoped.find((s) => s.id === explicit || s.spaceKey === explicit || s.spaceKey === bare);
    if (byId) return { matched: byId, matchKind: "explicit" };
    const lower = explicit.toLowerCase();
    const byName = scoped.filter((s) => s.name.trim().toLowerCase() === lower);
    if (byName.length === 1) return { matched: byName[0]!, matchKind: "explicit" };
    if (byName.length > 1) return { ambiguous: byName };
    return {};
  }

  const rawCwd = query.cwd?.trim();
  if (!rawCwd) return {};
  const target = targetMachine ? rawCwd : normalizeFolderKey(rawCwd, homeDir);
  const matchesExact = (dir: string | undefined) =>
    Boolean(dir) &&
    (targetMachine
      ? remoteWithin(dir!, target) && remoteWithin(target, dir!)
      : normalizeFolderKey(dir!, homeDir) === target);
  const matchPrefixScore = (dir: string | undefined): number => {
    if (!dir) return 0;
    if (targetMachine) {
      return remoteWithin(dir, target) ? dir.length : 0;
    }
    if (!isFolderWithin(dir, target, homeDir)) return 0;
    return normalizeFolderKey(dir, homeDir).length;
  };

  // 1. Exact primary folder match
  const mainExact = scoped.filter((s) => matchesExact(s.folder) || matchesExact(s.worktreeRepoRoot));
  if (mainExact.length === 1) return { matched: mainExact[0]!, matchKind: "main_exact" };
  if (mainExact.length > 1) return { matched: mainExact[0]!, matchKind: "main_exact", ambiguous: mainExact };

  // 2. Subdirectory of primary folder (longest prefix wins)
  let bestMainSub: HerdrSpaceView | undefined;
  let bestMainScore = 0;
  for (const space of scoped) {
    const score = Math.max(matchPrefixScore(space.folder), matchPrefixScore(space.worktreeRepoRoot));
    if (score > bestMainScore) {
      bestMainScore = score;
      bestMainSub = space;
    }
  }
  if (bestMainSub) return { matched: bestMainSub, matchKind: "main_sub" };

  // 3. Exact match in extraDirs
  const extraExact = scoped.filter((s) => s.extraDirs.some((dir) => matchesExact(dir)));
  if (extraExact.length === 1) return { matched: extraExact[0]!, matchKind: "extra_exact" };
  if (extraExact.length > 1) return { matched: extraExact[0]!, matchKind: "extra_exact", ambiguous: extraExact };

  // 4. Subdirectory of an extraDir (longest prefix wins)
  let bestExtraSub: HerdrSpaceView | undefined;
  let bestExtraScore = 0;
  for (const space of scoped) {
    for (const dir of space.extraDirs) {
      const score = matchPrefixScore(dir);
      if (score > bestExtraScore) {
        bestExtraScore = score;
        bestExtraSub = space;
      }
    }
  }
  if (bestExtraSub) return { matched: bestExtraSub, matchKind: "extra_sub" };

  return {};
}

/**
 * All folders belonging to `space` other than `launchCwd`, deduplicated.
 * Ensures an agent started from either the main folder or any extra folder can access every folder in the space.
 */
export function extraDirsForLaunch(
  space: Pick<HerdrSpaceView, "folder" | "extraDirs">,
  launchCwd: string,
  homeDir?: string,
): string[] {
  const launchKey = launchCwd.trim() ? normalizeFolderKey(launchCwd, homeDir) : "";
  const seen = new Set<string>(launchKey ? [launchKey] : []);
  const out: string[] = [];
  for (const candidate of [space.folder, ...space.extraDirs]) {
    const dir = candidate?.trim();
    if (!dir) continue;
    const key = normalizeFolderKey(dir, homeDir);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function canonicalAddDirKind(agentId: string, program: string): string | undefined {
  const idKey = agentId.trim().toLowerCase();
  if (AGENT_PROGRAM_KIND[idKey]) return AGENT_PROGRAM_KIND[idKey];
  const progBase = basename(program.trim()).replace(/\.(js|mjs|cjs|exe)$/i, "").toLowerCase();
  return AGENT_PROGRAM_KIND[progBase];
}

/**
 * Append `--add-dir` flags for agents that support them (Claude, Codex, Antigravity, OMP).
 * Returns `appliedViaFlag: false` for other agents so the caller can list the space folders in the task brief.
 */
export function withAddDirsForHerdr(
  agentId: string,
  argv: [string, ...string[]],
  extraDirs: readonly string[],
): { argv: [string, ...string[]]; appliedViaFlag: boolean } {
  const clean = extraDirs.map((d) => d.trim()).filter(Boolean);
  if (!clean.length) return { argv, appliedViaFlag: true };
  const kind = canonicalAddDirKind(agentId, argv[0]);
  if (!kind || !ADD_DIR_AGENTS.has(kind)) {
    return { argv, appliedViaFlag: false };
  }
  const [command, ...rest] = argv;
  const extraFlags = clean.filter((dir) => !rest.includes(dir)).flatMap((dir) => ["--add-dir", dir]);
  if (!extraFlags.length) return { argv, appliedViaFlag: true };
  const next: [string, ...string[]] =
    kind === "codex" ? [command, ...extraFlags, ...rest] : [command, ...rest, ...extraFlags];
  return { argv: next, appliedViaFlag: true };
}

/** Validate a local directory path for mounting into a Herdr space, blocking sensitive system/credential roots. */
export async function validateLocalSpaceFolder(
  rawPath: string,
  options?: {
    homeDir?: string;
    allowedSafeRoots?: readonly string[];
    checkExists?: boolean;
  },
): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("文件夹路径不能为空");
  if (/[\x00-\x1f\x7f]/.test(trimmed)) throw new Error("文件夹路径包含无效控制字符");
  const home = options?.homeDir ?? homedir();
  const expanded =
    trimmed === "~"
      ? home
      : trimmed.startsWith("~/")
        ? join(home, trimmed.slice(2))
        : trimmed;
  if (!expanded.startsWith("/") && !/^[A-Za-z]:[/\\]/.test(expanded)) {
    throw new Error(`Herdr 空间文件夹必须使用绝对路径：${trimmed}`);
  }
  if (trimmed.split(/[/\\]/).some((seg) => seg === "..")) {
    throw new Error(`文件夹路径不允许包含上级跳转（..）：${trimmed}`);
  }
  const candidate = resolve(expanded);
  const safeRoots = options?.allowedSafeRoots ?? [];
  if (!isSafeAutoTrustPath(candidate, home, safeRoots)) {
    throw new Error(`不允许将系统或凭据敏感目录挂载到 Herdr 空间：${trimmed}`);
  }
  if (options?.checkExists === false) return candidate;
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new Error(`文件夹不存在：${trimmed}`);
  }
  const info = await stat(real).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new Error(`不是文件夹：${trimmed}`);
  }
  if (!isSafeAutoTrustPath(real, home, safeRoots)) {
    throw new Error(`不允许将系统或凭据敏感目录挂载到 Herdr 空间：${trimmed}`);
  }
  return real;
}

export class HerdrBridgeClient {
  private readonly config: HerdrBridgeConfig;
  private readonly pathContext: HerdrPathContext | undefined;
  private readonly dataDir: string | undefined;
  private readonly checkLocalFoldersExist: boolean;

  constructor(
    config: HerdrBridgeConfig,
    options?: {
      pathContext?: HerdrPathContext | undefined;
      dataDir?: string | undefined;
      checkLocalFoldersExist?: boolean | undefined;
    },
  ) {
    this.config = { url: config.url.replace(/\/+$/, ""), token: config.token };
    this.pathContext = options?.pathContext;
    this.dataDir = options?.dataDir;
    this.checkLocalFoldersExist = options?.checkLocalFoldersExist !== false;
  }

  private homeDir(): string {
    return this.pathContext?.homeDir ?? this.pathContext?.env?.HOME ?? homedir();
  }

  private allowedSafeRoots(): string[] {
    if (!this.dataDir) return [];
    return [join(this.dataDir, "bots"), join(this.dataDir, "shared")];
  }

  private async requestJson(
    pathWithQuery: string,
    init?: RequestInit & { timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timeoutMs = init?.timeoutMs ?? 15_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${this.config.url}${pathWithQuery}`, {
        ...init,
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${this.config.token}`,
          ...(init?.body ? { "content-type": "application/json" } : {}),
          ...(init?.headers as Record<string, string> | undefined),
        },
      });
      const rawText = await response.text();
      let parsed: unknown = {};
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (!response.ok) throw new Error(`Herdr 桥接返回 HTTP ${response.status}：${rawText.slice(0, 200)}`);
          throw new Error(`Herdr 桥接返回无效 JSON（HTTP ${response.status}）`);
        }
      }
      if (!response.ok) {
        const errObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
        const msg =
          (errObj && typeof errObj.message === "string" && errObj.message) ||
          (isRecord(parsed) && typeof parsed.error === "string" && parsed.error) ||
          `HTTP ${response.status}`;
        throw new Error(`Herdr 桥接请求失败：${msg}`);
      }
      return isRecord(parsed) ? parsed : { value: parsed };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`Herdr 桥接请求超时（${Math.round(timeoutMs / 1000)}s）：${pathWithQuery}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async rpc(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    const res = await this.requestJson("/api/herdr/rpc", {
      method: "POST",
      body: JSON.stringify({ method, params }),
      timeoutMs,
    });
    if (isRecord(res.error)) {
      const msg = typeof res.error.message === "string" ? res.error.message : `RPC ${method} 失败`;
      throw new Error(msg);
    }
    return isRecord(res.result) ? res.result : {};
  }

  async snapshot(options?: { refresh?: boolean }): Promise<{
    online: boolean;
    offlineReason?: string;
    spaces: HerdrSpaceView[];
    raw?: unknown;
  }> {
    const qs = options?.refresh ? "?refresh=1" : "";
    const res = await this.requestJson(`/api/herdr/snapshot${qs}`, { method: "GET", timeoutMs: 10_000 });
    const online = res.online === true;
    const offlineReason = typeof res.offline_reason === "string" && res.offline_reason.trim()
      ? res.offline_reason.trim()
      : undefined;
    const raw = res.snapshot ?? undefined;
    const spaces = raw ? parseBridgeSpaces(raw) : [];
    return {
      online,
      ...(offlineReason ? { offlineReason } : {}),
      spaces,
      ...(raw !== undefined ? { raw } : {}),
    };
  }

  async ensureOnline(): Promise<{ online: boolean; offlineReason?: string; spaces: HerdrSpaceView[]; raw?: unknown }> {
    const current = await this.snapshot({ refresh: true });
    if (current.online) return current;
    const started = await this.requestJson("/api/herdr/setup/start", { method: "POST", timeoutMs: 20_000 }).catch(
      (err) => ({ online: false, error: { message: errorMessage(err) } }),
    );
    if (isRecord(started) && isRecord(started.error) && typeof started.error.message === "string") {
      throw new Error(`Herdr 服务未启动且自动启动失败：${started.error.message}`);
    }
    const after = await this.snapshot({ refresh: true });
    if (!after.online) {
      throw new Error(`Herdr 服务当前离线：${after.offlineReason || "请先启动 Herdr 服务"}`);
    }
    return after;
  }

  private async validateFolder(raw: string, remoteMachine?: string): Promise<string> {
    if (remoteMachine) return validateRemoteFolder(raw);
    return validateLocalSpaceFolder(raw, {
      homeDir: this.homeDir(),
      allowedSafeRoots: this.allowedSafeRoots(),
      checkExists: this.checkLocalFoldersExist,
    });
  }

  async createSpace(opts: {
    name?: string;
    folder: string;
    extraDirs?: readonly string[];
    machine?: string;
  }): Promise<{
    workspaceId: string;
    spaceKey: string;
    name: string;
    folder: string;
    extraDirs: string[];
    rootPaneId?: string;
    terminal?: string;
  }> {
    await this.ensureOnline();
    const machine = opts.machine?.trim() || undefined;
    const folder = await this.validateFolder(opts.folder, machine);
    const label = opts.name?.trim() || shortFolderName(folder) || "workspace";
    const validatedExtras: string[] = [];
    const seen = new Set<string>([normalizeFolderKey(folder, this.homeDir())]);
    for (const rawExtra of opts.extraDirs ?? []) {
      const validated = await this.validateFolder(rawExtra, machine);
      const key = normalizeFolderKey(validated, this.homeDir());
      if (seen.has(key)) continue;
      seen.add(key);
      validatedExtras.push(validated);
    }

    const result = await this.rpc("workspace.create", {
      cwd: folder,
      label,
      ...(validatedExtras.length ? { extra_dirs: validatedExtras } : {}),
    });
    const wsObj = isRecord(result.workspace) ? result.workspace : result;
    const workspaceId = str(wsObj.workspace_id || wsObj.id);
    if (!workspaceId) throw new Error("Herdr 未返回新建空间的 ID");
    const rootPane = isRecord(result.root_pane) ? result.root_pane : isRecord(result.pane) ? result.pane : undefined;
    const rootPaneId = rootPane ? str(rootPane.pane_id || rootPane.id) || undefined : undefined;
    const terminal = rootPaneId ? stripCorePrefix(rootPaneId) : undefined;
    return {
      workspaceId,
      spaceKey: stripCorePrefix(workspaceId),
      name: label,
      folder,
      extraDirs: validatedExtras,
      ...(rootPaneId ? { rootPaneId } : {}),
      ...(terminal ? { terminal } : {}),
    };
  }

  async renameSpace(space: string, name: string): Promise<{ ok: true; workspaceId: string; name: string }> {
    const cleanName = name.trim();
    if (!cleanName) throw new Error("空间名称不能为空");
    const snap = await this.ensureOnline();
    const resolved = resolveSpaceMatch(snap.spaces, { space, homeDir: this.homeDir() });
    if (resolved.ambiguous?.length) {
      throw new Error(`存在多个同名空间「${space}」，请改用空间 ID：${resolved.ambiguous.map((s) => `${s.name}(${s.id})`).join("、")}`);
    }
    const target = resolved.matched;
    if (!target) throw new Error(`找不到 Herdr 空间：${space}`);
    await this.rpc("workspace.rename", { workspace_id: target.id, label: cleanName });
    return { ok: true, workspaceId: target.id, name: cleanName };
  }

  async setSpaceFolders(
    space: string,
    action: HerdrSpaceFolderAction,
    folders: readonly string[],
  ): Promise<{
    workspaceId: string;
    name: string;
    mainFolder?: string;
    extraDirs: string[];
    note: string;
  }> {
    const snap = await this.ensureOnline();
    const resolved = resolveSpaceMatch(snap.spaces, { space, homeDir: this.homeDir() });
    if (resolved.ambiguous?.length) {
      throw new Error(`存在多个同名空间「${space}」，请改用空间 ID：${resolved.ambiguous.map((s) => `${s.name}(${s.id})`).join("、")}`);
    }
    const target = resolved.matched;
    if (!target) throw new Error(`找不到 Herdr 空间：${space}`);

    const home = this.homeDir();
    const mainKey = target.folder ? normalizeFolderKey(target.folder, home) : "";
    let nextDirs: string[];
    if (action === "remove") {
      const removeKeys = new Set<string>();
      for (const raw of folders) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        removeKeys.add(normalizeFolderKey(trimmed, home));
        if (!target.machine && this.checkLocalFoldersExist) {
          const resolvedReal = await realpath(
            trimmed === "~" ? home : trimmed.startsWith("~/") ? join(home, trimmed.slice(2)) : resolve(trimmed),
          ).catch(() => undefined);
          if (resolvedReal) removeKeys.add(normalizeFolderKey(resolvedReal, home));
        }
      }
      nextDirs = target.extraDirs.filter((dir) => !removeKeys.has(normalizeFolderKey(dir, home)));
    } else {
      const validated: string[] = [];
      for (const raw of folders) {
        if (!raw.trim()) continue;
        validated.push(await this.validateFolder(raw, target.machine));
      }
      const base = action === "add" ? [...target.extraDirs] : [];
      const seen = new Set<string>([
        ...(mainKey ? [mainKey] : []),
        ...base.map((dir) => normalizeFolderKey(dir, home)),
      ]);
      nextDirs = [...base];
      for (const dir of validated) {
        const key = normalizeFolderKey(dir, home);
        if (seen.has(key)) continue;
        seen.add(key);
        nextDirs.push(dir);
      }
    }

    const res = await this.requestJson("/api/herdr/workspace-dirs", {
      method: "PUT",
      body: JSON.stringify({ workspace: target.id, dirs: nextDirs }),
    });
    const saved = Array.isArray(res.dirs)
      ? res.dirs.filter((d): d is string => typeof d === "string" && Boolean(d.trim()))
      : nextDirs;
    return {
      workspaceId: target.id,
      name: target.name,
      ...(target.folder ? { mainFolder: target.folder } : {}),
      extraDirs: saved,
      note: "之后在该空间新启动的智能体线程会自动携带这些目录（--add-dir）；已运行中的线程保持原目录不变。",
    };
  }

  async closeSpace(space: string): Promise<{ ok: true; workspaceId: string; name?: string }> {
    const snap = await this.ensureOnline();
    const resolved = resolveSpaceMatch(snap.spaces, { space, homeDir: this.homeDir() });
    if (resolved.ambiguous?.length) {
      throw new Error(`存在多个同名空间「${space}」，请改用空间 ID：${resolved.ambiguous.map((s) => `${s.name}(${s.id})`).join("、")}`);
    }
    const target = resolved.matched;
    const workspaceId = target?.id ?? normalizeHerdrSpaceId(space).full;
    await this.rpc("workspace.close", { workspace_id: workspaceId });
    return { ok: true, workspaceId, ...(target?.name ? { name: target.name } : {}) };
  }

  async inspectSpace(
    space: string,
    options?: { includeGit?: boolean; includeChatTail?: boolean },
  ): Promise<HerdrSpaceInspectResult> {
    const snap = await this.ensureOnline();
    const resolved = resolveSpaceMatch(snap.spaces, { space, homeDir: this.homeDir() });
    if (resolved.ambiguous?.length) {
      throw new Error(`存在多个同名空间「${space}」，请改用空间 ID：${resolved.ambiguous.map((s) => `${s.name}(${s.id})`).join("、")}`);
    }
    const target = resolved.matched;
    if (!target) throw new Error(`找不到 Herdr 空间：${space}`);

    const includeGit = options?.includeGit !== false && !target.machine;
    const includeChatTail = options?.includeChatTail === true;

    const gitDirs = includeGit
      ? [...new Set([target.folder, ...target.extraDirs].filter((d): d is string => Boolean(d?.trim())))]
      : [];

    const git: HerdrSpaceGitSummary[] = [];
    for (const dir of gitDirs) {
      try {
        const res = await this.requestJson(`/api/herdr/workspace/git/status?cwd=${encodeURIComponent(dir)}`, {
          method: "GET",
          timeoutMs: 6_000,
        });
        const staged = Array.isArray(res.staged) ? res.staged : [];
        const unstaged = Array.isArray(res.unstaged) ? res.unstaged : [];
        const conflicted = Array.isArray(res.conflicted) ? res.conflicted : [];
        const changedFiles = [...staged, ...unstaged, ...conflicted]
          .map((item) => (isRecord(item) && typeof item.path === "string" ? item.path : ""))
          .filter(Boolean)
          .slice(0, 20);
        git.push({
          cwd: dir,
          isGitRepo: res.isGitRepo === true,
          branch: typeof res.branch === "string" ? res.branch : null,
          upstream: typeof res.upstream === "string" ? res.upstream : null,
          ahead: typeof res.ahead === "number" ? res.ahead : 0,
          behind: typeof res.behind === "number" ? res.behind : 0,
          stagedCount: staged.length,
          unstagedCount: unstaged.length,
          conflictedCount: conflicted.length,
          changedFiles,
        });
      } catch {
        /* ignore git query errors on non-git or transient paths */
      }
    }

    const panes: HerdrSpaceInspectPane[] = [];
    for (const pane of target.panes) {
      let recentMessages: { kind: string; text: string }[] | undefined;
      if (includeChatTail && pane.agent) {
        try {
          const res = await this.requestJson(
            `/api/herdr/chat?pane=${encodeURIComponent(pane.paneId)}&limit=6`,
            { method: "GET", timeoutMs: 5_000 },
          );
          const page = isRecord(res.page) ? res.page : undefined;
          const items = page && Array.isArray(page.items) ? page.items : [];
          const tail = items
            .filter((item): item is Record<string, unknown> => isRecord(item))
            .filter((item) => item.kind === "user" || item.kind === "assistant" || item.kind === "notice")
            .map((item) => ({
              kind: String(item.kind),
              text: typeof item.text === "string" ? item.text.trim().slice(0, 300) : "",
            }))
            .filter((item) => item.text.length > 0)
            .slice(-4);
          if (tail.length) recentMessages = tail;
        } catch {
          /* transcript optional */
        }
      }
      panes.push({
        ...pane,
        ...(recentMessages ? { recentMessages } : {}),
      });
    }

    return {
      id: target.id,
      spaceKey: target.spaceKey,
      name: target.name,
      ...(target.folder ? { folder: target.folder } : {}),
      extraDirs: target.extraDirs,
      ...(target.machine ? { machine: target.machine } : {}),
      counts: target.counts,
      panes,
      ...(git.length ? { git } : {}),
    };
  }

  async listInstalledAgents(): Promise<string[] | undefined> {
    const res = await this.requestJson("/api/herdr/agents", { method: "GET", timeoutMs: 8_000 });
    if (!Array.isArray(res.installed)) return undefined;
    return res.installed.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((s) => s.trim());
  }

  async listAgentModels(
    agent: string,
    options?: { cwd?: string; fast?: boolean; timeoutMs?: number },
  ): Promise<HerdrBridgeAgentModelsResult> {
    const normalized = agent.trim().toLowerCase();
    const qs = new URLSearchParams({
      agent: normalized,
      ...(options?.cwd?.trim() ? { cwd: options.cwd.trim() } : {}),
      ...(options?.fast ? { fast: "1" } : {}),
    });
    const res = await this.requestJson(`/api/herdr/models?${qs.toString()}`, {
      method: "GET",
      timeoutMs: options?.timeoutMs ?? (options?.fast ? 4_000 : 18_000),
    });
    const models: HerdrBridgeAgentModel[] = [];
    if (Array.isArray(res.models)) {
      for (const item of res.models) {
        if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
        const id = item.id.trim();
        const label = typeof item.label === "string" && item.label.trim() && item.label.trim() !== id
          ? item.label.trim()
          : undefined;
        const efforts = Array.isArray(item.efforts)
          ? item.efforts.filter((e): e is string => typeof e === "string" && Boolean(e.trim())).map((e) => e.trim().toLowerCase())
          : undefined;
        const defaultEffort = typeof item.defaultEffort === "string" && item.defaultEffort.trim()
          ? item.defaultEffort.trim().toLowerCase()
          : undefined;
        models.push({
          id,
          ...(label ? { label } : {}),
          ...(efforts !== undefined ? { efforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
        });
      }
    }
    const efforts = Array.isArray(res.efforts)
      ? res.efforts.filter((e): e is string => typeof e === "string" && Boolean(e.trim())).map((e) => e.trim().toLowerCase())
      : [];
    const currentObj = isRecord(res.current) ? res.current : undefined;
    const currentModel = currentObj && typeof currentObj.model === "string" && currentObj.model.trim()
      ? currentObj.model.trim()
      : undefined;
    const currentEffort = currentObj && typeof currentObj.effort === "string" && currentObj.effort.trim()
      ? currentObj.effort.trim().toLowerCase()
      : undefined;
    const launchObj = isRecord(res.launch) ? res.launch : undefined;
    const supportsModel = Array.isArray(launchObj?.model) && launchObj.model.length > 0;
    const supportsThinkingLevel = Array.isArray(launchObj?.effort) && launchObj.effort.length > 0;
    return {
      agent: normalized,
      models,
      efforts,
      ...(currentModel ? { currentModel } : {}),
      ...(currentEffort ? { currentEffort } : {}),
      loading: res.loading === true,
      supportsModel,
      supportsThinkingLevel,
    };
  }

  async runLocalShell(opts: {
    cwd?: string;
    labels?: Record<string, string>;
    keep?: boolean;
    noParent?: boolean;
    outliveParent?: boolean;
    timeoutMs?: number;
  } = {}): Promise<{ address: string } | undefined> {
    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${this.config.url}/api/herdr/local-shell`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${this.config.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.labels ? { labels: opts.labels } : {}),
          keep: opts.keep ?? true,
          no_parent: opts.noParent ?? true,
          outlive_parent: opts.outliveParent ?? true,
        }),
      });
      if (response.status === 404) return undefined;
      const rawText = await response.text();
      let parsed: unknown = {};
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (!response.ok) throw new Error(`Herdr 桥接返回 HTTP ${response.status}：${rawText.slice(0, 200)}`);
          throw new Error(`Herdr 桥接返回无效 JSON（HTTP ${response.status}）`);
        }
      }
      if (!response.ok) {
        const errObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
        const msg =
          (errObj && typeof errObj.message === "string" && errObj.message) ||
          (isRecord(parsed) && typeof parsed.error === "string" && parsed.error) ||
          `HTTP ${response.status}`;
        throw new Error(`Herdr 桥接启动本机终端失败：${msg}`);
      }
      const address = isRecord(parsed) && typeof parsed.address === "string" ? parsed.address.trim() : "";
      if (!address) throw new Error("Herdr 桥接未返回新终端的地址");
      return { address };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`Herdr 桥接启动本机终端超时（${Math.round(timeoutMs / 1000)}s）`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async createWorktreeTab(opts: {
    workspaceId: string;
    cwd?: string;
    base?: string;
  }): Promise<{ paneId: string; terminal: string; worktreePath?: string; branch?: string }> {
    await this.ensureOnline();
    const res = await this.rpc(
      "tab.create",
      {
        workspace_id: opts.workspaceId,
        ...(opts.cwd?.trim() ? { cwd: opts.cwd.trim() } : {}),
        worktree: opts.base?.trim() ? { base: opts.base.trim() } : true,
      },
      45_000,
    );
    const rootPane = isRecord(res.root_pane) ? res.root_pane : isRecord(res.pane) ? res.pane : res;
    const paneId = str(rootPane.pane_id || rootPane.id);
    if (!paneId) throw new Error("创建 Herdr worktree 标签页失败");
    const wt = isRecord(res.worktree) ? res.worktree : undefined;
    const worktreePath = wt ? str(wt.path) || undefined : undefined;
    const branch = wt ? str(wt.branch) || undefined : undefined;
    return {
      paneId,
      terminal: stripCorePrefix(paneId),
      ...(worktreePath ? { worktreePath } : {}),
      ...(branch ? { branch } : {}),
    };
  }
}
