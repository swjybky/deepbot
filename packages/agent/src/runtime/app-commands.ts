import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Tx } from "@earendil-works/pi-durable";
import { errorMessage } from "../wire-values.ts";
import {
  LOCAL_AGENT_IDS,
  isChatSend,
  type AgentMessage,
  type BloubExpressionId,
  type BloubMaterialId,
  type BloubShapeId,
  type BloubViewId,
  type BotOwnershipStatus,
  type BotPlacement,
  type ChatImage,
  type EventPayload,
  type HostMessage,
  type Memory,
  type RouteRule,
  type Routine,
  type Work,
} from "../protocol.ts";
import { isForegroundMaxTurns } from "../defaults.ts";
import { normalizeBotApprovalPolicy } from "../policy/approval-policy.ts";
import { messageLinkPath } from "./preview-source.ts";
import { openLocalMessageFile } from "./artifact-files.ts";
import { readChatImage, resolveChatImageFile, saveChatImages } from "./chat-images.ts";
import {
  normalizeBotAvatarExpression,
  normalizeBotAvatarImage,
  normalizeBotAvatarMaterial,
  normalizeBotAvatarStyle,
  normalizeBotAvatarView,
  normalizeBotShape,
} from "./bot-avatar.ts";
import { mapLegacyAvatarStyle } from "../bloub-avatar.ts";
import { saveChatFiles } from "./chat-files.ts";
import {
  MessageArchivePageDoc,
  addMessage,
  changed,
  copy,
  fingerprint,
  messageArchiveKey,
  queueInput,
  replyPreviewText,
  touchWork,
  uid,
  workMessageMeta,
  type Ledger,
} from "../work/ledger.ts";
import { writeLedgerChanges } from "../work/ledger-retention.ts";
import {
  buildWorkDoneWakeText,
  formatWorkAbortedNotice,
  isScheduleTrigger,
  isWorkDoneTrigger,
  workAbortedNoticeRequestId,
  workDoneOccurrenceId,
} from "../work/routine.ts";
import { applyBotSupervisor, removeBotFromSupervisorLists } from "../bot/supervisor.ts";
import { deleteBotTeam, removeBotFromTeams, upsertBotTeam } from "../bot/team.ts";
import {
  clearPendingConnectorDeletion,
  readPendingConnectorDeletion,
  readRemoteT3Settings,
  stageConnectorDeletion,
  writeRemoteT3Settings,
  type ConnectorDeletion,
} from "../connectors/config.ts";
import { updateMcpBotAccess } from "../connectors/managed-mcp.ts";
import { createConnectorTools } from "../connectors/mcp-tools.ts";
import { T3CodeConnector } from "../connectors/t3code.ts";
import type { Connector } from "../connectors/port.ts";
import { parseT3Link, redeemT3Code } from "../connectors/t3-pairing.ts";
import { HerdrConnector } from "../connectors/herdr.ts";
import { HerdrDispatch } from "../connectors/herdr-dispatch.ts";
import { remoteT3Candidate, remoteT3Connector, type RemoteT3Command } from "../connectors/t3-remote.ts";
import { isValidSkillId } from "./skills.ts";
import { ctx } from "./conversation-values.ts";
import { archivedWork, restoreAllWorks } from "./work-archive.ts";
import {
  assertGuestThread,
  guestCanReadAttachment,
  guestMayAnswer,
  ownerOnly,
  personAuthor,
  shareUnavailable,
  type GuestPrincipal,
} from "../multihost/share-access.ts";
import { THINKING_LEVELS } from "./app-setup.ts";
import type { DeepBotApp } from "./app.ts";

type LocalExecutorCommand = Extract<HostMessage, { type: "connector.local.connect" | "connector.t3.link" | "connector.t3.save" }>;

/** `problem` reports what failed while the listed executors still need their status refreshed. */
type LocalUpdate = { executors: Connector[]; problem?: string };

async function updateLocalExecutors(
  app: DeepBotApp,
  cmd: LocalExecutorCommand,
  digest: string,
  update: (signal: AbortSignal) => Promise<LocalUpdate>,
) {
  const previous = (await app.ledgerSnapshot()).requests[cmd.requestId];
  if (previous === digest) return;
  if (previous) throw new Error("requestId 已被其他内容使用");

  const { executors, problem } = await update(AbortSignal.any([app.connectorShutdown.signal, AbortSignal.timeout(30_000)]));
  const statuses = await Promise.all(executors.map(async connector => {
    const status = await connector.status();
    const tools = status.available ? await createConnectorTools(connector) : undefined;
    if (tools) app.connectorToolGroups.set(connector.id, tools);
    return status;
  }));
  app.installConnectorTools();
  await app.mutateState(l => {
    l.data.connectors = l.data.connectors.map(c => statuses.find(status => status.id === c.id) ?? c);
    if (!problem) l.requests[cmd.requestId] = digest;
    changed(l);
  });
  if (problem) throw new Error(problem);
}

/** Without an id, an executor that is not running is simply skipped; asking for that one by id reports it. */
async function connectLocalExecutors(app: DeepBotApp, connectorId: string | undefined, signal: AbortSignal): Promise<LocalUpdate> {
  const builtin = new Set((await app.ledgerSnapshot()).data.connectors.filter(c => c.builtin).map(c => c.id));
  const executors = app.connectors.filter(c => c.connectLocal && builtin.has(c.id) && (!connectorId || c.id === connectorId));
  if (connectorId && !executors.length) throw new Error("这个执行器不支持一键接入");
  const problems = (await Promise.all(executors.map(async connector => {
    const name = connector.name ?? connector.id;
    try {
      if (await connector.connectLocal!(signal) || !connectorId) return [];
      return [`没有检测到运行中的 ${name}，请先打开它再接入`];
    } catch (error) {
      return [connectorId ? errorMessage(error) : `${name}：${errorMessage(error)}`];
    }
  }))).flat();
  if (!connectorId) await app.refreshHerdrMachines();
  return { executors, ...(problems.length ? { problem: problems.join("；") } : {}) };
}

function localT3(app: DeepBotApp) {
  const connector = app.dispatchers.get("t3code");
  return connector instanceof T3CodeConnector ? connector : undefined;
}

async function linkT3(app: DeepBotApp, cmd: Extract<HostMessage, { type: "connector.t3.link" }>, digest: string) {
  const { endpoint, local, code } = parseT3Link(cmd.link);
  const connector = localT3(app);
  if (!local || !connector || !(await connector.serves(endpoint))) return configureRemoteT3(app, cmd, digest);
  await updateLocalExecutors(app, cmd, digest, async signal => {
    // The bare MCP address says nothing the running T3 Code does not already tell us.
    if (!code) return connectLocalExecutors(app, "t3code", signal);
    await connector.authorize(endpoint, await redeemT3Code(endpoint, code, signal), signal);
    return { executors: [connector] };
  });
}

async function saveT3(app: DeepBotApp, cmd: Extract<HostMessage, { type: "connector.t3.save" }>, digest: string) {
  const connector = localT3(app);
  if (cmd.connectorId !== connector?.id) return configureRemoteT3(app, cmd, digest);
  await updateLocalExecutors(app, cmd, digest, async () => {
    if (cmd.runtimeMode) connector.setRuntimeMode(cmd.runtimeMode);
    return { executors: [connector] };
  });
}

async function configureRemoteT3(
  app: DeepBotApp,
  cmd: RemoteT3Command & { requestId: string },
  digest: string,
) {
  const ledger = await app.ledgerSnapshot();
  const previous = ledger.requests[cmd.requestId];
  if (previous === digest) return;
  if (previous) throw new Error("requestId 已被其他内容使用");
  const dataDir = app.options.dataDir;
  const saved = readRemoteT3Settings(dataDir);
  const signal = AbortSignal.any([app.connectorShutdown.signal, AbortSignal.timeout(10_000)]);
  const config = await remoteT3Candidate(cmd, digest, saved, ledger.data.connectors, signal);
  const current = app.dispatchers.get(config.id);
  const candidate = remoteT3Connector(dataDir, config, current instanceof T3CodeConnector ? current : undefined);
  app.useBoardRecords(candidate);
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
  const retired = app.connectors.find(c => c.id === config.id);
  void retired?.close?.();
  app.connectors = [...app.connectors.filter(c => c !== retired), candidate];
  app.dispatchers.set(config.id, candidate);
  await app.mutateState(l => {
    const index = l.data.connectors.findIndex(c => c.id === status.id);
    if (index < 0) l.data.connectors.push(status);
    else l.data.connectors[index] = status;
    l.requests[cmd.requestId] = digest;
    changed(l);
  });
}

async function deleteConnector(
  app: DeepBotApp,
  cmd: Extract<HostMessage, { type: "connector.delete" }>,
  digest: string,
) {
  const l = await app.ledgerSnapshot();
  const previous = l.requests[cmd.requestId];
  if (previous === digest) return;
  if (previous) throw new Error("requestId 已被其他内容使用");

  const id = cmd.connectorId;
  const status = l.data.connectors.find(c => c.id === id && !!c.mcp === (cmd.kind === "mcp"));
  if (status?.builtin || ["self", "t3code", "acp:codex"].includes(id)) throw new Error("内置连接不能删除");
  if (!status) throw new Error("连接不存在");
  if (!status.removable) throw new Error("此连接由外部配置管理");
  const deletion: ConnectorDeletion = { id, kind: status.mcp ? "mcp" : status.remoteT3 ? "remoteT3" : "acp", requestId: cmd.requestId, digest };
  stageConnectorDeletion(app.options.dataDir, deletion);
  await completeConnectorDeletion(app, deletion);
}

export async function completeConnectorDeletion(
  app: DeepBotApp,
  { id, kind, requestId, digest }: ConnectorDeletion,
) {
  let closing: Promise<void> | undefined;
  if (kind === "mcp") app.mcp.remove(id);
  else {
    const connector = app.connectors.find(c => c.id === id);
    app.connectors = app.connectors.filter(c => c !== connector);
    app.dispatchers.delete(id);
    closing = connector?.close?.();
  }
  try {
    await app.mutateState(async (l, tx) => {
      if (l.requests[requestId] === digest) return;
      l.data.connectors = l.data.connectors.filter(c => c.id !== id || !!c.mcp !== (kind === "mcp"));
      if (kind === "mcp") l.mcpPolicies = l.mcpPolicies?.filter(p => p.id !== id) ?? [];
      else await removeExecutorBindings(app, l, tx, id);
      l.requests[requestId] ??= digest;
      changed(l);
    });
    clearPendingConnectorDeletion(app.options.dataDir);
  } finally {
    await closing;
  }
}

export async function removeExecutorBindings(app: DeepBotApp, l: Ledger, tx: Tx, id: string) {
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
    const linked = w.t3Project?.assignee === id || w.t3Model?.assignee === id || w.opencodeModel?.assignee === id;
    if (w.t3Project?.assignee === id) delete w.t3Project;
    if (w.t3Model?.assignee === id) delete w.t3Model;
    if (w.opencodeModel?.assignee === id) delete w.opencodeModel;
    if (w.state === "open" && (w.assignmentId ? activeIds.has(w.assignmentId) : workIds.has(w.id))) {
      w.state = "ended";
      w.phase = w.outcome = "cancelled";
      w.progress = `${reason}，DeepBot 已停止追踪`;
      workIds.add(w.id);
      touchWork(l, w.id);
      settleWorkTriggeredRoutines(app, l, w);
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
    const owner = await app.reportOwner(tx, l, input.id.slice(7));
    if (owner && assignmentIds.has(owner)) l.inbox.splice(i, 1);
  }
}

async function emitProjectQuery(
  app: DeepBotApp,
  event: Extract<EventPayload, { type: "connector.t3.project-list" | "error" }>,
) {
  if (app.closing) return;
  const seq = await app.sequence();
  app.emitAgentEvent({ ...event, seq });
  if (event.type === "connector.t3.project-list")
    app.emitAgentEvent({ type: "ack", requestId: event.requestId, seq });
}

async function sendMessageCommand(
  app: DeepBotApp,
  cmd: Extract<HostMessage, { type: "message.send" | "message.send-images" | "message.send-files" }>,
  digest: string,
  emit = (event: AgentMessage) => app.emitAgentEvent(event),
  guest?: GuestPrincipal,
) {
  if ((cmd.type === "message.send" && !cmd.text.trim()) || cmd.text.length > 100000) {
    throw new Error("消息不能为空或超过 100000 字符");
  }
  const pre = await app.ledgerSnapshot();
  if (guest) assertGuestThread(guest, cmd.botId, cmd.threadId);
  const existing = pre.requests[cmd.requestId];
  if (existing) {
    if (existing !== digest) throw new Error("requestId 已被其他内容使用");
    emit({ type: "ack", requestId: cmd.requestId, seq: pre.seq });
    return;
  }
  const preBot = pre.data.bots.find((b) => b.id === cmd.botId && b.threadId === cmd.threadId);
  if (!preBot) throw new Error("Bot 与会话不匹配");
  app.assertBotExecutable(preBot);
  const preReply = cmd.replyTo ? await app.findMessage(cmd.replyTo, cmd.threadId) : undefined;
  if (cmd.replyTo && !preReply) throw new Error("引用的消息不存在");
  if (guest && preReply && !guestCanReadAttachment(guest, preReply, pre.data.attentions)) throw ownerOnly();
  const preWorkId = cmd.workId ?? preReply?.workId;
  const archivedWorkId = preWorkId && !pre.data.works.some((w) => w.id === preWorkId) &&
    (await archivedWork(app, preWorkId))?.work.threadId === cmd.threadId ? preWorkId : undefined;
  if (preWorkId && preWorkId !== archivedWorkId && !pre.data.works.some((w) => w.id === preWorkId && w.threadId === cmd.threadId)) {
    throw new Error("事项不属于当前会话");
  }
  const images = cmd.type === "message.send-images" ? cmd.images : cmd.type === "message.send-files" ? cmd.images : undefined;
  let savedImages: ChatImage[] | undefined;
  if (images) {
    if (!app.isLocalAgentBot(preBot)) {
      const model = app.resolveModel(preBot, pre);
      if (app.options.modelSettings?.inputCapability(preBot.modelConfigId) === "unknown")
        throw new Error("无法识别当前 Bot 模型的图片能力。如模型支持，请在「设置 → 模型」将输入能力设为「文本和图片」后重试");
      if (!app.options.models.getModel(model.provider, model.modelId)?.input.includes("image"))
        throw new Error("当前 Bot 的模型不支持图片输入，请切换支持图片的模型后重试");
    }
    savedImages = await saveChatImages(app.options.dataDir, images, app.imageProcessor);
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
    commitResult = await app.root.commit(tx => app.editLedger(tx, async draft => {
      if (guest) assertGuestThread(guest, cmd.botId, cmd.threadId);
      if (draft.requests[cmd.requestId]) {
        if (draft.requests[cmd.requestId] !== digest) throw new Error("requestId 已被其他内容使用");
        return { kind: "noop" as const, seq: draft.seq };
      }
      const bot = draft.data.bots.find((b) => b.id === cmd.botId && b.threadId === cmd.threadId);
      if (!bot) throw new Error("Bot 与会话不匹配");
      app.assertBotExecutable(bot);
      const reply = cmd.replyTo
        ? (draft.data.messages.find((m) => m.id === cmd.replyTo && m.threadId === cmd.threadId) ?? preReply)
        : undefined;
      if (cmd.replyTo && !reply) throw new Error("引用的消息不存在");
      if (guest && reply && !guestCanReadAttachment(guest, reply, draft.data.attentions)) throw ownerOnly();
      const workId = cmd.workId ?? reply?.workId;
      if (workId && workId !== archivedWorkId && !draft.data.works.some((w) => w.id === workId && w.threadId === cmd.threadId)) {
        throw new Error("事项不属于当前会话");
      }
      if (images && !app.isLocalAgentBot(bot)) {
        const model = app.resolveModel(bot, draft);
        if (app.options.modelSettings?.inputCapability(bot.modelConfigId) === "unknown")
          throw new Error("无法识别当前 Bot 模型的图片能力。如模型支持，请在「设置 → 模型」将输入能力设为「文本和图片」后重试");
        if (!app.options.models.getModel(model.provider, model.modelId)?.input.includes("image"))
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
      const attention = reply?.attentionId
        ? opens.find((a) => a.id === reply.attentionId)
        : allOpens.length === 1 && opens.length === 1
          ? opens[0]
          : undefined;
      const messageText = cmd.text.trim();
      const explicit = /^(同意|批准|确认|拒绝|不同意|取消|yes|no)$/i.test(messageText);
      const answer = !savedImages && !files && attention && !attention.routineDeletion && !attention.herdrSpaceClose &&
        (explicit || attention.kind === "decision")
        ? attention
        : undefined;
      const messageWorkId = workId ?? answer?.workId;
      const replySummary = reply ? replyPreviewText(reply) : undefined;
      const author = personAuthor(guest);
      const ownerName = app.multihost.sharedOwnerName(bot.id);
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
        await app.answerAttention(next, tx, clonedAnswer, messageText, cmd, guest);
        delete next.data.errors[bot.threadId];
        next.requests[cmd.requestId] = digest;
        if (JSON.stringify(next) !== before) {
          await app.archiveOverflowMessages(tx, next);
          writeLedgerChanges(draft, before, JSON.stringify(next));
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
      if (queued && app.isBotExecutableQuiet(bot)) {
        draft.data.typing[cmd.threadId] = true;
        if (!draft.data.chatActivity) draft.data.chatActivity = {};
        if (!draft.data.chatActivity[cmd.threadId]) {
          draft.data.chatActivity[cmd.threadId] = "processing";
        }
      }
      delete draft.data.errors[bot.threadId];
      draft.requests[cmd.requestId] = digest;
      const threadHistory = await app.archiveOverflowForThread(tx, draft, cmd.threadId);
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
        ...(bot.unreadCount === undefined ? {} : { unreadCount: bot.unreadCount }),
      };
      const coveredByDelta = app.recordDeltaCommit(seqBefore, draft.seq);
      if (coveredByDelta) deltaCandidateSeq = draft.seq;
      return { kind: "delta" as const, seq: draft.seq, coveredByDelta, delta };
    }, false), ctx);
    app.board?.commitCache();
  } catch (error) {
    if (deltaCandidateSeq !== undefined) app.deltaSeqs.delete(deltaCandidateSeq);
    throw error;
  }
  if (commitResult.kind === "delta") {
    if (commitResult.coveredByDelta) {
      app.lastPublishedSeq = Math.max(app.lastPublishedSeq, commitResult.seq);
    }
    emit({ ...commitResult.delta, seq: commitResult.seq });
  }
  void app.warmBotIfAntigravity(cmd.botId).catch(() => {});
  emit({
    type: "ack",
    requestId: cmd.requestId,
    seq: commitResult.seq,
  });
}

export async function executeLocalCommand(
  app: DeepBotApp,
  cmd: HostMessage,
  captureOnly = false,
  guest?: GuestPrincipal,
): Promise<{ seq: number; events: EventPayload[] }> {
  const captured: EventPayload[] = [];
  const emit = (event: AgentMessage) => {
    if (captureOnly) captured.push(event);
    if (guest && (event.type === "ack" || event.type === "error")) return;
    app.emitAgentEvent(event);
  };
  // main.ts answers these from its own stdin. Here they can only come from another device or a guest.
  if (cmd.type.startsWith("update.")) throw new Error("更新只能在运行 DeepBot 的电脑上操作");
  if (cmd.type === "sync") {
    const l = await app.ledgerSnapshot();
    const exposedSeq = app.multihost.currentSeq(l.seq);
    if (cmd.afterSeq !== undefined && cmd.afterSeq === exposedSeq && app.lastPublishedSeq === l.seq) {
      emit({ type: "ack", requestId: cmd.requestId, seq: exposedSeq });
      return { seq: exposedSeq, events: captured };
    }
    app.publish(l);
    return { seq: exposedSeq, events: captured };
  }
  if (cmd.type === "message.history") {
    const result = await app.readThreadHistory(cmd.threadId, cmd.beforeMessageId, cmd.limit);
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
    await app.artifactCommand(cmd, emit);
    const seq = await app.sequence();
    return { seq, events: captured };
  }
  if (cmd.type === "work.open-herdr") {
    if (guest) throw ownerOnly();
    const l = await app.ledgerSnapshot();
    const work = l.data.works.find(item => item.id === cmd.workId);
    if (!work) throw new Error("找不到该事项");
    const bot = l.data.bots.find(item => item.id === work.ownerBotId);
    if (!bot || bot.hidden || (bot.homeHostId && bot.homeHostId !== app.multihost.hostId) ||
        (bot.placement && bot.placement !== "active") || bot.share?.role === "guest") {
      throw new Error("该事项所属会话不在本机，无法打开 Herdr");
    }
    const assignment = work.assignmentId
      ? l.data.assignments.find(item => item.id === work.assignmentId && item.workId === work.id)
      : undefined;
    const isHerdr = assignment
      ? assignment.assignee === "herdr" ||
        app.dispatchers.get(assignment.assignee) instanceof HerdrDispatch ||
        l.data.connectors.some(c => c.id === assignment.assignee && Boolean(c.herdr))
      : false;
    if (!assignment || !isHerdr) throw new Error("当前派工未使用 Herdr 执行器");
    const terminal = assignment.sessionRef?.conversationId;
    if (!terminal) {
      throw new Error(assignment.state === "pending" ? "派工仍在排队，尚未绑定 Herdr 终端" : "尚未绑定 Herdr 终端");
    }
    if (assignment.sessionRef?.assignee !== assignment.assignee) throw new Error("Herdr 终端信息与当前派工不一致");
    const herdr = app.connectors.find((c): c is HerdrConnector => c instanceof HerdrConnector);
    if (!herdr) throw new Error("当前未启用 Herdr 连接器");
    await app.openFile(cmd.requestId, fingerprint([cmd.type, work.id, assignment.id, terminal]), () => herdr.openTerminal(terminal));
    emit({ type: "ack", requestId: cmd.requestId, seq: l.seq });
    return { seq: l.seq, events: captured };
  }
  if (cmd.type === "connector.t3.projects") {
    void app.t3Projects(cmd.connectorId).then(
      projects => emitProjectQuery(app, { type: "connector.t3.project-list", requestId: cmd.requestId, projects }),
      error => emitProjectQuery(app, { type: "error", requestId: cmd.requestId, message: errorMessage(error) }),
    ).catch(() => { /* The ledger may already be closed during shutdown. */ });
    return { seq: await app.sequence(), events: captured };
  }
  if (cmd.type === "message.open-file" || cmd.type === "message.reveal-file") {
    if (guest) throw ownerOnly();
    const message = await app.findMessage(cmd.messageId);
    const l = await app.ledgerSnapshot();
    const bot = message && l.data.bots.find(item => item.threadId === message.threadId);
    if (!bot || !message) throw new Error("找不到消息所属的 Bot");
    if (bot.hidden || (bot.homeHostId && bot.homeHostId !== app.multihost.hostId) ||
        (bot.placement && bot.placement !== "active") || bot.share?.role === "guest")
      throw new Error("文件链接所属会话不可用");
    app.assertBotExecutable(bot);
    if (message.author.kind !== "bot" || message.author.id !== bot.id) throw new Error("不是该 Bot 的回复");
    if (!isAbsolute(cmd.path)) throw new Error("文件链接须使用绝对路径");
    const action = cmd.type === "message.reveal-file" ? "reveal" : "open";
    await app.openFile(cmd.requestId, fingerprint([cmd.type, cmd.messageId, cmd.path]), () => {
      const path = messageLinkPath(message.text, createHash("sha256").update(cmd.path).digest("hex"));
      return openLocalMessageFile(path, app.options.openArtifact, action);
    });
    emit({ type: "ack", requestId: cmd.requestId, seq: l.seq });
    return { seq: l.seq, events: captured };
  }
  if (cmd.type === "message.image") {
    const message = await app.findMessage(cmd.messageId);
    const image = message?.images?.find(i => i.id === cmd.imageId);
    if (!image) throw new Error("找不到该消息的图片");
    const loaded = cmd.delivery === "file"
      ? await resolveChatImageFile(app.options.dataDir, image).catch(() => {
          throw new Error("无法读取消息图片");
        })
      : await readChatImage(app.options.dataDir, image).then(
          ({ mimeType, data }) => `data:${mimeType};base64,${data}`,
          () => {
            throw new Error("无法读取消息图片");
          },
        );
    const seq = await app.sequence();
    emit({
      type: "message.image.loaded", requestId: cmd.requestId, seq,
      file: { kind: "image", image: loaded },
    });
    return { seq, events: captured };
  }
  if (cmd.type === "voice.config.save") {
    if (guest) throw ownerOnly();
    const seq = await app.sequence();
    try {
      app.voiceSettings.save(cmd.config);
      const latest = await app.ledgerSnapshot();
      app.publish(latest);
      emit({ type: "voice.result", requestId: cmd.requestId, ok: true, message: "语音识别配置已保存", seq: latest.seq });
      emit({ type: "ack", requestId: cmd.requestId, seq: latest.seq });
      return { seq: latest.seq, events: captured };
    } catch (error) {
      emit({
        type: "voice.result",
        requestId: cmd.requestId,
        ok: false,
        message: errorMessage(error, "保存语音识别配置失败"),
        seq,
      });
      emit({ type: "ack", requestId: cmd.requestId, seq });
      return { seq, events: captured };
    }
  }
  if (cmd.type === "voice.config.test" || cmd.type === "voice.transcribe") {
    if (guest) throw ownerOnly();
    const digest = fingerprint(cmd);
    let query = app.modelQueries.get(cmd.requestId);
    if (query && query.digest !== digest) throw new Error("requestId 已被其他内容使用");
    if (!query) {
      const controller = new AbortController();
      const signal = AbortSignal.any([app.connectorShutdown.signal, controller.signal, AbortSignal.timeout(35_000)]);
      const result: Promise<EventPayload> = (async () => {
        if (cmd.type === "voice.config.test") {
          const res = await app.voiceSettings.test(cmd.config, signal);
          return { type: "voice.result", requestId: cmd.requestId, ok: res.ok, message: res.message };
        }
        const res = await app.voiceSettings.transcribe(cmd.wavBase64, cmd.durationMs, signal);
        return {
          type: "voice.transcribed",
          requestId: cmd.requestId,
          ok: res.ok,
          ...(res.text !== undefined ? { text: res.text } : {}),
          ...(res.message !== undefined ? { message: res.message } : {}),
        };
      })();
      query = { digest, result, controller };
      app.modelQueries.set(cmd.requestId, query);
    }
    void query.result.then(async (event) => {
      app.modelQueries.delete(cmd.requestId);
      if (app.closing) return;
      const seq = await app.sequence();
      app.emitAgentEvent({ ...event, seq });
      app.emitAgentEvent({ type: "ack", requestId: cmd.requestId, seq });
    }).catch(() => {
      app.modelQueries.delete(cmd.requestId);
    });
    return { seq: await app.sequence(), events: captured };
  }
  if (cmd.type === "model.list" || cmd.type === "model.test") {
    const digest = fingerprint(cmd);
    const previous = (await app.ledgerSnapshot()).requests[cmd.requestId];
    if (previous && previous !== digest) throw new Error("requestId 已被其他内容使用");
    let query = app.modelQueries.get(cmd.requestId);
    if (query && query.digest !== digest) throw new Error("requestId 已被其他内容使用");
    if (!query) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cmd.type === "model.list" ? 15000 : 45000)]);
      const result: Promise<EventPayload> = (async () => {
        try {
          if (!app.options.modelSettings) throw new Error("模型管理不可用");
          const value = await app.options.modelSettings.inspect(cmd.type, cmd.config, cmd.apiKey, signal);
          return { type: "model.result", requestId: cmd.requestId, ...value };
        } catch (error) {
          return { type: "model.result", requestId: cmd.requestId, ok: false, message: errorMessage(error, "模型操作失败") };
        }
      })();
      query = { digest, result, controller };
      app.modelQueries.set(cmd.requestId, query);
    }
    // Network operations must leave the JSON-lines reader free for chat and other commands.
    void query.result.then(async (event) => {
      if (app.closing) return;
      const seq = await app.sequence();
      app.emitAgentEvent({ ...event, seq });
      app.emitAgentEvent({ type: "ack", requestId: cmd.requestId, seq });
    }).catch(() => { /* The ledger may already be closed during shutdown. */ });
    return { seq: await app.sequence(), events: captured };
  }
  if (cmd.type === "agent.refresh" || cmd.type === "agent.test") {
    const digest = fingerprint(cmd);
    const previous = (await app.ledgerSnapshot()).requests[cmd.requestId];
    if (previous && previous !== digest) throw new Error("requestId 已被其他内容使用");
    let query = app.modelQueries.get(cmd.requestId);
    if (query && query.digest !== digest) throw new Error("requestId 已被其他内容使用");
    if (!query) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cmd.type === "agent.refresh" ? 20000 : 45000)]);
      const result: Promise<EventPayload> = (async () => {
        try {
          if (cmd.type === "agent.refresh") {
            const res = await app.localAgents.refresh(cmd.agentId, signal);
            const refreshedTargets = cmd.agentId
              ? res.statuses.filter(a => a.id === cmd.agentId)
              : res.statuses;
            for (const refreshedAgent of refreshedTargets) {
              if (!refreshedAgent.catalogDegraded) {
                const concrete = refreshedAgent.models.filter(id => id !== "default");
                if (concrete.length > 0) app.agyRuntime.onCatalogRefreshed(refreshedAgent.id, concrete);
              }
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
          const res = await app.localAgents.test(cmd.agentId, cmd.model, signal);
          if (res.ok) {
            app.agyRuntime.onModelTestSucceeded(cmd.agentId, cmd.model?.trim() || "default");
            const concrete = (res.models ?? []).filter(id => id !== "default");
            if (concrete.length > 0) app.agyRuntime.onCatalogRefreshed(cmd.agentId, concrete);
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
      app.modelQueries.set(cmd.requestId, query);
    }
    void query.result.then(async (event) => {
      if (app.closing) return;
      const latest = await app.ledgerSnapshot();
      app.publish(latest);
      app.emitAgentEvent({ ...event, seq: latest.seq });
      app.emitAgentEvent({ type: "ack", requestId: cmd.requestId, seq: latest.seq });
    }).catch(() => { /* The ledger may already be closed during shutdown. */ });
    return { seq: await app.sequence(), events: captured };
  }
  const digest = fingerprint(cmd);
  if (app.modelQueries.has(cmd.requestId)) throw new Error("requestId 已被其他内容使用");
  if (cmd.type === "skill.refresh") {
    if (guest) throw ownerOnly();
    await app.skills.scan();
    const latest = await app.ledgerSnapshot();
    app.publish(latest);
    if (!captureOnly) emit({ type: "ack", requestId: cmd.requestId, seq: latest.seq });
    return { seq: latest.seq, events: captured };
  }
  if (cmd.type === "skill.import" || cmd.type === "skill.delete") {
    if (guest) throw ownerOnly();
    const runSerialized = async <T>(fn: () => Promise<T>): Promise<T> => {
      const next = app.skillOpQueue.then(fn, fn);
      app.skillOpQueue = next.then(() => undefined, () => undefined);
      return next;
    };
    const seq = await runSerialized(async () => {
      const pre = await app.ledgerSnapshot();
      if (pre.requests[cmd.requestId]) {
        if (pre.requests[cmd.requestId] !== digest) {
          throw new Error("requestId 已被其他内容使用");
        }
        return pre.seq;
      }
      if (cmd.type === "skill.import") {
        const entry = await app.skills.importSkill(cmd.sourcePath, cmd.conflict ?? "reject");
        await app.mutateState((l) => {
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
        const latest = await app.ledgerSnapshot();
        app.publish(latest);
        return latest.seq;
      }
      if (!isValidSkillId(cmd.skillId)) {
        throw new Error("技能 ID 无效");
      }
      await app.skills.deleteSkill(cmd.skillId);
      const droppedThreads: string[] = [];
      await app.mutateState((l) => {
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
          if (app.isAntigravityBot(bot)) {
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
        app.agyRuntime.dropBot(threadId);
      }
      const latest = await app.ledgerSnapshot();
      app.publish(latest);
      return latest.seq;
    });
    if (!captureOnly) emit({ type: "ack", requestId: cmd.requestId, seq });
    return { seq, events: captured };
  }
  if (isChatSend(cmd)) {
    await sendMessageCommand(app, cmd, digest, emit, guest);
    const seq = await app.sequence();
    return { seq, events: captured };
  }
  if (cmd.type === "connector.local.connect" || cmd.type === "connector.t3.link" || cmd.type === "connector.t3.save" || cmd.type === "connector.t3.connect" ||
      cmd.type === "connector.herdr.refresh" ||
      cmd.type === "connector.mcp.save" || cmd.type === "connector.mcp.connect" || cmd.type === "connector.delete") {
    if (guest) throw ownerOnly();
    // Serialize credential changes while the host continues to handle chat and other commands.
    app.connectorUpdate = app.connectorUpdate.then(async () => {
      if (app.closing) return;
      let result: EventPayload;
      try {
        const pendingDeletion = readPendingConnectorDeletion(app.options.dataDir);
        if (pendingDeletion) await completeConnectorDeletion(app, pendingDeletion);
        if (cmd.type === "connector.delete") await deleteConnector(app, cmd, digest);
        else if (cmd.type === "connector.local.connect")
          await updateLocalExecutors(app, cmd, digest, signal => connectLocalExecutors(app, cmd.connectorId, signal));
        else if (cmd.type === "connector.t3.link") await linkT3(app, cmd, digest);
        else if (cmd.type === "connector.t3.save") await saveT3(app, cmd, digest);
        else if (cmd.type === "connector.t3.connect") await configureRemoteT3(app, cmd, digest);
        else if (cmd.type === "connector.herdr.refresh") await app.refreshHerdrMachines();
        else await app.mcp.configure(cmd, digest);
        result = { type: "ack", requestId: cmd.requestId };
      } catch (error) {
        result = { type: "error", requestId: cmd.requestId, message: errorMessage(error, "无法更新连接配置") };
      }
      if (!app.closing) app.emitAgentEvent({ ...result, seq: await app.sequence() });
    }).catch(() => { /* The ledger may already be closed during shutdown. */ });
    return { seq: await app.sequence(), events: captured };
  }
  let preNewBotLease: { migratable: boolean; ownerEpoch: number; homeHostId: string; placement: BotPlacement; ownershipStatus: BotOwnershipStatus } | undefined;
  let preparedBotShape: BloubShapeId | undefined;
  let preparedBotAvatarImage: string | null | undefined;
  let preparedBotAvatarStyle: string | null | undefined;
  let preparedBotAvatarExpression: BloubExpressionId | null | undefined;
  let preparedBotAvatarMaterial: BloubMaterialId | null | undefined;
  let preparedBotAvatarView: BloubViewId | null | undefined;
  if (cmd.type === "work.reassign") await app.ensureRemoteHerdrAvailable(cmd.assignee);
  if (cmd.type === "rule.upsert" && cmd.rule?.assignee === "herdr" && (cmd.rule.herdrAgent || cmd.rule.herdrModel || cmd.rule.herdrThinkingLevel)) {
    const preSnap = await app.ledgerSnapshot();
    const existingRule = preSnap.data.rules.find((r) => r.id === cmd.rule.id);
    const herdrChanged =
      !existingRule ||
      existingRule.assignee !== cmd.rule.assignee ||
      (existingRule.herdrAgent ?? "") !== (cmd.rule.herdrAgent ?? "") ||
      (existingRule.herdrModel ?? "") !== (cmd.rule.herdrModel ?? "") ||
      (existingRule.herdrThinkingLevel ?? "") !== (cmd.rule.herdrThinkingLevel ?? "") ||
      (existingRule.match?.directory ?? "") !== (cmd.rule.match?.directory ?? "");
    if (herdrChanged) {
      await app.ensureHerdrAgentCatalog(cmd.rule.assignee, cmd.rule.herdrAgent, cmd.rule.match?.directory);
    }
  }
  if (cmd.type === "skill.access.update") {
    if (guest) throw ownerOnly();
    if (!isValidSkillId(cmd.skillId)) throw new Error("技能 ID 无效");
    await app.skills.refreshIfStale();
  } else if (cmd.type === "bot.skill.set") {
    if (guest) throw ownerOnly();
    if (cmd.enabled) await app.skills.refreshIfStale();
  } else if (cmd.type === "bot.approval-policy.set") {
    if (guest) throw ownerOnly();
    if (!cmd.botId?.trim()) throw new Error("Bot 编号不能为空");
    if (cmd.policy !== null) normalizeBotApprovalPolicy(cmd.policy);
  } else if (cmd.type === "bot.upsert") {
    if (guest) throw ownerOnly();
    if (cmd.bot?.id?.trim()) {
      const preSnap = await app.ledgerSnapshot();
      const oldPre = preSnap.data.bots.find((b) => b.id === cmd.bot.id);
      app.multihost.assertBotIdCanUpsert(cmd.bot.id, oldPre, cmd.bot.migratable);
      if (oldPre) app.assertBotExecutable(oldPre);
      if (!oldPre && cmd.bot.skillIds === undefined && preSnap.data.settings.defaultSkillIds?.length) {
        await app.skills.refreshIfStale();
      }
      if (cmd.bot.shape !== undefined) {
        preparedBotShape = normalizeBotShape(cmd.bot.shape);
      }
      if (cmd.bot.avatarStyle === null) {
        preparedBotAvatarStyle = null;
      } else if (cmd.bot.avatarStyle !== undefined) {
        preparedBotAvatarStyle = normalizeBotAvatarStyle(cmd.bot.avatarStyle);
      }
      if (cmd.bot.avatarExpression === null) {
        preparedBotAvatarExpression = null;
      } else if (cmd.bot.avatarExpression !== undefined) {
        preparedBotAvatarExpression = normalizeBotAvatarExpression(cmd.bot.avatarExpression);
      }
      if (cmd.bot.avatarMaterial === null) {
        preparedBotAvatarMaterial = null;
      } else if (cmd.bot.avatarMaterial !== undefined) {
        preparedBotAvatarMaterial = normalizeBotAvatarMaterial(cmd.bot.avatarMaterial);
      }
      if (cmd.bot.avatarView === null) {
        preparedBotAvatarView = null;
      } else if (cmd.bot.avatarView !== undefined) {
        preparedBotAvatarView = normalizeBotAvatarView(cmd.bot.avatarView);
      }
      if (cmd.bot.avatarImage === null) {
        preparedBotAvatarImage = null;
      } else if (cmd.bot.avatarImage !== undefined) {
        preparedBotAvatarImage = await normalizeBotAvatarImage(
          cmd.bot.avatarImage,
          app.imageProcessor,
          oldPre?.avatarImage,
        );
      }
      if (!oldPre && !preSnap.requests[cmd.requestId]) {
        if (cmd.bot.migratable === true && (!app.multihost.isLoggedIn || !app.multihost.isConnected)) {
          throw new Error("创建可迁移 Bot 需要先登录并连接协调服务");
        }
        if (cmd.bot.migratable !== false && app.multihost.isLoggedIn && app.multihost.isConnected) {
          preNewBotLease = await app.multihost.ensureNewBotLeaseOnCoordinator(cmd.bot.id);
        }
      }
    }
  }
  const droppedAgyThreads: string[] = [];
  await app.mutateState(async (l, tx) => {
    if (l.requests[cmd.requestId]) {
      if (l.requests[cmd.requestId] !== digest)
        throw new Error("requestId 已被其他内容使用");
      return;
    }
    switch (cmd.type) {
      case "bot.upsert": {
        if (guest) throw ownerOnly();
        if (
          !cmd.bot ||
          typeof cmd.bot.id !== "string" ||
          !cmd.bot.id.trim() ||
          !cmd.bot.name?.trim()
        )
          throw new Error("Bot 名称和编号不能为空");
        const old = l.data.bots.find((b) => b.id === cmd.bot.id);
        app.multihost.assertBotIdCanUpsert(cmd.bot.id, old, cmd.bot.migratable);
        if (old) app.assertBotExecutable(old);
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
                homeHostId: app.multihost.hostId,
                ownerEpoch: 0,
                placement: "active" as const,
                migratable: false,
                ownershipStatus: "active" as const,
              };
        const {
          share: _shareProjection,
          shape: _rawShape,
          avatarStyle: _rawAvatarStyle,
          avatarExpression: _rawAvatarExpression,
          avatarMaterial: _rawAvatarMaterial,
          avatarView: _rawAvatarView,
          avatarImage: _rawAvatarImage,
          agentConfig: rawAgentConfig,
          thinkingLevel: rawThinkingLevel,
          skillIds: rawSkillIds,
          approvalPolicy: rawApprovalPolicy,
          ...editable
        } = cmd.bot;
        const b = app.defaultBot(
          {
            ...old,
            ...editable,
            ...(preparedBotShape !== undefined ? { shape: preparedBotShape } : {}),
            ...ownershipFields,
          },
          l,
        );
        const mappedFromStyle =
          typeof preparedBotAvatarStyle === "string" ? mapLegacyAvatarStyle(preparedBotAvatarStyle) : undefined;
        if (preparedBotAvatarStyle === null) {
          delete b.avatarStyle;
        } else if (preparedBotAvatarStyle !== undefined) {
          b.avatarStyle = preparedBotAvatarStyle;
        } else if (old?.avatarStyle) {
          b.avatarStyle = old.avatarStyle;
        } else {
          delete b.avatarStyle;
        }
        if (preparedBotAvatarExpression === null) {
          delete b.avatarExpression;
        } else if (preparedBotAvatarExpression !== undefined) {
          b.avatarExpression = preparedBotAvatarExpression;
        } else if (mappedFromStyle) {
          b.avatarExpression = mappedFromStyle.expression;
        } else if (old?.avatarExpression) {
          b.avatarExpression = old.avatarExpression;
        }
        if (preparedBotAvatarMaterial === null) {
          delete b.avatarMaterial;
        } else if (preparedBotAvatarMaterial !== undefined) {
          b.avatarMaterial = preparedBotAvatarMaterial;
        } else if (mappedFromStyle) {
          b.avatarMaterial = mappedFromStyle.material;
        } else if (old?.avatarMaterial) {
          b.avatarMaterial = old.avatarMaterial;
        }
        if (preparedBotAvatarView === null) {
          delete b.avatarView;
        } else if (preparedBotAvatarView !== undefined) {
          b.avatarView = preparedBotAvatarView;
        } else if (old?.avatarView) {
          b.avatarView = old.avatarView;
        } else {
          delete b.avatarView;
        }
        if (preparedBotAvatarImage === null) {
          delete b.avatarImage;
        } else if (preparedBotAvatarImage !== undefined) {
          b.avatarImage = preparedBotAvatarImage;
        } else if (old?.avatarImage) {
          b.avatarImage = old.avatarImage;
        } else {
          delete b.avatarImage;
        }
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
          const readyIds = new Set(app.skills.entries().filter((s) => s.health === "ready").map((s) => s.id));
          const inherited = [...new Set((l.data.settings.defaultSkillIds ?? []).filter((id) => readyIds.has(id)))];
          if (inherited.length) b.skillIds = inherited;
          else delete b.skillIds;
        }
        if (rawAgentConfig === null) {
          delete b.agentConfig;
        } else if (rawAgentConfig !== undefined) {
          if (!LOCAL_AGENT_IDS.includes(rawAgentConfig.agentId)) throw new Error("本机智能体无效");
          const localAgent = app.localAgents.statuses().find(a => a.id === rawAgentConfig.agentId);
          if (!localAgent?.supported || !localAgent.installed) {
            throw new Error(`${rawAgentConfig.agentId} 尚未安装可用的 ACP 适配器，暂不可选`);
          }
          const nextModel = rawAgentConfig.model?.trim() || "default";
          const modelChanged =
            old?.agentConfig?.agentId !== rawAgentConfig.agentId ||
            (old?.agentConfig?.model?.trim() || "default") !== nextModel;
          if (modelChanged && nextModel !== "default") {
            const status = app.localAgents.statuses().find(a => a.id === rawAgentConfig.agentId);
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
        app.resolveModel(b, l);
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
        b.readAt = old?.readAt ?? 0;
        if (old?.markedUnread) b.markedUnread = true;
        else delete b.markedUnread;
        if (old?.unreadCount && old.unreadCount > 0) b.unreadCount = old.unreadCount;
        else delete b.unreadCount;
        b.seenDoneWorkIds = old?.seenDoneWorkIds ? [...old.seenDoneWorkIds] : [];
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
        const wasAntigravity = old ? app.isAntigravityBot(old) : false;
        const nowAntigravity = app.isAntigravityBot(b);
        const wasLocalAgent = old ? app.isLocalAgentBot(old) : false;
        const nowLocalAgent = app.isLocalAgentBot(b);
        if (nowAntigravity) {
          if (!wasAntigravity && cmd.bot.instructions === undefined) {
            b.instructions = app.agentsFiles.reconcile(b.workspace, b.instructions, true);
          } else {
            app.agentsFiles.writeFromBot(b.workspace, b.instructions, true);
          }
        }
        const removedSkill = old?.skillIds?.some((id) => !(b.skillIds ?? []).includes(id)) ?? false;
        if (
          old &&
          (wasLocalAgent !== nowLocalAgent ||
            old?.agentConfig?.agentId !== b.agentConfig?.agentId ||
            old.agentConfig?.model !== b.agentConfig?.model ||
            (nowAntigravity && removedSkill))
        ) {
          if (nowLocalAgent && l.cliSessions) {
            delete l.cliSessions[b.threadId];
          }
          app.agyRuntime.dropBot(b.threadId);
        }
        await app.putBot(tx, l, b);
        break;
      }
      case "bot.delete": {
        if (guest) throw ownerOnly();
        const bot = l.data.bots.find((b) => b.id === cmd.botId);
        if (!bot) throw new Error("Bot 不存在");
        app.assertBotExecutable(bot);
        if (l.data.bots.length === 1) throw new Error("至少保留一个 Bot");
        await restoreAllWorks(app, tx, l, bot.id);
        const works = l.data.works.filter((w) => w.ownerBotId === bot.id || w.threadId === bot.threadId);
        const workIds = new Set(works.map((w) => w.id));
        const assignmentIds = new Set(l.data.assignments.filter((a) => workIds.has(a.workId)).map((a) => a.id));
        if (
          l.data.typing[bot.threadId] ||
          app.hasActiveFrontRun(bot.threadId) ||
          works.some((w) => w.state !== "ended") ||
          l.inbox.some((i) => i.threadId === bot.threadId) ||
          l.effects.some((e) => assignmentIds.has(e.assignmentId))
        )
          throw new Error("Bot 还在回复或有进行中的事项，请先停止后再删除");
        const deletion = app.multihost.shareDeletionFor(bot);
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
            await tx.retireDoc(MessageArchivePageDoc, app.root.id, messageArchiveKey(bot.threadId, i));
          }
          delete archives[bot.threadId];
        }
        if (l.data.threadHistory) delete l.data.threadHistory[bot.threadId];
        for (const [id, hint] of app.messageChunkHint) {
          if (hint.threadId === bot.threadId) app.messageChunkHint.delete(id);
        }
        delete l.data.typing[bot.threadId];
        if (l.data.chatActivity) delete l.data.chatActivity[bot.threadId];
        if (l.data.chatTools) delete l.data.chatTools[bot.threadId];
        delete l.data.errors[bot.threadId];
        if (l.activeSources) delete l.activeSources[bot.threadId];
        if (l.activeRelays) delete l.activeRelays[bot.threadId];
        if (l.botRelayLog) l.botRelayLog = l.botRelayLog.filter((r) => r.fromBotId !== bot.id && r.toBotId !== bot.id);
        if (l.cliSessions) delete l.cliSessions[bot.threadId];
        app.agyRuntime.dropBot(bot.threadId);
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
        if (!app.options.modelSettings) throw new Error("模型管理不可用");
        const active = l.data.assignments.filter(a => a.state !== "ended");
        if (cmd.type === "model.upsert" && (l.data.bots.some(b => b.modelConfigId === cmd.config?.id && (l.data.typing[b.threadId] || app.hasActiveFrontRun(b.threadId))) || active.some(a => a.brief.modelConfigId === cmd.config?.id))) throw new Error("模型正在运行，请结束后再修改");
        await app.options.modelSettings.apply(cmd, [...l.data.bots.map(b => b.modelConfigId), ...active.map(a => a.brief.modelConfigId ?? "")]);
        Object.assign(l.data, app.options.modelSettings.view());
        changed(l);
        break;
      }
      case "attention.reply": {
        const a = l.data.attentions.find((a) => a.id === cmd.attentionId);
        if (guest && !guest.active()) throw shareUnavailable();
        if (guest && (!a || !guestMayAnswer(guest, a))) throw ownerOnly();
        if (!a || a.state !== "open") throw new Error("提问已处理或不存在");
        const attBot = l.data.bots.find((b) => b.id === a.botId);
        if (attBot) app.assertBotExecutable(attBot);
        if (typeof cmd.value !== "string" || !cmd.value.trim())
          throw new Error("答复不能为空");
        await app.answerAttention(l, tx, a, cmd.value, cmd, guest);
        break;
      }
      case "work.cancel": {
        const w = l.data.works.find((item) => item.id === cmd.workId);
        const wBot = w ? l.data.bots.find((b) => b.id === w.ownerBotId) : undefined;
        if (wBot) app.assertBotExecutable(wBot);
        await app.cancelWork(l, tx, cmd.workId);
        break;
      }
      case "work.reassign": {
        const w = l.data.works.find((item) => item.id === cmd.workId);
        const wBot = w ? l.data.bots.find((b) => b.id === w.ownerBotId) : undefined;
        if (wBot) app.assertBotExecutable(wBot);
        await app.reassign(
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
          if (s.permissions.herdrBotApproval !== undefined && typeof s.permissions.herdrBotApproval !== "boolean")
            throw new Error("权限开关无效");
          l.data.settings.permissions = {
            ...copy(s.permissions),
            herdrBotApproval: s.permissions.herdrBotApproval ?? l.data.settings.permissions.herdrBotApproval ?? false,
          };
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
        validateRule(app, l, rule);
        const ruleBot = l.data.bots.find((b) => b.id === rule.botId);
        if (ruleBot) app.assertBotExecutable(ruleBot);
        rule.confirmed = true;
        saveRule(l, rule);
        changed(l);
        break;
      }
      case "rule.delete": {
        deleteRule(app, l, cmd.botId, cmd.ruleId);
        break;
      }
      case "routine.upsert": {
        const rtBot = l.data.bots.find((b) => b.id === cmd.routine.botId);
        if (rtBot) app.assertBotExecutable(rtBot);
        saveRoutine(l, cmd.routine, cmd.updateOnly);
        break;
      }
      case "routine.delete": {
        deleteRoutine(app, l, cmd.botId, cmd.routineId);
        break;
      }
      case "memory.upsert": {
        const memBot = l.data.bots.find((b) => b.id === cmd.memory.botId);
        if (memBot) app.assertBotExecutable(memBot);
        saveMemory(l, cmd.memory);
        break;
      }
      case "memory.delete": {
        const existingMem = l.data.memories.find((m) => m.id === cmd.memoryId);
        const memBot = existingMem ? l.data.bots.find((b) => b.id === existingMem.botId) : undefined;
        if (memBot) app.assertBotExecutable(memBot);
        forgetMemory(l, cmd.memoryId);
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
          const entry = app.skills.get(cmd.skillId);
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
            if (app.isAntigravityBot(bot)) {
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
        app.assertBotExecutable(bot);
        if (cmd.enabled) {
          if (!isValidSkillId(cmd.skillId)) throw new Error("技能 ID 无效");
          const entry = app.skills.get(cmd.skillId);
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
          if (had && app.isAntigravityBot(bot)) {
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
        app.assertBotExecutable(bot);
        if (cmd.policy === null) {
          delete bot.approvalPolicy;
        } else {
          const normalizedPolicy = normalizeBotApprovalPolicy(cmd.policy);
          bot.approvalPolicy = { ...normalizedPolicy, updatedAt: Date.now() };
        }
        changed(l);
        break;
      }
      case "bot.read": {
        if (guest) throw ownerOnly();
        const bot = l.data.bots.find((b) => b.id === cmd.botId);
        if (!bot) throw new Error("Bot 不存在");
        app.assertBotExecutable(bot);
        let updated = false;
        const prevReadAt = bot.readAt ?? 0;
        if (cmd.readAt !== undefined) {
          const nextReadAt = Math.max(prevReadAt, cmd.readAt);
          if (bot.readAt !== nextReadAt) {
            bot.readAt = nextReadAt;
            updated = true;
          }
        } else if (bot.readAt === undefined) {
          bot.readAt = bot.lastReplyAt ?? 0;
          updated = true;
        }
        const effectiveReadAt = bot.readAt ?? 0;
        if (effectiveReadAt >= (bot.lastReplyAt ?? 0)) {
          if (bot.unreadCount !== undefined) {
            delete bot.unreadCount;
            updated = true;
          }
        } else if (effectiveReadAt > prevReadAt) {
          let remaining = 0;
          for (const m of l.data.messages) {
            if (m.threadId === bot.threadId && m.author.kind === "bot" && m.createdAt > effectiveReadAt) remaining++;
          }
          const nextUnread = bot.unreadCount !== undefined
            ? Math.min(bot.unreadCount, Math.max(1, remaining))
            : Math.max(1, remaining);
          if (bot.unreadCount !== nextUnread) {
            bot.unreadCount = nextUnread;
            updated = true;
          }
        }
        if (cmd.markedUnread !== undefined) {
          const nextMarked = cmd.markedUnread === true;
          if (Boolean(bot.markedUnread) !== nextMarked) {
            if (nextMarked) bot.markedUnread = true;
            else delete bot.markedUnread;
            updated = true;
          }
        }
        if (cmd.seenDoneWorkIds !== undefined) {
          const doneIds = new Set(
            l.data.works
              .filter((w) => w.ownerBotId === bot.id && w.state === "ended" && w.outcome === "done")
              .map((w) => w.id),
          );
          const prev = bot.seenDoneWorkIds ?? [];
          const nextSet = new Set<string>();
          for (const id of prev) if (doneIds.has(id)) nextSet.add(id);
          for (const id of cmd.seenDoneWorkIds) if (doneIds.has(id)) nextSet.add(id);
          const next = [...nextSet];
          if (bot.seenDoneWorkIds === undefined || next.length !== prev.length || next.some((id, i) => prev[i] !== id)) {
            bot.seenDoneWorkIds = next;
            updated = true;
          }
        }
        if (!updated) return;
        changed(l);
        break;
      }
      default:
        throw new Error("未知的协议命令");
    }
    l.requests[cmd.requestId] = digest;
  }, cmd.type === "bot.delete");
  for (const threadId of droppedAgyThreads) {
    app.agyRuntime.dropBot(threadId);
  }
  if (cmd.type === "bot.delete") await app.multihost.flushShareDeletions().catch(() => {});
  if (cmd.type === "bot.upsert" || cmd.type === "settings.update" || cmd.type.startsWith("model.")) {
    const l = await app.ledgerSnapshot();
    for (const b of l.data.bots) {
      await (
        await app.frontConversation(b.id)
      ).configure(app.frontAgent(b, l), ctx);
    }
    app.refreshAgentsFileWatchers(l);
    if (cmd.type === "bot.upsert") {
      void app.warmBotIfAntigravity(cmd.bot.id).catch(() => {});
    }
    if (cmd.type === "settings.update") await app.configureWorkers(l);
  }
  if (cmd.type === "work.cancel" || cmd.type === "attention.reply") {
    void app.cleanTmpIfIdle().catch(() => {});
  }
  const finalSeq = await app.sequence();
  if (!captureOnly) {
    emit({
      type: "ack",
      requestId: cmd.requestId,
      seq: finalSeq,
    });
  }
  return { seq: finalSeq, events: captured };
}

export function validateRule(app: DeepBotApp, l: Ledger, r: RouteRule) {
  if (
    !r?.id ||
    !r.name?.trim() ||
    !l.data.bots.some((b) => b.id === r.botId) ||
    !app.dispatchers.has(r.assignee) ||
    !r.match ||
    (!r.match.keywords?.length && !r.match.directory && !r.match.category)
  )
    throw new Error("规矩需要名称、匹配条件和派活对象");
  if (r.match.keywords?.some((k) => typeof k !== "string" || !k.trim()))
    throw new Error("关键词不能为空");
  // Herdr options belong to Herdr (local or remote machine): switching a rule to another executor drops them.
  const isHerdrTarget = r.assignee === "herdr" || app.dispatchers.get(r.assignee) instanceof HerdrDispatch;
  if (!isHerdrTarget) { delete r.herdrAgent; delete r.herdrModel; delete r.herdrThinkingLevel; delete r.herdrSpace; delete r.herdrWorktree; }
  if (r.herdrAgent !== undefined || r.herdrModel !== undefined || r.herdrThinkingLevel !== undefined) {
    const launch = app.herdrLaunch(r.assignee, r.herdrAgent, r.herdrModel, undefined, undefined, r.herdrThinkingLevel);
    if (launch.agent) r.herdrAgent = launch.agent; else delete r.herdrAgent;
    if (launch.model) r.herdrModel = launch.model; else delete r.herdrModel;
    if (launch.thinkingLevel) r.herdrThinkingLevel = launch.thinkingLevel; else delete r.herdrThinkingLevel;
  }
  if (r.herdrSpace !== undefined) {
    const trimmed = r.herdrSpace.trim();
    if (trimmed) r.herdrSpace = trimmed; else delete r.herdrSpace;
  }
  if (r.herdrWorktree !== true) delete r.herdrWorktree;
}

export function saveRule(l: Ledger, rule: RouteRule) {
  const index = l.data.rules.findIndex((r) => r.id === rule.id);
  if (index >= 0) l.data.rules[index] = rule;
  else l.data.rules.push(rule);
}

export function deleteRule(app: DeepBotApp, l: Ledger, botId: string, ruleId: string) {
  const index = l.data.rules.findIndex((r) => r.id === ruleId && r.botId === botId);
  const owner = l.data.bots.find((b) => b.id === botId);
  if (index < 0 || !owner) throw new Error("规矩不存在或不属于当前 Bot");
  app.assertBotExecutable(owner);
  l.data.rules.splice(index, 1);
  changed(l);
}

export function saveRoutine(l: Ledger, r: Routine, updateOnly = false) {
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

export function settleWorkTriggeredRoutines(app: DeepBotApp, l: Ledger, work: Work): void {
  if (work.state !== "ended" || !work.outcome) return;
  // Skip before multihost is initialized (e.g. startup connector cleanup); runTick() reconciles once started.
  if (!app.multihost) return;
  const bot = l.data.bots.find((b) => b.id === work.ownerBotId);
  if (!bot || !app.isBotExecutableQuiet(bot)) return;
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
      ...workMessageMeta(work, "receipt"),
      requestId,
    });
  }
  changed(l);
}

export function deleteRoutine(app: DeepBotApp, l: Ledger, botId: string, routineId: string) {
  const index = l.data.routines.findIndex(r => r.id === routineId && r.botId === botId);
  const owner = l.data.bots.find(b => b.id === botId);
  if (index < 0 || !owner) throw new Error("例行不存在或不属于当前 Bot");
  app.assertBotExecutable(owner);
  l.data.routines.splice(index, 1);
  changed(l);
}

export function saveMemory(l: Ledger, memory: Omit<Memory, "revision">) {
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

export function forgetMemory(l: Ledger, id: string, botId?: string) {
  if (!id.trim()) throw new Error("记忆编号不能为空");
  const remaining = l.data.memories.filter(m => m.id !== id || (botId !== undefined && m.botId !== botId));
  if (remaining.length === l.data.memories.length) throw new Error(botId ? "记忆不存在或不属于当前 Bot" : "记忆不存在");
  l.data.memories = remaining;
  changed(l);
}
