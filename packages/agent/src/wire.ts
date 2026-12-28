import type {
  AccountPersonId, AccountState, Action, AgentMessage, ApprovalAuditActor, ApprovalAuditOutcome, ApprovalAuditRecord, ApprovalExecutorMeta, ApprovalRiskAssessment, Artifact, Assignment, Attention, AttentionAnswerSource, Bot, BotAgentConfig, BotApprovalPolicy, BotCollaborationMeta, BotPreview, BotTeam, Brief, BriefArtifact, BriefDispatch, Command, ConnectorStatus, DoneWorkRef,
  EventPayload, ExecutorSettings, FileInspectResult, FilePreview, HerdrBridgeState, HostInfo, HostMessage, HostedMessageImage, LocalAgentStatus, Memory, Message, MigrationJobView, ModelConfig,
  Permissions, PersonId, RemoteQuestion, RemoteRequest, RouteRule, Routine, RoutineSettlement, RoutineTrigger, Settings, ShareGrant, SkillEntry, Snapshot, T3CatalogModel, T3CatalogOption, T3CatalogProvider, T3ModelOption, T3ModelRequest, T3ModelSelection, OpenCodeConnectorDetails, OpenCodeModelEntry, OpenCodeModelRequest, OpenCodeModelSelection, Thread, UpdateState, LocalVoiceDraft, LocalVoiceSummary, VoiceConfigDraft, VoiceConfigSummary, VoiceProviderDraft, VoiceProviderSummary, Work,
} from "./protocol.ts";
import {
  APPROVAL_CATEGORIES, APPROVAL_EXECUTOR_KINDS, APPROVAL_RISK_LEVELS, BLOUB_EXPRESSIONS, BLOUB_MATERIALS, BLOUB_VIEWS, BOT_APPROVAL_MODES, HERDR_MACHINE_STATES, PANEL_TOPICS, BOT_COLLABORATION_VIAS, BOT_OWNERSHIP_STATUSES, BOT_PLACEMENTS, CHAT_ACTIVITIES, CHAT_TOOL_STATES, DESKTOP_VOICE_PROVIDERS, LOCAL_AGENT_IDS, MESSAGE_WORK_ROLES, MIGRATION_JOB_STATES, MODEL_INPUT_MODES, RECENT_DONE_WORK_LIMIT, SKILL_CONFLICT_STRATEGIES, SKILL_HEALTHS, UPDATE_PHASES, VOICE_LANGUAGES, VOICE_PROVIDERS,
} from "./protocol.ts";
import { validFileInspectResult } from "./preview.ts";
import { arrayOf, boolean, hasKey, isRecord, nullable, number, oneOf, recordOf, shape, string, type Guard } from "./wire-values.ts";

const strings = arrayOf(string);
const shareVersion = (v: unknown): v is 1 => v === 1;
const panelVersion = (v: unknown): v is 1 | 2 => v === 1 || v === 2;
const routineVersion = (v: unknown): v is 2 => v === 2;
const literalTrue = (v: unknown): v is true => v === true;
const accountPerson = (v: unknown): v is AccountPersonId => string(v) && v.startsWith("acct:") && v.length > 5;
const person = (v: unknown): v is PersonId => v === "me" || accountPerson(v);
const shareCard = shape(
  { botId: string, name: string, shape: string, color: string, ownerName: string, hostLabel: string },
  { avatarExpression: oneOf(...BLOUB_EXPRESSIONS), avatarMaterial: oneOf(...BLOUB_MATERIALS), avatarView: oneOf(...BLOUB_VIEWS) },
);
const shareGrant: Guard<ShareGrant> = shape({ grantId: string, ownerAccountId: string, guestAccountId: string, ownerName: string,
  guestName: string, botId: string, botName: string, scope: oneOf("chat"), createdAt: number },
{ revokedAt: number, revokedBy: oneOf("owner", "guest", "bot_deleted") });
const attentionKind = oneOf("decision", "approval", "external", "rule");
const attentionState = oneOf("open", "resolved");
const attentionPlaceholders = arrayOf(shape({ id: string, kind: attentionKind, state: attentionState, requestedByName: string },
  { resolution: oneOf("confirmed", "rejected") }));
export const panelQuery = shape({ watch: string, topic: oneOf(...PANEL_TOPICS) },
  { item: string, after: string, next: boolean, close: boolean });
export const panelResult = shape({ version: string }, { reset: boolean, more: boolean, moreRoutines: boolean, workDone: boolean, image: string,
  rows: arrayOf(shape({ id: string, kind: oneOf("work", "memory", "artifact", "routine"), title: string }, { state: string, revision: number })),
  files: arrayOf(shape({ artifactId: string, name: string, hasFile: boolean })), remove: strings, order: strings, sections: arrayOf(shape({ title: string, rows: strings })) });
const artRef = shape({ kind: oneOf("artifact"), artifactId: string });
const imgRef = shape({ kind: oneOf("chatImage"), messageId: string, imageId: string });
const linkRef = shape({ kind: oneOf("messageLink"), messageId: string, linkKey: string });
const parentRef: Guard<import("./protocol.ts").PreviewParentSource> = (v): v is import("./protocol.ts").PreviewParentSource => artRef(v) || linkRef(v);
const msgImgRef = shape({ kind: oneOf("messageImage"), messageId: string, imageKey: string });
const mdImgRef = shape({ kind: oneOf("markdownImage"), parent: parentRef, imageKey: string });
export const previewRef = shape({ ownerHostId: string, botId: string, ownerEpoch: number,
  source: (v): v is import("./protocol.ts").PreviewSource => parentRef(v) || imgRef(v) || msgImgRef(v) || mdImgRef(v) },
  { videoProfile: oneOf("linux"), mode: oneOf("preview", "download") });
const viewedFile = shape({ content: string, meta: shape({ kind: oneOf("image", "video", "text", "file", "archive"), name: string, mime: string,
  originalBytes: number, bytes: number, version: string, truncated: boolean }, { scaled: boolean }) });
export const fileInspectResult: Guard<FileInspectResult> = validFileInspectResult;
const mode = oneOf("approval-required", "auto-accept-edits", "auto", "full-access");
const t3ModelOption: Guard<T3ModelOption> = shape({
  id: string,
  value: (value): value is string | boolean => string(value) || boolean(value),
});
const t3ModelSelection: Guard<T3ModelSelection> = shape(
  { instanceId: string, model: string },
  { options: arrayOf(t3ModelOption) },
);
const t3ModelRequest: Guard<T3ModelRequest> = shape(
  {},
  { provider: string, model: string, thinkingLevel: string, options: arrayOf(t3ModelOption) },
);
const t3CatalogOption: Guard<T3CatalogOption> = shape(
  {
    id: string,
    values: arrayOf((value): value is string | boolean => string(value) || boolean(value)),
  },
  { default: (value): value is string | boolean => string(value) || boolean(value) },
);
const t3CatalogModel: Guard<T3CatalogModel> = shape(
  { id: string },
  { label: string, options: arrayOf(t3CatalogOption) },
);
const t3CatalogProvider: Guard<T3CatalogProvider> = shape(
  { id: string, name: string, enabled: boolean, models: arrayOf(t3CatalogModel) },
  { driverKind: string, omittedModels: number, constraints: strings },
);
const opencodeModelSelection: Guard<OpenCodeModelSelection> = shape(
  { providerID: string, modelID: string },
  { variant: string },
);
const opencodeModelRequest: Guard<OpenCodeModelRequest> = shape(
  {},
  { provider: string, model: string, thinkingLevel: string },
);
const opencodeModelEntry: Guard<OpenCodeModelEntry> = shape(
  { providerID: string, id: string },
  { name: string, variants: strings },
);
const opencodeConnectorDetails: Guard<OpenCodeConnectorDetails> = shape(
  {},
  {
    configuredUrl: string,
    activeUrl: string,
    hasPassword: boolean,
    version: string,
    defaultModel: opencodeModelSelection,
    models: arrayOf(opencodeModelEntry),
  },
);
const permissions: Guard<Permissions> = shape(
  { files: boolean, browser: boolean, confirmPublish: boolean, deleteFiles: boolean },
  { herdrBotApproval: boolean },
);
const thinkingLevel = oneOf("off", "minimal", "low", "medium", "high", "xhigh", "max");
const localAgentId = oneOf(...LOCAL_AGENT_IDS);
const botAgentConfig: Guard<BotAgentConfig> = shape({ agentId: localAgentId }, { model: string });
const localAgentStatus: Guard<LocalAgentStatus> = shape(
  { id: localAgentId, name: string, command: string, description: string, supported: boolean, installed: boolean, models: strings },
  { commandPath: string, reason: string, modelsUpdatedAt: number, catalogDegraded: boolean, unavailableModels: strings },
);
const skillHealth = oneOf(...SKILL_HEALTHS);
const skillConflictStrategy = oneOf(...SKILL_CONFLICT_STRATEGIES);
const skillEntry: Guard<SkillEntry> = shape(
  { id: string, name: string, description: string, health: skillHealth, fileCount: number, totalBytes: number, updatedAt: number },
  { reason: string },
);
const approvalExecutorKind = oneOf(...APPROVAL_EXECUTOR_KINDS);
const approvalRiskLevel = oneOf(...APPROVAL_RISK_LEVELS);
const approvalCategory = oneOf(...APPROVAL_CATEGORIES);
export const approvalExecutorMeta: Guard<ApprovalExecutorMeta> = shape(
  { kind: approvalExecutorKind, assignee: string, label: string },
  { machine: string, terminal: string, where: string, agent: string },
);
export const approvalRiskAssessment: Guard<ApprovalRiskAssessment> = shape({
  level: approvalRiskLevel,
  category: approvalCategory,
  parseConfidence: oneOf("structured", "high", "low"),
  reasons: strings,
  hardBlocked: boolean,
});
export const botApprovalPolicy: Guard<BotApprovalPolicy> = shape(
  { mode: oneOf(...BOT_APPROVAL_MODES) },
  {
    allowCategories: shape({ readInspect: boolean, testLintBuild: boolean, workspaceEdit: boolean }),
    customAllowCommandPrefixes: strings,
    allowHerdrAutoApprove: boolean,
    llmAssistLowRisk: boolean,
    maxAutoApprovalsPerWork: number,
    updatedAt: number,
  },
);
const approvalAuditActor: Guard<ApprovalAuditActor> = (value): value is ApprovalAuditActor =>
  shape({ kind: oneOf("owner_card", "owner_chat") }, { hostId: string })(value) ||
  shape({ kind: oneOf("owner_executor"), executor: approvalExecutorKind })(value) ||
  shape({ kind: oneOf("bot_policy"), ruleId: string })(value) ||
  shape({ kind: oneOf("bot_llm_assist"), ruleId: string, rationale: string })(value) ||
  shape({ kind: oneOf("system_guard"), reason: string })(value);
const approvalAuditOutcome: Guard<ApprovalAuditOutcome> = oneOf(
  "approved",
  "rejected",
  "escalated_to_human",
  "hard_denied",
  "external_resolved",
  "stale_aborted",
  "delivery_failed",
);
const executor: Guard<ExecutorSettings> = shape({
  thinkingLevel,
  contextWindow: number, images: boolean, projectInstructions: boolean,
});
const settingFields = {
  permissions, executor, connectedFolders: strings, debounceMs: number, foregroundMaxTurns: number, maxConcurrent: number,
};
const settingExtras = { defaultSkillIds: strings };
const settings: Guard<Settings> = shape(settingFields, settingExtras);
const modelFields = { name: string, provider: string, model: string, api: string, baseUrl: string, apiKeyEnv: string, useCodexAuth: boolean };
const modelExtras = { inputMode: oneOf(...MODEL_INPUT_MODES) };
const modelConfig: Guard<ModelConfig> = shape({ id: string, ...modelFields, hasApiKey: boolean }, modelExtras);
const botFields = { threadId: string, shape: string, color: string, instructions: string, modelConfigId: string, folders: strings, workspace: string };
export const doneWorkCount: Guard<number> = (v): v is number => number(v) && Number.isSafeInteger(v) && v >= 0;
export const unreadCount: Guard<number> = doneWorkCount;
export const nonNegativeTime: Guard<number> = (v): v is number => number(v) && v >= 0;
const doneWorkRefs = arrayOf(shape({ id: string, at: number }));
export const recentDoneWorkIds: Guard<DoneWorkRef[]> = (v): v is DoneWorkRef[] =>
  Array.isArray(v) && v.length <= RECENT_DONE_WORK_LIMIT && doneWorkRefs(v);
export const botPreview: Guard<BotPreview> = shape({ text: string, time: number });
const botExtras = {
  avatarStyle: string,
  avatarExpression: oneOf(...BLOUB_EXPRESSIONS),
  avatarMaterial: oneOf(...BLOUB_MATERIALS),
  avatarView: oneOf(...BLOUB_VIEWS),
  avatarImage: string,
  agentConfig: botAgentConfig,
  thinkingLevel,
  pinned: boolean,
  pinnedAt: number,
  hidden: boolean,
  createdAt: number,
  lastReplyAt: number,
  readAt: nonNegativeTime,
  markedUnread: boolean,
  unreadCount,
  seenDoneWorkIds: strings,
  preview: botPreview,
  maxConcurrent: number,
  supervisor: boolean,
  memberBotIds: strings,
  homeHostId: string,
  ownerEpoch: number,
  placement: oneOf(...BOT_PLACEMENTS),
  migratable: boolean, runningWorkCount: number, doneWorkCount, recentDoneWorkIds,
  ownershipStatus: oneOf(...BOT_OWNERSHIP_STATUSES),
  detachedFolders: strings,
  skillIds: strings,
  approvalPolicy: botApprovalPolicy,
};
const ownerShare = shape({ role: oneOf("owner"), guests: number });
const guestShare = shape({ role: oneOf("guest"), grantId: string, ownerAccountId: string, ownerName: string, hostLabel: string });
const share: Guard<NonNullable<Bot["share"]>> = (v): v is NonNullable<Bot["share"]> => ownerShare(v) || guestShare(v);
const bot: Guard<Bot> = shape({ id: string, name: string, ...botFields }, { ...botExtras, share });
const botTeam: Guard<BotTeam> = shape({
  id: string,
  name: string,
  memberBotIds: strings,
  createdAt: number,
  updatedAt: number,
});
const botCollaborationMeta: Guard<BotCollaborationMeta> = shape(
  {
    fromBotId: string,
    fromBotName: string,
    toBotId: string,
    toBotName: string,
    via: oneOf(...BOT_COLLABORATION_VIAS),
    hop: number,
  },
  { teamId: string, teamName: string },
);
const localHost = shape({ hostId: string, label: string, platform: string });
const accountState: Guard<AccountState> = shape(
  { loggedIn: boolean, connected: boolean },
  { coordinatorUrl: string, email: string, accountId: string, reconnecting: boolean, lastError: string, shareVersion },
);
const hostInfo: Guard<HostInfo> = shape({
  hostId: string,
  label: string,
  platform: string,
  online: boolean,
  transport: oneOf("local", "relay"),
  lastSeenAt: number,
  self: boolean,
  botCount: number,
}, { snapshotPending: boolean, shareVersion, panelVersion, routineVersion });
const migrationJob: Guard<MigrationJobView> = shape({
  migrationId: string,
  botId: string,
  botName: string,
  fromHostId: string,
  toHostId: string,
  state: oneOf(...MIGRATION_JOB_STATES),
  updatedAt: number,
}, { progressBytes: number, totalBytes: number, error: string });
const thread: Guard<Thread> = shape({
  id: string, kind: oneOf("dm"), members: arrayOf(shape({ kind: oneOf("person", "bot"), id: string })), conversationId: string,
});
const chatImage = shape({ id: string, name: string, mimeType: oneOf("image/png", "image/jpeg", "image/webp") });
const hostedMessageImage: Guard<HostedMessageImage> = shape({
  id: string,
  name: string,
  mimeType: oneOf("image/png", "image/jpeg", "image/webp"),
  source: oneOf("roots", "turn"),
});
const chatFile = shape({ id: string, name: string, size: number });
const personAuthor = shape({ kind: oneOf("person"), id: person }, { name: string });
const otherAuthor = shape({ kind: oneOf("bot", "system"), id: string });
const messageAuthor: Guard<Message["author"]> = (v): v is Message["author"] => personAuthor(v) || otherAuthor(v);
const message: Guard<Message> = shape({
  id: string, threadId: string, author: messageAuthor,
  kind: oneOf("text", "ask", "result", "notice", "work"), text: string, createdAt: number, requestId: string,
}, { replyTo: string, replyText: string, workId: string, workTitle: string, workRole: oneOf(...MESSAGE_WORK_ROLES), attentionId: string, attentionReplyTo: string, reactions: strings, images: arrayOf(chatImage), hostedImages: recordOf(hostedMessageImage), files: arrayOf(chatFile), collaboration: botCollaborationMeta });
const work: Guard<Work> = shape({
  id: string, ownerBotId: string, threadId: string, title: string, goal: string, criteria: strings, scope: string,
  state: oneOf("open", "ended"), phase: oneOf("queued", "running", "waiting", "review", "done", "failed", "cancelled"),
  revision: number, artifactIds: strings, progress: string, createdAt: number, updatedAt: number, reviewAttempts: number,
  sourceMessageIds: strings, cwd: string,
}, { outcome: oneOf("done", "failed", "cancelled"), parentWorkId: string, assignmentId: string, botApprovals: strings, t3RequireApproval: boolean,
  t3Project: shape({ assignee: string, id: string }), t3Model: shape({ assignee: string, selection: t3ModelSelection }), opencodeRequireApproval: boolean, opencodeModel: shape({ assignee: string, selection: opencodeModelSelection }), herdrLaunch: shape({ assignee: string }, { agent: string, model: string, thinkingLevel: string, space: string, spaceName: string, worktree: boolean, extraDirs: strings }), context: string,
  requestedBy: person, requestedByName: string, guestTouched: literalTrue, attachmentMessageIds: strings });
const briefArtifact: Guard<BriefArtifact> = shape(
  { name: string },
  { path: string, url: string, text: string },
);
const briefDispatch: Guard<BriefDispatch> = (value): value is BriefDispatch =>
  shape({ kind: oneOf("new") }, { scope: string, context: string })(value) ||
  shape({ kind: oneOf("reopen"), goal: string }, { artifacts: arrayOf(briefArtifact) })(value) ||
  shape({ kind: oneOf("handoff") }, { scope: string, context: string, artifacts: arrayOf(briefArtifact) })(value);
const brief: Guard<Brief> = shape({
  workId: string, botId: string, botName: string, threadId: string, goal: string, criteria: strings, scope: string,
  cwd: string, instructions: string, model: string, provider: string, permissions, connectedFolders: strings, context: string,
}, { modelConfigId: string, agentConfig: botAgentConfig, thinkingLevel, t3RequireApproval: boolean, t3ProjectId: string, t3ModelSelection, t3ModelRequest, opencodeRequireApproval: boolean, opencodeModelSelection, opencodeModelRequest, herdrAgent: string, herdrModel: string, herdrThinkingLevel: string, herdrSpace: string, herdrWorktree: boolean, herdrExtraDirs: strings, filePaths: strings, dispatch: briefDispatch });
const assignment: Guard<Assignment> = shape({
  id: string, workId: string, assignee: string, brief, state: oneOf("pending", "running", "ended"),
  attempt: number, inputIds: strings, createdAt: number,
}, {
  outcome: oneOf("completed", "failed", "cancelled", "interrupted"),
  sessionRef: shape({ assignee: string, id: string }, { url: string, conversationId: string, remoteCwd: string }),
  taskId: string, cursor: string,
});
const artifact: Guard<Artifact> = shape({ id: string, workId: string, name: string, createdAt: number },
  { assignmentId: string, fromReport: boolean, path: string, url: string, hash: string, text: string });
const action: Guard<Action> = shape({ kind: oneOf("files", "browser", "publish", "delete", "command"), description: string },
  { path: string, content: string, destination: string });
export const approvalAuditRecord: Guard<ApprovalAuditRecord> = shape(
  {
    id: string,
    botId: string,
    workId: string,
    assignmentId: string,
    reportId: string,
    executor: approvalExecutorMeta,
    action,
    risk: approvalRiskAssessment,
    decision: oneOf("approve", "reject", "escalate", "deny"),
    outcome: approvalAuditOutcome,
    actor: approvalAuditActor,
    createdAt: number,
  },
  {
    attentionId: string,
    deliveryMeta: shape({}, { keys: strings, commandId: string, terminal: string, error: string }),
    settledAt: number,
  },
);
const question: Guard<RemoteQuestion> = shape({
  id: string, question: string, options: arrayOf(shape({ label: string, value: string }, { description: string })),
}, { multiSelect: boolean, allowCustomAnswer: boolean, required: boolean, initialAnswer: string });
const questions = shape({ kind: oneOf("question"), questions: arrayOf(question) }, { executor: approvalExecutorMeta });
const approval = shape(
  { kind: oneOf("approval"), options: arrayOf(oneOf("批准", "拒绝")) },
  { executor: approvalExecutorMeta, risk: approvalRiskAssessment, screenExcerpt: string, singleShotOnly: literalTrue },
);
const external = shape({ kind: oneOf("external") }, { executor: approvalExecutorMeta, reason: string });
export const remoteRequest: Guard<RemoteRequest> = (value): value is RemoteRequest =>
  questions(value) || approval(value) || external(value);
const rule: Guard<RouteRule> = shape({
  id: string, botId: string, name: string, match: shape({}, { keywords: strings, directory: string, category: string }),
  assignee: string, askFirst: boolean, enabled: boolean, confirmed: boolean,
}, { sourceMessageId: string, herdrAgent: string, herdrModel: string, herdrThinkingLevel: string, herdrSpace: string, herdrWorktree: boolean });
export const answeredVia: Guard<AttentionAnswerSource> = (value): value is AttentionAnswerSource =>
  shape({ kind: oneOf("bot"), messageIds: strings })(value) ||
  shape({ kind: oneOf("bot_policy"), ruleId: string, riskLevel: approvalRiskLevel })(value) ||
  shape({ kind: oneOf("person"), id: accountPerson }, { messageIds: strings })(value) ||
  shape({ kind: oneOf("card", "chat", "t3", "herdr", "opencode") })(value);
const attention: Guard<Attention> = shape({
  id: string, botId: string, threadId: string, kind: attentionKind,
  question: string, options: strings, state: attentionState, createdAt: number,
}, { workId: string, assignmentId: string, value: string, action, rule, routineDeletion: shape({ id: string, name: string, prompt: string }),
  herdrSpaceClose: shape({ spaceId: string, name: string, paneCount: number, activeCount: number }, { folder: string, extraDirs: strings }),
  externalUrl: string, remoteRequest, replyPending: boolean, answeredVia, requestedBy: person, requestedByName: string, viewerMayAnswer: literalTrue });
const scheduleTrigger = shape({ kind: oneOf("schedule"), nextRunAt: number }, { intervalMs: number });
const workDoneTrigger = shape({ kind: oneOf("work_done"), workId: string });
const routineTrigger: Guard<RoutineTrigger> = (v): v is RoutineTrigger =>
  scheduleTrigger(v) || workDoneTrigger(v);
const routineSettlement: Guard<RoutineSettlement> = shape({
  reason: oneOf("triggered", "work_failed", "work_cancelled", "work_missing"),
  at: number,
});
const routine: Guard<Routine> = shape(
  { id: string, botId: string, name: string, prompt: string, enabled: boolean, trigger: routineTrigger },
  { lastRunAt: number, settlement: routineSettlement },
);
const memory: Guard<Memory> = shape({ id: string, botId: string, text: string, sourceMessageIds: strings, revision: number });
const mcpAccessFields = { botIds: strings, allowNewBots: boolean };
const connector: Guard<ConnectorStatus> = shape({
  id: string, name: string, transport: oneOf("mcp", "acp", "http"), builtin: boolean, description: string, available: boolean,
}, {
  reason: string, tools: number, removable: boolean,
  dispatch: shape({ steer: boolean, cancel: boolean, reattach: boolean, permissionRelay: boolean, stream: boolean }),
  t3: shape({ runtimeMode: mode, approvalAvailable: boolean }, { localPort: string, grantedMode: mode, approvalReason: string, desktopLocal: boolean, providers: arrayOf(t3CatalogProvider) }),
  remoteT3: shape({ url: string, enabled: boolean, hasApprovalCredential: boolean }),
  mcp: shape({ ...mcpAccessFields, kind: oneOf("http", "stdio"), enabled: boolean, hasCredential: boolean }),
  herdr: shape({ controlExisting: boolean,
    agents: arrayOf(shape({ id: string, name: string, models: strings, installed: boolean }, {
      defaultModel: string,
      efforts: strings,
      defaultEffort: string,
      modelCatalog: arrayOf(shape({ id: string }, { label: string, efforts: strings, defaultEffort: string })),
      supportsModel: boolean,
      supportsThinkingLevel: boolean,
    })) },
  {
    desktopAvailable: boolean,
    machine: string,
    machineId: string,
    machineState: oneOf(...HERDR_MACHINE_STATES),
    machineHost: string,
    machineWhy: string,
    keepsRunningAfterLogout: boolean,
    defaultFolder: string,
  }),
  opencode: opencodeConnectorDetails,
});
const chatActivity = oneOf(...CHAT_ACTIVITIES);
const chatTools = shape({ steps: arrayOf(shape({ name: string, state: oneOf(...CHAT_TOOL_STATES) })) }, { earlier: number });
const threadHistorySummary = shape({ hasMore: boolean, archivedCount: number }, { oldestMessageId: string });
const voiceProviderOrEmpty = oneOf(...DESKTOP_VOICE_PROVIDERS, "");
const voiceLanguage = oneOf(...VOICE_LANGUAGES);
const voiceProviderSummary: Guard<VoiceProviderSummary> = shape({ model: string, endpoint: string, hasApiKey: boolean });
const localVoiceSummary: Guard<LocalVoiceSummary> = shape({ modelPath: string });
const voiceConfigSummary: Guard<VoiceConfigSummary> = shape(
  {
    provider: voiceProviderOrEmpty,
    language: voiceLanguage,
    providers: shape({ xiaomi: voiceProviderSummary, aliyun: voiceProviderSummary, deepseek: voiceProviderSummary }),
  },
  { local: localVoiceSummary },
);
const voiceProviderDraft: Guard<VoiceProviderDraft> = shape({}, { apiKey: string, model: string, endpoint: string });
const localVoiceDraft: Guard<LocalVoiceDraft> = shape({}, { modelPath: string });
const voiceConfigDraft: Guard<VoiceConfigDraft> = shape(
  { provider: voiceProviderOrEmpty },
  {
    language: voiceLanguage,
    providers: shape({}, { xiaomi: voiceProviderDraft, aliyun: voiceProviderDraft, deepseek: voiceProviderDraft }),
    local: localVoiceDraft,
  },
);
const snapshot: Guard<Snapshot> = shape({
  modelConfigs: arrayOf(modelConfig), defaultModelConfigId: string, bots: arrayOf(bot), threads: arrayOf(thread),
  messages: arrayOf(message), works: arrayOf(work), assignments: arrayOf(assignment), attentions: arrayOf(attention),
  artifacts: arrayOf(artifact), rules: arrayOf(rule), routines: arrayOf(routine), memories: arrayOf(memory),
  settings, connectors: arrayOf(connector), sharedFolder: string, typing: recordOf(boolean), errors: recordOf(string),
}, {
  localAgents: arrayOf(localAgentStatus),
  skills: arrayOf(skillEntry),
  skillsFolder: string,
  teams: arrayOf(botTeam),
  chatActivity: recordOf(chatActivity),
  chatTools: recordOf(chatTools),
  threadHistory: recordOf(threadHistorySummary),
  localHost,
  account: accountState,
  hosts: arrayOf(hostInfo),
  migrations: arrayOf(migrationJob),
  attentionPlaceholders,
  voiceConfig: voiceConfigSummary,
});
const textPreview = shape({ kind: oneOf("text"), text: string, truncated: boolean });
const imagePreview = shape({ kind: oneOf("image"), image: string });
const file: Guard<FilePreview> = (value): value is FilePreview => textPreview(value) || imagePreview(value);

type TaggedFields<Message extends { type: string }> = {
  [Type in Message["type"]]: Guard<Message extends infer Variant
    ? Variant extends { type: string }
      ? Type extends Variant["type"] ? Omit<Variant, "type"> : never
      : never
    : never>;
};

const modelQuery = shape({ config: shape({ id: string }, { ...modelFields, ...modelExtras }) }, { apiKey: string });
const sendFields = { botId: string, threadId: string, text: string };
const sendExtras = { replyTo: string, workId: string };
const attachmentUploads = arrayOf(shape({ name: string, data: string }));
const commandFields = {
  "message.send": shape(sendFields, sendExtras),
  "message.send-images": shape({ ...sendFields, images: attachmentUploads }, sendExtras),
  "message.send-files": shape({ ...sendFields, files: attachmentUploads }, { ...sendExtras, images: attachmentUploads }),
  "message.image": shape({ messageId: string, imageId: string }, { delivery: oneOf("data", "file") }),
  "panel.query": shape({ botId: string, query: panelQuery }),
  "message.history.close": shape({ threadId: string }),
  "message.history": shape({ threadId: string }, { beforeMessageId: string, limit: number, known: shape({ digest: string }) }),
  "message.open-file": shape({ messageId: string, path: string }),
  "message.reveal-file": shape({ messageId: string, path: string }),
  "attention.reply": shape({ attentionId: string, value: string }, { answers: recordOf(strings) }),
  "work.cancel": shape({ workId: string }),
  "work.reassign": shape({ workId: string, assignee: string }, { t3ProjectId: string }),
  "work.open-herdr": shape({ workId: string }),
  "preview.resolve": shape({ ref: previewRef }, { delivery: oneOf("file", "data") }),
  "preview.release": shape({ readId: string }),
  "file.inspect": shape({ ref: previewRef }),
  "file.download": shape({ ref: previewRef, destinationPath: string }),
  "file.download.cancel": shape({ downloadId: string }),
  "artifact.preview": shape({ artifactId: string }),
  "artifact.open": shape({ artifactId: string }),
  "bot.upsert": shape({
    bot: shape(
      { id: string, name: string },
      {
        ...botFields,
        ...botExtras,
        avatarStyle: nullable(string),
        avatarExpression: nullable(string),
        avatarMaterial: nullable(string),
        avatarView: nullable(string),
        avatarImage: nullable(string),
        agentConfig: nullable(botAgentConfig),
        thinkingLevel: nullable(thinkingLevel),
        approvalPolicy: nullable(botApprovalPolicy),
      },
    ),
  }),
  "bot.approval-policy.set": shape({ botId: string, policy: nullable(botApprovalPolicy) }),
  "bot.read": shape({ botId: string }, { readAt: nonNegativeTime, markedUnread: boolean, seenDoneWorkIds: strings }),
  "bot.delete": shape({ botId: string }),
  "team.upsert": shape({ team: shape({ name: string, memberBotIds: strings }, { id: string }) }),
  "team.delete": shape({ teamId: string }),
  "skill.refresh": shape({}),
  "skill.import": shape({ sourcePath: string }, { conflict: skillConflictStrategy, botIds: strings, allowNewBots: boolean }),
  "skill.delete": shape({ skillId: string }),
  "skill.access.update": shape({ skillId: string, botIds: strings, allowNewBots: boolean }),
  "bot.skill.set": shape({ botId: string, skillId: string, enabled: boolean }),
  "agent.refresh": shape({}, { agentId: localAgentId }),
  "agent.test": shape({ agentId: localAgentId }, { model: string }),
  "model.upsert": modelQuery,
  "model.add-many": shape({
    config: shape({ id: string, provider: string, api: string, baseUrl: string, apiKeyEnv: string, useCodexAuth: boolean }, modelExtras), models: strings,
  }, { apiKey: string }),
  "model.list": modelQuery,
  "model.test": modelQuery,
  "model.default": shape({ modelConfigId: string }),
  "model.delete": shape({ modelConfigId: string }),
  "connector.local.connect": shape({}, { connectorId: string }),
  "connector.t3.link": shape({ link: string }),
  "connector.t3.save": shape({ connectorId: string }, { name: string, runtimeMode: mode }),
  "connector.t3.connect": shape({ connectorId: string, enabled: boolean }),
  "connector.t3.projects": shape({ connectorId: string }),
  "connector.herdr.refresh": shape({}),
  "connector.mcp.save": shape({ name: string, access: shape(mcpAccessFields) }, { connectorId: string, url: string, token: string }),
  "connector.mcp.connect": shape({ connectorId: string, enabled: boolean }),
  "connector.delete": shape({ connectorId: string, kind: oneOf("mcp", "executor") }),
  "settings.update": shape({ settings: shape({}, { ...settingFields, ...settingExtras }) }),
  "rule.upsert": shape({ rule }),
  "rule.delete": shape({ botId: string, ruleId: string }),
  "routine.upsert": shape({ routine }, { updateOnly: boolean }),
  "routine.delete": shape({ botId: string, routineId: string }),
  "memory.upsert": shape({ memory }),
  "memory.delete": shape({ memoryId: string }),
  "account.login": shape({ coordinatorUrl: string, email: string, password: string }, { inviteCode: string, deviceLabel: string }),
  "account.logout": shape({}),
  "host.rename": shape({ label: string }, { hostId: string }),
  "host.revoke": shape({ hostId: string }),
  "share.create": shape({ botId: string }),
  "share.inspect": shape({ link: string }),
  "share.redeem": shape({ link: string }),
  "share.revoke": shape({ grantId: string }),
  "share.list": shape({}, { botId: string }),
  "bot.promote": shape({ botId: string }),
  "bot.migrate": shape({ botId: string, targetHostId: string }),
  "bot.migrate.cancel": shape({ migrationId: string }),
  "bot.reverify": shape({}, { botId: string }),
  "voice.config.save": shape({ config: voiceConfigDraft }),
  "voice.config.test": shape({ config: voiceConfigDraft }),
  "voice.transcribe": shape({ wavBase64: string, durationMs: nonNegativeTime }),
  "update.check": shape({}),
  "update.install": shape({}),
  "update.restart": shape({}),
  sync: shape({}, { threadId: string, afterSeq: number }),
} satisfies TaggedFields<Command>;
export const HOST_COMMAND_TYPES = Object.keys(commandFields) as Command["type"][];

const updateState: Guard<UpdateState> = shape({ phase: oneOf(...UPDATE_PHASES) }, {
  currentVersion: string, latestVersion: string, method: oneOf("install", "download"), downloadUrl: string, notesUrl: string,
  bytes: number, received: number, message: string,
});
const herdrBridgeState: Guard<HerdrBridgeState> = shape({ url: string, token: string });
const eventFields = {
  "update.state": shape({ update: updateState }),
  "herdr.bridge": shape({ bridge: herdrBridgeState }),
  "model.result": shape({ requestId: string, ok: boolean, message: string }, { models: strings }),
  "voice.result": shape({ requestId: string, ok: boolean, message: string }),
  "voice.transcribed": shape({ requestId: string, ok: boolean }, { text: string, message: string }),
  "local-agent.result": shape({ requestId: string, agentId: localAgentId, ok: boolean, message: string }, { models: strings }),
  "connector.t3.project-list": shape({ requestId: string, projects: arrayOf(shape({ id: string, workspaceRoot: string }, { title: string, defaultModelSelection: t3ModelSelection })) }),
  "preview.ready": shape({ requestId: string, file: viewedFile }),
  "preview.progress": shape({ requestId: string, received: number, total: number }),
  "preview.invalidated": shape({ requestId: string, message: string }),
  "file.inspected": shape({ requestId: string, info: fileInspectResult }),
  "file.download.progress": shape({ requestId: string, received: number, total: number }),
  "file.downloaded": shape({ requestId: string, path: string, name: string, bytes: number, entryType: oneOf("file", "directory") }),
  "artifact.previewed": shape({ requestId: string, file }),
  "message.image.loaded": shape({ requestId: string, file: imagePreview }),
  "panel.result": shape({ requestId: string, panel: panelResult }),
  "share.created": shape({ requestId: string, botId: string, link: string, expiresAt: number }),
  "share.inspected": shape({ requestId: string, preview: shape({ ownerAccountId: string, card: shareCard, expiresAt: number, remainingSeconds: number, online: boolean }) }),
  "share.redeemed": shape({ requestId: string, grant: shareGrant, botId: string, existing: boolean }),
  "share.revoked": shape({ grant: shareGrant, botId: string, threadId: string }, { requestId: string, message: string }),
  "share.listed": shape({ requestId: string, owned: arrayOf(shareGrant), received: arrayOf(shareGrant) }),
  "message.history.loaded": shape({ requestId: string, threadId: string, messages: arrayOf(message), hasMore: boolean },
    { nextCursor: string, attentions: arrayOf(attention), attentionPlaceholders, typing: boolean, chatActivity, chatTools }),
  ready: shape({ version: (value: unknown): value is 2 => value === 2, storage: string }),
  snapshot: shape({ snapshot }),
  "thread.delta": shape(
    { threadId: string, messages: arrayOf(message), typing: boolean },
    { error: string, chatActivity, chatTools, threadHistory: threadHistorySummary, attentions: arrayOf(attention), lastReplyAt: number, unreadCount, attentionPlaceholders, runningWorkCount: number },
  ),
  "work.updated": shape({ work }),
  "attention.opened": shape({ attention }),
  "attention.resolved": shape({ attentionId: string }),
  ack: shape({ requestId: string }),
  error: shape({ message: string }, { requestId: string, code: string, deviceNames: strings }),
  fatal: shape({ message: string }),
} satisfies TaggedFields<EventPayload>;

function validCommand(value: Record<string, unknown>): value is Record<string, unknown> & HostMessage {
  return string(value.type) && hasKey(commandFields, value.type) && commandFields[value.type](value);
}

export function decodeHostMessage(value: unknown): HostMessage {
  if (!isRecord(value) || !string(value.type) || !string(value.requestId) || !value.requestId.trim() || value.requestId.length > 256) {
    throw new Error("协议 v2 要求有效 type 和 requestId");
  }
  if (!hasKey(commandFields, value.type)) throw new Error("未知的协议命令");
  if (validCommand(value)) return value;
  if (value.type === "settings.update" && isRecord(value.settings)) {
    if (value.settings.permissions !== undefined && !permissions(value.settings.permissions)) throw new Error("权限开关无效");
    if (value.settings.executor !== undefined && !executor(value.settings.executor)) throw new Error("执行器配置无效");
  }
  throw new Error(`协议命令参数无效：${value.type}`);
}

export function isAgentMessage(value: unknown): value is AgentMessage {
  return isRecord(value) && string(value.type) && number(value.seq) && Number.isSafeInteger(value.seq) &&
    value.seq >= 0 && hasKey(eventFields, value.type) && eventFields[value.type](value);
}
