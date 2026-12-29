import { stat } from "node:fs/promises";
import {
  GenerationTask,
  configure,
  defineExtension,
  defineTool,
  hook,
  section,
  ToolTask,
  type ToolExecutionApi,
  type Tx,
} from "@earendil-works/pi-durable";
import { obj, str, arr, bool, num, opt, map, oneOf, union } from "@earendil-works/pi-schema";
import { allowedPath } from "../policy/gate.ts";
import type { DeepBotApp } from "../runtime/app.ts";
import { ctx, textOf } from "../runtime/conversation-values.ts";
import {
  addMessage,
  clearThreadActivity,
  copy,
  fingerprint,
  isCurrentAssignment,
  touchWork,
  workMessageMeta,
  type FrontStateSectionKey,
  type FrontStateSlice,
  type Ledger,
} from "../work/ledger.ts";
import { WORK_INPUT_DELIVERIES, type Artifact, type Bot, type HostedMessageImage, type RouteRule, type Routine, type Work, type WorkInputDelivery } from "../protocol.ts";
import { defineSharedTool, type BridgeToolFactory } from "../runtime/bridge-mcp.ts";
import { finishTurnReceipt, receiptOutput } from "./turn-receipt.ts";
import { toolOutput as out } from "./tool-output.ts";
import { arrayOf, errorMessage, shape, string } from "../wire-values.ts";
import { mcpAllowed } from "../connectors/managed-mcp.ts";
import { formatFrontT3Providers, hasT3ModelRequest, parseT3ModelRequest } from "../connectors/t3-models.ts";
import { formatFrontOpenCodeModels, hasOpenCodeModelRequest, parseOpenCodeModelRequest } from "../connectors/opencode-client.ts";
import { listBotCollaborators, teamsOfBot } from "./team.ts";
import { isWorkDoneTrigger } from "../work/routine.ts";
import { formatProjectBotDocs, readProjectBotDocs, readWorkspaceAgents } from "../runtime/front-context.ts";
import { executeProjectBotMd, PROJECT_BOT_MD_ACTIONS } from "../runtime/project-bot-md.ts";
import { archivedWorks, ledgerWithWork, restoreWork } from "../runtime/work-archive.ts";
import { normalizeFolderKey } from "../connectors/herdr-bridge-client.ts";
const bot = (app: DeepBotApp, api: { conversationId: string | number }) =>
  app.botForConversation(String(api.conversationId));
async function ownWork(app: DeepBotApp, api: { conversationId: string | number }, id: string) {
  const b = await bot(app, api);
  const l = await ledgerWithWork(app, id);
  const w = l.data.works.find((w) => w.id === id && w.ownerBotId === b.id);
  if (!w) throw new Error("事项不属于当前 Bot");
  return w;
}
async function runTrigger(app: DeepBotApp, api: { conversationId: string | number }) {
  const conversationId = String(api.conversationId);
  const cliInput = app.activeCliInput(conversationId);
  const inputs = cliInput ? [] : (await app.sessionLive(conversationId))?.run?.inputs ?? [];
  const submissions = await Promise.all(inputs.map(id => app.sessionSubmissionStatus(String(id))));
  const requestId = cliInput?.requestId ?? submissions.at(-1)?.requestId;
  return {
    cliInput,
    submissions,
    requestId,
    userMessageBatch: Boolean(requestId?.startsWith("batch:")),
    reportId: requestId?.startsWith("report:") ? requestId.slice("report:".length) : undefined,
    userTriggered: Boolean(requestId && (requestId.startsWith("batch:") || requestId.startsWith("attention:"))),
    routineTriggered: Boolean(requestId?.startsWith("routine:")),
  };
}
async function requireCurrentReport(app: DeepBotApp, tx: Tx, l: Ledger, work: Work, reportId: string | undefined) {
  if (reportId === undefined) return;
  const assignmentId = await app.reportOwner(tx, l, reportId);
  const assignment = l.data.assignments.find(a => a.id === assignmentId);
  if (assignment?.workId === work.id && (assignment.outcome === "cancelled" || work.assignmentId !== assignment.id))
    throw new Error("旧派工的汇报不能变更此事项");
}
const questionBatch = shape({ messageIds: arrayOf(string) });
async function questionTarget(app: DeepBotApp, api: { conversationId: string | number }, bot: Bot, requested?: string) {
  const { cliInput, submissions, userMessageBatch, reportId } = await runTrigger(app, api);
  const ledger = await app.ledgerSnapshot();
  const sourceId = reportId ? await app.root.commit(tx => app.reportOwner(tx, ledger, reportId), ctx) : undefined;
  const source = sourceId ? ledger.data.assignments.find(a => a.id === sourceId) : undefined;
  let workId = requested ?? source?.workId;
  if (!requested && !reportId) {
    if (!userMessageBatch) return;
    const messageIds = [...(cliInput?.userMessageIds ?? [])];
    for (const submission of submissions) {
      if (!submission?.requestId?.startsWith("batch:") || submission.entry === undefined) return;
      const entry = await app.sessionEntry(submission.entry);
      if (entry?.kind !== "im.batch" || !questionBatch(entry.data) || !entry.data.messageIds.length) return;
      messageIds.push(...entry.data.messageIds);
    }
    const messages = await Promise.all(messageIds.map(id =>
      ledger.data.messages.find(m => m.id === id && m.threadId === bot.threadId) ?? app.findMessage(id, bot.threadId),
    ));
    workId = messages[0]?.workId;
    if (!workId || !messages.every(m => m?.author.kind === "person" && m.workId === workId)) return;
  }
  const work = ledger.data.works.find(w => w.id === workId && w.ownerBotId === bot.id);
  if (!work) throw new Error("提问所属事项不存在或不属于当前 Bot");
  return { workId: work.id, assignmentId: source?.workId === work.id ? source.id : work.assignmentId };
}
export type WorkReceiptKind = "reopen" | "append" | "reassign" | "cancel";
const PREMATURE_EXECUTOR_CLAIM =
  /(?<!未|尚未|等待|待|确认)(?:已送达|已确认送达)|(?:T3(?:\s*Code)?|执行器|后台(?:分身)?|派活对象|对方)\s*(?:已|已经)(?:收到|接收|接单|开始处理|开始执行|确认)/i;
const PREMATURE_STOP_CLAIM = /(?<!未|尚未|等待|待|正在)(?:已停止|已完全停止|已彻底停止|已终止)/;

/** Normalize an optional tool reply so user receipts never overstate unconfirmed executor delivery or stop state. */
export function formatWorkReceipt(kind: WorkReceiptKind, reply: string | undefined, status: string): string {
  const custom = reply?.trim() ?? "";
  if (!custom) return status;
  if (kind === "cancel") {
    if (status === "已取消") return custom;
    if (PREMATURE_STOP_CLAIM.test(custom)) return status;
    return /正在停止|等待.*确认|已放弃/.test(custom) ? custom : `${custom}\n（${status}）`;
  }
  if (PREMATURE_EXECUTOR_CLAIM.test(custom)) return status;
  const hasState =
    kind === "append"
      ? /排队|入队|队列/.test(custom)
      : kind === "reopen"
        ? /重开|重新打开/.test(custom)
        : /改派|转派|切换|交给/.test(custom);
  return hasState ? custom : `${custom}\n（${status}）`;
}

function recordWorkReceipt(
  l: Ledger,
  work: Work,
  requestId: string,
  text: string,
  hostedImages?: Record<string, HostedMessageImage>,
) {
  if (l.requests[requestId] || l.data.messages.some((m) => m.requestId === requestId)) return;
  addMessage(l, {
    threadId: work.threadId,
    author: { kind: "bot", id: work.ownerBotId },
    kind: "text",
    text,
    ...workMessageMeta(work, "receipt"),
    requestId,
    ...(hostedImages ? { hostedImages } : {}),
  });
  clearThreadActivity(l, work.threadId);
  l.requests[requestId] = "done";
}

/** Execute `work_send` (reopen ended work or queue supplement on active work) idempotently with atomic user receipts. */
async function workSendResult(
  app: DeepBotApp,
  args: { workId: string; text: string; delivery?: WorkInputDelivery; reply?: string },
  api: { conversationId: string | number; taskId: string | number },
) {
  const preWork = await ownWork(app, api, args.workId);
  const text = args.text.trim();
  if (!text) throw new Error("补充或重开目标不能为空");
  const { reportId, userTriggered } = await runTrigger(app, api);
  const ackRequestId = `work-send-ack:${api.taskId}`;
  const acked = userTriggered || Boolean(args.reply?.trim());
  const replyHostedImages = acked && args.reply?.trim()
    ? await app.prepareOutboundHostedImages({
        botId: preWork.ownerBotId,
        text: args.reply.trim(),
        workId: preWork.id,
        conversationId: String(api.conversationId),
      })
    : undefined;
  return app.mutateState(async (l, tx) => {
    await restoreWork(app, tx, l, preWork.ownerBotId, preWork.id);
    const w = l.data.works.find((w) => w.id === args.workId)!;
    const effectId = `tool-send:${api.taskId}`;
    const unconfirmed = l.requests[`work-input-unconfirmed:${effectId}`];
    if (unconfirmed) return receiptOutput(unconfirmed, true);
    // A replay still belongs to the original assignment, even after the work was closed or reassigned.
    const submitted = l.data.assignments.some(a => a.workId === w.id && a.inputIds.includes(effectId));
    if (submitted || l.effects.some(e => e.id === effectId)) {
      const status = submitted ? "这条补充已转交给原派活对象" : "这条补充已在 DeepBot 排队";
      return receiptOutput(status, l.requests[ackRequestId] ? true : status);
    }
    const activeSources = l.activeSources?.[w.threadId] ?? [];
    const sources = userTriggered ? activeSources : [];
    await requireCurrentReport(app, tx, l, w, reportId);
    const hasGuestSource = activeSources.some((id) => {
      const msg = l.data.messages.find((m) => m.id === id && m.threadId === w.threadId);
      return msg?.author.kind === "person" && msg.author.id !== "me";
    });
    if (hasGuestSource) w.guestTouched = true;
    const reopenAssignmentId = `assignment:reopen:${api.taskId}`;
    const existingReopen = l.data.assignments.find((a) => a.id === reopenAssignmentId);
    if (existingReopen || w.state === "ended") {
      const previous = l.data.assignments.find((a) => a.id === w.assignmentId);
      const assignee = existingReopen?.assignee ?? previous?.assignee ?? "self";
      const assigneeName = app.assigneeName(l, assignee);
      if (!existingReopen) {
        w.goal += `\n后续要求：${text}`;
        if (sources.length) w.attachmentMessageIds = [...new Set([...(w.attachmentMessageIds ?? []), ...sources])];
        w.sourceMessageIds.push(
          ...(l.activeSources?.[w.threadId] ?? []).filter((id) => !w.sourceMessageIds.includes(id)),
        );
        await app.assign(l, tx, w, assignee, `reopen:${api.taskId}`, { kind: "reopen", goal: text });
        w.progress = `已带新要求重新打开，等待 ${assigneeName} 接收`;
        touchWork(l, w.id);
      }
      if (acked) {
        const status = `已带着新要求重新打开，排队交给 ${assigneeName} 继续处理，完成后告诉你`;
        recordWorkReceipt(l, w, ackRequestId, formatWorkReceipt("reopen", args.reply, status), replyHostedImages);
      }
      return receiptOutput(
        acked ? "事项已带新要求重新打开；已向用户发出带事项标题的回执，如无其他需要说明请调用 pass，不要重复发送"
        : "事项已带新要求重新打开（未向用户发送聊天消息；后台自主处理可直接 pass，如需告知用户请调用 say 并传 workId）",
        acked || w.progress,
      );
    }
    if (!w.assignmentId) throw new Error("没有活动派工");
    const blocking = l.data.attentions.find(
      (a) => a.workId === w.id && a.state === "open" && a.remoteRequest,
    );
    if (blocking) {
      if (blocking.remoteRequest!.kind === "question") {
        throw new Error(`该事项正在等结构化提问 ${blocking.id}，请用 question_answer 提交，或在原聊天请用户在卡片上选择`);
      }
      if (blocking.remoteRequest!.kind === "approval") {
        throw new Error(`该事项正在等权限审批 ${blocking.id}，权限审批必须由用户本人在卡片上操作，不能通过 work_send 代答`);
      }
      throw new Error(`该事项正在等外部请求 ${blocking.id}，请用户在电脑上的 T3 Code 处理，不能通过 work_send 解除`);
    }
    const assignment = l.data.assignments.find((a) => a.id === w.assignmentId);
    const assignee = assignment?.assignee ?? "self";
    const assigneeName = app.assigneeName(l, assignee);
    const connector = l.data.connectors.find(c => c.id === assignee);
    const delivery = args.delivery ?? "queue";
    let queued = `补充已排队，等待 ${assigneeName} 接收`;
    if (connector?.t3) {
      queued = delivery === "immediate"
        ? `立即发送请求已提交，等待 ${assigneeName} 接收`
        : `补充在 DeepBot 排队，等待 ${assigneeName} 接收`;
    }
    if (connector?.herdr && delivery === "immediate") queued = `立即发送请求已提交，等待 ${assigneeName} 接收`;
    const receiptStatus = connector?.t3
      ? (delivery === "immediate"
          ? `立即发送请求已提交，等待 ${assigneeName} 接收，送达状态会在事项进度中更新`
          : `补充已在 DeepBot 排队，等待 ${assigneeName} 接收，送达状态会在事项进度中更新`)
      : queued;
    if (sources.length) w.attachmentMessageIds = [...new Set([...(w.attachmentMessageIds ?? []), ...sources])];
    l.effects.push({
      id: effectId,
      kind: "send",
      assignmentId: w.assignmentId,
      text,
      delivery,
      ...(sources.length ? { attachmentMessageIds: [...sources] } : {}),
    });
    if (!l.data.attentions.some(a => a.workId === w.id && a.state === "open")) {
      w.phase = "running";
      w.progress = queued;
      touchWork(l, w.id);
    }
    if (acked) {
      recordWorkReceipt(l, w, ackRequestId, formatWorkReceipt("append", args.reply, receiptStatus), replyHostedImages);
    }
    return receiptOutput(
      acked ? `${queued}；已向用户发出带事项标题的排队回执，如无其他需要说明请调用 pass，不要重复发送`
      : `${queued}（未向用户发送聊天消息；后台自主处理可直接 pass，如需告知用户请调用 say 并传 workId）`,
      acked || queued,
    );
  });
}
export async function executeWorkSend(...args: Parameters<typeof workSendResult>): Promise<string> {
  return textOf((await workSendResult(...args)).output);
}

function formatFrontHerdrSpaces(app: DeepBotApp, b: Readonly<Bot>) {
  const spaces = app.herdrSpacesCached();
  if (!spaces.length) return [];
  const botFolderKeys = new Set(b.folders.map((dir) => normalizeFolderKey(dir)));
  return spaces.map((space) => {
    const spaceFolders = [space.folder, ...space.extraDirs].filter((d): d is string => Boolean(d));
    const matchesBotFolders = spaceFolders.some((dir) => {
      const key = normalizeFolderKey(dir);
      if (botFolderKeys.has(key)) return true;
      for (const bf of botFolderKeys) {
        if (key.startsWith(`${bf}/`) || bf.startsWith(`${key}/`)) return true;
      }
      return false;
    });
    return {
      id: space.id,
      name: space.name,
      ...(space.folder ? { folder: space.folder } : {}),
      ...(space.extraDirs.length ? { extraDirs: space.extraDirs } : {}),
      ...(space.machine ? { machine: space.machine } : {}),
      counts: space.counts,
      ...(matchesBotFolders ? { matchesBotFolders: true } : {}),
    };
  });
}

function makeFrontStateSlice(key: FrontStateSectionKey, label: string, content: string): FrontStateSlice {
  return { key, label, content, hash: fingerprint(content) };
}

function buildFrontDispatchers(app: DeepBotApp, l: Readonly<Ledger>) {
  return [
    { id: "self", name: "Bot 自己的后台分身", available: true },
    ...l.data.connectors
      .filter((c) => c.dispatch)
      .map((c) => ({
        id: c.id,
        name: c.name,
        available: c.available,
        ...(c.reason ? { reason: c.reason } : {}),
        ...(c.remoteT3 ? { remoteT3: true } : {}),
        ...(c.t3?.providers?.length ? { t3Providers: formatFrontT3Providers(c.t3.providers) } : {}),
        ...(c.opencode
          ? {
              localOpenCode: true,
              ...(c.opencode.defaultModel ? { opencodeDefaultModel: c.opencode.defaultModel } : {}),
              ...(c.opencode.models?.length ? { opencodeModels: formatFrontOpenCodeModels(c.opencode.models) } : {}),
            }
          : {}),
        ...(c.transport === "acp"
          ? { note: "ACP 执行器只有自己的专用工具：不能运行通用命令，也没有可供你调用的 read_file。让它用自己的文件编辑工具交付，你用 read_file 独立核验。" }
          : {}),
        ...(c.herdr
          ? (() => {
              const all = app.herdrAgents(c.id);
              const confirmed = all.filter((agent) => agent.installed);
              const list = confirmed.length || !c.herdr.machine ? confirmed : all;
              return {
                ...(c.herdr.machine
                  ? {
                      remoteHerdr: true,
                      machine: c.herdr.machine,
                      ...(c.herdr.machineHost ? { machineHost: c.herdr.machineHost } : {}),
                      ...(c.herdr.machineState ? { machineState: c.herdr.machineState } : {}),
                      ...(c.herdr.defaultFolder ? { defaultFolder: c.herdr.defaultFolder } : {}),
                    }
                  : { localHerdr: true }),
                herdrAgents: list.map(({ id, name, models, defaultModel, efforts, defaultEffort, modelCatalog, supportsModel, supportsThinkingLevel }) => ({
                  id,
                  name,
                  ...(defaultModel ? { defaultModel } : {}),
                  ...(defaultEffort ? { defaultEffort } : {}),
                  ...(efforts?.length ? { efforts } : {}),
                  ...(supportsModel === false ? { supportsModel: false } : {}),
                  ...(supportsThinkingLevel === false ? { supportsThinkingLevel: false } : {}),
                  models: modelCatalog?.length
                    ? modelCatalog.map((m) => ({
                        id: m.id,
                        ...(m.label ? { label: m.label } : {}),
                        ...(m.efforts !== undefined ? { efforts: m.efforts } : {}),
                        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
                      }))
                    : models,
                })),
              };
            })()
          : {}),
      })),
  ];
}

/**
 * Lossless slimmed state slices for `agy` foreground fingerprint-delta injection.
 * Empty slices carry `content: ""` so non-empty -> empty transitions emit an explicit clear delta.
 */
export function buildFrontStateSlices(
  app: DeepBotApp,
  l: Readonly<Ledger>,
  b: Readonly<Bot>,
  threadId = b.threadId,
): FrontStateSlice[] {
  const memories = l.data.memories
    .filter((m) => m.botId === b.id)
    .map(({ id, text }) => ({ id, text }));
  const readySkills = new Map(
    app.skills
      .entries()
      .filter((s) => s.health === "ready")
      .map((s) => [s.id, s]),
  );
  const enabledSkills = (b.skillIds ?? [])
    .map((id) => readySkills.get(id))
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
    .map(({ id, name, description }) => ({ id, name, description }));
  const dispatchers = buildFrontDispatchers(app, l);
  const toolConnectors = l.data.connectors
    .filter((c) => c.tools !== undefined && mcpAllowed(c, b.id))
    .map((c) => ({ id: c.id, name: c.name, tools: c.tools }));
  const rules = l.data.rules
    .filter((r) => r.botId === b.id && r.enabled && r.confirmed)
    .map(({ id, name, match, assignee, herdrAgent, herdrModel, herdrThinkingLevel, herdrSpace, herdrWorktree, askFirst }) => ({
      id,
      name,
      match,
      assignee,
      ...(herdrAgent ? { herdrAgent } : {}),
      ...(herdrModel ? { herdrModel } : {}),
      ...(herdrThinkingLevel ? { herdrThinkingLevel } : {}),
      ...(herdrSpace ? { herdrSpace } : {}),
      ...(herdrWorktree ? { herdrWorktree: true } : {}),
      askFirst,
    }));
  const myTeams = teamsOfBot(l.data.teams, b.id).map((t) => ({
    id: t.id,
    name: t.name,
    memberBotIds: t.memberBotIds,
  }));
  const collaborators = listBotCollaborators(l.data.bots, l.data.teams, b.id).map((c) => ({
    id: c.id,
    name: c.name,
    relation: c.relation,
    teamIds: c.teams.map((t) => t.id),
    teamNames: c.teams.map((t) => t.name),
    ...(c.duty ? { duty: c.duty } : {}),
  }));
  const recentEnded = l.data.works
    .filter((w) => w.threadId === threadId && w.state === "ended")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 3)
    .map((w) => ({
      id: w.id,
      title: w.title,
      outcome: w.outcome ?? w.phase,
      folder: w.cwd,
      updatedAt: new Date(w.updatedAt).toISOString(),
    }));

  const approvalStatus = l.data.settings.permissions.herdrBotApproval === true ? "已开启" : "已关闭";
  const projectBriefs = formatProjectBotDocs(readProjectBotDocs(b.folders));
  const herdrSpaces = formatFrontHerdrSpaces(app, b);
  return [
    makeFrontStateSlice("memories", "essential 记忆", memories.length ? JSON.stringify(memories) : ""),
    makeFrontStateSlice("folders", "关联文件夹", b.folders.length ? JSON.stringify(b.folders) : ""),
    makeFrontStateSlice(
      "projectBriefs",
      "关联项目简介（BOT.md）",
      projectBriefs ? `\n${projectBriefs}` : "",
    ),
    makeFrontStateSlice(
      "enabledSkills",
      "已启用技能（仅可通过 skill_read 读取完整说明与附属资源）",
      enabledSkills.length ? JSON.stringify(enabledSkills) : "",
    ),
    makeFrontStateSlice("dispatchers", "派活对象", JSON.stringify(dispatchers)),
    makeFrontStateSlice(
      "toolConnectors",
      "工具连接器（connector_list / connector_call 可调）",
      toolConnectors.length ? JSON.stringify(toolConnectors) : "",
    ),
    makeFrontStateSlice("rules", "已确认规矩", rules.length ? JSON.stringify(rules) : ""),
    makeFrontStateSlice("teams", "所属团队", myTeams.length ? JSON.stringify(myTeams) : ""),
    makeFrontStateSlice(
      "collaborators",
      "可协作 Bot（可通过 bot_message 发消息）",
      collaborators.length ? JSON.stringify(collaborators) : "",
    ),
    makeFrontStateSlice(
      "herdrSpaces",
      "Herdr 空间（含主目录、附加文件夹与会话状态；派活传 herdrSpace，查详情调 herdr_space_inspect）",
      herdrSpaces.length ? JSON.stringify(herdrSpaces) : "",
    ),
    makeFrontStateSlice("herdrApproval", "Herdr 权限代审", `${approvalStatus}（共用开关，T3 Code 与 OpenCode Dev 权限代审：${approvalStatus}）`),
    makeFrontStateSlice("recentEnded", "近期已结束事项", recentEnded.length ? JSON.stringify(recentEnded) : ""),
  ];
}

export function renderFrontDynamicState(app: DeepBotApp, l: Readonly<Ledger>, b: Readonly<Bot>): string {
  const readySkills = new Map(
    app.skills
      .entries()
      .filter((s) => s.health === "ready")
      .map((s) => [s.id, s]),
  );
  const enabledSkills = (b.skillIds ?? [])
    .map((id) => readySkills.get(id))
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
    .map(({ id, name, description }) => ({ id, name, description }));
  const myTeams = teamsOfBot(l.data.teams, b.id).map((t) => ({
    id: t.id,
    name: t.name,
    memberBotIds: t.memberBotIds,
  }));
  const collaborators = listBotCollaborators(l.data.bots, l.data.teams, b.id).map((c) => ({
    id: c.id,
    name: c.name,
    relation: c.relation,
    teamIds: c.teams.map((t) => t.id),
    teamNames: c.teams.map((t) => t.name),
    ...(c.duty ? { duty: c.duty } : {}),
  }));
  const workspaceAgents = readWorkspaceAgents(b.workspace, b.instructions);
  const projectBriefs = formatProjectBotDocs(readProjectBotDocs(b.folders));
  const herdrSpaces = formatFrontHerdrSpaces(app, b);
  return [
    ...(workspaceAgents
      ? [`人设与工作要求（${workspaceAgents.path ?? "Bot 配置"}）：\n${workspaceAgents.content}`]
      : []),
    `essential 记忆：${JSON.stringify(l.data.memories.filter((m) => m.botId === b.id))}`,
    `关联文件夹：${JSON.stringify(b.folders)}`,
    ...(projectBriefs ? [`关联项目简介（BOT.md）：\n${projectBriefs}`] : []),
    `已启用技能（仅可通过 skill_read 读取完整说明与附属资源）：${JSON.stringify(enabledSkills)}`,
    `派活对象：${JSON.stringify(buildFrontDispatchers(app, l))}`,
    ...(herdrSpaces.length ? [`Herdr 空间：${JSON.stringify(herdrSpaces)}`] : []),
    `工具连接器（codemode / connector_call 可调）：${JSON.stringify(
      l.data.connectors
        .filter((c) => c.tools !== undefined && mcpAllowed(c, b.id))
        .map((c) => ({ id: c.id, name: c.name, tools: c.tools })),
    )}`,
    `已确认规矩：${JSON.stringify(
      l.data.rules.filter(
        (r) => r.botId === b.id && r.enabled && r.confirmed,
      ),
    )}`,
    `Herdr 权限代审：${l.data.settings.permissions.herdrBotApproval === true ? "已开启" : "已关闭"}`,
    `T3 Code 权限代审：${l.data.settings.permissions.herdrBotApproval === true ? "已开启" : "已关闭"}`,
    `OpenCode Dev 权限代审：${l.data.settings.permissions.herdrBotApproval === true ? "已开启" : "已关闭"}`,
    ...(myTeams.length ? [`所属团队：${JSON.stringify(myTeams)}`] : []),
    ...(collaborators.length ? [`可协作 Bot（可通过 bot_message 发消息）：${JSON.stringify(collaborators)}`] : []),
  ].join("\n");
}

export function buildFrontToolSet(app: DeepBotApp) {
  const shared = ((defineTool: typeof defineSharedTool) => [
      defineTool({
        name: "say",
        description:
          "立即发出一条聊天消息。仅当本条消息专门针对某一件具体事项汇报进展、告知异常/受阻或提醒用户处理时，传对应 workId（系统会自动附带轻量的事项动态标签）。普通聊天、闲聊或同时总结多件事项时不要传 workId；发起/追加/改派/取消的过程回执由对应 work_* 工具自动发出，无需再用 say 重复；最终成果交付必须用 work_review(accepted: true)，不能用 say 冒充交付。已发的消息无需在最终回答中重复",
        parameters: obj({
          text: str(),
          workId: opt(
            str({
              description:
                "可选：仅当本条消息专门汇报某一件事项的过程进展、异常/受阻或操作提醒时填写该事项 ID；普通回复、跨事项汇总或与特定事项无关的内容留空",
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          if (!args.text.trim()) throw new Error("回复内容不能为空");
          const work = args.workId ? await ownWork(app, api, args.workId) : undefined;
          const hostedImages = await app.prepareOutboundHostedImages({
            botId: b.id,
            text: args.text,
            ...(work ? { workId: work.id } : {}),
            conversationId: String(api.conversationId),
          });
          await app.sayMessage({
            botId: b.id,
            threadId: b.threadId,
            text: args.text,
            requestId: `say:${api.taskId}`,
            ...(work ? workMessageMeta(work, "receipt") : {}),
            ...(hostedImages ? { hostedImages } : {}),
          });
          return receiptOutput("消息已送达", true);
        },
      }),
      defineTool({
        name: "pass",
        description:
          "结束本轮。已有聊天回执或普通后台事件可直接结束。只有用户明确要求本次静默时，传 quietRequest 并照抄用户要求不回复的原话。",
        parameters: obj({ quietRequest: opt(str()) }),
        replay: "safe",
        execute: async ({ quietRequest }) => ({
          ...out("结束本轮"),
          details: { quietRequest: quietRequest?.trim() ?? "" },
          control: { terminate: true },
        }),
      }),
      defineTool({
        name: "react",
        description: "给一条用户消息添加表情回执，不另发消息",
        parameters: obj({ messageId: str(), emoji: str() }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          if (!args.emoji.trim()) throw new Error("表情不能为空");
          const target = await app.findMessage(args.messageId, b.threadId);
          if (target?.author.kind !== "person" || target.kind !== "text")
            throw new Error("表情只能回复当前单聊中的用户消息");
          await app.reactToMessage(b.threadId, args.messageId, args.emoji);
          return { ...receiptOutput("已回执", true), control: { terminate: true } };
        },
      }),
      defineTool({
        name: "work_projects",
        description: "查询指定 T3 Code 执行器上的项目。远端派活前先按目标实例的 ID 查询，用返回的项目 ID 填 work_start 或 work_reassign 的 t3ProjectId",
        parameters: obj({ assignee: str() }),
        replay: "safe",
        execute: async ({ assignee }) => out(await app.t3Projects(assignee)),
      }),
      defineTool({
        name: "work_start",
        description:
          "开事项交给后台；前台立即返回，长任务、代码与文件工作使用这个工具。负责人保持不变。reply 是发给用户的过程回执（系统会自动附带轻量的事项动态标签，无需再用 say 重复），用自己的话说明发起了什么事、完成后会告知。assignee：self（你的后台分身）或派活连接器的 id，见系统提示里的派活对象（本机 Herdr 为 herdr，远端 Herdr 机器为 herdr:<machine>，可按 id、machine、machineHost 匹配目标机器）。folder：本机派活时填关联文件夹路径，和项目无关不填在你的 workspace 里做；远端 Herdr（herdr:<machine>）派活时填该远端机器上的绝对路径或留空使用其默认目录，不要填本机路径。新开派单正文只发你的名字和安排的任务信息，不会自动附带用户原话；跨轮讨论后的事项，请把已确认结论整理写入 context，sourceMessageIds 仅用于路由与来源登记",
        parameters: obj({
          reply: str(),
          title: str(),
          goal: str(),
          criteria: opt(arr(str(), { description: "可选兼容字段，默认不填；不会自动拼入发给执行器的任务正文" })),
          scope: opt(str()),
          assignee: opt(str()),
          t3ProjectId: opt(str({ description: "从所选 T3 Code 实例查询到的项目 ID。另行使用 assignee 指定该实例" })),
          t3Provider: opt(str({ description: "可选：派给 T3 Code 时指定提供商（如 antigravity / Antigravity、claudeAgent、codex）；可单独指定、与 t3Model/t3ThinkingLevel 自由组合，省略时沿用 T3 Code 当前默认" })),
          t3Model: opt(str({ description: "可选：派给 T3 Code 时指定模型 ID（见派活对象的 t3Providers）；可单独指定或与 t3Provider/t3ThinkingLevel 组合，省略时沿用 T3 Code 当前默认，不要填 Bot 自己的模型" })),
          t3ThinkingLevel: opt(str({ description: "可选：派给 T3 Code 时指定思考等级（如 low、medium、high、xhigh、max，按目标模型支持的等级校验）；可单独指定或与 t3Provider/t3Model 组合，省略时沿用默认" })),
          t3ModelSelection: opt(
            obj(
              {
                instanceId: opt(str({ description: "T3 Code 提供方实例 ID，例如 antigravity、claudeAgent 或 codex" })),
                model: opt(str({ description: "T3 Code 模型 ID，例如 claude-opus-5-5" })),
                thinkingLevel: opt(str({ description: "可选思考等级，例如 low、medium、high、xhigh、max" })),
                options: opt(
                  arr(
                    obj({
                      id: str({ description: "选项 ID，例如 effort 或 reasoningEffort" }),
                      value: union([str(), bool()]),
                    }),
                  ),
                ),
              },
              {
                description:
                  "可选：结构化指定 T3 派活提供商/模型/选项（支持部分或全部填写；也可直接用 t3Provider、t3Model、t3ThinkingLevel）。全部省略时采用 T3 Code 默认设置，不要填 Bot 自己的模型",
              },
            ),
          ),
          t3RequireApproval: opt(bool({ description: "仅在用户明确要求此事项的 T3 操作都由本人审批时设为 true" })),
          opencodeProvider: opt(str({ description: "可选：派给 OpenCode Dev（assignee 为 opencode）时指定提供商 ID（如 google-ai-plan、opencode-go、opencode），省略时按 opencodeModel 或 OpenCode Dev 默认" })),
          opencodeModel: opt(str({ description: "可选：派给 OpenCode Dev 时指定模型 ID 或 providerID/modelID（参考派活对象的 opencodeModels），省略时沿用 OpenCode Dev 默认" })),
          opencodeThinkingLevel: opt(str({ description: "可选：派给 OpenCode Dev 时指定思考等级/variant（如 low、medium、high、xhigh、max，按目标模型支持的列表校验），省略时沿用默认" })),
          opencodeRequireApproval: opt(bool({ description: "仅在用户明确要求此事项的 OpenCode Dev 操作都由本人审批时设为 true" })),
          herdrAgent: opt(str({ description: "交给 Herdr（本机 herdr 或远端 herdr:<machine>）时启动的智能体 ID。用对应派活对象的 herdrAgents 查 ID。用户明确点名的 ID 即使未列出也照填，由 Herdr 尝试启动并回报结果。填了 herdrAgent、herdrModel、herdrThinkingLevel、herdrSpace 或 herdrWorktree 且未指定远端机器时可省略 assignee" })),
          herdrModel: opt(str({ description: "交给 Herdr（本机或远端）时智能体使用的模型（参考对应派活对象 herdrAgents 的 models），用户指定模型时照原样填写（如 gemini-4-neon、opus、gpt-6.2-sol）；省略用规矩或智能体的默认模型。派给 Herdr 后 DeepBot 在后台跟踪终端、完成时取回结果，事项显示在动态里，你不需要另开跟进事项或在前台等待" })),
          herdrThinkingLevel: opt(str({ description: "可选：交给 Herdr 时指定思考等级（如 low、medium、high、xhigh、max，按目标智能体与模型支持的 efforts 校验）；省略时沿用规矩或智能体默认" })),
          herdrSpace: opt(str({ description: "可选：派给 Herdr 时明确落入的目标空间 ID（如 hc:sp...）或精确空间名称（见动态状态里的「Herdr 空间」）。指定后线程直接落进该空间并自动携带该空间的全部附加文件夹（--add-dir）；省略时按 folder 自动匹配已有空间或新建正规空间" })),
          herdrWorktree: opt(bool({ description: "可选：派给 Herdr 时是否在独立 Git worktree 中运行（目录须为 Git 仓库），默认 false" })),
          folder: opt(str()),
          parentWorkId: opt(str()),
          sourceMessageIds: opt(arr(str())),
          context: opt(
            str({
              description:
                "前序对话中已确认的背景、方案细节或约束（如昨天讨论的结论），会随任务信息发给执行者",
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const { routineTriggered } = await runTrigger(app, api);
          return receiptOutput(
            await app.createWork(
              (await bot(app, api)).id,
              {
                ...args,
                ...(routineTriggered && !args.sourceMessageIds?.length ? { skipFallbackSources: true } : {}),
              },
              `tool:${api.taskId}`,
            ),
            true,
          );
        },
      }),
      defineTool({
        name: "work_detail",
        description: "读取事项派工、实时进度（T3 Code / OpenCode Dev 事项附带会话状态、运行中活动、排队消息与模型配置）、汇报和实际产物证据，查进度或验收前必读",
        parameters: obj({ workId: str() }),
        replay: "safe",
        execute: async (args, api) => {
          const w = await ownWork(app, api, args.workId);
          const l = await ledgerWithWork(app, w.id);
          const t3Progress = await app.inspectWorkT3Progress(w.id);
          return out({
            work: w,
            ...(t3Progress ? { t3Progress } : {}),
            executionLog: await app.executionLog(w.id),
            assignments: l.data.assignments.filter((a) => a.workId === w.id),
            reports: await app.detailReports(l.data.assignments.filter(a => a.workId === w.id).map(a => a.id), l),
            artifacts: l.data.artifacts.filter((a) => a.workId === w.id),
            attentions: l.data.attentions.filter((a) => a.workId === w.id),
          });
        },
      }),
      defineTool({
        name: "work_log",
        description:
          "分页读取后台分身 self 的真实工具调用和命令结果，before 为上一页游标，验收不能只信口头总结",
        parameters: obj({ workId: str(), before: opt(num()) }),
        replay: "safe",
        execute: async (args, api) => {
          await ownWork(app, api, args.workId);
          return out(await app.executionLog(args.workId, args.before));
        },
      }),
      defineTool({
        name: "work_send",
        description:
          "向当前派活对象转达补充或要求返工；T3 Code 的投递结果在事项进度中更新。事项已结束时以 text 作为最新确认的目标重新打开并派给原来的对象（重开派单正文只发你的名字、该最新目标，以及有才附上的最多一个最近真实相关产物，不附旧目标和用户原话）。若事项正在等待结构化提问，须用 question_answer 提交。响应用户消息时系统会自动发出带事项标题的回执，无需在工具返回后再重复发送；后台汇报自主答复时不要填 reply。不能代替用户批准权限",
        parameters: obj({
          workId: str(),
          text: str(),
          delivery: opt(oneOf(WORK_INPUT_DELIVERIES, {
            description: "给 Herdr Antigravity、T3 Code 或 OpenCode Dev 的进行中事项追加消息时，默认 queue 排队稍后处理；用户明确要求立即发送或现在插话时用 immediate（若当前执行器不支持该方式会自动降级并告知用户）。其他执行器沿用自身投递方式。",
            default: "queue",
          })),
          reply: opt(
            str({
              description:
                "可选：响应用户消息时用自己的话写给用户的简短回执（系统会自动附带事项标题，未填时用户触发的操作也会自动发一条状态回执；后台汇报自主答复时不要填）。追加到进行中事项时此时仅入队，请写已排队/待接收，不要宣称执行器已送达；重开已结束事项时说明已重开",
            }),
          ),
        }),
        replay: "safe",
        execute: (args, api) => workSendResult(app, args, api),
      }),
      defineTool({
        name: "work_cancel",
        description:
          "定向取消一件事，其余后台工作继续；必须先让用户确认要停止后才调用。取消进行中事项时系统会自动向用户发出带事项标题的状态回执，无需再重复发送",
        parameters: obj({
          workId: str(),
          reply: opt(
            str({
              description:
                "可选：用自己的话写给用户的简短取消回执（系统会自动附带事项标题，未填时对进行中事项也会自动发一条真实停止状态回执）。若需要等待停止确认（如 self 正在停止或远端 T3 Code 确认停止），不要宣称已停止",
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const preWork = await ownWork(app, api, args.workId);
          const { reportId, userTriggered } = await runTrigger(app, api);
          const ackRequestId = `work-cancel-ack:${api.taskId}`;
          const replyHostedImages = args.reply?.trim()
            ? await app.prepareOutboundHostedImages({
                botId: preWork.ownerBotId,
                text: args.reply.trim(),
                workId: preWork.id,
                conversationId: String(api.conversationId),
              })
            : undefined;
          const result = await app.mutateState(async (l, tx) => {
            await restoreWork(app, tx, l, preWork.ownerBotId, preWork.id);
            const current = l.data.works.find((w) => w.id === args.workId)!;
            await requireCurrentReport(app, tx, l, current, reportId);
            const wasOpen = current.state === "open";
            const alreadyAcked = Boolean(
              l.requests[ackRequestId] || l.data.messages.some((m) => m.requestId === ackRequestId),
            );
            await app.cancelWork(l, tx, args.workId);
            const acked = userTriggered || Boolean(args.reply?.trim());
            if (acked) {
              recordWorkReceipt(
                l,
                current,
                ackRequestId,
                wasOpen || alreadyAcked ? formatWorkReceipt("cancel", args.reply, current.progress)
                  : `事项此前已结束，当前状态：${current.progress}`,
                replyHostedImages,
              );
            }
            return { progress: current.progress, wasOpen, alreadyAcked, acked };
          });
          if (!result.wasOpen && !result.alreadyAcked) {
            return receiptOutput(
              result.acked
                ? `${result.progress}；事项此前已结束，已向用户发出说明，如无其他补充请调用 pass`
                : `${result.progress}；事项此前已结束（未向用户发送聊天消息；如在回复用户，请直接回复当前状态）`,
              result.acked || `事项此前已结束，当前状态：${result.progress}`,
            );
          }
          return receiptOutput(
            result.acked
              ? `${result.progress}；已向用户发出带事项标题的回执，如无其他需要说明请调用 pass，不要重复发送`
              : `${result.progress}（未向用户发送聊天消息；后台自主处理可直接 pass，如需告知用户请调用 say 并传 workId）`,
            result.acked || result.progress,
          );
        },
      }),
      defineTool({
        name: "work_reassign",
        description:
          "中途改派给 self 或另一个派活连接器，保留事项编号、产物、交接记录。响应用户消息时系统会自动发出带事项标题的回执，无需在工具返回后再重复发送；后台自主处理时不要填 reply",
        parameters: obj({
          workId: str(),
          assignee: str(),
          t3ProjectId: opt(str()),
          t3Provider: opt(str({ description: "可选：改派到 T3 Code 时指定提供商" })),
          t3Model: opt(str({ description: "可选：改派到 T3 Code 时指定模型 ID" })),
          t3ThinkingLevel: opt(str({ description: "可选：改派到 T3 Code 时指定思考等级" })),
          t3ModelSelection: opt(
            obj({
              instanceId: opt(str()),
              model: opt(str()),
              thinkingLevel: opt(str()),
              options: opt(arr(obj({ id: str(), value: union([str(), bool()]) }))),
            }),
          ),
          opencodeProvider: opt(str({ description: "可选：改派到 OpenCode Dev 时指定提供商 ID" })),
          opencodeModel: opt(str({ description: "可选：改派到 OpenCode Dev 时指定模型 ID 或 providerID/modelID" })),
          opencodeThinkingLevel: opt(str({ description: "可选：改派到 OpenCode Dev 时指定思考等级/variant" })),
          herdrAgent: opt(str({ description: "可选：改派到 Herdr（本机 herdr 或远端 herdr:<machine>）时默认保留原事项的 herdrAgent，仅需更换智能体时填写" })),
          herdrModel: opt(str({ description: "可选：改派到 Herdr 时默认保留原事项的 herdrModel，仅需更换模型时填写" })),
          herdrThinkingLevel: opt(str({ description: "可选：改派到 Herdr 时指定思考等级（如 low、medium、high、xhigh、max）；同智能体同模型省略时保留原思考等级" })),
          herdrSpace: opt(str({ description: "可选：改派到 Herdr 时指定目标空间 ID 或名称，省略时保留原事项空间" })),
          herdrWorktree: opt(bool({ description: "可选：改派到 Herdr 时指定是否使用独立 Git worktree" })),
          reply: opt(
            str({
              description:
                "可选：响应用户消息时用自己的话写给用户的简短回执（系统会自动附带事项标题，未填时用户触发的操作也会自动发一条状态回执；后台汇报自主答复时不要填）。此时新派工尚未被执行器接单，不要宣称执行器已收到",
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const w = await ownWork(app, api, args.workId);
          await app.ensureRemoteHerdrAvailable(args.assignee);
          if (args.assignee === "herdr" && (args.herdrAgent?.trim() || args.herdrModel?.trim() || args.herdrThinkingLevel?.trim())) {
            await app.ensureHerdrAgentCatalog(args.assignee, args.herdrAgent, w.cwd);
          }
          if ((args.assignee === "herdr" || args.assignee.startsWith("herdr:")) && args.herdrSpace?.trim()) {
            await app.refreshHerdrSpacesCache(true).catch(() => {});
          }
          const parsedT3Request = parseT3ModelRequest({
            t3Provider: args.t3Provider,
            t3Model: args.t3Model,
            t3ThinkingLevel: args.t3ThinkingLevel,
            t3ModelSelection: args.t3ModelSelection,
          });
          const resolvedT3 = hasT3ModelRequest(parsedT3Request)
            ? await app.resolveT3ModelForAssignee(args.assignee, {
                cwd: w.cwd,
                t3ProjectId: args.t3ProjectId,
                request: parsedT3Request!,
              })
            : undefined;
          const parsedOpenCodeRequest = parseOpenCodeModelRequest({
            opencodeProvider: args.opencodeProvider,
            opencodeModel: args.opencodeModel,
            opencodeThinkingLevel: args.opencodeThinkingLevel,
          });
          const resolvedOpenCode = hasOpenCodeModelRequest(parsedOpenCodeRequest)
            ? await app.resolveOpenCodeModelForAssignee(args.assignee, {
                request: parsedOpenCodeRequest!,
              })
            : undefined;
          const { reportId, userTriggered } = await runTrigger(app, api);
          const acked = userTriggered || Boolean(args.reply?.trim());
          const replyHostedImages = acked && args.reply?.trim()
            ? await app.prepareOutboundHostedImages({
                botId: w.ownerBotId,
                text: args.reply.trim(),
                workId: w.id,
                conversationId: String(api.conversationId),
              })
            : undefined;
          const progress = await app.mutateState(async (l, tx) => {
            await restoreWork(app, tx, l, w.ownerBotId, w.id);
            const current = l.data.works.find((item) => item.id === w.id)!;
            await requireCurrentReport(app, tx, l, current, reportId);
            await app.reassign(
              l,
              tx,
              w.id,
              args.assignee,
              `reassign:${api.taskId}`,
              args.t3ProjectId,
              args.herdrAgent !== undefined || args.herdrModel !== undefined || args.herdrThinkingLevel !== undefined || args.herdrSpace !== undefined || args.herdrWorktree !== undefined
                ? {
                    ...(args.herdrAgent !== undefined ? { herdrAgent: args.herdrAgent } : {}),
                    ...(args.herdrModel !== undefined ? { herdrModel: args.herdrModel } : {}),
                    ...(args.herdrThinkingLevel !== undefined ? { herdrThinkingLevel: args.herdrThinkingLevel } : {}),
                    ...(args.herdrSpace !== undefined ? { herdrSpace: args.herdrSpace } : {}),
                    ...(args.herdrWorktree !== undefined ? { herdrWorktree: args.herdrWorktree } : {}),
                  }
                : undefined,
              resolvedT3?.selection,
              resolvedOpenCode?.selection,
            );
            if (acked) {
              recordWorkReceipt(
                l,
                current,
                `work-reassign-ack:${api.taskId}`,
                formatWorkReceipt("reassign", args.reply, current.progress),
                replyHostedImages,
              );
            }
            return current.progress;
          });
          return receiptOutput(
            acked
              ? `${progress}；已向用户发出带事项标题的回执，如无其他需要说明请调用 pass，不要重复发送`
              : `${progress}（未向用户发送聊天消息；后台自主处理可直接 pass，如需告知用户请调用 say 并传 workId）`,
            acked || progress,
          );
        },
      }),
      defineTool({
        name: "work_review",
        description:
          "核对实际结果与证据后验收。accepted=true 时 reply 必填：读完结果后用自己的话回答用户原本的目标（答案、结论或产物位置），作为交付消息发出，随后 pass；false 时 feedback 写返工要求，最多两次",
        parameters: obj({
          workId: str(),
          accepted: bool(),
          checks: opt(arr(str())),
          reply: opt(str()),
          feedback: opt(str()),
        }),
        replay: "safe",
        execute: async (args, api) => {
          await ownWork(app, api, args.workId);
          const delivered = await app.reviewWork(
            args.workId,
            args.accepted,
            args.checks ?? [],
            (args.accepted ? args.reply : args.feedback) ?? "",
            `review:${api.taskId}`,
          );
          return receiptOutput(
            args.accepted
              ? "已验收并向用户交付，不要重复发送"
              : "已退回或标记失败",
            delivered || "事项已退回返工。",
          );
        },
      }),
      defineTool({
        name: "ask",
        description:
          "向用户提问，只有不能自行判断时使用；关联事项进入等你。不能自行批准提问",
        parameters: obj({
          question: str(),
          options: opt(arr(str())),
          workId: opt(str()),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          if (!args.question.trim()) throw new Error("提问内容不能为空");
          const target = await questionTarget(app, api, b, args.workId);
          const hostedImages = await app.prepareOutboundHostedImages({
            botId: b.id,
            text: args.question,
            ...(target ? { workId: target.workId } : {}),
            conversationId: String(api.conversationId),
          });
          await app.mutateState((l) => {
            const w = target && l.data.works.find(w => w.id === target.workId);
            if (target && (w?.state !== "open" || w.assignmentId !== target.assignmentId))
              throw new Error("派工已结束或已变更，请重新核对事项");
            app.openAttention(l, {
              id: `ask-tool:${api.taskId}`,
              botId: b.id,
              threadId: b.threadId,
              kind: "decision",
              question: args.question,
              options: args.options ?? [],
              ...(w
                ? {
                    workId: w.id,
                    ...(w.assignmentId ? { assignmentId: w.assignmentId } : {}),
                  }
                : {}),
            }, hostedImages);
            clearThreadActivity(l, b.threadId);
          });
          return {
            ...receiptOutput("提问已送达，等待用户", true),
            control: { terminate: true },
          };
        },
      }),
      defineTool({
        name: "question_answer",
        description:
          "当用户在当前单聊明确表达了对某道普通提问卡（非权限审批、非外部处理、非规矩确认）的选择时，将用户答复绑定到具体未决提问卡并提交。只可用于普通决策提问或 T3 结构化提问；权限审批、外部处理、规矩确认或有多道未决提问且未指明哪一道时，不要调用本工具，应请用户在原聊天卡片上点选或引用卡片回复。",
        parameters: obj({
          attentionId: str({ description: "要答复的待答提问卡片 ID" }),
          answers: union([map(arr(str())), str()], {
            description: "T3 结构化提问传 { [questionId]: [optionValue, ...] }；内部普通决策提问可传答复文字或单值映射",
          }),
          sourceMessageIds: arr(str(), { description: "同一会话中证明用户已明确表态的用户消息 ID 列表" }),
          reply: opt(str({ description: "可选：确认提交后发给用户的简短回执说明（仅在 T3 确认接受后才发送）" })),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          const result = await app.answerAttentionAsBot(b.id, args, String(api.taskId));
          if (result.status === "submitted_pending_confirmation" || result.status === "resolved_local") {
            return receiptOutput(result, true);
          }
          return receiptOutput(result, result.message);
        },
      }),
      defineTool({
        name: "herdr_permission_respond",
        description:
          "处理运行中 Herdr 事项的权限审批或选项提示。仅对本机 Herdr（assignee 为 herdr）且系统动态状态中「Herdr 权限代审」为「已开启」的事项，才可自主执行 approve（同意）/ reject（拒绝）/ select（单选或多选选项）；远端 Herdr（herdr:<machine>）的权限请求只能由用户本人审批，禁止代审；高风险或拿不准时调用 decision=\"escalate\" 转交用户到 Herdr 或审批卡片处理（不向 Herdr 发送任何按键）。支持 option（单选）、options（多选数组）、keys（原生按键序列，如 [\"space\",\"down\",\"space\",\"enter\"]）、text（文本输入，走 hc send --force）及 answers（结构化提问卡答案）。reason 必填，用于记录审计理由。",
        parameters: obj({
          workId: str({ description: "目标 Herdr 事项 ID" }),
          decision: str({ description: '处理决定："approve"（同意）、"reject"（拒绝）、"select"（选择选项）或 "escalate"（拿不准时转交用户处理）' }),
          reason: str({ description: "必填：本次代审或转交用户的简明理由（写入审计记录）" }),
          attentionId: opt(str({ description: "可选：处理结构化 Herdr 审批/提问卡片时指定对应的 attentionId" })),
          option: opt(str({ description: "可选：单个选项编号、按键字符或选项值/标签（如 \"1\"、\"y\"、\"批准\"）" })),
          options: opt(arr(str(), { description: "可选：多选选项列表（如 [\"1\", \"3\"] 或选项 value/label 数组）" })),
          keys: opt(arr(str(), { description: "可选：发送到 Herdr 终端的按键序列（1..20 个，如 [\"space\", \"down\", \"space\", \"enter\"]）" })),
          text: opt(str({ description: "可选：发送到 Herdr 终端的文本内容（走 hc send --force，不超过 2000 字符）" })),
          answers: opt(map(arr(str()), { description: "可选：回答结构化 Herdr 提问卡时按问题 ID 传入的答案映射 { [questionId]: [value, ...] }" })),
          message: opt(str({ description: "可选：仅 decision=\"escalate\" 时附带给用户的补充说明" })),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          if (
            args.decision !== "approve" &&
            args.decision !== "reject" &&
            args.decision !== "select" &&
            args.decision !== "escalate"
          ) {
            throw new Error('decision 仅支持 "approve"、"reject"、"select" 或 "escalate"');
          }
          const result = await app.respondHerdrPermissionAsBot(
            b.id,
            {
              workId: args.workId,
              decision: args.decision,
              reason: args.reason,
              ...(args.attentionId !== undefined ? { attentionId: args.attentionId } : {}),
              ...(args.option !== undefined ? { option: args.option } : {}),
              ...(args.options !== undefined ? { options: args.options } : {}),
              ...(args.keys !== undefined ? { keys: args.keys } : {}),
              ...(args.text !== undefined ? { text: args.text } : {}),
              ...(args.answers !== undefined ? { answers: args.answers } : {}),
              ...(args.message !== undefined ? { message: args.message } : {}),
            },
            String(api.taskId),
          );
          if (result.status === "escalated") {
            return receiptOutput(result, true);
          }
          return receiptOutput(result, result.summary);
        },
      }),
      defineTool({
        name: "t3_permission_respond",
        description:
          "处理运行中本机 T3 Code 事项的权限审批卡片。仅当系统动态状态中「T3 Code 权限代审」为「已开启」、卡片带 canBotApproveT3: true 且不属于高风险操作时，才可自主执行 approve（批准）或 reject（拒绝）；高风险操作（服务端会硬拦截 approve）、远端 T3 Code、要求全人工审批的事项或拿不准时调用 decision=\"escalate\" 转交用户在聊天卡片上处理。reason 必填，用于记录审计理由。",
        parameters: obj({
          workId: str({ description: "目标 T3 Code 事项 ID" }),
          decision: str({ description: '处理决定："approve"（批准）、"reject"（拒绝）或 "escalate"（高风险或拿不准时转交用户处理）' }),
          reason: str({ description: "必填：本次代审或转交用户的简明理由（写入审计记录）" }),
          attentionId: opt(str({ description: "可选：目标 T3 Code 审批卡片的 attentionId" })),
          message: opt(str({ description: "可选：仅 decision=\"escalate\" 时附带给用户的补充说明" })),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          if (args.decision !== "approve" && args.decision !== "reject" && args.decision !== "escalate") {
            throw new Error('decision 仅支持 "approve"、"reject" 或 "escalate"');
          }
          const result = await app.respondT3PermissionAsBot(
            b.id,
            {
              workId: args.workId,
              decision: args.decision,
              reason: args.reason,
              ...(args.attentionId !== undefined ? { attentionId: args.attentionId } : {}),
              ...(args.message !== undefined ? { message: args.message } : {}),
            },
            String(api.taskId),
          );
          if (result.status === "escalated") {
            return receiptOutput(result, true);
          }
          return receiptOutput(result, result.summary);
        },
      }),
      defineTool({
        name: "opencode_permission_respond",
        description:
          "处理运行中本机 OpenCode Dev 事项的权限审批卡片。仅当系统动态状态中「OpenCode Dev 权限代审」为「已开启」、卡片带 canBotApproveOpenCode: true 且不属于高风险操作时，才可自主执行 approve（批准）或 reject（拒绝）；高风险操作（服务端会硬拦截 approve）、要求全人工审批的事项或拿不准时调用 decision=\"escalate\" 转交用户在聊天卡片上处理。reason 必填，用于记录审计理由。",
        parameters: obj({
          workId: str({ description: "目标 OpenCode Dev 事项 ID" }),
          decision: str({ description: '处理决定："approve"（批准）、"reject"（拒绝）或 "escalate"（高风险或拿不准时转交用户处理）' }),
          reason: str({ description: "必填：本次代审或转交用户的简明理由（写入审计记录）" }),
          attentionId: opt(str({ description: "可选：目标 OpenCode Dev 审批卡片的 attentionId" })),
          message: opt(str({ description: "可选：仅 decision=\"escalate\" 时附带给用户的补充说明" })),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          if (args.decision !== "approve" && args.decision !== "reject" && args.decision !== "escalate") {
            throw new Error('decision 仅支持 "approve"、"reject" 或 "escalate"');
          }
          const result = await app.respondOpenCodePermissionAsBot(
            b.id,
            {
              workId: args.workId,
              decision: args.decision,
              reason: args.reason,
              ...(args.attentionId !== undefined ? { attentionId: args.attentionId } : {}),
              ...(args.message !== undefined ? { message: args.message } : {}),
            },
            String(api.taskId),
          );
          if (result.status === "escalated") {
            return receiptOutput(result, true);
          }
          return receiptOutput(result, result.summary);
        },
      }),
      defineTool({
        name: "route_propose",
        description: "将用户提出的以后规矩复述为可确认卡片，用户确认后才生效。keywords 填 [\"*\"] 表示所有事项。用户说以后默认用 Herdr（本机 herdr 或远端 herdr:<machine>）的某个空间、智能体、模型、思考等级或 worktree 时，填对应 assignee 并填 herdrSpace、herdrAgent、herdrModel、herdrThinkingLevel、herdrWorktree，之后匹配的事项默认按它们启动",
        parameters: obj({
          name: str(),
          keywords: arr(str()),
          assignee: str(),
          herdrAgent: opt(str({ description: "assignee 为 herdr 或 herdr:<machine> 时默认启动的智能体 ID，优先取对应派活对象的 herdrAgents。用户明确点名的 ID 可照填" })),
          herdrModel: opt(str({ description: "assignee 为 herdr 或 herdr:<machine> 时默认模型，仅在用户指定时填写" })),
          herdrThinkingLevel: opt(str({ description: "assignee 为 herdr 或 herdr:<machine> 时默认思考等级（如 low、medium、high、xhigh、max），仅在用户指定时填写" })),
          herdrSpace: opt(str({ description: "assignee 为 herdr 或 herdr:<machine> 时默认落入的目标空间 ID（如 hc:sp...）或精确空间名称" })),
          herdrWorktree: opt(bool({ description: "assignee 为 herdr 时是否默认使用独立 Git worktree" })),
          askFirst: bool(),
          directory: opt(str()),
          category: opt(str()),
          sourceMessageId: opt(str()),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          await app.ensureRemoteHerdrAvailable(args.assignee);
          if (args.assignee === "herdr" && (args.herdrAgent?.trim() || args.herdrModel?.trim() || args.herdrThinkingLevel?.trim())) {
            await app.ensureHerdrAgentCatalog(args.assignee, args.herdrAgent, args.directory);
          }
          await app.mutateState((l) => {
            const sourceMessageId = args.sourceMessageId ?? l.data.messages
              .findLast((m) => m.threadId === b.threadId && m.author.kind === "person")?.id;
            const r: RouteRule = {
              id: `rule:${api.taskId}`,
              botId: b.id,
              name: args.name,
              match: {
                keywords: args.keywords,
                ...(args.directory ? { directory: args.directory } : {}),
                ...(args.category ? { category: args.category } : {}),
              },
              assignee: args.assignee,
              ...(args.herdrAgent?.trim() ? { herdrAgent: args.herdrAgent.trim() } : {}),
              ...(args.herdrModel?.trim() ? { herdrModel: args.herdrModel.trim() } : {}),
              ...(args.herdrThinkingLevel?.trim() ? { herdrThinkingLevel: args.herdrThinkingLevel.trim() } : {}),
              ...(args.herdrSpace?.trim() ? { herdrSpace: args.herdrSpace.trim() } : {}),
              ...(args.herdrWorktree === true ? { herdrWorktree: true } : {}),
              askFirst: args.askFirst,
              enabled: false,
              confirmed: false,
              ...(sourceMessageId !== undefined ? { sourceMessageId } : {}),
            };
            app.validateRule(l, r);
            const matchedSpace = r.herdrSpace
              ? app.herdrSpacesCached().find((s) => s.id === r.herdrSpace || s.spaceKey === r.herdrSpace || s.name === r.herdrSpace)
              : undefined;
            const spacePart = r.herdrSpace ? `空间「${matchedSpace?.name ?? r.herdrSpace}」` : undefined;
            const herdrParts = [spacePart, r.herdrAgent, r.herdrModel, r.herdrThinkingLevel, r.herdrWorktree ? "独立 worktree" : undefined]
              .filter(Boolean)
              .map((part) => ` · ${part}`)
              .join("");
            app.openAttention(l, {
              id: `rule-confirm:${api.taskId}`,
              botId: b.id,
              threadId: b.threadId,
              kind: "rule",
              question: `确认新规矩：${r.name}\n匹配 ${args.keywords.some((k) => k.trim() === "*") ? "所有事项" : args.keywords.join("、")}${r.match.directory ? `（目录 ${r.match.directory}）` : ""} → ${app.assigneeName(l, r.assignee)}${herdrParts}${r.askFirst ? "，每次先问你" : ""}`,
              options: ["确认", "取消"],
              rule: r,
            });
            clearThreadActivity(l, b.threadId);
          });
          return {
            ...receiptOutput("已提出规矩，等用户确认", true),
            control: { terminate: true },
          };
        },
      }),
      defineTool({
        name: "herdr_space_close",
        description: "响应用户要求，为关闭指定 Herdr 空间发起确认卡片。用户本人在卡片上点击「关闭空间」后才会真正关闭该空间及其内全部终端；不要代答或提前宣称已关闭。只删单个线程时继续用 herdr_agent_close，无需发确认卡。",
        parameters: obj({
          space: str({ description: "要关闭的 Herdr 空间 ID（如 hc:sp...）或精确空间名称" }),
        }),
        replay: "safe",
        execute: async (args, api) => {
          if (!(await runTrigger(app, api)).userMessageBatch) throw new Error("只能响应用户消息请求关闭 Herdr 空间");
          const b = await bot(app, api);
          const resolved = await app.resolveHerdrSpace({ space: args.space }, true);
          if (resolved.ambiguous?.length) {
            throw new Error(`存在多个同名空间「${args.space}」，请改用空间 ID：${resolved.ambiguous.map((s) => `${s.name}(${s.id})`).join("、")}`);
          }
          const target = resolved.matched;
          if (!target) throw new Error(`找不到 Herdr 空间：${args.space}`);
          const activeCount = target.counts.working + target.counts.blocked;
          await app.mutateState((l) => {
            const idempotencyKey = `herdr-space-close:${api.taskId}`;
            if (l.data.attentions.some((a) => a.id === idempotencyKey)) return;
            const owner = l.data.bots.find((candidate) => candidate.id === b.id);
            if (!owner) throw new Error("Bot 不存在");
            app.assertBotExecutable(owner);
            if (l.data.attentions.some((a) => a.state === "open" && a.botId === b.id && a.herdrSpaceClose?.spaceId === target.id)) {
              return;
            }
            app.openAttention(l, {
              id: idempotencyKey,
              botId: b.id,
              threadId: b.threadId,
              kind: "approval",
              question: `确认关闭 Herdr 空间「${target.name}」？`,
              options: ["关闭空间", "取消"],
              herdrSpaceClose: {
                spaceId: target.id,
                name: target.name,
                ...(target.folder ? { folder: target.folder } : {}),
                ...(target.extraDirs.length ? { extraDirs: [...target.extraDirs] } : {}),
                paneCount: target.counts.total,
                activeCount,
              },
            });
            clearThreadActivity(l, b.threadId);
          });
          return {
            ...receiptOutput("等待用户在卡片上确认，尚未关闭空间", true),
            control: { terminate: true },
          };
        },
      }),
      defineTool({
        name: "folder_remember",
        description:
          "用户让你记住一个工作文件夹（项目目录）时调用；之后和它有关的事项在那里做",
        parameters: obj({ path: str() }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          const status = `已关联文件夹：${await app.setFolder(b.id, args.path, true)}`;
          return receiptOutput(status, status);
        },
      }),
      defineTool({
        name: "folder_forget",
        description: "用户不再需要某个关联文件夹时调用",
        parameters: obj({ path: str() }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          const status = `已解除文件夹关联：${await app.setFolder(b.id, args.path, false)}`;
          return receiptOutput(status, status);
        },
      }),
      defineTool({
        name: "project_bot_md",
        description:
          '直接读写当前 Bot 关联项目文件夹根目录的 BOT.md（仅允许操作关联文件夹根目录的 BOT.md，严禁写其他任何路径；写入受 200 行 / 12000 字篇幅上限约束，超出将拒绝并说明原因）。支持 action："read"（读取内容与段落目录）、"create"（新建，已存在则拒绝）、"replace"（整体替换）、"update_section"（按 Markdown 标题段落局部更新，可选 createIfMissing 追加新段落）。写入成功后返回改动摘要。规范：对关联项目有新认识或发现信息过时时，可直接用本工具改 BOT.md，改完在聊天里告诉用户改了什么；如果关联项目缺少 BOT.md，请调用 work_start 派后台阅读项目并生成第一版。',
        parameters: obj({
          action: oneOf(PROJECT_BOT_MD_ACTIONS, {
            description: '操作类型："read"（读取）、"create"（新建）、"replace"（整体替换）、"update_section"（按段落更新）',
          }),
          folder: opt(
            str({
              description: "关联项目文件夹的根目录绝对路径；若当前 Bot 仅关联了 1 个文件夹可省略",
            }),
          ),
          path: opt(
            str({
              description: "可选：显式指定 BOT.md 路径（必须严格位于已关联项目文件夹根目录且文件名为 BOT.md，其他路径会被拒绝）",
            }),
          ),
          section: opt(
            str({
              description: '仅 update_section 必填：目标 Markdown 标题（可写纯标题如 "当前状态" 或带 # 级别如 "## 当前状态"）',
            }),
          ),
          content: opt(
            str({
              description: "create / replace / update_section 必填：要写入的 Markdown 内容（update_section 可带标题行或只传段落正文）",
            }),
          ),
          createIfMissing: opt(
            bool({
              description: "仅 update_section 可选：找不到目标段落时是否追加到文档末尾，默认 false",
            }),
          ),
        }),
        execute: async (args, api) => {
          const b = await bot(app, api);
          const l = await app.ledgerSnapshot();
          const result = await executeProjectBotMd({
            folders: b.folders,
            allowFileWrite: l.data.settings.permissions.files,
            input: {
              action: args.action,
              folder: args.folder,
              path: args.path,
              section: args.section,
              content: args.content,
              createIfMissing: args.createIfMissing,
            },
          });
          if (result.action === "read") {
            return out(result);
          }
          return receiptOutput(result, result.summary);
        },
      }),
      defineTool({
        name: "memory_set",
        description:
          "保存或更新有用户消息依据的 essential 长期事实；同类事实变更时传入原 id 覆盖更新而非重复新增；不要记录凭据",
        parameters: obj({
          id: opt(str()),
          text: str(),
          sourceMessageIds: arr(str()),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          if (!args.sourceMessageIds.length) {
            throw new Error("记忆必须引用当前会话的真实用户消息");
          }
          const resolvedSources = await Promise.all(
            args.sourceMessageIds.map((id) => app.findMessage(id, b.threadId)),
          );
          if (resolvedSources.some((m) => !m || m.threadId !== b.threadId || m.author.kind !== "person")) {
            throw new Error("记忆必须引用当前会话的真实用户消息");
          }
          await app.mutateState((l) => {
            app.saveMemory(l, {
              id: args.id ?? `memory:${api.taskId}`,
              botId: b.id,
              text: args.text,
              sourceMessageIds: args.sourceMessageIds,
            });
          });
          return receiptOutput("记忆已保存", `已记住：${args.text.trim()}`);
        },
      }),
      defineTool({
        name: "memory_forget",
        description: "删除已过时、错误或用户要求忘掉的长期记忆",
        parameters: obj({ id: str() }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          await app.mutateState(l => app.forgetMemory(l, args.id, b.id));
          return receiptOutput("记忆已删除", "已删除这条记忆。");
        },
      }),
      defineTool({
        name: "routine_list",
        description: "列出当前 Bot 自己的例行（含 ID、名称、任务、触发方式、关联上游事项实时状态与结算状态），据此按条定位；同名且无法确定时先问用户",
        parameters: obj({}),
        execute: async (_args, api) => {
          const b = await bot(app, api);
          const l = await app.ledgerSnapshot();
          const worksById = new Map(l.data.works.filter(w => w.ownerBotId === b.id).map(w => [w.id, w]));
          return out(
            l.data.routines
              .filter(r => r.botId === b.id)
              .map(r => {
                if (!isWorkDoneTrigger(r.trigger)) return r;
                const work = worksById.get(r.trigger.workId);
                return {
                  ...r,
                  upstreamWork: work
                    ? {
                        id: work.id,
                        title: work.title,
                        state: work.state,
                        phase: work.phase,
                        ...(work.outcome ? { outcome: work.outcome } : {}),
                      }
                    : { id: r.trigger.workId, missing: true },
                };
              }),
          );
        },
      }),
      defineTool({
        name: "routine_delete",
        description: "响应用户要求，为当前 Bot 的单条例行发永久删除确认卡。传准确的例行 ID，用户本人选择删除后才执行",
        parameters: obj({ routineId: str() }),
        replay: "safe",
        execute: async (args, api) => {
          if (!(await runTrigger(app, api)).userMessageBatch) throw new Error("只能响应用户消息请求删除例行");
          const b = await bot(app, api);
          await app.mutateState(l => {
            const idempotencyKey = `routine-delete:${api.taskId}`;
            if (l.data.attentions.some(a => a.id === idempotencyKey)) return;
            const owner = l.data.bots.find(candidate => candidate.id === b.id);
            if (!owner) throw new Error("Bot 不存在");
            app.assertBotExecutable(owner);
            const routine = l.data.routines.find(r => r.id === args.routineId && r.botId === b.id);
            if (!routine) throw new Error("例行不存在或不属于当前 Bot");
            const { id, name, prompt } = routine;
            if (l.data.attentions.some(a => a.state === "open" && a.botId === b.id &&
              a.routineDeletion?.id === id && a.routineDeletion.name === name && a.routineDeletion.prompt === prompt)) {
              return;
            }
            app.openAttention(l, {
              id: idempotencyKey,
              botId: b.id,
              threadId: b.threadId,
              kind: "approval",
              question: `永久删除例行「${name}」？`,
              options: ["删除", "取消"],
              routineDeletion: { id, name, prompt },
            });
            clearThreadActivity(l, b.threadId);
          });
          return {
            ...receiptOutput("等待用户在卡片上确认，尚未删除", true),
            control: { terminate: true },
          };
        },
      }),
      defineTool({
        name: "routine_set",
        description:
          '创建/更新例行。支持两种触发方式：triggerType="schedule"（定时，传 nextRunAt 与可选 intervalMs；桌面关掉后重启补跑一次）或 triggerType="work_done"（等待指定未结束事项验收完成后一次性唤醒接力，传 workId，不支持 nextRunAt/intervalMs）',
        parameters: obj({
          id: opt(str({ description: "更新已有例行时传入原 ID；新建省略" })),
          name: str(),
          prompt: str({ description: "触发后要执行或判断的任务说明" }),
          enabled: bool(),
          triggerType: opt(str({ description: '触发方式："schedule"（定时，默认）或 "work_done"（等待指定事项验收完成后一次性触发）' })),
          nextRunAt: opt(str({ description: "仅 schedule 必填：ISO 日期（含时区）或毫秒时间戳字符串" })),
          intervalMs: opt(num({ description: "仅 schedule 可选：重复间隔（毫秒，至少 1000）；省略为一次性定时" })),
          workId: opt(str({ description: "仅 work_done 必填：要等待的上游事项 ID（须属于当前 Bot 且尚未结束）" })),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          const inferredType = args.triggerType ?? (args.workId !== undefined ? "work_done" : "schedule");
          if (inferredType !== "schedule" && inferredType !== "work_done") {
            throw new Error('triggerType 仅支持 "schedule" 或 "work_done"');
          }
          let trigger: Routine["trigger"];
          if (inferredType === "work_done") {
            if (args.nextRunAt !== undefined || args.intervalMs !== undefined) {
              throw new Error("事件触发型例行不支持定时时间或重复间隔，且固定为一次性触发");
            }
            const workId = args.workId?.trim() ?? "";
            if (!workId) throw new Error("事件触发型例行需要指定上游事项 workId");
            trigger = { kind: "work_done", workId };
          } else {
            if (args.workId !== undefined) {
              throw new Error("定时例行不能同时指定上游事项 workId");
            }
            const rawNext = args.nextRunAt?.trim() ?? "";
            if (!rawNext) throw new Error("例行需要有效的名称、提示和时间，重复间隔至少一秒");
            const nextRunAt = /^\d+$/.test(rawNext) ? Number(rawNext) : Date.parse(rawNext);
            trigger = {
              kind: "schedule",
              nextRunAt,
              ...(args.intervalMs !== undefined ? { intervalMs: args.intervalMs } : {}),
            };
          }
          const r: Routine = {
            id: args.id ?? `routine:${api.taskId}`,
            botId: b.id,
            name: args.name,
            prompt: args.prompt,
            enabled: args.enabled,
            trigger,
          };
          let upstreamTitle: string | undefined;
          await app.mutateState(l => {
            app.saveRoutine(l, r);
            if (isWorkDoneTrigger(r.trigger)) {
              const targetWorkId = r.trigger.workId;
              upstreamTitle = l.data.works.find(w => w.id === targetWorkId && w.ownerBotId === b.id)?.title;
            }
          });
          if (isWorkDoneTrigger(r.trigger)) {
            const summary = r.enabled && upstreamTitle
              ? `已保存接力例行「${r.name}」，等待事项「${upstreamTitle}」验收完成后一次性触发。`
              : `已保存接力例行「${r.name}」${r.enabled ? "，当前已启用" : "，当前已停用"}。`;
            return receiptOutput(r, summary);
          }
          return receiptOutput(r, `已保存例行「${r.name}」${r.enabled ? "，当前已启用" : "，当前已停用"}。`);
        },
      }),
      defineTool({
        name: "history_search",
        description:
          "检索当前 Bot 的历史聊天原文和历史事项（含自动压缩前的早期对话细节、messageId、旧事项 workId 与产物路径）",
        parameters: obj({
          query: opt(
            str({
              description:
                "检索关键词，多个词以空格分隔（任一命中即返回），留空返回最近记录",
            }),
          ),
          scope: opt(
            str({
              description: "检索范围：all（默认）、messages 或 works",
            }),
          ),
          limit: opt(
            num({
              description: "每类最多返回条数，默认 10，最大 30",
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          const l = await app.ledgerSnapshot();
          const scope =
            args.scope === "messages" || args.scope === "works"
              ? args.scope
              : "all";
          const limit = Math.min(30, Math.max(1, Math.trunc(args.limit ?? 10)));
          const terms = (args.query ?? "")
            .trim()
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
          const match = (text: string) =>
            !terms.length || terms.some((t) => text.toLowerCase().includes(t));
          const messages =
            scope === "works"
              ? undefined
              : (await app.searchThreadMessages(b.threadId, terms, limit))
                  .map((m) => ({
                    id: m.id,
                    author: m.author.kind,
                    createdAt: new Date(m.createdAt).toISOString(),
                    text: m.text.slice(0, 600),
                    ...(m.files?.length ? { savedFiles: m.files.map(file => file.name) } : {}),
                    ...(m.workId ? { workId: m.workId } : {}),
                    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
                  }));
          const artifactsByWork = new Map<string, Artifact[]>();
          if (scope !== "messages") {
            for (const a of l.data.artifacts) {
              const list = artifactsByWork.get(a.workId);
              if (list) list.push(a); else artifactsByWork.set(a.workId, [a]);
            }
          }
          const matches = (w: Work, artifacts: readonly Artifact[]) => match([
            w.title, w.goal, w.progress, w.cwd,
            ...artifacts.flatMap((a) => [a.name, a.path ?? "", a.url ?? "", a.text ?? ""]),
          ].join("\n"));
          const found: { w: Work; artifacts: readonly Artifact[] }[] = [];
          if (scope !== "messages") {
            for (const w of l.data.works.filter((w) => w.ownerBotId === b.id).sort((a, b) => b.updatedAt - a.updatedAt)) {
              const artifacts = artifactsByWork.get(w.id) ?? [];
              if (found.length < limit && matches(w, artifacts)) found.push({ w, artifacts });
            }
            // Archived works are older than the ones in the ledger, so they only fill what is left.
            if (found.length < limit) for await (const { work, artifacts } of archivedWorks(app, b.id)) {
              if (matches(work, artifacts)) found.push({ w: work, artifacts });
              if (found.length >= limit) break;
            }
          }
          const works = scope === "messages" ? undefined : found.map(({ w, artifacts }) => ({
            id: w.id,
            title: w.title,
            state: w.state,
            outcome: w.outcome ?? w.phase,
            folder: w.cwd,
            updatedAt: new Date(w.updatedAt).toISOString(),
            artifacts: artifacts.map((a) => ({
              name: a.name,
              ...(a.path ? { path: a.path } : {}),
              ...(a.url ? { url: a.url } : {}),
            })),
          }));
          return out({
            ...(messages ? { messages } : {}),
            ...(works ? { works } : {}),
          });
        },
      }),
      defineTool({
        name: "current_time",
        description: "读取本机当前时间，设置例行时使用",
        parameters: obj({}),
        replay: "safe",
        execute: async () =>
          out({
            iso: new Date().toISOString(),
            local: new Date().toString(),
            now: Date.now(),
          }),
      }),
      defineTool({
        name: "bot_message",
        description:
          "向同团队成员或所管辖成员 Bot 发送协作消息。仅在需要分工、请求协助或同步关键结果时使用；收到协作消息后按需处理，避免礼貌性确认或无意义来回互发",
        parameters: obj({
          targetBotId: str({ description: "目标 Bot 的编号（从「可协作 Bot」列表中获取）" }),
          text: str({ description: "发送给目标 Bot 的清晰协作内容" }),
          teamId: opt(str({ description: "可选：当双方同属多个团队时指定团队编号" })),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          const result = await app.deliverBotMessage({
            senderBotId: b.id,
            targetBotId: args.targetBotId,
            text: args.text,
            ...(args.teamId !== undefined ? { teamId: args.teamId } : {}),
            taskId: String(api.taskId),
          });
          return out(result);
        },
      }),
      defineTool({
        name: "skill_read",
        description:
          "读取当前 Bot 已启用技能的 SKILL.md 完整说明或技能包内的附属文件/目录列表（默认读取 SKILL.md；传 path: \".\" 或子目录路径可列出文件）",
        parameters: obj({
          skillId: str({ description: "已启用技能的 ID" }),
          path: opt(str({ description: "技能目录内的相对路径，默认 SKILL.md；传 . 可列出技能包目录文件" })),
          startLine: opt(num({ description: "起始行号（从 1 开始），默认 1" })),
          maxLines: opt(num({ description: "最多读取行数，默认 400，上限 800" })),
        }),
        replay: "safe",
        execute: async (args, api) => {
          const b = await bot(app, api);
          if (!b.skillIds?.includes(args.skillId)) {
            throw new Error("该技能未对当前 Bot 启用或已被移除");
          }
          return out(
            await app.skills.readSkillResource(args.skillId, args.path, args.startLine, args.maxLines),
          );
        },
      }),
    ])(defineSharedTool);
  const extension = defineExtension({
    name: "deepbot.front",
    hooks: [
      hook(GenerationTask, {
        afterRun: async (run, api, context) => {
          await finishTurnReceipt(app, run, api, context);
          return undefined;
        },
        beforeRequest: async (_request, api) => {
          await app.applyForegroundTurnLimit(api.conversationId, api.taskId);
          return undefined;
        },
      }),
    ],
    sections: [
      section("deepbot_state", async (input, context) => {
        await app.refreshHerdrSpacesCache().catch(() => {});
        const l = await app.readLedger(input.read, context);
        if (!l) return undefined;
        const thread = l.data.threads.find(
          (t) => t.conversationId === String(input.conversationId),
        );
        const b = l.data.bots.find((x) => x.threadId === thread?.id);
        if (!b) return undefined;
        return renderFrontDynamicState(app, l, b);
      }),
    ],
    tools: shared.map((tool) => ({ ...tool.piTool, executionMode: "sequential" as const })),
  });
  return {
    extension,
    bridgeFactories: shared.map((tool) => tool.toBridge) as BridgeToolFactory[],
  };
}
export function buildWorkerToolSet(app: DeepBotApp) {
  async function assignment(api: { conversationId: string | number }) {
    const l = await app.ledgerSnapshot();
    const a = l.data.assignments.find(
      (a) =>
        a.assignee === "self" && a.sessionRef?.conversationId === String(api.conversationId) &&
        isCurrentAssignment(l, a),
    );
    if (!a) throw new Error("派工已结束");
    return a;
  }
  const shared = ((defineTool: typeof defineSharedTool) => [
      defineTool({
        name: "report_progress",
        description: "更新事项进度，不向用户刷消息",
        parameters: obj({ text: str() }),
        replay: "safe",
        execute: async (args, api) => {
          const a = await assignment(api);
          await app.acceptReport({
            id: `worker-progress:${api.taskId}`,
            assignmentId: a.id,
            kind: "progress",
            text: args.text,
            createdAt: Date.now(),
          });
          return out("进度已更新");
        },
      }),
      defineTool({
        name: "report_question",
        description:
          "向负责人询问，负责人能回答时自行回复，否则问用户。本轮暂停，收到回答继续",
        parameters: obj({ question: str() }),
        replay: "safe",
        execute: async (args, api) => {
          const a = await assignment(api);
          await app.acceptReport({
            id: `worker-question:${api.taskId}`,
            assignmentId: a.id,
            kind: "question",
            text: args.question,
            createdAt: Date.now(),
          });
          return { ...out("等待负责人答复"), control: { terminate: true } };
        },
      }),
      defineTool({
        name: "record_artifact",
        description:
          "登记已经生成的真实文件/链接/文字产物，文件会计算 hash，负责人验收时复核",
        parameters: obj({
          path: opt(str()),
          url: opt(str()),
          text: opt(str()),
        }),
        replay: "safe",
        execute: async (args, api) =>
          out(
            await app.addArtifact(
              (await assignment(api)).id,
              args,
              String(api.taskId),
            ),
          ),
      }),
      defineTool({
        name: "pass_wait",
        description: "已有待答问题或待批准动作时结束本轮等待，收到答复自动继续",
        parameters: obj({}),
        replay: "safe",
        execute: async (_args, api) => {
          const a = await assignment(api);
          const l = await app.ledgerSnapshot();
          const work = l.data.works.find((w) => w.id === a.workId);
          if (
            work?.phase !== "waiting" &&
            !l.data.attentions.some(
              (q) => q.assignmentId === a.id && q.state === "open",
            )
          )
            throw new Error("没有待答问题或待批准动作，请继续执行或提交结果");
          return { ...out("等待答复"), control: { terminate: true } };
        },
      }),
  ])(defineSharedTool);
  const extension = defineExtension({
    name: "deepbot.worker",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api) => {
          try {
            await assignment(api);
            if (call.name !== "write" && call.name !== "edit") return undefined;
            const rawPath = typeof call.arguments?.path === "string" ? call.arguments.path : "";
            const wctx = await app.workingContext(String(api.conversationId));
            const safePath = await allowedPath(
              { ...wctx, roots: [...wctx.roots, app.tmpFolder()] },
              rawPath,
            );
            return { arguments: { ...call.arguments, path: safePath } };
          } catch (error) {
            return { block: errorMessage(error) };
          }
        },
      }),
    ],
    tools: [
      ...shared.map(item => item.piTool),
      defineTool({
        name: "handoff",
        description:
          "长任务跨阶段时归档当前上下文并携带交接摘要重新开始，保留已确认的关键结论与文件路径",
        parameters: obj({
          summary: str({
            description: "下一阶段继续执行所需的经过核实的事实、已完成改动、文件路径与下一步计划",
          }),
        }),
        executionMode: "sequential",
        replay: "safe",
        execute: async (args, api) => {
          await assignment(api);
          const summary = args.summary.trim();
          if (!summary) throw new Error("交接摘要不能为空");
          return {
            ...out("已归档当前阶段上下文，携带交接摘要继续执行"),
            control: {
              handoff: `阶段交接摘要（前序探索细节已归档，请基于以下经过核实的结论继续完成剩余目标）：\n${summary}`,
            },
          };
        },
      }),
      defineTool({
        name: "explore",
        description:
          "启动只读探索子代理检索分析大型代码库或目录，保持主上下文精简；子代理只能读取文件与运行只读查找命令，不能修改文件",
        parameters: obj({
          task: str({
            description: "需要探索的具体问题、检索目标与期望返回的信息（如文件路径、行号、调用链）",
          }),
          cwd: opt(
            str({
              description: "可选的探索起始目录，必须在已允许的工作目录内；默认事项目录",
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const a = await assignment(api);
          const wctx = await app.workingContext(String(api.conversationId));
          let targetCwd = a.brief.cwd;
          if (args.cwd?.trim()) {
            targetCwd = await allowedPath(wctx, args.cwd.trim());
            if (!(await stat(targetCwd)).isDirectory()) {
              throw new Error(`探索目录不是文件夹：${args.cwd}`);
            }
          }
          const l = await app.ledgerSnapshot();
          const executor = l.data.settings.executor;
          const childId = await api.commit(async (tx) => {
            const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
            if (existing !== undefined) return existing.id;
            const created = await tx.createConversation({
              ownership: { kind: "task", taskId: api.taskId },
            });
            await configure(tx, created.id, {
              model: app.executorModel(a.brief, executor),
              thinkingLevel: executor.thinkingLevel === "off" ? "off" : "low",
              cwd: targetCwd,
              maxTurns: 24,
              extensions: [app.codingTools],
              tools: (app.codingTools.tools ?? []).filter(
                (t) => t.name === "read" || t.name === "bash",
              ),
              instructions:
                "你是只读代码探索子代理。只使用 read 和只读 bash 命令（如 rg、fd、find、ls、git status/diff/log）快速定位信息。" +
                "严禁修改、创建或删除任何文件，也不要运行安装或有副作用的命令。完成后直接给出精炼准确的结论、文件路径和关键行号。",
            });
            return created.id;
          }, context);
          await api.details({ conversationId: String(childId), cwd: targetCwd }, context);
          const child = (await api.conversation(childId, context))!;
          const settled = await (
            await child.submit(
              { type: "input", content: args.task, requestId: `explore:${api.taskId}` },
              context,
            )
          ).wait(context);
          if (settled.status !== "done" || settled.type !== "input") {
            const reason = "reason" in settled ? settled.reason : settled.status;
            throw new Error(`探索子代理未完成：${reason}`);
          }
          const entry = await api.commit((tx) => tx.entry(settled.answer), context);
          const msg = entry?.model?.[0];
          const summary = msg?.role === "assistant" ? textOf(msg.content).trim() : "";
          if (!summary) throw new Error("探索子代理未返回有效结论");
          return out(summary);
        },
      }),
    ],
  });
  return {
    extension,
    bridgeFactories: shared.map(item => item.toBridge) as BridgeToolFactory[],
  };
}
