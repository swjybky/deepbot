import { batch, cleanup, computed, effect, signal, Storage, untracked } from "nsh";
import type { HerdrBridgeState } from "../../../../packages/agent/src/protocol";
import { errorMessage, isRecord } from "../../../../packages/agent/src/wire-values";
import {
  abbreviateHome,
  agentDisplayName,
  agentLiveSwitchCapabilities,
  agentSupportsChat,
  effectivePaneAgent,
  isGenericOrShellTitle,
  normalizeHerdrAgentKey,
  paneHasChat,
  paneOpensAsChat,
  resolveConversationTitle,
  shortFolderName,
} from "../features/herdr/herdr-chat-model";
import { mentionSigilForAgent, type HerdrCommandSource } from "../features/herdr/herdr-composer-model";
import { setLiveWorkspaceExpanded } from "../features/herdr/workspace-collapse";
import { notify } from "./feedback";
import type { HerdrFileReference, HerdrReplyQuote } from "./herdr-dock";
import { formatHerdrPrompt } from "../features/herdr/dock/herdr-file-ref";

export interface HerdrDisconnectedInfo {
  agent: string;
  session_id?: string;
  command?: string;
  reason?: string;
}

export interface HerdrUsageLimitInfo {
  message: string;
  reset_text?: string;
  reset_at?: number;
  window_kind?: string;
}

export interface HerdrScheduledResumeInfo {
  send_at: number;
  text: string;
  reason?: "usage_limit" | "manual";
  auto?: boolean;
}

export interface HerdrPaneInfo {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  workspace_name: string;
  tab_title: string;
  title: string;
  cwd: string;
  agent: string;
  status: string;
  session_agent?: string;
  session_kind?: string;
  session_id?: string;
  permission_mode?: string;
  turn_title?: string;
  machine_id?: string;
  sleeping?: boolean;
  last_active_at?: number;
  pinned?: boolean;
  blocked_kind?: string;
  disconnected?: HerdrDisconnectedInfo;
  usage_limit?: HerdrUsageLimitInfo;
  scheduled_resume?: HerdrScheduledResumeInfo;
}

export interface HerdrWorkspaceGroup {
  workspace_id: string;
  name: string;
  cwd: string;
  extraDirs?: string[];
  machine_id?: string;
  gitRepo?: boolean;
  worktreeOn?: boolean;
  panes: HerdrPaneInfo[];
}

export interface HerdrChatImage {
  url: string;
  media_type: string;
}

export interface HerdrChatTool {
  id: string;
  name: string;
  summary?: string;
  input?: Record<string, unknown>;
  result?: string;
  result_images?: HerdrChatImage[];
  is_error?: boolean;
  done: boolean;
  background?: boolean;
}

export interface HerdrChatItem {
  id: string;
  kind: "user" | "assistant" | "thinking" | "tool" | "notice" | "recap" | "teammate";
  time?: string;
  text?: string;
  from?: string;
  summary?: string;
  images?: HerdrChatImage[];
  tool?: HerdrChatTool;
  queued?: boolean;
  command?: "input" | "output";
  streaming?: boolean;
}

export interface HerdrAgentSettings {
  model: string;
  effort: string;
  cwd: string;
  gitBranch: string;
  permissionMode: string;
  contextTokens: number;
}

export interface HerdrModelOption {
  id: string;
  label: string;
  group?: string;
  description?: string;
  efforts?: string[];
  defaultEffort?: string;
}

export interface HerdrModelsCatalog {
  paneId: string;
  agent: string;
  models: HerdrModelOption[];
  efforts: string[];
  currentModel: string;
  currentEffort: string;
  loading?: boolean;
  defaultPermissionMode?: string;
}

export interface HerdrSlashCommand {
  name: string;
  description?: string;
  hint?: string;
  source?: HerdrCommandSource;
}

export interface HerdrArchivedChat {
  id: string;
  archived_at: number;
  last_active_at: number;
  reason?: string;
  workspace_id: string;
  workspace: string;
  folder: string;
  title: string;
  agent: string;
  session: string;
  cwd: string;
}

export interface HerdrPromptOption {
  number?: number;
  label: string;
  detail?: string;
  selected?: boolean;
  freeText?: boolean;
}

export interface HerdrPendingPrompt {
  title?: string;
  question?: string;
  detail?: string;
  kind?: string;
  options: HerdrPromptOption[];
  multiple?: boolean;
}

export interface HerdrTodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm?: string;
}

export interface HerdrChatState {
  paneId: string;
  archiveId: string;
  sessionId: string;
  items: HerdrChatItem[];
  start: number;
  end: number;
  loading: boolean;
  loadingEarlier: boolean;
  hasTranscript: boolean;
  error: string;
  queued: { id: string; text: string }[];
  todos: HerdrTodoItem[];
  settings: HerdrAgentSettings | null;
  home: string;
}

export interface HerdrUploadAttachment {
  id: string;
  name: string;
  path: string;
  uploading: boolean;
}

export interface HerdrContentSearchHit {
  pane: string;
  snippet: string;
}

export type HerdrRewindMode = "both" | "conversation" | "code";

export interface HerdrRewindPoint {
  id: string;
  text: string;
  time?: string;
  images?: number;
  code: boolean;
  modes: HerdrRewindMode[];
}

export interface HerdrRewindInfo {
  supported: boolean;
  reason?: string;
  conversation: boolean;
  code: boolean;
  agent?: string;
  points: HerdrRewindPoint[];
}

export interface HerdrRewindChanges {
  files: number;
  insertions: number;
  deletions: number;
  paths: string[];
}

export interface HerdrSubagentTranscript {
  agent: {
    type?: string;
    description?: string;
    finished?: boolean;
  };
  items: HerdrChatItem[];
  start: number;
  end: number;
}

export type HerdrPRState = "OPEN" | "MERGED" | "CLOSED";
export type HerdrPRChecks = "pending" | "success" | "failure";

export interface HerdrPRInfo {
  number: number;
  url: string;
  title: string;
  state: HerdrPRState;
  draft: boolean;
  branch: string;
  base: string;
  checks: HerdrPRChecks | null;
  mergeable: string;
  review: string | null;
}

export interface HerdrImageLightboxItem {
  url: string;
  label?: string;
}

export interface HerdrImageLightboxState {
  images: readonly HerdrImageLightboxItem[];
  index: number;
}

export interface HerdrSubagentModalTarget {
  paneId: string;
  archiveId: string;
  toolId: string;
  toolName: string;
  summary: string;
  input?: Record<string, unknown>;
  result?: string;
}

export type HerdrLandedState = "dirty" | "ahead" | "landed";

export interface HerdrLandedInfo {
  state: HerdrLandedState;
  branch: string;
  base: string;
  ahead: number;
  changes: number;
}

export interface HerdrMutesState {
  workspaces: string[];
  tabs: string[];
}

export type HerdrSidebarMode = "workspaces" | "attention";

export interface HerdrPendingEditResend {
  paneId: string;
  messageId: string;
  originalText: string;
}

const STORAGE_SIDEBAR_MODE = "deepbot:herdr:sidebarMode";
const STORAGE_LAST_SEEN = "deepbot:herdr:paneLastSeen";
const STORAGE_DRAFTS = "deepbot:herdr:composerDrafts";
const STORAGE_VIEW_MODE = "deepbot:herdr:viewModePref";

function writeStorageJson(key: string, value: unknown): void {
  try {
    void Storage.setItem(key, JSON.stringify(value));
  } catch {}
}

let persistedViewModePref: "chat" | "terminal" | "" = "";
let preferencesHydrated = false;

export async function hydrateHerdrPreferences(): Promise<void> {
  if (preferencesHydrated) return;
  preferencesHydrated = true;
  try {
    const [modeRaw, viewRaw, seenRaw, draftsRaw] = await Promise.all([
      Storage.getItem(STORAGE_SIDEBAR_MODE),
      Storage.getItem(STORAGE_VIEW_MODE),
      Storage.getItem(STORAGE_LAST_SEEN),
      Storage.getItem(STORAGE_DRAFTS),
    ]);
    if (modeRaw === "attention" || modeRaw === "workspaces") {
      herdrSidebarMode.set(modeRaw);
    }
    if (viewRaw === "chat" || viewRaw === "terminal") {
      persistedViewModePref = viewRaw;
    }
    if (seenRaw) {
      const parsed = JSON.parse(seenRaw);
      if (isRecord(parsed)) {
        const merged = { ...untracked(herdrPaneLastSeen) };
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v) && (merged[k] ?? 0) < v) {
            merged[k] = v;
          }
        }
        herdrPaneLastSeen.set(merged);
      }
    }
    if (draftsRaw) {
      const parsed = JSON.parse(draftsRaw);
      if (isRecord(parsed)) {
        const cur = untracked(herdrComposerDrafts);
        const merged: Record<string, string> = { ...cur };
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && v && !(k in merged)) {
            merged[k] = v;
          }
        }
        herdrComposerDrafts.set(merged);
      }
    }
  } catch {}
}

const EMPTY_CHAT: HerdrChatState = {
  paneId: "",
  archiveId: "",
  sessionId: "",
  items: [],
  start: 0,
  end: 0,
  loading: false,
  loadingEarlier: false,
  hasTranscript: true,
  error: "",
  queued: [],
  todos: [],
  settings: null,
  home: "",
};

export const herdrBridge = signal<HerdrBridgeState | null>(null);
export const herdrConnected = signal(false);
export const herdrOnline = signal(false);
export const herdrOfflineReason = signal("");
export const herdrStartingCore = signal(false);
export const herdrWorkspaces = signal<HerdrWorkspaceGroup[]>([]);
export const herdrPins = signal<{ tabs: string[]; workspaces: string[] }>({ tabs: [], workspaces: [] });
export const selectedHerdrWorkspaceId = signal("");
export const selectedHerdrPaneId = signal("");
export const selectedHerdrArchiveId = signal("");
export const herdrViewMode = signal<"chat" | "terminal">("chat");
export const herdrChat = signal<HerdrChatState>(EMPTY_CHAT);
export const herdrPrompt = signal<HerdrPendingPrompt | null>(null);
export const herdrInstalledAgents = signal<string[] | null>(null);
export const herdrWorkspaceAgents = signal<Record<string, string[] | null>>({});
export const herdrPendingPaneAgents = signal<Record<string, string>>({});
export const herdrSending = signal(false);
export const herdrAnswering = signal(false);
export const herdrSearchOpen = signal(false);
export const herdrSearchQuery = signal("");
export const herdrLastAgent = signal("");
export const herdrQuickCreatingWorkspaceId = signal("");
export const herdrArchivedChats = signal<HerdrArchivedChat[]>([]);
export const herdrArchiveReopening = signal(false);
export const herdrModels = signal<HerdrModelsCatalog | null>(null);
export const herdrCommands = signal<HerdrSlashCommand[]>([]);
export const herdrMentions = signal<HerdrSlashCommand[]>([]);
export const herdrComposerDrafts = signal<Record<string, string>>({});
export const herdrReplyQuote = signal<HerdrReplyQuote | null>(null);
export const herdrFileRefs = signal<HerdrFileReference[]>([]);

function clearHerdrContext() {
  herdrReplyQuote.set(null);
  herdrFileRefs.set([]);
}
export const herdrAttachments = signal<HerdrUploadAttachment[]>([]);
export const herdrFirstPromptTitles = signal<Record<string, string>>({});
export const herdrContentSearchHits = signal<HerdrContentSearchHit[]>([]);
export const herdrContentSearching = signal(false);
export const herdrContentSearchExecutedQuery = signal("");
export const herdrPrs = signal<Record<string, HerdrPRInfo>>({});
export const herdrPrMerging = signal(false);
export const herdrLanded = signal<Record<string, HerdrLandedInfo>>({});
export const herdrMutes = signal<HerdrMutesState>({ workspaces: [], tabs: [] });
export const herdrSidebarMode = signal<HerdrSidebarMode>("workspaces");
export const herdrUnreadOnly = signal(false);
export const herdrPaneLastSeen = signal<Record<string, number>>({});
export const herdrRenamingPane = signal<HerdrPaneInfo | null>(null);
export const herdrRenamingPaneBusy = signal(false);
export const herdrResumingPaneId = signal("");
export const herdrBranchingPaneId = signal("");
export const herdrStoppingPaneId = signal("");
export const herdrChatFindOpen = signal(false);
export const herdrChatFindQuery = signal("");
export const herdrComposerFocusTick = signal(0);
export const herdrPendingEditResend = signal<HerdrPendingEditResend | null>(null);
export const herdrInputHistory = signal<Record<string, string[]>>({});
export const herdrImageLightbox = signal<HerdrImageLightboxState | null>(null);
export const herdrDeletingPane = signal<HerdrPaneInfo | null>(null);
export const herdrDeletingPaneBusy = signal(false);
export const herdrRewindDialog = signal<{ paneId: string; initialMessageId: string } | null>(null);
export const herdrSubagentModal = signal<HerdrSubagentModalTarget | null>(null);
export const herdrPrMergeDialog = signal<{ pane: HerdrPaneInfo; pr: HerdrPRInfo } | null>(null);

export const herdrAllPanes = computed<HerdrPaneInfo[]>(() =>
  herdrWorkspaces().flatMap((ws) => ws.panes)
);

export const selectedHerdrPane = computed<HerdrPaneInfo | undefined>(() => {
  const id = selectedHerdrPaneId();
  if (!id) return undefined;
  return herdrAllPanes().find((p) => p.pane_id === id);
});

export const selectedHerdrArchive = computed<HerdrArchivedChat | undefined>(() => {
  const id = selectedHerdrArchiveId();
  if (!id) return undefined;
  return herdrArchivedChats().find((c) => c.id === id);
});

export const herdrBlockedCount = computed(
  () => herdrAllPanes().filter((p) => p.status === "blocked").length
);

export const herdrWorkingCount = computed(
  () => herdrAllPanes().filter((p) => p.status === "working").length
);

export const herdrAttentionCount = computed(() => herdrBlockedCount());

const herdrBridgeKey = computed<string>(() => {
  const b = herdrBridge();
  return b ? `${b.url}\0${b.token}` : "";
});

const selectedPaneSyncKey = computed<string>(() => {
  const archiveId = selectedHerdrArchiveId();
  if (archiveId) return "";
  const paneId = selectedHerdrPaneId();
  if (!paneId) return "";
  const pane = selectedHerdrPane();
  const agent = resolvePaneAgent(pane, paneId);
  const sessionId = pane?.session_id ?? "";
  return `${paneId}\0${agent}\0${sessionId}`;
});

export function resolvePaneAgent(pane: HerdrPaneInfo | undefined, paneId?: string): string {
  if (pane) {
    const detected = effectivePaneAgent(pane);
    if (detected) return detected;
  }
  const id = pane?.pane_id || paneId || "";
  if (!id) return "";
  return normalizeHerdrAgentKey(herdrPendingPaneAgents()[id]);
}

export function installedAgentsForWorkspace(workspaceId?: string): string[] | null {
  if (workspaceId) {
    const byWs = herdrWorkspaceAgents();
    if (Object.prototype.hasOwnProperty.call(byWs, workspaceId)) {
      return byWs[workspaceId] ?? null;
    }
  }
  return herdrInstalledAgents();
}
export function paneDisplayTitle(pane: HerdrPaneInfo): string {
  const cachedPrompt = herdrFirstPromptTitles()[pane.pane_id];
  if (cachedPrompt && isGenericOrShellTitle(pane.title)) {
    return cachedPrompt;
  }
  return pane.title;
}

export function receiveHerdrBridge(bridge: HerdrBridgeState) {
  const prev = untracked(herdrBridge);
  if (prev && prev.url === bridge.url && prev.token === bridge.token) return;
  herdrBridge.set({ url: bridge.url, token: bridge.token });
}

export function clearHerdrBridge() {
  cancelAllPendingPiLaunches();
  promotedPiPanes.clear();
  herdrChatCache.clear();
  closeChatStream();
  herdrBridge.set(null);
  herdrConnected.set(false);
  herdrOnline.set(false);
  herdrPrs.set({});
  herdrLanded.set({});
  herdrMutes.set({ workspaces: [], tabs: [] });
  herdrContentSearchHits.set([]);
  herdrContentSearching.set(false);
  herdrContentSearchExecutedQuery.set("");
}

function bridgeHeaders(extra?: Record<string, string>): Record<string, string> {
  const b = untracked(herdrBridge);
  return {
    ...(b ? { authorization: `Bearer ${b.token}` } : {}),
    ...extra,
  };
}

function bridgeWsUrl(pathWithQuery: string): string | null {
  const b = untracked(herdrBridge);
  if (!b) return null;
  const base = b.url.replace(/^http/, "ws").replace(/\/+$/, "");
  const sep = pathWithQuery.includes("?") ? "&" : "?";
  return `${base}${pathWithQuery}${sep}token=${encodeURIComponent(b.token)}`;
}

export function herdrTerminalUrl(paneId: string): string | null {
  const b = herdrBridge();
  if (!b || !paneId) return null;
  return `${b.url}/terminal?pane=${encodeURIComponent(paneId)}&token=${encodeURIComponent(b.token)}&theme=light`;
}

export function herdrImageUrl(relativeUrl: string): string {
  if (/^(?:https?:|data:|blob:|file:)/i.test(relativeUrl)) return relativeUrl;
  const b = untracked(herdrBridge);
  if (!b) return relativeUrl;
  const sep = relativeUrl.includes("?") ? "&" : "?";
  return `${b.url}${relativeUrl}${sep}token=${encodeURIComponent(b.token)}`;
}

export async function herdrBridgeFetchJson(pathWithQuery: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const b = untracked(herdrBridge);
  if (!b) throw new Error("Herdr 桥接服务尚未连接");
  const res = await fetch(`${b.url}${pathWithQuery}`, {
    ...init,
    headers: bridgeHeaders(init?.headers as Record<string, string> | undefined),
  });
  const text = await res.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    throw new Error(`HTTP ${res.status}`);
  }
}

const bridgeFetchJson = herdrBridgeFetchJson;

export async function herdrRpc(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const res = await bridgeFetchJson("/api/herdr/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  if (isRecord(res.error)) {
    throw new Error(typeof res.error.message === "string" ? res.error.message : `RPC ${method} 失败`);
  }
  return isRecord(res.result) ? res.result : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function parseAgentSettings(raw: unknown): HerdrAgentSettings | null {
  if (!isRecord(raw)) return null;
  const modelsObj = isRecord(raw.models) ? raw.models : null;
  const model = str(raw.model) || (modelsObj ? str(modelsObj.start || modelsObj.default) : "");
  const effort = str(raw.effort) || (modelsObj ? str(modelsObj.effort) : "");
  const cwd = str(raw.cwd);
  const gitBranch = str(raw.gitBranch);
  const permissionMode = str(raw.permissionMode);
  const contextTokens = num(raw.contextTokens) ?? 0;
  if (!model && !effort && !cwd && !gitBranch && !permissionMode && !contextTokens) return null;
  return { model, effort, cwd, gitBranch, permissionMode, contextTokens };
}

/** Parses Alma's /ws/herdr snapshot payload (flat {workspaces, tabs, panes} or nested) into grouped workspaces and panes. */
export function parseHerdrSnapshot(raw: unknown, pinnedTabs: readonly string[]): HerdrWorkspaceGroup[] {
  if (!isRecord(raw) || !Array.isArray(raw.workspaces)) return [];
  const pinnedSet = new Set(pinnedTabs);
  const groups: HerdrWorkspaceGroup[] = [];
  const groupById = new Map<string, HerdrWorkspaceGroup>();

  for (const wsRaw of raw.workspaces) {
    if (!isRecord(wsRaw)) continue;
    const wsId = str(wsRaw.workspace_id || wsRaw.id);
    if (!wsId) continue;
    const wsCwd = str(wsRaw.folder || wsRaw.cwd || wsRaw.path);
    const wsName = str(wsRaw.label || wsRaw.name || wsRaw.title) || shortFolderName(wsCwd) || wsId;
    const wsMachine = str(wsRaw.machine || wsRaw.machine_id) || undefined;
    const rawExtra = Array.isArray(wsRaw.extra_dirs)
      ? wsRaw.extra_dirs
      : Array.isArray(wsRaw.extraDirs)
        ? wsRaw.extraDirs
        : [];
    const extraDirs = rawExtra
      .map((item) => str(item))
      .filter((dir, idx, list) => Boolean(dir) && dir !== wsCwd && list.indexOf(dir) === idx);
    const gitRepo = wsRaw.git_repo === true;
    const wtSetting = isRecord(wsRaw.worktree_setting) ? wsRaw.worktree_setting : null;
    const worktreeOn = wtSetting?.on === true;
    const group: HerdrWorkspaceGroup = {
      workspace_id: wsId,
      name: wsName,
      cwd: wsCwd,
      ...(extraDirs.length ? { extraDirs } : {}),
      ...(wsMachine ? { machine_id: wsMachine } : {}),
      ...(gitRepo ? { gitRepo: true } : {}),
      ...(worktreeOn ? { worktreeOn: true } : {}),
      panes: [],
    };
    groups.push(group);
    groupById.set(wsId, group);
  }

  const tabMeta = new Map<string, { title: string; status: string; workspaceId: string }>();
  if (Array.isArray(raw.tabs)) {
    for (const tabRaw of raw.tabs) {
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
    fallbackTabStatus?: string
  ) => {
    const paneId = str(paneRaw.pane_id || paneRaw.id);
    if (!paneId) return;
    const tabId = str(paneRaw.tab_id) || fallbackTabId || "";
    const meta = tabId ? tabMeta.get(tabId) : undefined;
    const wsId = str(paneRaw.workspace_id) || meta?.workspaceId || fallbackWsId || "";
    let group = groupById.get(wsId);
    if (!group) {
      const cwdFallback = str(paneRaw.foreground_cwd || paneRaw.cwd);
      group = {
        workspace_id: wsId || "default",
        name: shortFolderName(cwdFallback) || wsId || "Herdr",
        cwd: cwdFallback,
        panes: [],
      };
      groups.push(group);
      groupById.set(group.workspace_id, group);
    }
    if (group.panes.some((p) => p.pane_id === paneId)) return;

    const agent = str(paneRaw.agent);
    const sessionObj = isRecord(paneRaw.agent_session) ? paneRaw.agent_session : null;
    const sessionAgent = sessionObj ? str(sessionObj.agent) : str(paneRaw.session_agent);
    const sessionKind = sessionObj ? str(sessionObj.kind) : str(paneRaw.session_kind);
    const sessionId = sessionObj ? str(sessionObj.value || sessionObj.id) : str(paneRaw.session_id);
    const status = str(paneRaw.agent_status || meta?.status || fallbackTabStatus || "idle").toLowerCase() || "idle";
    const cwd = str(paneRaw.foreground_cwd || paneRaw.cwd || group.cwd);
    const tabTitle = meta?.title || fallbackTabTitle || "";
    const turnTitle = str(paneRaw.turn_title);
    const paneLabel = str(paneRaw.label);
    const terminalTitle = str(paneRaw.terminal_title_stripped || paneRaw.terminal_title || paneRaw.title);
    const title = resolveConversationTitle({
      tabLabel: tabTitle,
      paneLabel,
      terminalTitle,
      turnTitle,
      cwd,
      agent: sessionAgent || agent,
      paneId,
    });
    const lastActive = num(paneRaw.last_active) ?? num(paneRaw.last_active_at);
    const permissionMode = str(paneRaw.permission_mode);
    const machineId = str(paneRaw.machine_id || paneRaw.machine || group.machine_id) || undefined;
    const blockedKind = str(paneRaw.blocked_kind) || undefined;
    const rawDisc = isRecord(paneRaw.disconnected) ? paneRaw.disconnected : null;
    const disconnected: HerdrDisconnectedInfo | undefined = rawDisc
      ? {
          agent: str(rawDisc.agent) || sessionAgent || agent,
          ...(str(rawDisc.session_id) ? { session_id: str(rawDisc.session_id) } : {}),
          ...(str(rawDisc.command) ? { command: str(rawDisc.command) } : {}),
          ...(str(rawDisc.reason) ? { reason: str(rawDisc.reason) } : {}),
        }
      : undefined;
    const rawLimit = isRecord(paneRaw.usage_limit) ? paneRaw.usage_limit : null;
    const usageLimit: HerdrUsageLimitInfo | undefined = rawLimit && str(rawLimit.message)
      ? {
          message: str(rawLimit.message),
          ...(str(rawLimit.reset_text) ? { reset_text: str(rawLimit.reset_text) } : {}),
          ...(num(rawLimit.reset_at) !== undefined ? { reset_at: num(rawLimit.reset_at)! } : {}),
          ...(str(rawLimit.window_kind) ? { window_kind: str(rawLimit.window_kind) } : {}),
        }
      : undefined;
    const rawSched = isRecord(paneRaw.scheduled_resume) ? paneRaw.scheduled_resume : null;
    const scheduledResume: HerdrScheduledResumeInfo | undefined = rawSched && (num(rawSched.send_at) ?? 0) > 0
      ? {
          send_at: num(rawSched.send_at)!,
          text: str(rawSched.text) || "Continue",
          ...(rawSched.reason === "manual" || rawSched.reason === "usage_limit" ? { reason: rawSched.reason } : {}),
          ...(rawSched.auto === true ? { auto: true } : {}),
        }
      : undefined;
    group.panes.push({
      pane_id: paneId,
      tab_id: tabId,
      workspace_id: group.workspace_id,
      workspace_name: group.name,
      tab_title: tabTitle,
      title,
      cwd,
      agent,
      status,
      ...(sessionAgent ? { session_agent: sessionAgent } : {}),
      ...(sessionKind ? { session_kind: sessionKind } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(permissionMode ? { permission_mode: permissionMode } : {}),
      ...(turnTitle ? { turn_title: turnTitle } : {}),
      ...(machineId ? { machine_id: machineId } : {}),
      ...(paneRaw.sleeping === true ? { sleeping: true } : {}),
      ...(lastActive !== undefined && lastActive > 0 ? { last_active_at: lastActive } : {}),
      ...(pinnedSet.has(tabId) || pinnedSet.has(paneId) ? { pinned: true } : {}),
      ...(blockedKind ? { blocked_kind: blockedKind } : {}),
      ...(disconnected ? { disconnected } : {}),
      ...(usageLimit ? { usage_limit: usageLimit } : {}),
      ...(scheduledResume ? { scheduled_resume: scheduledResume } : {}),
    });
  };

  // Primary format from Alma core-snapshot.ts: top-level flat `panes` array.
  if (Array.isArray(raw.panes)) {
    for (const paneRaw of raw.panes) {
      if (isRecord(paneRaw)) addPane(paneRaw);
    }
  }

  // Fallback for nested workspace.tabs[].panes[] shape.
  for (const wsRaw of raw.workspaces) {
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

  return groups;
}

const STATUS_PRIORITY: Record<string, number> = {
  blocked: 0,
  working: 1,
  done: 2,
  idle: 3,
  unknown: 4,
};

/** Prefers blocked/working panes, then chat-capable agent sessions sorted by latest activity, over bare shells. */
export function pickPreferredPane(panes: readonly HerdrPaneInfo[]): string {
  if (!panes.length) return "";
  const sorted = [...panes].sort((a, b) => {
    const pa = STATUS_PRIORITY[a.status] ?? 4;
    const pb = STATUS_PRIORITY[b.status] ?? 4;
    if (pa !== pb) return pa - pb;
    const ca = paneOpensAsChat(a) ? 0 : 1;
    const cb = paneOpensAsChat(b) ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return (b.last_active_at ?? 0) - (a.last_active_at ?? 0);
  });
  return sorted[0]?.pane_id ?? "";
}

function mergeChatItems(prev: readonly HerdrChatItem[], incoming: readonly HerdrChatItem[]): HerdrChatItem[] {
  if (!incoming.length) return [...prev];
  const next = [...prev];
  const byId = new Map<string, number>();
  for (let i = 0; i < next.length; i++) byId.set(next[i]!.id, i);
  for (const item of incoming) {
    const idx = byId.get(item.id);
    if (idx !== undefined) next[idx] = item;
    else {
      byId.set(item.id, next.length);
      next.push(item);
    }
  }
  return next;
}

function rememberFirstPromptTitle(paneId: string, items: readonly HerdrChatItem[]) {
  const firstUser = items.find((it) => it.kind === "user" && (it.text ?? "").trim().length > 0);
  if (!firstUser?.text) return;
  const cleaned = firstUser.text.replace(/\s+/g, " ").trim();
  if (!cleaned) return;
  const clipped = cleaned.length > 80 ? `${cleaned.slice(0, 80)}…` : cleaned;
  const cur = untracked(herdrFirstPromptTitles);
  if (cur[paneId] === clipped) return;
  herdrFirstPromptTitles.set({ ...cur, [paneId]: clipped });
}

let eventsWs: WebSocket | null = null;
let eventsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let eventsBackoffMs = 800;
let lastRawSnapshot: unknown = null;

const PENDING_PI_PREFIX = "pending:pi:";
const PROMOTED_PANE_GRACE_MS = 15_000;

interface PendingPiLaunchEntry {
  tempId: string;
  workspaceId: string;
  pane: HerdrPaneInfo;
  canceled: boolean;
  realPaneId: string;
  resolveRealPaneId: Promise<string | null>;
  finishResolve: (paneId: string | null) => void;
}

const pendingPiLaunches = new Map<string, PendingPiLaunchEntry>();
const promotedPiPanes = new Map<string, { pane: HerdrPaneInfo; promotedAt: number }>();

export function isPendingHerdrPaneId(paneId: string): boolean {
  return paneId.startsWith(PENDING_PI_PREFIX);
}

function cancelAllPendingPiLaunches() {
  for (const entry of pendingPiLaunches.values()) {
    entry.canceled = true;
    entry.finishResolve(null);
  }
  pendingPiLaunches.clear();
}

/**
 * Overlays pending pane agents (for newly created panes whose agent is not yet reported in snapshot)
 * and preserves in-flight optimistic / recently promoted pi panes across incoming snapshots.
 */
function mergeOptimisticPanesIntoWorkspaces(groups: HerdrWorkspaceGroup[]): HerdrWorkspaceGroup[] {
  const now = Date.now();
  const pendingAgents = untracked(herdrPendingPaneAgents);
  const liveIds = new Set<string>();

  const nextGroups = groups.map((g) => ({
    ...g,
    panes: g.panes.map((p) => {
      liveIds.add(p.pane_id);
      if (!effectivePaneAgent(p)) {
        const pendingAgent = normalizeHerdrAgentKey(pendingAgents[p.pane_id]);
        if (pendingAgent) {
          return { ...p, agent: pendingAgent };
        }
      }
      return p;
    }),
  }));

  for (const [pid, entry] of promotedPiPanes) {
    if (liveIds.has(pid) || now - entry.promotedAt > PROMOTED_PANE_GRACE_MS) {
      promotedPiPanes.delete(pid);
    }
  }

  const extras: HerdrPaneInfo[] = [];
  for (const entry of pendingPiLaunches.values()) {
    if (!entry.canceled && !liveIds.has(entry.tempId)) {
      extras.push(entry.pane);
    }
  }
  for (const [pid, entry] of promotedPiPanes) {
    if (!liveIds.has(pid)) {
      extras.push(entry.pane);
    }
  }

  for (const pane of extras) {
    const idx = nextGroups.findIndex((g) => g.workspace_id === pane.workspace_id);
    if (idx >= 0) {
      const group = nextGroups[idx]!;
      if (!group.panes.some((p) => p.pane_id === pane.pane_id)) {
        nextGroups[idx] = { ...group, panes: [pane, ...group.panes] };
      }
    } else {
      nextGroups.push({
        workspace_id: pane.workspace_id,
        name: pane.workspace_name || shortFolderName(pane.cwd) || pane.workspace_id,
        cwd: pane.cwd,
        panes: [pane],
      });
    }
  }

  return nextGroups;
}

function closeEventsSocket() {
  if (eventsReconnectTimer) {
    clearTimeout(eventsReconnectTimer);
    eventsReconnectTimer = null;
  }
  if (eventsWs) {
    try {
      eventsWs.onopen = null;
      eventsWs.onmessage = null;
      eventsWs.onclose = null;
      eventsWs.onerror = null;
      eventsWs.close();
    } catch {}
    eventsWs = null;
  }
}

export async function fetchArchivedChats(): Promise<void> {
  if (!untracked(herdrBridge)) return;
  try {
    const res = await bridgeFetchJson("/api/herdr/archive");
    if (!Array.isArray(res.chats)) return;
    const list: HerdrArchivedChat[] = [];
    for (const raw of res.chats) {
      if (!isRecord(raw)) continue;
      const id = str(raw.id);
      if (!id) continue;
      const cwd = str(raw.cwd || raw.folder);
      const workspace = str(raw.workspace) || shortFolderName(cwd);
      const title =
        str(raw.title) ||
        str(raw.tab) ||
        `${agentDisplayName(str(raw.agent))} · ${workspace || id}`;
      list.push({
        id,
        archived_at: num(raw.archived_at) ?? 0,
        last_active_at: num(raw.last_active_at) ?? num(raw.archived_at) ?? 0,
        ...(str(raw.reason) ? { reason: str(raw.reason) } : {}),
        workspace_id: str(raw.workspace_id),
        workspace,
        folder: str(raw.folder),
        title,
        agent: str(raw.agent),
        session: str(raw.session),
        cwd,
      });
    }
    list.sort((a, b) => (b.last_active_at || b.archived_at) - (a.last_active_at || a.archived_at));
    herdrArchivedChats.set(list);
  } catch {}
}

const DELTA_LISTS: Record<string, string> = {
  workspaces: "workspace_id",
  tabs: "tab_id",
  panes: "pane_id",
  layouts: "tab_id",
  agents: "pane_id",
};

function deltaListIds(list: unknown[], idKey: string): string[] | null {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!isRecord(item)) return null;
    const id = item[idKey];
    if (typeof id !== "string" || seen.has(id)) return null;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function deltaStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

/** Applies a `/ws/herdr?delta=1` `snapshot_delta` patch to `prev`; returns null when incompatible. */
export function applyHerdrSnapshotDelta(
  prev: Record<string, unknown>,
  delta: Record<string, unknown>
): Record<string, unknown> | null {
  const next: Record<string, unknown> = { ...prev };
  if (delta.unset !== undefined) {
    const unsetKeys = deltaStringArray(delta.unset);
    if (!unsetKeys) return null;
    for (const key of unsetKeys) delete next[key];
  }
  if (delta.set !== undefined) {
    if (!isRecord(delta.set)) return null;
    Object.assign(next, delta.set);
  }
  if (delta.lists !== undefined) {
    if (!isRecord(delta.lists)) return null;
    for (const [key, rawListDelta] of Object.entries(delta.lists)) {
      const idKey = DELTA_LISTS[key];
      const before = prev[key];
      if (!idKey || !isRecord(rawListDelta) || !Array.isArray(before)) return null;
      const ids = deltaListIds(before, idKey);
      if (!ids) return null;
      const byId = new Map<string, unknown>(before.map((item, i) => [ids[i]!, item]));
      if (rawListDelta.remove !== undefined) {
        const gone = deltaStringArray(rawListDelta.remove);
        if (!gone) return null;
        for (const id of gone) byId.delete(id);
      }
      if (rawListDelta.upsert !== undefined) {
        if (!Array.isArray(rawListDelta.upsert)) return null;
        for (const item of rawListDelta.upsert) {
          if (!isRecord(item) || typeof item[idKey] !== "string") return null;
          byId.set(item[idKey], item);
        }
      }
      let order: string[];
      if (rawListDelta.order !== undefined) {
        const parsedOrder = deltaStringArray(rawListDelta.order);
        if (!parsedOrder) return null;
        order = parsedOrder;
      } else {
        order = ids.filter((id) => byId.has(id));
      }
      if (order.length !== byId.size || new Set(order).size !== order.length) return null;
      const list: unknown[] = [];
      for (const id of order) {
        if (!byId.has(id)) return null;
        list.push(byId.get(id));
      }
      next[key] = list;
    }
  }
  return next;
}

function applyIncomingSnapshot(snapshot: Record<string, unknown>) {
  lastRawSnapshot = snapshot;
  const parsed = parseHerdrSnapshot(snapshot, untracked(herdrPins).tabs);
  batch(() => {
    const rawAll = parsed.flatMap((g) => g.panes);
    const pendingMap = untracked(herdrPendingPaneAgents);
    if (Object.keys(pendingMap).length > 0) {
      let changed = false;
      const nextPending: Record<string, string> = {};
      for (const [pid, pendingAgent] of Object.entries(pendingMap)) {
        const live = rawAll.find((p) => p.pane_id === pid);
        if (live && effectivePaneAgent(live)) {
          changed = true;
          continue;
        }
        nextPending[pid] = pendingAgent;
      }
      if (changed) herdrPendingPaneAgents.set(nextPending);
    }
    const merged = mergeOptimisticPanesIntoWorkspaces(parsed);
    herdrWorkspaces.set(merged);
    const all = merged.flatMap((g) => g.panes);
    const wsFilter = untracked(selectedHerdrWorkspaceId);
    if (wsFilter && !merged.some((g) => g.workspace_id === wsFilter)) {
      selectedHerdrWorkspaceId.set("");
    }
    if (untracked(selectedHerdrArchiveId)) return;
    const cur = untracked(selectedHerdrPaneId);
    const curPane = cur ? all.find((p) => p.pane_id === cur) : undefined;
    // Auto-select preferred pane initially, or upgrade from an auto-selected bare shell once an agent session appears.
    if (!cur || (!curPane && !isPendingHerdrPaneId(cur) && !promotedPiPanes.has(cur))) {
      const next = pickPreferredPane(all);
      if (next !== cur) {
        clearHerdrContext();
        selectedHerdrPaneId.set(next);
      }
    } else if (
      curPane &&
      !userPickedPane &&
      !paneOpensAsChat(curPane) &&
      !resolvePaneAgent(curPane, cur) &&
      all.some((p) => paneOpensAsChat(p))
    ) {
      const next = pickPreferredPane(all);
      if (next && next !== cur) {
        clearHerdrContext();
        selectedHerdrPaneId.set(next);
      }
    }
  });
}

function openEventsSocket() {
  closeEventsSocket();
  const url = bridgeWsUrl("/ws/herdr?client=desktop&delta=1");
  if (!url || typeof WebSocket === "undefined") return;

  const ws = new WebSocket(url);
  eventsWs = ws;
  let socketRawSnapshot: Record<string, unknown> | null = null;
  let socketSnapshotSeq = 0;
  let heardSnapshot = false;

  ws.onopen = () => {
    if (eventsWs !== ws) return;
    eventsBackoffMs = 800;
    herdrConnected.set(true);
    void fetchInstalledAgents();
    void fetchArchivedChats();
    void fetchHerdrPins();
    void fetchHerdrPrs();
  };

  ws.onmessage = (ev) => {
    if (eventsWs !== ws) return;
    try {
      const msg = JSON.parse(String(ev.data));
      if (!isRecord(msg) || typeof msg.type !== "string") return;
      if (msg.type === "herdr") {
        batch(() => {
          herdrOnline.set(msg.online === true);
          herdrOfflineReason.set(typeof msg.reason === "string" ? msg.reason : "");
        });
      } else if (msg.type === "pins") {
        const tabs = Array.isArray(msg.tabs) ? msg.tabs.filter((x): x is string => typeof x === "string") : [];
        const workspaces = Array.isArray(msg.workspaces) ? msg.workspaces.filter((x): x is string => typeof x === "string") : [];
        applyHerdrPinsState(tabs, workspaces);
      } else if (msg.type === "archived") {
        void fetchArchivedChats();
      } else if (msg.type === "snapshot" && isRecord(msg.snapshot)) {
        socketRawSnapshot = msg.snapshot;
        socketSnapshotSeq = num(msg.seq) ?? 0;
        heardSnapshot = true;
        applyIncomingSnapshot(msg.snapshot);
      } else if (msg.type === "snapshot_delta") {
        const seq = num(msg.seq);
        const next =
          socketRawSnapshot !== null && seq !== undefined && seq === socketSnapshotSeq + 1
            ? applyHerdrSnapshotDelta(socketRawSnapshot, msg)
            : null;
        if (!next) {
          if (heardSnapshot) eventsBackoffMs = 150;
          try {
            ws.close();
          } catch {}
          return;
        }
        socketRawSnapshot = next;
        socketSnapshotSeq = seq!;
        heardSnapshot = true;
        applyIncomingSnapshot(next);
      }
    } catch {}
  };

  ws.onclose = () => {
    if (eventsWs !== ws) return;
    eventsWs = null;
    herdrConnected.set(false);
    if (!untracked(herdrBridge)) return;
    const wait = eventsBackoffMs;
    eventsBackoffMs = Math.min(eventsBackoffMs * 2, 10_000);
    eventsReconnectTimer = setTimeout(() => {
      eventsReconnectTimer = null;
      if (untracked(herdrBridge)) openEventsSocket();
    }, wait);
  };

  ws.onerror = () => {
    try {
      ws.close();
    } catch {}
  };
}

let userPickedPane = false;
let userChoseViewMode = false;
let chatWs: WebSocket | null = null;
let chatStreamPaneId = "";
let chatLoadingPaneId = "";
let promptPollTimer: ReturnType<typeof setInterval> | null = null;
let transcriptRetryTimer: ReturnType<typeof setTimeout> | null = null;
let chatLoadGen = 0;

const HERDR_CHAT_CACHE_MAX = 8;

interface CachedHerdrPaneEntry {
  paneId: string;
  bridgeKey: string;
  chat: HerdrChatState;
  models: HerdrModelsCatalog | null;
  commands: HerdrSlashCommand[];
  mentions: HerdrSlashCommand[];
  commandsKey: string;
  commandsFetchedAt: number;
}

const herdrChatCache = new Map<string, CachedHerdrPaneEntry>();

export function clearHerdrChatCache() {
  herdrChatCache.clear();
}

function savePaneToCache(paneId: string) {
  if (!paneId || isPendingHerdrPaneId(paneId)) return;
  const bridgeKey = untracked(herdrBridgeKey);
  if (!bridgeKey) return;
  const cur = untracked(herdrChat);
  if (cur.paneId !== paneId || cur.archiveId || !cur.hasTranscript) return;
  if (cur.items.length === 0 && cur.end <= 0 && !cur.sessionId) return;

  const curModels = untracked(herdrModels);
  const hasPaneCommands = commandsFetchedKey.startsWith(`${paneId}:`);
  const entry: CachedHerdrPaneEntry = {
    paneId,
    bridgeKey,
    chat: {
      ...cur,
      loading: false,
      loadingEarlier: false,
      error: "",
    },
    models: curModels && curModels.paneId === paneId ? curModels : null,
    commands: hasPaneCommands ? [...untracked(herdrCommands)] : [],
    mentions: hasPaneCommands ? [...untracked(herdrMentions)] : [],
    commandsKey: hasPaneCommands ? commandsFetchedKey : "",
    commandsFetchedAt: hasPaneCommands ? commandsFetchedAt : 0,
  };
  herdrChatCache.delete(paneId);
  herdrChatCache.set(paneId, entry);
  while (herdrChatCache.size > HERDR_CHAT_CACHE_MAX) {
    const oldest = herdrChatCache.keys().next().value;
    if (oldest === undefined) break;
    herdrChatCache.delete(oldest);
  }
}

function saveActivePaneToCache() {
  const cur = untracked(herdrChat);
  if (cur.paneId && !cur.archiveId) {
    savePaneToCache(cur.paneId);
  }
}

function getCachedPane(paneId: string): CachedHerdrPaneEntry | undefined {
  if (!paneId || isPendingHerdrPaneId(paneId)) return undefined;
  const entry = herdrChatCache.get(paneId);
  if (!entry) return undefined;
  if (entry.bridgeKey !== untracked(herdrBridgeKey)) {
    herdrChatCache.delete(paneId);
    return undefined;
  }
  herdrChatCache.delete(paneId);
  herdrChatCache.set(paneId, entry);
  return entry;
}

function evictCachedPane(paneId: string) {
  if (paneId) herdrChatCache.delete(paneId);
}

function clearTranscriptRetry() {
  if (transcriptRetryTimer) {
    clearTimeout(transcriptRetryTimer);
    transcriptRetryTimer = null;
  }
}

function closeChatStream() {
  clearTranscriptRetry();
  chatStreamPaneId = "";
  chatLoadingPaneId = "";
  if (promptPollTimer) {
    clearInterval(promptPollTimer);
    promptPollTimer = null;
  }
  if (chatWs) {
    try {
      chatWs.onopen = null;
      chatWs.onmessage = null;
      chatWs.onclose = null;
      chatWs.onerror = null;
      chatWs.close();
    } catch {}
    chatWs = null;
  }
}

const TRANSCRIPT_RECONNECT_DELAYS_MS = [120, 220, 350, 500, 750, 1100] as const;

function scheduleTranscriptReconnect(paneId: string, step = 0) {
  clearTranscriptRetry();
  if (!paneId || step >= TRANSCRIPT_RECONNECT_DELAYS_MS.length) return;
  if (chatStreamPaneId === paneId) return;
  transcriptRetryTimer = setTimeout(() => {
    transcriptRetryTimer = null;
    if (untracked(selectedHerdrPaneId) !== paneId || chatStreamPaneId === paneId || !untracked(herdrBridge)) return;
    void loadAndFollowPaneChat(paneId, { forceChatMode: true, quiet: true }).then(() => {
      if (untracked(selectedHerdrPaneId) === paneId && chatStreamPaneId !== paneId && untracked(herdrBridge)) {
        scheduleTranscriptReconnect(paneId, step + 1);
      }
    });
  }, TRANSCRIPT_RECONNECT_DELAYS_MS[step]!);
}

async function pollPromptForPane(paneId: string, gen: number) {
  if (!paneId || !untracked(herdrBridge) || gen !== chatLoadGen) return;
  try {
    const res = await bridgeFetchJson(`/api/herdr/prompt?pane=${encodeURIComponent(paneId)}`);
    if (gen !== chatLoadGen) return;
    const raw = res.prompt;
    if (isRecord(raw) && Array.isArray(raw.options) && raw.options.length > 0) {
      herdrPrompt.set(raw as unknown as HerdrPendingPrompt);
    } else {
      herdrPrompt.set(null);
    }
  } catch {
    if (gen === chatLoadGen) herdrPrompt.set(null);
  }
}

async function fetchModelsForPane(paneId: string, agent: string, cwd: string, gen: number, fast = true) {
  const normalizedAgent = normalizeHerdrAgentKey(agent);
  if (!paneId || !normalizedAgent || !untracked(herdrBridge)) {
    if (gen === chatLoadGen) herdrModels.set(null);
    return;
  }
  try {
    const qs = new URLSearchParams({
      agent: normalizedAgent,
      pane: paneId,
      ...(cwd ? { cwd } : {}),
      ...(fast ? { fast: "1" } : {}),
    });
    const res = await bridgeFetchJson(`/api/herdr/models?${qs.toString()}`);
    if (gen !== chatLoadGen) return;
    const models: HerdrModelOption[] = [];
    if (Array.isArray(res.models)) {
      for (const m of res.models) {
        if (isRecord(m) && typeof m.id === "string" && m.id) {
          const itemEfforts = Array.isArray(m.efforts)
            ? m.efforts.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
            : undefined;
          const defaultEffort = typeof m.defaultEffort === "string" && m.defaultEffort.trim() ? m.defaultEffort.trim().toLowerCase() : undefined;
          const group = typeof m.group === "string" && m.group.trim() ? m.group.trim() : undefined;
          const description = typeof m.description === "string" && m.description.trim() ? m.description.trim() : undefined;
          models.push({
            id: m.id,
            label: typeof m.label === "string" && m.label ? m.label : m.id,
            ...(group ? { group } : {}),
            ...(description ? { description } : {}),
            ...(itemEfforts !== undefined ? { efforts: itemEfforts } : {}),
            ...(defaultEffort ? { defaultEffort } : {}),
          });
        }
      }
    }
    const efforts = Array.isArray(res.efforts)
      ? res.efforts.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : [];
    const currentObj = isRecord(res.current) ? res.current : null;
    const defaultPermissionMode = typeof res.defaultPermissionMode === "string" ? res.defaultPermissionMode.trim() : "";
    const loading = fast && res.loading === true;
    herdrModels.set({
      paneId,
      agent: normalizedAgent,
      models,
      efforts,
      currentModel: currentObj ? str(currentObj.model) : "",
      currentEffort: currentObj ? str(currentObj.effort) : "",
      ...(loading ? { loading: true } : {}),
      ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
    });
    if (loading) {
      void fetchModelsForPane(paneId, normalizedAgent, cwd, gen, false);
    }
  } catch {
    if (gen === chatLoadGen && fast) herdrModels.set(null);
  }
}

function parseSlashCommandEntries(rawList: unknown): HerdrSlashCommand[] {
  const list: HerdrSlashCommand[] = [];
  if (!Array.isArray(rawList)) return list;
  for (const item of rawList) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
    const src =
      item.source === "builtin" ||
      item.source === "command" ||
      item.source === "skill" ||
      item.source === "prompt" ||
      item.source === "agent"
        ? item.source
        : undefined;
    list.push({
      name: item.name.trim(),
      ...(typeof item.description === "string" ? { description: item.description.trim() } : {}),
      ...(typeof item.hint === "string" ? { hint: item.hint.trim() } : {}),
      ...(src ? { source: src } : {}),
    });
  }
  return list;
}

let commandsFetchedKey = "";
let commandsFetchedAt = 0;

async function fetchCommandsForPane(paneId: string, agent: string, cwd: string, gen: number) {
  const normalizedAgent = normalizeHerdrAgentKey(agent);
  if (!paneId || !normalizedAgent || !untracked(herdrBridge)) {
    if (gen === chatLoadGen) {
      herdrCommands.set([]);
      herdrMentions.set([]);
    }
    return;
  }
  commandsFetchedKey = `${paneId}:${normalizedAgent}`;
  commandsFetchedAt = Date.now();
  try {
    const qs = new URLSearchParams({
      agent: normalizedAgent,
      pane: paneId,
      ...(cwd ? { cwd } : {}),
    });
    const res = await bridgeFetchJson(`/api/herdr/commands?${qs.toString()}`);
    if (gen !== chatLoadGen) return;
    herdrCommands.set(parseSlashCommandEntries(res.commands));
  } catch {
    if (gen === chatLoadGen) herdrCommands.set([]);
  }
  if (!mentionSigilForAgent(normalizedAgent)) {
    if (gen === chatLoadGen) herdrMentions.set([]);
    return;
  }
  try {
    const mq = new URLSearchParams({
      agent: normalizedAgent,
      pane: paneId,
      kind: "mentions",
      ...(cwd ? { cwd } : {}),
    });
    const mRes = await bridgeFetchJson(`/api/herdr/commands?${mq.toString()}`);
    if (gen !== chatLoadGen) return;
    herdrMentions.set(parseSlashCommandEntries(mRes.commands));
  } catch {
    if (gen === chatLoadGen) herdrMentions.set([]);
  }
}

/** Refreshes the active pane's custom slash commands and mentions at most once per minute (Alma SWR cadence). */
export function refreshHerdrCommandsIfStale(paneId: string, agent: string) {
  const normalizedAgent = normalizeHerdrAgentKey(agent);
  if (!paneId || !normalizedAgent || !untracked(herdrBridge)) return;
  const key = `${paneId}:${normalizedAgent}`;
  if (commandsFetchedKey === key && Date.now() - commandsFetchedAt < 60_000) return;
  const paneMeta = untracked(herdrAllPanes).find((p) => p.pane_id === paneId);
  void fetchCommandsForPane(paneId, normalizedAgent, paneMeta?.cwd ?? "", chatLoadGen);
}

export async function loadAndFollowPaneChat(
  paneId: string,
  opts?: { forceChatMode?: boolean; quiet?: boolean; forceReplace?: boolean }
) {
  const prevBeforeClose = untracked(herdrChat);
  if (prevBeforeClose.paneId && prevBeforeClose.paneId !== paneId && !prevBeforeClose.archiveId) {
    savePaneToCache(prevBeforeClose.paneId);
  }
  closeChatStream();
  const gen = ++chatLoadGen;
  herdrPrompt.set(null);
  if (!paneId || !untracked(herdrBridge)) {
    herdrChat.set(EMPTY_CHAT);
    herdrModels.set(null);
    herdrCommands.set([]);
    herdrMentions.set([]);
    return;
  }

  const paneMeta = untracked(herdrAllPanes).find((p) => p.pane_id === paneId);
  const agent = resolvePaneAgent(paneMeta, paneId);
  const cwd = paneMeta?.cwd ?? "";
  const prev = untracked(herdrChat);
  const cached = opts?.forceReplace ? undefined : getCachedPane(paneId);
  const baseChat =
    !opts?.forceReplace &&
    prev.paneId === paneId &&
    !prev.archiveId &&
    prev.hasTranscript &&
    (prev.items.length > 0 || prev.end > 0 || Boolean(prev.sessionId))
      ? prev
      : cached?.chat ?? null;
  const keepItems = Boolean(baseChat && baseChat.items.length > 0);
  const keepReadyEmpty =
    prev.paneId === paneId &&
    !prev.archiveId &&
    prev.hasTranscript &&
    !prev.loading &&
    prev.items.length === 0 &&
    (opts?.quiet === true || Boolean(untracked(herdrPendingPaneAgents)[paneId]));

  // Restore cached models/commands if switching via non-selectHerdrPane paths (e.g., direct signal update).
  if (cached) {
    const curModels = untracked(herdrModels);
    if ((!curModels || curModels.paneId !== paneId) && cached.models) {
      herdrModels.set(cached.models);
    }
    if (!commandsFetchedKey.startsWith(`${paneId}:`) && cached.commandsKey) {
      herdrCommands.set(cached.commands);
      herdrMentions.set(cached.mentions);
      commandsFetchedKey = cached.commandsKey;
      commandsFetchedAt = cached.commandsFetchedAt;
    }
  }

  const prevModels = untracked(herdrModels);
  const hasFreshModels = Boolean(
    agent &&
      prevModels &&
      prevModels.paneId === paneId &&
      normalizeHerdrAgentKey(prevModels.agent) === agent &&
      !prevModels.loading
  );
  if (!agent || !prevModels || prevModels.paneId !== paneId || normalizeHerdrAgentKey(prevModels.agent) !== agent) {
    herdrModels.set(null);
  }
  const expectedCommandsKey = agent ? `${paneId}:${agent}` : "";
  const hasFreshCommands = Boolean(
    expectedCommandsKey && commandsFetchedKey === expectedCommandsKey && Date.now() - commandsFetchedAt < 60_000
  );
  if (!agent || (!hasFreshCommands && (prev.paneId !== paneId || Boolean(prev.archiveId)))) {
    herdrCommands.set([]);
    herdrMentions.set([]);
    if (!hasFreshCommands) {
      commandsFetchedKey = "";
      commandsFetchedAt = 0;
    }
  }

  // Optimistic client-only pending pi pane: keep chat ready at 0ms without hitting /api/herdr/chat.
  if (isPendingHerdrPaneId(paneId)) {
    herdrChat.set({
      ...(keepItems && baseChat ? baseChat : EMPTY_CHAT),
      paneId,
      archiveId: "",
      loading: false,
      hasTranscript: true,
      error: "",
    });
    if (agent) {
      if (!hasFreshModels) void fetchModelsForPane(paneId, agent, cwd, gen);
      if (!hasFreshCommands) void fetchCommandsForPane(paneId, agent, cwd, gen);
    }
    return;
  }

  chatLoadingPaneId = paneId;
  herdrChat.set({
    ...(keepItems && baseChat ? baseChat : EMPTY_CHAT),
    paneId,
    archiveId: "",
    loading: !keepItems && !keepReadyEmpty && opts?.quiet !== true,
    hasTranscript: true,
    error: "",
  });

  if (agent) {
    if (!hasFreshModels) void fetchModelsForPane(paneId, agent, cwd, gen);
    if (!hasFreshCommands) void fetchCommandsForPane(paneId, agent, cwd, gen);
  } else {
    herdrModels.set(null);
    herdrCommands.set([]);
    herdrMentions.set([]);
  }

  try {
    const canUseSince = Boolean(!opts?.forceReplace && baseChat && baseChat.items.length > 0 && baseChat.end > 0);
    const sentSince = canUseSince ? baseChat!.end : null;
    const chatUrl =
      sentSince !== null
        ? `/api/herdr/chat?pane=${encodeURIComponent(paneId)}&limit=80&since=${sentSince}`
        : `/api/herdr/chat?pane=${encodeURIComponent(paneId)}&limit=80`;
    let res = await bridgeFetchJson(chatUrl);
    if (gen !== chatLoadGen) return;
    if (isRecord(res.error)) {
      chatLoadingPaneId = "";
      const code = str(res.error.code);
      const message = str(res.error.message);
      const expectedNoTranscript =
        code === "no_transcript" ||
        code === "no_agent_session" ||
        code === "transcript_not_found" ||
        code === "not_found" ||
        code === "no_agent" ||
        code === "unsupported_agent" ||
        message.toLowerCase().includes("no chat transcript");
      const latestPane = untracked(herdrAllPanes).find((p) => p.pane_id === paneId) ?? paneMeta;
      const latestAgent = resolvePaneAgent(latestPane, paneId) || agent;
      const opensAsChat = Boolean((latestPane && paneOpensAsChat(latestPane)) || agentSupportsChat(latestAgent));
      evictCachedPane(paneId);
      if (expectedNoTranscript && opensAsChat) {
        // Fresh agent sessions (such as pi before its first message) have no .jsonl yet; stay ready in Chat mode.
        herdrChat.set({
          ...EMPTY_CHAT,
          paneId,
          loading: false,
          hasTranscript: true,
          error: "",
        });
        if (opts?.forceChatMode || !userChoseViewMode) {
          herdrViewMode.set("chat");
        }
        void pollPromptForPane(paneId, gen);
        return;
      }
      herdrChat.set({
        ...EMPTY_CHAT,
        paneId,
        loading: false,
        hasTranscript: false,
        error: expectedNoTranscript ? "" : message || "此终端暂无结构化聊天记录",
      });
      // Only auto-switch to Terminal for pure non-agent shells when user did not explicitly click Chat.
      if (!opts?.forceChatMode && !opensAsChat) {
        herdrViewMode.set("terminal");
      }
      void pollPromptForPane(paneId, gen);
      return;
    }

    let page = isRecord(res.page) ? res.page : {};
    let items = Array.isArray(page.items) ? (page.items as HerdrChatItem[]) : [];
    let start = num(page.start) ?? 0;
    let end = num(page.end) ?? 0;
    let sessionId = str(res.session_id);
    const prevSessionId = baseChat?.sessionId ?? "";
    const sessionChanged = Boolean(sessionId && prevSessionId && sessionId !== prevSessionId);
    const shrank = sentSince !== null && end < sentSince;
    const gapSkipped = sentSince !== null && start > sentSince;
    let didRefetchFull = false;

    // If `since=` landed on a different session at the same byte offset or returned an empty page past `since`, fetch the latest full page.
    if (sentSince !== null && ((sessionChanged && start === sentSince && start > 0) || (gapSkipped && items.length === 0))) {
      res = await bridgeFetchJson(`/api/herdr/chat?pane=${encodeURIComponent(paneId)}&limit=80`);
      if (gen !== chatLoadGen) return;
      if (isRecord(res.error)) {
        chatLoadingPaneId = "";
        evictCachedPane(paneId);
        herdrChat.set({
          ...EMPTY_CHAT,
          paneId,
          loading: false,
          hasTranscript: false,
          error: str(res.error.message) || "此终端暂无结构化聊天记录",
        });
        return;
      }
      page = isRecord(res.page) ? res.page : {};
      items = Array.isArray(page.items) ? (page.items as HerdrChatItem[]) : [];
      start = num(page.start) ?? 0;
      end = num(page.end) ?? 0;
      sessionId = str(res.session_id);
      didRefetchFull = true;
    }

    const queued = Array.isArray(res.queued) ? (res.queued as { id: string; text: string }[]) : [];
    const todos = Array.isArray(res.todos) ? (res.todos as HerdrTodoItem[]) : [];
    const settings = parseAgentSettings(res.settings);
    const home = str(res.home);

    const shouldReplace =
      opts?.forceReplace === true ||
      didRefetchFull ||
      !baseChat ||
      baseChat.items.length === 0 ||
      sessionChanged ||
      shrank ||
      gapSkipped;

    const nextItems = shouldReplace ? items : mergeChatItems(baseChat.items, items);
    const nextStart = shouldReplace ? start : baseChat.start;
    const nextEnd = shouldReplace ? end : Math.max(baseChat.end, end);
    const nextSessionId = sessionId || (shouldReplace ? "" : baseChat.sessionId);
    const nextSettings = settings ?? (shouldReplace ? null : baseChat.settings);
    const nextHome = home || (shouldReplace ? "" : baseChat.home);

    rememberFirstPromptTitle(paneId, nextItems);

    chatLoadingPaneId = "";
    herdrChat.set({
      paneId,
      archiveId: "",
      sessionId: nextSessionId,
      items: nextItems,
      start: nextStart,
      end: nextEnd,
      loading: false,
      loadingEarlier: false,
      hasTranscript: true,
      error: "",
      queued,
      todos,
      settings: nextSettings,
      home: nextHome,
    });
    savePaneToCache(paneId);

    // Auto-open chat once a real transcript loads unless the user explicitly chose Terminal mode.
    if (opts?.forceChatMode || !userChoseViewMode) {
      herdrViewMode.set("chat");
    }

    const wsUrl = bridgeWsUrl(`/ws/herdr/chat?pane=${encodeURIComponent(paneId)}&from=${nextEnd}`);
    if (wsUrl && typeof WebSocket !== "undefined") {
      const ws = new WebSocket(wsUrl);
      chatWs = ws;
      chatStreamPaneId = paneId;
      ws.onmessage = (ev) => {
        if (chatWs !== ws || gen !== chatLoadGen) return;
        try {
          const msg = JSON.parse(String(ev.data));
          if (!isRecord(msg) || typeof msg.type !== "string") return;
          if (msg.type === "items" && Array.isArray(msg.items)) {
            const incoming = msg.items as HerdrChatItem[];
            const nextStreamEnd = num(msg.end) ?? untracked(herdrChat).end;
            const streamSettings = parseAgentSettings(msg.settings);
            herdrChat.update((cur) => {
              const merged = mergeChatItems(cur.items, incoming);
              rememberFirstPromptTitle(paneId, merged);
              return {
                ...cur,
                items: merged,
                end: Math.max(cur.end, nextStreamEnd),
                ...(streamSettings ? { settings: streamSettings } : {}),
              };
            });
            savePaneToCache(paneId);
          } else if (msg.type === "settings") {
            const streamSettings = parseAgentSettings(msg.settings ?? msg);
            if (streamSettings) {
              herdrChat.update((cur) => ({ ...cur, settings: streamSettings }));
              savePaneToCache(paneId);
            }
          } else if (msg.type === "queued" && Array.isArray(msg.queued)) {
            herdrChat.update((cur) => ({ ...cur, queued: msg.queued as { id: string; text: string }[] }));
            savePaneToCache(paneId);
          } else if (msg.type === "todos" && Array.isArray(msg.todos)) {
            herdrChat.update((cur) => ({ ...cur, todos: msg.todos as HerdrTodoItem[] }));
            savePaneToCache(paneId);
          } else if (msg.type === "session_changed") {
            evictCachedPane(paneId);
            void loadAndFollowPaneChat(paneId, {
              forceChatMode: untracked(herdrViewMode) === "chat",
              forceReplace: true,
            });
          }
        } catch {}
      };
      ws.onclose = () => {
        if (chatWs === ws) {
          chatWs = null;
          if (chatStreamPaneId === paneId) chatStreamPaneId = "";
        }
      };
    }

    void pollPromptForPane(paneId, gen);
    promptPollTimer = setInterval(() => {
      if (gen !== chatLoadGen || !herdrSurfaceActive()) return;
      const pane = untracked(selectedHerdrPane);
      if (pane?.status === "blocked" || untracked(herdrPrompt) !== null) {
        void pollPromptForPane(paneId, gen);
      }
    }, 1500);
  } catch (err) {
    if (gen !== chatLoadGen) return;
    chatLoadingPaneId = "";
    herdrChat.set({
      ...EMPTY_CHAT,
      paneId,
      loading: false,
      hasTranscript: false,
      error: errorMessage(err),
    });
  }
}

/** Loads a read-only preview of an archived/past conversation from /api/herdr/archive/chat. */
export async function loadArchivedChatPreview(archiveId: string) {
  closeChatStream();
  const gen = ++chatLoadGen;
  herdrPrompt.set(null);
  herdrModels.set(null);
  herdrCommands.set([]);
  herdrMentions.set([]);
  clearHerdrContext();
  if (!archiveId || !untracked(herdrBridge)) {
    herdrChat.set(EMPTY_CHAT);
    return;
  }

  herdrChat.set({ ...EMPTY_CHAT, archiveId, loading: true, hasTranscript: true });
  try {
    const res = await bridgeFetchJson(`/api/herdr/archive/chat?id=${encodeURIComponent(archiveId)}&limit=80`);
    if (gen !== chatLoadGen) return;
    if (isRecord(res.error)) {
      herdrChat.set({
        ...EMPTY_CHAT,
        archiveId,
        loading: false,
        hasTranscript: false,
        error: str(res.error.message) || "无法读取历史对话记录",
      });
      return;
    }
    const page = isRecord(res.page) ? res.page : {};
    const items = Array.isArray(page.items) ? (page.items as HerdrChatItem[]) : [];
    herdrChat.set({
      paneId: "",
      archiveId,
      sessionId: str(res.session_id),
      items,
      start: num(page.start) ?? 0,
      end: num(page.end) ?? 0,
      loading: false,
      loadingEarlier: false,
      hasTranscript: true,
      error: "",
      queued: [],
      todos: Array.isArray(res.todos) ? (res.todos as HerdrTodoItem[]) : [],
      settings: parseAgentSettings(res.settings),
      home: str(res.home),
    });
  } catch (err) {
    if (gen !== chatLoadGen) return;
    herdrChat.set({
      ...EMPTY_CHAT,
      archiveId,
      loading: false,
      hasTranscript: false,
      error: errorMessage(err),
    });
  }
}

export async function reopenArchivedHerdrChat(archiveId: string): Promise<boolean> {
  if (!archiveId || untracked(herdrArchiveReopening)) return false;
  herdrArchiveReopening.set(true);
  try {
    const res = await bridgeFetchJson("/api/herdr/archive/reopen", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: archiveId }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "恢复历史对话失败");
    }
    const paneId = str(res.pane_id || res.pane);
    selectedHerdrArchiveId.set("");
    if (paneId) {
      selectHerdrPane(paneId);
    }
    void fetchArchivedChats();
    notify("success", "已恢复对话会话");
    return true;
  } catch (err) {
    notify("error", `恢复失败：${errorMessage(err)}`);
    return false;
  } finally {
    herdrArchiveReopening.set(false);
  }
}

export async function loadEarlierHerdrChat(): Promise<void> {
  const cur = untracked(herdrChat);
  if (cur.loadingEarlier || cur.start <= 0) return;
  if (!cur.paneId && !cur.archiveId) return;
  herdrChat.update((prev) => ({ ...prev, loadingEarlier: true }));
  try {
    const path = cur.archiveId
      ? `/api/herdr/archive/chat?id=${encodeURIComponent(cur.archiveId)}&before=${cur.start}&limit=80`
      : `/api/herdr/chat?pane=${encodeURIComponent(cur.paneId)}&before=${cur.start}&limit=80`;
    const res = await bridgeFetchJson(path);
    const page = isRecord(res.page) ? res.page : {};
    const earlier = Array.isArray(page.items) ? (page.items as HerdrChatItem[]) : [];
    const nextStart = num(page.start) ?? 0;
    herdrChat.update((prev) => {
      if (prev.paneId !== cur.paneId || prev.archiveId !== cur.archiveId) return prev;
      const seen = new Set(earlier.map((item) => item.id));
      const merged = [...earlier, ...prev.items.filter((item) => !seen.has(item.id))];
      if (cur.paneId) rememberFirstPromptTitle(cur.paneId, merged);
      return { ...prev, items: merged, start: nextStart, loadingEarlier: false };
    });
    if (cur.paneId) savePaneToCache(cur.paneId);
  } catch (err) {
    herdrChat.update((prev) => ({ ...prev, loadingEarlier: false }));
    notify("error", `加载更早记录失败：${errorMessage(err)}`);
  }
}

export async function fetchInstalledAgents(workspaceId?: string): Promise<void> {
  if (!untracked(herdrBridge)) return;
  try {
    const qs = workspaceId ? `?workspace=${encodeURIComponent(workspaceId)}` : "";
    const res = await bridgeFetchJson(`/api/herdr/agents${qs}`);
    const parsed = Array.isArray(res.installed)
      ? res.installed.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      : null;
    if (workspaceId) {
      herdrWorkspaceAgents.update((cur) => ({ ...cur, [workspaceId]: parsed }));
      if (!res.wsl && parsed !== null) {
        herdrInstalledAgents.set(parsed);
      }
    } else {
      herdrInstalledAgents.set(parsed);
    }
  } catch {}
}

export function openHerdrSearch() {
  herdrSearchOpen.set(true);
}

let contentSearchSeq = 0;

export function closeHerdrSearch() {
  contentSearchSeq++;
  batch(() => {
    herdrSearchOpen.set(false);
    herdrSearchQuery.set("");
    herdrContentSearchHits.set([]);
    herdrContentSearching.set(false);
    herdrContentSearchExecutedQuery.set("");
  });
}

export function toggleHerdrSearch() {
  if (untracked(herdrSearchOpen)) closeHerdrSearch();
  else openHerdrSearch();
}

export function isHerdrPanePinned(
  pane: Pick<HerdrPaneInfo, "pane_id" | "tab_id" | "pinned">,
  pins: { tabs: readonly string[] } = herdrPins()
): boolean {
  if (pane.pinned === true) return true;
  if (pane.tab_id && pins.tabs.includes(pane.tab_id)) return true;
  return pins.tabs.includes(pane.pane_id);
}

export function isHerdrWorkspacePinned(
  workspaceId: string,
  pins: { workspaces: readonly string[] } = herdrPins()
): boolean {
  return Boolean(workspaceId && pins.workspaces.includes(workspaceId));
}

function applyHerdrPinsState(tabs: string[], workspaces: string[]) {
  const tabSet = new Set(tabs);
  batch(() => {
    herdrPins.set({ tabs, workspaces });
    if (lastRawSnapshot) {
      herdrWorkspaces.set(mergeOptimisticPanesIntoWorkspaces(parseHerdrSnapshot(lastRawSnapshot, tabs)));
    } else {
      herdrWorkspaces.update((groups) =>
        groups.map((g) => ({
          ...g,
          panes: g.panes.map((p) => {
            const pinned = tabSet.has(p.tab_id) || tabSet.has(p.pane_id);
            if (Boolean(p.pinned) === pinned) return p;
            if (pinned) return { ...p, pinned: true };
            const { pinned: _removed, ...rest } = p;
            return rest;
          }),
        }))
      );
    }
  });
}

export async function fetchHerdrPins(): Promise<void> {
  if (!untracked(herdrBridge)) return;
  try {
    const res = await bridgeFetchJson("/api/herdr/pins");
    const tabs = Array.isArray(res.tabs) ? res.tabs.filter((x): x is string => typeof x === "string") : [];
    const workspaces = Array.isArray(res.workspaces) ? res.workspaces.filter((x): x is string => typeof x === "string") : [];
    applyHerdrPinsState(tabs, workspaces);
  } catch {}
}

export async function setHerdrPanePinned(
  pane: Pick<HerdrPaneInfo, "pane_id" | "tab_id">,
  pinned: boolean
): Promise<boolean> {
  const key = pane.tab_id || pane.pane_id;
  if (!key) return false;
  const prev = untracked(herdrPins);
  const nextTabs = pinned
    ? prev.tabs.includes(key)
      ? prev.tabs
      : [key, ...prev.tabs]
    : prev.tabs.filter((t) => t !== key && t !== pane.pane_id && t !== pane.tab_id);
  applyHerdrPinsState(nextTabs, prev.workspaces);
  if (!untracked(herdrBridge)) return true;
  try {
    const res = await bridgeFetchJson("/api/herdr/pins", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tab: key, pinned }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "更新置顶状态失败");
    }
    const tabs = Array.isArray(res.tabs) ? res.tabs.filter((x): x is string => typeof x === "string") : nextTabs;
    const workspaces = Array.isArray(res.workspaces)
      ? res.workspaces.filter((x): x is string => typeof x === "string")
      : prev.workspaces;
    applyHerdrPinsState(tabs, workspaces);
    notify("success", pinned ? "已置顶对话" : "已取消置顶");
    return true;
  } catch (err) {
    applyHerdrPinsState(prev.tabs, prev.workspaces);
    notify("error", `更新置顶失败：${errorMessage(err)}`);
    return false;
  }
}

export function toggleHerdrPanePin(pane: Pick<HerdrPaneInfo, "pane_id" | "tab_id" | "pinned">): Promise<boolean> {
  return setHerdrPanePinned(pane, !isHerdrPanePinned(pane, untracked(herdrPins)));
}

export async function setHerdrWorkspacePinned(workspaceId: string, pinned: boolean): Promise<boolean> {
  if (!workspaceId) return false;
  const prev = untracked(herdrPins);
  const nextWorkspaces = pinned
    ? prev.workspaces.includes(workspaceId)
      ? prev.workspaces
      : [workspaceId, ...prev.workspaces]
    : prev.workspaces.filter((w) => w !== workspaceId);
  applyHerdrPinsState(prev.tabs, nextWorkspaces);
  if (!untracked(herdrBridge)) return true;
  try {
    const res = await bridgeFetchJson("/api/herdr/pins", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: workspaceId, pinned }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "更新工作区置顶失败");
    }
    const tabs = Array.isArray(res.tabs) ? res.tabs.filter((x): x is string => typeof x === "string") : prev.tabs;
    const workspaces = Array.isArray(res.workspaces)
      ? res.workspaces.filter((x): x is string => typeof x === "string")
      : nextWorkspaces;
    applyHerdrPinsState(tabs, workspaces);
    notify("success", pinned ? "已置顶工作区" : "已取消置顶工作区");
    return true;
  } catch (err) {
    applyHerdrPinsState(prev.tabs, prev.workspaces);
    notify("error", `更新工作区置顶失败：${errorMessage(err)}`);
    return false;
  }
}

export function toggleHerdrWorkspacePin(workspaceId: string): Promise<boolean> {
  return setHerdrWorkspacePinned(workspaceId, !isHerdrWorkspacePinned(workspaceId, untracked(herdrPins)));
}

export async function searchHerdrContent(query: string): Promise<HerdrContentSearchHit[]> {
  const clean = query.trim();
  const seq = ++contentSearchSeq;
  if (clean.length < 2 || !untracked(herdrBridge)) {
    batch(() => {
      herdrContentSearchHits.set([]);
      herdrContentSearching.set(false);
      herdrContentSearchExecutedQuery.set("");
    });
    return [];
  }
  herdrContentSearching.set(true);
  try {
    const res = await bridgeFetchJson(`/api/herdr/search?q=${encodeURIComponent(clean)}`);
    if (seq !== contentSearchSeq) return [];
    const hits: HerdrContentSearchHit[] = [];
    if (Array.isArray(res.hits)) {
      for (const raw of res.hits) {
        if (!isRecord(raw)) continue;
        const pane = str(raw.pane);
        const snippet = str(raw.snippet);
        if (pane && snippet) hits.push({ pane, snippet });
      }
    }
    batch(() => {
      herdrContentSearchHits.set(hits);
      herdrContentSearching.set(false);
      herdrContentSearchExecutedQuery.set(clean);
    });
    return hits;
  } catch {
    if (seq !== contentSearchSeq) return [];
    batch(() => {
      herdrContentSearchHits.set([]);
      herdrContentSearching.set(false);
      herdrContentSearchExecutedQuery.set(clean);
    });
    return [];
  }
}

export function openHerdrImageLightbox(images: readonly HerdrImageLightboxItem[], index = 0) {
  const clean = images.filter((img) => Boolean(img?.url));
  if (clean.length === 0) return;
  const clamped = Math.max(0, Math.min(index, clean.length - 1));
  herdrImageLightbox.set({ images: clean, index: clamped });
}

export function stepHerdrImageLightbox(delta: -1 | 1) {
  const cur = untracked(herdrImageLightbox);
  if (!cur) return;
  const next = cur.index + delta;
  if (next < 0 || next >= cur.images.length) return;
  herdrImageLightbox.set({ ...cur, index: next });
}

export function closeHerdrImageLightbox() {
  herdrImageLightbox.set(null);
}

export function openHerdrDeletePaneDialog(pane: HerdrPaneInfo) {
  herdrDeletingPane.set(pane);
}

export function closeHerdrDeletePaneDialog() {
  if (untracked(herdrDeletingPaneBusy)) return;
  herdrDeletingPane.set(null);
}

export function openHerdrRewindDialog(paneId?: string, initialMessageId = "") {
  const id = paneId || untracked(selectedHerdrPaneId);
  if (!id || untracked(selectedHerdrArchiveId)) return;
  herdrRewindDialog.set({ paneId: id, initialMessageId });
}

export function closeHerdrRewindDialog() {
  herdrRewindDialog.set(null);
}

export function openHerdrSubagentModal(target: HerdrSubagentModalTarget) {
  herdrSubagentModal.set(target);
}

export function closeHerdrSubagentModal() {
  herdrSubagentModal.set(null);
}

export function openHerdrPrMergeDialog(pane: HerdrPaneInfo, pr: HerdrPRInfo) {
  herdrPrMergeDialog.set({ pane, pr });
}

export function closeHerdrPrMergeDialog() {
  if (untracked(herdrPrMerging)) return;
  herdrPrMergeDialog.set(null);
}

export async function deleteHerdrPane(
  paneId: string,
  opts?: { sessionRecord?: boolean }
): Promise<boolean> {
  if (!paneId) return false;
  if (isPendingHerdrPaneId(paneId)) {
    await closeHerdrPane(paneId);
    herdrDeletingPane.set(null);
    return true;
  }
  herdrDeletingPaneBusy.set(true);
  try {
    const pane = untracked(herdrAllPanes).find((p) => p.pane_id === paneId);
    const res = await bridgeFetchJson("/api/herdr/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pane: paneId,
        ...(opts?.sessionRecord === true ? { session_record: true } : {}),
      }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "删除会话失败");
    }
    promotedPiPanes.delete(paneId);
    removePaneLocally(paneId);
    if (pane) {
      const prevPins = untracked(herdrPins);
      const filteredTabs = prevPins.tabs.filter((t) => t !== pane.tab_id && t !== pane.pane_id);
      if (filteredTabs.length !== prevPins.tabs.length) {
        herdrPins.set({ ...prevPins, tabs: filteredTabs });
      }
    }
    herdrDeletingPane.set(null);
    void fetchArchivedChats();
    const removed = Array.isArray(res.removed) ? res.removed.length : 0;
    notify("info", removed > 0 ? `已删除会话并清理 ${removed} 个会话记录文件` : "已删除该 Herdr 会话");
    return true;
  } catch (err) {
    notify("error", `删除会话失败：${errorMessage(err)}`);
    return false;
  } finally {
    herdrDeletingPaneBusy.set(false);
  }
}

export async function forgetArchivedHerdrChat(archiveId: string): Promise<boolean> {
  if (!archiveId) return false;
  const prev = untracked(herdrArchivedChats);
  const target = prev.find((c) => c.id === archiveId);
  herdrArchivedChats.set(prev.filter((c) => c.id !== archiveId));
  const wasSelected = untracked(selectedHerdrArchiveId) === archiveId;
  if (wasSelected) {
    selectedHerdrArchiveId.set("");
    herdrChat.set(EMPTY_CHAT);
  }
  try {
    const res = await bridgeFetchJson(`/api/herdr/archive/${encodeURIComponent(archiveId)}`, {
      method: "DELETE",
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "移除历史记录失败");
    }
    notify("info", target ? `已从历史列表移除「${target.title}」` : "已从历史列表移除");
    return true;
  } catch (err) {
    herdrArchivedChats.set(prev);
    if (wasSelected) selectedHerdrArchiveId.set(archiveId);
    notify("error", `移除失败：${errorMessage(err)}`);
    return false;
  }
}

export async function fetchHerdrRewindPoints(paneId: string): Promise<HerdrRewindInfo> {
  if (!paneId || !untracked(herdrBridge)) {
    return { supported: false, reason: "bridge_unavailable", conversation: false, code: false, points: [] };
  }
  const res = await bridgeFetchJson(`/api/herdr/rewind/points?pane=${encodeURIComponent(paneId)}`);
  const points: HerdrRewindPoint[] = [];
  if (Array.isArray(res.points)) {
    for (const raw of res.points) {
      if (!isRecord(raw)) continue;
      const id = str(raw.id);
      if (!id) continue;
      const modes = Array.isArray(raw.modes)
        ? raw.modes.filter((m): m is HerdrRewindMode => m === "both" || m === "conversation" || m === "code")
        : [];
      const images = num(raw.images);
      const time = str(raw.time);
      points.push({
        id,
        text: typeof raw.text === "string" ? raw.text : "",
        ...(time ? { time } : {}),
        ...(images !== undefined && images > 0 ? { images } : {}),
        code: raw.code === true,
        modes,
      });
    }
  }
  const reason = str(res.reason);
  const agent = str(res.agent);
  return {
    supported: res.supported === true,
    ...(reason ? { reason } : {}),
    conversation: res.conversation === true,
    code: res.code === true,
    ...(agent ? { agent } : {}),
    points,
  };
}

export async function fetchHerdrRewindPreview(paneId: string, messageId: string): Promise<HerdrRewindChanges | null> {
  if (!paneId || !messageId || !untracked(herdrBridge)) return null;
  const qs = new URLSearchParams({ pane: paneId, message: messageId });
  const res = await bridgeFetchJson(`/api/herdr/rewind/preview?${qs.toString()}`);
  if (!isRecord(res.changes)) return null;
  const c = res.changes;
  return {
    files: num(c.files) ?? 0,
    insertions: num(c.insertions) ?? 0,
    deletions: num(c.deletions) ?? 0,
    paths: Array.isArray(c.paths) ? c.paths.filter((p): p is string => typeof p === "string") : [],
  };
}

export async function executeHerdrRewind(
  paneId: string,
  messageId: string,
  mode: HerdrRewindMode
): Promise<{ ok: boolean; text?: string; files?: number; error?: string }> {
  if (!paneId || !messageId) return { ok: false, error: "参数无效" };
  try {
    const res = await bridgeFetchJson("/api/herdr/rewind", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane_id: paneId, message_id: messageId, mode }),
    });
    if (isRecord(res.error)) {
      const msg = str(res.error.message) || "回退检查点失败";
      notify("error", msg);
      return { ok: false, error: msg };
    }
    const restoredText = typeof res.text === "string" ? res.text : "";
    const files = num(res.files);
    const rewoundConversation = res.conversation === true || mode !== "code";
    if (rewoundConversation && restoredText) {
      herdrComposerDrafts.update((cur) => ({ ...cur, [paneId]: restoredText }));
    }
    evictCachedPane(paneId);
    if (untracked(selectedHerdrPaneId) === paneId && !untracked(selectedHerdrArchiveId)) {
      void loadAndFollowPaneChat(paneId, { forceChatMode: true, forceReplace: true });
    }
    const summaryParts: string[] = [];
    if (mode !== "code") summaryParts.push("对话已回退");
    if (mode !== "conversation") {
      summaryParts.push(files !== undefined ? `已恢复 ${files} 个代码文件` : "代码已回退");
    }
    notify("success", summaryParts.join("，") || "回退完成");
    return { ok: true, ...(restoredText ? { text: restoredText } : {}), ...(files !== undefined ? { files } : {}) };
  } catch (err) {
    const msg = errorMessage(err);
    notify("error", `回退检查点失败：${msg}`);
    return { ok: false, error: msg };
  }
}

export async function fetchHerdrSubagentTranscript(opts: {
  paneId?: string;
  archiveId?: string;
  toolId: string;
  before?: number;
  limit?: number;
}): Promise<{ ok: true; data: HerdrSubagentTranscript } | { ok: false; error: string }> {
  if (!opts.toolId || !untracked(herdrBridge)) {
    return { ok: false, error: "Herdr 桥接服务尚未连接" };
  }
  try {
    const qs = new URLSearchParams({ tool: opts.toolId, limit: String(opts.limit ?? 200) });
    if (opts.before !== undefined && opts.before >= 0) qs.set("before", String(opts.before));
    let path: string;
    if (opts.archiveId) {
      qs.set("id", opts.archiveId);
      path = `/api/herdr/archive/subagent?${qs.toString()}`;
    } else if (opts.paneId) {
      qs.set("pane", opts.paneId);
      path = `/api/herdr/subagent?${qs.toString()}`;
    } else {
      return { ok: false, error: "缺少会话标识" };
    }
    const res = await bridgeFetchJson(path);
    if (isRecord(res.error)) {
      return { ok: false, error: str(res.error.message) || "暂无该子智能体的详细对话记录" };
    }
    const agentObj = isRecord(res.agent) ? res.agent : {};
    const pageObj = isRecord(res.page) ? res.page : {};
    const items = Array.isArray(pageObj.items) ? (pageObj.items as HerdrChatItem[]) : [];
    const type = str(agentObj.type);
    const description = str(agentObj.description);
    return {
      ok: true,
      data: {
        agent: {
          ...(type ? { type } : {}),
          ...(description ? { description } : {}),
          ...(typeof agentObj.finished === "boolean" ? { finished: agentObj.finished } : {}),
        },
        items,
        start: num(pageObj.start) ?? 0,
        end: num(pageObj.end) ?? 0,
      },
    };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

function parsePrInfo(raw: unknown): HerdrPRInfo | null {
  if (!isRecord(raw)) return null;
  const number = num(raw.number);
  const url = str(raw.url);
  if (!number || !url) return null;
  const state: HerdrPRState = raw.state === "MERGED" || raw.state === "CLOSED" ? raw.state : "OPEN";
  const checks: HerdrPRChecks | null =
    raw.checks === "pending" || raw.checks === "success" || raw.checks === "failure" ? raw.checks : null;
  return {
    number,
    url,
    title: str(raw.title),
    state,
    draft: raw.draft === true,
    branch: str(raw.branch),
    base: str(raw.base),
    checks,
    mergeable: str(raw.mergeable) || "UNKNOWN",
    review: str(raw.review) || null,
  };
}

export async function fetchHerdrPrs(): Promise<Record<string, HerdrPRInfo>> {
  if (!untracked(herdrBridge)) return {};
  try {
    const res = await bridgeFetchJson("/api/herdr/prs");
    const next: Record<string, HerdrPRInfo> = {};
    if (isRecord(res.prs)) {
      for (const [paneId, rawPr] of Object.entries(res.prs)) {
        const parsed = parsePrInfo(rawPr);
        if (parsed) next[paneId] = parsed;
      }
    }
    herdrPrs.set(next);
    return next;
  } catch {
    return untracked(herdrPrs);
  }
}

export async function mergeHerdrPr(
  paneId: string,
  prNumber: number
): Promise<{ ok: boolean; error?: string }> {
  if (!paneId || !prNumber || untracked(herdrPrMerging)) {
    return { ok: false, error: "参数无效或正在合并中" };
  }
  herdrPrMerging.set(true);
  try {
    const res = await bridgeFetchJson("/api/herdr/pr/merge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane: paneId, number: prNumber }),
    });
    if (isRecord(res.error)) {
      const msg = str(res.error.message) || `合并 PR #${prNumber} 失败`;
      notify("error", msg);
      return { ok: false, error: msg };
    }
    if (res.ok === false) {
      const msg = typeof res.error === "string" && res.error.trim() ? res.error.trim() : `合并 PR #${prNumber} 失败`;
      notify("error", msg);
      return { ok: false, error: msg };
    }
    herdrPrs.update((cur) => {
      const existing = cur[paneId];
      if (!existing || existing.number !== prNumber) return cur;
      return { ...cur, [paneId]: { ...existing, state: "MERGED" } };
    });
    herdrPrMergeDialog.set(null);
    notify("success", `PR #${prNumber} 已合并`);
    void fetchHerdrPrs();
    return { ok: true };
  } catch (err) {
    const msg = errorMessage(err);
    notify("error", `合并 PR #${prNumber} 失败：${msg}`);
    return { ok: false, error: msg };
  } finally {
    herdrPrMerging.set(false);
  }
}

export async function askHerdrFixPrCi(paneId: string, pr: HerdrPRInfo): Promise<boolean> {
  if (!paneId) return false;
  selectHerdrPane(paneId);
  herdrViewMode.set("chat");
  const prompt = `请检查并修复当前分支 PR #${pr.number}${pr.title ? `（${pr.title}）` : ""} 的失败 CI 检查。`;
  return await sendHerdrPrompt(prompt);
}

// ---- Phase 3: Sidebar mode, unread tracking, persisted drafts, Landed, Mutes, Rename, Health Recovery, Branch & Edit ----

export function setHerdrSidebarMode(mode: HerdrSidebarMode) {
  herdrSidebarMode.set(mode);
  try {
    Storage.setItem(STORAGE_SIDEBAR_MODE, mode);
  } catch {}
}

export function setHerdrComposerDraft(paneKey: string, value: string) {
  const key = paneKey || "__default__";
  const cur = untracked(herdrComposerDrafts);
  if ((cur[key] ?? "") === value) return;
  const next = { ...cur };
  if (value) next[key] = value;
  else delete next[key];
  herdrComposerDrafts.set(next);
  writeStorageJson(STORAGE_DRAFTS, next);
}

export function requestHerdrComposerFocus() {
  herdrComposerFocusTick.update((n) => n + 1);
}

export function recordHerdrInputHistory(paneId: string, text: string) {
  const clean = text.trim();
  if (!paneId || !clean) return;
  herdrInputHistory.update((map) => {
    const prev = map[paneId] ?? [];
    if (prev[prev.length - 1] === clean) return map;
    const next = [...prev.slice(-29), clean];
    return { ...map, [paneId]: next };
  });
}

export function markHerdrPaneSeen(paneId: string, atMs = Date.now()) {
  if (!paneId) return;
  const cur = untracked(herdrPaneLastSeen);
  if ((cur[paneId] ?? 0) >= atMs) return;
  const next = { ...cur, [paneId]: atMs };
  herdrPaneLastSeen.set(next);
  writeStorageJson(STORAGE_LAST_SEEN, next);
}

export function markAllHerdrRead(nowMs = Date.now()) {
  const next = { ...untracked(herdrPaneLastSeen) };
  for (const p of untracked(herdrAllPanes)) {
    const activeMs = p.last_active_at ? (p.last_active_at < 1e12 ? p.last_active_at * 1000 : p.last_active_at) : 0;
    next[p.pane_id] = Math.max(nowMs, activeMs + 1);
  }
  herdrPaneLastSeen.set(next);
  writeStorageJson(STORAGE_LAST_SEEN, next);
}

export function openHerdrChatFind() {
  herdrChatFindOpen.set(true);
}

export function closeHerdrChatFind() {
  herdrChatFindOpen.set(false);
  herdrChatFindQuery.set("");
}

export function toggleHerdrChatFind() {
  if (untracked(herdrChatFindOpen)) closeHerdrChatFind();
  else openHerdrChatFind();
}

export function openHerdrRenamePaneDialog(pane: HerdrPaneInfo) {
  herdrRenamingPane.set(pane);
}

export function closeHerdrRenamePaneDialog() {
  if (untracked(herdrRenamingPaneBusy)) return;
  herdrRenamingPane.set(null);
}

export async function renameHerdrPane(pane: HerdrPaneInfo, label: string): Promise<boolean> {
  const tabId = pane.tab_id || pane.pane_id;
  if (!tabId || untracked(herdrRenamingPaneBusy)) return false;
  const nextLabel = label.trim();
  herdrRenamingPaneBusy.set(true);
  try {
    await herdrRpc("tab.rename", { tab_id: tabId, label: nextLabel });
    herdrWorkspaces.update((groups) =>
      groups.map((g) => ({
        ...g,
        panes: g.panes.map((p) =>
          p.pane_id === pane.pane_id
            ? {
                ...p,
                tab_title: nextLabel,
                title: nextLabel || resolveConversationTitle({ cwd: p.cwd, agent: effectivePaneAgent(p), paneId: p.pane_id }),
              }
            : p
        ),
      }))
    );
    herdrRenamingPane.set(null);
    notify("success", nextLabel ? "已重命名对话" : "已恢复自动命名");
    return true;
  } catch (err) {
    notify("error", `重命名失败：${errorMessage(err)}`);
    return false;
  } finally {
    herdrRenamingPaneBusy.set(false);
  }
}

export async function fetchHerdrLanded(): Promise<Record<string, HerdrLandedInfo>> {
  if (!untracked(herdrBridge)) return {};
  try {
    const res = await bridgeFetchJson("/api/herdr/landed");
    const rawMap = isRecord(res.landed) ? res.landed : {};
    const out: Record<string, HerdrLandedInfo> = {};
    for (const [paneId, val] of Object.entries(rawMap)) {
      if (!isRecord(val)) continue;
      const state = val.state === "dirty" || val.state === "ahead" || val.state === "landed" ? val.state : null;
      if (!state) continue;
      out[paneId] = {
        state,
        branch: str(val.branch),
        base: str(val.base),
        ahead: num(val.ahead) ?? 0,
        changes: num(val.changes) ?? 0,
      };
    }
    herdrLanded.set(out);
    return out;
  } catch {
    return untracked(herdrLanded);
  }
}

function parseMutesPayload(raw: unknown): HerdrMutesState {
  if (!isRecord(raw)) return { workspaces: [], tabs: [] };
  const workspaces = Array.isArray(raw.workspaces)
    ? raw.workspaces.filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  const tabs = Array.isArray(raw.tabs)
    ? raw.tabs.filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  return { workspaces, tabs };
}

export async function fetchHerdrMutes(): Promise<HerdrMutesState> {
  if (!untracked(herdrBridge)) return { workspaces: [], tabs: [] };
  try {
    const res = await bridgeFetchJson("/api/herdr/mutes");
    const parsed = parseMutesPayload(res);
    herdrMutes.set(parsed);
    return parsed;
  } catch {
    return untracked(herdrMutes);
  }
}

export function isHerdrWorkspaceMuted(workspaceId: string, mutes = herdrMutes()): boolean {
  return Boolean(workspaceId && mutes.workspaces.includes(workspaceId));
}

export function isHerdrPaneMuted(
  pane: Pick<HerdrPaneInfo, "pane_id" | "tab_id" | "workspace_id">,
  mutes = herdrMutes()
): boolean {
  return (
    Boolean(pane.tab_id && mutes.tabs.includes(pane.tab_id)) ||
    mutes.tabs.includes(pane.pane_id) ||
    isHerdrWorkspaceMuted(pane.workspace_id, mutes)
  );
}

export async function toggleHerdrPaneMute(pane: Pick<HerdrPaneInfo, "pane_id" | "tab_id" | "workspace_id">): Promise<boolean> {
  const key = pane.tab_id || pane.pane_id;
  if (!key) return false;
  const prev = untracked(herdrMutes);
  const wasMuted = prev.tabs.includes(key);
  const nextMuted = !wasMuted;
  herdrMutes.set({
    ...prev,
    tabs: nextMuted ? Array.from(new Set([...prev.tabs, key])) : prev.tabs.filter((id) => id !== key),
  });
  try {
    const res = await bridgeFetchJson("/api/herdr/mutes", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tab: key, muted: nextMuted }),
    });
    if (isRecord(res.error)) throw new Error(str(res.error.message) || "静音设置失败");
    herdrMutes.set(parseMutesPayload(res));
    notify("info", nextMuted ? "已静音此对话通知" : "已恢复此对话通知");
    return true;
  } catch (err) {
    herdrMutes.set(prev);
    notify("error", `静音设置失败：${errorMessage(err)}`);
    return false;
  }
}

export async function toggleHerdrWorkspaceMute(workspaceId: string): Promise<boolean> {
  if (!workspaceId) return false;
  const prev = untracked(herdrMutes);
  const wasMuted = prev.workspaces.includes(workspaceId);
  const nextMuted = !wasMuted;
  herdrMutes.set({
    ...prev,
    workspaces: nextMuted
      ? Array.from(new Set([...prev.workspaces, workspaceId]))
      : prev.workspaces.filter((id) => id !== workspaceId),
  });
  try {
    const res = await bridgeFetchJson("/api/herdr/mutes", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: workspaceId, muted: nextMuted }),
    });
    if (isRecord(res.error)) throw new Error(str(res.error.message) || "静音设置失败");
    herdrMutes.set(parseMutesPayload(res));
    notify("info", nextMuted ? "已静音该工作区通知" : "已恢复该工作区通知");
    return true;
  } catch (err) {
    herdrMutes.set(prev);
    notify("error", `工作区静音设置失败：${errorMessage(err)}`);
    return false;
  }
}

export async function resumeHerdrNow(paneId: string, text?: string, send = true): Promise<boolean> {
  if (!paneId || untracked(herdrResumingPaneId) === paneId) return false;
  herdrResumingPaneId.set(paneId);
  try {
    const res = await bridgeFetchJson("/api/herdr/resume-now", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane_id: paneId, ...(text ? { text } : {}), send }),
    });
    if (isRecord(res.error)) throw new Error(str(res.error.message) || "恢复会话失败");
    herdrWorkspaces.update((groups) =>
      groups.map((g) => ({
        ...g,
        panes: g.panes.map((p): HerdrPaneInfo => {
          if (p.pane_id !== paneId) return p;
          const {
            disconnected: _d,
            usage_limit: _u,
            scheduled_resume: _s,
            blocked_kind: _b,
            ...rest
          } = p;
          return {
            ...rest,
            status: send ? "working" : "idle",
          };
        }),
      }))
    );
    notify("success", send ? "已恢复会话并继续执行" : "已重新连接 Agent 会话");
    return true;
  } catch (err) {
    notify("error", `恢复失败：${errorMessage(err)}`);
    return false;
  } finally {
    if (untracked(herdrResumingPaneId) === paneId) herdrResumingPaneId.set("");
  }
}

export async function scheduleHerdrResume(
  paneId: string,
  sendAt: number,
  text = "Continue",
  reason: "usage_limit" | "manual" = "usage_limit"
): Promise<boolean> {
  if (!paneId || !Number.isFinite(sendAt) || sendAt <= 0) return false;
  try {
    const res = await bridgeFetchJson("/api/herdr/schedule-resume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane_id: paneId, send_at: sendAt, text, reason }),
    });
    if (isRecord(res.error)) throw new Error(str(res.error.message) || "预约续跑失败");
    const scheduled: HerdrScheduledResumeInfo = { send_at: sendAt, text, reason };
    herdrWorkspaces.update((groups) =>
      groups.map((g) => ({
        ...g,
        panes: g.panes.map((p) => (p.pane_id === paneId ? { ...p, scheduled_resume: scheduled } : p)),
      }))
    );
    notify("success", "已预约额度重置后自动续跑");
    return true;
  } catch (err) {
    notify("error", `预约续跑失败：${errorMessage(err)}`);
    return false;
  }
}

export async function cancelHerdrResume(paneId: string): Promise<boolean> {
  if (!paneId) return false;
  try {
    const res = await bridgeFetchJson(`/api/herdr/schedule-resume?pane_id=${encodeURIComponent(paneId)}`, {
      method: "DELETE",
    });
    if (isRecord(res.error)) throw new Error(str(res.error.message) || "取消预约失败");
    herdrWorkspaces.update((groups) =>
      groups.map((g) => ({
        ...g,
        panes: g.panes.map((p): HerdrPaneInfo => {
          if (p.pane_id !== paneId) return p;
          const { scheduled_resume: _s, ...rest } = p;
          return rest;
        }),
      }))
    );
    notify("info", "已取消自动续跑预约");
    return true;
  } catch (err) {
    notify("error", `取消预约失败：${errorMessage(err)}`);
    return false;
  }
}

export async function branchHerdrConversation(
  paneId: string,
  messageId = "",
  mode: "after" | "before" = "after"
): Promise<{ ok: boolean; newPaneId?: string }> {
  if (!paneId || untracked(herdrBranchingPaneId) === paneId) return { ok: false };
  herdrBranchingPaneId.set(paneId);
  try {
    const res = await bridgeFetchJson("/api/herdr/branch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane_id: paneId, ...(messageId ? { message_id: messageId } : {}), mode }),
    });
    if (isRecord(res.error)) throw new Error(str(res.error.message) || "创建分叉会话失败");
    const newPaneId = str(res.pane_id || res.pane);
    if (newPaneId) selectHerdrPane(newPaneId);
    notify("success", "已从此节点创建分叉会话");
    return { ok: true, ...(newPaneId ? { newPaneId } : {}) };
  } catch (err) {
    notify("error", `分叉会话失败：${errorMessage(err)}`);
    return { ok: false };
  } finally {
    if (untracked(herdrBranchingPaneId) === paneId) herdrBranchingPaneId.set("");
  }
}

/** True retry: rewinds conversation to before the turn's user message when possible, then re-sends cleanly. */
export async function retryHerdrTurn(
  paneId: string,
  userText: string,
  userItemId?: string
): Promise<boolean> {
  const clean = userText.trim();
  if (!paneId || !clean) return false;
  if (userItemId) {
    try {
      const rw = await bridgeFetchJson("/api/herdr/rewind", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pane_id: paneId, message_id: userItemId, mode: "conversation" }),
      });
      if (!isRecord(rw.error)) {
        evictCachedPane(paneId);
        void loadAndFollowPaneChat(paneId, { forceChatMode: true, forceReplace: true });
      }
    } catch {
      // Fall back to sending prompt directly if rewind isn't supported for this agent.
    }
  }
  return await sendHerdrPrompt(clean);
}

export function startEditHerdrMessage(paneId: string, messageId: string, text: string) {
  if (!paneId) return;
  herdrPendingEditResend.set({ paneId, messageId, originalText: text });
  setHerdrComposerDraft(paneId, text);
  requestHerdrComposerFocus();
}

export function cancelEditHerdrMessage() {
  const pending = untracked(herdrPendingEditResend);
  if (pending) {
    setHerdrComposerDraft(pending.paneId, "");
  }
  herdrPendingEditResend.set(null);
}

function normFolderKey(dir: string | undefined): string {
  return (dir ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Resolves which active workspace an archived chat belongs to (or null if its workspace was closed). */
export function matchArchiveToWorkspace(
  chat: HerdrArchivedChat,
  workspaces: readonly HerdrWorkspaceGroup[]
): string | null {
  if (chat.workspace_id) {
    const byId = workspaces.find((w) => w.workspace_id === chat.workspace_id);
    if (byId) return byId.workspace_id;
  }
  const chatFolder = normFolderKey(chat.folder || chat.cwd);
  if (chatFolder) {
    const byFolder = workspaces.find((w) => {
      if (normFolderKey(w.cwd) === chatFolder) return true;
      return (w.extraDirs ?? []).some((d) => normFolderKey(d) === chatFolder);
    });
    if (byFolder) return byFolder.workspace_id;
  }
  const chatWsName = chat.workspace.trim().toLowerCase();
  if (chatWsName) {
    const byName = workspaces.find((w) => w.name.trim().toLowerCase() === chatWsName);
    if (byName) return byName.workspace_id;
  }
  return null;
}

const PREFERRED_QUICK_AGENTS = ["claude", "codex", "pi", "agy", "opencode", "omp", "amp", "devin", "grok"];

/** Resolves the agent to launch on quick-create (+): previous agent in this workspace, else global last agent, else installed default. */
export function resolveQuickAgentForWorkspace(ws: HerdrWorkspaceGroup): string {
  const sortedPanes = [...ws.panes].sort((a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0));
  for (const p of sortedPanes) {
    const agent = effectivePaneAgent(p);
    if (agent) return agent;
  }
  const archives = untracked(herdrArchivedChats)
    .filter((c) => matchArchiveToWorkspace(c, [ws]) === ws.workspace_id && Boolean(c.agent?.trim()))
    .sort((a, b) => (b.last_active_at || b.archived_at) - (a.last_active_at || a.archived_at));
  if (archives[0]?.agent?.trim()) {
    return archives[0].agent.trim().toLowerCase();
  }
  const remembered = untracked(herdrLastAgent).trim().toLowerCase();
  if (remembered) return remembered;
  const globalPanes = [...untracked(herdrAllPanes)].sort((a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0));
  for (const p of globalPanes) {
    const agent = effectivePaneAgent(p);
    if (agent) return agent;
  }
  const installed = (untracked(herdrInstalledAgents) ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean);
  for (const pref of PREFERRED_QUICK_AGENTS) {
    if (installed.includes(pref)) return pref;
  }
  return installed[0] ?? "";
}

export function selectHerdrPane(paneId: string) {
  userPickedPane = true;
  userChoseViewMode = false;
  const prevChat = untracked(herdrChat);
  if (prevChat.paneId && prevChat.paneId !== paneId && !prevChat.archiveId) {
    savePaneToCache(prevChat.paneId);
  }
  const cached = getCachedPane(paneId);
  batch(() => {
    selectedHerdrArchiveId.set("");
    selectedHerdrPaneId.set(paneId);
    clearHerdrContext();
    herdrAttachments.set([]);
    if (cached) {
      herdrPrompt.set(null);
      herdrChat.set({ ...cached.chat, loading: false, loadingEarlier: false, error: "" });
      herdrModels.set(cached.models);
      herdrCommands.set(cached.commands);
      herdrMentions.set(cached.mentions);
      commandsFetchedKey = cached.commandsKey;
      commandsFetchedAt = cached.commandsFetchedAt;
    } else {
      const curModels = untracked(herdrModels);
      if (curModels && curModels.paneId !== paneId) {
        herdrModels.set(null);
      }
      const curChat = untracked(herdrChat);
      if (curChat.paneId !== paneId || curChat.archiveId) {
        herdrCommands.set([]);
        herdrMentions.set([]);
        commandsFetchedKey = "";
        commandsFetchedAt = 0;
        herdrPrompt.set(null);
        herdrChat.set({ ...EMPTY_CHAT, paneId });
      }
    }
    const pane = untracked(herdrAllPanes).find((p) => p.pane_id === paneId);
    const agent = resolvePaneAgent(pane, paneId);
    if (agent) herdrLastAgent.set(agent);
    const canChat = !pane || paneOpensAsChat(pane) || Boolean(agent);
    if (!canChat) {
      herdrViewMode.set("terminal");
    } else if (persistedViewModePref === "terminal" && !pane?.sleeping) {
      herdrViewMode.set("terminal");
    } else {
      herdrViewMode.set("chat");
    }
    const activeMs = pane?.last_active_at
      ? pane.last_active_at < 1e12
        ? pane.last_active_at * 1000
        : pane.last_active_at
      : 0;
    markHerdrPaneSeen(paneId, Math.max(Date.now(), activeMs + 1));
    herdrChatFindOpen.set(false);
    herdrChatFindQuery.set("");
  });
}

export function selectHerdrArchive(archiveId: string) {
  userPickedPane = true;
  userChoseViewMode = false;
  saveActivePaneToCache();
  batch(() => {
    selectedHerdrArchiveId.set(archiveId);
    const arch = untracked(herdrArchivedChats).find((c) => c.id === archiveId);
    if (arch?.agent?.trim()) herdrLastAgent.set(arch.agent.trim().toLowerCase());
    herdrViewMode.set("chat");
    clearHerdrContext();
    herdrAttachments.set([]);
  });
}

/** Switches between Chat and Terminal views; persists preference and re-fetches transcript when entering Chat if missing. */
export function switchHerdrViewMode(mode: "chat" | "terminal") {
  userChoseViewMode = true;
  persistedViewModePref = mode;
  try {
    Storage.setItem(STORAGE_VIEW_MODE, mode);
  } catch {}
  herdrViewMode.set(mode);
  if (mode === "chat") {
    requestHerdrComposerFocus();
    const archId = untracked(selectedHerdrArchiveId);
    if (archId) return;
    const paneId = untracked(selectedHerdrPaneId);
    const cur = untracked(herdrChat);
    if (paneId && untracked(herdrBridge) && (cur.paneId !== paneId || !cur.hasTranscript || cur.items.length === 0)) {
      void loadAndFollowPaneChat(paneId, { forceChatMode: true });
    }
  }
}

export function findHerdrPaneByTerminal(paneOrTerminalId?: string): string {
  const target = paneOrTerminalId?.trim() ?? "";
  if (!target) return "";
  const bare = target.startsWith("hc:") ? target.slice(3) : target;
  const all = untracked(herdrAllPanes);
  const exact = all.find(
    (p) =>
      p.pane_id === target ||
      p.pane_id === bare ||
      p.pane_id === `hc:${bare}` ||
      p.pane_id.endsWith(`:${bare}`) ||
      p.tab_id === target ||
      p.tab_id === `hc:${bare}`
  );
  return exact?.pane_id ?? "";
}

type EmbeddedHerdrMeta = { cwd?: string; label?: string; spaceId?: string; spaceName?: string };
type EmbeddedHerdrOpener = (terminal: string, meta?: EmbeddedHerdrMeta) => Promise<string>;
let embeddedHerdrOpenerOverride: EmbeddedHerdrOpener | null = null;

/** Test-only override for deterministic open/failure scenarios without a live bridge. */
export function setEmbeddedHerdrOpener(opener: EmbeddedHerdrOpener | null) {
  embeddedHerdrOpenerOverride = opener;
}

function focusEmbeddedPane(paneId: string, fallbackSpaceId?: string) {
  closeHerdrSearch();
  selectHerdrPane(paneId);
  const pane = untracked(herdrAllPanes).find((p) => p.pane_id === paneId);
  const targetWsId = pane?.workspace_id || fallbackSpaceId?.trim() || "";
  if (targetWsId) {
    selectedHerdrWorkspaceId.set(targetWsId);
    setLiveWorkspaceExpanded(targetWsId, true);
  }
}

function ensureFallbackPaneEntry(paneId: string, terminal: string, meta?: EmbeddedHerdrMeta) {
  if (untracked(herdrAllPanes).some((p) => p.pane_id === paneId)) return;
  const cwd = meta?.cwd?.trim() || "";
  const requestedSpaceId = meta?.spaceId?.trim() || "";
  const existingGroup = untracked(herdrWorkspaces).find(
    (g) =>
      (requestedSpaceId && (g.workspace_id === requestedSpaceId || g.name === requestedSpaceId)) ||
      (cwd && g.cwd === cwd)
  );
  const wsName = existingGroup?.name || meta?.spaceName?.trim() || shortFolderName(cwd) || "DeepBot";
  const wsId = existingGroup?.workspace_id || requestedSpaceId || `deepbot:direct:${wsName}`;
  const fallbackPane: HerdrPaneInfo = {
    pane_id: paneId,
    tab_id: `tab:${paneId}`,
    workspace_id: wsId,
    workspace_name: wsName,
    tab_title: meta?.label?.trim() || terminal,
    title: meta?.label?.trim() || terminal,
    cwd,
    agent: "",
    status: "idle",
  };
  herdrWorkspaces.update((groups) => {
    const idx = groups.findIndex((g) => g.workspace_id === wsId || (cwd && g.cwd === cwd));
    if (idx >= 0) {
      return groups.map((g, i) => (i === idx ? { ...g, panes: [...g.panes, fallbackPane] } : g));
    }
    return [...groups, { workspace_id: wsId, name: wsName, cwd, panes: [fallbackPane] }];
  });
}

/** Locates and selects a live Herdr terminal inside DeepBot's embedded Herdr surface without external windows. */
export async function openEmbeddedHerdrTerminal(
  terminal: string,
  meta?: EmbeddedHerdrMeta
): Promise<string> {
  const clean = terminal.trim();
  if (!clean) throw new Error("Herdr 终端地址无效");
  if (embeddedHerdrOpenerOverride) {
    const paneId = await embeddedHerdrOpenerOverride(clean, meta);
    focusEmbeddedPane(paneId, meta?.spaceId);
    return paneId;
  }

  const existing = findHerdrPaneByTerminal(clean);
  if (existing) {
    focusEmbeddedPane(existing, meta?.spaceId);
    return existing;
  }

  const b = untracked(herdrBridge);
  if (!b) {
    throw new Error(`Herdr 里的终端 ${clean} 已不存在或已关闭`);
  }

  if (!untracked(herdrOnline)) {
    await startHerdrCore();
  }
  await refreshHerdr();
  for (let i = 0; i < 10; i++) {
    const found = findHerdrPaneByTerminal(clean);
    if (found) {
      focusEmbeddedPane(found, meta?.spaceId);
      return found;
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  const candidateId = clean.startsWith("hc:") ? clean : `hc:${clean}`;
  try {
    await herdrRpc("pane.read", { pane_id: candidateId, source: "visible", format: "text" });
    ensureFallbackPaneEntry(candidateId, clean, meta);
    focusEmbeddedPane(candidateId, meta?.spaceId);
    return candidateId;
  } catch {
    throw new Error(`Herdr 里的终端 ${clean} 已不存在或已关闭`);
  }
}

export async function refreshHerdr(): Promise<void> {
  const b = untracked(herdrBridge);
  if (!b) {
    notify("info", "Herdr 桥接服务正在连接中…");
    return;
  }
  try {
    const info = await bridgeFetchJson("/api/herdr/info");
    herdrOnline.set(info.online === true);
    herdrOfflineReason.set(typeof info.offline_reason === "string" ? info.offline_reason : "");
    openEventsSocket();
    void fetchArchivedChats();
    void fetchHerdrPins();
    void fetchHerdrPrs();
    const archId = untracked(selectedHerdrArchiveId);
    const cur = untracked(selectedHerdrPaneId);
    if (archId && herdrSurfaceActive()) {
      void loadArchivedChatPreview(archId);
    } else if (cur && herdrSurfaceActive()) {
      void loadAndFollowPaneChat(cur, { forceChatMode: untracked(herdrViewMode) === "chat" });
    }
  } catch (err) {
    notify("error", `刷新 Herdr 失败：${errorMessage(err)}`);
  }
}

export async function startHerdrCore(): Promise<void> {
  if (untracked(herdrStartingCore)) return;
  herdrStartingCore.set(true);
  try {
    const res = await bridgeFetchJson("/api/herdr/setup/start", { method: "POST" });
    if (res.online === true) {
      herdrOnline.set(true);
      herdrOfflineReason.set("");
      notify("success", "已启动 Herdr 服务");
      openEventsSocket();
    } else if (isRecord(res.error) && typeof res.error.message === "string") {
      notify("error", res.error.message);
    } else {
      await refreshHerdr();
    }
  } catch (err) {
    notify("error", `启动 Herdr 失败：${errorMessage(err)}`);
  } finally {
    herdrStartingCore.set(false);
  }
}

export async function uploadHerdrAttachment(file: { name: string; bytes: Uint8Array; mimeType: string }): Promise<void> {
  const b = untracked(herdrBridge);
  if (!b) {
    notify("error", "Herdr 桥接服务尚未连接");
    return;
  }
  const id = `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  herdrAttachments.update((list) => [...list, { id, name: file.name || "附件", path: "", uploading: true }]);
  try {
    const qs = file.name ? `?name=${encodeURIComponent(file.name)}` : "";
    const res = await fetch(`${b.url}/api/herdr/upload${qs}`, {
      method: "POST",
      headers: bridgeHeaders({ "content-type": file.mimeType || "application/octet-stream" }),
      body: file.bytes as unknown as BodyInit,
    });
    const data = (await res.json()) as { path?: string; error?: { message?: string } };
    if (!res.ok || !data.path) {
      throw new Error(data.error?.message || `上传失败 (HTTP ${res.status})`);
    }
    herdrAttachments.update((list) =>
      list.map((item) => (item.id === id ? { ...item, path: data.path!, uploading: false } : item))
    );
  } catch (err) {
    herdrAttachments.update((list) => list.filter((item) => item.id !== id));
    notify("error", `上传附件失败：${errorMessage(err)}`);
  }
}

export function removeHerdrAttachment(id: string) {
  herdrAttachments.update((list) => list.filter((item) => item.id !== id));
}

export async function sendHerdrPrompt(text: string, fromComposer = false): Promise<boolean> {
  let paneId = untracked(selectedHerdrPaneId);
  const quote = fromComposer ? untracked(herdrReplyQuote) : null;
  const refs = fromComposer ? untracked(herdrFileRefs) : [];
  const atts = fromComposer ? untracked(herdrAttachments).filter(a => !a.uploading && a.path) : [];
  const payload = formatHerdrPrompt(text, quote, refs, atts.map(a => a.path));
  if (!paneId || !payload) return false;

  const pendingEdit = untracked(herdrPendingEditResend);
  if (pendingEdit && pendingEdit.paneId === paneId && pendingEdit.messageId) {
    herdrPendingEditResend.set(null);
    try {
      const rw = await bridgeFetchJson("/api/herdr/rewind", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pane_id: paneId, message_id: pendingEdit.messageId, mode: "conversation" }),
      });
      if (!isRecord(rw.error)) {
        evictCachedPane(paneId);
      }
    } catch {}
  }

  recordHerdrInputHistory(paneId, text);
  herdrSending.set(true);
  try {
    if (isPendingHerdrPaneId(paneId)) {
      const pending = pendingPiLaunches.get(paneId);
      if (!pending || pending.canceled) return false;
      const realId = await pending.resolveRealPaneId;
      if (!realId || pending.canceled) return false;
      paneId = realId;
    }
    try {
      await herdrRpc("agent.prompt", { target: paneId, text: payload });
    } catch (err) {
      const msg = errorMessage(err);
      // File and terminal excerpts may contain commands. Never type them into a bare shell.
      if (quote?.source === "file" || quote?.source === "terminal" || refs.length) throw err;
      if (msg.includes("is not an active named agent") || msg.includes("unknown variant")) {
        await herdrRpc("pane.send_text", { pane_id: paneId, text: payload });
        await new Promise((r) => setTimeout(r, 80));
        await herdrRpc("pane.send_keys", { pane_id: paneId, keys: ["Enter"] });
      } else {
        throw err;
      }
    }
    if (fromComposer && paneId === untracked(selectedHerdrPaneId)) {
      if (quote === untracked(herdrReplyQuote)) herdrReplyQuote.set(null);
      herdrFileRefs.update(current => current.filter(ref => !refs.includes(ref)));
      herdrAttachments.update(current => current.filter(att => !atts.includes(att)));
    }
    // Attach the chat stream quickly once the first prompt triggers transcript creation.
    if (chatStreamPaneId !== paneId || !untracked(herdrChat).hasTranscript) {
      scheduleTranscriptReconnect(paneId);
    }
    return true;
  } catch (err) {
    notify("error", `发送失败：${errorMessage(err)}`);
    return false;
  } finally {
    herdrSending.set(false);
  }
}

export async function switchHerdrModel(modelId: string): Promise<boolean> {
  const pane = untracked(selectedHerdrPane);
  const paneId = pane?.pane_id ?? untracked(selectedHerdrPaneId);
  if (!paneId || !modelId.trim()) return false;
  const agent = resolvePaneAgent(pane, paneId);
  const caps = agentLiveSwitchCapabilities(agent);
  if (!caps.modelCommand) return false;
  const cleanModel = modelId.trim();
  const curChat = untracked(herdrChat);
  const curModels = untracked(herdrModels);
  const currentEffort =
    (curChat.paneId === paneId ? curChat.settings?.effort : "") ||
    (curModels?.paneId === paneId ? curModels.currentEffort : "");
  const cmd = caps.modelCommand(cleanModel, currentEffort);
  const ok = await sendHerdrPrompt(cmd);
  if (ok) {
    herdrChat.update((cur) => {
      const samePane = cur.paneId === paneId && !cur.archiveId;
      const baseSettings = samePane ? cur.settings : null;
      return {
        ...(samePane ? cur : EMPTY_CHAT),
        paneId,
        settings: baseSettings
          ? { ...baseSettings, model: cleanModel }
          : { model: cleanModel, effort: "", cwd: pane?.cwd ?? "", gitBranch: "", permissionMode: "", contextTokens: 0 },
      };
    });
    notify("info", `已请求切换模型：${cleanModel}`);
  }
  return ok;
}

export async function switchHerdrEffort(effort: string): Promise<boolean> {
  const pane = untracked(selectedHerdrPane);
  const paneId = pane?.pane_id ?? untracked(selectedHerdrPaneId);
  if (!paneId || !effort.trim()) return false;
  const agent = resolvePaneAgent(pane, paneId);
  const caps = agentLiveSwitchCapabilities(agent);
  if (!caps.effortCommand) return false;
  const cleanEffort = effort.trim().toLowerCase();
  const curChat = untracked(herdrChat);
  const curModels = untracked(herdrModels);
  const currentModelId =
    (curChat.paneId === paneId ? curChat.settings?.model : "") ||
    (curModels?.paneId === paneId ? curModels.currentModel : "");
  const cmd = caps.effortCommand(cleanEffort, currentModelId);
  const ok = await sendHerdrPrompt(cmd);
  if (ok) {
    herdrChat.update((cur) => {
      const samePane = cur.paneId === paneId && !cur.archiveId;
      const baseSettings = samePane ? cur.settings : null;
      return {
        ...(samePane ? cur : EMPTY_CHAT),
        paneId,
        settings: baseSettings
          ? { ...baseSettings, effort: cleanEffort }
          : { model: currentModelId, effort: cleanEffort, cwd: pane?.cwd ?? "", gitBranch: "", permissionMode: "", contextTokens: 0 },
      };
    });
    notify("info", `已请求切换思考强度：${cleanEffort}`);
  }
  return ok;
}

export async function setHerdrPermissionMode(mode: "ask" | "bypass"): Promise<void> {
  const pane = untracked(selectedHerdrPane);
  const paneId = pane?.pane_id ?? untracked(selectedHerdrPaneId);
  if (!paneId) return;
  const agent = resolvePaneAgent(pane, paneId);
  const sessionId = pane?.session_id || (untracked(herdrChat).paneId === paneId ? untracked(herdrChat).sessionId : "");
  try {
    const res = await bridgeFetchJson("/api/herdr/permission-mode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pane_id: paneId,
        mode,
        ...(agent ? { agent } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
      }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "切换权限模式失败");
    }
    herdrChat.update((cur) => {
      if (cur.paneId && cur.paneId !== paneId) return cur;
      return {
        ...cur,
        paneId,
        settings: cur.settings
          ? { ...cur.settings, permissionMode: mode }
          : { model: "", effort: "", cwd: pane?.cwd ?? "", gitBranch: "", permissionMode: mode, contextTokens: 0 },
      };
    });
    herdrWorkspaces.update((groups) =>
      groups.map((g) => ({
        ...g,
        panes: g.panes.map((p) => (p.pane_id === paneId ? { ...p, permission_mode: mode } : p)),
      }))
    );
    notify("success", mode === "bypass" ? "已切换为跳过确认模式" : "已切换为询问模式");
  } catch (err) {
    notify("error", `切换权限模式失败：${errorMessage(err)}`);
  }
}

export async function compactHerdrContext(): Promise<void> {
  const ok = await sendHerdrPrompt("/compact");
  if (ok) notify("info", "已发送压缩上下文指令 (/compact)");
}

export async function restartHerdrAgent(thenPrompt = ""): Promise<void> {
  const paneId = untracked(selectedHerdrPaneId);
  if (!paneId) return;
  try {
    const res = await bridgeFetchJson("/api/herdr/restart-agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane: paneId, ...(thenPrompt ? { then: thenPrompt } : {}) }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "重启 Agent 失败");
    }
    notify("success", thenPrompt ? "已重启 Agent 并发送继续指令" : "已重启 Agent");
  } catch (err) {
    notify("error", `重启失败：${errorMessage(err)}`);
  }
}

export async function archiveHerdrPane(paneId: string): Promise<void> {
  if (!paneId) return;
  try {
    const res = await bridgeFetchJson("/api/herdr/archive", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane: paneId }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "归档失败");
    }
    evictCachedPane(paneId);
    if (untracked(selectedHerdrPaneId) === paneId) {
      selectedHerdrPaneId.set("");
    }
    void fetchArchivedChats();
    notify("info", "已归档到「以往的对话」");
  } catch (err) {
    notify("error", `归档失败：${errorMessage(err)}`);
  }
}

export async function answerHerdrPrompt(input: { option?: number; text?: string; submit?: boolean }): Promise<boolean> {
  const paneId = untracked(selectedHerdrPaneId);
  if (!paneId || untracked(herdrAnswering)) return false;
  herdrAnswering.set(true);
  try {
    const res = await bridgeFetchJson("/api/herdr/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane: paneId, ...input }),
    });
    if (isRecord(res.error)) {
      throw new Error(typeof res.error.message === "string" ? res.error.message : "提交答复失败");
    }
    const next = res.next;
    if (isRecord(next) && Array.isArray(next.options) && next.options.length > 0) {
      herdrPrompt.set(next as unknown as HerdrPendingPrompt);
    } else {
      herdrPrompt.set(null);
    }
    return true;
  } catch (err) {
    notify("error", `答复失败：${errorMessage(err)}`);
    return false;
  } finally {
    herdrAnswering.set(false);
  }
}

let stoppingTimer: ReturnType<typeof setTimeout> | undefined;

export async function interruptHerdrPane(): Promise<void> {
  const paneId = untracked(selectedHerdrPaneId);
  if (!paneId) return;
  herdrStoppingPaneId.set(paneId);
  if (stoppingTimer) clearTimeout(stoppingTimer);
  stoppingTimer = setTimeout(() => {
    if (untracked(herdrStoppingPaneId) === paneId) herdrStoppingPaneId.set("");
  }, 6000);
  try {
    await herdrRpc("pane.send_keys", { pane_id: paneId, keys: ["Ctrl+c"] });
    notify("info", "已发送中断信号 (Ctrl+C)");
  } catch (err) {
    if (untracked(herdrStoppingPaneId) === paneId) herdrStoppingPaneId.set("");
    notify("error", `中断失败：${errorMessage(err)}`);
  }
}

export async function closeHerdrPane(paneId: string): Promise<void> {
  if (!paneId) return;
  if (isPendingHerdrPaneId(paneId)) {
    const entry = pendingPiLaunches.get(paneId);
    if (entry) {
      entry.canceled = true;
      pendingPiLaunches.delete(paneId);
      entry.finishResolve(null);
    }
    removePaneLocally(paneId);
    if (entry?.realPaneId) {
      void bridgeFetchJson("/api/herdr/close", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pane: entry.realPaneId }),
      }).catch(() => {});
    }
    return;
  }
  promotedPiPanes.delete(paneId);
  evictCachedPane(paneId);
  herdrPendingPaneAgents.update((cur) => {
    if (!(paneId in cur)) return cur;
    const next = { ...cur };
    delete next[paneId];
    return next;
  });
  try {
    const res = await bridgeFetchJson("/api/herdr/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane: paneId }),
    });
    if (isRecord(res.error)) {
      throw new Error(typeof res.error.message === "string" ? res.error.message : "关闭失败");
    }
    if (untracked(selectedHerdrPaneId) === paneId) {
      selectedHerdrPaneId.set("");
    }
    notify("info", "已关闭该 Herdr 会话");
  } catch (err) {
    notify("error", `关闭会话失败：${errorMessage(err)}`);
  }
}

function removePaneLocally(paneId: string) {
  evictCachedPane(paneId);
  batch(() => {
    herdrWorkspaces.update((groups) =>
      groups.map((g) =>
        g.panes.some((p) => p.pane_id === paneId)
          ? { ...g, panes: g.panes.filter((p) => p.pane_id !== paneId) }
          : g
      )
    );
    herdrPendingPaneAgents.update((cur) => {
      if (!(paneId in cur)) return cur;
      const next = { ...cur };
      delete next[paneId];
      return next;
    });
    herdrComposerDrafts.update((cur) => {
      if (!(paneId in cur)) return cur;
      const next = { ...cur };
      delete next[paneId];
      return next;
    });
    if (untracked(selectedHerdrPaneId) === paneId) {
      selectedHerdrPaneId.set("");
      herdrChat.set(EMPTY_CHAT);
    }
  });
}

export async function renameHerdrWorkspace(workspaceId: string, name: string): Promise<boolean> {
  const clean = name.trim();
  if (!workspaceId || !clean) return false;
  try {
    await herdrRpc("workspace.rename", { workspace_id: workspaceId, label: clean });
    herdrWorkspaces.update((groups) =>
      groups.map((g) => (g.workspace_id === workspaceId ? { ...g, name: clean } : g))
    );
    notify("success", `已重命名空间为「${clean}」`);
    return true;
  } catch (err) {
    notify("error", `重命名空间失败：${errorMessage(err)}`);
    return false;
  }
}

export function resolveActiveHerdrWorkspace(
  workspaces: readonly HerdrWorkspaceGroup[],
  pane: HerdrPaneInfo | undefined,
  archive: HerdrArchivedChat | undefined,
  selectedWorkspaceId = ""
): HerdrWorkspaceGroup | undefined {
  if (workspaces.length === 0) return undefined;
  if (pane?.workspace_id) {
    const byPane = workspaces.find((w) => w.workspace_id === pane.workspace_id);
    if (byPane) return byPane;
  }
  if (archive) {
    const matchedId = matchArchiveToWorkspace(archive, workspaces);
    if (matchedId) {
      const byArchive = workspaces.find((w) => w.workspace_id === matchedId);
      if (byArchive) return byArchive;
    }
  }
  if (selectedWorkspaceId) {
    const bySelected = workspaces.find((w) => w.workspace_id === selectedWorkspaceId);
    if (bySelected) return bySelected;
  }
  return workspaces[0];
}

export const activeHerdrWorkspace = computed<HerdrWorkspaceGroup | undefined>(() =>
  resolveActiveHerdrWorkspace(
    herdrWorkspaces(),
    selectedHerdrPane(),
    selectedHerdrArchive(),
    selectedHerdrWorkspaceId()
  )
);

export async function setHerdrWorkspaceWorktree(workspaceId: string, on: boolean): Promise<boolean> {
  if (!workspaceId) return false;
  const prev = untracked(herdrWorkspaces).find((w) => w.workspace_id === workspaceId)?.worktreeOn === true;
  herdrWorkspaces.update((groups) =>
    groups.map((g) => (g.workspace_id === workspaceId ? { ...g, worktreeOn: on } : g))
  );
  if (!untracked(herdrBridge)) return true;
  try {
    const res = await bridgeFetchJson("/api/herdr/worktree-settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: workspaceId, on }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "更新 Worktree 设置失败");
    }
    const savedOn = typeof res.on === "boolean" ? res.on : on;
    herdrWorkspaces.update((groups) =>
      groups.map((g) => (g.workspace_id === workspaceId ? { ...g, worktreeOn: savedOn } : g))
    );
    return true;
  } catch (err) {
    herdrWorkspaces.update((groups) =>
      groups.map((g) => (g.workspace_id === workspaceId ? { ...g, worktreeOn: prev } : g))
    );
    notify("error", `更新 Worktree 设置失败：${errorMessage(err)}`);
    return false;
  }
}

export async function setHerdrWorkspaceFolders(workspaceId: string, dirs: readonly string[]): Promise<boolean> {
  if (!workspaceId) return false;
  const clean = dirs.map((d) => d.trim()).filter(Boolean);
  try {
    const res = await bridgeFetchJson("/api/herdr/workspace-dirs", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: workspaceId, dirs: clean }),
    });
    if (isRecord(res.error)) {
      throw new Error(str(res.error.message) || "保存空间文件夹失败");
    }
    const saved = Array.isArray(res.dirs)
      ? res.dirs.filter((d): d is string => typeof d === "string" && Boolean(d.trim()))
      : clean;
    herdrWorkspaces.update((groups) =>
      groups.map((g) => {
        if (g.workspace_id !== workspaceId) return g;
        if (saved.length) return { ...g, extraDirs: saved };
        const { extraDirs: _removed, ...rest } = g;
        return rest;
      })
    );
    notify("success", "已更新空间附加文件夹");
    return true;
  } catch (err) {
    notify("error", `更新空间文件夹失败：${errorMessage(err)}`);
    return false;
  }
}

export async function closeHerdrWorkspace(workspaceId: string): Promise<boolean> {
  if (!workspaceId) return false;
  try {
    await herdrRpc("workspace.close", { workspace_id: workspaceId });
    herdrWorkspaces.update((groups) => groups.filter((g) => g.workspace_id !== workspaceId));
    if (untracked(selectedHerdrWorkspaceId) === workspaceId) {
      selectedHerdrWorkspaceId.set("");
    }
    notify("info", "已关闭 Herdr 空间");
    return true;
  } catch (err) {
    notify("error", `关闭空间失败：${errorMessage(err)}`);
    return false;
  }
}

export async function createHerdrWorkspace(opts: {
  name?: string;
  cwd: string;
  extraDirs?: string[];
}): Promise<string | null> {
  const cleanCwd = opts.cwd.trim();
  if (!cleanCwd) {
    notify("error", "请选择工作区主目录");
    return null;
  }
  const cleanExtras = Array.from(
    new Set(
      (opts.extraDirs ?? [])
        .map((d) => d.trim())
        .filter((d) => Boolean(d) && normFolderKey(d) !== normFolderKey(cleanCwd))
    )
  );
  const label = opts.name?.trim() || shortFolderName(cleanCwd) || "workspace";
  try {
    const created = await herdrRpc("workspace.create", {
      cwd: cleanCwd,
      label,
      ...(cleanExtras.length ? { extra_dirs: cleanExtras } : {}),
    });
    const wsObj = isRecord(created.workspace) ? created.workspace : created;
    const workspaceId = str(wsObj.workspace_id || wsObj.id);
    if (!workspaceId) throw new Error("创建工作区失败");
    const rootPane = isRecord(created.root_pane) ? created.root_pane : isRecord(created.pane) ? created.pane : null;
    const initialPaneId = rootPane ? str(rootPane.pane_id || rootPane.id) : "";
    if (initialPaneId) {
      selectedHerdrArchiveId.set("");
      clearHerdrContext();
      selectedHerdrPaneId.set(initialPaneId);
    }
    void refreshHerdr();
    notify("success", `已新增工作区「${label}」`);
    return workspaceId;
  } catch (err) {
    notify("error", `新增工作区失败：${errorMessage(err)}`);
    return null;
  }
}

export async function quickCreateHerdrChat(workspaceId: string): Promise<boolean> {
  if (!workspaceId || untracked(herdrQuickCreatingWorkspaceId)) return false;
  const ws = untracked(herdrWorkspaces).find((w) => w.workspace_id === workspaceId);
  if (!ws) return false;
  const agent = resolveQuickAgentForWorkspace(ws);
  herdrQuickCreatingWorkspaceId.set(workspaceId);
  try {
    return await createHerdrAgentSession({
      workspaceId: ws.workspace_id,
      cwd: ws.cwd,
      agent,
      prompt: "",
      worktree: false,
    });
  } finally {
    if (untracked(herdrQuickCreatingWorkspaceId) === workspaceId) {
      herdrQuickCreatingWorkspaceId.set("");
    }
  }
}

export async function createHerdrAgentSession(opts: {
  workspaceId?: string;
  spaceName?: string;
  cwd: string;
  extraDirs?: string[];
  agent: string;
  prompt: string;
  worktree?: boolean;
}): Promise<boolean> {
  try {
    const cleanCwd = opts.cwd.trim();
    const cleanAgent = opts.agent.trim();
    if (cleanAgent) herdrLastAgent.set(cleanAgent.toLowerCase());
    const cleanPrompt = opts.prompt.trim();
    const cleanExtras = (opts.extraDirs ?? []).map((d) => d.trim()).filter(Boolean);
    let workspaceId = opts.workspaceId?.trim() ?? "";
    if (!workspaceId && cleanCwd && cleanExtras.length === 0 && !opts.spaceName?.trim()) {
      const existing = untracked(herdrWorkspaces).find(
        (w) => w.cwd && w.cwd.replace(/\/+$/, "") === cleanCwd.replace(/\/+$/, "")
      );
      if (existing) workspaceId = existing.workspace_id;
    }
    if (!workspaceId) {
      const created = await herdrRpc("workspace.create", {
        cwd: cleanCwd,
        label: opts.spaceName?.trim() || shortFolderName(cleanCwd) || "workspace",
        ...(cleanExtras.length ? { extra_dirs: cleanExtras } : {}),
      });
      const wsObj = isRecord(created.workspace) ? created.workspace : created;
      workspaceId = str(wsObj.workspace_id || wsObj.id);
      if (!workspaceId) throw new Error("创建 Herdr 工作区失败");
      if (!cleanAgent && opts.worktree !== true) {
        const rootPane = isRecord(created.root_pane) ? created.root_pane : isRecord(created.pane) ? created.pane : null;
        const initialPaneId = rootPane ? str(rootPane.pane_id || rootPane.id) : "";
        if (initialPaneId) {
          selectHerdrPane(initialPaneId);
          herdrViewMode.set("terminal");
          if (cleanPrompt) {
            await new Promise((r) => setTimeout(r, 250));
            await herdrRpc("pane.send_text", { pane_id: initialPaneId, text: cleanPrompt });
            await new Promise((r) => setTimeout(r, 60));
            await herdrRpc("pane.send_keys", { pane_id: initialPaneId, keys: ["Enter"] });
          }
          return true;
        }
      }
    }
    const id = `db-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const normalizedAgent = normalizeHerdrAgentKey(cleanAgent);

    if (normalizedAgent === "pi") {
      return await launchPiOptimistically({
        id,
        workspaceId,
        cwd: cleanCwd,
        prompt: cleanPrompt,
        worktree: opts.worktree === true,
      });
    }

    const res = await bridgeFetchJson("/api/herdr/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        workspace_id: workspaceId,
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
        worktree: opts.worktree === true,
        ...(cleanAgent ? { agent: cleanAgent } : {}),
        prompt: cleanPrompt,
      }),
    });
    if (res.state === "failed" && isRecord(res.error)) {
      throw new Error(str(res.error.message) || "启动 Agent 失败");
    }
    if (typeof res.pane_id === "string" && res.pane_id) {
      if (normalizedAgent) {
        herdrPendingPaneAgents.update((cur) => ({ ...cur, [res.pane_id as string]: normalizedAgent }));
      }
      selectHerdrPane(res.pane_id);
      if (!normalizedAgent) herdrViewMode.set("terminal");
    }
    return true;
  } catch (err) {
    notify("error", `新建 Herdr 会话失败：${errorMessage(err)}`);
    return false;
  }
}

function launchPiOptimistically(opts: {
  id: string;
  workspaceId: string;
  cwd: string;
  prompt: string;
  worktree: boolean;
}): Promise<boolean> {
  const ws = untracked(herdrWorkspaces).find((w) => w.workspace_id === opts.workspaceId);
  const effectiveCwd = opts.cwd || ws?.cwd || "";
  const wsName = ws?.name || shortFolderName(effectiveCwd) || opts.workspaceId;
  const tempId = `${PENDING_PI_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const promptTitle = opts.prompt
    ? opts.prompt.replace(/\s+/g, " ").trim().slice(0, 80)
    : "";
  const optimisticPane: HerdrPaneInfo = {
    pane_id: tempId,
    tab_id: `tab:${tempId}`,
    workspace_id: opts.workspaceId,
    workspace_name: wsName,
    tab_title: "Pi",
    title: promptTitle || abbreviateHome(effectiveCwd) || wsName || "Pi",
    cwd: effectiveCwd,
    agent: "pi",
    status: "idle",
    last_active_at: Date.now(),
  };

  let finishResolve!: (paneId: string | null) => void;
  const resolveRealPaneId = new Promise<string | null>((resolve) => {
    finishResolve = resolve;
  });
  const entry: PendingPiLaunchEntry = {
    tempId,
    workspaceId: opts.workspaceId,
    pane: optimisticPane,
    canceled: false,
    realPaneId: "",
    resolveRealPaneId,
    finishResolve,
  };
  pendingPiLaunches.set(tempId, entry);

  // Switch immediately (0ms) to a ready Pi chat pane before any backend round-trip.
  userPickedPane = true;
  userChoseViewMode = false;
  closeChatStream();
  const gen = ++chatLoadGen;
  batch(() => {
    herdrPendingPaneAgents.update((cur) => ({ ...cur, [tempId]: "pi" }));
    herdrWorkspaces.update((groups) => {
      const idx = groups.findIndex((g) => g.workspace_id === opts.workspaceId);
      if (idx >= 0) {
        return groups.map((g, i) =>
          i === idx ? { ...g, panes: [optimisticPane, ...g.panes.filter((p) => p.pane_id !== tempId)] } : g
        );
      }
      return [...groups, { workspace_id: opts.workspaceId, name: wsName, cwd: effectiveCwd, panes: [optimisticPane] }];
    });
    selectedHerdrArchiveId.set("");
    selectedHerdrPaneId.set(tempId);
    herdrViewMode.set("chat");
    clearHerdrContext();
    herdrAttachments.set([]);
    herdrPrompt.set(null);
    herdrCommands.set([]);
    herdrMentions.set([]);
    herdrModels.set(null);
    herdrChat.set({
      ...EMPTY_CHAT,
      paneId: tempId,
      loading: false,
      hasTranscript: true,
      error: "",
    });
  });

  if (untracked(herdrBridge)) {
    void fetchModelsForPane(tempId, "pi", effectiveCwd, gen);
    void fetchCommandsForPane(tempId, "pi", effectiveCwd, gen);
  }

  const launchTask = (async (): Promise<boolean> => {
    try {
      const res = await bridgeFetchJson("/api/herdr/launch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: opts.id,
          workspace_id: opts.workspaceId,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          worktree: opts.worktree,
          agent: "pi",
          prompt: opts.prompt,
          fast_open: true,
        }),
      });
      const realPaneId = typeof res.pane_id === "string" ? res.pane_id.trim() : "";
      if (entry.canceled) {
        if (realPaneId) {
          void bridgeFetchJson("/api/herdr/close", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pane: realPaneId }),
          }).catch(() => {});
        }
        return false;
      }
      if (res.state === "failed" && isRecord(res.error)) {
        throw new Error(str(res.error.message) || "启动 Pi 失败");
      }
      if (!realPaneId) {
        throw new Error("创建 Pi 会话未返回终端标识");
      }

      entry.realPaneId = realPaneId;
      pendingPiLaunches.delete(tempId);
      const promotedPane: HerdrPaneInfo = {
        ...optimisticPane,
        pane_id: realPaneId,
        tab_id: `tab:${realPaneId}`,
      };
      promotedPiPanes.set(realPaneId, { pane: promotedPane, promotedAt: Date.now() });

      batch(() => {
        herdrPendingPaneAgents.update((cur) => {
          const next = { ...cur };
          delete next[tempId];
          next[realPaneId] = "pi";
          return next;
        });
        herdrComposerDrafts.update((cur) => {
          const draft = cur[tempId];
          if (draft === undefined) return cur;
          const next = { ...cur };
          delete next[tempId];
          if (next[realPaneId] === undefined) next[realPaneId] = draft;
          return next;
        });
        herdrFirstPromptTitles.update((cur) => {
          const title = cur[tempId];
          if (title === undefined) return cur;
          const next = { ...cur };
          delete next[tempId];
          if (next[realPaneId] === undefined) next[realPaneId] = title;
          return next;
        });
        herdrModels.update((cur) => (cur && cur.paneId === tempId ? { ...cur, paneId: realPaneId } : cur));
        if (commandsFetchedKey === `${tempId}:pi`) {
          commandsFetchedKey = `${realPaneId}:pi`;
        }
        herdrWorkspaces.update((groups) =>
          groups.map((g) => {
            if (g.workspace_id !== opts.workspaceId && !g.panes.some((p) => p.pane_id === tempId)) return g;
            const hasRealAlready = g.panes.some((p) => p.pane_id === realPaneId);
            if (hasRealAlready) {
              return { ...g, panes: g.panes.filter((p) => p.pane_id !== tempId) };
            }
            const replaced = g.panes.map((p) => (p.pane_id === tempId ? promotedPane : p));
            if (!replaced.some((p) => p.pane_id === realPaneId) && g.workspace_id === opts.workspaceId) {
              return { ...g, panes: [promotedPane, ...replaced] };
            }
            return { ...g, panes: replaced };
          })
        );
        if (untracked(selectedHerdrPaneId) === tempId) {
          selectedHerdrPaneId.set(realPaneId);
          if (!userChoseViewMode) herdrViewMode.set("chat");
          herdrChat.update((cur) =>
            cur.paneId === tempId
              ? { ...cur, paneId: realPaneId, loading: false, hasTranscript: true, error: "" }
              : cur
          );
        }
      });

      entry.finishResolve(realPaneId);
      if (opts.prompt) {
        scheduleTranscriptReconnect(realPaneId);
      }
      return true;
    } catch (err) {
      pendingPiLaunches.delete(tempId);
      entry.finishResolve(null);
      if (!entry.canceled) {
        removePaneLocally(tempId);
        notify("error", `新建 Pi 会话失败：${errorMessage(err)}`);
      }
      return false;
    }
  })();

  // Worktree creation can take seconds; return at 0ms so menus/dialogs unlock while launch runs in background.
  if (opts.worktree) {
    void launchTask;
    return Promise.resolve(true);
  }
  return launchTask;
}

let herdrSurfaceActive: () => boolean = () => false;
let herdrConnectGen = 0;

/** Reactive root hook mounted once by AppShell. Returns a disposer for clean teardown. */
export function connectHerdr(isActive: () => boolean): () => void {
  const myGen = ++herdrConnectGen;
  let disposed = false;
  const isAlive = () => !disposed && myGen === herdrConnectGen;
  herdrSurfaceActive = () => (isAlive() ? untracked(isActive) : false);
  let lastWatchedTarget = "";
  void hydrateHerdrPreferences();

  effect(() => {
    if (!isAlive()) return;
    const bridgeKey = herdrBridgeKey();
    if (!bridgeKey) {
      closeEventsSocket();
      closeChatStream();
      return;
    }
    openEventsSocket();
    cleanup(() => {
      if (!isAlive()) return;
      closeEventsSocket();
      closeChatStream();
    });
  });

  // Track only primitive selection/lifecycle keys so snapshot refreshes never kill /ws/herdr/chat or re-fire HTTP fetches.
  effect(() => {
    if (!isAlive()) return;
    const active = isActive();
    const bridgeKey = herdrBridgeKey();
    const archiveId = selectedHerdrArchiveId();
    const paneId = selectedHerdrPaneId();
    if (!active || !bridgeKey) {
      saveActivePaneToCache();
      closeChatStream();
      return;
    }
    if (archiveId) {
      void loadArchivedChatPreview(archiveId);
      cleanup(() => {
        if (!isAlive()) return;
        closeChatStream();
      });
      return;
    }
    if (!paneId) {
      closeChatStream();
      return;
    }
    const quiet = Boolean(untracked(herdrPendingPaneAgents)[paneId]) || isPendingHerdrPaneId(paneId);
    void loadAndFollowPaneChat(paneId, quiet ? { quiet: true } : undefined);
    cleanup(() => {
      if (!isAlive()) return;
      saveActivePaneToCache();
      closeChatStream();
    });
  });

  // Separately watch late-arriving agent/session changes without tearing down an already-healthy stream.
  effect(() => {
    if (!isAlive()) return;
    const active = isActive();
    const bridgeKey = herdrBridgeKey();
    const syncKey = selectedPaneSyncKey();
    if (!active || !bridgeKey || !syncKey) {
      lastWatchedTarget = "";
      return;
    }
    const [paneId = "", agent = "", sessionId = ""] = syncKey.split("\0");
    if (!paneId || isPendingHerdrPaneId(paneId)) {
      lastWatchedTarget = "";
      return;
    }
    const target = `${bridgeKey}\0${paneId}`;
    if (target !== lastWatchedTarget) {
      lastWatchedTarget = target;
      return;
    }

    const curChat = untracked(herdrChat);
    // Session switched under the same pane (e.g. /clear or /new): replace cleanly without old since=.
    if (sessionId && curChat.paneId === paneId && curChat.sessionId && curChat.sessionId !== sessionId) {
      evictCachedPane(paneId);
      void loadAndFollowPaneChat(paneId, {
        forceChatMode: untracked(herdrViewMode) === "chat",
        forceReplace: true,
      });
      return;
    }

    // Late-arriving session or agent when no chat stream is attached yet (e.g. fresh pi wrote its first transcript).
    if ((sessionId || agent) && chatStreamPaneId !== paneId && chatLoadingPaneId !== paneId) {
      void loadAndFollowPaneChat(paneId, { quiet: true });
      return;
    }

    // Agent upgraded while stream is already open: load models/commands if missing without touching the WS.
    if (agent && chatStreamPaneId === paneId) {
      const paneMeta = untracked(herdrAllPanes).find((p) => p.pane_id === paneId);
      const cwd = paneMeta?.cwd ?? "";
      const curModels = untracked(herdrModels);
      if (!curModels || curModels.paneId !== paneId || normalizeHerdrAgentKey(curModels.agent) !== agent) {
        void fetchModelsForPane(paneId, agent, cwd, chatLoadGen);
      }
      if (commandsFetchedKey !== `${paneId}:${agent}`) {
        void fetchCommandsForPane(paneId, agent, cwd, chatLoadGen);
      }
    }
  });

  // Periodically refresh PR badges, Git Landed states, and Mute preferences while Herdr surface is visible.
  effect(() => {
    if (!isAlive()) return;
    const active = isActive();
    const bridgeKey = herdrBridgeKey();
    const online = herdrOnline();
    if (!active || !bridgeKey || !online) return;
    void fetchHerdrPrs();
    void fetchHerdrLanded();
    void fetchHerdrMutes();
    const timer = setInterval(() => {
      if (!isAlive() || !herdrSurfaceActive() || !untracked(herdrOnline)) return;
      void fetchHerdrPrs();
      void fetchHerdrLanded();
    }, 30_000);
    cleanup(() => clearInterval(timer));
  });

  return () => {
    disposed = true;
    if (myGen === herdrConnectGen) {
      closeEventsSocket();
      closeChatStream();
    }
  };
}
