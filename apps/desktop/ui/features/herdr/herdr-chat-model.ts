import type { IconName } from "../../theme/icons";
import type {
  HerdrChatImage,
  HerdrChatItem,
  HerdrChatState,
  HerdrChatTool,
  HerdrModelOption,
  HerdrModelsCatalog,
  HerdrPaneInfo,
  HerdrPRInfo,
  HerdrRewindMode,
} from "../../state/herdr";
import {
  agentCanCompact,
  agentCanSetPermission,
  codexModelCommand,
  normalizeAgyRunningModels,
} from "./herdr-composer-model";

const GENERIC_LABEL_RE = /^(\d+|tab \d+)$/i;
const GENERIC_TITLE_RE =
  /^(lead mode is (on|off) for this conversation.*|<?lead-report>.*|claude( code)?|codex|pi|omp|agy|antigravity|opencode|amp|devin|grok|π( - .*)?|zsh|bash|fish|sh|pwsh|powershell|cmd|~.*|\/.*|[a-z]:\\.*|.*\.exe( .*)?)$/i;
const SHELL_PROMPT_TITLE_RE = /^[^\s:@]+@[^\s:]+:\s*(.+)$/;
const PASTE_PLACEHOLDER_RE = /^\[(?:pasted|image|attachment)\b.*\]$/i;

const LEAD_GLYPHS = new Set([
  "✳", "✽", "✻", "✶", "✢", "✴", "✵", "✸", "✹", "✷", "∗", "✦", "✧",
  "·", "•", "●", "○", "◐", "◑", "◒", "◓", "★", "☆",
  "▪", "▫", "▸", "▹", "▶", "▷", "◆", "◇", "❖", "⏳", "⌛",
]);

function isTitleLeadGlyph(ch: string): boolean {
  if (!ch) return false;
  if (/\s/.test(ch)) return true;
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x2800 && code <= 0x28ff) return true;
  return LEAD_GLYPHS.has(ch);
}

/** Strips Claude Code's leading spinner/status glyphs while keeping real emojis and text. */
export function stripTitleLead(raw: string): string {
  const chars = Array.from(raw);
  let i = 0;
  while (i < chars.length && isTitleLeadGlyph(chars[i]!)) i++;
  return chars.slice(i).join("").trim();
}

export function isGenericOrShellTitle(raw: string): boolean {
  const s = stripTitleLead(raw);
  if (!s) return true;
  if (PASTE_PLACEHOLDER_RE.test(s)) return true;
  if (GENERIC_TITLE_RE.test(s)) return true;
  if (SHELL_PROMPT_TITLE_RE.test(s)) return true;
  return false;
}

export function abbreviateHome(dir: string, home?: string): string {
  const cleaned = dir.trim();
  if (!cleaned) return "";
  if (home) {
    const h = home.replace(/[\\/]+$/, "");
    if (cleaned === h) return "~";
    if (cleaned.startsWith(h) && (cleaned[h.length] === "/" || cleaned[h.length] === "\\")) {
      return "~" + cleaned.slice(h.length);
    }
  }
  const unixMatch = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(cleaned);
  if (unixMatch) return "~" + (unixMatch[1] ?? "");
  if (cleaned === "/root" || cleaned.startsWith("/root/")) {
    return "~" + cleaned.slice("/root".length);
  }
  return cleaned;
}

export function shortFolderName(cwd: string): string {
  if (!cwd) return "";
  const cleaned = cwd.replace(/\/+$/, "");
  const parts = cleaned.split("/");
  return parts[parts.length - 1] || cleaned;
}

/**
 * Port of Alma's ConversationTitle (desktop-native/internal/herdr/types.go):
 * user tab label -> pane label -> stripped terminal title -> turn title -> first prompt -> readable folder.
 */
export function resolveConversationTitle(opts: {
  tabLabel?: string;
  paneLabel?: string;
  terminalTitle?: string;
  turnTitle?: string;
  firstPrompt?: string;
  cwd?: string;
  agent?: string;
  paneId?: string;
}): string {
  const tabLabel = (opts.tabLabel ?? "").trim();
  if (tabLabel && !GENERIC_LABEL_RE.test(tabLabel) && !PASTE_PLACEHOLDER_RE.test(tabLabel) && !GENERIC_TITLE_RE.test(tabLabel)) {
    return tabLabel;
  }
  const paneLabel = (opts.paneLabel ?? "").trim();
  if (paneLabel && !PASTE_PLACEHOLDER_RE.test(paneLabel) && !GENERIC_TITLE_RE.test(paneLabel)) {
    return paneLabel;
  }
  const cleanedTerm = stripTitleLead(opts.terminalTitle ?? "");
  if (cleanedTerm && !isGenericOrShellTitle(cleanedTerm)) {
    return cleanedTerm;
  }
  const turn = (opts.turnTitle ?? "").trim();
  if (turn && !PASTE_PLACEHOLDER_RE.test(turn)) {
    return turn;
  }
  const firstPrompt = (opts.firstPrompt ?? "").replace(/\s+/g, " ").trim();
  if (firstPrompt) {
    return firstPrompt.length > 80 ? `${firstPrompt.slice(0, 80)}…` : firstPrompt;
  }
  // Clean shell prompt titles like "swj@nxnj: ~/project/deepbot" -> "~/project/deepbot"
  const shellMatch = SHELL_PROMPT_TITLE_RE.exec(cleanedTerm);
  if (shellMatch && shellMatch[1]) {
    return shellMatch[1].trim();
  }
  if (opts.cwd) {
    return abbreviateHome(opts.cwd) || shortFolderName(opts.cwd);
  }
  if (opts.agent) return agentDisplayName(opts.agent);
  return opts.paneId ?? "终端";
}

export interface HerdrAgentCatalogEntry {
  /** Agent key passed to /api/herdr/launch (`""` for plain terminal shell). */
  id: string;
  /** Menu/dialog display label ("终端", "Claude Code", "Codex", "pi", "OpenCode", "Antigravity", "Grok Build", ...). */
  menuLabel: string;
  /** Compact name used in composer placeholder and badges ("Claude", "Antigravity", ...). */
  shortLabel: string;
}

export const HERDR_TERMINAL_ENTRY: HerdrAgentCatalogEntry = {
  id: "",
  menuLabel: "终端",
  shortLabel: "终端",
};

/** Canonical agent list matching herdr-bridge's HERDR_AGENT_KINDS menu order. */
export const HERDR_AGENT_CATALOG: readonly HerdrAgentCatalogEntry[] = [
  { id: "claude", menuLabel: "Claude Code", shortLabel: "Claude" },
  { id: "codex", menuLabel: "Codex", shortLabel: "Codex" },
  { id: "pi", menuLabel: "pi", shortLabel: "Pi" },
  { id: "omp", menuLabel: "OMP", shortLabel: "OMP" },
  { id: "amp", menuLabel: "Amp", shortLabel: "Amp" },
  { id: "opencode", menuLabel: "OpenCode", shortLabel: "OpenCode" },
  { id: "devin", menuLabel: "Devin", shortLabel: "Devin" },
  { id: "agy", menuLabel: "Antigravity", shortLabel: "Antigravity" },
  { id: "grok", menuLabel: "Grok Build", shortLabel: "Grok" },
];

const CORE_NEW_CHAT_AGENT_IDS = new Set(["claude", "codex", "pi", "opencode", "agy", "grok"]);

export function normalizeHerdrAgentKey(agent: string | null | undefined): string {
  const key = (agent ?? "").trim().toLowerCase();
  if (key === "antigravity" || key === "antigravity-cli") return "agy";
  return key;
}

/**
 * Resolves the agent list shown in the new-chat picker for a workspace:
 * always includes Terminal first, then installed agents in canonical menu order
 * (or the core set when installation detection has not reported a list yet).
 */
export function resolveNewChatAgentEntries(installed: readonly string[] | null | undefined): HerdrAgentCatalogEntry[] {
  if (!installed || installed.length === 0) {
    return [
      HERDR_TERMINAL_ENTRY,
      ...HERDR_AGENT_CATALOG.filter((entry) => CORE_NEW_CHAT_AGENT_IDS.has(entry.id)),
    ];
  }
  const normalized = installed
    .map((id) => normalizeHerdrAgentKey(id))
    .filter((id, idx, arr) => Boolean(id) && arr.indexOf(id) === idx);
  const installedSet = new Set(normalized);
  const known = HERDR_AGENT_CATALOG.filter((entry) => installedSet.has(entry.id));
  const knownIds = new Set(known.map((entry) => entry.id));
  const extras: HerdrAgentCatalogEntry[] = normalized
    .filter((id) => !knownIds.has(id))
    .map((id) => ({
      id,
      menuLabel: agentDisplayName(id),
      shortLabel: agentDisplayName(id),
    }));
  return [HERDR_TERMINAL_ENTRY, ...known, ...extras];
}

export function agentMenuLabel(agent: string | null | undefined): string {
  const key = normalizeHerdrAgentKey(agent);
  if (!key) return HERDR_TERMINAL_ENTRY.menuLabel;
  const found = HERDR_AGENT_CATALOG.find((entry) => entry.id === key);
  return found ? found.menuLabel : agentDisplayName(key);
}

export function agentDisplayName(agent: string): string {
  switch (normalizeHerdrAgentKey(agent)) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "pi":
      return "Pi";
    case "omp":
      return "OMP";
    case "agy":
      return "Antigravity";
    case "opencode":
      return "OpenCode";
    case "amp":
      return "Amp";
    case "devin":
      return "Devin";
    case "grok":
      return "Grok";
    case "gemini":
      return "Gemini";
    case "":
      return "终端";
    default: {
      const s = agent.trim();
      return s.charAt(0).toUpperCase() + s.slice(1);
    }
  }
}

export function effectivePaneAgent(pane: Pick<HerdrPaneInfo, "agent" | "session_agent">): string {
  const a = normalizeHerdrAgentKey(pane.agent);
  const sa = normalizeHerdrAgentKey(pane.session_agent);
  if (a === "omp") return "omp";
  return sa || a;
}

export interface HerdrLiveSwitchCapabilities {
  /** Slash command builder for live in-session model switch, or null when unsupported. */
  modelCommand: ((modelId: string, currentEffort?: string) => string) | null;
  /** Slash command builder for live in-session effort/thinking switch, or null when unsupported. */
  effortCommand: ((effort: string, currentModelId?: string) => string) | null;
  /** Built-in fallback model aliases (e.g. Claude Code's fixed /model aliases). */
  fallbackModels: readonly HerdrModelOption[];
  /** Built-in fallback effort levels accepted by the agent's live switch command. */
  fallbackEfforts: readonly string[];
}

const CLAUDE_FALLBACK_MODELS: readonly HerdrModelOption[] = [
  { id: "opus", label: "Opus" },
  { id: "sonnet", label: "Sonnet" },
  { id: "haiku", label: "Haiku" },
  { id: "fable", label: "Fable" },
  { id: "opusplan", label: "Opus Plan Mode" },
  { id: "opus[1m]", label: "Opus (1M context)" },
  { id: "sonnet[1m]", label: "Sonnet (1M context)" },
];

const CLAUDE_FALLBACK_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const CODEX_FALLBACK_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh"];
const AGY_FALLBACK_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const PI_FALLBACK_EFFORTS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const GROK_FALLBACK_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh"];

const NO_LIVE_SWITCH: HerdrLiveSwitchCapabilities = {
  modelCommand: null,
  effortCommand: null,
  fallbackModels: [],
  fallbackEfforts: [],
};

/**
 * Declares which agents accept live slash-command model/effort switching in chat,
 * aligned with Alma's AgentModelSwitch (desktop-native/internal/herdr/model_switch.go).
 */
export function agentLiveSwitchCapabilities(agent: string | null | undefined): HerdrLiveSwitchCapabilities {
  switch (normalizeHerdrAgentKey(agent)) {
    case "claude":
      return {
        modelCommand: (modelId) => `/model ${modelId}`,
        effortCommand: (effort) => `/effort ${effort}`,
        fallbackModels: CLAUDE_FALLBACK_MODELS,
        fallbackEfforts: CLAUDE_FALLBACK_EFFORTS,
      };
    case "codex":
      return {
        modelCommand: (modelId) => codexModelCommand(modelId),
        effortCommand: (effort, currentModelId) => codexModelCommand(currentModelId ?? "", effort),
        fallbackModels: [],
        fallbackEfforts: CODEX_FALLBACK_EFFORTS,
      };
    case "agy":
      return {
        modelCommand: (modelId) => `/model ${modelId}`,
        effortCommand: (effort) => `/effort ${effort}`,
        fallbackModels: [],
        fallbackEfforts: AGY_FALLBACK_EFFORTS,
      };
    case "pi":
      return {
        modelCommand: (modelId) => `/model ${modelId}`,
        effortCommand: (effort) => `/thinking ${effort}`,
        fallbackModels: [],
        fallbackEfforts: PI_FALLBACK_EFFORTS,
      };
    case "omp":
      return {
        modelCommand: (modelId) => `/switch ${modelId}`,
        effortCommand: (effort) => `/effort ${effort}`,
        fallbackModels: [],
        fallbackEfforts: PI_FALLBACK_EFFORTS,
      };
    case "grok":
      return {
        modelCommand: (modelId) => `/model ${modelId}`,
        effortCommand: (effort) => `/effort ${effort}`,
        fallbackModels: [],
        fallbackEfforts: GROK_FALLBACK_EFFORTS,
      };
    default:
      return NO_LIVE_SWITCH;
  }
}

export interface HerdrComposerControlsState {
  agent: string;
  agentName: string;
  currentModelId: string;
  checkedModelId: string;
  modelLabel: string;
  currentEffort: string;
  effortLabel: string;
  showModel: boolean;
  canSwitchModel: boolean;
  loadingModels: boolean;
  modelOptions: readonly HerdrModelOption[];
  showEffort: boolean;
  canSwitchEffort: boolean;
  effortOptions: readonly string[];
  canCompact: boolean;
}

function stripTrailingEffortLabel(label: string, effort: string): string {
  const cleanLabel = label.trim();
  const cleanEffort = effort.trim().toLowerCase();
  if (!cleanLabel || !cleanEffort) return cleanLabel;
  const paren = /^(.*\S)\s*\(([A-Za-z]+)\)$/.exec(cleanLabel);
  if (paren && paren[2]!.toLowerCase() === cleanEffort) {
    return paren[1]!.trim();
  }
  const suffix = `-${cleanEffort}`;
  if (!/\s/.test(cleanLabel) && cleanLabel.toLowerCase().endsWith(suffix) && cleanLabel.length > suffix.length) {
    return cleanLabel.slice(0, -suffix.length);
  }
  return cleanLabel;
}

function findMatchingCatalogModel(
  models: readonly HerdrModelOption[],
  currentModelId: string,
  catalogCurrentModel: string
): HerdrModelOption | undefined {
  const cur = currentModelId.trim().toLowerCase();
  if (!cur) return undefined;
  const direct = models.find(
    (m) => m.id.toLowerCase() === cur || m.label.toLowerCase() === cur
  );
  if (direct) return direct;
  // pi/omp catalogs use "provider/model"; match bare model ids when unique or matching default provider.
  const suffix = `/${cur}`;
  const suffixMatches = models.filter((m) => m.id.toLowerCase().endsWith(suffix));
  if (suffixMatches.length === 1) return suffixMatches[0];
  if (suffixMatches.length > 1) {
    const slashIdx = catalogCurrentModel.indexOf("/");
    if (slashIdx > 0) {
      const want = `${catalogCurrentModel.slice(0, slashIdx).toLowerCase()}${suffix}`;
      const disambiguated = suffixMatches.find((m) => m.id.toLowerCase() === want);
      if (disambiguated) return disambiguated;
    }
  }
  return undefined;
}

/**
 * Computes composer model/effort display & interactivity strictly scoped to the active
 * pane/archive and its actual agent, preventing cross-pane or cross-agent leakage while
 * keeping live pickers visible across all switch-capable agents (Alma parity).
 */
export function resolveHerdrComposerControls(input: {
  paneId: string;
  archiveId: string;
  agent: string;
  readOnly: boolean;
  chat: Pick<HerdrChatState, "paneId" | "archiveId" | "settings">;
  catalog: HerdrModelsCatalog | null;
}): HerdrComposerControlsState {
  const agent = normalizeHerdrAgentKey(input.agent);
  const agentName = agent ? agentDisplayName(agent) : "Agent";
  const caps = agentLiveSwitchCapabilities(agent);

  const chatMatches = input.archiveId
    ? input.chat.archiveId === input.archiveId
    : Boolean(input.paneId && input.chat.paneId === input.paneId && !input.chat.archiveId);
  const settings = chatMatches ? input.chat.settings : null;

  const catalogMatches =
    !input.readOnly &&
    Boolean(
      input.catalog &&
        input.paneId &&
        input.catalog.paneId === input.paneId &&
        normalizeHerdrAgentKey(input.catalog.agent) === agent
    );
  const activeCatalog = catalogMatches ? input.catalog : null;

  const currentModelId = (settings?.model || activeCatalog?.currentModel || "").trim();
  const currentEffort = (settings?.effort || activeCatalog?.currentEffort || "").trim().toLowerCase();

  let modelOptions: readonly HerdrModelOption[] = [];
  let checkedModelId = currentModelId;
  let matchedCatalogModel: HerdrModelOption | undefined;
  let agyLevels: string[] | null = null;

  if (!input.readOnly && caps.modelCommand !== null) {
    if (agent === "agy" && activeCatalog && activeCatalog.models.length > 0) {
      const normalized = normalizeAgyRunningModels(activeCatalog.models, currentModelId, currentEffort);
      modelOptions = normalized.models;
      if (normalized.checkedId) {
        checkedModelId = normalized.checkedId;
        matchedCatalogModel = normalized.models.find((m) => m.id === normalized.checkedId);
        agyLevels = normalized.levels;
      }
    } else if (activeCatalog && activeCatalog.models.length > 0) {
      modelOptions = activeCatalog.models;
      matchedCatalogModel = findMatchingCatalogModel(modelOptions, currentModelId, activeCatalog.currentModel);
      if (matchedCatalogModel) checkedModelId = matchedCatalogModel.id;
    } else {
      modelOptions = caps.fallbackModels;
      matchedCatalogModel = findMatchingCatalogModel(modelOptions, currentModelId, "");
      if (matchedCatalogModel) checkedModelId = matchedCatalogModel.id;
    }
  } else if (activeCatalog && activeCatalog.models.length > 0) {
    matchedCatalogModel = findMatchingCatalogModel(activeCatalog.models, currentModelId, activeCatalog.currentModel);
  }

  let modelLabel = "";
  if (matchedCatalogModel) {
    modelLabel =
      matchedCatalogModel.label && matchedCatalogModel.label !== matchedCatalogModel.id
        ? matchedCatalogModel.label
        : formatModelDisplayName(matchedCatalogModel.id);
  } else if (currentModelId) {
    modelLabel = formatModelDisplayName(currentModelId);
  }
  if (agent === "agy" && modelLabel && currentEffort) {
    modelLabel = stripTrailingEffortLabel(modelLabel, currentEffort);
  }

  const effortLabel = currentEffort ? formatEffortLabel(currentEffort) : "";

  let effortOptions: readonly string[] = [];
  if (!input.readOnly && caps.effortCommand !== null) {
    if (agyLevels !== null) {
      effortOptions = agyLevels;
    } else if (matchedCatalogModel?.efforts !== undefined) {
      effortOptions = matchedCatalogModel.efforts;
    } else if (activeCatalog && activeCatalog.efforts.length > 0) {
      effortOptions = activeCatalog.efforts;
    } else {
      effortOptions = caps.fallbackEfforts;
    }
  }

  const canSwitchModel = !input.readOnly && caps.modelCommand !== null;
  const canSwitchEffort = !input.readOnly && caps.effortCommand !== null && effortOptions.length > 0;
  const showModel = Boolean(modelLabel) || canSwitchModel;
  const showEffort = Boolean(effortLabel) || canSwitchEffort;

  return {
    agent,
    agentName,
    currentModelId,
    checkedModelId,
    modelLabel,
    currentEffort,
    effortLabel,
    showModel,
    canSwitchModel,
    loadingModels: Boolean(activeCatalog?.loading),
    modelOptions,
    showEffort,
    canSwitchEffort,
    effortOptions,
    canCompact: !input.readOnly && agentCanCompact(agent),
  };
}

export function paneHasChat(pane: Pick<HerdrPaneInfo, "session_agent" | "session_kind">): boolean {
  const sa = (pane.session_agent || "").trim().toLowerCase();
  const sk = (pane.session_kind || "").trim().toLowerCase();
  if ((sa === "claude" || sa === "codex" || sa === "agy" || sa === "opencode" || sa === "grok") && sk === "id") {
    return true;
  }
  if (sa === "pi" && sk !== "") return true;
  return false;
}

export function agentSupportsChat(agent: string): boolean {
  switch (agent.trim().toLowerCase()) {
    case "claude":
    case "codex":
    case "pi":
    case "omp":
    case "agy":
    case "opencode":
    case "grok":
      return true;
    default:
      return false;
  }
}

export function paneOpensAsChat(pane: Pick<HerdrPaneInfo, "agent" | "session_agent" | "session_kind" | "session_id">): boolean {
  if (paneHasChat(pane)) return true;
  return !pane.session_id && agentSupportsChat(pane.agent);
}

export function paneCanRestart(pane: Pick<HerdrPaneInfo, "agent" | "session_agent" | "session_kind">): boolean {
  if (!paneHasChat(pane)) return false;
  const a = effectivePaneAgent(pane);
  return a === "claude" || a === "codex" || a === "pi" || a === "omp";
}

export function paneCanSetPermission(pane: Pick<HerdrPaneInfo, "agent" | "session_agent">): boolean {
  return agentCanSetPermission(effectivePaneAgent(pane));
}

export interface AgentVisual {
  icon: IconName;
  color: string;
  label: string;
}

export function agentVisual(agent: string): AgentVisual {
  switch (agent.trim().toLowerCase()) {
    case "claude":
      return { icon: "claudeStar", color: "#D97757", label: "Claude" };
    case "codex":
      return { icon: "code", color: "#1A1A1A", label: "Codex" };
    case "agy":
    case "antigravity":
      return { icon: "skill", color: "#245EAD", label: "Antigravity" };
    case "pi":
    case "omp":
      return { icon: "terminalPrompt", color: "#18733B", label: agentDisplayName(agent) };
    case "opencode":
      return { icon: "code", color: "#6B6B6B", label: "OpenCode" };
    case "grok":
      return { icon: "skill", color: "#1A1A1A", label: "Grok" };
    default:
      return { icon: "terminal", color: "#8A8A87", label: agentDisplayName(agent) };
  }
}

// ---- Time bucketing & formatting (ported from Alma hds_timeline.go) ----

export type HerdrTimeBucket = "today" | "yesterday" | "week" | "earlier";

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function timeBucketOf(ms: number | undefined, nowMs = Date.now()): HerdrTimeBucket {
  if (!ms || ms <= 0) return "earlier";
  const todayStart = startOfLocalDay(nowMs);
  if (ms >= todayStart) return "today";
  const yesterdayStart = todayStart - 86_400_000;
  if (ms >= yesterdayStart) return "yesterday";
  const weekStart = todayStart - 6 * 86_400_000;
  if (ms >= weekStart) return "week";
  return "earlier";
}

export function timeBucketLabel(bucket: HerdrTimeBucket): string {
  switch (bucket) {
    case "today":
      return "今天";
    case "yesterday":
      return "昨天";
    case "week":
      return "过去 7 天";
    case "earlier":
      return "更早";
  }
}

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export function formatClockTime(time?: string | number): string {
  if (time === undefined || time === "") return "";
  const ms = typeof time === "number" ? time : Date.parse(time);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatSidebarTime(ms: number | undefined, nowMs = Date.now()): string {
  if (!ms || ms <= 0) return "";
  const bucket = timeBucketOf(ms, nowMs);
  const d = new Date(ms);
  if (bucket === "today") return formatClockTime(ms);
  if (bucket === "yesterday") return "昨天";
  if (bucket === "week") return WEEKDAYS_ZH[d.getDay()] ?? "";
  const now = new Date(nowMs);
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatElapsedDuration(totalSeconds: number): string {
  const secs = Math.max(0, Math.round(totalSeconds));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remS = secs % 60;
  if (mins < 60) return remS > 0 ? `${mins}m ${remS}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return remM > 0 ? `${hrs}h ${remM}m` : `${hrs}h`;
}

// ---- Model / Effort / Permission / Token formatting (ported from Alma models.go & hdc_sessioninfo.go) ----

const CLAUDE_MODEL_RE = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i;

export function formatModelDisplayName(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return "";
  const m = CLAUDE_MODEL_RE.exec(trimmed);
  if (m) {
    const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase();
    const version = m[3] ? `${m[2]}.${m[3]}` : m[2]!;
    return `${family} ${version}${m[4] ? " (1M)" : ""}`;
  }
  const lower = trimmed.toLowerCase();
  const oneM = lower.endsWith("[1m]");
  const base = oneM ? lower.slice(0, -4) : lower;
  const aliases: Record<string, string> = {
    opus: "Opus",
    sonnet: "Sonnet",
    haiku: "Haiku",
    fable: "Fable",
    opusplan: "Opus Plan",
  };
  if (aliases[base]) return oneM ? `${aliases[base]} (1M)` : aliases[base]!;
  return trimmed;
}

export function formatEffortLabel(effort: string): string {
  switch (effort.trim().toLowerCase()) {
    case "off":
    case "none":
      return "关闭";
    case "minimal":
      return "最低";
    case "low":
      return "低";
    case "medium":
      return "中";
    case "high":
      return "高";
    case "xhigh":
      return "超高";
    case "max":
      return "最高";
    case "ultra":
      return "极限";
    case "persistent":
      return "持续";
    case "auto":
      return "自动";
    default:
      return effort.trim();
  }
}

export function formatPermissionLabel(mode: string): string {
  switch (mode.trim()) {
    case "auto":
      return "自动模式";
    case "bypass":
    case "bypassPermissions":
    case "dontAsk":
    case "yolo":
      return "跳过确认";
    case "ask":
    case "default":
      return "询问模式";
    case "plan":
      return "规划模式";
    case "acceptEdits":
      return "自动编辑";
    default:
      return mode.trim();
  }
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 10_000) {
    const v = (tokens / 1000).toFixed(1).replace(/\.0$/, "");
    return `${v}k`;
  }
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  const m = (tokens / 1_000_000).toFixed(1).replace(/\.0$/, "");
  return `${m}M`;
}

// ---- Chat item step-grouping & turn footer (ported from Alma hdc_items.go & ux58_hdc_turn_footer.go) ----

const MCP_TOOL_RE = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/;

function normalizeStepTool(name: string): string {
  const s = name.trim();
  if (s.startsWith("default_api:")) return s.slice("default_api:".length);
  if (s.startsWith("functions.")) return s.slice("functions.".length);
  if (s.startsWith("mcp_tools_")) return s.slice("mcp_tools_".length);
  return s;
}

export function prettyToolName(name: string): string {
  let s = normalizeStepTool(name);
  if (s.startsWith("mcp__")) {
    const m = MCP_TOOL_RE.exec(s);
    if (m?.[2]) s = m[2];
  }
  s = s.replace(/[_-]+/g, " ").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : name;
}

type StepKind = "command" | "edit" | "read" | "search" | "web" | "agent" | "other";

function stepKindOf(name: string): StepKind {
  switch (normalizeStepTool(name).toLowerCase()) {
    case "bash":
    case "bashoutput":
    case "shell":
    case "exec_command":
    case "local_shell":
    case "run_command":
    case "terminal":
      return "command";
    case "edit":
    case "multiedit":
    case "write":
    case "notebookedit":
    case "apply_patch":
    case "edit_file":
    case "write_file":
    case "write_to_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return "edit";
    case "read":
    case "view":
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item":
    case "list_dir":
      return "read";
    case "grep":
    case "glob":
    case "ls":
    case "find":
    case "search":
    case "grep_search":
    case "find_by_name":
    case "search_files":
    case "ripgrep":
      return "search";
    case "webfetch":
    case "websearch":
    case "web_search":
    case "search_web":
    case "read_url_content":
    case "fetch_url":
      return "web";
    case "task":
    case "agent":
    case "invoke_subagent":
    case "subagent":
      return "agent";
    default:
      return "other";
  }
}

export function toolIconName(name: string): IconName {
  switch (stepKindOf(name)) {
    case "command":
      return "terminal";
    case "edit":
      return "code";
    case "read":
      return "file";
    case "search":
      return "search";
    case "web":
      return "globe";
    case "agent":
      return "users";
    default:
      return "wrench";
  }
}

export function isSubagentTool(t?: HerdrChatTool): boolean {
  if (!t) return false;
  const normalized = normalizeStepTool(t.name).toLowerCase();
  return normalized === "agent" || normalized === "task" || normalized === "invoke_subagent" || normalized === "subagent";
}

export interface HerdrStepResultImage {
  toolId: string;
  toolName: string;
  image: HerdrChatImage;
}

/** Collects all tool result images across a step group in order, deduplicated by URL. */
export function collectStepGroupResultImages(items: readonly HerdrChatItem[]): HerdrStepResultImage[] {
  const out: HerdrStepResultImage[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    if (it.kind !== "tool" || !it.tool?.result_images?.length) continue;
    for (const img of it.tool.result_images) {
      if (!img?.url || seen.has(img.url)) continue;
      seen.add(img.url);
      out.push({
        toolId: it.tool.id,
        toolName: prettyToolName(it.tool.name),
        image: img,
      });
    }
  }
  return out;
}

/** Multi-term case-insensitive AND matching aligned with herdr-bridge content search. */
export function matchesSearchTerms(haystack: string, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const lower = haystack.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

export interface HerdrPrDisplayMeta {
  badgeText: string;
  stateLabel: string;
  checksLabel: string;
  canMerge: boolean;
  canFixCi: boolean;
  tone: "open" | "merged" | "closed" | "draft" | "failed" | "pending";
}

export function describeHerdrPr(pr: HerdrPRInfo): HerdrPrDisplayMeta {
  const badgeText = `#${pr.number}`;
  const stateLabel = pr.draft
    ? "草稿"
    : pr.state === "MERGED"
      ? "已合并"
      : pr.state === "CLOSED"
        ? "已关闭"
        : "开放中";
  const checksLabel =
    pr.checks === "failure"
      ? "CI 失败"
      : pr.checks === "pending"
        ? "CI 运行中"
        : pr.checks === "success"
          ? "CI 通过"
          : "无 CI 检查";
  const canMerge = pr.state === "OPEN" && !pr.draft;
  const canFixCi = pr.state === "OPEN" && pr.checks === "failure";
  const tone: HerdrPrDisplayMeta["tone"] =
    pr.state === "MERGED"
      ? "merged"
      : pr.state === "CLOSED"
        ? "closed"
        : pr.draft
          ? "draft"
          : pr.checks === "failure"
            ? "failed"
            : pr.checks === "pending"
              ? "pending"
              : "open";
  return { badgeText, stateLabel, checksLabel, canMerge, canFixCi, tone };
}

export function describeRewindMode(mode: HerdrRewindMode): { label: string; description: string } {
  switch (mode) {
    case "both":
      return { label: "对话与代码", description: "同时回退对话上下文与工作区代码到该消息之前" };
    case "conversation":
      return { label: "仅回退对话", description: "保留当前工作区文件改动，只将对话历史截断到此处" };
    case "code":
      return { label: "仅回退代码", description: "保留当前对话历史，只将工作区代码恢复到当时快照" };
  }
}

function isStepItem(it: HerdrChatItem): boolean {
  if (it.kind === "tool" && it.tool) {
    return !isSubagentTool(it.tool);
  }
  return false;
}

function isStepHead(it: HerdrChatItem): boolean {
  return isStepItem(it) || it.kind === "thinking";
}

export interface HerdrChatGroup {
  id: string;
  isSteps: boolean;
  items: HerdrChatItem[];
  spanSeconds: number;
}

function parseIsoMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Port of Alma's hdcStepGroups: folds contiguous thinking + step tool calls between messages into one group.
 * Pure thinking runs with no tools render as standalone thinking items.
 */
export function groupHerdrChatItems(items: readonly HerdrChatItem[]): HerdrChatGroup[] {
  const rawGroups: HerdrChatItem[][] = [];
  for (const it of items) {
    const prev = rawGroups[rawGroups.length - 1];
    if (prev && isStepHead(it) && isStepHead(prev[0]!)) {
      prev.push(it);
    } else {
      rawGroups.push([it]);
    }
  }

  return rawGroups.map((group, idx) => {
    const hasTools = group.some((it) => it.kind === "tool" && !!it.tool);
    const isSteps = hasTools && (group.length > 1 || isStepItem(group[0]!));
    let spanSeconds = 0;
    if (isSteps) {
      const firstMs = parseIsoMs(group[0]?.time);
      const nextGroupFirstMs = parseIsoMs(rawGroups[idx + 1]?.[0]?.time);
      const lastMs = parseIsoMs(group[group.length - 1]?.time);
      const endMs = nextGroupFirstMs > firstMs && nextGroupFirstMs - firstMs < 3_600_000 ? nextGroupFirstMs : lastMs;
      if (firstMs > 0 && endMs > firstMs) {
        spanSeconds = Math.round((endMs - firstMs) / 1000);
      }
    }
    return {
      id: group[0]!.id,
      isSteps,
      items: group,
      spanSeconds,
    };
  });
}

/** Chinese step-group summary matching Alma ("运行了 2 条命令, Update plan"). */
export function summarizeStepGroup(items: readonly HerdrChatItem[]): {
  label: string;
  running: HerdrChatTool | null;
  failed: boolean;
  toolCount: number;
  thoughtCount: number;
} {
  const tools: HerdrChatTool[] = [];
  let thoughtCount = 0;
  let running: HerdrChatTool | null = null;
  let failed = false;

  for (const it of items) {
    if (it.kind === "tool" && it.tool) {
      tools.push(it.tool);
      if (!it.tool.done && !running) running = it.tool;
      if (it.tool.is_error) failed = true;
    } else if (it.kind === "thinking") {
      thoughtCount++;
    }
  }

  if (running) {
    const label = running.summary?.trim() || prettyToolName(running.name);
    return { label, running, failed, toolCount: tools.length, thoughtCount };
  }

  const counts: Record<StepKind, number> = {
    command: 0,
    edit: 0,
    read: 0,
    search: 0,
    web: 0,
    agent: 0,
    other: 0,
  };
  const editedFiles = new Set<string>();
  const others: HerdrChatTool[] = [];

  for (const t of tools) {
    const k = stepKindOf(t.name);
    if (k === "edit") {
      const fp =
        typeof t.input?.file_path === "string"
          ? t.input.file_path
          : typeof t.input?.path === "string"
            ? t.input.path
            : "";
      if (fp) {
        if (editedFiles.has(fp)) continue;
        editedFiles.add(fp);
      }
    }
    if (k === "other") others.push(t);
    counts[k]++;
  }

  const parts: string[] = [];
  if (counts.command > 0) parts.push(`运行了 ${counts.command} 条命令`);
  if (counts.edit > 0) parts.push(`修改了 ${counts.edit} 个文件`);
  if (counts.read > 0) parts.push(`读取了 ${counts.read} 个文件`);
  if (counts.search > 0) parts.push(`搜索了 ${counts.search} 次`);
  if (counts.web > 0) parts.push(`查阅了 ${counts.web} 个网页`);
  if (counts.agent > 0) parts.push(`调用了 ${counts.agent} 个子代理`);
  if (counts.other > 0) {
    if (others.length === 1) {
      const s = others[0]!.summary?.trim();
      parts.push(s && s.length <= 42 ? s : prettyToolName(others[0]!.name));
    } else {
      const first = prettyToolName(others[0]!.name);
      const same = others.every((t) => prettyToolName(t.name) === first);
      parts.push(same ? `${first} ×${others.length}` : `${counts.other} 项操作`);
    }
  }

  let label = parts.join(", ");
  if (!label) label = thoughtCount > 0 ? "思考过程" : "执行步骤";
  return { label, running: null, failed, toolCount: tools.length, thoughtCount };
}

export interface HerdrTurnEnd {
  text: string;
  at?: string;
  workedSeconds: number;
  userText?: string;
  userItemId?: string;
}

/**
 * Port of Alma's ux58Ends: maps the last assistant reply item ID of each finished turn
 * to its full reply text (for Copy), timestamp (01:06), and worked duration (耗时 22m 39s).
 */
export function computeTurnEnds(items: readonly HerdrChatItem[], working: boolean): Map<string, HerdrTurnEnd> {
  const ends = new Map<string, HerdrTurnEnd>();
  let startMs = 0;
  let lastMs = 0;
  let texts: string[] = [];
  let lastId = "";
  let lastAt: string | undefined;
  let userText: string | undefined;
  let userItemId: string | undefined;

  const flush = () => {
    if (lastId) {
      const workedSeconds = startMs > 0 && lastMs > startMs ? Math.round((lastMs - startMs) / 1000) : 0;
      ends.set(lastId, {
        text: texts.join("\n\n"),
        ...(lastAt ? { at: lastAt } : {}),
        workedSeconds,
        ...(userText ? { userText } : {}),
        ...(userItemId ? { userItemId } : {}),
      });
    }
    texts = [];
    lastId = "";
    lastAt = undefined;
  };

  for (const it of items) {
    if (it.kind === "user" && !it.queued) {
      flush();
      startMs = parseIsoMs(it.time);
      lastMs = 0;
      userText = it.text?.trim() || undefined;
      userItemId = it.id;
      continue;
    }
    const t = parseIsoMs(it.time);
    if (t > 0) lastMs = t;
    if (it.kind === "assistant" && (it.text ?? "").trim()) {
      texts.push(it.text!);
      lastId = it.id;
      lastAt = it.time;
    }
  }
  if (!working) flush();
  return ends;
}

/** Formats tool inputs cleanly as key/value pairs instead of raw JSON blobs. */
export function formatToolInputRows(tool: HerdrChatTool): { key: string; value: string }[] {
  const input = tool.input;
  if (!input) return [];
  const rows: { key: string; value: string }[] = [];
  for (const [key, val] of Object.entries(input)) {
    if (val === undefined || val === null || val === "") continue;
    if (typeof val === "string") {
      if (val === tool.summary) continue;
      rows.push({ key, value: val.length > 1600 ? `${val.slice(0, 1600)}…` : val });
    } else {
      try {
        const str = JSON.stringify(val, null, 2);
        rows.push({ key, value: str.length > 1600 ? `${str.slice(0, 1600)}…` : str });
      } catch {}
    }
  }
  return rows;
}
