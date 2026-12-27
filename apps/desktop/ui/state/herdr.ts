import { batch, cleanup, computed, effect, signal, untracked } from "nsh";
import type { HerdrBridgeState } from "../../../../packages/agent/src/protocol";
import { errorMessage, isRecord } from "../../../../packages/agent/src/wire-values";
import {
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
export const herdrReplyQuote = signal<{ text: string } | null>(null);
export const herdrAttachments = signal<HerdrUploadAttachment[]>([]);
export const herdrFirstPromptTitles = signal<Record<string, string>>({});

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
  herdrBridge.set(null);
  herdrConnected.set(false);
  herdrOnline.set(false);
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
  const b = untracked(herdrBridge);
  if (!b) return relativeUrl;
  if (/^https?:\/\//.test(relativeUrl)) return relativeUrl;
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

function openEventsSocket() {
  closeEventsSocket();
  const url = bridgeWsUrl("/ws/herdr?client=desktop");
  if (!url || typeof WebSocket === "undefined") return;

  const ws = new WebSocket(url);
  eventsWs = ws;

  ws.onopen = () => {
    if (eventsWs !== ws) return;
    eventsBackoffMs = 800;
    herdrConnected.set(true);
    void fetchInstalledAgents();
    void fetchArchivedChats();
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
        herdrPins.set({ tabs, workspaces });
        if (lastRawSnapshot) {
          herdrWorkspaces.set(parseHerdrSnapshot(lastRawSnapshot, tabs));
        }
      } else if (msg.type === "archived") {
        void fetchArchivedChats();
      } else if (msg.type === "snapshot") {
        lastRawSnapshot = msg.snapshot;
        const parsed = parseHerdrSnapshot(msg.snapshot, untracked(herdrPins).tabs);
        batch(() => {
          herdrWorkspaces.set(parsed);
          const all = parsed.flatMap((g) => g.panes);
          const pendingMap = untracked(herdrPendingPaneAgents);
          if (Object.keys(pendingMap).length > 0) {
            let changed = false;
            const nextPending: Record<string, string> = {};
            for (const [pid, pendingAgent] of Object.entries(pendingMap)) {
              const live = all.find((p) => p.pane_id === pid);
              if (live && effectivePaneAgent(live)) {
                changed = true;
                continue;
              }
              nextPending[pid] = pendingAgent;
            }
            if (changed) herdrPendingPaneAgents.set(nextPending);
          }
          const wsFilter = untracked(selectedHerdrWorkspaceId);
          if (wsFilter && !parsed.some((g) => g.workspace_id === wsFilter)) {
            selectedHerdrWorkspaceId.set("");
          }
          if (untracked(selectedHerdrArchiveId)) return;
          const cur = untracked(selectedHerdrPaneId);
          const curPane = cur ? all.find((p) => p.pane_id === cur) : undefined;
          // Auto-select preferred pane initially, or upgrade from an auto-selected bare shell once an agent session appears.
          if (!cur || !curPane) {
            const next = pickPreferredPane(all);
            if (next !== cur) selectedHerdrPaneId.set(next);
          } else if (
            !userPickedPane &&
            !paneOpensAsChat(curPane) &&
            all.some((p) => paneOpensAsChat(p))
          ) {
            const next = pickPreferredPane(all);
            if (next && next !== cur) selectedHerdrPaneId.set(next);
          }
        });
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
let promptPollTimer: ReturnType<typeof setInterval> | null = null;
let chatLoadGen = 0;

function closeChatStream() {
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

export async function loadAndFollowPaneChat(paneId: string, opts?: { forceChatMode?: boolean }) {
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
  const keepItems = prev.paneId === paneId && !prev.archiveId && prev.items.length > 0;
  const prevModels = untracked(herdrModels);
  if (!agent || !prevModels || prevModels.paneId !== paneId || normalizeHerdrAgentKey(prevModels.agent) !== agent) {
    herdrModels.set(null);
  }
  if (!agent || prev.paneId !== paneId || Boolean(prev.archiveId)) {
    herdrCommands.set([]);
    herdrMentions.set([]);
  }

  herdrChat.set({
    ...(keepItems ? prev : EMPTY_CHAT),
    paneId,
    archiveId: "",
    loading: !keepItems,
    hasTranscript: true,
    error: "",
  });

  if (agent) {
    void fetchModelsForPane(paneId, agent, cwd, gen);
    void fetchCommandsForPane(paneId, agent, cwd, gen);
  } else {
    herdrModels.set(null);
    herdrCommands.set([]);
    herdrMentions.set([]);
  }

  try {
    const res = await bridgeFetchJson(`/api/herdr/chat?pane=${encodeURIComponent(paneId)}&limit=80`);
    if (gen !== chatLoadGen) return;
    if (isRecord(res.error)) {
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
      const opensAsChat = Boolean((paneMeta && paneOpensAsChat(paneMeta)) || agentSupportsChat(agent));
      herdrChat.set({
        ...EMPTY_CHAT,
        paneId,
        loading: false,
        hasTranscript: false,
        error: expectedNoTranscript
          ? opensAsChat
            ? `${agentDisplayName(agent || "Agent")} 尚未写入对话记录，发送首条消息后会在此实时同步，也可切到「终端」查看实时画面。`
            : ""
          : message || "此终端暂无结构化聊天记录",
      });
      // Only auto-switch to Terminal for pure non-agent shells when user did not explicitly click Chat.
      if (!opts?.forceChatMode && !opensAsChat) {
        herdrViewMode.set("terminal");
      }
      void pollPromptForPane(paneId, gen);
      return;
    }

    const page = isRecord(res.page) ? res.page : {};
    const items = Array.isArray(page.items) ? (page.items as HerdrChatItem[]) : [];
    const start = num(page.start) ?? 0;
    const end = num(page.end) ?? 0;
    const sessionId = str(res.session_id);
    const queued = Array.isArray(res.queued) ? (res.queued as { id: string; text: string }[]) : [];
    const todos = Array.isArray(res.todos) ? (res.todos as HerdrTodoItem[]) : [];
    const settings = parseAgentSettings(res.settings);
    const home = str(res.home);

    rememberFirstPromptTitle(paneId, items);

    herdrChat.set({
      paneId,
      archiveId: "",
      sessionId,
      items,
      start,
      end,
      loading: false,
      loadingEarlier: false,
      hasTranscript: true,
      error: "",
      queued,
      todos,
      settings,
      home,
    });

    // Auto-open chat once a real transcript loads unless the user explicitly chose Terminal mode.
    if (opts?.forceChatMode || !userChoseViewMode) {
      herdrViewMode.set("chat");
    }

    const wsUrl = bridgeWsUrl(`/ws/herdr/chat?pane=${encodeURIComponent(paneId)}&from=${end}`);
    if (wsUrl && typeof WebSocket !== "undefined") {
      const ws = new WebSocket(wsUrl);
      chatWs = ws;
      ws.onmessage = (ev) => {
        if (chatWs !== ws || gen !== chatLoadGen) return;
        try {
          const msg = JSON.parse(String(ev.data));
          if (!isRecord(msg) || typeof msg.type !== "string") return;
          if (msg.type === "items" && Array.isArray(msg.items)) {
            const incoming = msg.items as HerdrChatItem[];
            const nextEnd = num(msg.end) ?? untracked(herdrChat).end;
            const nextSettings = parseAgentSettings(msg.settings);
            herdrChat.update((cur) => {
              const merged = mergeChatItems(cur.items, incoming);
              rememberFirstPromptTitle(paneId, merged);
              return {
                ...cur,
                items: merged,
                end: Math.max(cur.end, nextEnd),
                ...(nextSettings ? { settings: nextSettings } : {}),
              };
            });
          } else if (msg.type === "settings") {
            const nextSettings = parseAgentSettings(msg.settings ?? msg);
            if (nextSettings) {
              herdrChat.update((cur) => ({ ...cur, settings: nextSettings }));
            }
          } else if (msg.type === "queued" && Array.isArray(msg.queued)) {
            herdrChat.update((cur) => ({ ...cur, queued: msg.queued as { id: string; text: string }[] }));
          } else if (msg.type === "todos" && Array.isArray(msg.todos)) {
            herdrChat.update((cur) => ({ ...cur, todos: msg.todos as HerdrTodoItem[] }));
          } else if (msg.type === "session_changed") {
            void loadAndFollowPaneChat(paneId, { forceChatMode: untracked(herdrViewMode) === "chat" });
          }
        } catch {}
      };
      ws.onclose = () => {
        if (chatWs === ws) chatWs = null;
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
  herdrReplyQuote.set(null);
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

export function closeHerdrSearch() {
  batch(() => {
    herdrSearchOpen.set(false);
    herdrSearchQuery.set("");
  });
}

export function toggleHerdrSearch() {
  if (untracked(herdrSearchOpen)) closeHerdrSearch();
  else openHerdrSearch();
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
  batch(() => {
    selectedHerdrArchiveId.set("");
    selectedHerdrPaneId.set(paneId);
    herdrReplyQuote.set(null);
    herdrAttachments.set([]);
    const curModels = untracked(herdrModels);
    if (curModels && curModels.paneId !== paneId) {
      herdrModels.set(null);
    }
    const curChat = untracked(herdrChat);
    if (curChat.paneId !== paneId || curChat.archiveId) {
      herdrCommands.set([]);
      herdrMentions.set([]);
      herdrPrompt.set(null);
      herdrChat.set({ ...EMPTY_CHAT, paneId });
    }
    const pane = untracked(herdrAllPanes).find((p) => p.pane_id === paneId);
    const agent = resolvePaneAgent(pane, paneId);
    if (agent) herdrLastAgent.set(agent);
    herdrViewMode.set(pane && !paneOpensAsChat(pane) && !agent ? "terminal" : "chat");
  });
}

export function selectHerdrArchive(archiveId: string) {
  userPickedPane = true;
  userChoseViewMode = false;
  batch(() => {
    selectedHerdrArchiveId.set(archiveId);
    const arch = untracked(herdrArchivedChats).find((c) => c.id === archiveId);
    if (arch?.agent?.trim()) herdrLastAgent.set(arch.agent.trim().toLowerCase());
    herdrViewMode.set("chat");
    herdrReplyQuote.set(null);
    herdrAttachments.set([]);
  });
}

/** Switches between Chat and Terminal views; re-fetches transcript when entering Chat if missing. */
export function switchHerdrViewMode(mode: "chat" | "terminal") {
  userChoseViewMode = true;
  herdrViewMode.set(mode);
  if (mode === "chat") {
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

export async function sendHerdrPrompt(text: string): Promise<boolean> {
  const paneId = untracked(selectedHerdrPaneId);
  const quote = untracked(herdrReplyQuote);
  const atts = untracked(herdrAttachments).filter((a) => !a.uploading && a.path);
  const parts: string[] = [];
  if (quote?.text) {
    parts.push(`> ${quote.text.replace(/\r?\n/g, "\n> ")}`);
  }
  if (text.trim()) parts.push(text.trim());
  if (atts.length > 0) {
    parts.push(atts.map((a) => a.path).join("\n"));
  }
  const payload = parts.join("\n\n").trim();
  if (!paneId || !payload) return false;

  herdrSending.set(true);
  try {
    try {
      await herdrRpc("agent.prompt", { target: paneId, text: payload });
    } catch (err) {
      const msg = errorMessage(err);
      if (msg.includes("is not an active named agent") || msg.includes("unknown variant")) {
        await herdrRpc("pane.send_text", { pane_id: paneId, text: payload });
        await new Promise((r) => setTimeout(r, 80));
        await herdrRpc("pane.send_keys", { pane_id: paneId, keys: ["Enter"] });
      } else {
        throw err;
      }
    }
    herdrReplyQuote.set(null);
    herdrAttachments.set([]);
    // If the pane did not have a transcript yet, re-check after sending the first prompt.
    if (!untracked(herdrChat).hasTranscript) {
      setTimeout(() => {
        if (untracked(selectedHerdrPaneId) === paneId && !untracked(herdrChat).hasTranscript) {
          void loadAndFollowPaneChat(paneId, { forceChatMode: true });
        }
      }, 1500);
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

export async function interruptHerdrPane(): Promise<void> {
  const paneId = untracked(selectedHerdrPaneId);
  if (!paneId) return;
  try {
    await herdrRpc("pane.send_keys", { pane_id: paneId, keys: ["Ctrl+c"] });
    notify("info", "已发送中断信号 (Ctrl+C)");
  } catch (err) {
    notify("error", `中断失败：${errorMessage(err)}`);
  }
}

export async function closeHerdrPane(paneId: string): Promise<void> {
  if (!paneId) return;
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
      const normalizedAgent = normalizeHerdrAgentKey(cleanAgent);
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

let herdrSurfaceActive: () => boolean = () => false;

/** Reactive root hook mounted once by AppShell. */
export function connectHerdr(isActive: () => boolean) {
  herdrSurfaceActive = () => untracked(isActive);
  effect(() => {
    const bridge = herdrBridge();
    if (!bridge) {
      closeEventsSocket();
      closeChatStream();
      return;
    }
    openEventsSocket();
    cleanup(() => {
      closeEventsSocket();
      closeChatStream();
    });
  });

  // Track paneId AND session_id/agent AND archiveId so late-arriving agent_session immediately loads the transcript!
  effect(() => {
    const active = isActive();
    const bridge = herdrBridge();
    const archiveId = selectedHerdrArchiveId();
    const pane = selectedHerdrPane();
    const paneId = selectedHerdrPaneId();
    const pendingAgent = paneId ? (herdrPendingPaneAgents()[paneId] ?? "") : "";
    const _sessionKey = `${pane?.session_agent ?? ""}:${pane?.session_id ?? ""}:${pane?.agent ?? ""}:${pendingAgent}`;
    void _sessionKey;
    if (!active || !bridge) {
      closeChatStream();
      return;
    }
    if (archiveId) {
      void loadArchivedChatPreview(archiveId);
      cleanup(() => closeChatStream());
      return;
    }
    if (!paneId) {
      closeChatStream();
      return;
    }
    void loadAndFollowPaneChat(paneId);
    cleanup(() => closeChatStream());
  });
}
