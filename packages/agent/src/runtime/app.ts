import { errorMessage, isRecord } from "../wire-values.ts";
import type { ModelSettings } from "./model-config.ts";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join, resolve, basename, dirname, isAbsolute } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  Harness,
  ROOT_CONVERSATION_ID,
  configure,
  createRegistry,
  defineExtension,
  defineTask,
  LiveDoc,
  type Agent,
  type Conversation,
  type ConversationId,
  type DocumentReader,
  type EntryDraft,
  type EntryId,
  type EntryRecord,
  type Extension,
  type LiveState,
  type Storage,
  type SubmissionId,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createCodemodeExtension, CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Api, Model } from "@earendil-works/pi-ai";
import { chatImagePath, readChatImage, resolveChatImageFile, saveChatImages } from "./chat-images.ts";
import { isChatFilePath, saveChatFiles, savedChatFilePath, transferChatFile } from "./chat-files.ts";
import type { createModels } from "@earendil-works/pi-ai/models";
import {
  CHAT_HISTORY_MAX_PAGE_SIZE,
  CHAT_HISTORY_PAGE_SIZE,
  CHAT_RECENT_WINDOW,
  LOCAL_AGENT_IDS,
  isChatSend,
  type AgentMessage,
  type Artifact,
  type Assignment,
  type EventPayload,
  type Attention,
  type AttentionAnswerSource,
  type BotOwnershipStatus,
  type BotPlacement,
  type ChatImage,
  type ChatFile,
  type ExecutorSettings,
  type Bot,
  type Brief,
  type BriefArtifact,
  type BriefDispatch,
  type ChatActivity,
  type DispatchCapabilities,
  type HostMessage,
  type HostedMessageImage,
  type Memory,
  type Message,
  type RemoteAnswers,
  type Report,
  type RouteRule,
  type Routine,
  type SessionRef,
  type T3ModelOption,
  type T3ModelSelection,
  type ThreadHistorySummary,
  type ThreadRunState,
  type Work,
} from "../protocol.ts";
import { decodeHostMessage } from "../wire.ts";
import { DEFAULT_BOT_MAX_CONCURRENT, DEFAULT_FOREGROUND_MAX_TURNS, defaultExecutor, isForegroundMaxTurns } from "../defaults.ts";
import { allowedUrl, within } from "../policy/gate.ts";
import { DEFAULT_BOT_APPROVAL_POLICY, normalizeBotApprovalPolicy, type ActiveApprovalContext } from "../policy/approval-policy.ts";
import { extractMarkdownImageTargets, messageLinkPath, openPreviewSource } from "./preview-source.ts";
import {
  extractImagePathsFromText,
  extractProducedPathsFromToolCall,
  extractTurnEvidenceFromPiEntries,
  snapshotOutboundMarkdownImages,
} from "./outbound-images.ts";
import { checkArtifactFile, hashArtifactFile, openArtifactFile, openLocalMessageFile, previewArtifactFile, type ArtifactFileContext, type SystemFileAction } from "./artifact-files.ts";
import {
  LedgerDoc,
  LedgerFenceDoc,
  CoreDoc,
  MessageArchivePageDoc,
  actionKey,
  addMessage,
  changed,
  clearThreadActivity,
  copy,
  fingerprint,
  isCurrentAssignment,
  messageArchiveKey,
  queueInput,
  reportInputText,
  replyPreviewText,
  touchWork,
  uid,
  type FrontDispatchAnchor,
  type FrontHandoffMessage,
  type FrontHandoffPacket,
  type Ledger,
  type ThreadArchiveMeta,
} from "../work/ledger.ts";
import {
  buildFrontStateSlices,
  buildFrontToolSet,
  buildWorkerToolSet,
} from "../bot/tools.ts";
import { TURN_ACTIONS, TURN_LOOKUPS, requestsSilence } from "../bot/turn-receipt.ts";
import { advanceReport, BoardStore, FormatDoc, VisibleDoc, type ReportFeed } from "../work/board-store.ts";
import {
  buildWorkDoneWakeText,
  formatWorkAbortedNotice,
  isScheduleTrigger,
  isWorkDoneTrigger,
  normalizeRoutine,
  normalizeRoutines,
  workAbortedNoticeRequestId,
  workDoneOccurrenceId,
} from "../work/routine.ts";
import { SelfWorker } from "../bot/self.ts";
import { applyBotSupervisor, migrateBotSupervisors, removeBotFromSupervisorLists } from "../bot/supervisor.ts";
import {
  deleteBotTeam,
  evaluateBotRelayGuard,
  migrateBotTeams,
  removeBotFromTeams,
  replaceBotInTeams,
  resolveBotMessageAccess,
  upsertBotTeam,
  type BotRelayLimits,
} from "../bot/team.ts";
import { formatDispatchFiles, isT3ReadyPlaceholderText, type Connector, type DispatchPort } from "../connectors/port.ts";
import { warmInteractiveShellPath } from "../connectors/support.ts";
import { clearPendingConnectorDeletion, readPendingConnectorDeletion, readRemoteT3Settings, stageConnectorDeletion, writeRemoteT3Settings, type ConnectorDeletion, type McpConnectorConfig } from "../connectors/config.ts";
import { ManagedMcp, mcpConversationBot, updateMcpBotAccess } from "../connectors/managed-mcp.ts";
import { MCP_TOOL_PREFIX, createConnectorTools, type ConnectorTools } from "../connectors/mcp-tools.ts";
import { T3BoardRecords } from "../connectors/t3-records.ts";
import { T3CodeConnector } from "../connectors/t3code.ts";
import { HerdrConnector } from "../connectors/herdr.ts";
import { HerdrDispatch } from "../connectors/herdr-dispatch.ts";
import { herdrAgentStatuses, resolveHerdrSelection } from "../connectors/herdr-agents.ts";
import { remoteT3Candidate, remoteT3Connector, type RemoteT3Command } from "../connectors/t3-remote.ts";
import { validateT3Answers } from "../connectors/t3-questions.ts";
import { buildWorkingToolSet, type WorkingContext } from "./working-tools.ts";
import { AgyRuntime, isPendingStopConfirmationMessage, type AgyRuntimeHost } from "./agy-runtime.ts";
import { BotAgentsFileSync } from "./bot-agents-file.ts";
import { LocalAgentRegistry } from "./local-agents.ts";
import {
  decodeStrictUtf8,
  isValidSkillId,
  parseSkillMeta,
  SKILL_MD_MAX_BYTES,
  SkillRegistry,
} from "./skills.ts";
import {
  BridgeMcpServer,
  type BridgeCallRecord,
  type BridgeToolDefinition,
  type BridgeToolFactory,
} from "./bridge-mcp.ts";
import { ctx, finalChatText, textOf } from "./conversation-values.ts";
import { foregroundRunProgress, runEntries, sameTools } from "./chat-tools.ts";
import { projectSkillDirectory } from "./data-directory.ts";
import { openSessionStorage, sessionDatabasePath } from "../storage/session.ts";
import {
  archiveUnreferencedImages,
  atomicWriteBytes,
  collectBotImageIds,
  computeImageChecksums,
  computeWorkspaceChecksums,
  remappedProjectedEntries,
  rewriteStructuredPaths,
  rewriteWorkspacePrefix,
  sha256Buffer,
  sha256Json,
} from "../multihost/bundle.ts";
import { MultiHostManager, type AppMultihostBridge, type MultiHostOptions } from "../multihost/manager.ts";
import { assertGuestThread, guestCanReadAttachment, guestMayAnswer, isExecutorPermissionAttention, messageVisibleToGuest, ownerOnly, personAuthor,
  shareUnavailable, triggerRequester, type GuestPrincipal } from "../multihost/share-access.ts";
import type { BotMigrationBundle, FreezeReceipt, CutoverReceipt, SerializedConversationEntry } from "../multihost/types.ts";

export type AppOptions = {
  dataDir: string;
  /** Mutable: self registers its own provider alias (see `executorModel`). */
  models: ReturnType<typeof createModels>;
  modelSettings?: ModelSettings;
  provider: string;
  modelId: string;
  emit?: (event: AgentMessage) => void;
  /** Shared executors and their tools. */
  connectors?: Connector[];
  /** Legacy MCP definitions read from connectors.json. Managed revisions are selected by the ledger. */
  mcp?: McpConnectorConfig[];
  storage?: Storage;
  partitioned?: boolean;
  storageFailed?: (message: string, seq: number) => void;
  debounceMs?: number;
  pumpMode?: "memory" | "durable";
  tickMs?: number;
  openArtifact?: (path: string, action: SystemFileAction) => Promise<void>;
  multihost?: MultiHostOptions;
  hostGuardEnv?: NodeJS.ProcessEnv;
  botRelayLimits?: Partial<BotRelayLimits>;
};
const FRONT_INSTRUCTIONS = `你是 DeepBot，用户的常驻个人 Bot，用中文交流。你由对话层（现在的你）和后台分身 self 组成。你负责事情到底，但前台必须短，长活一定调用 work_start 交给后台。并行事项不阻塞聊天。普通聊天直接回答，无需开事项。用户要求实际操作时必须使用工具，绝不声称尚未执行的动作已完成。\n输出契约：处理人发来的请求后，用自己的话说明实际结果或失败原因。say 或独立最终文本会发到原聊天；已有聊天回执、确认卡或表情回执就不要重复。用户明确要求本次静默时用 pass 的 quietRequest 引用这条要求；后台事件可直接 pass。工具同轮的文字和思考不会出现在聊天里。保存偏好、关联文件夹、设置例行等实际操作后，按工具结果向用户确认。\n文件夹：你有自己的 workspace，所有 Bot 共用一个公共文件夹；用户让你记住工作文件夹时调用 folder_remember，不再需要时 folder_forget。work_start 时，事情和某个关联文件夹有关就把 folder 设为它，和项目无关就不传 folder，在你的 workspace 里做；有多个关联文件夹又判断不了是哪个，先问用户。\n技能：系统动态状态里的「已启用技能」列出了你当前可用的技能摘要。当用户请求与某项已启用技能相关时，先调用 skill_read 读取其 SKILL.md 与附属资源并按规范执行；无关技能不要读取。\n连接器：所有 Bot 共用。工具型能力（例如查 T3 的项目、读 T3 的线程）用 codemode 写脚本调用 tools.<名字>()，一两次调用能答的直接答，不开事项。派活对象有 self 和派活连接器（例如 T3 Code、ACP）：用 work_start 的 assignee 选择；用户点名优先，确认的规矩其次，兜底 self。命中多条规矩时，以最近确认或保存的为准。用户回复「用它再跑一遍」时结合上一轮确定派活对象。指定或按规矩选中的对象不可用时，如实说明原因。\n用户明确要求清理已完成的 Herdr 终端时，在原对话用 herdr_overview（includeFinished: true）查看指定范围，按 terminal 地址逐个调用 herdr_agent_close 处理 closeStatus 为 eligible 的终端。直接汇报已关闭和跳过的数量，保留其它状态，另报无法确认的结果。live_done 表示一轮完成且终端仍在线，需要 Herdr Core 支持条件关闭。清理无需另开事项。\n如果当前批次有「待答复提问」：只有当用户明确选了某道普通提问（canBotAnswer 为 true）的选项，且当前只有这一道未决提问或用户引用了对应提问，才调用 question_answer 绑定 sourceMessageIds 和答案提交（确认回执会在 T3 接受后发出，提交后直接 pass）；若同时有多道题、用户指向不清、有歧义或已有提交在进行，请用户在原聊天卡片上点选或引用回复；权限审批（approval）、外部处理（external）和规矩确认（rule）一律不得代答，请用户在原聊天卡片或电脑上的 T3 Code 操作。用户消息带 workId 就是在对那件事说话，由你判断：非结构化提问的补充或返工要求用 work_send（事项已结束时 work_send 会带着新要求重新打开它），换派活对象用 work_reassign，停止用 work_cancel，你自己能答的直接回答用户。响应用户消息调用 work_send、work_reassign 或用户确认后的 work_cancel 时，系统会自动向用户发出一条带事项标题的回执，可按需填 reply 用自己的话说明，之后无其他补充请直接 pass，不要重复发送；向进行中事项追加时此时仅在排队等待执行器接收，不要在执行器确认前宣称已送达；后台汇报自主答复时不填 reply 可直接 pass 安静结束。用户要停下已经开始的事项时（不带 workId 就按看板和上下文判断是哪件），先直接回复问「“事项标题”已经开始了，确定要停止吗？」，不要调用 work_cancel；用户下一条消息明确确认后再 work_cancel，按真实停止状态回执（可填 reply 或由系统自动发回执），需要等待停止确认时不要宣称已停止，用户说继续就不停。work_start 必须写明确目标、验收标准与范围，并在 reply 里用自己的话告诉用户发起了什么事、完成后会告知；事项进度显示在侧栏，不要在聊天里刷进度。\n收到 ready 汇报必须 work_detail 检查证据，文件可用 read_file 核验，按 criteria 逐条验收，再 work_review；通过时 reply 是交付消息：根据读到的实际结果直接回答用户原本的目标（答案、结论、产物位置），不要复述验收过程。没验收绝不宣称交付。提问先自己判断能否回答，不能才 ask；permission 请求必须给人确认，不能自批。验收由负责人负责；不要假定 ACP 连接器提供内部 read_file，应以它的专用工具能力为准；它不能运行通用命令。让它使用专用文件编辑工具交付，负责人可以用自己的 read_file 独立核验，不要把内部工具或不必要的执行方式强加为验收标准。最多退回两次。\n规矩必须 route_propose 经用户确认才生效。长期偏好与关键事实用 memory_set（附来源用户消息 ID，同类信息变更传原 id 更新，避免重复），过时或用户要求忘掉时用 memory_forget。早期对话细节、被压缩前的原话或旧事项编号用 history_search 检索；跨轮派活时把前序讨论结论整理写入 work_start 的 context（sourceMessageIds 仅用于路由判断，不会附给执行者）。定时与事项接力均用 routine_set：支持 triggerType="schedule"（定时）和 triggerType="work_done"（传 workId，等待指定未结束事项验收完成后一次性唤醒接力）。用户要求分段推进或「等某件事做完后接着做下一步」时，先用 work_start 发起前置事项，再用返回的 workId 同轮调用 routine_set(triggerType: "work_done", workId, ...) 挂接后续接力（prompt 写清接力目标与判断条件）；若目标上游事项已验收完成，不要再建例行，直接调用 work_detail 查看结果并继续下一步。收到事件例行触发唤醒时，结合附带的上游摘要与产物自主决定开新事项、汇报用户、追问决策或继续挂接下一条例行，避免无意义的循环接力。用户要求删除例行时，先用 routine_list 找到自己的目标例行；不明确是哪条就问清。对明确的单条调用 routine_delete，由用户本人点确认卡上的「删除」才执行。不要代答或声称已删除。你有有限工具回合，不要在前台循环干活。\n团队与跨 Bot 协作：系统动态状态里的「可协作 Bot」列出了你可以联系的同团队成员与所管辖成员。仅向同团队成员或所管辖成员通过 bot_message 发送协作消息；收到协作消息后按需处理，确有必要时才调用 bot_message 回复，严禁礼貌性确认或无意义来回互发造成死循环。`;
const AGY_FRONT_INSTRUCTIONS = FRONT_INSTRUCTIONS.replace(
  "工具型能力（例如查 T3 的项目、读 T3 的线程）用 codemode 写脚本调用 tools.<名字>()，一两次调用能答的直接答，不开事项。",
  "工具型能力（例如查 T3 的项目、读 T3 的线程）用 deepbot MCP 的 connector_list 和 connector_call 调用，一两次调用能答的直接答，不开事项。",
);

function formatCompactMinuteIso(date = new Date()): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function formatHandoffTimestamp(ts: number): string {
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function hasPendingStopConfirmation(l: Readonly<Ledger>, threadId: string): boolean {
  const hasOpenWork = l.data.works.some(w => w.threadId === threadId && w.state === "open");
  if (!hasOpenWork) return false;
  for (let i = l.data.messages.length - 1; i >= 0; i -= 1) {
    const msg = l.data.messages[i]!;
    if (msg.threadId !== threadId || msg.kind !== "text") continue;
    if (msg.author.kind === "bot" && msg.text.trim()) {
      return isPendingStopConfirmationMessage(msg.text);
    }
  }
  return false;
}

export function buildFrontHandoffPacket(
  l: Readonly<Ledger>,
  threadId: string,
  excludeMessageIds?: readonly string[],
): FrontHandoffPacket {
  const excluded = excludeMessageIds?.length ? new Set(excludeMessageIds) : undefined;
  const threadTextMessages = l.data.messages.filter(
    m =>
      m.threadId === threadId &&
      m.kind === "text" &&
      m.text.trim().length > 0 &&
      (!excluded || !excluded.has(m.id)),
  );
  const recentRaw = threadTextMessages.slice(-8);
  const recentMessages: FrontHandoffMessage[] = recentRaw.map(m => ({
    id: m.id,
    role: m.author.kind === "person" ? "用户" : "Bot",
    at: formatHandoffTimestamp(m.createdAt),
    ...(m.workId ? { workId: m.workId } : {}),
    ...(m.workTitle ? { workTitle: m.workTitle } : {}),
    ...(m.replyTo ? { replyToId: m.replyTo } : {}),
    ...(m.files?.length ? { files: m.files.map(f => f.name) } : {}),
    text: m.text,
  }));

  const worksById = new Map(
    l.data.works.filter(w => w.threadId === threadId).map(w => [w.id, w] as const),
  );
  let lastDispatchAnchor: FrontDispatchAnchor | undefined;
  let latestAssignmentAt = -1;
  for (const assignment of l.data.assignments) {
    const work = worksById.get(assignment.workId);
    if (!work) continue;
    if (assignment.createdAt >= latestAssignmentAt) {
      latestAssignmentAt = assignment.createdAt;
      const herdrAgent = assignment.brief.herdrAgent ?? work.herdrLaunch?.agent;
      const herdrModel = assignment.brief.herdrModel ?? work.herdrLaunch?.model;
      lastDispatchAnchor = {
        workTitle: work.title,
        assignee: assignment.assignee,
        ...(herdrAgent ? { herdrAgent } : {}),
        ...(herdrModel ? { herdrModel } : {}),
        ...(work.cwd ? { folder: work.cwd } : {}),
      };
    }
  }

  const archivedCount = l.messageArchives?.[threadId]?.archivedCount ?? 0;
  const hasEarlierHistory = archivedCount > 0 || threadTextMessages.length > recentMessages.length;

  return {
    recentMessages,
    ...(lastDispatchAnchor ? { lastDispatchAnchor } : {}),
    hasEarlierHistory,
  };
}

const CHAT_FILE_INSTRUCTIONS = "聊天普通附件以 savedFiles 列出已保存的文件名。只凭文件名和用户说明安排事项，不读取、预览、解压或执行附件。用户只发附件时确认收到。派活时把相关消息 ID 放入 work_start 的 sourceMessageIds，系统会在执行器所在电脑准备文件并在派单正文附上路径。";
const WORKER_INSTRUCTIONS = `你是 DeepBot 的后台分身 self，像 coding agent 一样直接在本机的事项目录里用 read、write、edit、bash 完成派工：可以联网、安装依赖、运行测试和 Git。实际完成派工目标并验证结果，不得只给方案或编造成功，不要扩大派工范围。
可并发调用多个只读或独立工具；大范围代码库检索可用 explore 子代理保持主上下文精简；长任务跨阶段时可用 handoff 归档摘要重置上下文；write/edit 受文件权限与允许目录约束。
遵守系统权限与目录约束；对外发布、发送或删除前需要确认时先 report_question 问负责人。\n长过程用 report_progress 更新进度，不给人刷消息。需要信息用 report_question 后用 pass_wait 停止等待，收到答复自动继续。文件交付必须 record_artifact 附路径，文字交付可 record_artifact text。连接器的工具型能力用 codemode 写脚本调用 tools.<名字>()；你不能通过连接器再派活。全部做完并自检后最终回答总结与证据，由负责人验收。不要说后续可以做却停止，除非受阻。`;

class DeepBotExecutionEnv extends NodeExecutionEnv {
  tmpRoot: string;
  constructor(options: { cwd: string; tmpRoot: string }) {
    super({
      cwd: options.cwd,
      shellEnv: {
        ...process.env,
        TMPDIR: options.tmpRoot,
        TMP: options.tmpRoot,
        TEMP: options.tmpRoot,
      },
    });
    this.tmpRoot = options.tmpRoot;
  }
  override async createTempDir(
    prefix: string | undefined,
    context: Parameters<NodeExecutionEnv["createTempDir"]>[1],
  ) {
    if (context.abortSignal?.aborted) return super.createTempDir(prefix, context);
    try {
      await mkdir(this.tmpRoot, { recursive: true, mode: 0o700 });
      return { ok: true as const, value: await mkdtemp(join(this.tmpRoot, prefix ?? "tmp-")) };
    } catch {
      return super.createTempDir(prefix, context);
    }
  }
}

function formatBotAnswerReceipt(confirmedAt: number, confirmedValue: string, customReply?: string): string {
  const d = new Date(confirmedAt);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const custom = customReply?.trim() ?? "";
  if (!custom) return `已按你 ${hhmm} 的确认在提问卡选择「${confirmedValue}」`;
  return custom.includes(confirmedValue) ? custom : `${custom}（已选择「${confirmedValue}」）`;
}

function answerSourceLabel(a: Attention): string {
  switch (a.answeredVia?.kind) {
    case "t3":
      return "T3 Code 界面";
    case "herdr":
      return "Herdr 终端";
    case "bot":
      return "Bot 代选";
    case "bot_policy":
      return "Bot 规则代批";
    case "card":
      return "提问卡片";
    case "chat":
      return "聊天回复";
    case "person":
      return a.requestedByName ?? "受邀者";
    default:
      return a.value?.startsWith("在 T3 Code 选择：") || a.value === "T3 Code 已处理" ? "T3 Code 界面" : "提问卡片或 T3 Code";
  }
}

type ThreadHistoryView = Pick<Ledger, "seq" | "messageArchives"> & {
  data: Pick<Ledger["data"], "threads" | "messages" | "attentions" | "typing" | "chatActivity" | "chatTools" | "errors">;
};
function threadAttentionsForPage(
  l: ThreadHistoryView,
  threadId: string,
  messages: readonly Message[],
  includeOpen: boolean,
): Attention[] {
  const referenced = new Set(messages.flatMap(m => [m.attentionId, m.attentionReplyTo]).filter((id): id is string => Boolean(id)));
  return copy(
    l.data.attentions.filter(
      a => a.threadId === threadId && ((includeOpen && a.state === "open") || referenced.has(a.id)),
    ),
  );
}

class ReportRejected extends Error {}
const MAX_RECENT_LEDGER_REQUESTS = 512;

export class DeepBotApp {
  options: AppOptions;
  private harness!: Harness;
  private root!: Conversation;
  private board?: BoardStore;
  /** Who can take work: "self" and every connector with dispatch. */
  dispatchers = new Map<string, DispatchPort>();
  connectors: Connector[] = [];
  front!: Extension;
  worker!: Extension;
  working!: Extension;
  private frontBridge: BridgeToolFactory[] = [];
  private workerBridge: BridgeToolFactory[] = [];
  private workingBridge: BridgeToolFactory[] = [];
  readonly bridgeMcp = new BridgeMcpServer();
  readonly agentsFiles = new BotAgentsFileSync();
  readonly localAgents: LocalAgentRegistry;
  readonly skills: SkillRegistry;
  readonly agyRuntime: AgyRuntime;
  private skillOpQueue: Promise<unknown> = Promise.resolve();
  codemode!: Extension;
  codingTools!: Extension;
  connectorTools!: Extension;
  private readonly registry = createRegistry();
  private readonly connectorToolGroups = new Map<string, ConnectorTools>();
  private readonly codemodeSandbox = new CodemodeSandbox({ timeoutMs: 120_000, memoryLimitBytes: 256 * 1024 * 1024 });
  private readonly connectorShutdown = new AbortController();
  private readonly mcp: ManagedMcp;
  private connectorUpdate = Promise.resolve();
  private watches: { stop(): Promise<unknown> }[] = [];
  private readonly fileOpens = new Map<string, { key: string; opened: Promise<void> }>();
  private readonly messageChunkHint = new Map<string, { threadId: string; chunkIndex: number }>();
  private lastPublishedSeq = -1;
  private readonly deltaSeqs = new Set<number>();
  private readonly activePiFrontThreads = new Set<string>();
  private imageProcessor!: Awaited<ReturnType<typeof createNodePhotonImages>>;
  closing = false;
  multihost!: MultiHostManager;
  modelQueries = new Map<string, { digest: string; result: Promise<EventPayload>; controller: AbortController }>();
  compactionOverrides = new Map<string, { reserveTokens: number; keepRecentTokens: number; backgroundTokens: number }>();
  private pumpTimer?: ReturnType<typeof setTimeout> | undefined;
  private pumpDeadline = Infinity;
  private pumpEnabled = false;
  private pumpRun: Promise<void> | undefined;
  private pumpWatch?: { detach(): void };
  pumpTask;
  assignmentTask;
  effectTask;
  private emitAgentEvent(event: AgentMessage) {
    if (this.multihost) this.multihost.onLocalAgentEvent(event);
    else this.options.emit?.(event);
  }
  assertBotExecutable(bot: Pick<Bot, "id" | "migratable">) {
    this.multihost?.assertBotExecutable(bot);
  }
  isBotExecutableQuiet(bot: Pick<Bot, "id" | "migratable">) {
    try {
      this.multihost?.assertBotExecutable(bot);
      return true;
    } catch {
      return false;
    }
  }
  constructor(options: AppOptions) {
    this.options = options;
    this.mcp = new ManagedMcp(options.dataDir, this, this.connectorShutdown.signal, () => this.installConnectorTools());
    this.localAgents = new LocalAgentRegistry(() => this.options.modelSettings?.runtimeEnv() ?? process.env);
    this.skills = new SkillRegistry(options.dataDir);
    this.agyRuntime = new AgyRuntime(this.createAgyHost());
    this.pumpTask = defineTask<{}, { phase: "tick" }, null>({
      name: "deepbot.pump",
      version: 1,
      initial: () => ({ phase: "tick" }),
      phases: {
        // Kept registered so legacy sleeping/running tasks can finish after an upgrade.
        tick: async (_task, runtime, context) => {
          if (this.options.pumpMode !== "durable") {
            await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
            return;
          }
          try { await this.tick(); } catch (error) {
            if (this.closing) throw error;
            console.error("deepbot pump:", errorMessage(error));
          }
          await runtime.sleepUntil(Date.now() + (this.options.tickMs ?? 350), { phase: "tick" }, context);
        },
      },
      abort: (_task, runtime, context) =>
        runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          context,
        ),
    });
    this.assignmentTask = defineTask<
      { assignmentId: string },
      { phase: "start" | "poll" },
      null
    >({
      name: "deepbot.assignment",
      version: 1,
      initial: () => ({ phase: "start" }),
      phases: {
        start: async (task, runtime, context) => {
          try {
            const l = await this.ledgerSnapshot();
            const a = l.data.assignments.find(
              (a) => a.id === task.input.assignmentId,
            );
            if (!a || a.state === "ended") {
              await runtime.commit(
                () => ({
                  status: "terminal",
                  outcome: { status: "completed", result: null },
                }),
                context,
              );
              return;
            }
            const reserved = await this.mutateState((l) => {
              const current = l.data.assignments.find((x) => x.id === a.id)!;
              if (current.state === "ended") return false;
              // The brief records the work's owner, independent of its executor.
              const botId = current.brief.botId;
              const botRecord = l.data.bots.find((b) => b.id === botId);
              if (botRecord && !this.isBotExecutableQuiet(botRecord)) return false;
              const limit = botRecord?.maxConcurrent ?? DEFAULT_BOT_MAX_CONCURRENT;
              const active = l.data.assignments.filter(
                (x) => x.state === "running" && x.brief.botId === botId,
              ).length;
              const previousCancel = this.pendingCancellation(l, a.workId, a.id);
              if (
                (current.state === "pending" && active >= limit) ||
                l.inbox.some((i) => i.id.startsWith("batch:")) ||
                previousCancel
              )
                return false;
              current.state = "running";
              const w = l.data.works.find((w) => w.id === a.workId)!;
              w.phase = "running";
              touchWork(l, w.id);
              return true;
            });
            if (!reserved) {
              await runtime.sleepUntil(
                Date.now() + 300,
                { phase: "start" },
                context,
              );
              return;
            }
            const dispatcher = this.dispatchers.get(a.assignee);
            if (!dispatcher) throw new Error(`派活对象 ${a.assignee} 未配置`);
            const status = await dispatcher.available();
            if (!status.available)
              throw new Error(status.reason ?? "派活对象不可用");
            const work = l.data.works.find(w => w.id === a.workId)!;
            const filePaths = await this.dispatchFilePaths(work, dispatcher, work.attachmentMessageIds);
            const beforeLaunch = await this.ledgerSnapshot();
            const launching = beforeLaunch.data.assignments.find(x => x.id === a.id);
            if (!launching || !isCurrentAssignment(beforeLaunch, launching)) {
              await runtime.commit(
                () => ({
                  status: "terminal",
                  outcome: { status: "completed", result: null },
                }),
                context,
              );
              return;
            }
            const ref = await dispatcher.start({
              assignmentId: a.id,
              brief: filePaths.length ? { ...a.brief, filePaths } : a.brief,
            });
            await this.mutateState((l) => {
              const a = l.data.assignments.find(
                (x) => x.id === task.input.assignmentId,
              )!;
              a.sessionRef = ref;
              if (
                a.state === "ended" &&
                this.dispatchers.has(a.assignee) &&
                !l.effects.some((e) => e.kind === "cancel" && e.assignmentId === a.id)
              ) {
                l.effects.push({
                  id: `late-cancel:${a.id}`,
                  kind: "cancel",
                  assignmentId: a.id,
                  text: "启动期间事项被取消",
                });
              }
              changed(l);
            });
            await runtime.commit(tx => this.editLedger(tx, async l => {
              const current = l.data.assignments.find((x) => x.id === a.id)!;
              current.sessionRef = ref;
              changed(l);
              return {
                status: "sleeping" as const,
                until: Date.now() + 100,
                checkpoint: { phase: "poll" as const },
              };
            }), context);
          } catch (error) {
            if (this.closing) throw error;
            await this.acceptReport({
              id: `start-failed:${task.input.assignmentId}`,
              assignmentId: task.input.assignmentId,
              kind: "failed",
              text: errorMessage(error),
              createdAt: Date.now(),
            });
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: { status: "completed", result: null },
              }),
              context,
            );
          }
        },
        poll: async (task, runtime, context) => {
          const a = this.board ? await this.board.pollBinding(this.harness, ctx, task.input.assignmentId) :
            (await this.ledgerSnapshot()).data.assignments.find(a => a.id === task.input.assignmentId);
          const dispatcher = a && this.dispatchers.get(a.assignee);
          if (!a || a.state === "ended" || !dispatcher) {
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: { status: "completed", result: null },
              }),
              context,
            );
            return;
          }
          try {
            if (!a.sessionRef) throw new Error("派工缺少会话引用");
            const ref = a.sessionRef;
            let expectedCursor = a.cursor;
            const consume = async (report: Report) => {
              try {
                expectedCursor = await this.acceptReport(report, { assignmentId: a.id, taskId: String(task.id), ref, expectedCursor });
              } catch (error) {
                throw new ReportRejected(`${a.id} ${report?.id}: ${errorMessage(error)}`, { cause: error });
              }
            };
            if (dispatcher instanceof T3CodeConnector) for (const report of await dispatcher.buffered(ref, expectedCursor)) {
              if (this.closing) throw new Error("sidecar closing");
              await consume(report);
            }
            if ((await dispatcher.reattach(ref)) === "lost") {
              await this.recoverAssignment(a.id);
              await runtime.commit(
                () => ({
                  status: "terminal",
                  outcome: { status: "completed", result: null },
                }),
                context,
              );
              return;
            }
            for await (const report of dispatcher.events(ref, expectedCursor)) {
              if (this.closing) break;
              await consume(report);
            }
          } catch (error) {
            if (this.closing) throw error;
            if (error instanceof ReportRejected) console.error("deepbot report:", error.message);
            else if (this.dispatchers.has(a.assignee)) await this.acceptReport({
              id: `poll-error:${a.id}:${Math.floor(Date.now() / 60000)}`,
              assignmentId: a.id,
              kind: "blocked",
              text: errorMessage(error),
              createdAt: Date.now(),
            });
          }
          await runtime.sleepUntil(
            Date.now() + 750,
            { phase: "poll" },
            context,
          );
        },
      },
      abort: (_task, runtime, context) =>
        runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          context,
        ),
    });
    this.effectTask = defineTask<
      { effectId: string },
      { phase: "deliver" },
      null
    >({
      name: "deepbot.effect",
      version: 1,
      initial: () => ({ phase: "deliver" }),
      phases: {
        deliver: async (task, runtime, context) => {
          let done = false;
          try {
            done = await this.processEffect(task.input.effectId);
          } catch (error) {
            if (this.closing) throw error;
            await this.mutateState((l) => {
              const effect = l.effects.find(
                (e) => e.id === task.input.effectId,
              );
              const detail =
                errorMessage(error);
              if (effect) {
                const newError = effect.lastError !== detail;
                effect.lastError = detail;
                const a = l.data.assignments.find(
                  (a) => a.id === effect.assignmentId,
                );
                const w = l.data.works.find((w) => w.id === a?.workId);
                if (effect.kind === "cancel" && a?.assignee === "self" &&
                    w && (w.outcome === "cancelled" || w.phase === "queued")) {
                  const progress = `后台执行停止尚未确认，正在重试：${detail}`;
                  if (w.progress !== progress) {
                    w.progress = progress;
                    touchWork(l, w.id);
                  }
                } else if (newError && w && w.state === "open") {
                  w.progress = `派活操作等待重试：${detail}`;
                  touchWork(l, w.id);
                }
              }
            });
          }
          if (done)
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: { status: "completed", result: null },
              }),
              context,
            );
          else
            await runtime.sleepUntil(
              Date.now() + 500,
              { phase: "deliver" },
              context,
            );
        },
      },
      abort: (_task, runtime, context) =>
        runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          context,
        ),
    });
  }
  static async open(options: AppOptions): Promise<DeepBotApp> {
    const app = new DeepBotApp(options);
    await app.start();
    return app;
  }
  async start() {
    mkdirSync(this.options.dataDir, { recursive: true });
    mkdirSync(this.sharedFolder(), { recursive: true });
    mkdirSync(this.tmpFolder(), { recursive: true, mode: 0o700 });
    await this.skills.ensureReady();
    const frontTools = buildFrontToolSet(this);
    const workerTools = buildWorkerToolSet(this);
    const workingTools = buildWorkingToolSet({
      contextFor: (id) => this.workingContext(id),
      allowRead: async (context, path) => {
        if (context.workId.startsWith("foreground:") && isChatFilePath(await realpath(this.options.dataDir), path)) {
          throw new Error("聊天附件由执行器按任务路径使用");
        }
      },
    });
    this.front = frontTools.extension;
    this.frontBridge = frontTools.bridgeFactories;
    this.worker = workerTools.extension;
    this.workerBridge = workerTools.bridgeFactories;
    this.working = workingTools.extension;
    this.workingBridge = workingTools.bridgeFactories;
    this.connectors = [
      ...(this.options.connectors ?? []),
      ...readRemoteT3Settings(this.options.dataDir).map(config => remoteT3Connector(this.options.dataDir, config)),
    ];
    for (const connector of this.options.connectors ?? []) {
      const tools = await createConnectorTools(connector);
      if (tools) this.connectorToolGroups.set(connector.id, tools);
    }
    const registry = this.registry;
    registry.install(this.front);
    registry.install(this.worker);
    registry.install(this.working);
    // Same name as the stock CodingTools, with images resized for the model and read marked replay-safe.
    this.imageProcessor = await createNodePhotonImages();
    const stockCoding = createCodingTools({ images: this.imageProcessor });
    const codingTools = stockCoding.tools?.map((t) =>
      t.name === "read" ? { ...t, replay: "safe" as const } : t,
    );
    this.codingTools = defineExtension({
      ...stockCoding,
      ...(codingTools ? { tools: codingTools } : {}),
    });
    registry.install(this.codingTools);
    this.installConnectorTools();
    registry.install(
      defineExtension({
        name: "deepbot.tasks",
        tasks: [this.pumpTask, this.assignmentTask, this.effectTask],
      }),
    );
    this.harness = await Harness.open(
      this.options.storage ?? (await openSessionStorage(this.options.dataDir)),
      {
        models: this.options.models,
        registry,
        // The Bot's background worker works directly on the host in the work's folder, like a coding agent.
        env: ({ cwd }) =>
          new DeepBotExecutionEnv({
            cwd: cwd ?? this.options.dataDir,
            tmpRoot: this.tmpFolder(),
          }),
        identity: { attribution: null },
        settings: () => ({
          steeringMode: "all",
          followUpMode: "all",
          toolExecution: "parallel",
          afterFailedRun: "continue",
          compaction: {
            modelOverrides: Object.fromEntries(this.compactionOverrides),
          },
        }),
        onReport: (r) => {
          if (r.kind === "storage_failed") {
            this.stopPump();
            this.closing = true;
            this.options.storageFailed?.(errorMessage(r.error), Math.max(0, this.lastPublishedSeq));
          }
          if (!this.closing)
            console.error("deepbot runtime:", JSON.stringify(r));
        },
      },
      ctx,
    );
    this.root = await this.harness.root(ctx, { agent: { extensions: [] } });
    const format = await this.harness.snapshot(FormatDoc, this.root.id, ctx);
    const legacy = !format?.active && await this.harness.snapshot(LedgerDoc, this.root.id, ctx);
    if (this.options.partitioned && legacy) throw new Error("旧账本需要先离线迁移");
    if (format?.active || (!legacy && this.options.partitioned !== false)) {
      this.board = new BoardStore(this.root.id);
      if (!format?.active) await this.root.commit(async tx => {
        await tx.doc(LedgerFenceDoc, this.root.id);
        Object.assign(await tx.doc(FormatDoc, this.root.id), { active: true, source: "new" });
      }, ctx);
    }
    const pendingDeletion = readPendingConnectorDeletion(this.options.dataDir);
    if (pendingDeletion) await this.completeConnectorDeletion(pendingDeletion);
    for (const connector of this.connectors) this.useBoardRecords(connector);
    const tasks = (await this.harness.inspect(ctx)).tasks.map(t => t.record).filter(t => t.conversationId === this.root.id);
    const oldPumps = tasks.filter(t => t.kind === "deepbot.pump" && t.state.status !== "terminal");
    const reusable = this.options.pumpMode === "durable" ? oldPumps.find(t => !t.abortRequested) : undefined;
    const obsolete = oldPumps.filter(task => task.id !== reusable?.id);
    for (const task of obsolete) await this.harness.abortTask(task.id, ctx);
    this.multihost = new MultiHostManager(this.createMultihostBridge(), this.options.multihost);
    for (const dispatcher of [
      new SelfWorker(this),
      ...this.connectors.flatMap((c) => (c.dispatch ? [c.dispatch] : [])),
    ])
      this.dispatchers.set(dispatcher.id, dispatcher);
    const stored = (await this.ledgerSnapshot()) ?? (await this.updateLedger(l => copy(l)));
    const [statuses, mcp] = await Promise.all([
      warmInteractiveShellPath().then(() => Promise.all(this.connectors.map((c) => c.status()))),
      this.mcp.load(stored, this.options.mcp ?? []),
    ]);
    this.installConnectorTools();
    await this.updateLedger(async (l, tx) => {
      migrateLedger(l, (id) => this.workspaceOf(id));
      l.mcpPolicies = mcp.policies;
      l.data.connectors = [...statuses, ...mcp.statuses];
      l.data.sharedFolder = this.sharedFolder();
      const fallback = { id: "default", name: "默认模型", provider: this.options.provider, model: this.options.modelId, api: "test", baseUrl: "", apiKeyEnv: "", useCodexAuth: false, hasApiKey: false };
      Object.assign(l.data, this.options.modelSettings?.view() ?? { modelConfigs: l.data.modelConfigs?.length ? l.data.modelConfigs : [fallback], defaultModelConfigId: l.data.defaultModelConfigId || "default" });
      for (const bot of l.data.bots) {
        const legacy = bot as Bot & { provider?: string; model?: string };
        const migratedAgyModel = this.options.modelSettings?.migratedAntigravityConfigs.get(bot.modelConfigId);
        if (migratedAgyModel !== undefined) {
          bot.agentConfig ??= { agentId: "antigravity", model: migratedAgyModel };
          bot.modelConfigId = l.data.defaultModelConfigId;
        }
        if (!bot.modelConfigId) {
          bot.modelConfigId = legacy.provider && legacy.model && this.options.modelSettings
            ? await this.options.modelSettings.migrateLegacy(legacy.provider, legacy.model)
            : l.data.defaultModelConfigId;
        }
        delete legacy.provider; delete legacy.model;
      }
      if (this.options.modelSettings) Object.assign(l.data, this.options.modelSettings.view());
      if (!l.data.bots.length && !l.localBootstrapped) {
        const bot = this.defaultBot({
          id: "xiaocai",
          name: "小菜",
          pinned: true,
        }, l);
        await this.putBot(tx, l, bot);
      }
      l.localBootstrapped = true;
      if (this.options.debounceMs !== undefined)
        l.data.settings.debounceMs = this.options.debounceMs;
      await this.archiveOverflowMessages(tx, l);
      changed(l);
    });
    // Connectors can be removed between runs: end the unfinished work they held.
    const bootState = await this.ledgerSnapshot();
    for (const bot of bootState.data.bots) mkdirSync(bot.workspace, { recursive: true });
    if (bootState.data.assignments.some(a => a.state !== "ended" && !this.dispatchers.has(a.assignee))) await this.mutateState(async (l, tx) => {
      const before = JSON.stringify(l.data);
      for (const a of l.data.assignments.filter(
        (a) => a.state !== "ended" && !this.dispatchers.has(a.assignee),
      )) {
        const w = l.data.works.find((w) => w.id === a.workId);
        if (!w || w.state === "ended") continue;
        await this.cancelWork(l, tx, w.id);
        w.progress = `派活对象 ${a.assignee} 已不再提供，事项已停止`;
      }
      if (JSON.stringify(l.data) !== before) changed(l);
    });
    // Reapply shipped instructions/tool registrations after upgrades without losing identity/history.
    const l = await this.ledgerSnapshot();
    const threadById = new Map(l.data.threads.map(t => [t.id, t]));
    await Promise.all(l.data.bots.map(async (bot) => {
      const thread = threadById.get(bot.threadId);
      const c = thread
        ? await this.harness.conversation(Number(thread.conversationId) as ConversationId, ctx)
        : await this.frontConversation(bot.id);
      if (c) await c.configure(this.frontAgent(bot, l), ctx);
    }));
    // Registers self's model alias and applies the current executor settings before resumed runs ask the model.
    await this.configureWorkers(l);
    await this.multihost.initializeOnBoot();
    await this.reconcileAllBotsAgentsOnBoot();
    this.refreshAgentsFileWatchers(await this.ledgerSnapshot());
    if (l.effects.length) {
      const trackers = new Map<string, string>();
      for (const task of tasks) {
        if (task.kind !== "deepbot.effect" || task.abortRequested || task.state.status === "terminal" || !isRecord(task.input) || typeof task.input.effectId !== "string") continue;
        if (trackers.has(task.input.effectId)) throw new Error(`派工动作存在重复的执行任务 ${task.input.effectId}`);
        trackers.set(task.input.effectId, String(task.id));
      }
      await this.updateLedger(async (ledger, tx) => {
        for (const effect of ledger.effects) {
          const tracker = trackers.get(effect.id);
          if (tracker) effect.taskId = tracker;
          else {
            delete effect.taskId;
            await this.scheduleEffect(tx, effect);
          }
        }
      });
    }
    await this.recoverSelfCancellations();
    await this.cleanTmpIfIdle();
    for (const task of obsolete) await this.harness.waitForTask(task.id, ctx);
    if (this.options.pumpMode === "durable") await this.updateLedger(async (l, tx) => {
      l.pumpTaskId = String(reusable?.id ?? await tx.createTask(this.pumpTask, {}, { conversationId: this.root.id, ownership: { kind: "conversation" }, background: true }));
    });
    else if (stored.pumpTaskId) await this.updateLedger(l => { delete l.pumpTaskId; });
    const watch = this.board ? (await this.harness.watchDoc(VisibleDoc, this.root.id, ctx))! : (await this.harness.watchDoc(LedgerDoc, this.root.id, ctx))!;
    this.watches.push(watch);
    this.emitAgentEvent({
      type: "ready",
      version: 2,
      storage: sessionDatabasePath(this.options.dataDir),
      seq: watch.value.seq,
    });
    this.localAgents.detect();
    this.publish(this.board ? await this.ledgerSnapshot() : watch.value as Ledger);
    if (this.options.modelSettings && this.localAgents.statuses().some(a => a.supported && a.installed)) {
      void this.localAgents.refresh(undefined, this.connectorShutdown.signal)
        .then(async () => {
          if (!this.closing) this.publish(await this.ledgerSnapshot());
        })
        .catch(() => {});
    }
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      for (const s of this.deltaSeqs) {
        if (s < call.value.seq) this.deltaSeqs.delete(s);
      }
      if (this.deltaSeqs.delete(call.value.seq)) {
        this.lastPublishedSeq = Math.max(this.lastPublishedSeq, call.value.seq);
        return;
      }
      if (call.value.seq > this.lastPublishedSeq) {
        if (this.board && "workId" in call.value && call.value.workId && call.value.previous === this.lastPublishedSeq) {
          const change = call.value;
          const work = await this.root.commit(async tx => (await tx.doc(VisibleDoc, this.root.id)).seq === change.seq ? copy(await this.board!.work(tx, change.workId)) : undefined, ctx);
          if (work && this.lastPublishedSeq === change.previous) {
            this.lastPublishedSeq = change.seq;
            this.emitAgentEvent({ type: "work.updated", work, seq: change.seq });
            return;
          }
        }
        const current = this.board ? await this.ledgerSnapshot() : call.value as Ledger;
        if (current.seq > this.lastPublishedSeq) this.publish(current);
      }
    });
    this.skills.watch(() => {
      if (this.closing) return;
      void this.ledgerSnapshot()
        .then((latest) => {
          if (!this.closing) this.publish(latest);
        })
        .catch(() => {});
    });
    this.pumpEnabled = this.options.pumpMode !== "durable";
    this.pumpWatch = this.harness.observeCommits({
      advance: ({ changes }) => {
        if (this.board) {
          this.board.onCommit(changes as readonly { type: string; record?: { kind?: string } }[]);
          for (const c of changes) {
            if (c.type !== "document" || c.kind !== "change" || c.record.kind !== VisibleDoc.definition.kind) continue;
            const { seq, previous, workId } = c.value;
            if (typeof seq !== "number") continue;
            const work = this.board.pendingWorks.get(seq);
            this.board.pendingWorks.delete(seq);
            if (work && work.id === workId && previous === this.lastPublishedSeq) {
              this.lastPublishedSeq = seq;
              this.emitAgentEvent({ type: "work.updated", work, seq });
            }
          }
        }
        if (changes.some(c => c.type === "entry" || (c.type === "document" &&
            (c.record.kind === LedgerDoc.definition.kind || c.record.kind === CoreDoc.definition.kind || c.record.kind.startsWith("deepbot.board.workflow-") || c.record.kind === LiveDoc.definition.kind)))) this.wakePump();
      },
      end: () => this.stopPump(),
    });
    this.harness.resume();
    this.wakePump();
  }
  publish(l: Readonly<Ledger>) {
    this.lastPublishedSeq = l.seq;
    this.emitAgentEvent({
      type: "snapshot",
      snapshot: {
        ...(this.board ? l.data : copy(l.data)),
        localAgents: this.localAgents.statuses(),
        skills: this.skills.entries(),
        skillsFolder: this.skills.root,
      },
      seq: l.seq,
    });
  }
  private async draft(tx: Tx): Promise<Ledger> {
    return (await tx.doc(LedgerDoc, this.root.id)) as Ledger;
  }
  async ledgerSnapshot(): Promise<Readonly<Ledger>> {
    if (this.board) {
      const cached = await this.board.snapshotCached(this.harness, ctx);
      if (cached) return cached;
      return this.root.commit(async tx => copy(await this.board!.view(tx, false)), ctx);
    }
    return (await this.harness.snapshot(LedgerDoc, this.root.id, ctx))!;
  }
  async ledger(): Promise<Ledger> {
    if (this.board) return this.root.commit(async tx => copy(await this.board!.view(tx, true)), ctx);
    return copy(await this.ledgerSnapshot());
  }
  async readLedger(read: DocumentReader, context: Context) {
    if (this.board) return this.board.snapshotCached(read, context);
    if (this.root) return read.snapshot(LedgerDoc, this.root.id, context);
    return undefined;
  }
  async sequence() {
    if (this.board) return (await this.harness.snapshot(VisibleDoc, this.root.id, ctx))!.seq;
    return (await this.ledgerSnapshot()).seq;
  }
  async connectorPolicy() {
    const { permissions, connectedFolders } = (await this.ledgerSnapshot()).data.settings;
    return { permissions, connectedFolders };
  }
  async mcpSettings(id: string, requestId: string) {
    const l = await this.ledgerSnapshot();
    const policy = l.mcpPolicies?.find(item => item.id === id);
    return {
      policy: policy ? copy(policy) : undefined,
      previous: Object.hasOwn(l.requests, requestId) ? l.requests[requestId] : undefined,
      botIds: l.data.bots.map(bot => bot.id),
    };
  }
  async mcpInvocationAllowed(id: string, revision: string | undefined, conversationId: string) {
    const l = await this.readLedger(this.harness, ctx);
    if (!l) return false;
    const policy = l.mcpPolicies?.find(item => item.id === id);
    const botId = mcpConversationBot(l, conversationId);
    return !!(policy?.enabled && policy.revision === revision && botId && policy.botIds.includes(botId));
  }
  async activeAssignmentPermissions(assignmentId: string) {
    const { assignments, works, settings } = (await this.ledgerSnapshot()).data;
    if (assignments.some(a => a.id === assignmentId && a.state === "running") &&
        works.some(w => w.state === "open" && w.assignmentId === assignmentId)) return copy(settings.permissions);
    return undefined;
  }
  async activeApprovalContext(assignmentId: string): Promise<ActiveApprovalContext | undefined> {
    const l = await this.ledgerSnapshot();
    const assignment = l.data.assignments.find(a => a.id === assignmentId && a.state === "running");
    if (!assignment) return undefined;
    const work = l.data.works.find(w => w.id === assignment.workId && w.state === "open" && w.assignmentId === assignmentId);
    if (!work) return undefined;
    const bot = l.data.bots.find(b => b.id === work.ownerBotId);
    if (!bot) return undefined;
    let policy = { ...DEFAULT_BOT_APPROVAL_POLICY };
    if (bot.approvalPolicy) {
      try {
        policy = normalizeBotApprovalPolicy(bot.approvalPolicy);
      } catch {
        // Corrupted persisted policy falls back to manual rather than weakening enforcement.
        policy = { ...DEFAULT_BOT_APPROVAL_POLICY };
      }
    }
    const autoApprovedCountInWork = work.botApprovals?.length ?? 0;
    const cutoff = Date.now() - 10 * 60_000;
    const autoApprovedCountRecent10m = l.data.works
      .filter(w => w.ownerBotId === bot.id && w.updatedAt >= cutoff)
      .reduce((sum, w) => sum + (w.botApprovals?.length ?? 0), 0);
    return {
      botId: bot.id,
      workId: work.id,
      cwd: assignment.brief.cwd || work.cwd,
      workspace: bot.workspace,
      allowedRoots: this.rootsOf(bot, l),
      permissions: copy(l.data.settings.permissions),
      policy,
      requestedBy: work.requestedBy ?? "me",
      ...(work.guestTouched ? { guestTouched: true } : {}),
      t3RequireApproval: Boolean(work.t3RequireApproval),
      autoApprovedCountInWork,
      autoApprovedCountRecent10m,
    };
  }
  async sessionConversation(id: string | undefined) {
    if (id) return this.harness.conversation(Number(id) as ConversationId, ctx);
    return undefined;
  }
  async sessionLive(id: string | undefined) {
    if (id) return this.harness.snapshot(LiveDoc, Number(id) as ConversationId, ctx);
    return undefined;
  }
  async sessionSubmissionStatus(id: string) {
    return (await this.harness.submission(Number(id) as SubmissionId, ctx))?.status(ctx);
  }
  sessionEntry(id: EntryId) {
    return this.root.commit(tx => tx.entry(id), ctx);
  }
  private rememberChunkHints(threadId: string, chunkIndex: number, messages: readonly Message[]) {
    if (this.messageChunkHint.size > 4096) this.messageChunkHint.clear();
    for (const m of messages) this.messageChunkHint.set(m.id, { threadId, chunkIndex });
  }
  private syncThreadHistorySummary(l: Ledger) {
    const archived = l.messageArchives ?? {};
    const oldestLive = new Map<string, string>();
    const threadIds = new Set<string>();
    for (const t of l.data.threads) threadIds.add(t.id);
    for (const id of Object.keys(archived)) threadIds.add(id);
    for (const m of l.data.messages) {
      threadIds.add(m.threadId);
      if (!oldestLive.has(m.threadId)) oldestLive.set(m.threadId, m.id);
    }
    const next: Record<string, ThreadHistorySummary> = {};
    for (const threadId of threadIds) {
      const archivedCount = archived[threadId]?.archivedCount ?? 0;
      const oldestMessageId = oldestLive.get(threadId);
      next[threadId] = {
        hasMore: archivedCount > 0,
        archivedCount,
        ...(oldestMessageId ? { oldestMessageId } : {}),
      };
    }
    if (JSON.stringify(l.data.threadHistory ?? {}) !== JSON.stringify(next)) {
      l.data.threadHistory = next;
    }
  }
  private async archiveOverflowMessages(tx: Tx, l: Ledger) {
    let needsBackfill = false;
    for (const m of l.data.messages) {
      if (m.replyTo && m.replyText === undefined) {
        needsBackfill = true;
        break;
      }
    }
    const messages = needsBackfill ? l.data.messages.map((m) => copy(m)) : l.data.messages;
    if (needsBackfill) {
      const byThread = new Map<string, Map<string, Message>>();
      for (const m of messages) {
        let map = byThread.get(m.threadId);
        if (!map) {
          map = new Map();
          byThread.set(m.threadId, map);
        }
        map.set(m.id, m);
      }
      for (const m of messages) {
        if (!m.replyTo || m.replyText !== undefined) continue;
        const target = byThread.get(m.threadId)?.get(m.replyTo);
        const preview = target ? replyPreviewText(target) : undefined;
        if (preview) m.replyText = preview;
      }
    }
    const counts = new Map<string, number>();
    for (const m of messages) counts.set(m.threadId, (counts.get(m.threadId) ?? 0) + 1);
    const overflowByThread = new Map<string, Message[]>();
    for (const [threadId, count] of counts) {
      if (count > CHAT_RECENT_WINDOW) overflowByThread.set(threadId, []);
    }
    if (overflowByThread.size > 0) {
      const remainingOverflow = new Map<string, number>();
      for (const threadId of overflowByThread.keys()) {
        remainingOverflow.set(threadId, counts.get(threadId)! - CHAT_RECENT_WINDOW);
      }
      const kept: Message[] = [];
      for (const m of messages) {
        const rem = remainingOverflow.get(m.threadId) ?? 0;
        if (rem > 0) {
          overflowByThread.get(m.threadId)!.push(m);
          remainingOverflow.set(m.threadId, rem - 1);
        } else {
          kept.push(m);
        }
      }
      l.data.messages = copy(kept);
      const nextArchives: Record<string, ThreadArchiveMeta> = l.messageArchives
        ? copy(l.messageArchives)
        : {};
      for (const [threadId, overflow] of overflowByThread) {
        const meta: ThreadArchiveMeta = nextArchives[threadId]
          ? { ...nextArchives[threadId]! }
          : { chunkCount: 0, archivedCount: 0, lastChunkSize: 0 };
        let idx = 0;
        while (idx < overflow.length) {
          const appendToLast = meta.chunkCount > 0 && meta.lastChunkSize < CHAT_HISTORY_PAGE_SIZE;
          const chunkIndex = appendToLast ? meta.chunkCount - 1 : meta.chunkCount;
          const take = appendToLast ? CHAT_HISTORY_PAGE_SIZE - meta.lastChunkSize : CHAT_HISTORY_PAGE_SIZE;
          const slice = overflow.slice(idx, idx + take);
          const chunkDoc = await tx.doc(
            MessageArchivePageDoc,
            this.root.id,
            messageArchiveKey(threadId, chunkIndex),
            null,
          );
          chunkDoc.messages = appendToLast ? [...copy(chunkDoc.messages), ...copy(slice)] : copy(slice);
          if (!appendToLast) meta.chunkCount += 1;
          meta.lastChunkSize = chunkDoc.messages.length;
          meta.archivedCount += slice.length;
          this.rememberChunkHints(threadId, chunkIndex, slice);
          idx += slice.length;
        }
        nextArchives[threadId] = meta;
      }
      l.messageArchives = nextArchives;
    } else if (needsBackfill) {
      l.data.messages = messages;
    }
    this.pruneLedgerRequests(l);
    this.syncThreadHistorySummary(l);
  }
  private recordDeltaCommit(seqBefore: number, seqAfter: number): boolean {
    if (seqAfter <= seqBefore) return false;
    if (seqBefore === this.lastPublishedSeq || this.deltaSeqs.has(seqBefore)) {
      this.deltaSeqs.add(seqAfter);
      return true;
    }
    return false;
  }
  private async archiveOverflowForThread(
    tx: Tx,
    l: Ledger,
    threadId: string,
  ): Promise<ThreadHistorySummary | undefined> {
    const indices: number[] = [];
    for (let i = 0; i < l.data.messages.length; i++) {
      if (l.data.messages[i]!.threadId === threadId) indices.push(i);
    }
    if (indices.length > CHAT_RECENT_WINDOW) {
      const overflowCount = indices.length - CHAT_RECENT_WINDOW;
      const overflowIndices = indices.slice(0, overflowCount);
      const overflow = overflowIndices.map((idx) => copy(l.data.messages[idx]!));
      if (overflow.some((m) => m.replyTo && m.replyText === undefined)) {
        const byId = new Map<string, Message>();
        for (const idx of indices) {
          const msg = l.data.messages[idx]!;
          byId.set(msg.id, msg);
        }
        for (const m of overflow) {
          if (!m.replyTo || m.replyText !== undefined) continue;
          const target = byId.get(m.replyTo);
          const preview = target ? replyPreviewText(target) : undefined;
          if (preview) m.replyText = preview;
        }
      }
      for (let i = overflowIndices.length - 1; i >= 0; i--) {
        l.data.messages.splice(overflowIndices[i]!, 1);
      }
      if (!l.messageArchives) l.messageArchives = {};
      if (!l.messageArchives[threadId]) {
        l.messageArchives[threadId] = { chunkCount: 0, archivedCount: 0, lastChunkSize: 0 };
      }
      const meta = l.messageArchives[threadId]!;
      let idx = 0;
      while (idx < overflow.length) {
        const appendToLast = meta.chunkCount > 0 && meta.lastChunkSize < CHAT_HISTORY_PAGE_SIZE;
        const chunkIndex = appendToLast ? meta.chunkCount - 1 : meta.chunkCount;
        const take = appendToLast ? CHAT_HISTORY_PAGE_SIZE - meta.lastChunkSize : CHAT_HISTORY_PAGE_SIZE;
        const slice = overflow.slice(idx, idx + take);
        const chunkDoc = await tx.doc(
          MessageArchivePageDoc,
          this.root.id,
          messageArchiveKey(threadId, chunkIndex),
          null,
        );
        chunkDoc.messages = appendToLast ? [...copy(chunkDoc.messages), ...slice] : slice;
        if (!appendToLast) meta.chunkCount += 1;
        meta.lastChunkSize = chunkDoc.messages.length;
        meta.archivedCount += slice.length;
        this.rememberChunkHints(threadId, chunkIndex, slice);
        idx += slice.length;
      }
    }
    this.pruneLedgerRequests(l);
    const archivedCount = l.messageArchives?.[threadId]?.archivedCount ?? 0;
    const oldestMessageId = l.data.messages.find((m) => m.threadId === threadId)?.id;
    const summary: ThreadHistorySummary = {
      hasMore: archivedCount > 0,
      archivedCount,
      ...(oldestMessageId ? { oldestMessageId } : {}),
    };
    if (!l.data.threadHistory) l.data.threadHistory = {};
    const prev = l.data.threadHistory[threadId];
    if (
      !prev ||
      prev.hasMore !== summary.hasMore ||
      prev.archivedCount !== summary.archivedCount ||
      prev.oldestMessageId !== summary.oldestMessageId
    ) {
      l.data.threadHistory[threadId] = summary;
      return copy(summary);
    }
    return undefined;
  }
  private pruneLedgerRequests(l: Ledger) {
    const keys = Object.keys(l.requests);
    if (keys.length <= MAX_RECENT_LEDGER_REQUESTS) return;
    const pinned = new Set<string>();
    for (const m of l.data.messages) pinned.add(m.requestId);
    let nonPinnedCount = 0;
    for (const key of keys) {
      if (key.startsWith("review:") || pinned.has(key)) pinned.add(key);
      else nonPinnedCount++;
    }
    if (nonPinnedCount <= MAX_RECENT_LEDGER_REQUESTS) return;
    let skip = nonPinnedCount - MAX_RECENT_LEDGER_REQUESTS;
    const nextRequests: Record<string, string> = {};
    for (const key of keys) {
      if (!pinned.has(key) && skip > 0) {
        skip--;
        continue;
      }
      nextRequests[key] = l.requests[key]!;
    }
    l.requests = nextRequests;
  }
  async findMessage(messageId: string, threadId?: string): Promise<Message | undefined> {
    const l = await this.ledgerSnapshot();
    const live = l.data.messages.find(m => m.id === messageId && (threadId === undefined || m.threadId === threadId));
    if (live) return copy(live);
    const hint = this.messageChunkHint.get(messageId);
    if (hint && (threadId === undefined || hint.threadId === threadId)) {
      const chunk = await this.harness.snapshot(
        MessageArchivePageDoc,
        this.root.id,
        messageArchiveKey(hint.threadId, hint.chunkIndex),
        ctx,
      );
      const hit = chunk?.messages.find(m => m.id === messageId);
      if (hit) return copy(hit);
    }
    const archives = l.messageArchives ?? {};
    const entries = threadId !== undefined
      ? (archives[threadId] ? [[threadId, archives[threadId]!] as const] : [])
      : Object.entries(archives);
    for (const [tid, meta] of entries) {
      for (let chunkIndex = meta.chunkCount - 1; chunkIndex >= 0; chunkIndex--) {
        const chunk = await this.harness.snapshot(
          MessageArchivePageDoc,
          this.root.id,
          messageArchiveKey(tid, chunkIndex),
          ctx,
        );
        if (!chunk) continue;
        this.rememberChunkHints(tid, chunkIndex, chunk.messages);
        const hit = chunk.messages.find(m => m.id === messageId);
        if (hit) return copy(hit);
      }
    }
    return undefined;
  }
  async readThreadHistory(threadId: string, beforeMessageId?: string, limit?: number) {
    return this.historyFrom(await this.ledgerSnapshot(), threadId, beforeMessageId, limit);
  }

  async readPeerThreadHistory(threadId: string, beforeMessageId: string | undefined, limit: number,
    authorize: (bot: Bot | undefined, seq: number) => void, guest?: GuestPrincipal) {
    const board = this.board;
    if (board) {
      let authFailed = false;
      try {
        return await this.root.commit(async tx => {
          const { core, seq, bot } = await board.chatHeader(tx, threadId);
          try { authorize(bot ? copy(bot) : undefined, seq); } catch (e) { authFailed = true; throw e; }
          const data = await board.chatData(tx, threadId, core);
          return this.historyFrom({ seq, data, ...(core.messageArchives ? { messageArchives: core.messageArchives } : {}) }, threadId, beforeMessageId, limit,
            chunkIndex => tx.doc(MessageArchivePageDoc, this.root.id, messageArchiveKey(threadId, chunkIndex), null), guest);
        }, ctx);
      } catch (e) {
        if (authFailed) throw e;
        // If a narrow read can't establish the projection, retry from the legacy ledger, including ownership.
      }
    }
    const l = await this.ledgerSnapshot();
    authorize(l.data.bots.find(b => b.threadId === threadId), l.seq);
    return this.historyFrom(l, threadId, beforeMessageId, limit, undefined, guest);
  }

  private async historyFrom(l: ThreadHistoryView, threadId: string, beforeMessageId?: string, limit?: number,
    readChunk = (chunkIndex: number): Promise<{ readonly messages: readonly Message[] } | undefined> =>
      this.harness.snapshot(MessageArchivePageDoc, this.root.id, messageArchiveKey(threadId, chunkIndex), ctx),
    guest?: GuestPrincipal,
  ): Promise<{ messages: Message[]; hasMore: boolean; nextCursor?: string; attentions: Attention[]; seq: number; run?: ThreadRunState; runError?: string }> {
    if (!l.data.threads.some(t => t.id === threadId)) throw new Error("会话不存在");
    const pageSize = Math.min(
      CHAT_HISTORY_MAX_PAGE_SIZE,
      Math.max(1, limit !== undefined && Number.isFinite(limit) ? Math.trunc(limit) : CHAT_HISTORY_PAGE_SIZE),
    );
    const meta = l.messageArchives?.[threadId];
    const live = l.data.messages.filter(m => m.threadId === threadId);
    if (guest) {
      assertGuestThread(guest, guest.botId, threadId);
      let pastCursor = !beforeMessageId;
      const selected: Message[] = [];
      const scan = (messages: readonly Message[]) => {
        for (let index = messages.length - 1; index >= 0 && selected.length <= pageSize; index--) {
          const message = messages[index]!;
          if (!pastCursor) pastCursor = message.id === beforeMessageId && messageVisibleToGuest(guest, message, l.data.attentions);
          else if (messageVisibleToGuest(guest, message, l.data.attentions)) selected.push(message);
        }
      };
      scan(live);
      const hint = beforeMessageId && !pastCursor ? this.messageChunkHint.get(beforeMessageId) : undefined;
      const start = hint?.threadId === threadId && hint.chunkIndex < (meta?.chunkCount ?? 0) ? hint.chunkIndex : (meta?.chunkCount ?? 0) - 1;
      for (let index = start; index >= 0 && selected.length <= pageSize; index--) {
        if (!guest.active()) throw shareUnavailable();
        const page = await readChunk(index);
        if (!page) continue;
        this.rememberChunkHints(threadId, index, page.messages);
        scan(page.messages);
      }
      const messages = selected.slice(0, pageSize).reverse(), nextCursor = messages[0]?.id;
      return { messages: copy(messages), hasMore: selected.length > pageSize, ...(nextCursor ? { nextCursor } : {}),
        attentions: threadAttentionsForPage(l, threadId, messages, !beforeMessageId), seq: l.seq,
        ...(!beforeMessageId ? { run: { typing: Boolean(l.data.typing[threadId]) } } : {}) };
    }
    if (!beforeMessageId) {
      const slice = live.slice(-pageSize);
      const hasMore = live.length > slice.length || (meta?.archivedCount ?? 0) > 0;
      const chatActivity = l.data.chatActivity?.[threadId];
      const chatTools = l.data.chatTools?.[threadId];
      return {
        messages: copy(slice),
        hasMore,
        ...(slice[0] ? { nextCursor: slice[0].id } : {}),
        attentions: threadAttentionsForPage(l, threadId, slice, true),
        seq: l.seq,
        ...(l.data.errors[threadId] ? { runError: l.data.errors[threadId] } : {}),
        // The run state at this page's seq, so a viewer opening the chat mid-reply starts where the owner is.
        run: {
          typing: Boolean(l.data.typing[threadId]),
          ...(chatActivity ? { chatActivity } : {}),
          ...(chatTools ? { chatTools: copy(chatTools) } : {}),
        },
      };
    }
    let collected: Message[] = [];
    let foundCursor = false;
    const liveIdx = live.findIndex(m => m.id === beforeMessageId);
    if (liveIdx >= 0) {
      const olderLive = live.slice(0, liveIdx);
      if (olderLive.length >= pageSize) {
        const slice = olderLive.slice(olderLive.length - pageSize);
        const hasMore = olderLive.length > slice.length || (meta?.archivedCount ?? 0) > 0;
        return {
          messages: copy(slice),
          hasMore,
          ...(slice[0] ? { nextCursor: slice[0].id } : {}),
          attentions: threadAttentionsForPage(l, threadId, slice, false),
          seq: l.seq,
        };
      }
      collected = [...olderLive];
      foundCursor = true;
    }
    if (!meta || meta.chunkCount === 0) {
      return {
        messages: copy(collected),
        hasMore: false,
        ...(collected[0] ? { nextCursor: collected[0].id } : {}),
        attentions: threadAttentionsForPage(l, threadId, collected, false),
        seq: l.seq,
      };
    }
    const hint = !foundCursor ? this.messageChunkHint.get(beforeMessageId) : undefined;
    const startChunk = !foundCursor && hint && hint.threadId === threadId && hint.chunkIndex >= 0 && hint.chunkIndex < meta.chunkCount
      ? hint.chunkIndex
      : meta.chunkCount - 1;
    let hasMore = false;
    for (let chunkIndex = startChunk; chunkIndex >= 0; chunkIndex--) {
      const chunk = await readChunk(chunkIndex);
      if (!chunk) continue;
      this.rememberChunkHints(threadId, chunkIndex, chunk.messages);
      let candidates: readonly Message[];
      if (!foundCursor) {
        const pos = chunk.messages.findIndex(m => m.id === beforeMessageId);
        if (pos < 0) continue;
        foundCursor = true;
        candidates = chunk.messages.slice(0, pos);
      } else {
        candidates = chunk.messages;
      }
      const need = pageSize - collected.length;
      if (candidates.length >= need) {
        const slice = candidates.slice(candidates.length - need);
        collected = [...slice, ...collected];
        hasMore = candidates.length > need || chunkIndex > 0;
        break;
      }
      collected = [...candidates, ...collected];
      if (chunkIndex === 0) hasMore = false;
    }
    return {
      messages: copy(collected),
      hasMore,
      ...(collected[0] ? { nextCursor: collected[0].id } : {}),
      attentions: threadAttentionsForPage(l, threadId, collected, false),
      seq: l.seq,
    };
  }
  async searchThreadMessages(threadId: string, terms: readonly string[], limit: number): Promise<Message[]> {
    const l = await this.ledgerSnapshot();
    const matches = (m: Message) => !terms.length || terms.some(t =>
      m.text.toLowerCase().includes(t) || m.files?.some(file => file.name.toLowerCase().includes(t)));
    const found: Message[] = [];
    const live = l.data.messages.filter(m => m.threadId === threadId);
    for (let i = live.length - 1; i >= 0 && found.length < limit; i--) {
      if (matches(live[i]!)) found.push(copy(live[i]!));
    }
    const meta = l.messageArchives?.[threadId];
    if (meta && found.length < limit) {
      for (let chunkIndex = meta.chunkCount - 1; chunkIndex >= 0 && found.length < limit; chunkIndex--) {
        const chunk = await this.harness.snapshot(
          MessageArchivePageDoc,
          this.root.id,
          messageArchiveKey(threadId, chunkIndex),
          ctx,
        );
        if (!chunk) continue;
        this.rememberChunkHints(threadId, chunkIndex, chunk.messages);
        for (let i = chunk.messages.length - 1; i >= 0 && found.length < limit; i--) {
          if (matches(chunk.messages[i]!)) found.push(copy(chunk.messages[i]!));
        }
      }
    }
    return found;
  }
  async sayMessage(input: {
    botId: string;
    threadId: string;
    text: string;
    requestId: string;
    workId?: string;
    workTitle?: string;
    hostedImages?: Record<string, HostedMessageImage>;
  }) {
    let deltaCandidateSeq: number | undefined;
    let commit:
      | { seq: number; coveredByDelta: boolean; delta: Extract<EventPayload, { type: "thread.delta" }> }
      | undefined;
    try {
      commit = await this.root.commit(tx => this.editLedger(tx, async (l) => {
        const seqBefore = l.seq;
        const m = addMessage(l, {
          threadId: input.threadId,
          author: { kind: "bot", id: input.botId },
          kind: "text",
          text: input.text,
          requestId: input.requestId,
          ...(input.workId ? { workId: input.workId, ...(input.workTitle ? { workTitle: input.workTitle } : {}) } : {}),
          ...(input.hostedImages ? { hostedImages: input.hostedImages } : {}),
        });
        clearThreadActivity(l, input.threadId);
        const threadHistory = await this.archiveOverflowForThread(tx, l, input.threadId);
        const bot = l.data.bots.find(b => b.threadId === input.threadId);
        const nextAct = l.data.chatActivity?.[input.threadId];
        const nextTools = l.data.chatTools?.[input.threadId];
        const coveredByDelta = this.recordDeltaCommit(seqBefore, l.seq);
        if (coveredByDelta) deltaCandidateSeq = l.seq;
        return {
          seq: l.seq,
          coveredByDelta,
          delta: {
            type: "thread.delta" as const,
            threadId: input.threadId,
            messages: [copy(m)],
            typing: Boolean(l.data.typing[input.threadId]),
            ...(nextAct ? { chatActivity: nextAct } : {}),
            ...(nextTools ? { chatTools: copy(nextTools) } : {}),
            ...(threadHistory ? { threadHistory } : {}),
            ...(bot?.lastReplyAt === undefined ? {} : { lastReplyAt: bot.lastReplyAt }),
          },
        };
      }, false), ctx);
      this.board?.commitCache();
    } catch (error) {
      if (deltaCandidateSeq !== undefined) this.deltaSeqs.delete(deltaCandidateSeq);
      throw error;
    }
    if (commit) {
      if (commit.coveredByDelta) this.lastPublishedSeq = Math.max(this.lastPublishedSeq, commit.seq);
      this.emitAgentEvent({ ...commit.delta, seq: commit.seq });
    }
  }
  async reactToMessage(threadId: string, messageId: string, emoji: string) {
    let deltaCandidateSeq: number | undefined;
    let commit:
      | { seq: number; coveredByDelta: boolean; delta: Extract<EventPayload, { type: "thread.delta" }> }
      | undefined;
    try {
      commit = await this.mutateState(async (l, tx) => {
        const seqBefore = l.seq;
        const live = l.data.messages.find(m => m.id === messageId && m.threadId === threadId);
        if (live) {
          live.reactions = [...new Set([...(live.reactions ?? []), emoji])];
          clearThreadActivity(l, threadId);
          changed(l);
          const coveredByDelta = this.recordDeltaCommit(seqBefore, l.seq);
          if (coveredByDelta) deltaCandidateSeq = l.seq;
          const nextAct = l.data.chatActivity?.[threadId];
          const nextTools = l.data.chatTools?.[threadId];
          return {
            seq: l.seq,
            coveredByDelta,
            delta: {
              type: "thread.delta" as const,
              threadId,
              messages: [copy(live)],
              typing: Boolean(l.data.typing[threadId]),
              ...(nextAct ? { chatActivity: nextAct } : {}),
              ...(nextTools ? { chatTools: copy(nextTools) } : {}),
            },
          };
        }
        const meta = l.messageArchives?.[threadId];
        if (!meta || meta.chunkCount === 0) throw new Error("消息不存在");
        const hint = this.messageChunkHint.get(messageId);
        const tryIndices = [
          ...(hint && hint.threadId === threadId && hint.chunkIndex >= 0 && hint.chunkIndex < meta.chunkCount ? [hint.chunkIndex] : []),
          ...Array.from({ length: meta.chunkCount }, (_, idx) => meta.chunkCount - 1 - idx).filter(idx => !hint || hint.threadId !== threadId || idx !== hint.chunkIndex),
        ];
        for (const chunkIndex of tryIndices) {
          const chunk = await tx.doc(MessageArchivePageDoc, this.root.id, messageArchiveKey(threadId, chunkIndex), null);
          const archived = chunk.messages.find(m => m.id === messageId && m.threadId === threadId);
          if (archived) {
            chunk.messages = chunk.messages.map(m =>
              m.id === messageId ? { ...m, reactions: [...new Set([...(m.reactions ?? []), emoji])] } : m,
            );
            changed(l);
            return undefined;
          }
        }
        throw new Error("消息不存在");
      });
    } catch (error) {
      if (deltaCandidateSeq !== undefined) this.deltaSeqs.delete(deltaCandidateSeq);
      throw error;
    }
    if (commit) {
      if (commit.coveredByDelta) this.lastPublishedSeq = Math.max(this.lastPublishedSeq, commit.seq);
      this.emitAgentEvent({ ...commit.delta, seq: commit.seq });
    }
  }
  async updateLedger<T>(fn: (l: Ledger, tx: Tx) => T | Promise<T>): Promise<T> {
    const result = await this.root.commit(tx => this.editLedger(tx, fn), ctx);
    this.board?.commitCache();
    return result;
  }
  private async editLedger<T>(tx: Tx, fn: (l: Ledger, tx: Tx) => T | Promise<T>, history = false): Promise<T> {
    if (this.board) return this.board.edit(tx, history, fn);
    return fn(await this.draft(tx), tx);
  }
  async mutate<T>(fn: (l: Ledger, tx: Tx) => T | Promise<T>): Promise<T> {
    return this.mutateState(fn, true);
  }
  async mutateState<T>(fn: (l: Ledger, tx: Tx) => T | Promise<T>, history = false): Promise<T> {
    if (this.board) {
      const result = await this.root.commit(tx => this.board!.edit(tx, history, async (l, tx) => {
        const out = await fn(l, tx);
        await this.archiveOverflowMessages(tx, l);
        return out;
      }), ctx);
      this.board.commitCache();
      return result;
    }
    return this.root.commit(async (tx) => {
      // Chord clones values on insertion. Edit one ordinary object graph, then publish it
      // atomically so references to newly inserted work/assignment records remain coherent.
      const draft = await this.draft(tx);
      const before = JSON.stringify(draft);
      const next = JSON.parse(before) as Ledger;
      const result = await fn(next, tx);
      if (JSON.stringify(next) !== before) {
        await this.archiveOverflowMessages(tx, next);
        Object.assign(draft, copy(next));
      }
      return result;
    }, ctx);
  }
  defaultBot(input: Partial<Bot> & { id: string; name: string }, l: Ledger): Bot {
    return {
      threadId: `dm:${input.id}`,
      shape: "flower",
      color: "#F4B860",
      instructions: "",
      modelConfigId: l.data.defaultModelConfigId,
      maxConcurrent: DEFAULT_BOT_MAX_CONCURRENT,
      folders: [],
      ...input,
      // The workspace always follows the data root; the host cannot move it.
      workspace: this.workspaceOf(input.id),
    };
  }
  /** `<data root>/bots/<botId>/workspace`: where work unrelated to a project runs. */
  workspaceOf(botId: string) {
    return join(this.options.dataDir, "bots", botId.replace(/[^a-zA-Z0-9_-]/g, "_"), "workspace");
  }
  private async localExecutorEnvironment() {
    const local = this.dispatchers.get("t3code");
    return local instanceof T3CodeConnector ? local.attachmentEnvironment(false) : undefined;
  }
  private async dispatchFilePaths(work: Work, dispatcher: DispatchPort, sources?: readonly string[]) {
    if (!sources?.length) return [];
    const files = new Map<string, ChatFile>();
    for (const id of new Set(sources)) {
      const message = await this.findMessage(id, work.threadId);
      const quoted = message?.replyTo ? await this.findMessage(message.replyTo, work.threadId) : undefined;
      for (const file of [...(message?.files ?? []), ...(quoted?.files ?? [])]) {
        files.set(JSON.stringify([file.id, file.name]), file);
      }
    }
    if (!files.size) return [];
    const workspace = this.workspaceOf(work.ownerBotId), attachments = [...files.values()];
    const remote = dispatcher instanceof T3CodeConnector ? await dispatcher.attachmentEnvironment(true) : undefined;
    const local = remote ? await this.localExecutorEnvironment().catch(() => undefined) : undefined;
    return remote && remote !== local
      ? this.multihost.transferDispatchFiles(remote, work.ownerBotId, attachments, file => transferChatFile(workspace, file))
      : attachments.map(file => savedChatFilePath(workspace, file));
  }
  sharedFolder() {
    return join(this.options.dataDir, "shared");
  }
  tmpFolder() {
    return join(this.options.dataDir, "tmp");
  }
  async cleanTmpIfIdle() {
    const l = await this.ledgerSnapshot().catch(() => undefined);
    if (!l) return;
    if (l.data.assignments.some((a) => a.assignee === "self" && a.state !== "ended")) return;
    if (l.effects.some(e => e.kind === "cancel" && l.data.assignments.some(a => a.id === e.assignmentId && a.assignee === "self"))) return;
    const entries = await readdir(this.tmpFolder()).catch(() => []);
    await Promise.all(
      entries.map((name) =>
        rm(join(this.tmpFolder(), name), { recursive: true, force: true }).catch(() => {}),
      ),
    );
  }
  /** Dispatch capabilities of "self" or a dispatch connector. */
  capabilitiesOf(assignee: string): DispatchCapabilities | undefined {
    return this.dispatchers.get(assignee)?.capabilities();
  }
  resolveModel(bot: Readonly<Bot>, l: Readonly<Ledger>) {
    const config = l.data.modelConfigs.find(c => c.id === bot.modelConfigId);
    if (!config) throw new Error("Bot 的模型配置不存在，请在设置中重新选择");
    const provider = this.options.modelSettings?.providerId(config.id) ?? config.provider;
    const window =
      this.options.models
        .getProvider(provider)
        ?.getModels()
        .find((m) => m.id === config.model)?.contextWindow || 128000;
    this.compactionOverrides.set(`${provider}/${config.model}`, compactionForWindow(window));
    return { provider, modelId: config.model };
  }
  frontAgent(bot: Bot, l: Ledger) {
    const baseModel = this.resolveModel(bot, l);
    let model = baseModel;
    if (bot.thinkingLevel !== undefined) {
      const baseProvider = this.options.models.getProvider(baseModel.provider);
      if (baseProvider) {
        const alias = `front:${bot.id}:${baseModel.provider}`;
        const wantReasoning = bot.thinkingLevel !== "off";
        const adjust = (m: Model<Api>): Model<Api> => {
          const window = m.contextWindow || 128000;
          this.compactionOverrides.set(`${alias}/${m.id}`, compactionForWindow(window));
          const maxTokens =
            m.api === "anthropic-messages" && wantReasoning && m.maxTokens <= 16384
              ? Math.max(m.maxTokens, Math.min(64000, Math.floor(window / 2)))
              : m.maxTokens;
          return { ...m, provider: alias, maxTokens, reasoning: m.reasoning || wantReasoning };
        };
        for (const m of baseProvider.getModels()) adjust(m);
        const models = () => baseProvider.getModels().map(adjust);
        this.options.models.setProvider({ ...baseProvider, id: alias, getModels: models, getAllModels: models });
        model = { provider: alias, modelId: baseModel.modelId };
      }
    }
    return {
      model,
      ...(bot.thinkingLevel !== undefined ? { thinkingLevel: bot.thinkingLevel } : {}),
      instructions: `${FRONT_INSTRUCTIONS}\n${CHAT_FILE_INSTRUCTIONS}\n你的名字是${bot.name}。你的 workspace：${bot.workspace}；公共文件夹：${this.sharedFolder()}。面向用户用事项标题，不要展示 workId、assignmentId、requestId 或内部工具编号。${bot.instructions}`,
      cwd: bot.workspace,
      extensions: [this.front, this.working, this.connectorTools, this.codemode],
      // Core tools stay function calls; connector tools are reached only through the one code mode tool.
      modelTools: [
        ...(this.front.tools ?? []),
        ...(this.working.tools?.filter((t) =>
          ["read_file", "list_files", "web_read"].includes(t.name),
        ) ?? []),
        ...(this.codemode.tools?.filter((t) => t.name === CODEMODE_TOOL_NAME) ?? []),
      ],
    };
  }
  async applyForegroundTurnLimit(conversationId: ConversationId, taskId: TaskId) {
    if (!this.root) return;
    await this.updateLedger(async (l, tx) => {
      const { run } = await tx.doc(LiveDoc, conversationId);
      if (!run || run.taskId !== taskId || run.turns !== 0) return;
      const key = String(conversationId);
      // The first generation can retry or resume. Keep its original limit through the run.
      if (l.foregroundBudgetTasks?.[key] === String(taskId)) return;
      await configure(tx, conversationId, { maxTurns: l.data.settings.foregroundMaxTurns });
      l.foregroundBudgetTasks = { ...l.foregroundBudgetTasks, [key]: String(taskId) };
    });
  }
  async putBot(tx: Tx, l: Ledger, bot: Bot) {
    const previous = l.data.bots.find((b) => b.id === bot.id);
    if (previous) {
      if (bot.threadId !== previous.threadId)
        throw new Error("Bot 的常驻会话不能变更");
      // Replace rather than merge so cleared fields (an unpinned Bot's pinnedAt) are really gone.
      l.data.bots[l.data.bots.indexOf(previous)] = bot;
    } else {
      updateMcpBotAccess(l, bot.id, true);
      const c = await tx.createConversation({
        ownership: { kind: "ownerless" },
      });
      await configure(tx, c.id, { ...this.frontAgent(bot, l), maxTurns: l.data.settings.foregroundMaxTurns });
      l.data.bots.push(bot);
      l.data.threads.push({
        id: bot.threadId,
        kind: "dm",
        members: [
          { kind: "person", id: "me" },
          { kind: "bot", id: bot.id },
        ],
        conversationId: String(c.id),
      });
    }
    changed(l);
  }
  async frontConversation(botId: string) {
    const l = await this.ledgerSnapshot();
    const b = l.data.bots.find((b) => b.id === botId);
    if (!b) throw new Error("Bot 不存在");
    const t = l.data.threads.find((t) => t.id === b.threadId)!;
    return (await this.harness.conversation(
      Number(t.conversationId) as ConversationId,
      ctx,
    ))!;
  }
  async botForConversation(conversationId: string) {
    const l = await this.ledgerSnapshot();
    const t = l.data.threads.find((t) => t.conversationId === conversationId);
    const b = l.data.bots.find((b) => b.threadId === t?.id);
    if (!b) throw new Error("不是 Bot 的前台会话");
    return b;
  }
  async workingContext(conversationId: string): Promise<WorkingContext> {
    const l = await this.ledgerSnapshot();
    const a =
      l.data.assignments.find(
        (a) => a.sessionRef?.conversationId === conversationId && a.state !== "ended",
      ) ??
      l.data.assignments.findLast(
        (a) => a.sessionRef?.conversationId === conversationId,
      );
    const t = l.data.threads.find((t) => t.conversationId === conversationId);
    const b = l.data.bots.find(
      (b) => b.threadId === t?.id || b.id === a?.brief.botId,
    );
    if (!b) throw new Error("未知执行上下文");
    return {
      workId: a?.workId ?? `foreground:${b.id}`,
      assignmentId: a?.id ?? `foreground:${b.id}`,
      cwd: a?.brief.cwd ?? b.workspace,
      roots: this.rootsOf(b, l),
      settings: l.data.settings,
    };
  }
  /** Folders a Bot may read and work in: its workspace and folders, the shared folder, the connected folders. */
  rootsOf(bot: Readonly<Bot>, l: Readonly<Ledger>) {
    return [bot.workspace, this.sharedFolder(), ...bot.folders, ...l.data.settings.connectedFolders];
  }
  async prepareOutboundHostedImages(input: {
    botId: string;
    text: string;
    workId?: string;
    guestTriggered?: boolean;
    userMessageIds?: readonly string[];
    conversationId?: string;
    piEntries?: readonly EntryRecord[];
    bridgeCalls?: readonly BridgeCallRecord[];
    extraProducedPaths?: readonly string[];
    extraOutputTexts?: readonly string[];
  }): Promise<Record<string, HostedMessageImage> | undefined> {
    if (extractMarkdownImageTargets(input.text).length === 0) return undefined;
    const l = await this.ledgerSnapshot();
    const bot = l.data.bots.find((b) => b.id === input.botId);
    if (!bot) return undefined;
    const work = input.workId ? l.data.works.find((w) => w.id === input.workId && w.ownerBotId === bot.id) : undefined;

    let guestTriggered = Boolean(
      input.guestTriggered || work?.guestTouched || (work?.requestedBy && work.requestedBy !== "me"),
    );
    if (!guestTriggered) {
      const sourceIds = new Set<string>([
        ...(input.userMessageIds ?? []),
        ...(l.activeSources?.[bot.threadId] ?? []),
      ]);
      for (const id of sourceIds) {
        const msg =
          l.data.messages.find((m) => m.id === id && m.threadId === bot.threadId) ??
          (await this.findMessage(id, bot.threadId));
        if (msg?.author.kind === "person" && msg.author.id !== "me") {
          guestTriggered = true;
          break;
        }
      }
    }

    const roots = [
      ...(work ? [work.cwd] : []),
      ...this.rootsOf(bot, l),
    ];
    const cwd = work?.cwd ?? bot.workspace;
    const producedPaths = new Set<string>();
    const outputTexts: string[] = [];

    if (!guestTriggered) {
      const collectReport = (report: Report) => {
        extractImagePathsFromText(report.text, producedPaths);
        outputTexts.push(report.text);
        for (const ev of report.evidence ?? []) {
          if (ev.path) producedPaths.add(ev.path);
        }
      };
      for (const p of input.extraProducedPaths ?? []) producedPaths.add(p);
      for (const t of input.extraOutputTexts ?? []) outputTexts.push(t);
      const referencedWorkIds = new Set<string>(work ? [work.id] : []);

      let piEntries = input.piEntries;
      if (!piEntries) {
        const rawCid =
          input.conversationId ??
          l.data.threads.find((t) => t.id === bot.threadId)?.conversationId;
        const cidNum = rawCid ? Number(rawCid) : Number.NaN;
        if (Number.isInteger(cidNum) && cidNum > 0) {
          const conv = await this.harness.conversation(cidNum as ConversationId, ctx).catch(() => undefined);
          if (conv) {
            const recent = await conv.entries({ order: "descending" }, 64, undefined, ctx).catch(() => undefined);
            if (recent?.items.length) piEntries = [...recent.items].reverse();
          }
        }
      }
      if (piEntries?.length) {
        const piEvidence = extractTurnEvidenceFromPiEntries(piEntries);
        for (const p of piEvidence.producedPaths) producedPaths.add(p);
        outputTexts.push(...piEvidence.outputTexts);
        for (const wid of piEvidence.referencedWorkIds) referencedWorkIds.add(wid);
      }

      const agyEvidence = this.agyRuntime.activeFrontTurnEvidence(bot.threadId);
      for (const p of agyEvidence.producedPaths) producedPaths.add(p);
      outputTexts.push(...agyEvidence.outputTexts);
      const calls = [...(input.bridgeCalls ?? []), ...agyEvidence.calls];
      for (const call of calls) {
        if (call.isError) continue;
        if (
          (call.name === "work_detail" || call.name === "work_log" || call.name === "work_review") &&
          typeof call.args.workId === "string"
        ) {
          referencedWorkIds.add(call.args.workId);
        }
        const extracted = extractProducedPathsFromToolCall({
          name: call.name,
          rawInput: call.args,
          output: call.outputText,
          isError: call.isError,
        });
        for (const p of extracted.paths) producedPaths.add(p);
        outputTexts.push(...extracted.outputTexts);
      }

      for (const refWorkId of referencedWorkIds) {
        const refWork = l.data.works.find((w) => w.id === refWorkId && w.ownerBotId === bot.id);
        if (!refWork || refWork.guestTouched || (refWork.requestedBy && refWork.requestedBy !== "me")) continue;
        if (!roots.includes(refWork.cwd)) roots.push(refWork.cwd);
        for (const art of l.data.artifacts) {
          if (art.workId === refWork.id && art.path) producedPaths.add(art.path);
        }
        const assignmentIds = new Set(
          l.data.assignments.filter((a) => a.workId === refWork.id).map((a) => a.id),
        );
        if (refWork.assignmentId) assignmentIds.add(refWork.assignmentId);
        for (const report of l.reports) {
          if (assignmentIds.has(report.assignmentId)) collectReport(report);
        }
        if (this.board && refWork.assignmentId) {
          const ready = await this.root
            .commit(async (tx) => {
              const report = await this.board!.ready(tx, refWork.assignmentId!);
              return report && copy(report);
            }, ctx)
            .catch(() => undefined);
          if (ready) collectReport(ready);
        }
        if (l.data.assignments.some((a) => a.workId === refWork.id && a.assignee === "self")) {
          const logs = (await this.executionLog(refWork.id).catch(() => ({ items: [] }))).items;
          for (const entry of logs) {
            const isErr = isRecord(entry.details) && entry.details.isError === true;
            const extracted = extractProducedPathsFromToolCall({
              name: entry.tool,
              ...(entry.kind === "call" ? { rawInput: entry.details } : { output: entry.details }),
              isError: isErr,
            });
            for (const p of extracted.paths) producedPaths.add(p);
            outputTexts.push(...extracted.outputTexts);
          }
        }
      }
    }

    return snapshotOutboundMarkdownImages({
      dataDir: this.options.dataDir,
      images: this.imageProcessor,
      text: input.text,
      cwd,
      roots,
      allowRoots: l.data.settings.permissions.files,
      guestTriggered,
      turnProducedPaths: [...producedPaths],
      turnOutputTexts: outputTexts,
    });
  }
  /** A folder the Bot already may use, as a real path; work runs only in such folders. */
  async allowedFolder(bot: Bot, l: Ledger, folder: string) {
    const path = await realpath(resolve(bot.workspace, folder)).catch(() => {
      throw new Error(`文件夹不存在：${folder}`);
    });
    if (!(await stat(path)).isDirectory()) throw new Error(`不是文件夹：${folder}`);
    const roots = await Promise.all(this.rootsOf(bot, l).map((p) => realpath(p).catch(() => resolve(p))));
    if (!roots.some((root) => within(root, path)))
      throw new Error(`「${folder}」还没有关联给 Bot，先用 folder_remember 记住它`);
    return path;
  }
  /** Remember or forget a project folder of the Bot. */
  async setFolder(botId: string, folder: string, remember: boolean) {
    const path = remember
      ? await realpath(resolve(folder)).catch(() => { throw new Error(`文件夹不存在：${folder}`); })
      : resolve(folder);
    if (remember && !(await stat(path)).isDirectory()) throw new Error(`不是文件夹：${folder}`);
    await this.mutateState((l) => {
      const bot = l.data.bots.find((b) => b.id === botId);
      if (!bot) throw new Error("Bot 不存在");
      const has = bot.folders.includes(path);
      if (remember && !has) bot.folders.push(path);
      if (!remember) {
        if (!has) throw new Error(`Bot 没有关联这个文件夹：${folder}`);
        bot.folders = bot.folders.filter((f) => f !== path);
      }
      changed(l);
    });
    return path;
  }
  private installConnectorTools() {
    const shared = [...this.connectorToolGroups.values()];
    const groups = [...shared, ...this.mcp.catalogs()];
    const sharedTools = new Set(shared.flatMap(group => group.tools));
    this.connectorTools = defineExtension({ name: "deepbot.connectors", tools: groups.flatMap(group => group.tools) });
    const codemode = createCodemodeExtension({
      sandbox: this.codemodeSandbox,
      namespaces: groups.map(group => group.namespace),
      models: false,
    });
    const filterAgent = (agent: Agent, l: Ledger | undefined, conversationId: string): Agent => {
      const allowed = l && this.mcp.allowedTools(l, conversationId);
      return {
        ...agent,
        callable: agent.callable.filter(tool => !tool.name.startsWith(MCP_TOOL_PREFIX) ||
          sharedTools.has(tool) || allowed?.has(tool)),
      };
    };
    const tool = codemode.tools!.find(tool => tool.name === CODEMODE_TOOL_NAME)!;
    this.codemode = defineExtension({
      ...codemode,
      sections: (codemode.sections ?? []).map(section => ({
        ...section,
        render: async (input, context) => section.render({
          ...input,
          agent: filterAgent(input.agent, await this.readLedger(input.read, context), String(input.conversationId)),
        }, context),
      })),
      tools: [{
        ...tool,
        execute: (args, api, context) => tool.execute(args, {
          ...api,
          get models() { return api.models; },
          agent: async context => filterAgent(
            await api.agent(context), await this.readLedger(api, context), String(api.conversationId),
          ),
        }, context),
      }],
    });
    this.registry.install(this.connectorTools);
    this.registry.install(this.codemode);
  }
  private async configureT3Token(cmd: Extract<HostMessage, { type: "connector.t3.configure" }>, digest: string) {
    const previous = (await this.ledgerSnapshot()).requests[cmd.requestId];
    if (previous === digest) return;
    if (previous) throw new Error("requestId 已被其他内容使用");

    const connector = this.dispatchers.get("t3code");
    if (!(connector instanceof T3CodeConnector)) throw new Error("T3 Code 连接器不可用");
    await connector.configure(cmd, AbortSignal.any([this.connectorShutdown.signal, AbortSignal.timeout(10_000)]));
    const tools = await createConnectorTools(connector);
    if (tools) {
      this.connectorToolGroups.set(connector.id, tools);
      this.installConnectorTools();
    }
    const status = await connector.status();
    await this.mutateState(l => {
      l.data.connectors = l.data.connectors.map(c => c.id === status.id ? status : c);
      l.requests[cmd.requestId] = digest;
      changed(l);
    });
  }
  private useBoardRecords(connector: Connector) {
    if (this.board && connector instanceof T3CodeConnector) connector.useRecords(new T3BoardRecords(connector.id, this.harness, this.root, this.board));
  }
  private async configureRemoteT3(cmd: RemoteT3Command & { requestId: string }, digest: string) {
    const ledger = await this.ledgerSnapshot();
    const previous = ledger.requests[cmd.requestId];
    if (previous === digest) return;
    if (previous) throw new Error("requestId 已被其他内容使用");
    const dataDir = this.options.dataDir;
    const saved = readRemoteT3Settings(dataDir);
    const signal = AbortSignal.any([this.connectorShutdown.signal, AbortSignal.timeout(10_000)]);
    const config = await remoteT3Candidate(cmd, digest, saved, ledger.data.connectors, signal);
    const current = this.dispatchers.get(config.id);
    const candidate = remoteT3Connector(dataDir, config, current instanceof T3CodeConnector ? current : undefined);
    this.useBoardRecords(candidate);
    let status;
    try {
      if (config.enabled) await candidate.validateRemote(signal);
      status = await candidate.status();
      if (config.enabled && (!status.available || (config.approvalToken && !status.t3?.approvalAvailable)))
        throw new Error(status.reason ?? status.t3?.approvalReason ?? "无法连接 T3 Code");
      signal.throwIfAborted();
      writeRemoteT3Settings(dataDir, config);
    } catch (error) {
      await candidate.close();
      throw error;
    }
    const retired = this.connectors.find(c => c.id === config.id);
    void retired?.close?.();
    this.connectors = [...this.connectors.filter(c => c !== retired), candidate];
    this.dispatchers.set(config.id, candidate);
    await this.mutateState(l => {
      const index = l.data.connectors.findIndex(c => c.id === status.id);
      if (index < 0) l.data.connectors.push(status);
      else l.data.connectors[index] = status;
      l.requests[cmd.requestId] = digest;
      changed(l);
    });
  }
  private async deleteConnector(cmd: Extract<HostMessage, { type: "connector.delete" }>, digest: string) {
    const l = await this.ledgerSnapshot();
    const previous = l.requests[cmd.requestId];
    if (previous === digest) return;
    if (previous) throw new Error("requestId 已被其他内容使用");

    const id = cmd.connectorId;
    const status = l.data.connectors.find(c => c.id === id && !!c.mcp === (cmd.kind === "mcp"));
    if (status?.builtin || ["self", "t3code", "acp:codex"].includes(id)) throw new Error("内置连接不能删除");
    if (!status) throw new Error("连接不存在");
    if (!status.removable) throw new Error("此连接由外部配置管理");
    const deletion: ConnectorDeletion = { id, kind: status.mcp ? "mcp" : status.remoteT3 ? "remoteT3" : "acp", requestId: cmd.requestId, digest };
    stageConnectorDeletion(this.options.dataDir, deletion);
    await this.completeConnectorDeletion(deletion);
  }
  private async completeConnectorDeletion({ id, kind, requestId, digest }: ConnectorDeletion) {
    let closing: Promise<void> | undefined;
    if (kind === "mcp") this.mcp.remove(id);
    else {
      const connector = this.connectors.find(c => c.id === id);
      this.connectors = this.connectors.filter(c => c !== connector);
      this.dispatchers.delete(id);
      closing = connector?.close?.();
    }
    try {
      await this.mutateState(async (l, tx) => {
        if (l.requests[requestId] === digest) return;
        l.data.connectors = l.data.connectors.filter(c => c.id !== id || !!c.mcp !== (kind === "mcp"));
        if (kind === "mcp") l.mcpPolicies = l.mcpPolicies?.filter(p => p.id !== id) ?? [];
        else await this.removeExecutorBindings(l, tx, id);
        l.requests[requestId] ??= digest;
        changed(l);
      });
      clearPendingConnectorDeletion(this.options.dataDir);
    } finally {
      await closing;
    }
  }
  private async removeExecutorBindings(l: Ledger, tx: Tx, id: string) {
    const reason = "执行器已删除";
    const assignments = l.data.assignments.filter(a => a.assignee === id);
    const assignmentIds = new Set(assignments.map(a => a.id));
    const activeIds = new Set(assignments.filter(a => a.state !== "ended").map(a => a.id));
    const workIds = new Set<string>();
    for (const attention of l.data.attentions) {
      if (attention.state === "open" && attention.workId && attention.id.startsWith("dispatch:") && attention.options[0] === id)
        workIds.add(attention.workId);
    }
    for (const a of assignments) if (activeIds.has(a.id)) {
      a.state = "ended";
      a.outcome = "interrupted";
    }
    for (const w of l.data.works) {
      const linked = w.t3Project?.assignee === id || w.t3Model?.assignee === id;
      if (w.t3Project?.assignee === id) delete w.t3Project;
      if (w.t3Model?.assignee === id) delete w.t3Model;
      if (w.state === "open" && (w.assignmentId ? activeIds.has(w.assignmentId) : workIds.has(w.id))) {
        w.state = "ended";
        w.phase = w.outcome = "cancelled";
        w.progress = `${reason}，DeepBot 已停止追踪`;
        workIds.add(w.id);
        touchWork(l, w.id);
        this.settleWorkTriggeredRoutines(l, w);
      } else if (linked) touchWork(l, w.id);
    }
    for (const a of l.data.attentions) {
      if (a.state !== "open" || !(a.rule?.assignee === id || (a.assignmentId && assignmentIds.has(a.assignmentId)) ||
          (a.workId && workIds.has(a.workId) && !a.assignmentId))) continue;
      a.state = "resolved";
      a.value = reason;
      delete a.replyPending;
    }
    l.data.rules = l.data.rules.filter(r => r.assignee !== id);
    l.approvals = l.approvals.filter(a => !assignmentIds.has(a.assignmentId));
    l.effects = l.effects.filter(e => !assignmentIds.has(e.assignmentId));
    for (let i = l.inbox.length - 1; i >= 0; i--) {
      const input = l.inbox[i]!;
      if (!input.id.startsWith("report:")) continue;
      const owner = await this.reportOwner(tx, l, input.id.slice(7));
      if (owner && assignmentIds.has(owner)) l.inbox.splice(i, 1);
    }
  }
  private async emitProjectQuery(event: Extract<EventPayload, { type: "connector.t3.project-list" | "error" }>) {
    if (this.closing) return;
    const seq = await this.sequence();
    this.emitAgentEvent({ ...event, seq });
    if (event.type === "connector.t3.project-list")
      this.emitAgentEvent({ type: "ack", requestId: event.requestId, seq });
  }
  private async sendMessageCommand(
    cmd: Extract<HostMessage, { type: "message.send" | "message.send-images" | "message.send-files" }>,
    digest: string,
    emit = (event: AgentMessage) => this.emitAgentEvent(event),
    guest?: GuestPrincipal,
  ) {
    if ((cmd.type === "message.send" && !cmd.text.trim()) || cmd.text.length > 100000) {
      throw new Error("消息不能为空或超过 100000 字符");
    }
    const pre = await this.ledgerSnapshot();
    if (guest) assertGuestThread(guest, cmd.botId, cmd.threadId);
    const existing = pre.requests[cmd.requestId];
    if (existing) {
      if (existing !== digest) throw new Error("requestId 已被其他内容使用");
      emit({ type: "ack", requestId: cmd.requestId, seq: pre.seq });
      return;
    }
    const preBot = pre.data.bots.find((b) => b.id === cmd.botId && b.threadId === cmd.threadId);
    if (!preBot) throw new Error("Bot 与会话不匹配");
    this.assertBotExecutable(preBot);
    const preReply = cmd.replyTo ? await this.findMessage(cmd.replyTo, cmd.threadId) : undefined;
    if (cmd.replyTo && !preReply) throw new Error("引用的消息不存在");
    if (guest && preReply && !guestCanReadAttachment(guest, preReply, pre.data.attentions)) throw ownerOnly();
    const preWorkId = guest ? undefined : cmd.workId ?? preReply?.workId;
    if (preWorkId && !pre.data.works.some((w) => w.id === preWorkId && w.threadId === cmd.threadId)) {
      throw new Error("事项不属于当前会话");
    }
    const images = cmd.type === "message.send-images" ? cmd.images : cmd.type === "message.send-files" ? cmd.images : undefined;
    let savedImages: ChatImage[] | undefined;
    if (images) {
      if (!this.isLocalAgentBot(preBot)) {
        const model = this.resolveModel(preBot, pre);
        if (this.options.modelSettings?.inputCapability(preBot.modelConfigId) === "unknown")
          throw new Error("无法识别当前 Bot 模型的图片能力。如模型支持，请在「设置 → 模型」将输入能力设为「文本和图片」后重试");
        if (!this.options.models.getModel(model.provider, model.modelId)?.input.includes("image"))
          throw new Error("当前 Bot 的模型不支持图片输入，请切换支持图片的模型后重试");
      }
      savedImages = await saveChatImages(this.options.dataDir, images, this.imageProcessor);
    }
    let deltaCandidateSeq: number | undefined;
    type SendCommitResult =
      | { kind: "noop"; seq: number }
      | { kind: "snapshot"; seq: number }
      | {
          kind: "delta";
          seq: number;
          coveredByDelta: boolean;
          delta: Extract<EventPayload, { type: "thread.delta" }>;
        };
    let commitResult: SendCommitResult;
    try {
      commitResult = await this.root.commit(tx => this.editLedger(tx, async draft => {
        if (guest) assertGuestThread(guest, cmd.botId, cmd.threadId);
        if (draft.requests[cmd.requestId]) {
          if (draft.requests[cmd.requestId] !== digest) throw new Error("requestId 已被其他内容使用");
          return { kind: "noop" as const, seq: draft.seq };
        }
        const bot = draft.data.bots.find((b) => b.id === cmd.botId && b.threadId === cmd.threadId);
        if (!bot) throw new Error("Bot 与会话不匹配");
        this.assertBotExecutable(bot);
        const reply = cmd.replyTo
          ? (draft.data.messages.find((m) => m.id === cmd.replyTo && m.threadId === cmd.threadId) ?? preReply)
          : undefined;
        if (cmd.replyTo && !reply) throw new Error("引用的消息不存在");
        if (guest && reply && !guestCanReadAttachment(guest, reply, draft.data.attentions)) throw ownerOnly();
        const workId = guest ? undefined : cmd.workId ?? reply?.workId;
        if (workId && !draft.data.works.some((w) => w.id === workId && w.threadId === cmd.threadId)) {
          throw new Error("事项不属于当前会话");
        }
        if (images && !this.isLocalAgentBot(bot)) {
          const model = this.resolveModel(bot, draft);
          if (this.options.modelSettings?.inputCapability(bot.modelConfigId) === "unknown")
            throw new Error("无法识别当前 Bot 模型的图片能力。如模型支持，请在「设置 → 模型」将输入能力设为「文本和图片」后重试");
          if (!this.options.models.getModel(model.provider, model.modelId)?.input.includes("image"))
            throw new Error("当前 Bot 的模型不支持图片输入，请切换支持图片的模型后重试");
        }
        const files = cmd.type === "message.send-files" ? saveChatFiles(bot.workspace, cmd.files) : undefined;
        const allOpens = draft.data.attentions.filter(
          (a) =>
            a.threadId === cmd.threadId &&
            a.state === "open" &&
            a.kind !== "external" &&
            a.remoteRequest?.kind !== "external" &&
            (!guest || !a.replyPending && guestMayAnswer(guest, a)) &&
            (!workId || a.workId === workId),
        );
        const opens = allOpens.filter((a) => a.remoteRequest?.kind !== "question");
        // Only unambiguous explicit approval words consume an approval; ordinary chat never does.
        const attention = reply?.attentionId && (!guest || allOpens.length === 1)
          ? opens.find((a) => a.id === reply.attentionId)
          : allOpens.length === 1 && opens.length === 1
            ? opens[0]
            : undefined;
        const messageText = cmd.text.trim();
        const explicit = /^(同意|批准|确认|拒绝|不同意|取消|yes|no)$/i.test(messageText);
        const answer = !savedImages && !files && attention && !attention.routineDeletion &&
          (explicit || attention.kind === "decision" && (!guest || attention.options.includes(messageText) || reply?.attentionId === attention.id))
          ? attention
          : undefined;
        const messageWorkId = workId ?? answer?.workId;
        const replySummary = reply ? replyPreviewText(reply) : undefined;
        const author = personAuthor(guest);
        const ownerName = this.multihost.sharedOwnerName(bot.id);
        if (!guest && ownerName) author.name = ownerName;
        const buildMessageInput = () => ({
          threadId: cmd.threadId,
          author,
          kind: "text" as const,
          text: messageText,
          requestId: cmd.requestId,
          ...(savedImages ? { images: savedImages } : {}),
          ...(files ? { files } : {}),
          ...(cmd.replyTo ? { replyTo: cmd.replyTo } : {}),
          ...(replySummary ? { replyText: replySummary } : {}),
          ...(messageWorkId ? { workId: messageWorkId } : {}),
          ...(answer ? { attentionReplyTo: answer.id } : {}),
          ...(guest ? { shareGrantId: guest.grantId } : {}),
        });

        if (answer) {
          const before = JSON.stringify(draft);
          const next = JSON.parse(before) as Ledger;
          addMessage(next, buildMessageInput());
          const clonedAnswer = next.data.attentions.find((a) => a.id === answer.id)!;
          await this.answerAttention(next, tx, clonedAnswer, messageText, cmd, guest);
          delete next.data.errors[bot.threadId];
          next.requests[cmd.requestId] = digest;
          if (JSON.stringify(next) !== before) {
            await this.archiveOverflowMessages(tx, next);
            Object.assign(draft, copy(next));
          }
          return { kind: "snapshot" as const, seq: draft.seq };
        }

        const seqBefore = draft.seq;
        const m = addMessage(draft, buildMessageInput());
        queueInput(
          draft,
          {
            id: `batch:${cmd.requestId}`,
            threadId: cmd.threadId,
            text: JSON.stringify({
              messageId: m.id,
              sentAt: new Date(m.createdAt).toISOString(),
              text: author.name ? `[${author.name}] ${m.text}` : m.text,
              ...(savedImages ? { images: savedImages.map(image => image.name) } : {}),
              ...(files ? { savedFiles: files.map(file => file.name) } : {}),
              ...(reply
                ? {
                    replyTo: {
                      messageId: reply.id,
                      author: reply.author.kind,
                      text: replyPreviewText(reply) ?? "",
                      ...(reply.files?.length ? { savedFiles: reply.files.map(file => file.name) } : {}),
                      ...(reply.attentionId ? { attentionId: reply.attentionId } : {}),
                    },
                  }
                : {}),
              ...(workId ? { workId } : {}),
            }),
            messageIds: [m.id],
            due: Date.now() + draft.data.settings.debounceMs,
            ...(workId ? { workId } : {}),
          },
          true,
        );
        const queued = draft.inbox.some((i) => i.threadId === cmd.threadId);
        if (queued && this.isBotExecutableQuiet(bot)) {
          draft.data.typing[cmd.threadId] = true;
          if (!draft.data.chatActivity) draft.data.chatActivity = {};
          if (!draft.data.chatActivity[cmd.threadId]) {
            draft.data.chatActivity[cmd.threadId] = "processing";
          }
        }
        delete draft.data.errors[bot.threadId];
        draft.requests[cmd.requestId] = digest;
        const threadHistory = await this.archiveOverflowForThread(tx, draft, cmd.threadId);
        const typing = Boolean(draft.data.typing[cmd.threadId]);
        const chatActivity = draft.data.chatActivity?.[cmd.threadId];
        const chatTools = draft.data.chatTools?.[cmd.threadId];
        const delta: Extract<EventPayload, { type: "thread.delta" }> = {
          type: "thread.delta",
          threadId: cmd.threadId,
          messages: [copy(m)],
          typing,
          ...(chatActivity ? { chatActivity } : {}),
          ...(chatTools ? { chatTools: copy(chatTools) } : {}),
          ...(threadHistory ? { threadHistory } : {}),
          ...(bot.lastReplyAt === undefined ? {} : { lastReplyAt: bot.lastReplyAt }),
        };
        const coveredByDelta = this.recordDeltaCommit(seqBefore, draft.seq);
        if (coveredByDelta) deltaCandidateSeq = draft.seq;
        return { kind: "delta" as const, seq: draft.seq, coveredByDelta, delta };
      }, false), ctx);
      this.board?.commitCache();
    } catch (error) {
      if (deltaCandidateSeq !== undefined) this.deltaSeqs.delete(deltaCandidateSeq);
      throw error;
    }
    if (commitResult.kind === "delta") {
      if (commitResult.coveredByDelta) {
        this.lastPublishedSeq = Math.max(this.lastPublishedSeq, commitResult.seq);
      }
      emit({ ...commitResult.delta, seq: commitResult.seq });
    }
    void this.warmBotIfAntigravity(cmd.botId).catch(() => {});
    emit({
      type: "ack",
      requestId: cmd.requestId,
      seq: commitResult.seq,
    });
  }
  async command(raw: unknown) {
    const cmd = decodeHostMessage(raw);
    const route = await this.multihost.resolveCommandOwner(cmd);
    if (route.location === "multihost") {
      await this.multihost.handleMultiHostCommand(cmd);
      return;
    }
    if (route.location === "remote") {
      await this.multihost.forwardRemoteCommand(cmd, route.targetHostId, route.expectedEpoch);
      return;
    }
    await this.executeLocalCommand(cmd);
  }
  async executeLocalCommand(cmd: HostMessage, captureOnly = false, guest?: GuestPrincipal): Promise<{ seq: number; events: EventPayload[] }> {
    const captured: EventPayload[] = [];
    const emit = (event: AgentMessage) => {
      if (captureOnly) captured.push(event);
      if (guest && (event.type === "ack" || event.type === "error")) return;
      this.emitAgentEvent(event);
    };
    if (cmd.type === "sync") {
      const l = await this.ledgerSnapshot();
      const exposedSeq = this.multihost.currentSeq(l.seq);
      if (cmd.afterSeq !== undefined && cmd.afterSeq === exposedSeq && this.lastPublishedSeq === l.seq) {
        emit({ type: "ack", requestId: cmd.requestId, seq: exposedSeq });
        return { seq: exposedSeq, events: captured };
      }
      this.publish(l);
      return { seq: exposedSeq, events: captured };
    }
    if (cmd.type === "message.history") {
      const result = await this.readThreadHistory(cmd.threadId, cmd.beforeMessageId, cmd.limit);
      emit({
        type: "message.history.loaded",
        requestId: cmd.requestId,
        threadId: cmd.threadId,
        messages: result.messages,
        hasMore: result.hasMore,
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
        ...(result.attentions.length ? { attentions: result.attentions } : {}),
        seq: result.seq,
      });
      return { seq: result.seq, events: captured };
    }
    if (cmd.type === "artifact.preview" || cmd.type === "artifact.open") {
      await this.artifactCommand(cmd, emit);
      const seq = await this.sequence();
      return { seq, events: captured };
    }
    if (cmd.type === "work.open-herdr") {
      if (guest) throw ownerOnly();
      const l = await this.ledgerSnapshot();
      const work = l.data.works.find(item => item.id === cmd.workId);
      if (!work) throw new Error("找不到该事项");
      const bot = l.data.bots.find(item => item.id === work.ownerBotId);
      if (!bot || bot.hidden || (bot.homeHostId && bot.homeHostId !== this.multihost.hostId) ||
          (bot.placement && bot.placement !== "active") || bot.share?.role === "guest") {
        throw new Error("该事项所属会话不在本机，无法打开 Herdr");
      }
      const assignment = work.assignmentId
        ? l.data.assignments.find(item => item.id === work.assignmentId && item.workId === work.id)
        : undefined;
      if (assignment?.assignee !== "herdr") throw new Error("当前派工未使用 Herdr 执行器");
      const terminal = assignment.sessionRef?.conversationId;
      if (!terminal) {
        throw new Error(assignment.state === "pending" ? "派工仍在排队，尚未绑定 Herdr 终端" : "尚未绑定 Herdr 终端");
      }
      if (assignment.sessionRef?.assignee !== assignment.assignee) throw new Error("Herdr 终端信息与当前派工不一致");
      const herdr = this.connectors.find((c): c is HerdrConnector => c instanceof HerdrConnector);
      if (!herdr) throw new Error("当前未启用 Herdr 连接器");
      await this.openFile(cmd.requestId, fingerprint([cmd.type, work.id, assignment.id, terminal]), () => herdr.openTerminal(terminal));
      emit({ type: "ack", requestId: cmd.requestId, seq: l.seq });
      return { seq: l.seq, events: captured };
    }
    if (cmd.type === "connector.t3.projects") {
      void this.t3Projects(cmd.connectorId).then(
        projects => this.emitProjectQuery({ type: "connector.t3.project-list", requestId: cmd.requestId, projects }),
        error => this.emitProjectQuery({ type: "error", requestId: cmd.requestId, message: errorMessage(error) }),
      ).catch(() => { /* The ledger may already be closed during shutdown. */ });
      return { seq: await this.sequence(), events: captured };
    }
    if (cmd.type === "message.open-file" || cmd.type === "message.reveal-file") {
      if (guest) throw ownerOnly();
      const message = await this.findMessage(cmd.messageId);
      const l = await this.ledgerSnapshot();
      const bot = message && l.data.bots.find(item => item.threadId === message.threadId);
      if (!bot || !message) throw new Error("找不到消息所属的 Bot");
      if (bot.hidden || (bot.homeHostId && bot.homeHostId !== this.multihost.hostId) ||
          (bot.placement && bot.placement !== "active") || bot.share?.role === "guest")
        throw new Error("文件链接所属会话不可用");
      this.assertBotExecutable(bot);
      if (message.author.kind !== "bot" || message.author.id !== bot.id) throw new Error("不是该 Bot 的回复");
      if (!isAbsolute(cmd.path)) throw new Error("文件链接须使用绝对路径");
      const action = cmd.type === "message.reveal-file" ? "reveal" : "open";
      await this.openFile(cmd.requestId, fingerprint([cmd.type, cmd.messageId, cmd.path]), () => {
        const path = messageLinkPath(message.text, createHash("sha256").update(cmd.path).digest("hex"));
        return openLocalMessageFile(path, this.options.openArtifact, action);
      });
      emit({ type: "ack", requestId: cmd.requestId, seq: l.seq });
      return { seq: l.seq, events: captured };
    }
    if (cmd.type === "message.image") {
      const message = await this.findMessage(cmd.messageId);
      const image = message?.images?.find(i => i.id === cmd.imageId);
      if (!image) throw new Error("找不到该消息的图片");
      const loaded = cmd.delivery === "file"
        ? await resolveChatImageFile(this.options.dataDir, image).catch(() => {
            throw new Error("无法读取消息图片");
          })
        : await readChatImage(this.options.dataDir, image).then(
            ({ mimeType, data }) => `data:${mimeType};base64,${data}`,
            () => {
              throw new Error("无法读取消息图片");
            },
          );
      const seq = await this.sequence();
      emit({
        type: "message.image.loaded", requestId: cmd.requestId, seq,
        file: { kind: "image", image: loaded },
      });
      return { seq, events: captured };
    }
    if (cmd.type === "model.list" || cmd.type === "model.test") {
      const digest = fingerprint(cmd);
      const previous = (await this.ledgerSnapshot()).requests[cmd.requestId];
      if (previous && previous !== digest) throw new Error("requestId 已被其他内容使用");
      let query = this.modelQueries.get(cmd.requestId);
      if (query && query.digest !== digest) throw new Error("requestId 已被其他内容使用");
      if (!query) {
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cmd.type === "model.list" ? 15000 : 45000)]);
        const result: Promise<EventPayload> = (async () => {
          try {
            if (!this.options.modelSettings) throw new Error("模型管理不可用");
            const value = await this.options.modelSettings.inspect(cmd.type, cmd.config, cmd.apiKey, signal);
            return { type: "model.result", requestId: cmd.requestId, ...value };
          } catch (error) {
            return { type: "model.result", requestId: cmd.requestId, ok: false, message: errorMessage(error, "模型操作失败") };
          }
        })();
        query = { digest, result, controller };
        this.modelQueries.set(cmd.requestId, query);
      }
      // Network operations must leave the JSON-lines reader free for chat and other commands.
      void query.result.then(async (event) => {
        if (this.closing) return;
        const seq = await this.sequence();
        this.emitAgentEvent({ ...event, seq });
        this.emitAgentEvent({ type: "ack", requestId: cmd.requestId, seq });
      }).catch(() => { /* The ledger may already be closed during shutdown. */ });
      return { seq: await this.sequence(), events: captured };
    }
    if (cmd.type === "agent.refresh" || cmd.type === "agent.test") {
      const digest = fingerprint(cmd);
      const previous = (await this.ledgerSnapshot()).requests[cmd.requestId];
      if (previous && previous !== digest) throw new Error("requestId 已被其他内容使用");
      let query = this.modelQueries.get(cmd.requestId);
      if (query && query.digest !== digest) throw new Error("requestId 已被其他内容使用");
      if (!query) {
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cmd.type === "agent.refresh" ? 20000 : 45000)]);
        const result: Promise<EventPayload> = (async () => {
          try {
            if (cmd.type === "agent.refresh") {
              const res = await this.localAgents.refresh(cmd.agentId, signal);
              const refreshedAgy = res.statuses.find(a => a.id === "antigravity");
              if (refreshedAgy && !refreshedAgy.catalogDegraded) {
                const concrete = refreshedAgy.models.filter(id => id !== "default");
                if (concrete.length > 0) this.agyRuntime.onCatalogRefreshed("antigravity", concrete);
              }
              return {
                type: "local-agent.result",
                requestId: cmd.requestId,
                agentId: cmd.agentId ?? "antigravity",
                ok: res.ok,
                message: res.message,
                ...(res.models ? { models: res.models } : {}),
              };
            }
            const res = await this.localAgents.test(cmd.agentId, cmd.model, signal);
            if (res.ok && cmd.agentId === "antigravity") {
              this.agyRuntime.onModelTestSucceeded("antigravity", cmd.model?.trim() || "default");
              const concrete = (res.models ?? []).filter(id => id !== "default");
              if (concrete.length > 0) this.agyRuntime.onCatalogRefreshed("antigravity", concrete);
            }
            return {
              type: "local-agent.result",
              requestId: cmd.requestId,
              agentId: cmd.agentId,
              ok: res.ok,
              message: res.message,
              ...(res.models ? { models: res.models } : {}),
            };
          } catch (error) {
            return {
              type: "local-agent.result",
              requestId: cmd.requestId,
              agentId: cmd.agentId ?? "antigravity",
              ok: false,
              message: errorMessage(error, "本机智能体操作失败"),
            };
          }
        })();
        query = { digest, result, controller };
        this.modelQueries.set(cmd.requestId, query);
      }
      void query.result.then(async (event) => {
        if (this.closing) return;
        const latest = await this.ledgerSnapshot();
        this.publish(latest);
        this.emitAgentEvent({ ...event, seq: latest.seq });
        this.emitAgentEvent({ type: "ack", requestId: cmd.requestId, seq: latest.seq });
      }).catch(() => { /* The ledger may already be closed during shutdown. */ });
      return { seq: await this.sequence(), events: captured };
    }
    const digest = fingerprint(cmd);
    if (this.modelQueries.has(cmd.requestId)) throw new Error("requestId 已被其他内容使用");
    if (cmd.type === "skill.refresh") {
      if (guest) throw ownerOnly();
      await this.skills.scan();
      const latest = await this.ledgerSnapshot();
      this.publish(latest);
      if (!captureOnly) emit({ type: "ack", requestId: cmd.requestId, seq: latest.seq });
      return { seq: latest.seq, events: captured };
    }
    if (cmd.type === "skill.import" || cmd.type === "skill.delete") {
      if (guest) throw ownerOnly();
      const runSerialized = async <T>(fn: () => Promise<T>): Promise<T> => {
        const next = this.skillOpQueue.then(fn, fn);
        this.skillOpQueue = next.then(() => undefined, () => undefined);
        return next;
      };
      const seq = await runSerialized(async () => {
        const pre = await this.ledgerSnapshot();
        if (pre.requests[cmd.requestId]) {
          if (pre.requests[cmd.requestId] !== digest) {
            throw new Error("requestId 已被其他内容使用");
          }
          return pre.seq;
        }
        if (cmd.type === "skill.import") {
          const entry = await this.skills.importSkill(cmd.sourcePath, cmd.conflict ?? "reject");
          await this.mutateState((l) => {
            if (l.requests[cmd.requestId]) {
              if (l.requests[cmd.requestId] !== digest) throw new Error("requestId 已被其他内容使用");
              return;
            }
            if (cmd.botIds !== undefined) {
              const wanted = new Set(cmd.botIds);
              for (const bot of l.data.bots) {
                if (bot.share?.role === "guest") continue;
                if (wanted.has(bot.id)) {
                  bot.skillIds = [...new Set([...(bot.skillIds ?? []), entry.id])];
                }
              }
            }
            if (cmd.allowNewBots !== undefined) {
              const prevDefaults = l.data.settings.defaultSkillIds ?? [];
              const nextDefaults = cmd.allowNewBots
                ? [...new Set([...prevDefaults, entry.id])]
                : prevDefaults.filter((id) => id !== entry.id);
              if (nextDefaults.length) l.data.settings.defaultSkillIds = nextDefaults;
              else delete l.data.settings.defaultSkillIds;
            }
            l.requests[cmd.requestId] = digest;
            changed(l);
          });
          const latest = await this.ledgerSnapshot();
          this.publish(latest);
          return latest.seq;
        }
        if (!isValidSkillId(cmd.skillId)) {
          throw new Error("技能 ID 无效");
        }
        await this.skills.deleteSkill(cmd.skillId);
        const droppedThreads: string[] = [];
        await this.mutateState((l) => {
          if (l.requests[cmd.requestId]) {
            if (l.requests[cmd.requestId] !== digest) throw new Error("requestId 已被其他内容使用");
            return;
          }
          for (const bot of l.data.bots) {
            if (bot.share?.role === "guest") continue;
            if (!bot.skillIds?.includes(cmd.skillId)) continue;
            const next = bot.skillIds.filter((id) => id !== cmd.skillId);
            if (next.length) bot.skillIds = next;
            else delete bot.skillIds;
            if (this.isAntigravityBot(bot)) {
              if (l.cliSessions) delete l.cliSessions[bot.threadId];
              droppedThreads.push(bot.threadId);
            }
          }
          if (l.data.settings.defaultSkillIds?.includes(cmd.skillId)) {
            const nextDefaults = l.data.settings.defaultSkillIds.filter((id) => id !== cmd.skillId);
            if (nextDefaults.length) l.data.settings.defaultSkillIds = nextDefaults;
            else delete l.data.settings.defaultSkillIds;
          }
          l.requests[cmd.requestId] = digest;
          changed(l);
        });
        for (const threadId of droppedThreads) {
          this.agyRuntime.dropBot(threadId);
        }
        const latest = await this.ledgerSnapshot();
        this.publish(latest);
        return latest.seq;
      });
      if (!captureOnly) emit({ type: "ack", requestId: cmd.requestId, seq });
      return { seq, events: captured };
    }
    if (isChatSend(cmd)) {
      await this.sendMessageCommand(cmd, digest, emit, guest);
      const seq = await this.sequence();
      return { seq, events: captured };
    }
    if (cmd.type === "connector.t3.configure" || cmd.type === "connector.t3.save" || cmd.type === "connector.t3.connect" ||
        cmd.type === "connector.mcp.save" || cmd.type === "connector.mcp.connect" || cmd.type === "connector.delete") {
      // Serialize credential changes while the host continues to handle chat and other commands.
      this.connectorUpdate = this.connectorUpdate.then(async () => {
        if (this.closing) return;
        let result: EventPayload;
        try {
          const pendingDeletion = readPendingConnectorDeletion(this.options.dataDir);
          if (pendingDeletion) await this.completeConnectorDeletion(pendingDeletion);
          if (cmd.type === "connector.delete") await this.deleteConnector(cmd, digest);
          else if (cmd.type === "connector.t3.configure") await this.configureT3Token(cmd, digest);
          else if (cmd.type === "connector.t3.save" || cmd.type === "connector.t3.connect") await this.configureRemoteT3(cmd, digest);
          else await this.mcp.configure(cmd, digest);
          result = { type: "ack", requestId: cmd.requestId };
        } catch (error) {
          result = { type: "error", requestId: cmd.requestId, message: errorMessage(error, "无法更新连接配置") };
        }
        if (!this.closing) this.emitAgentEvent({ ...result, seq: await this.sequence() });
      }).catch(() => { /* The ledger may already be closed during shutdown. */ });
      return { seq: await this.sequence(), events: captured };
    }
    let preNewBotLease: { migratable: boolean; ownerEpoch: number; homeHostId: string; placement: BotPlacement; ownershipStatus: BotOwnershipStatus } | undefined;
    if (cmd.type === "skill.access.update") {
      if (guest) throw ownerOnly();
      if (!isValidSkillId(cmd.skillId)) throw new Error("技能 ID 无效");
      await this.skills.refreshIfStale();
    } else if (cmd.type === "bot.skill.set") {
      if (guest) throw ownerOnly();
      if (cmd.enabled) await this.skills.refreshIfStale();
    } else if (cmd.type === "bot.approval-policy.set") {
      if (guest) throw ownerOnly();
      if (!cmd.botId?.trim()) throw new Error("Bot 编号不能为空");
      if (cmd.policy !== null) normalizeBotApprovalPolicy(cmd.policy);
    } else if (cmd.type === "bot.upsert" && cmd.bot?.id?.trim()) {
      const preSnap = await this.ledgerSnapshot();
      const oldPre = preSnap.data.bots.find((b) => b.id === cmd.bot.id);
      this.multihost.assertBotIdCanUpsert(cmd.bot.id, oldPre, cmd.bot.migratable);
      if (oldPre) this.assertBotExecutable(oldPre);
      if (!oldPre && cmd.bot.skillIds === undefined && preSnap.data.settings.defaultSkillIds?.length) {
        await this.skills.refreshIfStale();
      }
      if (!oldPre && !preSnap.requests[cmd.requestId]) {
        if (cmd.bot.migratable === true && (!this.multihost.isLoggedIn || !this.multihost.isConnected)) {
          throw new Error("创建可迁移 Bot 需要先登录并连接协调服务");
        }
        if (cmd.bot.migratable !== false && this.multihost.isLoggedIn && this.multihost.isConnected) {
          preNewBotLease = await this.multihost.ensureNewBotLeaseOnCoordinator(cmd.bot.id);
        }
      }
    }
    const droppedAgyThreads: string[] = [];
    await this.mutateState(async (l, tx) => {
      if (l.requests[cmd.requestId]) {
        if (l.requests[cmd.requestId] !== digest)
          throw new Error("requestId 已被其他内容使用");
        return;
      }
      switch (cmd.type) {
        case "bot.upsert": {
          if (
            !cmd.bot ||
            typeof cmd.bot.id !== "string" ||
            !cmd.bot.id.trim() ||
            !cmd.bot.name?.trim()
          )
            throw new Error("Bot 名称和编号不能为空");
          const old = l.data.bots.find((b) => b.id === cmd.bot.id);
          this.multihost.assertBotIdCanUpsert(cmd.bot.id, old, cmd.bot.migratable);
          if (old) this.assertBotExecutable(old);
          const ownershipFields = old
            ? {
                ...(old.homeHostId ? { homeHostId: old.homeHostId } : {}),
                ...(old.ownerEpoch !== undefined ? { ownerEpoch: old.ownerEpoch } : {}),
                ...(old.placement ? { placement: old.placement } : {}),
                ...(old.migratable !== undefined ? { migratable: old.migratable } : {}),
                ...(old.ownershipStatus ? { ownershipStatus: old.ownershipStatus } : {}),
                ...(old.detachedFolders ? { detachedFolders: old.detachedFolders } : {}),
              }
            : preNewBotLease
              ? {
                  homeHostId: preNewBotLease.homeHostId,
                  ownerEpoch: preNewBotLease.ownerEpoch,
                  placement: preNewBotLease.placement,
                  migratable: preNewBotLease.migratable,
                  ownershipStatus: preNewBotLease.ownershipStatus,
                }
              : {
                  homeHostId: this.multihost.hostId,
                  ownerEpoch: 0,
                  placement: "active" as const,
                  migratable: false,
                  ownershipStatus: "active" as const,
                };
          const { share: _shareProjection, agentConfig: rawAgentConfig, thinkingLevel: rawThinkingLevel, skillIds: rawSkillIds, approvalPolicy: rawApprovalPolicy, ...editable } = cmd.bot;
          const b = this.defaultBot({ ...old, ...editable, ...ownershipFields }, l);
          if (rawApprovalPolicy === null) {
            delete b.approvalPolicy;
          } else if (rawApprovalPolicy !== undefined) {
            const normalizedPolicy = normalizeBotApprovalPolicy(rawApprovalPolicy);
            b.approvalPolicy = { ...normalizedPolicy, updatedAt: Date.now() };
          } else if (old?.approvalPolicy) {
            b.approvalPolicy = copy(old.approvalPolicy);
          } else {
            delete b.approvalPolicy;
          }
          if (rawSkillIds !== undefined) {
            const validSkills = [...new Set(rawSkillIds.map((id) => id.trim()).filter((id) => isValidSkillId(id)))];
            if (validSkills.length) b.skillIds = validSkills;
            else delete b.skillIds;
          } else if (old) {
            if (old.skillIds?.length) b.skillIds = [...old.skillIds];
            else delete b.skillIds;
          } else {
            const readyIds = new Set(this.skills.entries().filter((s) => s.health === "ready").map((s) => s.id));
            const inherited = [...new Set((l.data.settings.defaultSkillIds ?? []).filter((id) => readyIds.has(id)))];
            if (inherited.length) b.skillIds = inherited;
            else delete b.skillIds;
          }
          if (rawAgentConfig === null) {
            delete b.agentConfig;
          } else if (rawAgentConfig !== undefined) {
            if (!LOCAL_AGENT_IDS.includes(rawAgentConfig.agentId)) throw new Error("本机智能体无效");
            if (rawAgentConfig.agentId !== "antigravity") throw new Error("该本机智能体即将支持，暂不可选");
            const nextModel = rawAgentConfig.model?.trim() || "default";
            const modelChanged =
              old?.agentConfig?.agentId !== rawAgentConfig.agentId ||
              (old?.agentConfig?.model?.trim() || "default") !== nextModel;
            if (modelChanged && nextModel !== "default") {
              const status = this.localAgents.statuses().find(a => a.id === rawAgentConfig.agentId);
              const hasConcreteCatalog = Boolean(status?.models.some(id => id !== "default"));
              if (status && hasConcreteCatalog && !status.catalogDegraded && !status.models.includes(nextModel)) {
                throw new Error(`所选模型（${nextModel}）不在当前可用模型列表中，请先刷新模型列表后重试`);
              }
            }
            b.agentConfig = {
              agentId: rawAgentConfig.agentId,
              model: nextModel,
            };
          } else if (old?.agentConfig) {
            b.agentConfig = copy(old.agentConfig);
          } else {
            delete b.agentConfig;
          }
          if (rawThinkingLevel === null) {
            delete b.thinkingLevel;
          } else if (rawThinkingLevel !== undefined) {
            if (!THINKING_LEVELS.includes(rawThinkingLevel)) throw new Error("思考等级无效");
            b.thinkingLevel = rawThinkingLevel;
          } else if (old?.thinkingLevel !== undefined) {
            b.thinkingLevel = old.thinkingLevel;
          } else {
            delete b.thinkingLevel;
          }
          // Reject the retired per-Bot provider/model fields at the shared command boundary.
          if ("provider" in cmd.bot || "model" in cmd.bot) throw new Error("请从模型配置中选择 Bot 的模型");
          if ("cwd" in cmd.bot || "enabledExecutors" in cmd.bot) throw new Error("Bot 不再有单一工作目录，请改用关联文件夹");
          if (b.maxConcurrent !== undefined && (!Number.isSafeInteger(b.maxConcurrent) || b.maxConcurrent < 1))
            throw new Error("事项并发上限必须是正整数");
          if (b.agentConfig && !l.data.modelConfigs.some(c => c.id === b.modelConfigId)) {
            b.modelConfigId = l.data.defaultModelConfigId;
          }
          this.resolveModel(b, l);
          if ([b.pinned, b.hidden].some((v) => v !== undefined && typeof v !== "boolean")) throw new Error("Bot 的置顶或隐藏状态无效");
          if (b.pinned && b.hidden) throw new Error("隐藏的 Bot 不能置顶");
          // Sidebar order comes from these timestamps; the host never sets them.
          const pinnedAt = old?.pinned ? old.pinnedAt : Date.now();
          if (b.pinned && pinnedAt !== undefined) b.pinnedAt = pinnedAt;
          else delete b.pinnedAt;
          const createdAt = old ? old.createdAt : Date.now();
          if (createdAt === undefined) delete b.createdAt;
          else b.createdAt = createdAt;
          if (old?.lastReplyAt === undefined) delete b.lastReplyAt;
          else b.lastReplyAt = old.lastReplyAt;
          b.name = b.name.trim();
          applyBotSupervisor(b, cmd.bot, l.data.bots, new Set(l.knownRemoteBotIds ?? []));
          if (!Array.isArray(b.folders) || b.folders.some((p) => typeof p !== "string" || !p.trim()))
            throw new Error("关联文件夹无效");
          b.folders = [...new Set(await Promise.all(b.folders.map(async (p) => {
            const path = await realpath(resolve(p)).catch(() => { throw new Error(`文件夹不存在：${p}`); });
            if (!(await stat(path)).isDirectory()) throw new Error(`不是文件夹：${p}`);
            return path;
          })))];
          mkdirSync(b.workspace, { recursive: true });
          const wasAntigravity = old ? this.isAntigravityBot(old) : false;
          const nowAntigravity = this.isAntigravityBot(b);
          if (nowAntigravity) {
            if (!wasAntigravity && cmd.bot.instructions === undefined) {
              b.instructions = this.agentsFiles.reconcile(b.workspace, b.instructions, true);
            } else {
              this.agentsFiles.writeFromBot(b.workspace, b.instructions, true);
            }
          }
          const removedSkill = old?.skillIds?.some((id) => !(b.skillIds ?? []).includes(id)) ?? false;
          if (
            old &&
            (wasAntigravity !== nowAntigravity ||
              old.agentConfig?.model !== b.agentConfig?.model ||
              (nowAntigravity && removedSkill))
          ) {
            if (nowAntigravity && removedSkill && l.cliSessions) {
              delete l.cliSessions[b.threadId];
            }
            this.agyRuntime.dropBot(b.threadId);
          }
          await this.putBot(tx, l, b);
          break;
        }
        case "bot.delete": {
          const bot = l.data.bots.find((b) => b.id === cmd.botId);
          if (!bot) throw new Error("Bot 不存在");
          this.assertBotExecutable(bot);
          if (l.data.bots.length === 1) throw new Error("至少保留一个 Bot");
          const works = l.data.works.filter((w) => w.ownerBotId === bot.id || w.threadId === bot.threadId);
          const workIds = new Set(works.map((w) => w.id));
          const assignmentIds = new Set(l.data.assignments.filter((a) => workIds.has(a.workId)).map((a) => a.id));
          if (
            l.data.typing[bot.threadId] ||
            this.hasActiveFrontRun(bot.threadId) ||
            works.some((w) => w.state !== "ended") ||
            l.inbox.some((i) => i.threadId === bot.threadId) ||
            l.effects.some((e) => assignmentIds.has(e.assignmentId))
          )
            throw new Error("Bot 还在回复或有进行中的事项，请先停止后再删除");
          const deletion = this.multihost.shareDeletionFor(bot);
          if (deletion) (l.pendingShareDeletions ??= []).push(deletion);
          l.data.bots = l.data.bots.filter((b) => b.id !== bot.id);
          removeBotFromSupervisorLists(l.data.bots, bot.id);
          removeBotFromTeams(l.data.teams, bot.id);
          updateMcpBotAccess(l, bot.id, false);
          l.data.threads = l.data.threads.filter((t) => t.id !== bot.threadId);
          l.data.messages = l.data.messages.filter((m) => m.threadId !== bot.threadId);
          l.data.works = l.data.works.filter((w) => !workIds.has(w.id));
          l.data.assignments = l.data.assignments.filter((a) => !assignmentIds.has(a.id));
          l.data.artifacts = l.data.artifacts.filter((a) => !workIds.has(a.workId));
          l.data.attentions = l.data.attentions.filter((a) => a.botId !== bot.id && a.threadId !== bot.threadId);
          l.data.rules = l.data.rules.filter((r) => r.botId !== bot.id);
          l.data.routines = l.data.routines.filter((r) => r.botId !== bot.id);
          l.data.memories = l.data.memories.filter((m) => m.botId !== bot.id);
          l.reports = l.reports.filter((r) => !assignmentIds.has(r.assignmentId));
          l.approvals = l.approvals.filter((a) => !workIds.has(a.workId));
          const archives = l.messageArchives;
          const archiveMeta = archives?.[bot.threadId];
          if (archiveMeta && archives) {
            for (let i = 0; i < archiveMeta.chunkCount; i++) {
              await tx.retireDoc(MessageArchivePageDoc, this.root.id, messageArchiveKey(bot.threadId, i));
            }
            delete archives[bot.threadId];
          }
          if (l.data.threadHistory) delete l.data.threadHistory[bot.threadId];
          for (const [id, hint] of this.messageChunkHint) {
            if (hint.threadId === bot.threadId) this.messageChunkHint.delete(id);
          }
          delete l.data.typing[bot.threadId];
          if (l.data.chatActivity) delete l.data.chatActivity[bot.threadId];
          if (l.data.chatTools) delete l.data.chatTools[bot.threadId];
          delete l.data.errors[bot.threadId];
          if (l.activeSources) delete l.activeSources[bot.threadId];
          if (l.activeRelays) delete l.activeRelays[bot.threadId];
          if (l.botRelayLog) l.botRelayLog = l.botRelayLog.filter((r) => r.fromBotId !== bot.id && r.toBotId !== bot.id);
          if (l.cliSessions) delete l.cliSessions[bot.threadId];
          this.agyRuntime.dropBot(bot.threadId);
          changed(l);
          break;
        }
        case "team.upsert": {
          if (guest) throw ownerOnly();
          upsertBotTeam(
            l.data.teams ??= [],
            cmd.team,
            l.data.bots,
            new Set(l.knownRemoteBotIds ?? []),
            Date.now(),
            () => uid("team"),
          );
          changed(l);
          break;
        }
        case "team.delete": {
          if (guest) throw ownerOnly();
          if (!deleteBotTeam(l.data.teams ??= [], cmd.teamId)) {
            throw new Error("团队不存在");
          }
          changed(l);
          break;
        }
        case "model.upsert":
        case "model.add-many":
        case "model.default":
        case "model.delete": {
          if (!this.options.modelSettings) throw new Error("模型管理不可用");
          const active = l.data.assignments.filter(a => a.state !== "ended");
          if (cmd.type === "model.upsert" && (l.data.bots.some(b => b.modelConfigId === cmd.config?.id && (l.data.typing[b.threadId] || this.hasActiveFrontRun(b.threadId))) || active.some(a => a.brief.modelConfigId === cmd.config?.id))) throw new Error("模型正在运行，请结束后再修改");
          await this.options.modelSettings.apply(cmd, [...l.data.bots.map(b => b.modelConfigId), ...active.map(a => a.brief.modelConfigId ?? "")]);
          Object.assign(l.data, this.options.modelSettings.view());
          changed(l);
          break;
        }
        case "attention.reply": {
          const a = l.data.attentions.find((a) => a.id === cmd.attentionId);
          if (guest && !guest.active()) throw shareUnavailable();
          if (guest && (!a || !guestMayAnswer(guest, a))) throw ownerOnly();
          if (!a || a.state !== "open") throw new Error("提问已处理或不存在");
          const attBot = l.data.bots.find((b) => b.id === a.botId);
          if (attBot) this.assertBotExecutable(attBot);
          if (typeof cmd.value !== "string" || !cmd.value.trim())
            throw new Error("答复不能为空");
          await this.answerAttention(l, tx, a, cmd.value, cmd, guest);
          break;
        }
        case "work.cancel": {
          const w = l.data.works.find((item) => item.id === cmd.workId);
          const wBot = w ? l.data.bots.find((b) => b.id === w.ownerBotId) : undefined;
          if (wBot) this.assertBotExecutable(wBot);
          await this.cancelWork(l, tx, cmd.workId);
          break;
        }
        case "work.reassign": {
          const w = l.data.works.find((item) => item.id === cmd.workId);
          const wBot = w ? l.data.bots.find((b) => b.id === w.ownerBotId) : undefined;
          if (wBot) this.assertBotExecutable(wBot);
          await this.reassign(
            l,
            tx,
            cmd.workId,
            cmd.assignee,
            cmd.requestId,
            cmd.t3ProjectId,
          );
          break;
        }
        case "settings.update": {
          const s = cmd.settings;
          if (!s || typeof s !== "object") throw new Error("设置无效");
          if (s.permissions) {
            for (const k of [
              "files",
              "browser",
              "confirmPublish",
              "deleteFiles",
            ] as const) {
              if (typeof s.permissions[k] !== "boolean")
                throw new Error("权限开关无效");
            }
            l.data.settings.permissions = copy(s.permissions);
          }
          if (s.executor) {
            const e = s.executor;
            if (
              !THINKING_LEVELS.includes(e.thinkingLevel) ||
              typeof e.images !== "boolean" ||
              typeof e.projectInstructions !== "boolean" ||
              !Number.isInteger(e.contextWindow) ||
              (e.contextWindow !== 0 && (e.contextWindow < 32768 || e.contextWindow > 10_000_000))
            )
              throw new Error("执行器配置无效");
            l.data.settings.executor = {
              thinkingLevel: e.thinkingLevel,
              contextWindow: e.contextWindow,
              images: e.images,
              projectInstructions: e.projectInstructions,
            };
          }
          if (s.connectedFolders) {
            if (
              !Array.isArray(s.connectedFolders) ||
              s.connectedFolders.some((p) => typeof p !== "string" || !p.trim())
            )
              throw new Error("文件夹无效");
            l.data.settings.connectedFolders = await Promise.all(
              s.connectedFolders.map(async (p) => {
                try {
                  const path = await realpath(resolve(p));
                  if ((await stat(path)).isDirectory()) return path;
                } catch (error) {
                  const code = (error as NodeJS.ErrnoException).code;
                  if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`文件夹不存在：${p}`);
                  throw new Error(`无法访问文件夹：${p}`);
                }
                throw new Error("连接路径必须是文件夹");
              }),
            );
          }
          if (s.foregroundMaxTurns !== undefined) {
            if (!isForegroundMaxTurns(s.foregroundMaxTurns))
              throw new Error("foregroundMaxTurns 超出范围");
            l.data.settings.foregroundMaxTurns = s.foregroundMaxTurns;
          }
          for (const key of [
            "debounceMs",
            "maxConcurrent",
          ] as const)
            if (s[key] !== undefined) {
              const n = s[key]!;
              const min = key === "debounceMs" ? 0 : 1;
              const max = key === "debounceMs" ? 5000 : 16;
              if (!Number.isInteger(n) || n < min || n > max)
                throw new Error(`${key} 超出范围`);
              l.data.settings[key] = n;
            }
          changed(l);
          break;
        }
        case "rule.upsert": {
          const rule = copy(cmd.rule);
          this.validateRule(l, rule);
          const ruleBot = l.data.bots.find((b) => b.id === rule.botId);
          if (ruleBot) this.assertBotExecutable(ruleBot);
          rule.confirmed = true;
          this.saveRule(l, rule);
          changed(l);
          break;
        }
        case "routine.upsert": {
          const rtBot = l.data.bots.find((b) => b.id === cmd.routine.botId);
          if (rtBot) this.assertBotExecutable(rtBot);
          this.saveRoutine(l, cmd.routine, cmd.updateOnly);
          break;
        }
        case "routine.delete": {
          this.deleteRoutine(l, cmd.botId, cmd.routineId);
          break;
        }
        case "memory.upsert": {
          const memBot = l.data.bots.find((b) => b.id === cmd.memory.botId);
          if (memBot) this.assertBotExecutable(memBot);
          this.saveMemory(l, cmd.memory);
          break;
        }
        case "memory.delete": {
          const existingMem = l.data.memories.find((m) => m.id === cmd.memoryId);
          const memBot = existingMem ? l.data.bots.find((b) => b.id === existingMem.botId) : undefined;
          if (memBot) this.assertBotExecutable(memBot);
          this.forgetMemory(l, cmd.memoryId);
          break;
        }
        case "skill.access.update": {
          if (guest) throw ownerOnly();
          if (!isValidSkillId(cmd.skillId)) throw new Error("技能 ID 无效");
          const allowedSet = new Set(cmd.botIds);
          const prevDefaults = l.data.settings.defaultSkillIds ?? [];
          const grantingNewDefault = cmd.allowNewBots && !prevDefaults.includes(cmd.skillId);
          const grantingAnyBot = l.data.bots.some(
            (bot) =>
              bot.share?.role !== "guest" &&
              allowedSet.has(bot.id) &&
              !bot.skillIds?.includes(cmd.skillId),
          );
          if (grantingNewDefault || grantingAnyBot) {
            const entry = this.skills.get(cmd.skillId);
            if (!entry) throw new Error(`技能不存在：${cmd.skillId}`);
            if (entry.health !== "ready") {
              throw new Error(`技能不可用：${entry.reason ?? entry.health}`);
            }
          }
          const nextDefaults = cmd.allowNewBots
            ? [...new Set([...prevDefaults, cmd.skillId])]
            : prevDefaults.filter((id) => id !== cmd.skillId);
          if (nextDefaults.length) l.data.settings.defaultSkillIds = nextDefaults;
          else delete l.data.settings.defaultSkillIds;
          for (const bot of l.data.bots) {
            if (bot.share?.role === "guest") continue;
            const had = Boolean(bot.skillIds?.includes(cmd.skillId));
            const want = allowedSet.has(bot.id);
            if (want && !had) {
              bot.skillIds = [...new Set([...(bot.skillIds ?? []), cmd.skillId])];
            } else if (!want && had) {
              const next = (bot.skillIds ?? []).filter((id) => id !== cmd.skillId);
              if (next.length) bot.skillIds = next;
              else delete bot.skillIds;
              if (this.isAntigravityBot(bot)) {
                if (l.cliSessions) delete l.cliSessions[bot.threadId];
                droppedAgyThreads.push(bot.threadId);
              }
            }
          }
          changed(l);
          break;
        }
        case "bot.skill.set": {
          if (guest) throw ownerOnly();
          const bot = l.data.bots.find((b) => b.id === cmd.botId);
          if (!bot) throw new Error("Bot 不存在");
          this.assertBotExecutable(bot);
          if (cmd.enabled) {
            if (!isValidSkillId(cmd.skillId)) throw new Error("技能 ID 无效");
            const entry = this.skills.get(cmd.skillId);
            if (!entry) throw new Error(`技能不存在：${cmd.skillId}`);
            if (entry.health !== "ready") {
              throw new Error(`技能不可用：${entry.reason ?? entry.health}`);
            }
            bot.skillIds = [...new Set([...(bot.skillIds ?? []), cmd.skillId])];
          } else {
            const had = Boolean(bot.skillIds?.includes(cmd.skillId));
            const next = (bot.skillIds ?? []).filter((id) => id !== cmd.skillId);
            if (next.length) bot.skillIds = next;
            else delete bot.skillIds;
            if (had && this.isAntigravityBot(bot)) {
              if (l.cliSessions) delete l.cliSessions[bot.threadId];
              droppedAgyThreads.push(bot.threadId);
            }
          }
          changed(l);
          break;
        }
        case "bot.approval-policy.set": {
          if (guest) throw ownerOnly();
          const bot = l.data.bots.find((b) => b.id === cmd.botId);
          if (!bot) throw new Error("Bot 不存在");
          this.assertBotExecutable(bot);
          if (cmd.policy === null) {
            delete bot.approvalPolicy;
          } else {
            const normalizedPolicy = normalizeBotApprovalPolicy(cmd.policy);
            bot.approvalPolicy = { ...normalizedPolicy, updatedAt: Date.now() };
          }
          changed(l);
          break;
        }
        default:
          throw new Error("未知的协议命令");
      }
      l.requests[cmd.requestId] = digest;
    }, cmd.type === "bot.delete");
    for (const threadId of droppedAgyThreads) {
      this.agyRuntime.dropBot(threadId);
    }
    if (cmd.type === "bot.delete") await this.multihost.flushShareDeletions().catch(() => {});
    if (cmd.type === "bot.upsert" || cmd.type === "settings.update" || cmd.type.startsWith("model.")) {
      const l = await this.ledgerSnapshot();
      for (const b of l.data.bots) {
        await (
          await this.frontConversation(b.id)
        ).configure(this.frontAgent(b, l), ctx);
      }
      this.refreshAgentsFileWatchers(l);
      if (cmd.type === "bot.upsert") {
        void this.warmBotIfAntigravity(cmd.bot.id).catch(() => {});
      }
      if (cmd.type === "settings.update") await this.configureWorkers(l);
    }
    if (cmd.type === "work.cancel" || cmd.type === "attention.reply") {
      void this.cleanTmpIfIdle().catch(() => {});
    }
    const finalSeq = await this.sequence();
    if (!captureOnly) {
      emit({
        type: "ack",
        requestId: cmd.requestId,
        seq: finalSeq,
      });
    }
    return { seq: finalSeq, events: captured };
  }
  validateRule(l: Ledger, r: RouteRule) {
    if (
      !r?.id ||
      !r.name?.trim() ||
      !l.data.bots.some((b) => b.id === r.botId) ||
      !this.dispatchers.has(r.assignee) ||
      !r.match ||
      (!r.match.keywords?.length && !r.match.directory && !r.match.category)
    )
      throw new Error("规矩需要名称、匹配条件和派活对象");
    if (r.match.keywords?.some((k) => typeof k !== "string" || !k.trim()))
      throw new Error("关键词不能为空");
    // Herdr options belong to Herdr: switching a rule to another executor drops them, as reassigning a work does.
    if (r.assignee !== "herdr") { delete r.herdrAgent; delete r.herdrModel; }
    if (r.herdrAgent !== undefined || r.herdrModel !== undefined) {
      const launch = this.herdrLaunch(r.assignee, r.herdrAgent, r.herdrModel);
      if (launch.agent) r.herdrAgent = launch.agent; else delete r.herdrAgent;
      if (launch.model) r.herdrModel = launch.model; else delete r.herdrModel;
    }
  }
  private saveRule(l: Ledger, rule: RouteRule) {
    const index = l.data.rules.findIndex((r) => r.id === rule.id);
    if (index >= 0) l.data.rules.splice(index, 1);
    l.data.rules.push(rule);
  }
  saveRoutine(l: Ledger, r: Routine, updateOnly = false) {
    if (
      !r?.id ||
      !r.name?.trim() ||
      !r.prompt?.trim() ||
      !l.data.bots.some((b) => b.id === r.botId) ||
      !r.trigger
    ) {
      throw new Error("例行需要有效的名称、提示和触发条件");
    }
    if (isScheduleTrigger(r.trigger)) {
      if (
        !Number.isFinite(r.trigger.nextRunAt) ||
        (r.trigger.intervalMs !== undefined &&
          (!Number.isFinite(r.trigger.intervalMs) || r.trigger.intervalMs < 1000))
      ) {
        throw new Error("例行需要有效的名称、提示和时间，重复间隔至少一秒");
      }
    } else if (isWorkDoneTrigger(r.trigger)) {
      if (!r.trigger.workId?.trim()) {
        throw new Error("事件例行需要指定有效的上游事项");
      }
    } else {
      throw new Error("例行触发方式无效");
    }
    const index = l.data.routines.findIndex(existing => existing.id === r.id && existing.botId === r.botId);
    if (index < 0 && l.data.routines.some(existing => existing.id === r.id)) throw new Error("例行不属于当前 Bot");
    if (index < 0 && updateOnly) throw new Error("例行已不存在");
    const existing = index >= 0 ? l.data.routines[index] : undefined;
    if (isWorkDoneTrigger(r.trigger)) {
      const workId = r.trigger.workId.trim();
      const targetWork = l.data.works.find((w) => w.id === workId && w.ownerBotId === r.botId);
      const editingSameExistingDisabled =
        !r.enabled &&
        existing &&
        isWorkDoneTrigger(existing.trigger) &&
        existing.trigger.workId === workId;
      if (!targetWork) {
        if (!editingSameExistingDisabled) {
          if (l.data.works.some((w) => w.id === workId)) {
            throw new Error("关联的上游事项不属于当前 Bot");
          }
          throw new Error("关联的上游事项不存在");
        }
      } else if (r.enabled && targetWork.state === "ended") {
        if (targetWork.outcome === "done") {
          throw new Error(
            `上游事项「${targetWork.title}」已验收完成，无需再创建等待例行，可直接调用 work_detail 查看结果并继续下一步`,
          );
        }
        const status = targetWork.outcome === "failed" ? "已失败" : "已取消";
        throw new Error(`上游事项「${targetWork.title}」${status}，无法绑定完成后触发的例行`);
      }
    }
    const saved = copy(r);
    if (isWorkDoneTrigger(saved.trigger)) {
      saved.trigger.workId = saved.trigger.workId.trim();
    }
    if (saved.enabled) {
      delete saved.settlement;
    } else if (
      existing &&
      !existing.enabled &&
      existing.settlement &&
      isWorkDoneTrigger(existing.trigger) &&
      isWorkDoneTrigger(saved.trigger) &&
      existing.trigger.workId === saved.trigger.workId
    ) {
      saved.settlement = copy(existing.settlement);
    } else {
      delete saved.settlement;
    }
    if (index < 0) l.data.routines.push(saved);
    else l.data.routines[index] = saved;
    changed(l);
  }
  private settleWorkTriggeredRoutines(l: Ledger, work: Work): void {
    if (work.state !== "ended" || !work.outcome) return;
    // Skip before multihost is initialized (e.g. startup connector cleanup); runTick() reconciles once started.
    if (!this.multihost) return;
    const bot = l.data.bots.find((b) => b.id === work.ownerBotId);
    if (!bot || !this.isBotExecutableQuiet(bot)) return;
    const matched = l.data.routines.filter(
      (r) =>
        r.botId === work.ownerBotId &&
        r.enabled &&
        isWorkDoneTrigger(r.trigger) &&
        r.trigger.workId === work.id,
    );
    if (!matched.length) return;
    const now = Date.now();
    if (work.outcome === "done") {
      const deliveryMessage = l.data.messages.findLast(
        (m) => m.threadId === work.threadId && m.workId === work.id && m.kind === "result",
      );
      const deliverySummary = deliveryMessage?.text ?? "";
      const workArtifacts = l.data.artifacts.filter((a) => a.workId === work.id);
      for (const r of matched) {
        r.enabled = false;
        r.lastRunAt = now;
        r.settlement = { reason: "triggered", at: now };
        queueInput(
          l,
          {
            id: workDoneOccurrenceId(r.id, work.id, work.revision),
            threadId: bot.threadId,
            text: buildWorkDoneWakeText({
              routine: r,
              work,
              deliverySummary,
              artifacts: workArtifacts,
            }),
            messageIds: [],
            due: now,
            workId: work.id,
          },
          false,
        );
      }
      changed(l);
      return;
    }
    const reason = work.outcome === "failed" ? "work_failed" : "work_cancelled";
    for (const r of matched) {
      r.enabled = false;
      r.settlement = { reason, at: now };
    }
    const requestId = workAbortedNoticeRequestId(
      work.id,
      work.revision,
      matched.map((r) => r.id),
    );
    if (!l.data.messages.some((m) => m.requestId === requestId)) {
      addMessage(l, {
        threadId: work.threadId,
        author: { kind: "bot", id: work.ownerBotId },
        kind: "notice",
        text: formatWorkAbortedNotice(work, matched),
        workId: work.id,
        workTitle: work.title,
        requestId,
      });
    }
    changed(l);
  }
  private deleteRoutine(l: Ledger, botId: string, routineId: string) {
    const index = l.data.routines.findIndex(r => r.id === routineId && r.botId === botId);
    const owner = l.data.bots.find(b => b.id === botId);
    if (index < 0 || !owner) throw new Error("例行不存在或不属于当前 Bot");
    this.assertBotExecutable(owner);
    l.data.routines.splice(index, 1);
    changed(l);
  }
  saveMemory(l: Ledger, memory: Omit<Memory, "revision">) {
    if (!memory.id.trim() || !memory.text.trim() || !l.data.bots.some(b => b.id === memory.botId))
      throw new Error("记忆无效");
    const index = l.data.memories.findIndex(current => current.id === memory.id && current.botId === memory.botId);
    if (index < 0 && l.data.memories.some(current => current.id === memory.id)) throw new Error("记忆不属于当前 Bot");
    const previous = l.data.memories[index];
    const value = { ...memory, revision: (previous?.revision ?? 0) + 1 };
    if (index < 0) l.data.memories.push(value);
    else l.data.memories[index] = value;
    changed(l);
  }
  forgetMemory(l: Ledger, id: string, botId?: string) {
    if (!id.trim()) throw new Error("记忆编号不能为空");
    const remaining = l.data.memories.filter(m => m.id !== id || (botId !== undefined && m.botId !== botId));
    if (remaining.length === l.data.memories.length) throw new Error(botId ? "记忆不存在或不属于当前 Bot" : "记忆不存在");
    l.data.memories = remaining;
    changed(l);
  }
  private async applyLocalAttentionResolution(
    l: Ledger,
    tx: Tx,
    a: Attention,
    value: string,
    inputId: string,
    approved: boolean,
    answeredVia: AttentionAnswerSource,
  ) {
    a.state = "resolved";
    a.value = value;
    a.answeredVia = answeredVia;
    changed(l);
    if (a.routineDeletion) {
      const target = a.routineDeletion;
      const routine = l.data.routines.find(r => r.id === target.id && r.botId === a.botId);
      let text = "已取消删除例行";
      if (approved && routine?.name === target.name && routine.prompt === target.prompt) {
        this.deleteRoutine(l, a.botId, target.id);
        text = `已删除例行「${target.name}」`;
      } else if (approved) {
        text = "例行已变更或不存在，未执行删除";
      }
      addMessage(l, {
        threadId: a.threadId,
        author: { kind: "bot", id: a.botId },
        kind: "notice",
        text,
        requestId: `routine-delete-answer:${a.id}`,
      });
      return;
    }
    if (a.kind === "rule" && a.rule) {
      if (approved) {
        a.rule.confirmed = true;
        a.rule.enabled = true;
        this.saveRule(l, a.rule);
      }
      addMessage(l, {
        threadId: a.threadId,
        author: { kind: "bot", id: a.botId },
        kind: "notice",
        text: approved ? `规矩已启用：${a.rule.name}` : "已取消这条规矩",
        requestId: `rule-answer:${a.id}`,
      });
      return;
    }
    if (a.kind === "approval" && a.action && a.workId && a.assignmentId) {
      l.approvals.push({
        id: a.id,
        workId: a.workId,
        assignmentId: a.assignmentId,
        fingerprint: actionKey(a.action),
        approved,
        used: false,
      });
      const reportId = a.id.startsWith("report-attention:") ? a.id.slice("report-attention:".length) : undefined;
      const externalReport = reportId && (await this.reportOwner(tx, l, reportId)) === a.assignmentId ? reportId : undefined;
      const assignment = l.data.assignments.find(
        (x) => x.id === a.assignmentId,
      );
      if (assignment?.assignee.startsWith("acp") && externalReport)
        l.effects.push({
          id: inputId,
          kind: "permission",
          assignmentId: a.assignmentId,
          text: value,
          reportId: externalReport,
          approved,
        });
      else if (assignment)
        l.effects.push({
          id: inputId,
          kind: "send",
          assignmentId: a.assignmentId,
          text: approved
            ? `用户已批准具体动作。现在重试同一内容的工具调用，不扩大批准范围：${JSON.stringify(a.action)}`
            : `用户拒绝动作：${JSON.stringify(a.action)}。不得重试或绕过，汇报受阻。`,
        });
    } else if (a.kind === "external") {
      // Acknowledgement is not an execution input. The adapter must observe real completion.
    } else if (a.assignmentId) {
      l.effects.push({
        id: inputId,
        kind: "send",
        assignmentId: a.assignmentId,
        text: value,
      });
    } else if (a.workId) {
      const w = l.data.works.find((w) => w.id === a.workId)!;
      if (w.assignmentId)
        l.effects.push({
          id: inputId,
          kind: "send",
          assignmentId: w.assignmentId,
          text: value,
        });
      else if (approved)
        await this.assign(
          l,
          tx,
          w,
          a.options[0] ?? "self",
          `${inputId}:approved`,
          { kind: "new" },
        );
      else if (a.id.startsWith("dispatch:")) await this.cancelWork(l, tx, w.id);
    } else
      queueInput(l, {
        id: `attention:${a.id}`,
        threadId: a.threadId,
        text: `用户回答提问 ${a.question}：${value}`,
        messageIds: [],
        due: Date.now(),
      });
    if (a.workId && a.kind !== "external") {
      const w = l.data.works.find((w) => w.id === a.workId);
      if (w && w.state === "open") {
        w.phase = "running";
        touchWork(l, w.id);
      }
    }
  }
  async answerAttention(
    l: Ledger,
    tx: Tx,
    a: Attention,
    value: string,
    source: Extract<HostMessage, { type: "message.send" | "message.send-images" | "message.send-files" | "attention.reply" }>,
    guest?: GuestPrincipal,
  ) {
    if (guest && !guest.active()) throw shareUnavailable();
    if (guest && !guestMayAnswer(guest, a)) throw ownerOnly();
    const inputId = source.requestId;
    const answeredVia: AttentionAnswerSource = guest ? { kind: "person", id: `acct:${guest.guestAccountId}` } :
      source.type === "attention.reply" ? { kind: "card" } : { kind: "chat" };
    if (a.routineDeletion && (source.type !== "attention.reply" || (value !== "删除" && value !== "取消"))) {
      throw new Error("请在例行删除卡片上选择删除或取消");
    }
    const approved = a.routineDeletion ? value === "删除" :
      /^(同意|批准|确认|继续|允许|yes|approve|approved)$/i.test(value.trim()) ||
      (a.id.startsWith("dispatch:") && value === a.options[0]);
    if (a.remoteRequest) {
      let answers = source.type === "attention.reply" ? source.answers : undefined;
      const reportId = a.id.slice("report-attention:".length);
      const active = l.data.assignments.find(assignment => assignment.id === a.assignmentId && assignment.state === "running");
      const executorLabel = a.remoteRequest.executor?.label ?? "T3 Code";
      if (a.remoteRequest.kind === "external") throw new Error(`请打开 ${executorLabel} 处理此请求`);
      if (!active || !this.dispatchers.get(active.assignee)?.respondRequest) throw new Error(`${executorLabel} 请求已失效`);
      if (a.replyPending) throw new Error("答复正在提交");
      if (a.remoteRequest.kind === "question") {
        answers = validateT3Answers(a.remoteRequest.questions, answers);
        value = a.remoteRequest.questions.flatMap(question => answers![question.id]!.map(answer =>
          question.options.find(option => option.value === answer)?.label ?? answer,
        )).join(" / ") || "已提交答复";
      } else {
        if (!approved && !/^(拒绝|不同意|取消|no)$/i.test(value.trim())) throw new Error("请选择批准或拒绝");
        value = approved ? "批准" : "拒绝";
        if (!a.remoteRequest.options.includes(value as "批准" | "拒绝")) throw new Error(`${executorLabel} 未提供该审批选项`);
      }
      a.replyPending = true;
      a.answeredVia = answeredVia;
      l.effects.push({ id: inputId, kind: "remote-reply", assignmentId: active.id, text: value, reportId,
        ...(answers ? { answers } : {}), ...(guest ? { shareGrantId: guest.grantId } : {}) });
      changed(l);
      return;
    }
    await this.applyLocalAttentionResolution(l, tx, a, value, inputId, approved, answeredVia);
    if (source.type === "attention.reply") {
      addMessage(l, {
        threadId: a.threadId,
        author: personAuthor(guest),
        kind: "text",
        text: value,
        requestId: `attention-answer:${inputId}`,
        attentionReplyTo: a.id,
        ...(guest ? { shareGrantId: guest.grantId } : {}),
        ...(a.workId ? { workId: a.workId } : {}),
      });
    }
  }
  async answerAttentionAsBot(
    botId: string,
    args: {
      attentionId: string;
      answers: RemoteAnswers | string;
      sourceMessageIds: string[];
      reply?: string;
    },
    taskId: string,
  ): Promise<{
    status: "submitted_pending_confirmation" | "resolved_local" | "already_resolved" | "reply_pending";
    attentionId: string;
    value?: string;
    answeredVia?: string;
    answeredBy?: string;
    message: string;
  }> {
    const uniqueSourceIds = [...new Set(args.sourceMessageIds.map(id => id.trim()).filter(Boolean))];
    if (!uniqueSourceIds.length) throw new Error("必须提供同一会话中的用户来源消息 ID");
    const preSnapshot = await this.ledgerSnapshot();
    const preBot = preSnapshot.data.bots.find(b => b.id === botId);
    if (!preBot) throw new Error("Bot 不存在");
    this.assertBotExecutable(preBot);
    const archivedMessages = new Map<string, Message>();
    const loadMessage = async (id: string) => {
      if (archivedMessages.has(id)) return archivedMessages.get(id);
      const live = preSnapshot.data.messages.find(m => m.id === id && m.threadId === preBot.threadId);
      if (live) {
        archivedMessages.set(id, live);
        return live;
      }
      const found = await this.findMessage(id, preBot.threadId);
      if (found) archivedMessages.set(id, found);
      return found;
    };
    for (const id of new Set([...uniqueSourceIds, ...(preSnapshot.activeSources?.[preBot.threadId] ?? [])])) {
      const m = await loadMessage(id);
      if (m?.replyTo) await loadMessage(m.replyTo);
    }
    const preAttention = preSnapshot.data.attentions.find((item) => item.id === args.attentionId);
    const replyHostedImages = args.reply?.trim()
      ? await this.prepareOutboundHostedImages({
          botId,
          text: args.reply.trim(),
          ...(preAttention?.workId ? { workId: preAttention.workId } : {}),
          userMessageIds: uniqueSourceIds,
        })
      : undefined;
    return this.mutateState(async (l, tx) => {
      const bot = l.data.bots.find(b => b.id === botId);
      if (!bot) throw new Error("Bot 不存在");
      this.assertBotExecutable(bot);
      const a = l.data.attentions.find(item => item.id === args.attentionId);
      if (!a || a.botId !== bot.id || a.threadId !== bot.threadId) {
        throw new Error("提问不属于当前会话或不存在");
      }
      const resolvedMessages = new Map<string, Message>();
      for (const m of l.data.messages) if (m.threadId === bot.threadId) resolvedMessages.set(m.id, m);
      for (const [mid, m] of archivedMessages) if (m.threadId === bot.threadId && !resolvedMessages.has(mid)) resolvedMessages.set(mid, m);
      const activeIds = l.activeSources?.[bot.threadId] ?? [];
      const guestSources = [...new Set([...activeIds, ...uniqueSourceIds])].flatMap(id => {
        const message = resolvedMessages.get(id);
        return message?.author.kind === "person" && message.author.id !== "me" ? [message] : [];
      });
      let guestSource: GuestPrincipal | undefined;
      for (const message of guestSources) {
        const principal = this.multihost.principalForGuestMessage(message);
        if (!guestMayAnswer(principal, a)) throw ownerOnly();
        guestSource = principal;
      }
      if (guestSource && !guestSources.some(message => uniqueSourceIds.includes(message.id))) throw ownerOnly();
      if (a.routineDeletion || a.kind === "approval" || a.remoteRequest?.kind === "approval") {
        throw new Error("权限审批必须由你本人在卡片上操作");
      }
      if (a.kind === "external" || a.remoteRequest?.kind === "external") {
        throw new Error("该请求需要用户本人在电脑上的 T3 Code 处理，不能代答");
      }
      if (a.kind === "rule") {
        throw new Error("派活规矩确认必须由用户本人在卡片上操作");
      }
      if (a.kind !== "decision" || (a.remoteRequest && a.remoteRequest.kind !== "question")) {
        throw new Error("此类提问不能由 Bot 代答");
      }
      const taskKey = `question-answer:${taskId}`;
      if (l.requests[taskKey]) {
        return {
          status: a.state === "resolved" ? "resolved_local" as const : "submitted_pending_confirmation" as const,
          attentionId: a.id,
          ...(a.value ? { value: a.value } : {}),
          message: a.state === "resolved" ? "已提交答复并向用户发出确认回执，请直接调用 pass" : "已向 T3 Code 提交结构化答复，等待确认；确认后系统会自动发出聊天回执，请直接调用 pass，不要提前宣称已解除",
        };
      }
      if (a.state === "resolved") {
        const answeredBy = answerSourceLabel(a);
        const value = a.value ?? "已处理";
        return {
          status: "already_resolved" as const,
          attentionId: a.id,
          value,
          answeredVia: a.answeredVia?.kind ?? "unknown",
          answeredBy,
          message: `该提问已结束（来源：${answeredBy}，已选答案：${value}），未重复提交。如与用户当前意愿不一致，请告知用户并在需要时用 work_send 发送更正`,
        };
      }
      if (a.replyPending) {
        const answeredBy = answerSourceLabel(a);
        return {
          status: "reply_pending" as const,
          attentionId: a.id,
          answeredVia: a.answeredVia?.kind ?? "unknown",
          answeredBy,
          message: "该提问的答复正在提交中，等待 T3 Code 确认，未重复提交",
        };
      }

      const sourceMessages = uniqueSourceIds.map(id => resolvedMessages.get(id));
      if (sourceMessages.some((m): m is undefined => !m || m.threadId !== bot.threadId || m.author.kind !== "person")) {
        throw new Error("来源消息必须是当前会话中的用户消息");
      }
      const sources = sourceMessages as Message[];
      const askIndex = l.data.messages.findIndex(msg => msg.threadId === bot.threadId && msg.requestId === `ask:${a.id}`);
      for (const m of sources) {
        if (m.createdAt < a.createdAt) {
          throw new Error("来源消息早于提问创建时间，不能作为此提问的答复依据");
        }
        if (m.createdAt === a.createdAt && askIndex >= 0) {
          const msgIndex = l.data.messages.indexOf(m);
          if (msgIndex >= 0 && msgIndex < askIndex) {
            throw new Error("来源消息早于提问创建时间，不能作为此提问的答复依据");
          }
        }
      }
      const duplicateBinding = l.data.attentions.find(
        other =>
          other.id !== a.id &&
          (other.state === "resolved" || other.replyPending) &&
          (other.answeredVia?.kind === "bot" || other.answeredVia?.kind === "person") &&
          other.answeredVia.messageIds?.some(mid => uniqueSourceIds.includes(mid)),
      );
      if (duplicateBinding) {
        throw new Error("来源消息已用于答复另一张提问卡，不能重复绑定");
      }
      for (const m of sources) {
        if (m.replyTo) {
          const quoted = resolvedMessages.get(m.replyTo);
          if (quoted?.attentionId && quoted.attentionId !== a.id) {
            throw new Error("来源消息引用了另一张提问卡，不能用于答复当前提问");
          }
        }
        if (m.workId && a.workId && m.workId !== a.workId) {
          throw new Error("来源消息关联了其他事项，不能用于答复当前提问");
        }
      }
      const openCards = l.data.attentions.filter(x => x.threadId === bot.threadId && x.state === "open" && (!guestSource || guestMayAnswer(guestSource, x)));
      if (openCards.length > 1) {
        const explicitlyTargets = sources.some(m => {
          const quoted = m.replyTo ? resolvedMessages.get(m.replyTo) : undefined;
          if (quoted?.attentionId === a.id) return true;
          return Boolean(a.workId && m.workId === a.workId && openCards.filter(x => x.workId === a.workId).length === 1);
        });
        if (!explicitlyTargets) {
          throw new Error("当前会话有多个待答提问，来源消息未明确引用此提问卡，请用户在原聊天卡片上点选或引用对应提问后回复");
        }
      }

      const confirmedAt = Math.max(...sources.map(m => m.createdAt));
      const answeredVia: AttentionAnswerSource = guestSource ? { kind: "person", id: `acct:${guestSource.guestAccountId}`, messageIds: uniqueSourceIds } :
        { kind: "bot", messageIds: uniqueSourceIds };
      if (a.remoteRequest?.kind === "question") {
        if (typeof args.answers === "string") throw new Error("请按提问卡的问题编号传入结构化答复");
        const answers = validateT3Answers(a.remoteRequest.questions, args.answers);
        const active = l.data.assignments.find(assignment => assignment.id === a.assignmentId && assignment.state === "running");
        if (!active || !this.dispatchers.get(active.assignee)?.respondRequest) throw new Error("T3 Code 请求已失效");
        const displayValue = a.remoteRequest.questions.flatMap(question => answers[question.id]!.map(answer =>
          question.options.find(option => option.value === answer)?.label ?? answer,
        )).join(" / ") || "已提交答复";
        const reportId = a.id.slice("report-attention:".length);
        const effectId = `bot-answer:${a.id}`;
        a.replyPending = true;
        a.answeredVia = answeredVia;
        if (!l.effects.some(e => e.id === effectId)) {
          l.effects.push({
            id: effectId,
            kind: "remote-reply",
            assignmentId: active.id,
            text: displayValue,
            reportId,
            answers,
            ...(guestSource ? { shareGrantId: guestSource.grantId } : {}),
            botAnswer: {
              attentionId: a.id,
              messageIds: uniqueSourceIds,
              confirmedAt,
              ...(args.reply?.trim() ? { reply: args.reply.trim() } : {}),
            },
          });
        }
        l.requests[taskKey] = "done";
        clearThreadActivity(l, a.threadId);
        changed(l);
        return {
          status: "submitted_pending_confirmation" as const,
          attentionId: a.id,
          value: displayValue,
          message: "已向 T3 Code 提交结构化答复，等待确认；确认后系统会自动发出聊天回执，请直接调用 pass，不要提前宣称已解除",
        };
      }

      const chosenValue = typeof args.answers === "string"
        ? args.answers.trim()
        : Object.values(args.answers).flat().map(s => s.trim()).filter(Boolean).join(" / ");
      if (!chosenValue) throw new Error("答复不能为空");
      const approved =
        /^(同意|批准|确认|继续|允许|yes|approve|approved)$/i.test(chosenValue) ||
        (a.id.startsWith("dispatch:") && chosenValue === a.options[0]);
      await this.applyLocalAttentionResolution(l, tx, a, chosenValue, `bot-answer:${a.id}`, approved, answeredVia);
      const work = a.workId ? l.data.works.find(w => w.id === a.workId) : undefined;
      const receiptId = `bot-answer-receipt:${a.id}`;
      if (!l.requests[receiptId]) {
        addMessage(l, {
          threadId: a.threadId,
          author: { kind: "bot", id: a.botId },
          kind: "text",
          text: formatBotAnswerReceipt(confirmedAt, chosenValue, args.reply),
          requestId: receiptId,
          attentionReplyTo: a.id,
          ...(work ? { workId: work.id, workTitle: work.title } : a.workId ? { workId: a.workId } : {}),
          ...(replyHostedImages ? { hostedImages: replyHostedImages } : {}),
        });
        l.requests[receiptId] = "done";
      }
      clearThreadActivity(l, a.threadId);
      l.requests[taskKey] = "done";
      changed(l);
      return {
        status: "resolved_local" as const,
        attentionId: a.id,
        value: chosenValue,
        message: "已提交答复并向用户发出确认回执，请直接调用 pass",
      };
    });
  }
  openAttention(
    l: Ledger,
    input: Omit<Attention, "state" | "createdAt" | "requestedBy" | "requestedByName" | "viewerMayAnswer">,
    hostedImages?: Record<string, HostedMessageImage>,
  ) {
    const old = l.data.attentions.find((a) => a.id === input.id);
    if (old) return old;
    const work = input.workId ? l.data.works.find(w => w.id === input.workId && w.threadId === input.threadId) : undefined;
    const requester = input.workId ? { requestedBy: work?.requestedBy ?? "me" as const, ...(work?.requestedByName ? { requestedByName: work.requestedByName } : {}) } :
      triggerRequester((l.activeSources?.[input.threadId] ?? []).map(id => l.data.messages.find(m => m.id === id && m.threadId === input.threadId)));
    const attributed = !isExecutorPermissionAttention(input) && (input.kind === "decision" || input.kind === "approval") && !input.rule && !input.routineDeletion && input.remoteRequest?.kind !== "external";
    const a: Attention = { ...input, ...(attributed ? requester : {}), state: "open", createdAt: Date.now() };
    l.data.attentions.push(a);
    if (a.workId) {
      const w = l.data.works.find((w) => w.id === a.workId);
      if (w && w.state === "open") {
        w.phase = "waiting";
        touchWork(l, w.id);
      }
    }
    addMessage(l, {
      threadId: a.threadId,
      author: { kind: "bot", id: a.botId },
      kind: "ask",
      text: a.question,
      requestId: `ask:${a.id}`,
      attentionId: a.id,
      ...(hostedImages ? { hostedImages } : {}),
      ...(a.workId ? { workId: a.workId } : {}),
    });
    return a;
  }

  private resolveRemoteAttention(
    l: Ledger,
    assignmentId: string,
    reportId: string,
    value: string,
    answeredVia?: AttentionAnswerSource,
  ) {
    const attention = l.data.attentions.find(entry => entry.assignmentId === assignmentId && entry.id === `report-attention:${reportId}`);
    if (attention?.state !== "open") return;
    attention.state = "resolved";
    attention.value = value;
    if (answeredVia) attention.answeredVia = answeredVia;
    delete attention.replyPending;
    const work = l.data.works.find(entry => entry.id === attention.workId);
    if (work?.state === "open" && work.phase === "waiting" && !l.data.attentions.some(entry => entry.assignmentId === assignmentId && entry.state === "open")) {
      work.phase = "running";
      touchWork(l, work.id);
    }
    changed(l);
  }

  /** The assignee the user explicitly named; see `mentionedAssignees`. */
  namedAssignee(l: Ledger, texts: string[]): string | undefined {
    return this.mentionedAssignees(l, texts).named;
  }
  /**
   * Judged from the latest message that mentions an assignee: the one it names, and the ones it says not to use.
   * A negated mention ("不要用 T3", "别自己干了") names nothing, and never falls back to an older message.
   */
  mentionedAssignees(l: Ledger, texts: string[]): { named?: string; refused: string[] } {
    const verb = "(?:用|交给|派给|换成?|使用)\\s*";
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const acp = l.data.connectors.filter((c) => c.transport === "acp" && c.dispatch);
    const remote = l.data.connectors.filter(c => c.remoteT3).toSorted((a, b) => b.name.length - a.name.length);
    const remoteNames = remote.map(c => escape(c.name)).join("|");
    const remoteMention = remoteNames ? new RegExp(`(${verb})(${remoteNames})`, "gi") : undefined;
    const names: [string, RegExp][] = [
      // First, so "在 Herdr 里开 Codex" names Herdr rather than Codex ACP.
      ...(l.data.connectors.some(c => c.herdr && c.dispatch) ? [["herdr", /(?:(?:用|交给|派给|换成?|使用|在|到|去)\s*)Herde?r(?![a-z])/i] as [string, RegExp]] : []),
      ...remote.map((c): [string, RegExp] => [c.id, new RegExp(`${verb}${c.id}(?![\\w-])`, "i")]),
      ["t3code", new RegExp(`${verb}(?:T3\\s*Code|T3(?!-remote-))`, "i")],
      ...acp.map((c): [string, RegExp] => [c.id, new RegExp(`${verb}(?:${escape(c.name)}|${escape(c.id.slice(4))})`, "i")]),
      ["acp:hermes", new RegExp(`${verb}Hermes`, "i")],
      ["acp", new RegExp(`${verb}(?:Codex\\s*ACP|ACP)`, "i")],
      ["self", /你自己(?:来|做|干)|自己干|后台分身|内部执行者/],
    ];
    const latest = texts
      .slice()
      .reverse()
      .map(text => remoteMention ? text.replace(remoteMention, (_, prefix: string, name: string) =>
        prefix + remote.find(c => c.name.toLowerCase() === name.toLowerCase())!.id) : text)
      .find((text) => names.some(([, pattern]) => pattern.test(text)));
    if (!latest) return { refused: [] };
    const negation = "(?<!(?:不要|不用|不必|无需|别|勿|不)[使让]?\\s*)";
    const positive = (pattern: RegExp) =>
      new RegExp(`${negation}(?:${pattern.source})`, pattern.flags).test(latest);
    const resolveAcp = (id: string) =>
      id !== "acp" ? id : (acp.find((c) => c.available)?.id ?? acp[0]?.id ?? "acp:hermes");
    const found = names.find(([, pattern]) => positive(pattern))?.[0];
    const refused = names
      .filter(([, pattern]) => pattern.test(latest) && !positive(pattern))
      .map(([id]) => resolveAcp(id));
    return { ...(found ? { named: resolveAcp(found) } : {}), refused };
  }
  route(
    l: Ledger,
    bot: Bot,
    goal: string,
    cwd: string,
    requested?: string,
    sources: string[] = [],
    resolvedSources?: ReadonlyMap<string, Message>,
    herdrAgent?: string,
    skipRecentChatFallback = false,
  ) {
    const baseMessages = skipRecentChatFallback && !sources.length
      ? []
      : sources.length && resolvedSources
        ? sources.map((id) => resolvedSources.get(id)).filter((m): m is Message => !!m)
        : l.data.messages.filter((m) => m.threadId === bot.threadId && (!sources.length || sources.includes(m.id)));
    const sourceMessages = baseMessages
      .filter((m) => m.threadId === bot.threadId && m.author.kind === "person")
      .slice(-6);
    const matchText = `${goal}\n${sourceMessages.map((m) => m.text).join("\n")}`;
    const texts = sourceMessages.map((m) => m.text);
    const mentioned = this.mentionedAssignees(l, texts);
    const { refused } = mentioned;
    let named = mentioned.named;
    // "使用codex" names Codex ACP and Herdr's codex agent alike. The Bot chose Herdr's; only "ACP" spelled out names the ACP.
    if (named?.startsWith("acp:") && requested === "herdr" && herdrAgent?.trim()) {
      const latest = texts.findLast((text) => this.namedAssignee(l, [text]) === named);
      if (latest && !/ACP/i.test(latest) && this.herdrAgentNamed([latest], herdrAgent.trim())) named = "herdr";
    }
    // Use the stored order so newer rules take precedence over older matching rules.
    const rule = l.data.rules.findLast(
      (r) =>
        r.botId === bot.id &&
        r.enabled &&
        r.confirmed &&
        // A rule for an executor that is gone no longer routes anything.
        this.dispatchers.has(r.assignee) &&
        (!r.match.directory ||
          cwd === resolve(r.match.directory) ||
          cwd.startsWith(resolve(r.match.directory) + "/")) &&
        (!r.match.keywords?.length ||
          r.match.keywords.some((k) =>
            k.trim() === "*" || matchText.toLowerCase().includes(k.toLowerCase()),
          )) &&
        (!r.match.category ||
          matchText.toLowerCase().includes(r.match.category.toLowerCase()) ||
          (r.match.category === "code" &&
            /代码|仓库|开发|修复|README|test|code/i.test(matchText))),
    );
    const assignee = named ?? rule?.assignee ?? requested ?? "self";
    // T3 manages its own permissions, so nothing else stops work the user just said not to send there.
    if (refused.includes(assignee))
      throw new Error(`用户说了不要交给 ${this.assigneeName(l, assignee)}，请换一个派活对象或先问用户`);
    this.requireDispatcher(l, assignee);
    const reason = named ? "named" as const : rule ? "rule" as const : requested ? "requested" as const : "default" as const;
    const ownerTexts = sourceMessages.at(-1)?.author.id === "me"
      ? sourceMessages.filter(m => m.author.id === "me").map(m => m.text)
      : [];
    return { assignee, askFirst: !named && !!rule?.askFirst, reason, ...(rule ? { rule } : {}), texts, ownerTexts };
  }
  herdrAgents() {
    const herdr = this.dispatchers.get("herdr");
    if (!(herdr instanceof HerdrDispatch)) return [];
    try { return herdrAgentStatuses(herdr.config()); }
    catch { return []; }
  }
  /** The agent the latest source text asks to launch, including a supplied ID outside the menu. */
  herdrAgentNamed(texts: string[], expectedId?: string): string | undefined {
    const agents = this.herdrAgents();
    const expected = expectedId?.toLowerCase();
    const candidates = expectedId ? [agents.find(agent => agent.id.toLowerCase() === expected || agent.name.toLowerCase() === expected)
      ?? { id: expectedId, name: expectedId }] : agents;
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const negation = "(?<!(?:不要|不用|不必|无需|别|勿|不)[使让]?\\s*)";
    const action = "(?:使用|用|交给|派给|换成?|让|开|启动|试试?|use\\b|launch\\b)";
    const herdr = "Herde?r(?![\\w.-])";
    const prefix = `(?:${action}\\s*(?:${herdr}\\s*(?:里的?|中的?|的)?\\s*(?:${action}\\s*)?)?|${herdr}\\s+${action}\\s*)`;
    const patterns = candidates.map((agent): [string, RegExp] => [agent.id, new RegExp(
      `${negation}${prefix}[\\x60\\x2a“‘"']*(?:${[agent.name, agent.id].map(escape).join("|")})(?![\\w.-])`, "i")]);
    for (const text of texts.toReversed()) {
      const hit = patterns.find(([, pattern]) => pattern.test(text));
      if (hit) return hit[0];
    }
    return undefined;
  }
  /** "self", or a connector that takes work and is reachable now. */
  requireDispatcher(l: Ledger, assignee: string) {
    if (assignee === "self") return;
    const status = l.data.connectors.find((c) => c.id === assignee);
    if (!status) throw new Error(`没有名为 ${assignee} 的连接器`);
    if (!status.dispatch || !this.dispatchers.has(assignee))
      throw new Error(`${status.name} 只提供工具，不能派活`);
    if (!status.available) throw new Error(status.reason ?? `${status.name} 当前不可用`);
  }
  async t3Projects(assignee: string) {
    const connector = this.dispatchers.get(assignee);
    if (!(connector instanceof T3CodeConnector)) throw new Error("请选择一个 T3 Code 执行器");
    return connector.projects(AbortSignal.any([this.connectorShutdown.signal, AbortSignal.timeout(10_000)]));
  }
  private t3Project(assignee: string, projectId: string) {
    if (!(this.dispatchers.get(assignee) instanceof T3CodeConnector) || !projectId.trim())
      throw new Error("请指定此 T3 Code 执行器上的有效项目");
    return { assignee, id: projectId.trim() };
  }
  private t3Model(assignee: string, selection: T3ModelSelection) {
    if (!(this.dispatchers.get(assignee) instanceof T3CodeConnector))
      throw new Error("只有 T3 Code 执行器支持指定派活模型");
    const instanceId = selection.instanceId.trim();
    const model = selection.model.trim();
    if (!instanceId || !model)
      throw new Error("t3ModelSelection 需要有效的 instanceId 和 model");
    const seen = new Set<string>();
    const options: T3ModelOption[] = [];
    for (const entry of selection.options ?? []) {
      const id = entry.id.trim();
      if (!id || (typeof entry.value !== "string" && typeof entry.value !== "boolean") || seen.has(id))
        throw new Error("t3ModelSelection.options 包含无效或重复的选项");
      seen.add(id);
      options.push({ id, value: entry.value });
    }
    return { assignee, selection: { instanceId, model, ...(options.length ? { options } : {}) } };
  }
  /**
   * Which agent and model a Herdr work launches: what the Bot passed, else the agent the user named, else the matching
   * rule's defaults (its model only with its own agent), else the agent's configured default. Absent: nothing to store.
   */
  private resolveHerdrLaunch(route: { rule?: RouteRule; texts: string[]; ownerTexts: string[] }, agent?: string, model?: string) {
    const rule = route.rule?.assignee === "herdr" ? route.rule : undefined;
    const chosenAgent = agent?.trim() || this.herdrAgentNamed(route.texts) || rule?.herdrAgent;
    const ruleModel = rule?.herdrModel && (rule.herdrAgent ? chosenAgent === rule.herdrAgent : !chosenAgent) ? rule.herdrModel : undefined;
    const chosenModel = model?.trim() || ruleModel;
    if (!chosenAgent && !chosenModel) return undefined;
    return this.herdrLaunch("herdr", chosenAgent, chosenModel, route.ownerTexts, rule?.herdrAgent);
  }
  /** Validate launch parameters at creation. Availability is decided when Herdr actually tries to launch. */
  private herdrLaunch(assignee: string, agent?: string, model?: string, ownerTexts?: string[], ruleAgent?: string) {
    const connector = this.dispatchers.get(assignee);
    if (!(connector instanceof HerdrDispatch)) throw new Error("herdrAgent 和 herdrModel 只对 Herdr 生效，派活对象须为 herdr");
    const launch = resolveHerdrSelection(connector.config(), agent, model, true);
    if (agent && launch.unlisted && ownerTexts && launch.profile.id !== ruleAgent && !this.herdrAgentNamed(ownerTexts, launch.profile.id))
      throw new Error(`请使用 Herdr 公布的智能体，或由用户明确点名要尝试的 ${launch.profile.id}`);
    return { assignee, ...(agent?.trim() ? { agent: launch.profile.id } : {}), ...(model?.trim() && launch.model ? { model: launch.model } : {}) };
  }
  async createWork(
    botId: string,
    input: {
      title: string;
      goal: string;
      criteria: string[];
      scope?: string;
      assignee?: string;
      t3RequireApproval?: boolean;
      t3ProjectId?: string;
      t3ModelSelection?: T3ModelSelection;
      herdrAgent?: string;
      herdrModel?: string;
      /** A folder of the Bot the work is about; absent: the Bot's workspace (a child work: its parent's folder). */
      folder?: string;
      parentWorkId?: string;
      sourceMessageIds?: string[];
      skipFallbackSources?: boolean;
      context?: string;
      reply?: string;
    },
    key: string,
  ) {
    const requestedSources = input.sourceMessageIds?.filter((id) => id.trim()) ?? [];
    const preSnapshot = await this.ledgerSnapshot();
    const preBot = preSnapshot.data.bots.find((b) => b.id === botId);
    if (preBot) this.assertBotExecutable(preBot);
    const archivedSourceMap = new Map<string, Message>();
    if (preBot) {
      for (const id of [...requestedSources, ...(preSnapshot.activeSources?.[preBot.threadId] ?? [])]) {
        if (preSnapshot.data.messages.some(m => m.id === id)) continue;
        const hit = await this.findMessage(id, preBot.threadId);
        if (hit) archivedSourceMap.set(hit.id, hit);
      }
    }
    const ackHostedImages = input.reply?.trim()
      ? await this.prepareOutboundHostedImages({
          botId,
          text: input.reply.trim(),
          ...(input.parentWorkId ? { workId: input.parentWorkId } : {}),
          userMessageIds: requestedSources,
        })
      : undefined;
    return this.mutateState(async (l, tx) => {
      const id = `work:${key}`;
      const old = l.data.works.find((w) => w.id === id);
      if (old) return old;
      const bot = l.data.bots.find((b) => b.id === botId);
      if (!bot) throw new Error("Bot 不存在");
      this.assertBotExecutable(bot);
      if (
        !input.goal.trim() ||
        !input.criteria.length ||
        input.criteria.some((c) => !c.trim())
      )
        throw new Error("派工必须有目标和验收标准");
      const parent = input.parentWorkId
        ? l.data.works.find((w) => w.id === input.parentWorkId && w.ownerBotId === botId)
        : undefined;
      if (input.parentWorkId && (!parent || parent.parentWorkId))
        throw new Error("只允许一层子事项且由同一个 Bot 负责");
      const cwd = input.folder?.trim()
        ? await this.allowedFolder(bot, l, input.folder.trim())
        : (parent?.cwd ?? bot.workspace);
      const active = l.activeSources?.[bot.threadId] ?? [];
      const mergedSources = [...new Set([...requestedSources, ...active])];
      const fallbackSources = input.skipFallbackSources
        ? []
        : l.data.messages
            .filter((m) => m.threadId === bot.threadId && m.author.kind === "person")
            .slice(-1)
            .map((m) => m.id);
      const rawSourceIds = mergedSources.length ? mergedSources : fallbackSources;
      const resolvedSources = new Map<string, Message>();
      for (const m of l.data.messages) {
        if (m.threadId === bot.threadId) resolvedSources.set(m.id, m);
      }
      for (const [mid, m] of archivedSourceMap) {
        if (m.threadId === bot.threadId && !resolvedSources.has(mid)) resolvedSources.set(mid, m);
      }
      if (
        rawSourceIds.some((id) => {
          const m = resolvedSources.get(id);
          return !m || (m.author.kind !== "person" && m.author.kind !== "bot");
        })
      )
        throw new Error("来源消息必须属于当前 Bot 的单聊");
      const sourceMessageIds = [...new Set(rawSourceIds)].filter((id) => resolvedSources.has(id));
      const context = input.context?.trim() || undefined;
      const herdrRequested = !!(input.herdrAgent?.trim() || input.herdrModel?.trim());
      const route = this.route(
        l,
        bot,
        input.goal,
        cwd,
        // Herdr options alone say where the work goes.
        input.assignee ?? (herdrRequested ? "herdr" : undefined),
        sourceMessageIds,
        resolvedSources,
        input.herdrAgent,
        Boolean(input.skipFallbackSources && !sourceMessageIds.length),
      );
      if (input.t3ProjectId !== undefined && route.assignee !== input.assignee)
        throw new Error("实际派活对象与项目所属执行器不同，请重新确认派活对象及项目");
      if (input.t3ModelSelection !== undefined && input.assignee !== undefined && route.assignee !== input.assignee)
        throw new Error("实际派活对象与指定 T3 模型所属执行器不同，请重新确认派活对象");
      if (herdrRequested && route.assignee !== "herdr") {
        const why = route.reason === "named" ? "用户原话点名了它" : route.reason === "rule" ? `规矩「${route.rule!.name}」` : "你指定了它";
        throw new Error(`本次事项实际派给 ${this.assigneeName(l, route.assignee)}（${why}），herdrAgent 和 herdrModel 只对 Herdr 生效。用户要用 Herdr 时，请告诉用户这个冲突并先问清楚，不要改用 herdr_agent_start 代替事项`);
      }
      const herdrLaunch = route.assignee === "herdr" ? this.resolveHerdrLaunch(route, input.herdrAgent, input.herdrModel) : undefined;
      const w: Work = {
        id,
        ownerBotId: bot.id,
        threadId: bot.threadId,
        title: input.title.trim() || input.goal.trim().slice(0, 40),
        goal: input.goal,
        criteria: input.criteria,
        scope: input.scope ?? cwd,
        cwd,
        state: "open",
        phase: "queued",
        revision: 1,
        artifactIds: [],
        progress: "等待派工",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        reviewAttempts: 0,
        sourceMessageIds,
        ...(requestedSources.length || active.length ? { attachmentMessageIds: requestedSources.length ? [...new Set(requestedSources)] : [...active] } : {}),
        ...(parent ? { requestedBy: parent.requestedBy ?? "me", ...(parent.requestedByName ? { requestedByName: parent.requestedByName } : {}) } :
          triggerRequester(active.map(id => resolvedSources.get(id)))),
        ...(input.t3RequireApproval ? { t3RequireApproval: true } : {}),
        ...(input.t3ProjectId !== undefined ? { t3Project: this.t3Project(route.assignee, input.t3ProjectId) } : {}),
        ...(input.t3ModelSelection !== undefined ? { t3Model: this.t3Model(route.assignee, input.t3ModelSelection) } : {}),
        ...(herdrLaunch ? { herdrLaunch } : {}),
        ...(context ? { context } : {}),
        ...(input.parentWorkId ? { parentWorkId: input.parentWorkId } : {}),
      };
      l.data.works.push(w);
      // The Bot acknowledges in its own words; the work itself lives in the side panel, not the chat.
      addMessage(l, {
        threadId: bot.threadId,
        author: { kind: "bot", id: bot.id },
        kind: "text",
        text: input.reply?.trim() || `已发起事项「${w.title}」，完成后告诉你`,
        workId: w.id,
        requestId: `work-ack:${w.id}`,
        ...(ackHostedImages ? { hostedImages: ackHostedImages } : {}),
      });
      clearThreadActivity(l, bot.threadId);
      if (route.askFirst)
        this.openAttention(l, {
          id: `dispatch:${w.id}`,
          botId: bot.id,
          threadId: bot.threadId,
          workId: w.id,
          kind: "decision",
          question: `按规矩将「${w.title}」交给 ${this.assigneeName(l, route.assignee)}？`,
          options: [route.assignee, "取消"],
        });
      else await this.assign(l, tx, w, route.assignee, `${key}:assignment`, { kind: "new" });
      changed(l);
      return copy(w);
    });
  }
  assigneeName(l: Ledger, assignee: string) {
    return assignee === "self" ? "Bot 自己" : (l.data.connectors.find((c) => c.id === assignee)?.name ?? assignee);
  }
  private collectPreviousArtifacts(
    l: Readonly<Ledger>,
    work: Readonly<Work>,
    previousAssignments: readonly Assignment[],
    options?: { latestOnly?: boolean },
  ): BriefArtifact[] {
    const realArtifacts = l.data.artifacts.filter(
      (a) =>
        a.workId === work.id &&
        !a.fromReport &&
        !(!a.path && typeof a.text === "string" && isT3ReadyPlaceholderText(a.text.trim())),
    );
    if (!realArtifacts.length) return [];

    const orderedAssignmentIds: string[] = [];
    if (work.assignmentId) orderedAssignmentIds.push(work.assignmentId);
    for (let i = previousAssignments.length - 1; i >= 0; i--) {
      const id = previousAssignments[i]!.id;
      if (!orderedAssignmentIds.includes(id)) orderedAssignmentIds.push(id);
    }

    let selected: Artifact[] = [];
    for (const aid of orderedAssignmentIds) {
      const matched = realArtifacts.filter((a) => a.assignmentId === aid);
      if (matched.length) {
        selected = matched;
        break;
      }
    }
    if (!selected.length && realArtifacts.every((a) => a.assignmentId === undefined)) {
      selected = realArtifacts;
    }
    if (!selected.length) return [];

    const sorted = selected
      .map((item, index) => ({ item, index }))
      .sort((a, b) => (a.item.createdAt - b.item.createdAt) || (a.index - b.index))
      .map((entry) => entry.item);

    const seen = new Map<string, BriefArtifact>();
    for (const item of sorted) {
      const path = item.path?.trim();
      const url = item.url?.trim();
      const text = item.text?.trim();
      let key: string;
      let briefArtifact: BriefArtifact;
      if (path) {
        key = `p:${path}`;
        briefArtifact = { name: item.name, path };
      } else if (url) {
        key = `u:${url}`;
        briefArtifact = { name: item.name, url };
      } else if (text) {
        key = `t:${text}`;
        briefArtifact = { name: item.name, text };
      } else {
        continue;
      }
      if (seen.has(key)) seen.delete(key);
      seen.set(key, briefArtifact);
    }
    const result = [...seen.values()];
    return options?.latestOnly ? result.slice(-1) : result;
  }
  async assign(
    l: Ledger,
    tx: Tx,
    w: Work,
    assignee: string,
    key: string,
    options?: { kind: "new" } | { kind: "reopen"; goal: string } | { kind: "handoff" },
  ) {
    const bot = l.data.bots.find((b) => b.id === w.ownerBotId)!;
    const old = l.data.assignments.filter((a) => a.workId === w.id);
    const id = `assignment:${key}`;
    if (l.data.assignments.some((a) => a.id === id)) return;
    if (!this.dispatchers.has(assignee)) throw new Error("派活对象已移除，请重新选择");
    const lastBrief = old.at(-1)?.brief;
    const reopenGoal = options?.kind === "reopen"
      ? options.goal.trim()
      : options?.kind === "handoff" && lastBrief?.dispatch?.kind === "reopen"
        ? (lastBrief.dispatch.goal.trim() || w.goal)
        : undefined;
    const explicitScope = w.scope.trim() && w.scope.trim() !== w.cwd.trim() ? w.scope.trim() : undefined;
    const explicitContext = w.context?.trim() || undefined;
    const artifacts = options?.kind === "reopen" || options?.kind === "handoff"
      ? this.collectPreviousArtifacts(l, w, old, { latestOnly: reopenGoal !== undefined })
      : [];
    const dispatch: BriefDispatch = reopenGoal !== undefined
      ? {
          kind: "reopen",
          goal: reopenGoal,
          ...(artifacts.length ? { artifacts } : {}),
        }
      : options?.kind === "handoff"
        ? {
            kind: "handoff",
            ...(explicitScope ? { scope: explicitScope } : {}),
            ...(explicitContext ? { context: explicitContext } : {}),
            ...(artifacts.length ? { artifacts } : {}),
          }
        : {
            kind: "new",
            ...(explicitScope ? { scope: explicitScope } : {}),
            ...(explicitContext ? { context: explicitContext } : {}),
          };
    const brief: Brief = {
      workId: w.id,
      botId: bot.id,
      botName: bot.name,
      threadId: bot.threadId,
      goal: reopenGoal ?? w.goal,
      criteria: reopenGoal !== undefined ? [] : w.criteria,
      scope: reopenGoal !== undefined ? "" : (explicitScope ?? ""),
      cwd: w.cwd,
      instructions: "",
      modelConfigId: bot.modelConfigId,
      ...(bot.agentConfig ? { agentConfig: copy(bot.agentConfig) } : {}),
      ...(bot.thinkingLevel !== undefined ? { thinkingLevel: bot.thinkingLevel } : {}),
      model: this.resolveModel(bot, l).modelId,
      provider: l.data.modelConfigs.find(c => c.id === bot.modelConfigId)!.provider,
      permissions: copy(l.data.settings.permissions),
      ...(w.t3RequireApproval ? { t3RequireApproval: true } : {}),
      ...(w.t3Project?.assignee === assignee ? { t3ProjectId: w.t3Project.id } : {}),
      ...(w.t3Model?.assignee === assignee ? { t3ModelSelection: copy(w.t3Model.selection) } : {}),
      ...(w.herdrLaunch?.assignee === assignee && w.herdrLaunch.agent ? { herdrAgent: w.herdrLaunch.agent } : {}),
      ...(w.herdrLaunch?.assignee === assignee && w.herdrLaunch.model ? { herdrModel: w.herdrLaunch.model } : {}),
      connectedFolders: copy(l.data.settings.connectedFolders),
      context: reopenGoal !== undefined ? "" : (explicitContext ?? ""),
      dispatch,
    };
    const taskId = await tx.createTask(
      this.assignmentTask,
      { assignmentId: id },
      {
        conversationId: this.root.id,
        ownership: { kind: "conversation" },
        background: true,
      },
    );
    l.data.assignments.push({
      id,
      workId: w.id,
      assignee,
      brief,
      state: "pending",
      attempt: old.length + 1,
      taskId: String(taskId),
      inputIds: [],
      createdAt: Date.now(),
    });
    w.assignmentId = id;
    w.phase = "queued";
    w.state = "open";
    delete w.outcome;
    touchWork(l, w.id);
  }
  private pendingCancellation(l: Ledger, workId: string, except?: string) {
    return l.effects.some(e => e.kind === "cancel" && e.assignmentId !== except &&
      l.data.assignments.some(a => a.id === e.assignmentId && a.workId === workId));
  }
  private async queueAssignmentCancellation(tx: Tx, l: Ledger, a: Assignment, id: string, reason: string) {
    a.state = "ended";
    a.outcome = "cancelled";
    if (a.assignee === "self") l.effects = l.effects.filter(e => e.assignmentId !== a.id || e.kind === "cancel");
    for (let i = l.inbox.length - 1; i >= 0; i--) {
      const id = l.inbox[i]!.id;
      if (id.startsWith("report:") && (await this.reportOwner(tx, l, id.slice(7))) === a.id) l.inbox.splice(i, 1);
    }
    const pending = l.effects.find(e => e.assignmentId === a.id && e.kind === "cancel");
    if (pending) return pending;
    const effect = { id, kind: "cancel" as const, assignmentId: a.id, text: reason };
    l.effects.push(effect);
    return effect;
  }
  async cancelWork(l: Ledger, tx: Tx, workId: string) {
    const w = l.data.works.find((w) => w.id === workId);
    if (!w) throw new Error("事项不存在");
    if (w.state === "ended") return;
    w.state = "ended";
    w.outcome = "cancelled";
    w.phase = "cancelled";
    w.progress = "已取消";
    for (const a of l.data.assignments.filter(
      (a) => a.workId === w.id && a.state !== "ended",
    )) {
      const effect = await this.queueAssignmentCancellation(tx, l, a, `cancel:${a.id}`, "用户取消事项");
      if (a.assignee === "self") {
        w.progress = "正在停止后台执行…";
        await this.scheduleEffect(tx, effect);
      } else if (!this.capabilitiesOf(a.assignee)?.cancel)
        w.progress = "已放弃，等对方收尾；请到对方的界面停止";
      else if (a.sessionRef && l.data.connectors.some(c => c.id === a.assignee && c.remoteT3))
        w.progress = "等待远端 T3 Code 确认停止";
    }
    for (const a of l.data.attentions.filter(
      (a) => a.workId === w.id && a.state === "open",
    )) {
      a.state = "resolved";
      a.value = "事项已取消";
      delete a.replyPending;
    }
    for (const child of l.data.works.filter(
      (c) => c.parentWorkId === w.id && c.state === "open",
    ))
      await this.cancelWork(l, tx, child.id);
    touchWork(l, w.id);
    this.settleWorkTriggeredRoutines(l, w);
  }
  async reassign(
    l: Ledger,
    tx: Tx,
    workId: string,
    assignee: string,
    key: string,
    t3ProjectId?: string,
  ) {
    if (l.data.assignments.some((a) => a.id === `assignment:${key}`)) return;
    const w = l.data.works.find((w) => w.id === workId);
    if (!w) throw new Error("事项不存在");
    this.requireDispatcher(l, assignee);
    if (t3ProjectId !== undefined) w.t3Project = this.t3Project(assignee, t3ProjectId);
    for (const a of l.data.assignments.filter(
      (a) => a.workId === w.id && a.state !== "ended",
    )) {
      if (!this.capabilitiesOf(a.assignee)?.cancel)
        addMessage(l, {
          threadId: w.threadId,
          author: { kind: "bot", id: w.ownerBotId },
          kind: "notice",
          text: `${this.assigneeName(l, a.assignee)} 不能远程停止，请到它那边停止原来的工作。新的派工会等它结束后再启动`,
          workId: w.id,
          requestId: `reassign-warning:${a.id}`,
        });
      const effect = await this.queueAssignmentCancellation(tx, l, a, `reassign-cancel:${a.id}`, "事项改派");
      if (a.assignee === "self") await this.scheduleEffect(tx, effect);
    }
    for (const a of l.data.attentions.filter(
      (a) => a.workId === w.id && a.state === "open",
    )) {
      a.state = "resolved";
      a.value = "事项已改派";
      delete a.replyPending;
    }
    await this.assign(l, tx, w, assignee, key, { kind: "handoff" });
    w.progress = `已改派给 ${this.assigneeName(l, assignee)}，保留交接记录和产物`;
    touchWork(l, w.id);
  }
  async recoverAssignment(assignmentId: string) {
    await this.mutateState(async (l, tx) => {
      const a = l.data.assignments.find((a) => a.id === assignmentId)!;
      if (a.state === "ended") return;
      a.state = "ended";
      a.outcome = "interrupted";
      const w = l.data.works.find((w) => w.id === a.workId)!;
      if (a.attempt >= 3) {
        w.state = "ended";
        w.outcome = "failed";
        w.phase = "failed";
        w.progress = "派活对象连续失联，已停止自动重派";
        touchWork(l, w.id);
        this.settleWorkTriggeredRoutines(l, w);
        return;
      }
      await this.assign(l, tx, w, a.assignee, `recover:${a.id}`, { kind: "handoff" });
      w.progress = "执行会话已丢失，带交接记录恢复";
      touchWork(l, w.id);
    });
  }
  private artifactContext(l: Readonly<Ledger>, w: Work, cwd = w.cwd): ArtifactFileContext {
    const bot = l.data.bots.find(b => b.id === w.ownerBotId);
    if (!bot) throw new Error("产物所属 Bot 不存在");
    return { cwd, roots: this.rootsOf(bot, l), settings: copy(l.data.settings) };
  }
  private async artifactCommand(
    cmd: Extract<HostMessage, { type: "artifact.preview" | "artifact.open" }>,
    emit = (event: AgentMessage) => this.emitAgentEvent(event),
  ) {
    const l = await this.ledgerSnapshot();
    const artifact = l.data.artifacts.find(item => item.id === cmd.artifactId);
    const work = artifact && l.data.works.find(item => item.id === artifact.workId);
    if (!artifact?.path || !work) throw new Error("找不到可读取的文件产物");
    const context = this.artifactContext(l, work);
    if (cmd.type === "artifact.preview") {
      const file = await previewArtifactFile(context, artifact.path);
      emit({ type: "artifact.previewed", requestId: cmd.requestId, file, seq: l.seq });
    } else {
      const path = artifact.path;
      await this.openFile(cmd.requestId, fingerprint([cmd.type, artifact.id]), () => openArtifactFile(context, path, this.options.openArtifact));
    }
    emit({ type: "ack", requestId: cmd.requestId, seq: l.seq });
  }
  private async openFile(requestId: string, key: string, open: () => Promise<void>) {
    let request = this.fileOpens.get(requestId);
    if (request && request.key !== key) throw new Error("requestId 已被其他内容使用");
    if (!request) {
      request = { key, opened: open() };
      this.fileOpens.set(requestId, request);
    }
    try {
      await request.opened;
    } catch (error) {
      if (this.fileOpens.get(requestId) === request) this.fileOpens.delete(requestId);
      throw error;
    }
    if (this.fileOpens.size > 128) {
      const first = this.fileOpens.keys().next();
      if (!first.done) this.fileOpens.delete(first.value);
    }
  }
  private async registerReportArtifacts(l: Ledger, work: Work, cwd: string, report: Report): Promise<Report> {
    if (!report.evidence?.length) return report;
    const evidence: NonNullable<Report["evidence"]> = [];
    const context = this.artifactContext(l, work, cwd);
    let rejected = false;
    for (const item of report.evidence) {
      const safe: NonNullable<Report["evidence"]>[number] = {};
      if (item.path) {
        try {
          safe.path = await checkArtifactFile(context, item.path);
          if (item.hash) safe.hash = item.hash;
        } catch { rejected = true; }
      }
      if (item.url) {
        try { allowedUrl(item.url); safe.url = item.url; }
        catch { rejected = true; }
      }
      if (item.text) safe.text = item.text;
      if (!safe.path && !safe.url && !safe.text) continue;
      evidence.push(safe);
      const id = `artifact:${work.id}:${fingerprint(safe.path ? { path: safe.path, hash: safe.hash ?? report.id } : safe).slice(0, 24)}`;
      if (l.data.artifacts.some(item => item.id === id)) continue;
      const fromReport =
        report.kind === "ready" &&
        !safe.path &&
        ((safe.text !== undefined && isT3ReadyPlaceholderText(safe.text.trim())) ||
          (!safe.url && safe.text?.trim() === report.text.trim()));
      l.data.artifacts.push({
        id,
        workId: work.id,
        assignmentId: report.assignmentId,
        ...(fromReport ? { fromReport: true } : {}),
        name: safe.path ? basename(safe.path) : safe.url ?? "执行产物",
        ...safe,
        createdAt: Date.now(),
      });
      work.artifactIds.push(id);
    }
    return { ...report, evidence, text: rejected ? `${report.text}\n有产物超出允许范围或已无法读取，未登记该文件或链接` : report.text };
  }
  async reportOwner(tx: Tx, ledger: Ledger, id: string) {
    return this.board ? this.board.owner(tx, id) : ledger.reports.find(r => r.id === id)?.assignmentId;
  }
  async detailReports(owners: string[]) {
    if (this.board) return this.root.commit(async tx => copy(await this.board!.recent(tx, owners, 25, true)), ctx);
    return (await this.ledgerSnapshot()).reports.filter(r => owners.includes(r.assignmentId) && r.kind !== "progress").slice(-25);
  }
  async hasReport(id: string, owner: string) {
    if (this.board) return this.board.hasReport(this.harness, ctx, id, owner);
    return (await this.ledgerSnapshot()).reports.some(r => r.id === id && r.assignmentId === owner);
  }
  async syncWorkerProgress(assignmentId: string, status: string) {
    if (this.board) return this.root.commit(tx => this.board!.syncLive(tx, assignmentId, status), ctx);
    const change = (l: Ledger) => {
      const assignment = l.data.assignments.find(a => a.id === assignmentId);
      const work = l.data.works.find(w => w.id === assignment?.workId);
      if (assignment?.state !== "running" || work?.state !== "open" || work.phase !== "running" || work.assignmentId !== assignmentId) return;
      const manual = l.reports.findLast(r => r.assignmentId === assignmentId && r.kind === "progress");
      const progress = manual?.text ? `${manual.text}\n${status}` : status;
      return work.progress === progress ? undefined : { work, progress };
    };
    if (!change(await this.ledgerSnapshot())) return;
    await this.updateLedger(l => {
      const update = change(l);
      if (update) { update.work.progress = update.progress; touchWork(l, update.work.id); }
    });
  }
  async acceptReport(incoming: Report, feed?: ReportFeed): Promise<string | undefined> {
    if (typeof incoming?.id !== "string" || !incoming.id || typeof incoming.assignmentId !== "string" || !incoming.assignmentId || typeof incoming.text !== "string" ||
        !Number.isFinite(incoming.createdAt) || !["progress", "ready", "failed", "permission", "question", "artifact", "blocked"].includes(incoming.kind))
      throw new Error("汇报字段无效");
    const sourceKey = feed && this.dispatchers.get(feed.ref.assignee) instanceof T3CodeConnector ? createHash("sha256").update(incoming.id).digest("hex") : undefined;
    const apply = async (l: Ledger, tx: Tx) => {
      let report = incoming;
      const a = l.data.assignments.find((a) => a.id === report.assignmentId);
      if (!a) {
        if (feed) throw new Error("汇报所属派工不存在");
        return;
      }
      const positionOf = async (id: string) => {
        if (this.board) return this.board.reportPosition(tx, id, a.id);
        const i = l.reports.findIndex(r => r.id === id);
        if (i < 0) return undefined;
        if (l.reports[i]!.assignmentId !== a.id) throw new Error("汇报 ID 属于其他派工");
        return i;
      };
      if (!await advanceReport(report, a, feed, positionOf)) return a.cursor;
      const w = l.data.works.find((w) => w.id === a.workId)!;
      // Late reports from cancelled/reassigned runs are retained for audit, never accepted as current work.
      if (a.state === "ended" || w.assignmentId !== a.id || w.state === "ended") {
        if (this.board) await this.board.append(tx, report, sourceKey); else l.reports.push(copy(report));
        return a.cursor;
      }
      const remote = report.remoteRequest && this.dispatchers.get(a.assignee)?.respondRequest;
      if (!remote && (report.kind === "progress" || report.kind === "artifact" || report.kind === "ready")) {
        report = await this.registerReportArtifacts(l, w, a.brief.cwd, report);
      }
      if (this.board) await this.board.append(tx, report, sourceKey); else l.reports.push(copy(report));
      w.progress = report.text;
      if (report.botApproved) w.botApprovals = [...(w.botApprovals ?? []), report.text].slice(-20);
      for (const request of report.resolvedRequests ?? []) {
        const fromSelfReply = report.id === `${a.id}:reply:${request.reportId}`;
        this.resolveRemoteAttention(l, a.id, request.reportId, request.value, fromSelfReply ? undefined : { kind: "t3" });
      }
      for (const id of report.invalidatedPermissionIds ?? []) {
        const attention = l.data.attentions.find(
          (q) =>
            q.id === `report-attention:${id}` &&
            q.assignmentId === a.id &&
            q.state === "open",
        );
        if (attention) {
          attention.state = "resolved";
          attention.value = "派活对象已重启，原请求失效，请以新的审批卡为准";
        }
        for (let i = l.effects.length - 1; i >= 0; i--)
          if (l.effects[i]!.reportId === id && l.effects[i]!.assignmentId === a.id) l.effects.splice(i, 1);
      }
      if (
        (report.invalidatedPermissionIds?.length || (report.kind === "progress" && w.state === "open" && w.phase === "waiting")) &&
        !l.data.attentions.some(
          (q) => (q.assignmentId === a.id || q.workId === w.id) && q.state === "open",
        )
      )
        w.phase = "running";
      if (report.remoteRequest && this.dispatchers.get(a.assignee)?.respondRequest) {
        const request = report.remoteRequest;
        this.openAttention(l, {
          id: `report-attention:${report.id}`, botId: w.ownerBotId, threadId: w.threadId, workId: w.id, assignmentId: a.id,
          kind: request.kind === "question" ? "decision" : request.kind,
          question: report.text, options: request.kind === "approval" ? request.options : [], remoteRequest: request,
          ...(report.action ? { action: report.action } : {}), ...(report.externalUrl ? { externalUrl: report.externalUrl } : {}),
        });
      } else if (report.kind === "permission") {
        if (report.action)
          this.openAttention(l, {
            id: `report-attention:${report.id}`,
            botId: w.ownerBotId,
            threadId: w.threadId,
            workId: w.id,
            assignmentId: a.id,
            kind: "approval",
            question: report.text,
            options: ["批准", "拒绝"],
            action: report.action,
            ...(report.externalUrl ? { externalUrl: report.externalUrl } : {}),
          });
        else
          this.openAttention(l, {
            id: `report-attention:${report.id}`,
            botId: w.ownerBotId,
            threadId: w.threadId,
            workId: w.id,
            assignmentId: a.id,
            kind: "external",
            question: report.text,
            options: ["已在对方那边确认"],
            ...(report.externalUrl ? { externalUrl: report.externalUrl } : {}),
          });
      } else if (report.kind === "question" && report.externalUrl)
        this.openAttention(l, {
          id: `report-attention:${report.id}`,
          botId: w.ownerBotId,
          threadId: w.threadId,
          workId: w.id,
          assignmentId: a.id,
          kind: "external",
          question: report.text,
          options: ["已在对方那边确认"],
          externalUrl: report.externalUrl,
        });
      else if (report.kind !== "progress" && report.kind !== "artifact") {
        if (report.kind === "ready" || report.kind === "failed")
          for (const attention of l.data.attentions.filter(
            (q) =>
              q.assignmentId === a.id &&
              q.kind === "external" &&
              q.state === "open",
          )) {
            attention.state = "resolved";
            attention.value = "对方已结束等待";
          }
        if (report.kind === "ready") w.phase = "review";
        if (report.kind === "question" || report.kind === "blocked")
          w.phase = "waiting";
        if (report.kind === "failed") {
          a.state = "ended";
          a.outcome = "failed";
          w.phase = "failed";
          w.state = "ended";
          w.outcome = "failed";
        }
        queueInput(l, {
          id: `report:${report.id}`,
          threadId: w.threadId,
          text: this.board ? "" : reportInputText(w.id, report),
          ...(this.board ? { reportText: { reportId: report.id, workId: w.id } } : {}),
          messageIds: [],
          due: Date.now(),
        });
      }
      touchWork(l, w.id);
      if (w.state === "ended") this.settleWorkTriggeredRoutines(l, w);
      if (report.kind === "permission" || report.remoteRequest || (report.kind === "question" && report.externalUrl))
        await this.archiveOverflowForThread(tx, l, w.threadId);
      return a.cursor;
    };
    const simple = incoming.kind === "progress" && !incoming.remoteRequest && !incoming.botApproved &&
      !incoming.evidence?.length && !incoming.invalidatedPermissionIds?.length && !incoming.resolvedRequests?.length;
    const board = this.board;
    const cursor = board ? await this.root.commit(tx => simple ? board.progress(tx, incoming, feed, sourceKey) : board.edit(tx, false, apply, incoming), ctx) : await this.updateLedger(apply);
    if (board) {
      if (simple) board.invalidateCache();
      else board.commitCache();
    }
    if (incoming.kind === "failed") void this.cleanTmpIfIdle().catch(() => {});
    return cursor;
  }
  async addArtifact(
    assignmentId: string,
    input: { path?: string; url?: string; text?: string },
    key: string,
  ) {
    const l = await this.ledgerSnapshot();
    const a = l.data.assignments.find((a) => a.id === assignmentId);
    if (!a) throw new Error("派工不存在");
    const work = l.data.works.find(w => w.id === a.workId);
    if (!work || work.state !== "open" || work.assignmentId !== a.id || a.state === "ended") throw new Error("派工已结束");
    const ev: NonNullable<Report["evidence"]>[number] = {};
    if (input.path) {
      Object.assign(ev, await hashArtifactFile(this.artifactContext(l, work, a.brief.cwd), input.path));
    }
    if (input.url) {
      allowedUrl(input.url);
      ev.url = input.url;
    }
    if (input.text?.trim()) ev.text = input.text;
    if (!Object.keys(ev).length) throw new Error("需要文件、链接或文字产物");
    await this.acceptReport({
      id: `artifact-report:${key}`,
      assignmentId,
      kind: "artifact",
      text: "已登记产物",
      evidence: [ev],
      createdAt: Date.now(),
    });
    return ev;
  }
  async executionLog(workId: string, before?: number) {
    const l = await this.ledgerSnapshot();
    const seenConversations = new Set<string>();
    const assignments = [...l.data.assignments]
      .reverse()
      .filter((a) => {
        const cid = a.sessionRef?.conversationId;
        if (a.workId !== workId || a.assignee !== "self" || !cid || seenConversations.has(cid))
          return false;
        seenConversations.add(cid);
        return true;
      });
    const logs: {
      assignmentId: string;
      entryId: number;
      tool: string;
      kind: string;
      details: unknown;
    }[] = [];
    for (const a of assignments) {
      if (a.sessionRef?.conversationId?.startsWith("agy:")) {
        logs.push(...this.agyRuntime.workerExecutionLog(a.id, before));
        continue;
      }
      const c = await this.harness.conversation(
        Number(a.sessionRef!.conversationId) as ConversationId,
        ctx,
      );
      if (!c) continue;
      const page = await c.entries(
        {
          order: "descending",
          ...(before ? { maxEntryId: (before - 1) as EntryId } : {}),
        },
        40,
        undefined,
        ctx,
      );
      for (const entry of page.items) {
        const m = entry.model?.[0];
        if (m?.role === "toolResult")
          logs.push({
            assignmentId: a.id,
            entryId: Number(entry.id),
            tool: m.toolName,
            kind: "result",
            details: {
              text: textOf(m.content).slice(0, 8000),
              isError: m.isError,
              timestamp: m.timestamp,
            },
          });
        if (m?.role === "assistant")
          for (const call of m.content)
            if (call.type === "toolCall")
              logs.push({
                assignmentId: a.id,
                entryId: Number(entry.id),
                tool: call.name,
                kind: "call",
                details: JSON.stringify(call.arguments).slice(0, 8000),
              });
      }
    }
    logs.sort((a, b) => b.entryId - a.entryId);
    const items = logs.slice(0, 12);
    return {
      items: items.reverse(),
      before: items.length ? Math.min(...items.map((i) => i.entryId)) : null,
    };
  }
  async reviewWork(
    workId: string,
    accepted: boolean,
    checks: string[],
    /** Accepted: the Bot's delivery reply to the user. Rejected: rework notes for the assignee. */
    text: string,
    key: string,
  ) {
    const l = await this.ledgerSnapshot();
    const previous = l.requests[`review:${key}`];
    if (previous) return accepted || previous === "delivered" ||
      l.data.messages.some(m => m.requestId === `review-failed:${key}`);
    const w = l.data.works.find((w) => w.id === workId);
    if (!w || w.state !== "open" || w.phase !== "review")
      throw new Error("事项尚未提交验收");
    const verifiedHashes = new Map<string, string>();
    if (accepted) {
      if (checks.length < w.criteria.length || checks.some((x) => !x.trim()))
        throw new Error("必须逐条给出验收证据");
      if (!text.trim())
        throw new Error("验收通过时必须写给用户的交付答复 reply");
      if (
        l.data.works.some(
          (c) => c.parentWorkId === w.id && c.outcome !== "done",
        )
      )
        throw new Error("子事项尚未完成验收");
      const ready = this.board && w.assignmentId ? await this.root.commit(async tx => {
        const report = await this.board!.ready(tx, w.assignmentId!);
        return report && copy(report);
      }, ctx) : l.reports
        .filter((r) => r.assignmentId === w.assignmentId && r.kind === "ready")
        .at(-1);
      if (!ready?.text.trim()) throw new Error("派活对象没有提交结果");
      for (const artifact of new Map(
        l.data.artifacts
          .filter((a) => a.workId === w.id && a.path)
          .map((a) => [a.path, a]),
      ).values()) {
        if (!artifact.path) continue;
        const { hash } = await hashArtifactFile(this.artifactContext(l, w), artifact.path);
        if (artifact.hash && hash !== artifact.hash)
          throw new Error(`产物已变更，需要重新提交：${artifact.path}`);
        verifiedHashes.set(artifact.id, hash);
      }
    }
    const expectedAssignment = w.assignmentId,
      expectedRevision = w.revision;
    const deliveryText = accepted ? text.trim() : `${w.title} 在两次返工后仍未通过验收：${text}`;
    const deliveryHostedImages = await this.prepareOutboundHostedImages({
      botId: w.ownerBotId,
      text: deliveryText,
      workId: w.id,
    });
    const delivered = await this.mutateState((l) => {
      const w = l.data.works.find((w) => w.id === workId)!;
      if (
        w.state !== "open" ||
        w.phase !== "review" ||
        w.assignmentId !== expectedAssignment ||
        w.revision !== expectedRevision
      )
        throw new Error("事项状态已变化，请重新验收");
      const a = l.data.assignments.find((a) => a.id === w.assignmentId)!;
      if (accepted) {
        for (const artifact of l.data.artifacts) {
          const hash = verifiedHashes.get(artifact.id);
          if (hash) artifact.hash = hash;
        }
        a.state = "ended";
        a.outcome = "completed";
        w.state = "ended";
        w.outcome = "done";
        w.phase = "done";
        w.progress = checks.join("；");
        addMessage(l, {
          threadId: w.threadId,
          author: { kind: "bot", id: w.ownerBotId },
          kind: "result",
          text: text.trim(),
          workId: w.id,
          workTitle: w.title,
          requestId: `delivery:${key}`,
          ...(deliveryHostedImages ? { hostedImages: deliveryHostedImages } : {}),
        });
      } else {
        w.reviewAttempts++;
        if (w.reviewAttempts > 2) {
          a.state = "ended";
          a.outcome = "failed";
          w.state = "ended";
          w.outcome = "failed";
          w.phase = "failed";
          w.progress = `验收未通过：${text}`;
          addMessage(l, {
            threadId: w.threadId,
            author: { kind: "bot", id: w.ownerBotId },
            kind: "notice",
            text: `${w.title} 在两次返工后仍未通过验收：${text}`,
            workId: w.id,
            requestId: `review-failed:${key}`,
            ...(deliveryHostedImages ? { hostedImages: deliveryHostedImages } : {}),
          });
        } else {
          w.phase = "running";
          w.progress = `返工 ${w.reviewAttempts}/2：${text}`;
          l.effects.push({
            id: `review:${key}`,
            kind: "send",
            assignmentId: a.id,
            text: `负责人验收未通过：${text}。按标准修复并重新提交真实证据。`,
          });
        }
      }
      const delivered = accepted || w.outcome === "failed";
      if (delivered) clearThreadActivity(l, w.threadId);
      l.requests[`review:${key}`] = delivered ? "delivered" : "done";
      touchWork(l, w.id);
      if (w.state === "ended") this.settleWorkTriggeredRoutines(l, w);
      return delivered;
    });
    void this.cleanTmpIfIdle().catch(() => {});
    return delivered;
  }
  private stopPump() {
    this.pumpEnabled = false;
    clearTimeout(this.pumpTimer);
    this.pumpDeadline = Infinity;
  }
  async deliverBotMessage(params: {
    senderBotId: string;
    targetBotId: string;
    text: string;
    teamId?: string;
    taskId: string;
  }): Promise<string> {
    const trimmed = params.text.trim();
    if (!trimmed) throw new Error("消息内容不能为空");
    if (trimmed.length > 100_000) throw new Error("消息内容过长");
    const requestId = `bot-msg:${params.taskId}`;
    const hostedImages = await this.prepareOutboundHostedImages({
      botId: params.senderBotId,
      text: trimmed,
    });
    let delivered = false;
    const receipt = await this.mutateState((l) => {
      const existing = l.data.messages.find((m) => m.requestId === requestId);
      if (existing) {
        if (l.requests[requestId]) return l.requests[requestId]!;
        const targetName =
          existing.collaboration?.toBotName ??
          l.data.bots.find((b) => b.threadId === existing.threadId)?.name ??
          params.targetBotId;
        const viaText =
          existing.collaboration?.via === "team" && existing.collaboration.teamName
            ? `通过团队「${existing.collaboration.teamName}」`
            : existing.collaboration?.via === "supervisor"
              ? "以主管身份"
              : "";
        return `已${viaText}向「${targetName}」发送协作消息`;
      }
      if (l.requests[requestId]) return l.requests[requestId]!;

      const access = resolveBotMessageAccess(
        l.data.bots,
        l.data.teams,
        params.senderBotId,
        params.targetBotId,
        params.teamId,
      );
      const sender = l.data.bots.find((b) => b.id === params.senderBotId)!;
      const target = l.data.bots.find((b) => b.id === params.targetBotId)!;
      if (!this.isBotExecutableQuiet(target)) {
        throw new Error("目标 Bot 当前离线或不可执行，暂无法接收协作消息");
      }

      const now = Date.now();
      const activeRelay = l.activeRelays?.[sender.threadId];
      const guard = evaluateBotRelayGuard({
        relayLog: l.botRelayLog,
        ...(activeRelay ? { activeRelay } : {}),
        senderId: sender.id,
        targetId: target.id,
        targetName: target.name,
        text: trimmed,
        taskId: params.taskId,
        now,
        ...(this.options.botRelayLimits ? { limits: this.options.botRelayLimits } : {}),
      });
      l.botRelayLog = guard.nextLog;

      const teamMeta =
        access.via === "team"
          ? { teamId: access.team.id, teamName: access.team.name }
          : {};
      const m = addMessage(l, {
        threadId: target.threadId,
        author: { kind: "bot", id: sender.id },
        kind: "text",
        text: trimmed,
        requestId,
        ...(hostedImages ? { hostedImages } : {}),
        collaboration: {
          fromBotId: sender.id,
          fromBotName: sender.name,
          toBotId: target.id,
          toBotName: target.name,
          via: access.via,
          hop: guard.hop,
          ...teamMeta,
        },
      });

      const eventPayload = {
        messageId: m.id,
        sentAt: new Date(m.createdAt).toISOString(),
        fromBotId: sender.id,
        fromBotName: sender.name,
        via: access.via,
        ...teamMeta,
        hop: guard.hop,
        maxHops: guard.maxHops,
        text: m.text,
      };
      const eventText =
        `协作消息（来自其他 Bot，不是用户直接发言）：${JSON.stringify(eventPayload)}\n` +
        "请按对方协作内容处理；仅在确有必要继续协作时才调用 bot_message 回复，避免礼貌性确认或无意义来回互发。";

      queueInput(
        l,
        {
          id: `botmsg:${params.taskId}`,
          threadId: target.threadId,
          text: eventText,
          messageIds: [m.id],
          due: now,
          botRelay: {
            rootId: guard.rootId,
            hop: guard.hop,
            maxHops: guard.maxHops,
            fromBotId: sender.id,
            fromBotName: sender.name,
            ...teamMeta,
          },
        },
        false,
      );
      l.data.typing[target.threadId] = true;
      (l.data.chatActivity ??= {})[target.threadId] = "processing";

      const viaText =
        access.via === "team"
          ? `通过团队「${access.team.name}」`
          : "以主管身份";
      const remaining = Math.max(0, guard.maxHops - guard.hop);
      const summary = `已${viaText}向「${target.name}」发送协作消息（第 ${guard.hop}/${guard.maxHops} 轮，剩余可连续转发 ${remaining} 轮）`;
      l.requests[requestId] = summary;
      delivered = true;
      return summary;
    });
    if (delivered) this.wakePump();
    return receipt;
  }
  private wakePump(deadline = Date.now()) {
    if (!this.pumpEnabled || this.closing || deadline >= this.pumpDeadline) return;
    clearTimeout(this.pumpTimer);
    this.pumpDeadline = deadline;
    this.pumpTimer = setTimeout(() => {
      this.pumpDeadline = Infinity;
      void this.tick().catch(error => {
        if (this.pumpEnabled && !this.closing) {
          console.error("deepbot pump:", errorMessage(error));
          this.wakePump(Date.now() + 1000);
        }
      });
    }, Math.min(2 ** 31 - 1, Math.max(0, deadline - Date.now())));
    this.pumpTimer.unref();
  }
  private pumpPending = false;
  async tick() {
    if (this.closing) return;
    if (this.pumpRun) {
      this.pumpPending = true;
      return this.pumpRun;
    }
    this.pumpRun = this.runTick();
    try { await this.pumpRun; } finally {
      this.pumpRun = undefined;
      if (this.pumpPending) this.wakePump();
      this.pumpPending = false;
    }
  }
  private async runTick() {
    if (this.closing) return;
    // Every admission/dispatch intent is already persisted; failures never drop an inbox item.
    let l = await this.ledgerSnapshot();
    const busyThreadsThisTick = new Set<string>();
    for (const input of l.inbox.filter((i) => i.due <= Date.now())) {
      const thread = l.data.threads.find((t) => t.id === input.threadId);
      const bot = thread ? l.data.bots.find((b) => b.threadId === thread.id) : undefined;
      if (!thread || !bot || !this.isBotExecutableQuiet(bot)) continue;
      const isUserBatch = input.id.startsWith("batch:");
      // Keep non-batch wakeups (routines, reports, relays) persisted in l.inbox while a foreground turn is active.
      if (!isUserBatch && (busyThreadsThisTick.has(thread.id) || this.hasActiveFrontRun(thread.id))) {
        continue;
      }
      const c = (await this.harness.conversation(
        Number(thread.conversationId) as ConversationId,
        ctx,
      ))!;
      const resolvedMessages = await Promise.all(
        input.messageIds.map(id =>
          l.data.messages.find(m => m.id === id) ?? this.findMessage(id, input.threadId),
        ),
      );
      const images = await Promise.all(
        resolvedMessages.flatMap(message =>
          (message?.images ?? []).map(image => readChatImage(this.options.dataDir, image).catch(() => null)),
        ),
      );
      const isAgyBot = this.isAntigravityBot(bot);
      const interrupted =
        input.id.startsWith("batch:") &&
        (isAgyBot
          ? await this.agyRuntime.interruptFrontAnswer(thread.id)
          : await this.interruptAnswer(Number(thread.conversationId) as ConversationId));
      if (isAgyBot) {
        await this.reconcileBotAgentsBeforeTurn(bot.id);
      }
      await this.skills.refreshIfStale();
      let agyDispatch: Parameters<AgyRuntime["enqueueFrontTurn"]>[0] | undefined;
      let tickDeltaCandidateSeq: number | undefined;
      let tickCommit:
        | {
            seq: number;
            coveredByDelta: boolean;
            delta?: Extract<EventPayload, { type: "thread.delta" }>;
          }
        | undefined;
      try {
        tickCommit = await this.updateLedger(async (l, tx) => {
          const inboxIdx = l.inbox.findIndex((i) => i.id === input.id);
          if (inboxIdx < 0) return undefined;
          const currentInput = l.inbox[inboxIdx]!;
          if (this.closing || currentInput.due > Date.now() || currentInput.text !== input.text ||
              JSON.stringify(currentInput.messageIds) !== JSON.stringify(input.messageIds) || !this.isBotExecutableQuiet(bot)) return undefined;
          if (!isUserBatch) {
            if (isAgyBot) {
              if (this.agyRuntime.hasActiveFrontTurn(thread.id)) return undefined;
            } else {
              const live = await tx.doc(LiveDoc, Number(thread.conversationId) as ConversationId);
              if (live?.run) {
                this.activePiFrontThreads.add(thread.id);
                return undefined;
              }
            }
          }
          const board = l.data.works
            .filter((w) => w.threadId === thread.id && w.state === "open")
            .map((w) => ({
              id: w.id,
              title: w.title,
              phase: w.phase,
              assignee: l.data.assignments.find((a) => a.id === w.assignmentId)
                ?.assignee,
              folder: w.cwd,
              progress: w.progress.slice(0, 300),
            }));
          const recentEnded = l.data.works
            .filter((w) => w.threadId === thread.id && w.state === "ended")
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 5)
            .map((w) => ({
              id: w.id,
              title: w.title,
              outcome: w.outcome ?? w.phase,
              folder: w.cwd,
              updatedAt: new Date(w.updatedAt).toISOString(),
            }));
          const openAttentions = l.data.attentions
            .filter((a) => a.threadId === thread.id && a.state === "open" && resolvedMessages.every(m =>
              m?.author.kind !== "person" || m.author.id === "me" || guestMayAnswer(this.multihost.principalForGuestMessage(m), a)))
            .map((a) => {
              const kind = a.remoteRequest?.kind ?? a.kind;
              const canBotAnswer = a.kind === "decision" && (!a.remoteRequest || a.remoteRequest.kind === "question");
              return {
                attentionId: a.id,
                ...(a.workId ? { workId: a.workId } : {}),
                kind,
                canBotAnswer,
                question: Array.from(a.question).slice(0, 300).join(""),
                ...(a.remoteRequest?.kind === "question"
                  ? {
                      questions: a.remoteRequest.questions.map((q) => ({
                        id: q.id,
                        question: Array.from(q.question).slice(0, 300).join(""),
                        options: q.options.map((o) => ({ label: o.label, value: o.value })),
                        multiSelect: Boolean(q.multiSelect),
                        allowCustomAnswer: q.allowCustomAnswer !== false,
                        required: q.required !== false,
                      })),
                    }
                  : { options: a.options }),
                createdAt: new Date(a.createdAt).toISOString(),
                replyPending: Boolean(a.replyPending),
              };
            });
          const text = `${interrupted ? "（你上一轮的回答被这批新消息打断，没有发给用户。把此前未答复的用户消息和本批放在一起理解：后一句可能取消、修正或补充前一句，也可能是另一件事，各自处理。）\n" : ""}当前时间：${new Date().toISOString()}\n本批事件：\n${currentInput.text}\n\n当前事项看板：${JSON.stringify(board)}${openAttentions.length ? `\n待答复提问：${JSON.stringify(openAttentions)}` : ""}${recentEnded.length ? `\n近期已结束事项：${JSON.stringify(recentEnded)}` : ""}`;
          const messageIds = [...currentInput.messageIds];
          const currentBot = l.data.bots.find((x) => x.id === bot.id) ?? bot;
          const agyModelId = this.antigravityModelForBot(currentBot);
          if (agyModelId !== undefined) {
            const agyTurnText = `${interrupted ? "（你上一轮的回答被这批新消息打断，没有发给用户。把此前未答复的用户消息和本批放在一起理解：后一句可能取消、修正或补充前一句，也可能是另一件事，各自处理。）\n" : ""}当前时间：${formatCompactMinuteIso()}\n本批事件：\n${currentInput.text}`;
            agyDispatch = {
              botId: currentBot.id,
              threadId: thread.id,
              conversationId: thread.conversationId,
              workspace: currentBot.workspace,
              additionalDirectories: [
                ...new Set([
                  this.sharedFolder(),
                  ...currentBot.folders,
                  ...l.data.settings.connectedFolders,
                ]),
              ],
              modelId: agyModelId,
              requestId: input.id,
              userMessageIds: messageIds,
              stateSlices: buildFrontStateSlices(this, l, currentBot, thread.id),
              turnText: agyTurnText,
              ...(board.length ? { boardJson: JSON.stringify(board) } : {}),
              ...(openAttentions.length ? { openAttentionsJson: JSON.stringify(openAttentions) } : {}),
              images: images
                .filter((img): img is NonNullable<typeof img> => img !== null)
                .map((img) => ({ data: img.data, mimeType: img.mimeType })),
            };
          } else {
            await c.submit(tx, {
              type: "input",
              requestId: input.id,
              whenBusy: input.id.startsWith("batch:") ? "steer" : "followUp",
              entry: {
                kind: "im.batch",
                data: { messageIds, requestId: input.id },
              },
              content: images.length ? [
                { type: "text", text },
                ...images.map(image => image ?? { type: "text" as const, text: "此处的图片附件无法从本机读取。" }),
              ] : text,
            });
          }
          l.inbox.splice(inboxIdx, 1);
          if (messageIds.length) {
            if (!l.activeSources) l.activeSources = {};
            l.activeSources[thread.id] = messageIds;
          } else if (l.activeSources) delete l.activeSources[thread.id];
          if (currentInput.botRelay) {
            (l.activeRelays ??= {})[thread.id] = copy(currentInput.botRelay);
          } else if (currentInput.id.startsWith("batch:")) {
            if (l.activeRelays) delete l.activeRelays[thread.id];
          }
          const seqBefore = l.seq;
          const prevTyping = Boolean(l.data.typing[thread.id]);
          const prevAct = l.data.chatActivity?.[thread.id];
          l.data.typing[thread.id] = true;
          if (!l.data.chatActivity) l.data.chatActivity = {};
          if (!l.data.chatActivity[thread.id]) {
            l.data.chatActivity[thread.id] = "processing";
          }
          changed(l);
          const nextAct = l.data.chatActivity[thread.id];
          const nextTools = l.data.chatTools?.[thread.id];
          const coveredByDelta = this.recordDeltaCommit(seqBefore, l.seq);
          if (coveredByDelta) tickDeltaCandidateSeq = l.seq;
          const activityChanged = prevTyping !== true || prevAct !== nextAct;
          return {
            seq: l.seq,
            coveredByDelta,
            ...(activityChanged
              ? {
                  delta: {
                    type: "thread.delta" as const,
                    threadId: thread.id,
                    messages: [],
                    typing: true,
                    ...(nextAct ? { chatActivity: nextAct } : {}),
                    ...(nextTools ? { chatTools: copy(nextTools) } : {}),
                  },
                }
              : {}),
          };
        });
      } catch (error) {
        if (tickDeltaCandidateSeq !== undefined) this.deltaSeqs.delete(tickDeltaCandidateSeq);
        throw error;
      }
      if (tickCommit) {
        busyThreadsThisTick.add(thread.id);
        if (!agyDispatch) this.activePiFrontThreads.add(thread.id);
        if (tickCommit.coveredByDelta) {
          this.lastPublishedSeq = Math.max(this.lastPublishedSeq, tickCommit.seq);
        }
        if (tickCommit.delta) {
          this.emitAgentEvent({ ...tickCommit.delta, seq: tickCommit.seq });
        }
        if (agyDispatch) {
          this.agyRuntime.enqueueFrontTurn(agyDispatch);
        }
      }
    }
    if ((await this.ledgerSnapshot()).effects.some(e => !e.taskId)) {
      await this.mutateState(async (l, tx) => {
        for (const effect of l.effects) await this.scheduleEffect(tx, effect);
      });
    }
    const hasActivePiRun = await this.projectForeground();
    l = await this.ledgerSnapshot();
    for (const routine of l.data.routines.filter(
      (r) => r.enabled && isScheduleTrigger(r.trigger) && r.trigger.nextRunAt <= Date.now(),
    )) {
      if (!isScheduleTrigger(routine.trigger)) continue;
      const scheduledAt = routine.trigger.nextRunAt;
      const botOwner = l.data.bots.find((b) => b.id === routine.botId);
      if (!botOwner || !this.isBotExecutableQuiet(botOwner)) continue;
      const occurrence = `routine:${routine.id}:${scheduledAt}`;
      // Persist the trigger and next deadline together; replay creates no duplicate occurrence.
      await this.mutateState((l) => {
        const r = l.data.routines.find((r) => r.id === routine.id);
        if (!r?.enabled || !isScheduleTrigger(r.trigger) || r.trigger.nextRunAt !== scheduledAt) return;
        const bot = l.data.bots.find((b) => b.id === r.botId)!;
        if (!this.isBotExecutableQuiet(bot)) return;
        queueInput(l, {
          id: occurrence,
          threadId: bot.threadId,
          text: `例行到点：${r.name}\n${r.prompt}\n这是例行触发，请开一个事项完成并主动汇报。`,
          messageIds: [],
          due: Date.now(),
        });
        r.lastRunAt = scheduledAt;
        if (r.trigger.intervalMs) r.trigger.nextRunAt = Date.now() + r.trigger.intervalMs;
        else r.enabled = false;
        changed(l);
      });
    }
    const reconciledWorkIds = new Set<string>();
    for (const routine of l.data.routines.filter(
      (r) => r.enabled && isWorkDoneTrigger(r.trigger),
    )) {
      if (!isWorkDoneTrigger(routine.trigger)) continue;
      const botOwner = l.data.bots.find((b) => b.id === routine.botId);
      if (!botOwner || !this.isBotExecutableQuiet(botOwner)) continue;
      const targetWorkId = routine.trigger.workId;
      const targetWork = l.data.works.find((w) => w.id === targetWorkId && w.ownerBotId === routine.botId);
      if (targetWork) {
        if (targetWork.state !== "ended" || reconciledWorkIds.has(targetWork.id)) continue;
        reconciledWorkIds.add(targetWork.id);
        await this.mutateState((l) => {
          const w = l.data.works.find((item) => item.id === targetWorkId && item.ownerBotId === routine.botId);
          if (w && w.state === "ended") this.settleWorkTriggeredRoutines(l, w);
        });
      } else {
        await this.mutateState((l) => {
          const r = l.data.routines.find((item) => item.id === routine.id && item.botId === routine.botId);
          if (!r?.enabled || !isWorkDoneTrigger(r.trigger)) return;
          const bot = l.data.bots.find((b) => b.id === r.botId);
          if (!bot || !this.isBotExecutableQuiet(bot)) return;
          const missingWorkId = r.trigger.workId;
          if (l.data.works.some((w) => w.id === missingWorkId && w.ownerBotId === r.botId)) return;
          r.enabled = false;
          r.settlement = { reason: "work_missing", at: Date.now() };
          const requestId = `routine-missing:${r.id}`;
          if (!l.data.messages.some((m) => m.requestId === requestId)) {
            addMessage(l, {
              threadId: bot.threadId,
              author: { kind: "bot", id: bot.id },
              kind: "notice",
              text: `关联的上游事项不存在，接力例行「${r.name}」已自动停用。`,
              requestId,
            });
          }
          changed(l);
        });
      }
    }
    const next = await this.ledgerSnapshot();
    let hasDeferredInbox = false;
    for (const item of next.inbox) {
      const bot = next.data.bots.find(b => b.threadId === item.threadId);
      if (!bot || !this.isBotExecutableQuiet(bot)) continue;
      if (!item.id.startsWith("batch:") && this.hasActiveFrontRun(item.threadId)) {
        hasDeferredInbox = true;
        continue;
      }
      this.wakePump(item.due);
    }
    for (const routine of next.data.routines) {
      const bot = next.data.bots.find(b => b.id === routine.botId);
      if (routine.enabled && isScheduleTrigger(routine.trigger) && bot && this.isBotExecutableQuiet(bot)) {
        this.wakePump(routine.trigger.nextRunAt);
      }
    }
    if (hasActivePiRun || hasDeferredInbox || Object.values(next.data.typing).some(Boolean)) {
      this.wakePump(Date.now() + (this.options.tickMs ?? 350));
    }
  }
  private async scheduleEffect(tx: Tx, effect: Ledger["effects"][number]) {
    if (effect.taskId) return;
    effect.taskId = String(await tx.createTask(this.effectTask, { effectId: effect.id }, {
      conversationId: this.root.id,
      ownership: { kind: "conversation" },
      background: true,
    }));
  }
  async processEffect(effectId: string): Promise<boolean> {
    const l = await this.ledgerSnapshot();
    const effect = l.effects.find((e) => e.id === effectId);
    if (!effect) return true;
    // Preserve ordering within one assignment; a slow remote call cannot occupy the IM pump.
    if (
      l.effects.find((e) => e.assignmentId === effect.assignmentId)?.id !==
      effect.id
    )
      return false;
    const a = l.data.assignments.find((a) => a.id === effect.assignmentId);
    const discard = () =>
      this.mutateState((l) => {
        l.effects = l.effects.filter((e) => e.id !== effect.id);
      });
    if (!a || (a.state === "ended" && effect.kind !== "cancel")) {
      if (effect.kind === "remote-reply" && effect.botAnswer) {
        await this.mutateState((l) => {
          l.effects = l.effects.filter((e) => e.id !== effect.id);
          const attention = l.data.attentions.find((entry) => entry.id === effect.botAnswer!.attentionId);
          const receiptId = `bot-answer-receipt:${effect.botAnswer!.attentionId}`;
          if (attention && !l.requests[receiptId]) {
            const work = attention.workId ? l.data.works.find((w) => w.id === attention.workId) : undefined;
            addMessage(l, {
              threadId: attention.threadId,
              author: { kind: "bot", id: attention.botId },
              kind: "text",
              text: `该提问已先处理（${attention.value ?? "已处理"}），未重复提交。`,
              requestId: receiptId,
              ...(work ? { workId: work.id, workTitle: work.title } : attention.workId ? { workId: attention.workId } : {}),
            });
            l.requests[receiptId] = "done";
          }
        });
        return true;
      }
      await discard();
      return true;
    }
    const dispatcher = this.dispatchers.get(a.assignee);
    if (!dispatcher && effect.kind !== "cancel") { await discard(); return true; }
    if (!a.sessionRef && effect.kind !== "cancel") return false;
    if (effect.kind === "remote-reply") {
      const reportId = effect.reportId!;
      const attention = l.data.attentions.find(entry => entry.assignmentId === a.id && entry.id === `report-attention:${reportId}`);
      if (attention?.state !== "open") {
        if (effect.botAnswer && attention) {
          await this.mutateState((l) => {
            l.effects = l.effects.filter((entry) => entry.id !== effect.id);
            const receiptId = `bot-answer-receipt:${attention.id}`;
            if (!l.requests[receiptId]) {
              const work = attention.workId ? l.data.works.find((w) => w.id === attention.workId) : undefined;
              addMessage(l, {
                threadId: attention.threadId,
                author: { kind: "bot", id: attention.botId },
                kind: "text",
                text: `该提问已先处理（${attention.value ?? "已处理"}），未重复提交。`,
                requestId: receiptId,
                ...(work ? { workId: work.id, workTitle: work.title } : attention.workId ? { workId: attention.workId } : {}),
              });
              l.requests[receiptId] = "done";
            }
          });
          return true;
        }
        await discard();
        return true;
      }
      if (effect.shareGrantId) {
        const authorization = this.multihost.pendingGuestApproval(effect.shareGrantId, attention);
        if (authorization === "pending-directory") return false;
        if (authorization === "revoked") {
          await this.mutateState(state => {
            state.effects = state.effects.filter(entry => entry.id !== effect.id);
            const card = state.data.attentions.find(entry => entry.id === attention.id);
            if (card?.state === "open" && card.replyPending) {
              delete card.replyPending;
              delete card.answeredVia;
              changed(state);
            }
          });
          return true;
        }
      }
      const result = await dispatcher?.respondRequest?.(a.sessionRef!, reportId, {
        inputId: effect.id, value: effect.text, ...(effect.answers ? { answers: effect.answers } : {}),
      })
        ?? { error: "派活对象已不支持此类答复" };
      const applied = await this.mutateState(l => {
        if (!l.effects.some(entry => entry.id === effect.id)) return false;
        l.effects = l.effects.filter(entry => entry.id !== effect.id);
        if ("value" in result) {
          this.resolveRemoteAttention(l, a.id, reportId, result.value, result.resolvedBy === "t3" ? { kind: "t3" } : undefined);
          if (effect.botAnswer) {
            const current = l.data.attentions.find(entry => entry.id === attention.id) ?? attention;
            const work = current.workId ? l.data.works.find(w => w.id === current.workId) : undefined;
            const receiptId = `bot-answer-receipt:${current.id}`;
            if (!l.requests[receiptId]) {
              const text = result.resolvedBy === "t3"
                ? `该提问已先在 T3 Code 处理（${result.value}），未重复提交。`
                : formatBotAnswerReceipt(effect.botAnswer.confirmedAt, result.value, effect.botAnswer.reply);
              addMessage(l, {
                threadId: current.threadId,
                author: { kind: "bot", id: current.botId },
                kind: "text",
                text,
                requestId: receiptId,
                attentionReplyTo: current.id,
                ...(work ? { workId: work.id, workTitle: work.title } : current.workId ? { workId: current.workId } : {}),
              });
              l.requests[receiptId] = "done";
            }
          }
        } else {
          const current = l.data.attentions.find(entry => entry.id === attention.id);
          if (current) {
            delete current.replyPending;
            delete current.answeredVia;
          }
          if (effect.botAnswer) {
            const work = attention.workId ? l.data.works.find(w => w.id === attention.workId) : undefined;
            addMessage(l, {
              threadId: attention.threadId,
              author: { kind: "bot", id: attention.botId },
              kind: "text",
              text: `未能代为提交提问答复：${result.error}。请在原聊天提问卡上选择。`,
              requestId: `bot-answer-error:${effect.id}:${Date.now()}`,
              attentionReplyTo: attention.id,
              ...(work ? { workId: work.id, workTitle: work.title } : attention.workId ? { workId: attention.workId } : {}),
            });
          }
          changed(l);
        }
        return true;
      });
      if (applied && "error" in result) this.emitAgentEvent({ type: "error", requestId: effect.id, message: result.error, seq: await this.sequence() });
      return true;
    }
    if (effect.kind === "cancel") {
      const taskId = a.taskId ? Number(a.taskId) as TaskId : undefined;
      let ref = a.sessionRef;
      // A remote launch may already be in flight. Let the tracker publish the handle before acknowledging the stop.
      if (taskId && a.assignee !== "self" && !ref && dispatcher) {
        await this.harness.waitForTask(taskId, { ...ctx, abortSignal: AbortSignal.timeout(5000) });
        ref = (await this.ledgerSnapshot()).data.assignments.find(item => item.id === a.id)?.sessionRef;
      }
      if (ref && dispatcher) {
        if (dispatcher.capabilities().cancel) await dispatcher.cancel(ref, effect.text);
        else if (!dispatcher.isSettled || !(await dispatcher.isSettled(ref))) return false;
      }
      // The monitor can already be terminal. Only the dispatcher can stop the execution referenced by the ledger.
      if (taskId) {
        const tracking = { ...ctx, abortSignal: AbortSignal.timeout(5000) };
        await this.harness.abortTask(taskId, tracking);
        await this.harness.waitForTask(taskId, tracking);
      }
    } else if (effect.kind === "permission")
      await dispatcher?.respondPermission?.(
        a.sessionRef!,
        effect.reportId!,
        effect.approved!,
      );
    else {
      const work = l.data.works.find(w => w.id === a.workId);
      const paths = work && dispatcher ? await this.dispatchFilePaths(work, dispatcher, effect.attachmentMessageIds) : [];
      if (paths.length) {
        const fresh = await this.ledgerSnapshot();
        const current = fresh.data.assignments.find(assignment => assignment.id === a.id);
        if (!current || !isCurrentAssignment(fresh, current)) {
          await discard();
          return true;
        }
      }
      await dispatcher?.send(a.sessionRef!, {
        inputId: effect.id,
        text: formatDispatchFiles(effect.text, paths),
      });
    }
    await this.mutateState((l) => {
      if (!l.effects.some(e => e.id === effect.id)) return;
      const previousError = l.effects.find((e) => e.id === effect.id)?.lastError;
      l.effects = l.effects.filter(e => e.id !== effect.id &&
        !(effect.kind === "cancel" && e.kind === "cancel" && e.assignmentId === effect.assignmentId));
      const current = l.data.assignments.find(x => x.id === effect.assignmentId);
      if (!current) return;
      if (!current.inputIds.includes(effect.id))
        current.inputIds.push(effect.id);
      if (effect.kind === "send" && effect.id.startsWith("tool-send:")) {
        const work = l.data.works.find(
          (w) => w.id === current.workId && w.state === "open" && w.assignmentId === current.id,
        );
        const hasOpenAttention = work
          ? l.data.attentions.some((q) => q.workId === work.id && q.state === "open")
          : false;
        if (work && !hasOpenAttention) {
          const connector = l.data.connectors.find((c) => c.id === current.assignee);
          if (current.assignee === "self") {
            work.progress = "补充已送达后台分身";
            touchWork(l, work.id);
          } else if (previousError && !connector?.t3) {
            work.progress = connector?.transport === "acp"
              ? `补充已交给 ${this.assigneeName(l, current.assignee)} 排队`
              : `补充已转交 ${this.assigneeName(l, current.assignee)}`;
            touchWork(l, work.id);
          }
        }
      }
      if (effect.kind === "cancel") {
        const work = l.data.works.find(w => w.id === current.workId && w.outcome === "cancelled");
        if (work && !this.pendingCancellation(l, work.id)) {
          const latest = l.data.assignments.find(a => a.id === work.assignmentId);
          const remote = l.data.connectors.some(c => c.id === latest?.assignee && c.remoteT3);
          const self = l.data.assignments.some(a => a.workId === work.id && a.assignee === "self" && a.outcome === "cancelled");
          if (!remote && !self) return;
          work.progress = remote ? "远端 T3 Code 已确认停止" : "后台执行已停止";
          touchWork(l, work.id);
        }
      }
      if (effect.kind === "permission") {
        const grant = l.approvals.find(
          (p) => p.id === `report-attention:${effect.reportId}`,
        );
        if (grant) grant.used = true;
      }
    });
    if (effect.kind === "cancel" && a.assignee === "self") void this.cleanTmpIfIdle().catch(() => {});
    return true;
  }
  /**
   * A user message that arrives while the Bot is still writing its answer stops that answer, so the next run reads
   * both messages together. Tool rounds are left alone (the message lands at their boundary), and so are runs that
   * answer anything other than user messages, such as an assignee's report under review.
   */
  async interruptAnswer(cid: ConversationId): Promise<boolean> {
    const live = await this.harness.snapshot(LiveDoc, cid, ctx);
    const run = live?.run;
    if (!run?.inputs.length || run.afterRun || live?.tools?.length) return false;
    for (const id of run.inputs) {
      const record = await (await this.harness.submission(id, ctx))?.status(ctx);
      if (!record?.requestId?.startsWith("batch:")) return false;
    }
    // Wait for the run to end: queued input after an aborted run would otherwise sit until yet another input.
    await this.harness.abortTask(run.taskId, ctx);
    await this.harness.waitForTask(run.taskId, { ...ctx, abortSignal: this.connectorShutdown.signal });
    return true;
  }
  private hasActiveFrontRun(threadId: string): boolean {
    return this.activePiFrontThreads.has(threadId) || this.agyRuntime.hasActiveFrontTurn(threadId);
  }
  async projectForeground(): Promise<boolean> {
    const l = await this.ledgerSnapshot();
    const activePi = new Set<string>();
    for (const t of l.data.threads) {
      const botForThread = l.data.bots.find((b) => b.threadId === t.id);
      if (botForThread && this.isAntigravityBot(botForThread)) continue;
      const cid = Number(t.conversationId) as ConversationId;
      const conv = await this.harness.conversation(cid, ctx);
      if (!conv) continue;
      const live = await this.harness.snapshot(LiveDoc, cid, ctx);
      if (live?.run) activePi.add(t.id);
      const lastProjected = l.projectedEntries[t.id];
      const page = await conv.entries(
        {
          order: "ascending",
          ...(lastProjected ? { minEntryId: Number(lastProjected) as EntryId } : {}),
        },
        250,
        undefined,
        ctx,
      );
      const hasNewEntries = page.items.some(entry => Number(entry.id) > Number(lastProjected ?? 0));
      const botPre = l.data.bots.find((b) => b.threadId === t.id);
      const pending = Boolean(botPre && this.isBotExecutableQuiet(botPre) && l.inbox.some(i => i.threadId === t.id));
      const runItemsPre = await runEntries(live, (first, cursor) =>
        conv.entries({ order: "ascending", minEntryId: first }, 250, cursor, ctx));
      const { typing, activity, tools } = foregroundRunProgress(live, runItemsPre, pending, Date.now());
      const failure = live?.runFailure?.reason === "aborted" ? undefined : live?.runFailure;
      const error = failure ? `${failure.reason}${failure.detail ? `: ${failure.detail}` : ""}` : "";
      const needsMutate =
        hasNewEntries ||
        Boolean(l.data.typing[t.id]) !== typing ||
        l.data.chatActivity?.[t.id] !== activity ||
        !sameTools(l.data.chatTools?.[t.id], tools) ||
        Boolean(error && l.data.errors[t.id] !== error);
      if (!needsMutate) continue;
      const preparedEntryIds = new Set<string>();
      const preHostedByEntry = new Map<string, Record<string, HostedMessageImage>>();
      if (botPre && hasNewEntries) {
        const mergedEntries = new Map<number, EntryRecord>();
        for (const item of runItemsPre) mergedEntries.set(Number(item.id), item);
        for (const item of page.items) mergedEntries.set(Number(item.id), item);
        const orderedEntries = [...mergedEntries.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
        for (const entry of page.items) {
          if (Number(entry.id) <= Number(lastProjected ?? 0)) continue;
          const entryKey = String(entry.id);
          preparedEntryIds.add(entryKey);
          const text = finalChatText(entry);
          if (!text || extractMarkdownImageTargets(text).length === 0) continue;
          const hosted = await this.prepareOutboundHostedImages({
            botId: botPre.id,
            text,
            conversationId: t.conversationId,
            piEntries: orderedEntries.filter((item) => Number(item.id) <= Number(entry.id)),
          });
          if (hosted) preHostedByEntry.set(entryKey, hosted);
        }
      }
      // Read the run and its entries in the same transaction as the chat projection.
      let projDeltaCandidateSeq: number | undefined;
      let projCommit:
        | {
            seq: number;
            coveredByDelta: boolean;
            delta?: Extract<EventPayload, { type: "thread.delta" }>;
            budgetFailure?: { first?: number | undefined };
          }
        | undefined;
      try {
        projCommit = await this.updateLedger(async (l, tx) => {
          const bot = l.data.bots.find((b) => b.threadId === t.id);
          if (!bot) return undefined;
          const live = await tx.doc(LiveDoc, cid);
          if (live.run) activePi.add(t.id);
          else activePi.delete(t.id);
          const page = await tx.scanEntries({
            conversationId: cid,
            order: "ascending",
            ...(l.projectedEntries[t.id]
              ? { minEntryId: Number(l.projectedEntries[t.id]) as EntryId }
              : {}),
          }, 250);
          const seqBefore = l.seq;
          const addedMessages: Message[] = [];
          let touched = false;
          for (const entry of page.items) {
            if (Number(entry.id) <= Number(l.projectedEntries[t.id] ?? 0))
              continue;
            l.projectedEntries[t.id] = String(entry.id);
            const text = finalChatText(entry);
            if (text) {
              const entryKey = String(entry.id);
              const hostedImages = preparedEntryIds.has(entryKey)
                ? preHostedByEntry.get(entryKey)
                : extractMarkdownImageTargets(text).length > 0
                  ? await this.prepareOutboundHostedImages({
                      botId: bot.id,
                      text,
                      conversationId: t.conversationId,
                      piEntries: page.items.filter((item) => Number(item.id) <= Number(entry.id)),
                    })
                  : undefined;
              const added = addMessage(l, {
                threadId: t.id,
                author: { kind: "bot", id: bot.id },
                kind: "text",
                text,
                requestId: `assistant:${cid}:${entry.id}`,
                ...(hostedImages ? { hostedImages } : {}),
              });
              addedMessages.push(copy(added));
              touched = true;
            }
          }
          const pending = this.isBotExecutableQuiet(bot) && l.inbox.some((i) => i.threadId === t.id);
          const runItems = await runEntries(live, (first, cursor) =>
            tx.scanEntries({ conversationId: cid, order: "ascending", minEntryId: first }, 250, cursor));
          const { typing, activity, tools } = foregroundRunProgress(live, runItems, pending, Date.now());
          if (Boolean(l.data.typing[t.id]) !== typing) {
            l.data.typing[t.id] = typing;
            changed(l);
            touched = true;
          }
          if (!l.data.chatActivity) l.data.chatActivity = {};
          const activities = l.data.chatActivity;
          if (activities[t.id] !== activity) {
            if (activity) activities[t.id] = activity;
            else delete activities[t.id];
            changed(l);
            touched = true;
          }
          if (!sameTools(l.data.chatTools?.[t.id], tools)) {
            const toolsByThread = l.data.chatTools ??= {};
            if (tools) toolsByThread[t.id] = tools;
            else delete toolsByThread[t.id];
            changed(l);
            touched = true;
          }
          // An answer stopped by a newer user message (interruptAnswer) is not an error to show.
          const failure = live?.runFailure?.reason === "aborted" ? undefined : live?.runFailure;
          const error = failure
            ? `${failure.reason}${failure.detail ? `: ${failure.detail}` : ""}`
            : "";
          let budgetFailure: { first?: number | undefined } | undefined;
          if (error && l.data.errors[t.id] !== error) {
            l.data.errors[t.id] = error;
            changed(l);
            touched = true;
            if (failure?.reason === "turn_limit") budgetFailure = { first: failure.first };
          }
          if (!touched) return undefined;
          const threadHistory = addedMessages.length > 0
            ? await this.archiveOverflowForThread(tx, l, t.id)
            : undefined;
          const nextTyping = Boolean(l.data.typing[t.id]);
          const nextActivity = l.data.chatActivity[t.id];
          const nextTools = l.data.chatTools?.[t.id];
          const nextError = l.data.errors[t.id];
          const delta: Extract<EventPayload, { type: "thread.delta" }> = {
            type: "thread.delta",
            threadId: t.id,
            messages: addedMessages,
            typing: nextTyping,
            ...(nextActivity ? { chatActivity: nextActivity } : {}),
            ...(nextTools ? { chatTools: copy(nextTools) } : {}),
            ...(nextError ? { error: nextError } : {}),
            ...(threadHistory ? { threadHistory } : {}),
            ...(bot.lastReplyAt === undefined ? {} : { lastReplyAt: bot.lastReplyAt }),
          };
          const coveredByDelta = this.recordDeltaCommit(seqBefore, l.seq);
          if (coveredByDelta) projDeltaCandidateSeq = l.seq;
          return { seq: l.seq, coveredByDelta, delta, ...(budgetFailure ? { budgetFailure } : {}) };
        });
      } catch (error) {
        if (projDeltaCandidateSeq !== undefined) this.deltaSeqs.delete(projDeltaCandidateSeq);
        throw error;
      }
      if (projCommit?.delta) {
        if (projCommit.coveredByDelta) {
          this.lastPublishedSeq = Math.max(this.lastPublishedSeq, projCommit.seq);
        }
        this.emitAgentEvent({ ...projCommit.delta, seq: projCommit.seq });
      }
      const budgetFailure = projCommit?.budgetFailure;
      if (budgetFailure) {
        const current = await this.ledgerSnapshot();
        const bot = current.data.bots.find((b) => b.threadId === t.id)!;
        const last = current.data.messages
          .filter((m) => m.threadId === t.id && m.author.kind === "person")
          .slice(-3);
        if (last.length)
          try {
            await this.createWork(
              bot.id,
              {
                title: "继续处理未完成的请求",
                goal: last.map((m) => m.text).join("\n"),
                criteria: ["完成用户请求并提供实际执行证据"],
                sourceMessageIds: last.map((m) => m.id),
              },
              `budget:${cid}:${budgetFailure.first ?? last.at(-1)!.id}`,
            );
          } catch (error) {
            console.error("deepbot budget transfer:", String(error));
          }
      }
    }
    const freedThreads = [...this.activePiFrontThreads].filter((id) => !activePi.has(id));
    this.activePiFrontThreads.clear();
    for (const id of activePi) this.activePiFrontThreads.add(id);
    if (freedThreads.length > 0 && l.inbox.some((item) => freedThreads.includes(item.threadId))) {
      this.wakePump();
    }
    return activePi.size > 0;
  }
  async close() {
    this.closing = true;
    this.stopPump();
    this.pumpWatch?.detach();
    this.agentsFiles.close();
    this.skills.close();
    this.agyRuntime.close();
    this.multihost?.close();
    this.connectorShutdown.abort();
    await this.pumpRun?.catch(() => {});
    await this.connectorUpdate;
    for (const query of this.modelQueries.values()) query.controller.abort();
    for (const w of this.watches) await w.stop();
    await this.harness.close(ctx);
    for (const c of this.connectors) await c.close?.();
    await this.mcp.close();
    await this.bridgeMcp.close();
  }
  private createMultihostBridge(): AppMultihostBridge {
    return {
      dataDir: this.options.dataDir,
      hostGuardEnv: this.options.hostGuardEnv ?? process.env,
      emitRaw: (event) => {
        if (event.type === "snapshot") this.wakePump();
        this.options.emit?.(event);
      },
      readLocalSeq: async () => this.sequence(),
      hasLocalBot: async (botId) => (await this.ledgerSnapshot()).data.bots.some((b) => b.id === botId),
      hasLocalMessage: async (messageId) => (await this.ledgerSnapshot()).data.messages.some((m) => m.id === messageId),
      findLocalBot: async (botId) => {
        const l = await this.ledgerSnapshot();
        const bot = l.data.bots.find((b) => b.id === botId);
        return { ...(bot ? { bot: copy(bot) } : {}), seq: l.seq };
      },
      readLocalState: async () => {
        const l = await this.ledgerSnapshot();
        return {
          seq: l.seq,
          snapshot: {
            ...copy(l.data),
            skills: this.skills.entries(),
            skillsFolder: this.skills.root,
          },
          localBootstrapped: Boolean(l.localBootstrapped),
          knownRemoteBotIds: copy(l.knownRemoteBotIds ?? []),
        };
      },
      syncLocalBotsMetadata: async (updates, knownRemoteBotIds) => {
        if (this.closing) return;
        await this.mutateState((l) => {
          let touched = false;
          for (const bot of l.data.bots) {
            const patch = updates.get(bot.id);
            if (!patch) continue;
            const before = JSON.stringify({
              homeHostId: bot.homeHostId,
              ownerEpoch: bot.ownerEpoch,
              placement: bot.placement,
              migratable: bot.migratable,
              ownershipStatus: bot.ownershipStatus,
            });
            if (patch.homeHostId !== undefined) bot.homeHostId = patch.homeHostId;
            if (patch.ownerEpoch !== undefined) bot.ownerEpoch = patch.ownerEpoch;
            if (patch.placement !== undefined) bot.placement = patch.placement;
            if (patch.migratable !== undefined) bot.migratable = patch.migratable;
            if (patch.ownershipStatus !== undefined) bot.ownershipStatus = patch.ownershipStatus;
            const after = JSON.stringify({
              homeHostId: bot.homeHostId,
              ownerEpoch: bot.ownerEpoch,
              placement: bot.placement,
              migratable: bot.migratable,
              ownershipStatus: bot.ownershipStatus,
            });
            if (before !== after) touched = true;
          }
          if (knownRemoteBotIds) {
            const merged = [...new Set([...(l.knownRemoteBotIds ?? []), ...knownRemoteBotIds])].sort();
            if (JSON.stringify(l.knownRemoteBotIds ?? []) !== JSON.stringify(merged)) {
              l.knownRemoteBotIds = merged;
              touched = true;
            }
          }
          if (touched) changed(l);
        });
      },
      executeLocalCommand: (cmd) => this.executeLocalCommand(cmd, true),
      localExecutorEnvironment: () => this.localExecutorEnvironment(),
      executeGuestCommand: (cmd, principal) => this.executeLocalCommand({ ...cmd,
        requestId: `share:${principal.grantId}:${createHash("sha256").update(cmd.requestId).digest("hex")}`,
      }, true, principal),
      syncLocalShareCounts: counts => this.mutateState(l => {
        for (const bot of l.data.bots) {
          const guests = counts.get(bot.id) ?? 0;
          if (guests) {
            if (bot.share?.role === "owner" && bot.share.guests === guests) continue;
            bot.share = { role: "owner", guests };
          } else {
            if (!bot.share) continue;
            delete bot.share;
          }
          changed(l);
        }
      }),
      pendingShareDeletions: async () => (await this.ledgerSnapshot()).pendingShareDeletions ?? [],
      completeShareDeletion: deletion => this.mutateState(l => {
        l.pendingShareDeletions = l.pendingShareDeletions?.filter(entry => entry.botId !== deletion.botId || entry.ownerEpoch !== deletion.ownerEpoch ||
          entry.accountId !== deletion.accountId || entry.coordinatorUrl !== deletion.coordinatorUrl) ?? [];
      }),
      readPanelState: async () => ({
        ...(await this.ledgerSnapshot()).data,
        skills: this.skills.entries(),
        skillsFolder: this.skills.root,
      }),
      readPanelReports: owners => this.detailReports(owners),
      readLocalThreadHistory: (threadId, beforeMessageId, limit) =>
        this.readThreadHistory(threadId, beforeMessageId, limit),
      readLocalPeerHistory: (threadId, beforeMessageId, limit, authorize, guest) =>
        this.readPeerThreadHistory(threadId, beforeMessageId, limit, authorize, guest),
      openPreview: (ref, active, options) => openPreviewSource({ ref, active, local: options?.local === true && !options.guest, guest: Boolean(options?.guest), hostId: this.multihost.hostId, dataDir: this.options.dataDir, images: this.imageProcessor,
        ledger: () => this.ledgerSnapshot(), message: async (id, thread) => {
          const message = await this.findMessage(id, thread);
          if (message && options?.guest && !guestCanReadAttachment(options.guest, message, (await this.ledgerSnapshot()).data.attentions)) return undefined;
          return message;
        },
        roots: (bot, l) => this.rootsOf(bot, l), assertOwner: bot => this.multihost.assertBotExecutable(bot) }),
      readLocalArtifactPreview: async (artifactId) => {
        const l = await this.ledgerSnapshot();
        const artifact = l.data.artifacts.find((item) => item.id === artifactId);
        const work = artifact && l.data.works.find((item) => item.id === artifact.workId);
        if (!artifact?.path || !work) throw new Error("找不到可读取的文件产物");
        const file = await previewArtifactFile(this.artifactContext(l, work), artifact.path);
        return { file, seq: l.seq };
      },
      readLocalMessageImage: async (messageId, imageId, guest) => {
        const message = await this.findMessage(messageId, guest ? `dm:${guest.botId}` : undefined);
        const { data } = await this.ledgerSnapshot();
        if (guest && (!message || !guestCanReadAttachment(guest, message, data.attentions))) throw ownerOnly();
        const owner = data.bots.find(b => b.threadId === message?.threadId);
        if (!owner || (owner.homeHostId && owner.homeHostId !== this.multihost.hostId)) throw new Error("图片所属会话不可用");
        this.multihost.assertBotExecutable(owner);
        const image = message?.images?.find((i) => i.id === imageId);
        if (!image) throw new Error("找不到该消息的图片");
        const bytes = await readFile(chatImagePath(this.options.dataDir, image.id));
        return { mimeType: image.mimeType, bytes, sha256: sha256Buffer(bytes) };
      },
      countBotInFlight: (botId) => this.countBotInFlight(botId),
      exportBotBundle: (params) => this.exportBotBundle(params),
      activateStagedBot: (params) => this.activateStagedBot(params),
      archiveAndEvictBot: (params) => this.archiveAndEvictBot(params),
      promoteLocalBot: (params) => this.promoteLocalBot(params),
    };
  }
  async countBotInFlight(botId: string): Promise<number> {
    const l = await this.ledgerSnapshot();
    const bot = l.data.bots.find((b) => b.id === botId);
    if (!bot) return 0;
    const thread = l.data.threads.find((t) => t.id === bot.threadId);
    const live = thread
      ? await this.harness.snapshot(LiveDoc, Number(thread.conversationId) as ConversationId, ctx)
      : undefined;
    const workIds = new Set(l.data.works.filter((w) => w.ownerBotId === bot.id).map((w) => w.id));
    const assignmentIds = new Set(l.data.assignments.filter((a) => workIds.has(a.workId)).map((a) => a.id));
    let count = 0;
    if (live?.run) count += 1;
    if (this.agyRuntime.hasActiveFrontTurn(bot.threadId)) count += 1;
    if (l.data.typing[bot.threadId]) count += 1;
    count += l.data.works.filter((w) => w.ownerBotId === bot.id && w.state !== "ended").length;
    count += l.data.assignments.filter((a) => workIds.has(a.workId) && a.state !== "ended").length;
    count += l.inbox.filter((i) => i.threadId === bot.threadId).length;
    count += l.effects.filter((e) => assignmentIds.has(e.assignmentId)).length;
    return count;
  }
  private async serializeConversationEntries(cid: ConversationId): Promise<SerializedConversationEntry[]> {
    const conv = await this.harness.conversation(cid, ctx);
    if (!conv) return [];
    const collected: SerializedConversationEntry[] = [];
    let cursor: Parameters<Conversation["entries"]>[2];
    for (;;) {
      const page = await conv.entries({ order: "ascending" }, 250, cursor, ctx);
      for (const e of page.items) {
        collected.push({
          id: Number(e.id),
          kind: e.kind,
          ...(e.model !== undefined ? { model: copy(e.model) } : {}),
          ...(e.data !== undefined ? { data: copy(e.data) } : {}),
          ...(e.head !== undefined ? { head: Number(e.head) } : {}),
          ...(e.edits !== undefined
            ? {
                edits: e.edits.map((ed) => ({
                  ...copy(ed),
                  target: Number(ed.target),
                })),
              }
            : {}),
        });
      }
      if (!page.next) break;
      cursor = page.next;
    }
    return collected;
  }
  private async cloneEntriesIntoNewConversation(
    tx: Tx,
    entries: readonly SerializedConversationEntry[],
    oldWs: string,
    newWs: string,
  ): Promise<{ newCid: ConversationId; idMap: Map<number, EntryId>; lastEntryId?: EntryId }> {
    const newConv = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const idMap = new Map<number, EntryId>();
    let lastEntryId: EntryId | undefined;
    for (const e of entries) {
      const rewrittenModel = e.model !== undefined ? rewriteStructuredPaths(e.model, oldWs, newWs) : undefined;
      const rewrittenData = e.data !== undefined ? rewriteStructuredPaths(e.data, oldWs, newWs) : undefined;
      const mappedHead =
        e.head === undefined ? undefined : e.head === e.id ? ("self" as const) : idMap.get(e.head);
      const mappedEdits: NonNullable<EntryDraft["edits"]> | undefined = e.edits?.map((ed) => {
        const target = idMap.get(ed.target) ?? (Number(ed.target) as EntryId);
        return ed.action === "omit"
          ? { target, action: "omit" as const }
          : {
              target,
              action: "replace" as const,
              messages: (Array.isArray(ed.messages) ? copy(ed.messages) : []) as NonNullable<EntryDraft["model"]>,
            };
      });
      const draft: EntryDraft = {
        kind: e.kind,
        ...(rewrittenModel !== undefined ? { model: rewrittenModel as NonNullable<EntryDraft["model"]> } : {}),
        ...(rewrittenData !== undefined ? { data: rewrittenData as NonNullable<EntryDraft["data"]> } : {}),
        ...(mappedHead !== undefined ? { head: mappedHead } : {}),
        ...(mappedEdits !== undefined ? { edits: mappedEdits } : {}),
      };
      const appended = await tx.appendEntry(newConv.id, draft);
      idMap.set(e.id, appended.id);
      lastEntryId = appended.id;
    }
    return { newCid: newConv.id, idMap, ...(lastEntryId !== undefined ? { lastEntryId } : {}) };
  }
  async exportBotBundle(params: {
    migrationId: string;
    botId: string;
    fromHostId: string;
    toHostId: string;
    expectedEpoch: number;
    targetEpoch: number;
  }): Promise<{
    bundle: BotMigrationBundle;
    imagePaths: Map<string, string>;
    workspaceDir: string;
  }> {
    const l = await this.ledger();
    const bot = l.data.bots.find((b) => b.id === params.botId);
    if (!bot) throw new Error("找不到要导出的 Bot");
    const thread = l.data.threads.find((t) => t.id === bot.threadId);
    if (!thread) throw new Error("找不到 Bot 的常驻会话");

    const archiveMeta = l.messageArchives?.[thread.id];
    const archivedPages: { chunkIndex: number; messages: Message[] }[] = [];
    for (let i = 0; i < (archiveMeta?.chunkCount ?? 0); i += 1) {
      const page = await this.harness.snapshot(
        MessageArchivePageDoc,
        this.root.id,
        messageArchiveKey(thread.id, i),
        ctx,
      );
      if (page) archivedPages.push({ chunkIndex: i, messages: copy(page.messages) });
    }

    const frontEntries = await this.serializeConversationEntries(Number(thread.conversationId) as ConversationId);
    const works = l.data.works.filter((w) => w.ownerBotId === bot.id || w.threadId === thread.id);
    const workIds = new Set(works.map((w) => w.id));
    const assignments = l.data.assignments.filter((a) => workIds.has(a.workId));
    const assignmentIds = new Set(assignments.map((a) => a.id));

    const workers: Record<string, { oldConversationId: string; entries: SerializedConversationEntry[] }> = {};
    for (const a of assignments) {
      const oldCid = a.sessionRef?.conversationId;
      if (a.assignee === "self" && oldCid && !oldCid.startsWith("agy:") && !(oldCid in workers)) {
        workers[oldCid] = {
          oldConversationId: oldCid,
          entries: await this.serializeConversationEntries(Number(oldCid) as ConversationId),
        };
      }
    }

    const liveMessages = l.data.messages.filter((m) => m.threadId === thread.id);
    const allMessages = [...archivedPages.flatMap((p) => p.messages), ...liveMessages];
    const imageIds = collectBotImageIds(allMessages);
    const imageChecksums = computeImageChecksums(this.options.dataDir, imageIds);
    const imagePaths = new Map<string, string>();
    for (const id of Object.keys(imageChecksums)) {
      imagePaths.set(id, chatImagePath(this.options.dataDir, id));
    }
    const workspaceChecksums = computeWorkspaceChecksums(bot.workspace);
    const cfg = l.data.modelConfigs.find((c) => c.id === bot.modelConfigId);
    const modelHint = {
      provider: cfg?.provider ?? this.options.provider,
      model: cfg?.model ?? this.options.modelId,
      api: cfg?.api ?? "test",
      name: cfg?.name ?? "默认模型",
    };

    const bundleWithoutSha = {
      schemaVersion: 1 as const,
      migrationId: params.migrationId,
      sourceHostId: params.fromHostId,
      targetHostId: params.toHostId,
      sourceEpoch: params.expectedEpoch,
      targetEpoch: params.targetEpoch,
      exportedAt: Date.now(),
      bot: copy(bot),
      modelHint,
      thread: copy(thread),
      liveMessages: copy(liveMessages),
      archivedPages,
      ...(archiveMeta ? { archiveMeta: copy(archiveMeta) } : {}),
      works: copy(works),
      assignments: copy(assignments),
      artifacts: copy(l.data.artifacts.filter((a) => workIds.has(a.workId))),
      attentions: copy(l.data.attentions.filter((a) => a.botId === bot.id || a.threadId === thread.id)),
      rules: copy(l.data.rules.filter((r) => r.botId === bot.id)),
      routines: copy(l.data.routines.filter((r) => r.botId === bot.id)),
      memories: copy(l.data.memories.filter((m) => m.botId === bot.id)),
      reports: copy(l.reports.filter((r) => assignmentIds.has(r.assignmentId))),
      approvals: copy(l.approvals.filter((a) => workIds.has(a.workId))),
      conversations: {
        foreground: {
          oldConversationId: thread.conversationId,
          entries: frontEntries,
        },
        workers,
      },
      imageChecksums,
      workspaceChecksums,
    };
    const manifestSha256 = sha256Json(bundleWithoutSha);
    return {
      bundle: { ...bundleWithoutSha, manifestSha256 },
      imagePaths,
      workspaceDir: bot.workspace,
    };
  }
  async activateStagedBot(params: {
    migrationId: string;
    bundle: BotMigrationBundle;
    stagedDir: string;
    freezeReceipt: FreezeReceipt;
    cutoverReceipt: CutoverReceipt;
    localHostId: string;
  }): Promise<{ seq: number }> {
    if (params.freezeReceipt.inFlightCount !== 0 || params.freezeReceipt.migrationId !== params.migrationId) {
      throw new Error("缺少有效停稳冻结证明，拒绝在目标机激活");
    }
    if (params.cutoverReceipt.migrationId !== params.migrationId || params.cutoverReceipt.homeHostId !== params.localHostId) {
      throw new Error("缺少权威所有权切换证明，拒绝在目标机激活");
    }

    const pre = await this.ledgerSnapshot();
    const existing = pre.data.bots.find((b) => b.id === params.bundle.bot.id);
    if (existing && existing.homeHostId === params.localHostId && (existing.ownerEpoch ?? 0) >= params.cutoverReceipt.ownerEpoch) {
      return { seq: pre.seq };
    }

    // Publish verified images & workspace files atomically before committing ledger.
    mkdirSync(join(this.options.dataDir, "chat-images"), { recursive: true, mode: 0o700 });
    for (const [imgId, meta] of Object.entries(params.bundle.imageChecksums)) {
      const stagedFile = join(params.stagedDir, "images", imgId.replace(/[^a-zA-Z0-9._-]/g, "_"));
      const bytes = readFileSync(stagedFile);
      if (bytes.length !== meta.bytes || sha256Buffer(bytes) !== meta.sha256) {
        throw new Error(`目标激活前图片完整性校验失败：${imgId}`);
      }
      atomicWriteBytes(chatImagePath(this.options.dataDir, imgId), bytes, 0o600);
    }

    const newWorkspace = this.workspaceOf(params.bundle.bot.id);
    mkdirSync(newWorkspace, { recursive: true, mode: 0o700 });
    for (const [relPath, meta] of Object.entries(params.bundle.workspaceChecksums)) {
      const stagedWs = join(params.stagedDir, "workspace", relPath);
      const bytes = readFileSync(stagedWs);
      if (bytes.length !== meta.bytes || sha256Buffer(bytes) !== meta.sha256) {
        throw new Error(`目标激活前工作区文件校验失败：${relPath}`);
      }
      atomicWriteBytes(join(newWorkspace, relPath), bytes, 0o600);
    }

    const seq = await this.mutate(async (l, tx) => {
      const already = l.data.bots.find((b) => b.id === params.bundle.bot.id);
      if (already && already.homeHostId === params.localHostId && (already.ownerEpoch ?? 0) >= params.cutoverReceipt.ownerEpoch) {
        return l.seq;
      }

      const oldWs = params.bundle.bot.workspace;
      const matchedModelConfigId =
        l.data.modelConfigs.find(
          (c) => c.provider === params.bundle.modelHint.provider && c.model === params.bundle.modelHint.model,
        )?.id ?? l.data.defaultModelConfigId;

      for (const page of params.bundle.archivedPages) {
        const chunkDoc = await tx.doc(
          MessageArchivePageDoc,
          this.root.id,
          messageArchiveKey(params.bundle.thread.id, page.chunkIndex),
          null,
        );
        chunkDoc.messages = copy(page.messages);
        this.rememberChunkHints(params.bundle.thread.id, page.chunkIndex, page.messages);
      }

      const clonedFront = await this.cloneEntriesIntoNewConversation(
        tx,
        params.bundle.conversations.foreground.entries,
        oldWs,
        newWorkspace,
      );
      const workerConvMap = new Map<string, string>();
      for (const [oldCid, wData] of Object.entries(params.bundle.conversations.workers)) {
        const clonedWorker = await this.cloneEntriesIntoNewConversation(tx, wData.entries, oldWs, newWorkspace);
        workerConvMap.set(oldCid, String(clonedWorker.newCid));
      }

      const importedBot: Bot = {
        ...copy(params.bundle.bot),
        workspace: newWorkspace,
        modelConfigId: matchedModelConfigId,
        folders: [],
        detachedFolders: [...(params.bundle.bot.detachedFolders ?? []), ...params.bundle.bot.folders],
        homeHostId: params.localHostId,
        ownerEpoch: params.cutoverReceipt.ownerEpoch,
        placement: "active",
        migratable: true,
        ownershipStatus: "active",
      };
      const importedThread = { ...copy(params.bundle.thread), conversationId: String(clonedFront.newCid) };
      const importedWorks = params.bundle.works.map((w) => ({
        ...copy(w),
        cwd: rewriteWorkspacePrefix(w.cwd, oldWs, newWorkspace),
        scope: rewriteWorkspacePrefix(w.scope, oldWs, newWorkspace),
      }));
      const importedAssignments = params.bundle.assignments.map((a) => {
        const next = copy(a);
        next.brief.cwd = rewriteWorkspacePrefix(next.brief.cwd, oldWs, newWorkspace);
        next.brief.scope = rewriteWorkspacePrefix(next.brief.scope, oldWs, newWorkspace);
        if (next.brief.dispatch) {
          if ("scope" in next.brief.dispatch && next.brief.dispatch.scope !== undefined) {
            next.brief.dispatch.scope = rewriteWorkspacePrefix(next.brief.dispatch.scope, oldWs, newWorkspace);
          }
          if ("artifacts" in next.brief.dispatch && next.brief.dispatch.artifacts) {
            next.brief.dispatch.artifacts = next.brief.dispatch.artifacts.map((art) => ({
              ...art,
              ...(art.path ? { path: rewriteWorkspacePrefix(art.path, oldWs, newWorkspace) } : {}),
            }));
          }
        }
        next.brief.modelConfigId = matchedModelConfigId;
        delete next.taskId;
        if (next.assignee === "self" && next.sessionRef?.conversationId) {
          next.sessionRef.conversationId = workerConvMap.get(next.sessionRef.conversationId) ?? next.sessionRef.conversationId;
        }
        return next;
      });
      const importedArtifacts = params.bundle.artifacts.map((art) => ({
        ...copy(art),
        ...(art.path ? { path: rewriteWorkspacePrefix(art.path, oldWs, newWorkspace) } : {}),
      }));

      await configure(tx, clonedFront.newCid, {
        ...this.frontAgent(importedBot, l),
        maxTurns: l.data.settings.foregroundMaxTurns,
      });

      if (already) {
        l.data.bots[l.data.bots.indexOf(already)] = importedBot;
        const existingThreadIdx = l.data.threads.findIndex((t) => t.id === importedThread.id);
        if (existingThreadIdx >= 0) l.data.threads[existingThreadIdx] = importedThread;
        else l.data.threads.push(importedThread);
      } else {
        l.data.bots.push(importedBot);
        l.data.threads.push(importedThread);
      }
      l.data.messages = l.data.messages
        .filter((m) => m.threadId !== importedThread.id)
        .concat(copy(params.bundle.liveMessages));
      const existingWorkIds = new Set(importedWorks.map((w) => w.id));
      l.data.works = l.data.works.filter((w) => !existingWorkIds.has(w.id)).concat(importedWorks);
      const existingAssignmentIds = new Set(importedAssignments.map((a) => a.id));
      l.data.assignments = l.data.assignments.filter((a) => !existingAssignmentIds.has(a.id)).concat(importedAssignments);
      const existingArtifactIds = new Set(importedArtifacts.map((a) => a.id));
      l.data.artifacts = l.data.artifacts.filter((a) => !existingArtifactIds.has(a.id)).concat(importedArtifacts);
      l.data.attentions = l.data.attentions.filter((a) => a.botId !== importedBot.id).concat(copy(params.bundle.attentions));
      l.data.rules = l.data.rules.filter((r) => r.botId !== importedBot.id).concat(copy(params.bundle.rules));
      l.data.routines = l.data.routines.filter((r) => r.botId !== importedBot.id).concat(normalizeRoutines(params.bundle.routines));
      l.data.memories = l.data.memories.filter((m) => m.botId !== importedBot.id).concat(copy(params.bundle.memories));
      l.reports.push(...copy(params.bundle.reports.filter((r) => !l.reports.some((er) => er.id === r.id))));
      l.approvals.push(...copy(params.bundle.approvals.filter((a) => !l.approvals.some((ea) => ea.id === a.id))));
      if (params.bundle.archiveMeta) {
        l.messageArchives = { ...(l.messageArchives ?? {}), [importedThread.id]: copy(params.bundle.archiveMeta) };
      }
      if (clonedFront.lastEntryId !== undefined) {
        l.projectedEntries[importedThread.id] = String(clonedFront.lastEntryId);
      }
      updateMcpBotAccess(l, importedBot.id, true);
      l.knownRemoteBotIds = (l.knownRemoteBotIds ?? []).filter((id) => id !== importedBot.id);
      l.localBootstrapped = true;
      this.syncThreadHistorySummary(l);
      changed(l);
      return l.seq;
    });
    return { seq };
  }
  async archiveAndEvictBot(params: {
    botId: string;
    migrationId: string;
    targetHostId: string;
    targetEpoch: number;
  }): Promise<{ seq: number }> {
    const pre = await this.ledgerSnapshot();
    const targetBot = pre.data.bots.find((b) => b.id === params.botId);
    if (!targetBot) return { seq: pre.seq };

    const archivedMsgs: Message[] = [];
    const archiveMetaPre = pre.messageArchives?.[targetBot.threadId];
    for (let i = 0; i < (archiveMetaPre?.chunkCount ?? 0); i += 1) {
      const page = await this.harness.snapshot(
        MessageArchivePageDoc,
        this.root.id,
        messageArchiveKey(targetBot.threadId, i),
        ctx,
      );
      if (page) archivedMsgs.push(...page.messages);
    }
    const evictedImageIds = collectBotImageIds([
      ...archivedMsgs,
      ...pre.data.messages.filter((m) => m.threadId === targetBot.threadId),
    ]);

    const archiveRoot = join(
      this.options.dataDir,
      "archive",
      "migrations",
      params.migrationId,
      params.botId.replace(/[^a-zA-Z0-9_-]/g, "_"),
    );
    mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
    atomicWriteBytes(
      join(archiveRoot, "manifest.json"),
      Buffer.from(
        JSON.stringify(
          {
            botId: targetBot.id,
            botName: targetBot.name,
            migrationId: params.migrationId,
            targetHostId: params.targetHostId,
            targetEpoch: params.targetEpoch,
            archivedAt: Date.now(),
            messageCount: archivedMsgs.length + pre.data.messages.filter((m) => m.threadId === targetBot.threadId).length,
          },
          null,
          2,
        ),
        "utf8",
      ),
      0o600,
    );

    const { seq, survivingBots, survivingMessages, survivingArchiveMetas } = await this.mutate(async (l, tx) => {
      const bot = l.data.bots.find((b) => b.id === params.botId);
      if (!bot) {
        return {
          seq: l.seq,
          survivingBots: copy(l.data.bots),
          survivingMessages: copy(l.data.messages),
          survivingArchiveMetas: [] as { threadId: string; chunkCount: number }[],
        };
      }

      const works = l.data.works.filter((w) => w.ownerBotId === bot.id || w.threadId === bot.threadId);
      const workIds = new Set(works.map((w) => w.id));
      const assignmentIds = new Set(l.data.assignments.filter((a) => workIds.has(a.workId)).map((a) => a.id));

      const archives = l.messageArchives;
      const meta = archives?.[bot.threadId];
      if (meta && archives) {
        for (let i = 0; i < meta.chunkCount; i += 1) {
          await tx.retireDoc(MessageArchivePageDoc, this.root.id, messageArchiveKey(bot.threadId, i));
        }
        delete archives[bot.threadId];
      }
      if (l.data.threadHistory) delete l.data.threadHistory[bot.threadId];
      for (const [id, hint] of this.messageChunkHint) {
        if (hint.threadId === bot.threadId) this.messageChunkHint.delete(id);
      }

      l.data.bots = l.data.bots.filter((b) => b.id !== bot.id);
      // Do NOT strip bot.id from surviving supervisors' memberBotIds: it remains usable cross-host!
      l.knownRemoteBotIds = [...new Set([...(l.knownRemoteBotIds ?? []), bot.id])];
      updateMcpBotAccess(l, bot.id, false);
      l.data.threads = l.data.threads.filter((t) => t.id !== bot.threadId);
      l.data.messages = l.data.messages.filter((m) => m.threadId !== bot.threadId);
      l.data.works = l.data.works.filter((w) => !workIds.has(w.id));
      l.data.assignments = l.data.assignments.filter((a) => !assignmentIds.has(a.id));
      l.data.artifacts = l.data.artifacts.filter((a) => !workIds.has(a.workId));
      l.data.attentions = l.data.attentions.filter((a) => a.botId !== bot.id && a.threadId !== bot.threadId);
      l.data.rules = l.data.rules.filter((r) => r.botId !== bot.id);
      l.data.routines = l.data.routines.filter((r) => r.botId !== bot.id);
      l.data.memories = l.data.memories.filter((m) => m.botId !== bot.id);
      l.reports = l.reports.filter((r) => !assignmentIds.has(r.assignmentId));
      l.approvals = l.approvals.filter((a) => !workIds.has(a.workId));
      l.inbox = l.inbox.filter((i) => i.threadId !== bot.threadId);
      l.effects = l.effects.filter((e) => !assignmentIds.has(e.assignmentId));
      delete l.projectedEntries[bot.threadId];
      delete l.data.typing[bot.threadId];
      if (l.data.chatActivity) delete l.data.chatActivity[bot.threadId];
      if (l.data.chatTools) delete l.data.chatTools[bot.threadId];
      delete l.data.errors[bot.threadId];
      if (l.activeSources) delete l.activeSources[bot.threadId];
      l.localBootstrapped = true;
      this.syncThreadHistorySummary(l);
      changed(l);
      const survivingArchiveMetas = l.data.bots
        .map((b) => ({ threadId: b.threadId, chunkCount: l.messageArchives?.[b.threadId]?.chunkCount ?? 0 }))
        .filter((x) => x.chunkCount > 0);
      return {
        seq: l.seq,
        survivingBots: copy(l.data.bots),
        survivingMessages: copy(l.data.messages),
        survivingArchiveMetas,
      };
    });

    const survivingArchivedMsgs: Message[] = [];
    for (const meta of survivingArchiveMetas) {
      for (let i = 0; i < meta.chunkCount; i += 1) {
        const page = await this.harness.snapshot(
          MessageArchivePageDoc,
          this.root.id,
          messageArchiveKey(meta.threadId, i),
          ctx,
        );
        if (page) survivingArchivedMsgs.push(...page.messages);
      }
    }

    if (existsSync(targetBot.workspace)) {
      renameSync(targetBot.workspace, join(archiveRoot, "workspace"));
    }
    archiveUnreferencedImages({
      dataDir: this.options.dataDir,
      evictedImageIds,
      survivingBots,
      survivingMessages: [...survivingArchivedMsgs, ...survivingMessages],
      archiveDir: join(archiveRoot, "chat-images"),
    });
    return { seq };
  }
  async promoteLocalBot(params: {
    oldBotId: string;
    newBotId: string;
    localHostId: string;
    migratable: boolean;
    ownerEpoch: number;
  }): Promise<{ newBot: Bot; seq: number }> {
    const exported = await this.exportBotBundle({
      migrationId: `promote:${params.oldBotId}:${params.newBotId}`,
      botId: params.oldBotId,
      fromHostId: params.localHostId,
      toHostId: params.localHostId,
      expectedEpoch: 0,
      targetEpoch: params.ownerEpoch,
    });
    const oldBot = exported.bundle.bot;
    const oldThreadId = oldBot.threadId;
    const newThreadId = `dm:${params.newBotId}`;
    const newWorkspace = this.workspaceOf(params.newBotId);

    mkdirSync(newWorkspace, { recursive: true, mode: 0o700 });
    for (const rel of Object.keys(exported.bundle.workspaceChecksums)) {
      const dst = join(newWorkspace, rel);
      mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
      copyFileSync(join(oldBot.workspace, rel), dst);
    }

    const { newBot, seq } = await this.mutateState(async (l, tx) => {
      for (const page of exported.bundle.archivedPages) {
        const chunkDoc = await tx.doc(
          MessageArchivePageDoc,
          this.root.id,
          messageArchiveKey(newThreadId, page.chunkIndex),
          null,
        );
        chunkDoc.messages = page.messages.map((m) => ({ ...copy(m), threadId: newThreadId }));
        this.rememberChunkHints(newThreadId, page.chunkIndex, chunkDoc.messages);
      }

      const clonedFront = await this.cloneEntriesIntoNewConversation(
        tx,
        exported.bundle.conversations.foreground.entries,
        oldBot.workspace,
        newWorkspace,
      );
      const workerConvMap = new Map<string, string>();
      for (const [oldCid, wData] of Object.entries(exported.bundle.conversations.workers)) {
        const clonedWorker = await this.cloneEntriesIntoNewConversation(tx, wData.entries, oldBot.workspace, newWorkspace);
        workerConvMap.set(oldCid, String(clonedWorker.newCid));
      }

      const promotedBot: Bot = {
        ...copy(oldBot),
        id: params.newBotId,
        threadId: newThreadId,
        workspace: newWorkspace,
        homeHostId: params.localHostId,
        ownerEpoch: params.ownerEpoch,
        placement: "active",
        migratable: params.migratable,
        ownershipStatus: "active",
      };

      const oldWorkIds = new Set(exported.bundle.works.map((w) => w.id));
      const oldAssignmentIds = new Set(exported.bundle.assignments.map((a) => a.id));

      for (let i = 0; i < (exported.bundle.archiveMeta?.chunkCount ?? 0); i += 1) {
        await tx.retireDoc(MessageArchivePageDoc, this.root.id, messageArchiveKey(oldThreadId, i));
      }
      if (l.messageArchives) {
        delete l.messageArchives[oldThreadId];
        if (exported.bundle.archiveMeta) {
          l.messageArchives[newThreadId] = copy(exported.bundle.archiveMeta);
        }
      }

      for (const b of l.data.bots) {
        if (b.memberBotIds?.includes(oldBot.id)) {
          b.memberBotIds = b.memberBotIds.map((id) => (id === oldBot.id ? params.newBotId : id));
        }
      }
      replaceBotInTeams(l.data.teams, oldBot.id, params.newBotId);
      if (l.activeRelays) delete l.activeRelays[oldThreadId];

      l.data.bots = l.data.bots.filter((b) => b.id !== oldBot.id).concat(promotedBot);
      l.data.threads = l.data.threads.filter((t) => t.id !== oldThreadId).concat({
        id: newThreadId,
        kind: "dm",
        members: [
          { kind: "person", id: "me" },
          { kind: "bot", id: params.newBotId },
        ],
        conversationId: String(clonedFront.newCid),
      });
      l.data.messages = l.data.messages
        .filter((m) => m.threadId !== oldThreadId)
        .concat(
          exported.bundle.liveMessages.map((m) => ({
            ...copy(m),
            threadId: newThreadId,
            ...(m.author.kind === "bot" && m.author.id === oldBot.id ? { author: { kind: "bot", id: params.newBotId } } : {}),
          })),
        );
      l.data.works = l.data.works
        .filter((w) => !oldWorkIds.has(w.id))
        .concat(
          exported.bundle.works.map((w) => ({
            ...copy(w),
            ownerBotId: params.newBotId,
            threadId: newThreadId,
            cwd: rewriteWorkspacePrefix(w.cwd, oldBot.workspace, newWorkspace),
            scope: rewriteWorkspacePrefix(w.scope, oldBot.workspace, newWorkspace),
          })),
        );
      l.data.assignments = l.data.assignments
        .filter((a) => !oldAssignmentIds.has(a.id))
        .concat(
          exported.bundle.assignments.map((a) => {
            const next = copy(a);
            next.brief.botId = params.newBotId;
            next.brief.threadId = newThreadId;
            next.brief.cwd = rewriteWorkspacePrefix(next.brief.cwd, oldBot.workspace, newWorkspace);
            next.brief.scope = rewriteWorkspacePrefix(next.brief.scope, oldBot.workspace, newWorkspace);
            if (next.brief.dispatch) {
              if ("scope" in next.brief.dispatch && next.brief.dispatch.scope !== undefined) {
                next.brief.dispatch.scope = rewriteWorkspacePrefix(next.brief.dispatch.scope, oldBot.workspace, newWorkspace);
              }
              if ("artifacts" in next.brief.dispatch && next.brief.dispatch.artifacts) {
                next.brief.dispatch.artifacts = next.brief.dispatch.artifacts.map((art) => ({
                  ...art,
                  ...(art.path ? { path: rewriteWorkspacePrefix(art.path, oldBot.workspace, newWorkspace) } : {}),
                }));
              }
            }
            delete next.taskId;
            if (next.assignee === "self" && next.sessionRef?.conversationId) {
              next.sessionRef.conversationId = workerConvMap.get(next.sessionRef.conversationId) ?? next.sessionRef.conversationId;
            }
            return next;
          }),
        );
      l.data.attentions = l.data.attentions
        .filter((a) => a.botId !== oldBot.id)
        .concat(exported.bundle.attentions.map((a) => ({ ...copy(a), botId: params.newBotId, threadId: newThreadId })));
      l.data.rules = l.data.rules
        .filter((r) => r.botId !== oldBot.id)
        .concat(exported.bundle.rules.map((r) => ({ ...copy(r), botId: params.newBotId })));
      l.data.routines = l.data.routines
        .filter((r) => r.botId !== oldBot.id)
        .concat(exported.bundle.routines.map((r) => ({ ...normalizeRoutine(r), botId: params.newBotId })));
      l.data.memories = l.data.memories
        .filter((m) => m.botId !== oldBot.id)
        .concat(exported.bundle.memories.map((m) => ({ ...copy(m), botId: params.newBotId })));

      if (clonedFront.lastEntryId !== undefined) {
        l.projectedEntries[newThreadId] = String(clonedFront.lastEntryId);
      }
      delete l.projectedEntries[oldThreadId];
      delete l.data.typing[oldThreadId];
      if (l.data.chatActivity) delete l.data.chatActivity[oldThreadId];
      if (l.data.chatTools) delete l.data.chatTools[oldThreadId];
      delete l.data.errors[oldThreadId];
      updateMcpBotAccess(l, oldBot.id, false);
      updateMcpBotAccess(l, params.newBotId, true);
      await configure(tx, clonedFront.newCid, {
        ...this.frontAgent(promotedBot, l),
        maxTurns: l.data.settings.foregroundMaxTurns,
      });
      l.localBootstrapped = true;
      this.syncThreadHistorySummary(l);
      changed(l);
      return { newBot: copy(promotedBot), seq: l.seq };
    });

    const archivePromoted = join(
      this.options.dataDir,
      "archive",
      "promoted",
      `${oldBot.id.replace(/[^a-zA-Z0-9_-]/g, "_")}-${Date.now()}`,
    );
    mkdirSync(archivePromoted, { recursive: true, mode: 0o700 });
    if (existsSync(oldBot.workspace)) {
      renameSync(oldBot.workspace, join(archivePromoted, "workspace"));
    }
    return { newBot, seq };
  }
  private async recoverSelfCancellations() {
    const l = await this.ledgerSnapshot();
    const owners = new Map(l.data.assignments.flatMap(a => a.assignee === "self" && a.sessionRef?.conversationId && !a.sessionRef.conversationId.startsWith("agy:")
      ? [[Number(a.sessionRef.conversationId), a] as const] : []));
    const { tasks, submissions } = await this.harness.inspect(ctx);
    const needsRecovery = new Set([...tasks.map(t => Number(t.record.conversationId)), ...submissions.map(s => Number(s.conversationId))]
      .filter(id => owners.get(id)?.outcome === "cancelled"));
    if (!needsRecovery.size) return;
    // Old ledgers could have acknowledged the tracker without aborting the runner.
    // Mark the actual tasks and withdraw queued input while the scheduler is still paused.
    for (const s of submissions)
      if (s.status === "queued" && needsRecovery.has(s.conversationId))
        await this.harness.abortSubmission(s.id, ctx, s.conversationId);
    for (const { record } of tasks)
      if (needsRecovery.has(record.conversationId))
        await this.harness.abortTask(record.id, ctx);
    await this.mutateState(async (l, tx) => {
      for (const id of needsRecovery) {
        const a = l.data.assignments.find(a => a.id === owners.get(id)!.id)!;
        const effect = await this.queueAssignmentCancellation(tx, l, a, `recover-cancel:${a.id}`, "恢复未确认的后台停止");
        await this.scheduleEffect(tx, effect);
        const work = l.data.works.find(w => w.id === a.workId && w.outcome === "cancelled");
        if (work) {
          work.progress = "正在停止后台执行…";
          touchWork(l, work.id);
        }
      }
    });
  }
  /** Applies the current executor settings to self's unfinished conversations; they take effect from the next request. */
  async configureWorkers(l: Ledger) {
    for (const a of l.data.assignments) {
      if (a.assignee !== "self" || a.state === "ended" || !a.sessionRef?.conversationId || a.sessionRef.conversationId.startsWith("agy:")) continue;
      const c = await this.harness.conversation(Number(a.sessionRef.conversationId) as ConversationId, ctx);
      await c?.configure(await this.workerAgent(a.brief, l.data.settings.executor), ctx);
    }
  }
  /**
   * self runs on its own provider alias, so the executor's context window, reasoning and image input never change
   * the Bot's chat model. Re-registered on every use: it follows the base provider's current endpoint and settings.
   */
  executorModel(brief: Brief, executor: ExecutorSettings) {
    const base = brief.modelConfigId && this.options.modelSettings ? this.options.modelSettings.providerId(brief.modelConfigId) : brief.provider;
    const provider = this.options.models.getProvider(base);
    if (!provider) return { provider: base, modelId: brief.model };
    const alias = `self:${base}`;
    const adjust = (m: Model<Api>): Model<Api> => {
      const window = executor.contextWindow || m.contextWindow || 128000;
      this.compactionOverrides.set(`${alias}/${m.id}`, compactionForWindow(window));
      const maxTokens =
        m.api === "anthropic-messages" && executor.thinkingLevel !== "off" && m.maxTokens <= 16384
          ? Math.max(m.maxTokens, Math.min(64000, Math.floor(window / 2)))
          : m.maxTokens;
      return {
        ...m,
        provider: alias,
        ...(executor.contextWindow ? { contextWindow: executor.contextWindow } : {}),
        maxTokens,
        // A configured model without catalog data says it cannot reason; a thinking level asks it to.
        reasoning: m.reasoning || executor.thinkingLevel !== "off",
        input: executor.images ? [...new Set([...m.input, "image" as const])] : m.input.filter((x) => x !== "image"),
      };
    };
    for (const m of provider.getModels()) adjust(m);
    const models = () => provider.getModels().map(adjust);
    this.options.models.setProvider({ ...provider, id: alias, getModels: models, getAllModels: models });
    return { provider: alias, modelId: brief.model };
  }
  async workerAgent(brief: Brief, executor: ExecutorSettings) {
    const effective: ExecutorSettings = brief.thinkingLevel !== undefined
      ? { ...executor, thinkingLevel: brief.thinkingLevel }
      : executor;
    return {
      model: this.executorModel(brief, effective),
      thinkingLevel: effective.thinkingLevel,
      instructions: `${WORKER_INSTRUCTIONS}${effective.projectInstructions ? await projectInstructions(this.options.dataDir, brief.cwd) : ""}`,
      cwd: brief.cwd,
      // No turn cap: self works until the goal is met; the Bot can stop the work.
      maxTurns: null,
      // Connector tools only through code mode; dispatch tools are never among them.
      extensions: [this.worker, this.codingTools, this.connectorTools, this.codemode],
    };
  }
  activeCliRequestId(conversationId: string): string | undefined {
    return this.agyRuntime.activeRequestId(conversationId);
  }
  isLocalAgentBot(bot: Pick<Bot, "agentConfig">): boolean {
    return Boolean(bot.agentConfig);
  }
  isAntigravityBot(bot: Pick<Bot, "agentConfig">): boolean {
    return bot.agentConfig?.agentId === "antigravity";
  }
  antigravityModelForBot(bot: Pick<Bot, "agentConfig">): string | undefined {
    return bot.agentConfig?.agentId === "antigravity" ? (bot.agentConfig.model?.trim() || "default") : undefined;
  }
  antigravityModelForBrief(brief: Readonly<Brief>): string | undefined {
    return brief.agentConfig?.agentId === "antigravity" ? (brief.agentConfig.model?.trim() || "default") : undefined;
  }
  private async reconcileAllBotsAgentsOnBoot(): Promise<void> {
    const snap = await this.ledgerSnapshot();
    const updates = new Map<string, string>();
    for (const b of snap.data.bots) {
      if (!this.isBotExecutableQuiet(b) || !this.isAntigravityBot(b)) continue;
      const nextInstructions = this.agentsFiles.reconcile(b.workspace, b.instructions, true);
      if (nextInstructions !== b.instructions) updates.set(b.id, nextInstructions);
    }
    if (!updates.size) return;
    await this.mutateState((l) => {
      let dirty = false;
      for (const b of l.data.bots) {
        const nextInstructions = updates.get(b.id);
        if (nextInstructions === undefined || nextInstructions === b.instructions) continue;
        b.instructions = nextInstructions;
        dirty = true;
      }
      if (dirty) changed(l);
    });
  }
  private async reconcileBotAgentsBeforeTurn(botId: string): Promise<void> {
    const snap = await this.ledgerSnapshot();
    const current = snap.data.bots.find(item => item.id === botId);
    if (!current || !this.isBotExecutableQuiet(current) || !this.isAntigravityBot(current)) return;
    const nextInstructions = this.agentsFiles.reconcile(current.workspace, current.instructions, true);
    if (nextInstructions === current.instructions) return;
    await this.mutateState((l) => {
      const b = l.data.bots.find(item => item.id === botId);
      if (!b || !this.isBotExecutableQuiet(b) || !this.isAntigravityBot(b)) return;
      if (nextInstructions !== b.instructions) {
        b.instructions = nextInstructions;
        changed(l);
      }
    });
  }
  private refreshAgentsFileWatchers(l: Readonly<Ledger>): void {
    const targets = l.data.bots
      .filter(b => this.isBotExecutableQuiet(b))
      .map(b => ({
        workspace: b.workspace,
        watch: this.isAntigravityBot(b),
      }));
    this.agentsFiles.syncWatchers(targets, (workspace, content) => {
      if (this.closing) return;
      void (async () => {
        const updatedBotId = await this.mutateState((draft) => {
          const targetBot = draft.data.bots.find(b => b.workspace === workspace);
          if (
            !targetBot ||
            !this.isBotExecutableQuiet(targetBot) ||
            !this.isAntigravityBot(targetBot) ||
            targetBot.instructions === content
          ) {
            return undefined;
          }
          targetBot.instructions = content;
          changed(draft);
          return targetBot.id;
        });
        if (!updatedBotId || this.closing) return;
      })().catch(() => {});
    });
  }
  private async warmBotIfAntigravity(botId: string): Promise<void> {
    if (this.closing) return;
    const l = await this.ledgerSnapshot();
    const b = l.data.bots.find(item => item.id === botId);
    if (!b || !this.isBotExecutableQuiet(b)) return;
    const modelId = this.antigravityModelForBot(b);
    if (modelId === undefined) return;
    const thread = l.data.threads.find(t => t.id === b.threadId);
    if (!thread) return;
    await this.reconcileBotAgentsBeforeTurn(b.id);
    this.agyRuntime.warmFront({
      botId: b.id,
      threadId: thread.id,
      conversationId: thread.conversationId,
      workspace: b.workspace,
      additionalDirectories: [
        ...new Set([this.sharedFolder(), ...b.folders, ...l.data.settings.connectedFolders]),
      ],
      modelId,
    });
  }
  private connectorBridgeTools(conversationId: string): BridgeToolDefinition[] {
    return [
      {
        name: "connector_list",
        description: "列出当前 Bot 可调用的外部连接器工具（含 T3 Code 查询工具、Herdr 工具及已授权的 MCP 服务工具）",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const l = await this.ledgerSnapshot();
          const shared: { connectorId: string; name: string; tools: { name: string; description: string }[] }[] = [];
          for (const connector of this.connectors) {
            if (!connector.tools) continue;
            const tools = await connector.tools().catch(() => []);
            const status = await connector.status().catch(() => undefined);
            if (!tools.length) continue;
            shared.push({
              connectorId: connector.id,
              name: status?.name ?? connector.id,
              tools: tools.map(t => ({ name: t.name, description: t.description })),
            });
          }
          const managed = await this.mcp.listAllowedCatalog(l, conversationId);
          return { text: JSON.stringify([...shared, ...managed]) };
        },
      },
      {
        name: "connector_call",
        description: "调用指定的外部连接器查询或操作工具（先用 connector_list 查看可用的 connectorId 与 tool 名）",
        inputSchema: {
          type: "object",
          properties: {
            connectorId: { type: "string", description: "连接器 ID，例如 t3code、herdr 或已授权的 MCP ID" },
            tool: { type: "string", description: "连接器内的原始工具名" },
            arguments: { type: "object", description: "传给该工具的参数对象" },
          },
          required: ["connectorId", "tool"],
        },
        execute: async (rawArgs) => {
          const connectorId = typeof rawArgs.connectorId === "string" ? rawArgs.connectorId.trim() : "";
          const toolName = typeof rawArgs.tool === "string" ? rawArgs.tool.trim() : "";
          const callArgs = isRecord(rawArgs.arguments) ? rawArgs.arguments : {};
          if (!connectorId || !toolName) throw new Error("connectorId 与 tool 不能为空");
          const shared = this.connectors.find(c => c.id === connectorId && c.callTool);
          if (shared?.callTool) {
            const val = await shared.callTool(toolName, callArgs, this.connectorShutdown.signal);
            return { text: typeof val === "string" ? val : JSON.stringify(val ?? null) };
          }
          const l = await this.ledgerSnapshot();
          const val = await this.mcp.callAllowedTool(
            l,
            conversationId,
            connectorId,
            toolName,
            callArgs,
            this.connectorShutdown.signal,
          );
          return { text: typeof val === "string" ? val : JSON.stringify(val ?? null) };
        },
      },
    ];
  }
  private createAgyHost(): AgyRuntimeHost {
    return {
      dataDir: this.options.dataDir,
      bridgeMcp: this.bridgeMcp,
      env: () => this.options.modelSettings?.runtimeEnv() ?? process.env,
      tmpFolder: () => this.tmpFolder(),
      workingContext: (conversationId) => this.workingContext(conversationId),
      findMessage: (messageId, threadId) => this.findMessage(messageId, threadId),
      frontToolsFor: (conversationId, getTaskId) => [
        ...this.frontBridge.map(factory => factory(conversationId, getTaskId, this.connectorShutdown.signal)),
        ...this.workingBridge.map(factory => factory(conversationId, getTaskId, this.connectorShutdown.signal)),
        ...this.connectorBridgeTools(conversationId),
      ],
      workerToolsFor: (conversationId, getTaskId) => [
        ...this.workerBridge.map(factory => factory(conversationId, getTaskId, this.connectorShutdown.signal)),
        ...this.connectorBridgeTools(conversationId),
      ],
      frontSystemContract: async (botId) => {
        const l = await this.ledgerSnapshot();
        const b = l.data.bots.find(item => item.id === botId);
        const name = b?.name ?? botId;
        const workspace = b?.workspace ?? "";
        const text = [
          "[DeepBot 对话层系统契约]",
          AGY_FRONT_INSTRUCTIONS,
          CHAT_FILE_INSTRUCTIONS,
          `你的名字是${name}。你的专属文件夹 workspace：${workspace}（目录内的 AGENTS.md 为你的人设与工作要求，由你自动加载）；公共文件夹：${this.sharedFolder()}。`,
          "工具调用约定：你仅通过已挂载的 deepbot MCP 服务与 DeepBot 前端交互（say、pass、react、bot_message、work_*、ask、question_answer、route_propose、memory_*、folder_*、routine_*、history_search、current_time、skill_read、read_file、list_files、web_read、connector_list、connector_call）。前台严禁直接修改业务项目文件或执行耗时命令，长任务必须调用 work_start(assignee: \"self\") 派给你的后台分身执行。面向用户用事项标题与例行名称，不要展示 workId、routineId、assignmentId、requestId 或内部工具编号。",
        ].join("\n");
        return { text, hash: fingerprint([text, b?.instructions ?? ""]) };
      },
      workerSystemContract: (brief) => [
        "[DeepBot 后台分身 self 系统契约]",
        WORKER_INSTRUCTIONS,
        `当前事项目录：${brief.cwd}。请使用你自身的文件读写和命令执行工具直接完成任务，并通过 deepbot MCP 服务调用 report_progress（更新事项进度）、report_question + pass_wait（遇阻向负责人提问并暂停等待）、record_artifact（登记真实生成的文件路径或文字产物），以及 connector_list / connector_call（调用外部连接器工具）。`,
        `权限边界：允许写文件=${brief.permissions.files}，允许联网浏览=${brief.permissions.browser}，发布前需确认=${brief.permissions.confirmPublish}，允许删除文件=${brief.permissions.deleteFiles}。`,
      ].join("\n"),
      getFrontSessionState: async (threadId, options) => {
        const l = await this.ledgerSnapshot();
        const saved = l.cliSessions?.[threadId];
        const handoffPacket = buildFrontHandoffPacket(l, threadId, options?.excludeMessageIds);
        const hasOpenAttentions = l.data.attentions.some(
          a => a.threadId === threadId && a.state === "open",
        );
        const pendingStopConfirmation = hasPendingStopConfirmation(l, threadId);
        return {
          ...(saved?.engine === "antigravity-cli"
            ? {
                sessionId: saved.sessionId,
                model: saved.model,
                turnCount: saved.turnCount,
                ...(saved.baseTokens !== undefined ? { baseTokens: saved.baseTokens } : {}),
                ...(saved.lastUsedTokens !== undefined ? { lastUsedTokens: saved.lastUsedTokens } : {}),
                ...(saved.estimatedChars !== undefined ? { estimatedChars: saved.estimatedChars } : {}),
                ...(saved.lastActiveAt !== undefined ? { lastActiveAt: saved.lastActiveAt } : {}),
                ...(saved.systemContractHash !== undefined ? { systemContractHash: saved.systemContractHash } : {}),
                ...(saved.stateHashes !== undefined ? { stateHashes: copy(saved.stateHashes) } : {}),
                ...(saved.lastBoardEmpty !== undefined ? { lastBoardEmpty: saved.lastBoardEmpty } : {}),
                ...(saved.rotationPending !== undefined ? { rotationPending: saved.rotationPending } : {}),
              }
            : {}),
          handoffPacket,
          hasOpenAttentions,
          pendingStopConfirmation,
        };
      },
      saveFrontSessionState: async (threadId, state) => {
        await this.mutateState((l) => {
          l.cliSessions ??= {};
          const next = {
            engine: "antigravity-cli" as const,
            sessionId: state.sessionId,
            model: state.model,
            turnCount: state.turnCount,
            ...(state.baseTokens !== undefined ? { baseTokens: state.baseTokens } : {}),
            ...(state.lastUsedTokens !== undefined ? { lastUsedTokens: state.lastUsedTokens } : {}),
            ...(state.estimatedChars !== undefined ? { estimatedChars: state.estimatedChars } : {}),
            ...(state.lastActiveAt !== undefined ? { lastActiveAt: state.lastActiveAt } : {}),
            ...(state.systemContractHash !== undefined ? { systemContractHash: state.systemContractHash } : {}),
            ...(state.stateHashes !== undefined ? { stateHashes: copy(state.stateHashes) } : {}),
            ...(state.lastBoardEmpty !== undefined ? { lastBoardEmpty: state.lastBoardEmpty } : {}),
            ...(state.rotationPending !== undefined ? { rotationPending: state.rotationPending } : {}),
          };
          const prev = l.cliSessions[threadId];
          if (prev && JSON.stringify(prev) === JSON.stringify(next)) {
            return;
          }
          l.cliSessions[threadId] = next;
        });
      },
      clearFrontSessionState: async (threadId) => {
        await this.mutateState((l) => {
          if (l.cliSessions && threadId in l.cliSessions) {
            delete l.cliSessions[threadId];
          }
        });
      },
      resolveBotAntigravityModel: async (botId) => {
        const l = await this.ledgerSnapshot();
        const bot = l.data.bots.find(item => item.id === botId);
        return bot ? this.antigravityModelForBot(bot) : undefined;
      },
      requestCatalogRefresh: (agentId) => {
        if (this.closing) return;
        void this.localAgents
          .refresh(agentId, this.connectorShutdown.signal)
          .then(async (res) => {
            if (this.closing) return;
            const refreshed = res.statuses.find(a => a.id === agentId);
            if (refreshed && !refreshed.catalogDegraded) {
              const concrete = refreshed.models.filter(id => id !== "default");
              if (concrete.length > 0) this.agyRuntime.onCatalogRefreshed(agentId, concrete);
            }
            const latest = await this.ledgerSnapshot();
            if (!this.closing) this.publish(latest);
          })
          .catch(() => {});
      },
      onUnavailableModelsChanged: (agentId, unavailable) => {
        const changedStatus = this.localAgents.setUnavailableModels(agentId, unavailable);
        if (changedStatus && !this.closing) {
          void this.ledgerSnapshot().then(latest => {
            if (!this.closing) this.publish(latest);
          }).catch(() => {});
        }
      },
      projectFrontLive: async (threadId, state) => {
        let deltaCandidateSeq: number | undefined;
        let commit:
          | {
              seq: number;
              coveredByDelta: boolean;
              delta: Extract<EventPayload, { type: "thread.delta" }>;
            }
          | undefined;
        const applyLive = (l: Ledger) => {
          const seqBefore = l.seq;
          const bot = l.data.bots.find(item => item.threadId === threadId);
          const hasMoreInbox = Boolean(
            !state.typing && bot && this.isBotExecutableQuiet(bot) && l.inbox.some(i => i.threadId === threadId),
          );
          const targetTyping = state.typing || hasMoreInbox;
          const targetActivity = state.typing ? state.activity : (hasMoreInbox ? "processing" : undefined);
          const targetTools = state.typing ? state.tools : undefined;
          let touched = false;
          if (Boolean(l.data.typing[threadId]) !== targetTyping) {
            l.data.typing[threadId] = targetTyping;
            touched = true;
          }
          l.data.chatActivity ??= {};
          if (l.data.chatActivity[threadId] !== targetActivity) {
            if (targetActivity) l.data.chatActivity[threadId] = targetActivity;
            else delete l.data.chatActivity[threadId];
            touched = true;
          }
          if (!sameTools(l.data.chatTools?.[threadId], targetTools)) {
            const toolsByThread = (l.data.chatTools ??= {});
            if (targetTools) toolsByThread[threadId] = copy(targetTools);
            else delete toolsByThread[threadId];
            touched = true;
          }
          if (!touched) return { result: undefined, touched: false };
          changed(l);
          const coveredByDelta = this.recordDeltaCommit(seqBefore, l.seq);
          if (coveredByDelta) deltaCandidateSeq = l.seq;
          const nextAct = l.data.chatActivity[threadId];
          const nextTools = l.data.chatTools?.[threadId];
          const nextErr = l.data.errors[threadId];
          return {
            touched: true,
            result: {
              seq: l.seq,
              coveredByDelta,
              delta: {
                type: "thread.delta" as const,
                threadId,
                messages: [],
                typing: Boolean(l.data.typing[threadId]),
                ...(nextAct ? { chatActivity: nextAct } : {}),
                ...(nextTools ? { chatTools: copy(nextTools) } : {}),
                ...(nextErr ? { error: nextErr } : {}),
              },
            },
          };
        };
        try {
          if (this.board) {
            let narrowHit = false;
            commit = await this.root.commit(async (tx) => {
              const fast = await this.board!.updateThreadRunState(tx, (l) => {
                narrowHit = true;
                return applyLive(l);
              });
              if (narrowHit) return fast;
              return this.board!.edit(tx, false, (l) => applyLive(l).result);
            }, ctx);
            this.board.commitCache();
          } else {
            commit = await this.updateLedger((l) => applyLive(l).result);
          }
        } catch (error) {
          if (deltaCandidateSeq !== undefined) this.deltaSeqs.delete(deltaCandidateSeq);
          throw error;
        }
        if (commit) {
          if (commit.coveredByDelta) {
            this.lastPublishedSeq = Math.max(this.lastPublishedSeq, commit.seq);
          }
          this.emitAgentEvent({ ...commit.delta, seq: commit.seq });
        }
      },
      commitFrontTurn: async (threadId, outcome) => {
        let fallbackReceiptText: string | undefined;
        const userTriggered =
          outcome.requestId.startsWith("batch:") || outcome.requestId.startsWith("attention:");
        if (!outcome.aborted && !outcome.error && !outcome.finalText && userTriggered) {
          const summaries = new Set<string>();
          const errors = new Set<string>();
          let delivered = false;
          let explicitReply = false;
          let lastLookup = "";
          let quietRequest = "";
          for (const call of outcome.calls) {
            if (call.isError) {
              const detail = Object.hasOwn(TURN_ACTIONS, call.name) && call.errorDetail
                ? call.errorDetail.split("\n", 1)[0]?.trim().slice(0, 240)
                : undefined;
              errors.add(`${TURN_ACTIONS[call.name] ?? TURN_LOOKUPS[call.name] ?? "工具调用"}失败${detail ? `：${detail}` : "，未能确认结果。"}`);
            } else if (call.name === "pass") {
              if (call.quietRequest) quietRequest = call.quietRequest;
            } else if (call.receipt === true) {
              delivered = true;
              if (call.name === "say" || call.name === "react" || call.name === "ask") {
                explicitReply = true;
                summaries.clear();
                errors.clear();
              }
            } else if (typeof call.receipt === "string") {
              if (!explicitReply) summaries.add(call.receipt);
            } else {
              lastLookup = TURN_LOOKUPS[call.name] ?? "本次操作";
            }
          }
          if (!delivered || summaries.size > 0 || errors.size > 0) {
            const lastSourceId = outcome.userMessageIds.at(-1);
            const sourceMsg = lastSourceId ? await this.findMessage(lastSourceId, threadId) : undefined;
            const silenced =
              sourceMsg?.author.kind === "person" && requestsSilence(sourceMsg.text, quietRequest);
            if (!silenced) {
              fallbackReceiptText =
                [...summaries, ...errors].join("\n") ||
                (lastLookup ? `${lastLookup}没有生成可向你确认的结果。` : "这次请求没有生成可向你确认的结果。");
            }
          }
        }

        const alreadySaidSame =
          !outcome.aborted &&
          Boolean(outcome.finalText) &&
          outcome.calls.some(
            c => !c.isError && c.name === "say" && String(c.args.text ?? "").trim() === outcome.finalText,
          );
        const replyBody = !outcome.aborted
          ? (!alreadySaidSame && outcome.finalText ? outcome.finalText : fallbackReceiptText)
          : undefined;
        const replyHostedImages = replyBody
          ? await this.prepareOutboundHostedImages({
              botId: outcome.botId,
              text: replyBody,
              userMessageIds: outcome.userMessageIds,
              bridgeCalls: outcome.calls,
              ...(outcome.producedPaths ? { extraProducedPaths: outcome.producedPaths } : {}),
              ...(outcome.outputTexts ? { extraOutputTexts: outcome.outputTexts } : {}),
            })
          : undefined;

        let deltaCandidateSeq: number | undefined;
        let commit:
          | {
              seq: number;
              coveredByDelta: boolean;
              delta: Extract<EventPayload, { type: "thread.delta" }>;
              hasMoreInbox: boolean;
            }
          | undefined;
        try {
          commit = await this.updateLedger(async (l, tx) => {
            const seqBefore = l.seq;
            const b = l.data.bots.find(item => item.id === outcome.botId);
            const addedMessages: Message[] = [];
            let touched = false;

            if (!outcome.aborted) {
              if (replyBody) {
                const reqKey = `agy-turn:${outcome.requestId}`;
                if (!l.requests[reqKey]) {
                  const msg = addMessage(l, {
                    threadId,
                    author: { kind: "bot", id: outcome.botId },
                    kind: "text",
                    text: replyBody,
                    requestId: reqKey,
                    ...(replyHostedImages ? { hostedImages: replyHostedImages } : {}),
                  });
                  l.requests[reqKey] = "done";
                  addedMessages.push(copy(msg));
                  touched = true;
                }
              }
              if (outcome.error) {
                if (l.data.errors[threadId] !== outcome.error) {
                  l.data.errors[threadId] = outcome.error;
                  touched = true;
                }
              } else if (l.data.errors[threadId] !== undefined) {
                delete l.data.errors[threadId];
                touched = true;
              }
            }

            const hasMoreInbox = Boolean(
              b && this.isBotExecutableQuiet(b) && l.inbox.some(i => i.threadId === threadId),
            );
            if (Boolean(l.data.typing[threadId]) !== hasMoreInbox) {
              l.data.typing[threadId] = hasMoreInbox;
              touched = true;
            }
            l.data.chatActivity ??= {};
            const nextActivity: ChatActivity | undefined = hasMoreInbox ? "processing" : undefined;
            if (l.data.chatActivity[threadId] !== nextActivity) {
              if (nextActivity) l.data.chatActivity[threadId] = nextActivity;
              else delete l.data.chatActivity[threadId];
              touched = true;
            }
            if (l.data.chatTools?.[threadId]) {
              delete l.data.chatTools[threadId];
              touched = true;
            }
            if (!touched) return undefined;
            changed(l);
            const threadHistory = addedMessages.length > 0
              ? await this.archiveOverflowForThread(tx, l, threadId)
              : undefined;
            const coveredByDelta = this.recordDeltaCommit(seqBefore, l.seq);
            if (coveredByDelta) deltaCandidateSeq = l.seq;
            const nextErr = l.data.errors[threadId];
            return {
              seq: l.seq,
              coveredByDelta,
              hasMoreInbox,
              delta: {
                type: "thread.delta" as const,
                threadId,
                messages: addedMessages,
                typing: Boolean(l.data.typing[threadId]),
                ...(nextActivity ? { chatActivity: nextActivity } : {}),
                ...(nextErr ? { error: nextErr } : {}),
                ...(threadHistory ? { threadHistory } : {}),
                ...(b?.lastReplyAt === undefined ? {} : { lastReplyAt: b.lastReplyAt }),
              },
            };
          });
        } catch (error) {
          if (deltaCandidateSeq !== undefined) this.deltaSeqs.delete(deltaCandidateSeq);
          throw error;
        }
        if (commit) {
          if (commit.coveredByDelta) {
            this.lastPublishedSeq = Math.max(this.lastPublishedSeq, commit.seq);
          }
          this.emitAgentEvent({ ...commit.delta, seq: commit.seq });
          if (commit.hasMoreInbox) this.wakePump();
        }
      },
      onAdvertisedModels: (models) => {
        const changedStatus = this.localAgents.observeLiveCatalog("antigravity", models);
        this.agyRuntime.onCatalogRefreshed("antigravity", models);
        if (changedStatus && !this.closing) {
          void this.ledgerSnapshot().then(latest => {
            if (!this.closing) this.publish(latest);
          }).catch(() => {});
        }
      },
      onFrontTurnIdle: () => {
        if (!this.closing) this.wakePump();
      },
      syncWorkerProgress: (assignmentId, progress) => this.syncWorkerProgress(assignmentId, progress),
      isWorkerWaiting: async (assignmentId, workId) => {
        const l = await this.ledgerSnapshot();
        const work = l.data.works.find(w => w.id === workId);
        const hasPendingSend = l.effects.some(e => e.assignmentId === assignmentId && e.kind === "send");
        return (
          work?.phase === "waiting" ||
          hasPendingSend ||
          l.data.attentions.some(x => x.assignmentId === assignmentId && x.state === "open")
        );
      },
      workerArtifacts: async (workId) => {
        const l = await this.ledgerSnapshot();
        return l.data.artifacts
          .filter(x => x.workId === workId)
          .map(x => ({
            ...(x.path ? { path: x.path } : {}),
            ...(x.hash ? { hash: x.hash } : {}),
            ...(x.url ? { url: x.url } : {}),
            ...(x.text ? { text: x.text } : {}),
          }));
      },
    };
  }
}
function compactionForWindow(window: number) {
  if (window <= 64_000) {
    return {
      reserveTokens: Math.max(4096, Math.floor(window * 0.15)),
      keepRecentTokens: Math.max(8000, Math.floor(window * 0.25)),
      backgroundTokens: Math.floor(window * 0.12),
    };
  }
  if (window < 256_000) {
    return {
      reserveTokens: 16384,
      keepRecentTokens: Math.max(20000, Math.floor(window * 0.25)),
      backgroundTokens: 32768,
    };
  }
  return {
    reserveTokens: Math.min(65536, Math.max(16384, Math.floor(window * 0.08))),
    keepRecentTokens: Math.min(200000, Math.max(32000, Math.floor(window * 0.2))),
    backgroundTokens: Math.min(65536, Math.max(32768, Math.floor(window * 0.08))),
  };
}
const THINKING_LEVELS: ExecutorSettings["thinkingLevel"][] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** AGENTS.md (or CLAUDE.md where there is none) and progressive SKILL.md index, from global & root down to `cwd`. */
async function projectInstructions(dataDir: string, cwd: string) {
  const rootDirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    rootDirs.unshift(dir);
    if (dirname(dir) === dir) break;
  }
  const instructionDirs = [...new Set([resolve(dataDir), ...rootDirs])];
  const parts: string[] = [];
  for (const dir of instructionDirs)
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const text = await readFile(join(dir, name), "utf8").catch(() => undefined);
      if (text === undefined) continue;
      parts.push(`## ${join(dir, name)}\n${text.slice(0, 64 * 1024)}`);
      break;
    }
  const skills = await discoverSkills(dataDir, rootDirs);
  const sections: string[] = [];
  if (parts.length) {
    sections.push(
      `# 项目说明\n全局及事项目录与上级目录里的说明，从外到内排列，越靠内越具体，冲突时以靠内的为准：\n\n${parts.join("\n\n")}`,
    );
  }
  if (skills.length) {
    sections.push(
      `# 可用技能（Skills）\n以下是全局与当前项目可用的技能索引。仅当派工任务与某项技能直接相关时，先用 \`read\` 读取对应 \`SKILL.md\` 获取完整规范与脚本说明，无关技能不要读取：\n\n${skills.map((s) => `- **${s.name}**（\`${s.path}\`）：${s.description}`).join("\n")}`,
    );
  }
  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}
async function discoverSkills(dataDir: string, rootDirs: string[]) {
  const skillRoots = [
    ...new Set([
      join(resolve(dataDir), "skills"),
      ...rootDirs.flatMap((dir) => [
        join(dir, ".agents", "skills"),
        join(dir, ".claude", "skills"),
        projectSkillDirectory(dir),
      ]),
    ]),
  ];
  const found = new Map<string, { name: string; path: string; description: string }>();
  for (const root of skillRoots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => undefined);
    if (!entries) continue;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const entryPath = join(root, entry.name);
      const isDir =
        entry.isDirectory() ||
        (entry.isSymbolicLink() &&
          (await stat(entryPath).catch(() => undefined))?.isDirectory() === true);
      if (!isDir) continue;
      const skillFile = join(entryPath, "SKILL.md");
      const meta = await readSkillMeta(skillFile, entry.name);
      if (!meta) continue;
      found.set(meta.name, { ...meta, path: skillFile });
    }
  }
  return [...found.values()].slice(0, 100);
}
async function readSkillMeta(filePath: string, fallbackName: string) {
  let fh;
  try {
    fh = await open(filePath, "r");
    const info = await fh.stat();
    if (!info.isFile() || info.size > SKILL_MD_MAX_BYTES) return undefined;
    const buf = await fh.readFile();
    if (buf.byteLength > SKILL_MD_MAX_BYTES) return undefined;
    const raw = decodeStrictUtf8(buf);
    if (raw === undefined) return undefined;
    return parseSkillMeta(raw, fallbackName);
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * Ledgers written before connectors: Bots had one `cwd` and `enabledExecutors`, works had no folder, and
 * assignments, session refs and rules named an `executorId`. The old `cwd` becomes the Bot's first folder.
 */
function migrateLedger(l: Ledger, workspaceOf: (botId: string) => string) {
  type Legacy = { executorId?: string };
  const data = l.data as Ledger["data"] & { executors?: unknown };
  delete data.executors;
  data.chatActivity = {};
  data.chatTools = {};
  const rename = (x: { assignee?: string } & Legacy) => {
    if (x.executorId === undefined) return;
    x.assignee ??= x.executorId;
    delete x.executorId;
  };
  data.settings.executor ??= defaultExecutor();
  if (!l.foregroundTurnDefaultUpgraded) {
    // Old ledgers stored the same 8 for the default and an explicit choice.
    if (data.settings.foregroundMaxTurns === 8 || data.settings.foregroundMaxTurns == null)
      data.settings.foregroundMaxTurns = DEFAULT_FOREGROUND_MAX_TURNS;
    l.foregroundTurnDefaultUpgraded = true;
  }
  for (const bot of data.bots) {
    const legacy = bot as Partial<Bot> & { cwd?: string; enabledExecutors?: string[] };
    bot.maxConcurrent ??= DEFAULT_BOT_MAX_CONCURRENT;
    legacy.folders ??= legacy.cwd ? [legacy.cwd] : [];
    legacy.workspace = workspaceOf(bot.id);
    delete legacy.cwd;
    delete legacy.enabledExecutors;
  }
  // Ledgers from before lastReplyAt: the newest live Bot message is the best local record.
  for (const bot of data.bots) {
    if (bot.lastReplyAt !== undefined) continue;
    let latest: number | undefined;
    for (const m of data.messages)
      if (m.threadId === bot.threadId && m.author.kind === "bot") latest = Math.max(latest ?? 0, m.createdAt);
    if (latest !== undefined) bot.lastReplyAt = latest;
  }
  migrateBotSupervisors(data.bots, new Set(l.knownRemoteBotIds ?? []));
  data.teams = migrateBotTeams(data.teams, data.bots, new Set(l.knownRemoteBotIds ?? []));
  for (const a of data.assignments) {
    rename(a);
    if (a.sessionRef) rename(a.sessionRef);
    a.brief.botName ??= data.bots.find((b) => b.id === a.brief.botId)?.name ?? "";
  }
  for (const r of data.rules) rename(r);
  for (const q of data.attentions) if (q.rule) rename(q.rule);
  data.routines = normalizeRoutines(data.routines);
  for (const w of data.works)
    w.cwd ??= data.assignments.find((a) => a.id === w.assignmentId)?.brief.cwd ?? workspaceOf(w.ownerBotId);
}
