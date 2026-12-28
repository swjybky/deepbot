/** Protocol v2. JSON-only domain contracts shared by Node and the NSH projection. */
export {
  DESKTOP_VOICE_PROVIDERS,
  VOICE_LANGUAGES,
  VOICE_PROVIDERS,
  type DesktopVoiceProvider,
  type LocalVoiceDraft,
  type LocalVoiceSummary,
  type VoiceConfigDraft,
  type VoiceConfigSummary,
  type VoiceLanguage,
  type VoiceProvider,
  type VoiceProviderDraft,
  type VoiceProviderSummary,
} from "./voice-config.ts";
import type { VoiceConfigDraft, VoiceConfigSummary } from "./voice-config.ts";
export type ReadonlyDeep<T> = T extends object ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> } : T;

export const BOT_PLACEMENTS = ["active", "migrating_out", "archived_out", "migrating_in"] as const;
export type BotPlacement = typeof BOT_PLACEMENTS[number];

export const BOT_OWNERSHIP_STATUSES = [
  "active",
  "frozen_migrating",
  "offline_unverified",
  "fenced_out",
  "promoted_superseded",
  "remote_online",
  "remote_offline",
] as const;
export type BotOwnershipStatus = typeof BOT_OWNERSHIP_STATUSES[number];

export const RECENT_DONE_WORK_LIMIT = 50;
export type DoneWorkRef = { id: string; at: number };
export type BotPreview = { text: string; time: number };

export type AccountPersonId = `acct:${string}`;
export type PersonId = "me" | AccountPersonId;
export type ShareRevocation = "owner" | "guest" | "bot_deleted";
export type ShareCard = {
  botId: string;
  name: string;
  shape: string;
  color: string;
  avatarExpression?: BloubExpressionId;
  avatarMaterial?: BloubMaterialId;
  avatarView?: BloubViewId;
  ownerName: string;
  hostLabel: string;
};
export type ShareGrant = {
  grantId: string; ownerAccountId: string; guestAccountId: string; ownerName: string; guestName: string;
  botId: string; botName: string; scope: "chat"; createdAt: number; revokedAt?: number; revokedBy?: ShareRevocation;
};
export type ShareInvitePreview = { ownerAccountId: string; card: ShareCard; expiresAt: number; remainingSeconds: number; online: boolean };

export const LOCAL_AGENT_IDS = ["antigravity", "claude", "codex"] as const;
export type LocalAgentId = typeof LOCAL_AGENT_IDS[number];
export type BotAgentConfig = {
  agentId: LocalAgentId;
  /** Concrete model ID for this local CLI agent (e.g. "default" or "gemini-4-neon-high"). */
  model?: string;
};
export type LocalAgentStatus = {
  id: LocalAgentId;
  name: string;
  command: string;
  description: string;
  /** Whether DeepBot can currently drive foreground & self using this local CLI agent. */
  supported: boolean;
  /** Whether the CLI binary was automatically detected on this machine. */
  installed: boolean;
  commandPath?: string;
  /** Cached available models fetched from the local CLI (e.g. via `agy models`). */
  models: string[];
  /** Human-readable status hint when not installed or awaiting support. */
  reason?: string;
  /** Timestamp (ms) of the last successful non-empty concrete model catalog update. */
  modelsUpdatedAt?: number;
  /** True when the latest catalog refresh degraded/failed and last-known-good models are retained. */
  catalogDegraded?: boolean;
  /** Concrete model IDs currently marked unavailable for UI hinting. */
  unavailableModels?: string[];
};

export const SKILL_HEALTHS = ["ready", "missing_skill_md", "invalid", "unreadable"] as const;
export type SkillHealth = typeof SKILL_HEALTHS[number];
export const SKILL_CONFLICT_STRATEGIES = ["reject", "overwrite", "rename"] as const;
export type SkillConflictStrategy = typeof SKILL_CONFLICT_STRATEGIES[number];
export type SkillEntry = {
  id: string;
  name: string;
  description: string;
  health: SkillHealth;
  reason?: string;
  fileCount: number;
  totalBytes: number;
  updatedAt: number;
};

export const APPROVAL_EXECUTOR_KINDS = ["t3", "herdr", "acp", "opencode"] as const;
export type ApprovalExecutorKind = typeof APPROVAL_EXECUTOR_KINDS[number];

export const APPROVAL_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type ApprovalRiskLevel = typeof APPROVAL_RISK_LEVELS[number];

export const APPROVAL_CATEGORIES = [
  "read_inspect",
  "test_lint_build",
  "workspace_edit",
  "workspace_create",
  "command_general",
  "network_external",
  "delete_destructive",
  "vcs_publish",
  "out_of_bounds",
  "system_privileged",
  "unknown",
] as const;
export type ApprovalCategory = typeof APPROVAL_CATEGORIES[number];

export type ApprovalExecutorMeta = {
  kind: ApprovalExecutorKind;
  assignee: string;
  label: string;
  machine?: string;
  terminal?: string;
  where?: string;
  agent?: string;
};

export type ApprovalRiskAssessment = {
  level: ApprovalRiskLevel;
  category: ApprovalCategory;
  parseConfidence: "structured" | "high" | "low";
  reasons: string[];
  hardBlocked: boolean;
};

export const BOT_APPROVAL_MODES = ["manual", "low_risk_auto", "custom"] as const;
export type BotApprovalMode = typeof BOT_APPROVAL_MODES[number];

export type BotApprovalPolicy = {
  mode: BotApprovalMode;
  allowCategories?: {
    readInspect: boolean;
    testLintBuild: boolean;
    workspaceEdit: boolean;
  };
  customAllowCommandPrefixes?: string[];
  allowHerdrAutoApprove?: boolean;
  llmAssistLowRisk?: boolean;
  maxAutoApprovalsPerWork?: number;
  updatedAt?: number;
};

export type ApprovalAuditActor =
  | { kind: "owner_card"; hostId?: string }
  | { kind: "owner_chat"; hostId?: string }
  | { kind: "owner_executor"; executor: ApprovalExecutorKind }
  | { kind: "bot_policy"; ruleId: string }
  | { kind: "bot_llm_assist"; ruleId: string; rationale: string }
  | { kind: "system_guard"; reason: string };

export type ApprovalAuditOutcome =
  | "approved"
  | "rejected"
  | "escalated_to_human"
  | "hard_denied"
  | "external_resolved"
  | "stale_aborted"
  | "delivery_failed";

export type ApprovalAuditRecord = {
  id: string;
  botId: string;
  workId: string;
  assignmentId: string;
  attentionId?: string;
  reportId: string;
  executor: ApprovalExecutorMeta;
  action: Action;
  risk: ApprovalRiskAssessment;
  decision: "approve" | "reject" | "escalate" | "deny";
  outcome: ApprovalAuditOutcome;
  actor: ApprovalAuditActor;
  deliveryMeta?: { keys?: string[]; commandId?: string; terminal?: string; error?: string };
  createdAt: number;
  settledAt?: number;
};

export const BOT_AVATAR_STYLES = ["dot", "minimal", "blush", "spark", "visor", "pixel"] as const;
export type BotAvatarStyle = typeof BOT_AVATAR_STYLES[number];
export const BLOUB_SHAPES = [
  "circle",
  "triangle",
  "diamond",
  "squircle",
  "capsule",
  "hexagon",
  "pebble",
  "cloud",
  "droplet",
  "ghost",
  "spark",
  "pentagon",
  "octopus",
  "flower",
] as const;
export type BloubShapeId = typeof BLOUB_SHAPES[number];
export const BLOUB_EXPRESSIONS = [
  "natural",
  "focus",
  "curious",
  "unsure",
  "smile",
  "surprise",
  "concern",
  "firm",
  "drowsy",
] as const;
export type BloubExpressionId = typeof BLOUB_EXPRESSIONS[number];
export const BLOUB_MATERIALS = ["flat", "sticker", "matrix", "plush"] as const;
export type BloubMaterialId = typeof BLOUB_MATERIALS[number];
export const BLOUB_PHASE1_MATERIALS = ["flat", "sticker", "matrix"] as const;
export type BloubPhase1MaterialId = typeof BLOUB_PHASE1_MATERIALS[number];
export const BLOUB_VIEWS = ["auto", "center", "up", "side"] as const;
export type BloubViewId = typeof BLOUB_VIEWS[number];
export const BOT_AVATAR_IMAGE_MAX_BYTES = 6 * 1024 * 1024;
export const BOT_AVATAR_IMAGE_STORED_MAX_BYTES = 96 * 1024;

export type Bot = {
  id: string;
  threadId: string;
  name: string;
  shape: string;
  color: string;
  /** Legacy built-in 2D avatar style ID (kept for backward compatibility with older clients). */
  avatarStyle?: string;
  /** Bloub resting expression ID (omitted falls back to legacy style mapping or "natural"). */
  avatarExpression?: BloubExpressionId;
  /** Bloub material ID (omitted falls back to legacy style mapping or "flat"). */
  avatarMaterial?: BloubMaterialId;
  /** Bloub camera view preset (omitted defaults to "auto"). */
  avatarView?: BloubViewId;
  /** Optional custom local avatar stored as a compact validated data:image/... URI. */
  avatarImage?: string;
  runningWorkCount?: number;
  /** Directory-only summary. Omitted by older owners; IDs stay in the owner's namespace. */
  doneWorkCount?: number;
  recentDoneWorkIds?: DoneWorkRef[];
  /** Sidebar state: pinned Bots sit on top (oldest pin first); hidden ones fold into their own section. */
  pinned?: boolean;
  pinnedAt?: number;
  hidden?: boolean;
  createdAt?: number;
  /** When this Bot last posted in its own thread. Only the owning host sets it; history reads and directory refreshes never change it. */
  lastReplyAt?: number;
  /** Owner's monotonic read cursor across all of the owner's devices. Omitted by older owners and shared guest views. */
  readAt?: number;
  /** Owner manually marked this Bot unread from the sidebar; cleared when marked read. */
  markedUnread?: boolean;
  /** Count of unread Bot replies since `readAt` on the owning host. Omitted when 0 or on older owners. */
  unreadCount?: number;
  /** Owner's viewed completed work IDs across all of the owner's devices. Omitted by older owners and shared guest views. */
  seenDoneWorkIds?: string[];
  /** Remote directory-only summary of the latest thread message; omitted for local Bots. */
  preview?: BotPreview;
  supervisor?: boolean;
  memberBotIds?: string[];
  instructions: string;
  modelConfigId: string;
  /** When present, this Bot runs on a detected local CLI agent instead of a custom API model. */
  agentConfig?: BotAgentConfig;
  /** Optional per-Bot thinking level override for custom API models (applies to foreground and self). */
  thinkingLevel?: ExecutorSettings["thinkingLevel"];
  /** Simultaneous assignments owned by this Bot. Older snapshots may omit it. */
  maxConcurrent?: number;
  /** Project folders the Bot remembers; work about one of them runs there. */
  folders: string[];
  /** Enabled skill IDs from the shared skills directory (SSOT; omitted means []). */
  skillIds?: string[];
  /** The Bot's own folder under the data root, set by the sidecar; work unrelated to a project runs here. */
  workspace: string;
  /** Authoritative host ID currently owning this Bot. */
  homeHostId?: string;
  /** Monotonic ownership epoch incremented on every successful migration cutover. */
  ownerEpoch?: number;
  /** Local placement state on the reporting host. */
  placement?: BotPlacement;
  /** Whether this Bot belongs to an immutable migratable multi-host lineage. */
  migratable?: boolean;
  /** Effective execution/read-only status projected for UI & guards. */
  ownershipStatus?: BotOwnershipStatus;
  /** Source-host folders detached during migration for user review. */
  detachedFolders?: string[];
  /** Per-Bot executor permission auto-approval policy. Omitted means manual. */
  approvalPolicy?: BotApprovalPolicy;
  share?: { role: "owner"; guests: number } | { role: "guest"; grantId: string; ownerAccountId: string; ownerName: string; hostLabel: string };
};
export type BotTeam = {
  id: string;
  name: string;
  memberBotIds: string[];
  createdAt: number;
  updatedAt: number;
};
export const BOT_COLLABORATION_VIAS = ["team", "supervisor"] as const;
export type BotCollaborationVia = typeof BOT_COLLABORATION_VIAS[number];
export type BotCollaborationMeta = {
  fromBotId: string;
  fromBotName: string;
  toBotId: string;
  toBotName: string;
  via: BotCollaborationVia;
  hop: number;
  teamId?: string;
  teamName?: string;
};
export type HostInfo = {
  hostId: string;
  label: string;
  platform: string;
  online: boolean;
  transport: "local" | "relay";
  lastSeenAt: number;
  self: boolean;
  botCount: number;
  /** The remote Bot view has yet to synchronize on this connection. */
  snapshotPending?: boolean;
  shareVersion?: 1;
  panelVersion?: 1 | 2;
  routineVersion?: 2;
};
export type AccountState = {
  loggedIn: boolean;
  coordinatorUrl?: string;
  email?: string;
  accountId?: string;
  connected: boolean;
  reconnecting?: boolean;
  lastError?: string;
  shareVersion?: 1;
};
export const MIGRATION_JOB_STATES = [
  "PRECHECK",
  "QUIESCING",
  "FROZEN_EXPORTING",
  "TRANSFERRING",
  "STAGING_VERIFYING",
  "CUTOVER_PENDING",
  "CUTOVER_UNKNOWN",
  "ABORT_CONFIRMING",
  "TARGET_ACTIVATED",
  "SOURCE_ARCHIVING_AND_EVICTING",
  "COMPLETED",
  "ABORTED_SAFE",
  "FAILED",
] as const;
export type MigrationJobState = typeof MIGRATION_JOB_STATES[number];
export type MigrationJobView = {
  migrationId: string;
  botId: string;
  botName: string;
  fromHostId: string;
  toHostId: string;
  state: MigrationJobState;
  progressBytes?: number;
  totalBytes?: number;
  error?: string;
  updatedAt: number;
};
export type Thread = {
  id: string;
  kind: "dm";
  members: { kind: "person" | "bot"; id: string }[];
  conversationId: string;
};
/** Public model settings. API keys never enter snapshots or the ledger. */
export const MODEL_API_IDS = ["openai-responses", "openai-completions", "anthropic-messages", "openai-codex-responses"] as const;
export const MODEL_INPUT_MODES = ["auto", "text", "image"] as const;
export type ModelInputMode = typeof MODEL_INPUT_MODES[number];
export type ModelConfig = {
  id: string;
  name: string;
  provider: string;
  model: string;
  api: string;
  baseUrl: string;
  apiKeyEnv: string;
  useCodexAuth: boolean;
  inputMode?: ModelInputMode;
  hasApiKey: boolean;
};
export type ModelDraft = Partial<Omit<ModelConfig, "hasApiKey">> & { id: string };
export type ModelResult = { ok: boolean; message: string; models?: string[] };
export const CHAT_IMAGE_LIMIT = 3;
export const CHAT_IMAGE_BYTES = 6 * 1024 * 1024;
export const CHAT_IMAGE_TOTAL_BYTES = 12 * 1024 * 1024;
export const CHAT_IMAGE_PIXELS = 36_000_000;
export const CHAT_FILE_LIMIT = 5;
export const CHAT_FILE_BYTES = 20 * 1024 * 1024;
export const CHAT_RECENT_WINDOW = 40;
export const REMOTE_HISTORY_PAGE_SIZE = 10;
export const CHAT_HISTORY_PAGE_SIZE = 40;
export const CHAT_HISTORY_MAX_PAGE_SIZE = 100;
export type ChatImageUpload = { name: string; data: string };
export type ChatImage = { id: string; name: string; mimeType: string };
export type HostedMessageImageSource = "roots" | "turn";
/** Content-addressed snapshot of an outbound Markdown image, independent of the original host path. */
export type HostedMessageImage = {
  id: string;
  name: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  source: HostedMessageImageSource;
};
export type ChatFileUpload = { name: string; data: string };
/** Opaque file identity and display metadata, independent of the Bot's current host. */
export type ChatFile = { id: string; name: string; size: number };
type AttachmentSendType = "message.send-images" | "message.send-files";
export function isAttachmentSend(type: unknown): type is AttachmentSendType {
  return type === "message.send-images" || type === "message.send-files";
}
export function isChatSend<T extends { type: string }>(cmd: T): cmd is Extract<T, { type: "message.send" | AttachmentSendType }> {
  return cmd.type === "message.send" || isAttachmentSend(cmd.type);
}
export const MESSAGE_WORK_ROLES = ["delivery", "receipt"] as const;
export type MessageWorkRole = typeof MESSAGE_WORK_ROLES[number];
export type MessageAuthor = { kind: "person"; id: PersonId; name?: string } | { kind: "bot" | "system"; id: string };
export type Message = {
  id: string;
  threadId: string;
  author: MessageAuthor;
  kind: "text" | "ask" | "result" | "notice" | "work";
  text: string;
  createdAt: number;
  requestId: string;
  replyTo?: string;
  /** Single-line summary of `replyTo` captured server-side so older quoted messages need not be loaded. */
  replyText?: string;
  workId?: string;
  /** Title captured when the Bot sends a work delivery or a work-linked receipt/update. */
  workTitle?: string;
  /** Semantic role of a work-linked Bot message: final delivery vs lifecycle receipt/update. */
  workRole?: MessageWorkRole;
  attentionId?: string;
  /** Ledger provenance for an answer displayed as a separate text message. */
  attentionReplyTo?: string;
  /** Ledger-only grant bound to the guest's message at admission. */
  shareGrantId?: string;
  reactions?: string[];
  images?: ChatImage[];
  /** Snapshots of controlled outbound Markdown images keyed by `previewImageKey(href)`. */
  hostedImages?: Record<string, HostedMessageImage>;
  files?: ChatFile[];
  /** Provenance when this message was sent by another Bot through team/supervisor collaboration. */
  collaboration?: BotCollaborationMeta;
};
export type ThreadHistorySummary = {
  hasMore: boolean;
  archivedCount: number;
  oldestMessageId?: string;
};
export type WorkPhase =
  | "queued"
  | "running"
  | "waiting"
  | "review"
  | "done"
  | "failed"
  | "cancelled";
export type Work = {
  id: string;
  ownerBotId: string;
  threadId: string;
  title: string;
  goal: string;
  criteria: string[];
  scope: string;
  state: "open" | "ended";
  outcome?: "done" | "failed" | "cancelled";
  phase: WorkPhase;
  revision: number;
  parentWorkId?: string;
  assignmentId?: string;
  artifactIds: string[];
  progress: string;
  botApprovals?: string[];
  t3RequireApproval?: boolean;
  t3Project?: { assignee: string; id: string };
  t3Model?: { assignee: string; selection: T3ModelSelection };
  opencodeRequireApproval?: boolean;
  opencodeModel?: { assignee: string; selection: OpenCodeModelSelection };
  herdrLaunch?: {
    assignee: string;
    agent?: string;
    model?: string;
    thinkingLevel?: string;
    space?: string;
    spaceName?: string;
    worktree?: boolean;
    extraDirs?: string[];
  };
  createdAt: number;
  updatedAt: number;
  reviewAttempts: number;
  sourceMessageIds: string[];
  attachmentMessageIds?: string[];
  requestedBy?: PersonId;
  requestedByName?: string;
  /** Set once a shared guest has sent follow-up input to this work; permanently blocks auto-approval. */
  guestTouched?: true;
  /** Prior discussion context passed to the background worker. */
  context?: string;
  /** Where the work runs: a project folder of the Bot, or its workspace. */
  cwd: string;
};
export type BriefArtifact = {
  name: string;
  path?: string;
  url?: string;
  text?: string;
};
export const WORK_INPUT_DELIVERIES = ["queue", "immediate"] as const;
export type WorkInputDelivery = typeof WORK_INPUT_DELIVERIES[number];
export type BriefDispatch =
  | { kind: "new"; scope?: string; context?: string }
  | { kind: "reopen"; goal: string; artifacts?: BriefArtifact[] }
  | { kind: "handoff"; scope?: string; context?: string; artifacts?: BriefArtifact[] };
export type Brief = {
  modelConfigId?: string;
  agentConfig?: BotAgentConfig;
  thinkingLevel?: ExecutorSettings["thinkingLevel"];
  workId: string;
  botId: string;
  botName: string;
  threadId: string;
  goal: string;
  criteria: string[];
  scope: string;
  cwd: string;
  instructions: string;
  model: string;
  provider: string;
  permissions: Permissions;
  t3RequireApproval?: boolean;
  t3ProjectId?: string;
  t3ModelSelection?: T3ModelSelection;
  t3ModelRequest?: T3ModelRequest;
  opencodeRequireApproval?: boolean;
  opencodeModelSelection?: OpenCodeModelSelection;
  opencodeModelRequest?: OpenCodeModelRequest;
  /** Herdr dispatch: which configured agent, model, thinking level, space, and worktree mode to start with; absent: defaults. */
  herdrAgent?: string;
  herdrModel?: string;
  herdrThinkingLevel?: string;
  herdrSpace?: string;
  herdrWorktree?: boolean;
  herdrExtraDirs?: string[];
  connectedFolders: string[];
  context: string;
  /** Resolved on the executor's host immediately before dispatch. */
  filePaths?: string[];
  dispatch?: BriefDispatch;
};
export type SessionRef = {
  assignee: string;
  id: string;
  url?: string;
  conversationId?: string;
  remoteCwd?: string;
};
export type Assignment = {
  id: string;
  workId: string;
  /** Who does the work: "self" (the Bot's own background worker) or a dispatch connector id. */
  assignee: string;
  brief: Brief;
  state: "pending" | "running" | "ended";
  outcome?: "completed" | "failed" | "cancelled" | "interrupted";
  attempt: number;
  sessionRef?: SessionRef;
  taskId?: string;
  cursor?: string;
  inputIds: string[];
  createdAt: number;
};
export type Artifact = {
  id: string;
  workId: string;
  assignmentId?: string;
  fromReport?: boolean;
  name: string;
  path?: string;
  url?: string;
  hash?: string;
  text?: string;
  createdAt: number;
};
export type PreviewParentSource =
  | { kind: "artifact"; artifactId: string }
  | { kind: "messageLink"; messageId: string; linkKey: string };
export type PreviewSource =
  | PreviewParentSource
  | { kind: "chatImage"; messageId: string; imageId: string }
  | { kind: "messageImage"; messageId: string; imageKey: string }
  | { kind: "markdownImage"; parent: PreviewParentSource; imageKey: string };
/** The viewer may opt into Linux formats. An omitted profile keeps the portable MP4 subset. */
export type PreviewRef = { ownerHostId: string; botId: string; ownerEpoch: number; source: PreviewSource; videoProfile?: "linux"; mode?: "preview" | "download" };
export type PreviewMeta = { kind: "video" | "image" | "text" | "file" | "archive"; name: string; mime: string; bytes: number; originalBytes: number; truncated: boolean; scaled?: boolean; version: string };
export type FileTextFormat = "markdown" | "json" | "code" | "text";
export type FileInspectResult = {
  name: string;
  downloadName: string;
  entryType: "file" | "directory";
  previewKind?: "image" | "video" | "text";
  textFormat?: FileTextFormat;
  mime: string;
  bytes: number;
  fileCount?: number;
  downloadable: boolean;
  downloadBlockedReason?: string;
};
const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);
const JSON_EXTS = new Set([".json", ".jsonc", ".jsonl"]);
const CODE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rs", ".go", ".java", ".kt", ".swift",
  ".c", ".cc", ".cpp", ".h", ".hpp", ".cs",
  ".rb", ".php", ".sh", ".bash", ".zsh", ".ps1",
  ".sql", ".html", ".htm", ".css", ".scss", ".less",
  ".xml", ".svg", ".yaml", ".yml", ".toml", ".ini", ".conf", ".cfg",
  ".gradle", ".cmake", ".lua", ".r", ".scala", ".dart", ".vue", ".svelte",
  ".graphql", ".proto", ".tf", ".hcl", ".nix", ".zig",
]);
export function classifyTextFormat(name: string): FileTextFormat {
  const base = (name.split(/[/\\]/).pop() ?? name).trim().toLowerCase();
  if (base === "dockerfile" || base === "makefile") return "code";
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot) : "";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (JSON_EXTS.has(ext)) return "json";
  if (CODE_EXTS.has(ext)) return "code";
  return "text";
}
function cleanDownloadNameCore(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "")
    .trim()
    .replace(/^[/\\]+|[/\\]+$/g, "")
    .replace(/[/\\<>:"|?*]+/g, "_")
    .replace(/[. ]+$/, "")
    .replace(/\.\.+/g, "_")
    .replace(/[. ]+$/, "")
    .trim();
}
export function sanitizeDownloadName(name: string, fallback = "download"): string {
  const safeFallback = cleanDownloadNameCore(fallback) || "download";
  const cleaned = cleanDownloadNameCore(name);
  if (!cleaned || cleaned === "." || cleaned === ".." || /^[._]+$/.test(cleaned)) {
    return safeFallback.slice(0, 200);
  }
  const portable = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(cleaned) ? `_${cleaned}` : cleaned;
  if (portable.length <= 200) return portable;
  const dot = portable.lastIndexOf(".");
  if (dot > 0 && portable.length - dot <= 32) {
    const ext = portable.slice(dot);
    const stem = portable.slice(0, 200 - ext.length).replace(/[. ]+$/, "");
    return (stem || "file") + ext;
  }
  return portable.slice(0, 200).replace(/[. ]+$/, "") || safeFallback.slice(0, 200);
}
/** Only a verified receiver constructs these sources (local file URL, data URI or opaque Android handle). */
export type ViewedFile = { meta: PreviewMeta; content: string };
export const PREVIEW_OPEN_IN_SYSTEM = "PREVIEW_OPEN_IN_SYSTEM";
export type PreviewState = { status: "loading"; received?: number; total?: number } | { status: "ready"; file: ViewedFile } | { status: "error"; message: string; code?: string };
export type PreviewUpdate = (state: PreviewState) => void;
const isBareFileHref = (href: string) => /^(?:\/(?!\/)|[a-z]:[/\\])/i.test(href);
export function linkPath(href: string) {
  if (/^file:\/\/(?:localhost)?\//i.test(href)) {
    let url: URL;
    try { url = new URL(href); } catch { return ""; }
    if (url.protocol !== "file:" || url.username || url.password || (url.hostname && url.hostname.toLowerCase() !== "localhost")) return "";
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { return ""; }
    path = path.replace(/(?::[0-9]+){1,2}$/, "");
    if (/^\/[a-z]:[/\\]/i.test(path)) path = path.slice(1);
    return isBareFileHref(path) && !path.includes("\0") ? path : "";
  }
  if (!isBareFileHref(href)) return "";
  const raw = href.replace(/(?::[0-9]+){1,2}$/, "");
  let path: string;
  try { path = decodeURIComponent(raw); } catch { path = raw; }
  return path.includes("\0") ? "" : path;
}
export const isFileHref = (href: string) => linkPath(href).length > 0;
export async function previewLinkKey(href: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(linkPath(href)));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}
export type MarkdownImageTarget =
  | { kind: "file"; path: string }
  | { kind: "web"; url: string }
  | { kind: "invalid"; reason: string };
export function parseMarkdownImageTarget(raw: string): MarkdownImageTarget {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">") && value.length >= 2) value = value.slice(1, -1).trim();
  if (!value) return { kind: "invalid", reason: "图片地址为空" };
  if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try { url = new URL(value); } catch { return { kind: "invalid", reason: "图片网页地址无效" }; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return { kind: "invalid", reason: "不支持此图片地址协议" };
    if (url.username || url.password) return { kind: "invalid", reason: "不允许带登录信息的图片地址" };
    return { kind: "web", url: url.href };
  }
  if (/^file:\/\//i.test(value)) {
    let url: URL;
    try { url = new URL(value); } catch { return { kind: "invalid", reason: "本地图片地址无效" }; }
    if (url.protocol !== "file:" || (url.hostname && url.hostname.toLowerCase() !== "localhost")) {
      return { kind: "invalid", reason: "不支持远程 file 地址" };
    }
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { return { kind: "invalid", reason: "本地图片地址编码无效" }; }
    if (/^\/[a-z]:[/\\]/i.test(path)) path = path.slice(1);
    if (!path || path.includes("\0")) return { kind: "invalid", reason: "本地图片路径无效" };
    return { kind: "file", path };
  }
  if (/^\/\//.test(value) || (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[/\\]/i.test(value))) {
    return { kind: "invalid", reason: "不支持此图片地址协议" };
  }
  let path: string;
  try { path = decodeURIComponent(value); } catch { path = value; }
  if (!path.trim() || path.includes("\0")) return { kind: "invalid", reason: "图片路径无效" };
  return { kind: "file", path };
}
export async function previewImageKey(raw: string) {
  const target = parseMarkdownImageTarget(raw);
  if (target.kind !== "file") return "";
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(target.path));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

export const PANEL_LIST_TOPICS = ["activity", "ended", "running", "done", "routines", "library"] as const;
export const PANEL_TOPICS = [...PANEL_LIST_TOPICS, "configuration", "work", "memory", "artifact", "routine", "approvals"] as const;
export type PanelTopic = typeof PANEL_TOPICS[number];
export type PanelTab = "activity" | "library" | "configuration";
export type PanelQuery = { watch: string; topic: PanelTopic; item?: string; after?: string; next?: boolean; close?: boolean };
export type PanelRow = { id: string; kind: "work" | "memory" | "artifact" | "routine"; title: string; state?: string; revision?: number };
export type PanelSection = { title: string; rows: string[] };
export type PanelFile = { artifactId: string; name: string; hasFile: boolean };
export type PanelResult = { version: string; reset?: boolean; rows?: PanelRow[]; remove?: string[]; order?: string[];
  more?: boolean; sections?: PanelSection[]; files?: PanelFile[]; image?: string; moreRoutines?: boolean; workDone?: boolean };
export type FilePreview =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "image"; image: string };
export type HerdrPermissionMeta = {
  terminal: string;
  agent: string;
  machine?: string;
  where?: string;
  message?: string;
};
export type Report = {
  id: string;
  assignmentId: string;
  kind:
    | "progress"
    | "question"
    | "permission"
    | "artifact"
    | "ready"
    | "blocked"
    | "failed";
  text: string;
  evidence?: { path?: string; hash?: string; url?: string; text?: string }[];
  action?: Action;
  externalUrl?: string;
  remoteRequest?: RemoteRequest;
  herdrPermission?: HerdrPermissionMeta;
  botApproved?: boolean;
  approvalAudit?: ApprovalAuditRecord;
  resolvedRequests?: { reportId: string; value: string }[];
  invalidatedPermissionIds?: string[];
  createdAt: number;
};
export type Action = {
  kind: "files" | "browser" | "publish" | "delete" | "command";
  description: string;
  path?: string;
  content?: string;
  destination?: string;
};
export type RemoteQuestion = {
  id: string;
  question: string;
  options: { label: string; value: string; description?: string }[];
  multiSelect?: boolean;
  allowCustomAnswer?: boolean;
  required?: boolean;
  initialAnswer?: string;
};
export type RemoteAnswers = Record<string, string[]>;
export type RemoteRequest =
  | { kind: "question"; questions: RemoteQuestion[]; executor?: ApprovalExecutorMeta }
  | {
      kind: "approval";
      options: ("批准" | "拒绝")[];
      executor?: ApprovalExecutorMeta;
      risk?: ApprovalRiskAssessment;
      screenExcerpt?: string;
      singleShotOnly?: true;
    }
  | { kind: "external"; executor?: ApprovalExecutorMeta; reason?: string };
export type AttentionAnswerSource =
  | { kind: "bot"; messageIds: string[] }
  | { kind: "bot_policy"; ruleId: string; riskLevel: ApprovalRiskLevel }
  | { kind: "card" }
  | { kind: "chat" }
  | { kind: "t3" }
  | { kind: "herdr" }
  | { kind: "opencode" }
  | { kind: "person"; id: AccountPersonId; messageIds?: string[] };
export type Attention = {
  id: string;
  botId: string;
  threadId: string;
  workId?: string;
  assignmentId?: string;
  kind: "decision" | "approval" | "external" | "rule";
  question: string;
  options: string[];
  state: "open" | "resolved";
  value?: string;
  action?: Action;
  rule?: RouteRule;
  routineDeletion?: Pick<Routine, "id" | "name" | "prompt">;
  herdrSpaceClose?: {
    spaceId: string;
    name: string;
    folder?: string;
    extraDirs?: string[];
    paneCount: number;
    activeCount: number;
  };
  externalUrl?: string;
  remoteRequest?: RemoteRequest;
  replyPending?: boolean;
  answeredVia?: AttentionAnswerSource;
  createdAt: number;
  requestedBy?: PersonId;
  requestedByName?: string;
  viewerMayAnswer?: true;
};
export type ShareAttentionPlaceholder = Pick<Attention, "id" | "kind" | "state"> & {
  requestedByName: string;
  resolution?: "confirmed" | "rejected";
};
export type RouteRule = {
  id: string;
  botId: string;
  name: string;
  match: { keywords?: string[]; directory?: string; category?: string };
  assignee: string;
  /** Only for a Herdr rule: the agent, model, thinking level, space and worktree mode its work launches with unless the Bot names others. */
  herdrAgent?: string;
  herdrModel?: string;
  herdrThinkingLevel?: string;
  herdrSpace?: string;
  herdrWorktree?: boolean;
  askFirst: boolean;
  enabled: boolean;
  confirmed: boolean;
  sourceMessageId?: string;
};
export type RoutineTrigger =
  | { kind: "schedule"; nextRunAt: number; intervalMs?: number }
  | { kind: "work_done"; workId: string };
export type RoutineSettlementReason =
  | "triggered"
  | "work_failed"
  | "work_cancelled"
  | "work_missing";
export type RoutineSettlement = {
  reason: RoutineSettlementReason;
  at: number;
};
export type Routine = {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  enabled: boolean;
  trigger: RoutineTrigger;
  lastRunAt?: number;
  settlement?: RoutineSettlement;
};
export type Memory = {
  id: string;
  botId: string;
  text: string;
  sourceMessageIds: string[];
  revision: number;
};
export type Permissions = {
  files: boolean;
  browser: boolean;
  confirmPublish: boolean;
  deleteFiles: boolean;
  /** 允许负责事项的 Bot 自主代审执行器（本机 Herdr 与 T3 Code）权限（默认关闭）。 */
  herdrBotApproval?: boolean;
};
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
/** How the Bot's own background worker (self) runs; T3 / ACP manage their own models. */
export type ExecutorSettings = {
  thinkingLevel: ThinkingLevel;
  /** Tokens before automatic compaction plans around; 0 follows the model. */
  contextWindow: number;
  /** Images self reads with `read` go to the model. */
  images: boolean;
  /** AGENTS.md (or CLAUDE.md) in the work folder and its parents join the instructions. */
  projectInstructions: boolean;
};
export type Settings = {
  permissions: Permissions;
  executor: ExecutorSettings;
  connectedFolders: string[];
  /** Skill IDs automatically enabled for newly created Bots. */
  defaultSkillIds?: string[];
  debounceMs: number;
  foregroundMaxTurns: number;
  /** Legacy global setting retained for protocol compatibility. Dispatch uses the Bot's limit. */
  maxConcurrent: number;
};
export type DispatchCapabilities = {
  steer: boolean;
  cancel: boolean;
  reattach: boolean;
  permissionRelay: boolean;
  stream: boolean;
};
export type T3RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";
export type T3ModelOption = { id: string; value: string | boolean };
export type T3ModelSelection = { instanceId: string; model: string; options?: T3ModelOption[] };
export type T3ModelRequest = {
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  options?: T3ModelOption[];
};
export type T3CatalogOption = {
  id: string;
  values: (string | boolean)[];
  default?: string | boolean;
};
export type T3CatalogModel = {
  id: string;
  label?: string;
  options?: T3CatalogOption[];
};
export type T3CatalogProvider = {
  id: string;
  driverKind?: string;
  name: string;
  enabled: boolean;
  models: T3CatalogModel[];
  omittedModels?: number;
  constraints?: string[];
};
export type T3ThreadProgress = {
  assignee: string;
  threadId: string;
  url?: string;
  status: string;
  activeRunId?: string | null;
  latestRunId?: string | null;
  modelSelection?: T3ModelSelection;
  runtimeMode?: string;
  pendingRequestCount: number;
  delegatedWaiting: boolean;
  queuedMessages: { runId?: string; text?: string; status?: string }[];
  recentRuns: { runId: string; status: string; startedAt?: string | null }[];
  recentActivity: { type: string; status?: string | null; summary: string }[];
  latestAssistantMessage?: string;
};
export type T3Project = { id: string; workspaceRoot: string; title?: string; defaultModelSelection?: T3ModelSelection };
export type OpenCodeModelSelection = { providerID: string; modelID: string; variant?: string };
export type OpenCodeModelRequest = { provider?: string; model?: string; thinkingLevel?: string };
export type OpenCodeModelEntry = { providerID: string; id: string; name?: string; variants?: string[] };
export type OpenCodeConnectorDetails = {
  /** User-configured loopback URL; omitted when auto-discovering via service.json. */
  configuredUrl?: string;
  /** Active resolved loopback URL. */
  activeUrl?: string;
  /** Whether a manual password override is saved. */
  hasPassword?: boolean;
  /** Reported OpenCode service version from GET /api/info. */
  version?: string;
  /** Default model reported by GET /api/model/default. */
  defaultModel?: OpenCodeModelSelection;
  /** Enabled chat models advertised by OpenCode. */
  models?: OpenCodeModelEntry[];
};
export type McpAccess = { botIds: string[]; allowNewBots: boolean };
export const HERDR_MACHINE_STATES = ["connecting", "connected", "needs_login", "unreachable"] as const;
export type HerdrMachineState = typeof HERDR_MACHINE_STATES[number];
export type HerdrAgentModelEntry = {
  /** Model ID passed to the agent's model flag (e.g. `gemini-4-neon`, `opus`, `gpt-5.3-codex`). */
  id: string;
  /** Human-friendly display label reported by the agent catalog. */
  label?: string;
  /** Supported thinking/reasoning levels for this model (`[]` = unsupported; omitted = inherit agent efforts). */
  efforts?: string[];
  /** Default thinking/reasoning level advertised for this model. */
  defaultEffort?: string;
};
export type HerdrConnectorDetails = {
  controlExisting: boolean;
  desktopAvailable?: boolean;
  agents: {
    id: string;
    name: string;
    models: string[];
    defaultModel?: string;
    efforts?: string[];
    defaultEffort?: string;
    modelCatalog?: HerdrAgentModelEntry[];
    supportsModel?: boolean;
    supportsThinkingLevel?: boolean;
    installed: boolean;
  }[];
  /** Present for remote Herdr machine executors (`herdr:<machine>`). Absent for the local Herdr executor. */
  machine?: string;
  machineId?: string;
  machineState?: HerdrMachineState;
  machineHost?: string;
  machineWhy?: string;
  keepsRunningAfterLogout?: boolean;
  defaultFolder?: string;
};
/** Executors are shared. Ordinary MCP tools require a per-Bot grant. */
export type ConnectorStatus = {
  id: string;
  name: string;
  transport: "mcp" | "acp" | "http";
  builtin: boolean;
  /** Has a user-owned definition that DeepBot can remove. */
  removable?: boolean;
  description: string;
  available: boolean;
  reason?: string;
  /** Tools scripts can call through code mode; absent for ACP. */
  tools?: number;
  /** Present when work can be dispatched to it. */
  dispatch?: DispatchCapabilities;
  t3?: {
    localPort?: string;
    runtimeMode: T3RuntimeMode;
    grantedMode?: T3RuntimeMode;
    approvalAvailable: boolean;
    approvalReason?: string;
    desktopLocal?: boolean;
    providers?: T3CatalogProvider[];
  };
  remoteT3?: { url: string; enabled: boolean; hasApprovalCredential: boolean };
  mcp?: McpAccess & { kind: "http" | "stdio"; enabled: boolean; hasCredential: boolean };
  /** The built-in local Herdr connector or a remote Herdr machine projected from herdr-core. */
  herdr?: HerdrConnectorDetails;
  /** The built-in local OpenCode desktop connector. */
  opencode?: OpenCodeConnectorDetails;
};
/** One agent a Bot may start in Herdr: `command args… [modelFlag model] [effortArgs]`, as configured in connectors.json. */
export type HerdrAgentProfile = {
  id: string;
  name?: string;
  command: string;
  args?: string[];
  modelFlag?: string;
  models?: string[];
  defaultModel?: string;
  effortFlag?: string;
  effortArgs?: string[];
  efforts?: string[];
  defaultEffort?: string;
  modelCatalog?: HerdrAgentModelEntry[];
};
export const CHAT_ACTIVITIES = ["processing", "thinking", "tool", "dispatch", "reply"] as const;
export type ChatActivity = typeof CHAT_ACTIVITIES[number];
/** What every chat view shows next to the waiting dots, desktop and phone alike. */
export const CHAT_ACTIVITY_LABELS: Record<ChatActivity, string> = {
  processing: "正在处理",
  thinking: "正在思考",
  tool: "正在使用工具",
  dispatch: "正在安排事项",
  reply: "正在组织回复",
};
export const CHAT_TOOL_STATES = ["running", "done", "failed"] as const;
/** One tool call of the current foreground run, in call order. Only the tool name and how it ended, never its arguments or output. */
export type ChatToolStep = { name: string; state: typeof CHAT_TOOL_STATES[number] };
/** Most recent tool calls a run publishes; earlier ones are counted in `ChatToolProgress.earlier`. */
export const CHAT_TOOL_STEP_LIMIT = 30;
export type ChatToolProgress = { steps: ChatToolStep[]; earlier?: number };
/** What a chat viewer shows below the messages while the owner's foreground run replies. */
export type ThreadRunState = { typing: boolean; chatActivity?: ChatActivity; chatTools?: ChatToolProgress };
export const PEER_SYNC_VERSION = 1;
export const REMOTE_THREAD_CACHE_LIMIT = 8;
export const REMOTE_THREAD_CACHE_TTL_MS = 5 * 60_000;
export function isSyncDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
/** Relay-only response. Local sidecar history retains the historical page event shape. */
export type HistoryUnchanged = { type: "message.history.loaded"; mode: "unchanged"; requestId: string; threadId: string; windowDigest: string;
  error?: string } & Partial<ThreadRunState>;

export type Snapshot = {
  modelConfigs: ModelConfig[];
  defaultModelConfigId: string;
  bots: Bot[];
  threads: Thread[];
  messages: Message[];
  works: Work[];
  assignments: Assignment[];
  attentions: Attention[];
  attentionPlaceholders?: ShareAttentionPlaceholder[];
  artifacts: Artifact[];
  rules: RouteRule[];
  routines: Routine[];
  memories: Memory[];
  settings: Settings;
  connectors: ConnectorStatus[];
  /** Auto-detected local CLI agents installed on this host (separate from API models). */
  localAgents?: LocalAgentStatus[];
  /** Shared skills discovered under `<dataDir>/skills`. */
  skills?: SkillEntry[];
  /** Shared skills folder path under the data root. */
  skillsFolder?: string;
  /** Independent named Bot teams whose members can collaborate bidirectionally. */
  teams?: BotTeam[];
  /** Folder every Bot shares, under the data root. */
  sharedFolder: string;
  typing: Record<string, boolean>;
  /** Present on new sidecars. A missing thread entry means the chat is idle. */
  chatActivity?: Record<string, ChatActivity>;
  /** Present on sidecars that publish tool progress. A missing thread entry means no tool ran in the current run. */
  chatTools?: Record<string, ChatToolProgress>;
  /** Present on paginated sidecars. Describes older archived messages per thread. */
  threadHistory?: Record<string, ThreadHistorySummary>;
  errors: Record<string, string>;
  /** Local host identity metadata for multi-machine display. */
  localHost?: { hostId: string; label: string; platform: string };
  /** Account and coordinator link summary (never carries tokens). */
  account?: AccountState;
  /** Discovered devices under the logged-in account. */
  hosts?: HostInfo[];
  /** Active or recent Bot migration jobs. */
  migrations?: MigrationJobView[];
  /** Local-only secret-free cloud ASR voice configuration summary (never carries API keys or syncs to peers). */
  voiceConfig?: VoiceConfigSummary;
};
export type Command =
  | ({
      botId: string;
      threadId: string;
      text: string;
      replyTo?: string;
      workId?: string;
    } & (
      | { type: "message.send" }
      | { type: "message.send-images"; images: ChatImageUpload[] }
      | { type: "message.send-files"; files: ChatFileUpload[]; images?: ChatImageUpload[] }
    ))
  | { type: "message.image"; messageId: string; imageId: string; delivery?: "data" | "file" }
  | { type: "panel.query"; botId: string; query: PanelQuery }
  | { type: "message.history.close"; threadId: string }
  | { type: "message.history"; threadId: string; beforeMessageId?: string; limit?: number; known?: { digest: string } }
  | { type: "message.open-file"; messageId: string; path: string }
  | { type: "message.reveal-file"; messageId: string; path: string }
  | { type: "attention.reply"; attentionId: string; value: string; answers?: RemoteAnswers }
  | { type: "work.cancel"; workId: string }
  | { type: "work.reassign"; workId: string; assignee: string; t3ProjectId?: string }
  | { type: "work.open-herdr"; workId: string }
  | { type: "preview.resolve"; ref: PreviewRef; delivery?: "file" | "data" }
  | { type: "preview.release"; readId: string }
  | { type: "file.inspect"; ref: PreviewRef }
  | { type: "file.download"; ref: PreviewRef; destinationPath: string }
  | { type: "file.download.cancel"; downloadId: string }
  | { type: "artifact.preview"; artifactId: string }
  | { type: "artifact.open"; artifactId: string }
  | {
      type: "bot.upsert";
      bot: Omit<
        Partial<Bot>,
        "agentConfig" | "thinkingLevel" | "approvalPolicy" | "avatarStyle" | "avatarExpression" | "avatarMaterial" | "avatarView" | "avatarImage"
      > & {
        id: string;
        name: string;
        avatarStyle?: string | null;
        avatarExpression?: string | null;
        avatarMaterial?: string | null;
        avatarView?: string | null;
        avatarImage?: string | null;
        agentConfig?: BotAgentConfig | null;
        thinkingLevel?: ExecutorSettings["thinkingLevel"] | null;
        approvalPolicy?: BotApprovalPolicy | null;
      };
    }
  | { type: "bot.approval-policy.set"; botId: string; policy: BotApprovalPolicy | null }
  | { type: "bot.read"; botId: string; readAt?: number; markedUnread?: boolean; seenDoneWorkIds?: string[] }
  | { type: "bot.delete"; botId: string }
  | { type: "team.upsert"; team: { id?: string; name: string; memberBotIds: string[] } }
  | { type: "team.delete"; teamId: string }
  | { type: "skill.refresh" }
  | { type: "skill.import"; sourcePath: string; conflict?: SkillConflictStrategy; botIds?: string[]; allowNewBots?: boolean }
  | { type: "skill.delete"; skillId: string }
  | { type: "skill.access.update"; skillId: string; botIds: string[]; allowNewBots: boolean }
  | { type: "bot.skill.set"; botId: string; skillId: string; enabled: boolean }
  | { type: "agent.refresh"; agentId?: LocalAgentId }
  | { type: "agent.test"; agentId: LocalAgentId; model?: string }
  | { type: "model.upsert"; config: ModelDraft; apiKey?: string }
  | { type: "model.add-many"; config: Omit<ModelConfig, "hasApiKey" | "name" | "model">; models: string[]; apiKey?: string }
  | { type: "model.list" | "model.test"; config: ModelDraft; apiKey?: string }
  | { type: "model.default"; modelConfigId: string }
  | { type: "model.delete"; modelConfigId: string }
  /** Attach executors running on this computer without asking for an address or credential; all of them when no id is given. */
  | { type: "connector.local.connect"; connectorId?: string }
  /** A T3 Code pairing link, for this computer or another one. */
  | { type: "connector.t3.link"; link: string }
  | { type: "connector.t3.save"; connectorId: string; name?: string; runtimeMode?: T3RuntimeMode }
  | { type: "connector.t3.connect"; connectorId: string; enabled: boolean }
  | { type: "connector.t3.projects"; connectorId: string }
  | { type: "connector.herdr.refresh" }
  | { type: "connector.mcp.save"; connectorId?: string; name: string; url?: string; token?: string; access: McpAccess }
  | { type: "connector.mcp.connect"; connectorId: string; enabled: boolean }
  | { type: "connector.delete"; connectorId: string; kind: "mcp" | "executor" }
  | { type: "settings.update"; settings: Partial<Settings> }
  | { type: "rule.upsert"; rule: RouteRule }
  | { type: "rule.delete"; botId: string; ruleId: string }
  | { type: "routine.upsert"; routine: Routine; updateOnly?: boolean }
  | { type: "routine.delete"; botId: string; routineId: string }
  | { type: "memory.upsert"; memory: Memory }
  | { type: "memory.delete"; memoryId: string }
  | { type: "account.login"; coordinatorUrl: string; email: string; password: string; inviteCode?: string; deviceLabel?: string }
  | { type: "account.logout" }
  | { type: "host.rename"; hostId?: string; label: string }
  | { type: "host.revoke"; hostId: string }
  | { type: "share.create"; botId: string }
  | { type: "share.inspect"; link: string }
  | { type: "share.redeem"; link: string }
  | { type: "share.revoke"; grantId: string }
  | { type: "share.list"; botId?: string }
  | { type: "bot.promote"; botId: string }
  | { type: "bot.migrate"; botId: string; targetHostId: string }
  | { type: "bot.migrate.cancel"; migrationId: string }
  | { type: "bot.reverify"; botId?: string }
  | { type: "voice.config.save"; config: VoiceConfigDraft }
  | { type: "voice.config.test"; config: VoiceConfigDraft }
  | { type: "voice.transcribe"; wavBase64: string; durationMs: number }
  | { type: "update.check" }
  | { type: "update.install" }
  | { type: "update.restart" }
  | { type: "sync"; threadId?: string; afterSeq?: number };
export type HostMessage = Command & { requestId: string };
export const UPDATE_PHASES = ["idle", "checking", "latest", "available", "downloading", "installing", "installed", "restarting", "error"] as const;
/** Progress of a manual update from GitHub Releases. Lives in the sidecar's memory and is never part of a snapshot. */
export type UpdateState = {
  phase: (typeof UPDATE_PHASES)[number];
  /** Missing when DeepBot runs from source, which cannot update itself. */
  currentVersion?: string;
  latestVersion?: string;
  /** `install`: DeepBot installs the package. `download`: the user opens `downloadUrl` and installs it. */
  method?: "install" | "download";
  downloadUrl?: string;
  notesUrl?: string;
  bytes?: number;
  received?: number;
  message?: string;
};
export type HerdrBridgeState = {
  /** Loopback HTTP base URL (e.g. http://127.0.0.1:41234). Lives in sidecar memory only. */
  url: string;
  /** Per-process random auth token required on all bridge HTTP/WS calls. */
  token: string;
};
export type EventPayload =
  | { type: "update.state"; update: UpdateState }
  | { type: "herdr.bridge"; bridge: HerdrBridgeState }
  | ({ type: "model.result"; requestId: string } & ModelResult)
  | { type: "voice.result"; requestId: string; ok: boolean; message: string }
  | { type: "voice.transcribed"; requestId: string; ok: boolean; text?: string; message?: string }
  | { type: "local-agent.result"; requestId: string; agentId: LocalAgentId; ok: boolean; message: string; models?: string[] }
  | { type: "connector.t3.project-list"; requestId: string; projects: T3Project[] }
  | { type: "preview.progress"; requestId: string; received: number; total: number }
  | { type: "preview.ready"; requestId: string; file: ViewedFile }
  | { type: "preview.invalidated"; requestId: string; message: string }
  | { type: "file.inspected"; requestId: string; info: FileInspectResult }
  | { type: "file.download.progress"; requestId: string; received: number; total: number }
  | { type: "file.downloaded"; requestId: string; path: string; name: string; bytes: number; entryType: "file" | "directory" }
  | { type: "artifact.previewed"; requestId: string; file: FilePreview }
  | { type: "message.image.loaded"; requestId: string; file: Extract<FilePreview, { kind: "image" }> }
  | { type: "panel.result"; requestId: string; panel: PanelResult }
  | { type: "share.created"; requestId: string; botId: string; link: string; expiresAt: number }
  | { type: "share.inspected"; requestId: string; preview: ShareInvitePreview }
  | { type: "share.redeemed"; requestId: string; grant: ShareGrant; botId: string; existing: boolean }
  | { type: "share.revoked"; requestId?: string; grant: ShareGrant; botId: string; threadId: string; message?: string }
  | { type: "share.listed"; requestId: string; owned: ShareGrant[]; received: ShareGrant[] }
  | {
      type: "message.history.loaded";
      requestId: string;
      threadId: string;
      messages: Message[];
      hasMore: boolean;
      nextCursor?: string;
      attentions?: Attention[];
      attentionPlaceholders?: ShareAttentionPlaceholder[];
      /** Latest page only, on owners that publish reply progress: the thread's run state at the page's `seq`. */
      typing?: boolean;
      chatActivity?: ChatActivity;
      chatTools?: ChatToolProgress;
    }
  | { type: "ready"; version: 2; storage: string }
  | { type: "snapshot"; snapshot: Snapshot }
  | {
      type: "thread.delta";
      threadId: string;
      messages: Message[];
      typing: boolean;
      chatActivity?: ChatActivity;
      /** Present on owners that publish tool progress while the run has called a tool. */
      chatTools?: ChatToolProgress;
      error?: string;
      threadHistory?: ThreadHistorySummary;
      attentions?: Attention[];
      attentionPlaceholders?: ShareAttentionPlaceholder[];
      runningWorkCount?: number;
      /** The owner's `Bot.lastReplyAt` for this thread after the commit. Older owners omit it. */
      lastReplyAt?: number;
      /** The owner's `Bot.unreadCount` for this thread after the commit. Older owners omit it. */
      unreadCount?: number;
    }
  | { type: "work.updated"; work: Work }
  | { type: "attention.opened"; attention: Attention }
  | { type: "attention.resolved"; attentionId: string }
  | { type: "ack"; requestId: string }
  | { type: "error"; requestId?: string; message: string; code?: string; deviceNames?: string[] }
  | { type: "fatal"; message: string };
export type AgentMessage = EventPayload & { seq: number };
