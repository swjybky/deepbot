import type { Tx } from "@earendil-works/pi-durable";
import type {
  Attention,
  AttentionAnswerSource,
  HostMessage,
  HostedMessageImage,
  Message,
  RemoteAnswers,
  RemoteQuestion,
} from "../protocol.ts";
import {
  actionKey,
  addMessage,
  changed,
  clearThreadActivity,
  queueInput,
  touchWork,
  workMessageMeta,
  type Ledger,
} from "../work/ledger.ts";
import { validateT3Answers } from "../connectors/t3-questions.ts";
import { isHighRiskT3Approval } from "../connectors/t3-approvals.ts";
import { T3CodeConnector } from "../connectors/t3code.ts";
import { OpenCodeConnector } from "../connectors/opencode.ts";
import { HerdrDispatch } from "../connectors/herdr-dispatch.ts";
import { parseHerdrMachine } from "../connectors/herdr-agents.ts";
import {
  guestMayAnswer,
  isShareAnswerableAttention,
  ownerOnly,
  personAuthor,
  shareUnavailable,
  triggerRequester,
  type GuestPrincipal,
} from "../multihost/share-access.ts";
import type { DeepBotApp } from "./app.ts";

export function formatBotAnswerReceipt(confirmedAt: number, confirmedValue: string, customReply?: string): string {
  const d = new Date(confirmedAt);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const custom = customReply?.trim() ?? "";
  if (!custom) return `已按你 ${hhmm} 的确认在提问卡选择「${confirmedValue}」`;
  return custom.includes(confirmedValue) ? custom : `${custom}（已选择「${confirmedValue}」）`;
}

export function answerSourceLabel(a: Attention): string {
  switch (a.answeredVia?.kind) {
    case "t3":
      return "T3 Code 界面";
    case "herdr":
      return "Herdr 终端";
    case "opencode":
      return "OpenCode Dev 界面";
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

export async function applyLocalAttentionResolution(
  app: DeepBotApp,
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
  if (a.herdrSpaceClose) {
    const target = a.herdrSpaceClose;
    let text = `已取消关闭 Herdr 空间「${target.name}」`;
    if (approved) {
      try {
        await app.closeHerdrSpace(target.spaceId);
        text = `已关闭 Herdr 空间「${target.name}」`;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        text = `关闭 Herdr 空间「${target.name}」失败：${detail}`;
      }
    }
    addMessage(l, {
      threadId: a.threadId,
      author: { kind: "bot", id: a.botId },
      kind: "notice",
      text,
      requestId: `herdr-space-close-answer:${a.id}`,
    });
    return;
  }
  if (a.routineDeletion) {
    const target = a.routineDeletion;
    const routine = l.data.routines.find(r => r.id === target.id && r.botId === a.botId);
    let text = "已取消删除例行";
    if (approved && routine?.name === target.name && routine.prompt === target.prompt) {
      app.deleteRoutine(l, a.botId, target.id);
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
      app.saveRule(l, a.rule);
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
    const externalReport = reportId && (await app.reportOwner(tx, l, reportId)) === a.assignmentId ? reportId : undefined;
    const assignment = l.data.assignments.find((x) => x.id === a.assignmentId);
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
      await app.assign(
        l,
        tx,
        w,
        a.options[0] ?? "self",
        `${inputId}:approved`,
        { kind: "new" },
      );
    else if (a.id.startsWith("dispatch:")) await app.cancelWork(l, tx, w.id);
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

export async function answerAttention(
  app: DeepBotApp,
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
  if (a.herdrSpaceClose && (source.type !== "attention.reply" || (value !== "关闭空间" && value !== "取消"))) {
    throw new Error("请在关闭空间确认卡片上选择关闭空间或取消");
  }
  const approved = a.routineDeletion
    ? value === "删除"
    : a.herdrSpaceClose
      ? value === "关闭空间"
      : /^(同意|批准|确认|继续|允许|yes|approve|approved)$/i.test(value.trim()) ||
        (a.id.startsWith("dispatch:") && value === a.options[0]);
  if (a.remoteRequest) {
    let answers = source.type === "attention.reply" ? source.answers : undefined;
    const reportId = a.id.slice("report-attention:".length);
    const active = l.data.assignments.find(assignment => assignment.id === a.assignmentId && assignment.state === "running");
    const executorLabel = a.remoteRequest.executor?.label ?? "T3 Code";
    if (a.remoteRequest.kind === "external") throw new Error(`请打开 ${executorLabel} 处理此请求`);
    if (!active || !app.dispatchers.get(active.assignee)?.respondRequest) throw new Error(`${executorLabel} 请求已失效`);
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
    l.effects.push({
      id: inputId,
      kind: "remote-reply",
      assignmentId: active.id,
      text: value,
      reportId,
      ...(answers ? { answers } : {}),
      ...(guest ? { shareGrantId: guest.grantId } : {}),
    });
    changed(l);
    return;
  }
  await applyLocalAttentionResolution(app, l, tx, a, value, inputId, approved, answeredVia);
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

export async function answerAttentionAsBot(
  app: DeepBotApp,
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
  const preSnapshot = await app.ledgerSnapshot();
  const preBot = preSnapshot.data.bots.find(b => b.id === botId);
  if (!preBot) throw new Error("Bot 不存在");
  app.assertBotExecutable(preBot);
  const archivedMessages = new Map<string, Message>();
  const loadMessage = async (id: string) => {
    if (archivedMessages.has(id)) return archivedMessages.get(id);
    const live = preSnapshot.data.messages.find(m => m.id === id && m.threadId === preBot.threadId);
    if (live) {
      archivedMessages.set(id, live);
      return live;
    }
    const found = await app.findMessage(id, preBot.threadId);
    if (found) archivedMessages.set(id, found);
    return found;
  };
  for (const id of new Set([...uniqueSourceIds, ...(preSnapshot.activeSources?.[preBot.threadId] ?? [])])) {
    const m = await loadMessage(id);
    if (m?.replyTo) await loadMessage(m.replyTo);
  }
  const preAttention = preSnapshot.data.attentions.find((item) => item.id === args.attentionId);
  const replyHostedImages = args.reply?.trim()
    ? await app.prepareOutboundHostedImages({
        botId,
        text: args.reply.trim(),
        ...(preAttention?.workId ? { workId: preAttention.workId } : {}),
        userMessageIds: uniqueSourceIds,
      })
    : undefined;
  return app.mutateState(async (l, tx) => {
    const bot = l.data.bots.find(b => b.id === botId);
    if (!bot) throw new Error("Bot 不存在");
    app.assertBotExecutable(bot);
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
      const principal = app.multihost.principalForGuestMessage(message);
      if (!guestMayAnswer(principal, a)) throw ownerOnly();
      guestSource = principal;
    }
    if (guestSource && !guestSources.some(message => uniqueSourceIds.includes(message.id))) throw ownerOnly();
    if (a.herdrSpaceClose) {
      throw new Error("关闭 Herdr 空间必须由你本人在卡片上操作");
    }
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
      if (!active || !app.dispatchers.get(active.assignee)?.respondRequest) throw new Error("T3 Code 请求已失效");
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
    await applyLocalAttentionResolution(app, l, tx, a, chosenValue, `bot-answer:${a.id}`, approved, answeredVia);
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
        ...workMessageMeta(work, "receipt", a.workId),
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

export type RespondHerdrPermissionArgs = {
  workId: string;
  decision: "approve" | "reject" | "select" | "escalate";
  reason: string;
  attentionId?: string;
  option?: string;
  options?: string[];
  keys?: string[];
  text?: string;
  answers?: RemoteAnswers;
  message?: string;
};

export type RespondHerdrPermissionResult =
  | {
      status: "escalated";
      workId: string;
      summary: string;
      deliveredToChat: true;
    }
  | {
      status: "submitted";
      workId: string;
      decision: "approve" | "reject" | "select";
      actionSummary: string;
      summary: string;
      screenAfter?: string;
    };

function resolveHerdrQuestionAnswers(
  questions: RemoteQuestion[],
  args: Pick<RespondHerdrPermissionArgs, "answers" | "option" | "options" | "text">,
): RemoteAnswers {
  if (args.answers !== undefined) {
    return validateT3Answers(questions, args.answers);
  }
  if (questions.length !== 1) {
    throw new Error("多题 Herdr 提问卡必须通过 answers 按问题 ID 提交答复");
  }
  const rawOptions = (args.options ?? []).map((item) => item.trim()).filter(Boolean);
  const rawSelections = rawOptions.length > 0
    ? rawOptions
    : args.option?.trim()
      ? [args.option.trim()]
      : args.text?.trim()
        ? [args.text.trim()]
        : [];
  if (!rawSelections.length) {
    throw new Error("回答 Herdr 提问卡必须提供 answers、options 或 option");
  }
  const question = questions[0]!;
  const mapped = rawSelections.map((selected) => {
    const byValue = question.options.find((opt) => opt.value === selected);
    if (byValue) return byValue.value;
    const byLabel = question.options.find((opt) => opt.label === selected);
    if (byLabel) return byLabel.value;
    return selected;
  });
  return validateT3Answers(questions, { [question.id]: mapped });
}

function resolveHerdrApprovalValue(
  options: ("批准" | "拒绝")[],
  args: Pick<RespondHerdrPermissionArgs, "decision" | "option" | "options">,
): "批准" | "拒绝" {
  let chosen: "批准" | "拒绝" | undefined;
  if (args.decision === "approve") {
    chosen = "批准";
  } else if (args.decision === "reject") {
    chosen = "拒绝";
  } else if (args.decision === "select") {
    const raw = args.option?.trim() || (args.options ?? []).map((item) => item.trim()).find(Boolean) || "";
    if (/^(批准|同意|确认|允许|approve|yes)$/i.test(raw)) chosen = "批准";
    else if (/^(拒绝|不同意|取消|reject|no)$/i.test(raw)) chosen = "拒绝";
    else if (raw === "批准" || raw === "拒绝") chosen = raw;
  }
  if (!chosen || !options.includes(chosen)) {
    throw new Error("Herdr 审批卡仅支持批准或拒绝");
  }
  return chosen;
}

function parseCachedHerdrPermResult(
  raw: string,
  args: Pick<RespondHerdrPermissionArgs, "workId" | "decision" | "reason">,
): RespondHerdrPermissionResult {
  try {
    const parsed = JSON.parse(raw) as RespondHerdrPermissionResult;
    if (parsed && typeof parsed === "object" && (parsed.status === "submitted" || parsed.status === "escalated")) {
      return parsed;
    }
  } catch {
  }
  if (args.decision === "escalate") {
    return {
      status: "escalated",
      workId: args.workId,
      summary: `已转交用户处理 Herdr 权限：${args.reason.trim()}`,
      deliveredToChat: true,
    };
  }
  return {
    status: "submitted",
    workId: args.workId,
    decision: args.decision,
    actionSummary: "已提交",
    summary: `Bot 代审 Herdr 权限：${args.reason.trim()}`,
  };
}

function recordHerdrBotApproval(l: Ledger, workId: string, assignmentId: string, summary: string) {
  const work = l.data.works.find((w) => w.id === workId);
  if (!work) return;
  work.botApprovals = [...(work.botApprovals ?? []), summary].slice(-20);
  work.progress = summary;
  if (
    work.state === "open" &&
    !l.data.attentions.some(
      (item) => (item.assignmentId === assignmentId || item.workId === work.id) && item.state === "open",
    )
  ) {
    work.phase = "running";
  }
  touchWork(l, work.id);
}

export async function respondHerdrPermissionAsBot(
  app: DeepBotApp,
  botId: string,
  args: RespondHerdrPermissionArgs,
  taskId: string,
): Promise<RespondHerdrPermissionResult> {
  const reason = args.reason?.trim() ?? "";
  if (!reason) throw new Error("必须填写处理原因 reason");
  if (
    args.decision !== "approve" &&
    args.decision !== "reject" &&
    args.decision !== "select" &&
    args.decision !== "escalate"
  ) {
    throw new Error('decision 仅支持 "approve"、"reject"、"select" 或 "escalate"');
  }
  const taskKey = `herdr-perm:${taskId}`;
  const pre = await app.ledgerSnapshot();
  const preBot = pre.data.bots.find((b) => b.id === botId);
  if (!preBot) throw new Error("Bot 不存在");
  app.assertBotExecutable(preBot);
  if (pre.requests[taskKey]) {
    return parseCachedHerdrPermResult(pre.requests[taskKey]!, args);
  }
  const preWork = pre.data.works.find((w) => w.id === args.workId && w.ownerBotId === preBot.id);
  if (!preWork || preWork.state !== "open") {
    throw new Error("事项不存在、不属于当前 Bot 或已结束");
  }
  const preAssignment = pre.data.assignments.find(
    (a) => a.id === preWork.assignmentId && a.workId === preWork.id && a.state === "running",
  );
  if (!preAssignment) {
    throw new Error("事项当前没有运行中的活动派工");
  }
  const isHerdrConnector = (l: Readonly<Ledger>, assignee: string) =>
    assignee === "herdr" ||
    app.dispatchers.get(assignee) instanceof HerdrDispatch ||
    l.data.connectors.some((c) => c.id === assignee && Boolean(c.herdr));
  const remoteMachineOf = (l: Readonly<Ledger>, assignee: string): string | undefined => {
    const dispatcher = app.dispatchers.get(assignee);
    if (dispatcher instanceof HerdrDispatch && dispatcher.machine) return dispatcher.machine;
    return l.data.connectors.find((c) => c.id === assignee)?.herdr?.machine ?? parseHerdrMachine(assignee);
  };
  if (!isHerdrConnector(pre, preAssignment.assignee)) {
    throw new Error("仅支持处理 Herdr 事项的权限审批");
  }
  const preRemoteMachine = remoteMachineOf(pre, preAssignment.assignee);
  if (args.decision !== "escalate") {
    if (preRemoteMachine) {
      throw new Error(`远端 Herdr（${preRemoteMachine}）的权限请求只能由用户本人审批，不能由 Bot 自主代审，请转交用户本人处理`);
    }
    if (pre.data.settings.permissions.herdrBotApproval !== true) {
      throw new Error("「允许 Bot 自主代审 Herdr 权限」开关已关闭，Herdr 权限审批必须由用户本人处理");
    }
  }

  if (args.decision === "escalate") {
    return app.mutateState((l) => {
      const bot = l.data.bots.find((b) => b.id === botId);
      if (!bot) throw new Error("Bot 不存在");
      app.assertBotExecutable(bot);
      if (l.requests[taskKey]) return parseCachedHerdrPermResult(l.requests[taskKey]!, args);
      const work = l.data.works.find((w) => w.id === args.workId && w.ownerBotId === bot.id);
      if (!work || work.state !== "open") throw new Error("事项不存在、不属于当前 Bot 或已结束");
      const assignment = l.data.assignments.find(
        (a) => a.id === work.assignmentId && a.workId === work.id && a.state === "running",
      );
      if (!assignment) throw new Error("事项当前没有运行中的活动派工");
      if (!isHerdrConnector(l, assignment.assignee)) throw new Error("仅支持处理 Herdr 事项的权限审批");
      const machine = remoteMachineOf(l, assignment.assignee);
      const machinePrefix = machine ? `[${machine}] ` : "";

      work.phase = "waiting";
      work.progress = `${machinePrefix}等待你处理 Herdr 权限：${reason}`;
      touchWork(l, work.id);

      const hasOpenCard = l.data.attentions.some(
        (a) =>
          a.workId === work.id &&
          a.assignmentId === assignment.id &&
          a.state === "open" &&
          a.remoteRequest &&
          a.remoteRequest.kind !== "external",
      );
      const whereHint = hasOpenCard ? "对应的审批卡片或 Herdr 窗口" : "Herdr 窗口";
      const extra = args.message?.trim();
      const summary = extra
        ? `${machinePrefix}「${work.title}」的 Herdr 权限请求需要你处理（原因：${reason}）。${extra} 请到${whereHint}处理。`
        : `${machinePrefix}「${work.title}」的 Herdr 权限请求需要你处理（原因：${reason}），请到${whereHint}处理。`;

      addMessage(l, {
        threadId: work.threadId,
        author: { kind: "bot", id: bot.id },
        kind: "text",
        text: summary,
        ...workMessageMeta(work, "receipt"),
        requestId: `herdr-perm-escalate:${taskId}`,
      });
      clearThreadActivity(l, work.threadId);
      const result: RespondHerdrPermissionResult = {
        status: "escalated",
        workId: work.id,
        summary,
        deliveredToChat: true,
      };
      l.requests[taskKey] = JSON.stringify(result);
      changed(l);
      return result;
    });
  }

  const dispatcher = app.dispatchers.get(preAssignment.assignee);
  if (!dispatcher) throw new Error("Herdr 执行器当前不可用");
  if (!preAssignment.sessionRef) throw new Error("Herdr 派工缺少会话引用");

  const openRemoteCards = pre.data.attentions.filter(
    (item) =>
      item.workId === preWork.id &&
      item.assignmentId === preAssignment.id &&
      item.state === "open" &&
      item.remoteRequest &&
      item.remoteRequest.kind !== "external",
  );
  let targetAttention: Attention | undefined;
  if (args.attentionId?.trim()) {
    const requestedId = args.attentionId.trim();
    const found = pre.data.attentions.find(
      (item) => item.id === requestedId && item.workId === preWork.id && item.botId === preBot.id,
    );
    if (!found) throw new Error(`未找到对应的 Herdr 审批/提问卡片：${requestedId}`);
    if (found.state !== "open") throw new Error("该 Herdr 审批/提问卡片已处理");
    if (found.assignmentId !== preAssignment.id) throw new Error("该卡片不属于当前运行中的派工");
    if (!found.remoteRequest || found.remoteRequest.kind === "external") {
      throw new Error("该外部请求不能由 Bot 代审，请转交用户处理");
    }
    targetAttention = found;
  } else if (openRemoteCards.length === 1) {
    targetAttention = openRemoteCards[0];
  } else if (openRemoteCards.length > 1) {
    throw new Error("当前事项存在多张未决的 Herdr 审批/提问卡片，请指定 attentionId");
  }

  if (targetAttention?.remoteRequest && dispatcher.respondRequest) {
    if (targetAttention.replyPending) throw new Error("该卡片答复正在提交中");
    const reportId = targetAttention.id.startsWith("report-attention:")
      ? targetAttention.id.slice("report-attention:".length)
      : targetAttention.id;
    let displayValue: string;
    let answers: RemoteAnswers | undefined;
    if (targetAttention.remoteRequest.kind === "question") {
      answers = resolveHerdrQuestionAnswers(targetAttention.remoteRequest.questions, args);
      displayValue = targetAttention.remoteRequest.questions
        .flatMap((question) =>
          answers![question.id]!.map(
            (answer) => question.options.find((option) => option.value === answer)?.label ?? answer,
          ),
        )
        .join(" / ") || "已提交答复";
    } else if (targetAttention.remoteRequest.kind === "approval") {
      displayValue = resolveHerdrApprovalValue(targetAttention.remoteRequest.options, args);
    } else {
      throw new Error("该外部请求不能由 Bot 代审，请转交用户处理");
    }
    const res = await dispatcher.respondRequest(preAssignment.sessionRef, reportId, {
      inputId: `bot-herdr-perm:${taskId}`,
      value: displayValue,
      ...(answers ? { answers } : {}),
    });
    if ("error" in res) {
      throw new Error(res.error);
    }
    const auditText = targetAttention.remoteRequest.kind === "question"
      ? `Bot 代审 Herdr 提问（${res.value}）：${reason}`
      : `Bot 代审 Herdr 权限（${res.value}）：${reason}`;
    return app.mutateState((l) => {
      if (l.requests[taskKey]) return parseCachedHerdrPermResult(l.requests[taskKey]!, args);
      const card = l.data.attentions.find((item) => item.id === targetAttention!.id);
      if (card && card.state === "open") {
        card.state = "resolved";
        card.value = res.value;
        card.answeredVia = { kind: "bot", messageIds: [] };
        delete card.replyPending;
      }
      recordHerdrBotApproval(l, preWork.id, preAssignment.id, auditText);
      const result: RespondHerdrPermissionResult = {
        status: "submitted",
        workId: preWork.id,
        decision: args.decision as "approve" | "reject" | "select",
        actionSummary: res.value,
        summary: auditText,
      };
      l.requests[taskKey] = JSON.stringify(result);
      changed(l);
      return result;
    });
  }

  if (!dispatcher.respondHerdrPermission) {
    throw new Error("当前 Herdr 执行器不支持终端权限代审");
  }
  const decision = args.decision;
  const res = await dispatcher.respondHerdrPermission(preAssignment.sessionRef, {
    decision,
    ...(args.option !== undefined ? { option: args.option } : {}),
    ...(args.options !== undefined ? { options: args.options } : {}),
    ...(args.keys !== undefined ? { keys: args.keys } : {}),
    ...(args.text !== undefined ? { text: args.text } : {}),
    reason,
  });
  if (!res.ok) {
    throw new Error(res.error);
  }
  const decisionLabel = decision === "approve" ? "同意" : decision === "reject" ? "拒绝" : "选择选项";
  const summary = `Bot 代审 Herdr 权限（${decisionLabel} · ${res.actionSummary}）：${reason}`;
  return app.mutateState((l) => {
    if (l.requests[taskKey]) return parseCachedHerdrPermResult(l.requests[taskKey]!, args);
    recordHerdrBotApproval(l, preWork.id, preAssignment.id, summary);
    const result: RespondHerdrPermissionResult = {
      status: "submitted",
      workId: preWork.id,
      decision,
      actionSummary: res.actionSummary,
      summary,
      ...(res.screenAfter ? { screenAfter: res.screenAfter } : {}),
    };
    l.requests[taskKey] = JSON.stringify(result);
    changed(l);
    return result;
  });
}
export type RespondT3PermissionArgs = {
  workId: string;
  decision: "approve" | "reject" | "escalate";
  reason: string;
  attentionId?: string;
  message?: string;
};

export type RespondT3PermissionResult =
  | {
      status: "escalated";
      workId: string;
      summary: string;
      deliveredToChat: true;
    }
  | {
      status: "submitted";
      workId: string;
      decision: "approve" | "reject";
      actionSummary: string;
      summary: string;
    };

function parseCachedT3PermResult(
  raw: string,
  args: Pick<RespondT3PermissionArgs, "workId" | "decision" | "reason">,
): RespondT3PermissionResult {
  try {
    const parsed = JSON.parse(raw) as RespondT3PermissionResult;
    if (parsed && typeof parsed === "object" && (parsed.status === "submitted" || parsed.status === "escalated")) {
      return parsed;
    }
  } catch {
  }
  if (args.decision === "escalate") {
    return {
      status: "escalated",
      workId: args.workId,
      summary: `已转交用户处理 T3 Code 权限：${args.reason.trim()}`,
      deliveredToChat: true,
    };
  }
  return {
    status: "submitted",
    workId: args.workId,
    decision: args.decision,
    actionSummary: args.decision === "approve" ? "批准" : "拒绝",
    summary: `Bot 代审 T3 Code 权限：${args.reason.trim()}`,
  };
}

export async function respondT3PermissionAsBot(
  app: DeepBotApp,
  botId: string,
  args: RespondT3PermissionArgs,
  taskId: string,
): Promise<RespondT3PermissionResult> {
  const reason = args.reason?.trim() ?? "";
  if (!reason) throw new Error("必须填写处理原因 reason");
  if (args.decision !== "approve" && args.decision !== "reject" && args.decision !== "escalate") {
    throw new Error('decision 仅支持 "approve"、"reject" 或 "escalate"');
  }
  const taskKey = `t3-perm:${taskId}`;
  const pre = await app.ledgerSnapshot();
  const preBot = pre.data.bots.find((b) => b.id === botId);
  if (!preBot) throw new Error("Bot 不存在");
  app.assertBotExecutable(preBot);
  if (pre.requests[taskKey]) {
    return parseCachedT3PermResult(pre.requests[taskKey]!, args);
  }
  const preWork = pre.data.works.find((w) => w.id === args.workId && w.ownerBotId === preBot.id);
  if (!preWork || preWork.state !== "open") {
    throw new Error("事项不存在、不属于当前 Bot 或已结束");
  }
  const preAssignment = pre.data.assignments.find(
    (a) => a.id === preWork.assignmentId && a.workId === preWork.id && a.state === "running",
  );
  if (!preAssignment) {
    throw new Error("事项当前没有运行中的活动派工");
  }
  const isT3Connector = (l: Readonly<Ledger>, assignee: string) =>
    assignee === "t3code" ||
    app.dispatchers.get(assignee) instanceof T3CodeConnector ||
    l.data.connectors.some((c) => c.id === assignee && Boolean(c.t3 || c.remoteT3));
  const isRemoteT3Connector = (l: Readonly<Ledger>, assignee: string) =>
    l.data.connectors.some((c) => c.id === assignee && Boolean(c.remoteT3)) || assignee.startsWith("t3-remote-");
  if (!isT3Connector(pre, preAssignment.assignee)) {
    throw new Error("仅支持处理 T3 Code 事项的权限审批");
  }

  const openApprovalCards = pre.data.attentions.filter(
    (item) =>
      item.workId === preWork.id &&
      item.assignmentId === preAssignment.id &&
      item.state === "open" &&
      item.remoteRequest?.kind === "approval",
  );
  let targetAttention: Attention | undefined;
  if (args.attentionId?.trim()) {
    const requestedId = args.attentionId.trim();
    const found = pre.data.attentions.find(
      (item) => item.id === requestedId && item.workId === preWork.id && item.botId === preBot.id,
    );
    if (!found) throw new Error(`未找到对应的 T3 Code 审批卡片：${requestedId}`);
    if (found.state !== "open") throw new Error("该 T3 Code 审批卡片已处理");
    if (found.assignmentId !== preAssignment.id) throw new Error("该卡片不属于当前运行中的派工");
    if (found.remoteRequest?.kind !== "approval") {
      throw new Error("仅支持处理 T3 Code 权限审批卡片；普通提问请用 question_answer，外部请求请由用户在 T3 Code 处理");
    }
    targetAttention = found;
  } else if (openApprovalCards.length === 1) {
    targetAttention = openApprovalCards[0];
  } else if (openApprovalCards.length > 1) {
    throw new Error("当前事项存在多张未决的 T3 Code 审批卡片，请指定 attentionId");
  } else if (args.decision !== "escalate") {
    throw new Error("当前事项没有待处理的 T3 Code 权限审批卡片");
  }

  if (args.decision !== "escalate") {
    if (isRemoteT3Connector(pre, preAssignment.assignee) || Boolean(targetAttention?.remoteRequest?.executor?.machine)) {
      throw new Error("远端 T3 Code 的权限请求只能由用户本人审批，不能由 Bot 自主代审，请转交用户本人处理");
    }
    if (pre.data.settings.permissions.herdrBotApproval !== true) {
      throw new Error("「允许 Bot 自主代审执行器权限」开关已关闭，T3 Code 权限审批必须由用户本人处理");
    }
    if (preWork.t3RequireApproval === true) {
      throw new Error("该事项要求全部 T3 Code 操作由用户本人审批，禁止 Bot 代审");
    }
    if ((preWork.requestedBy ?? "me") !== "me" || preWork.guestTouched === true) {
      throw new Error("共享访客发起或参与的事项禁止 Bot 代审权限，必须由主人本人在卡片上确认");
    }
    if (
      args.decision === "approve" &&
      targetAttention?.remoteRequest?.kind === "approval" &&
      isHighRiskT3Approval(targetAttention.remoteRequest.risk)
    ) {
      const reasons = targetAttention.remoteRequest.risk?.reasons?.join("；") || "高风险或无法验证安全边界";
      throw new Error(`该 T3 Code 权限请求属于高风险操作（${reasons}），禁止 Bot 自动批准，请调用 decision="escalate" 转交用户本人处理`);
    }
  }

  if (args.decision === "escalate") {
    return app.mutateState((l) => {
      const bot = l.data.bots.find((b) => b.id === botId);
      if (!bot) throw new Error("Bot 不存在");
      app.assertBotExecutable(bot);
      if (l.requests[taskKey]) return parseCachedT3PermResult(l.requests[taskKey]!, args);
      const work = l.data.works.find((w) => w.id === args.workId && w.ownerBotId === bot.id);
      if (!work || work.state !== "open") throw new Error("事项不存在、不属于当前 Bot 或已结束");
      const assignment = l.data.assignments.find(
        (a) => a.id === work.assignmentId && a.workId === work.id && a.state === "running",
      );
      if (!assignment) throw new Error("事项当前没有运行中的活动派工");
      if (!isT3Connector(l, assignment.assignee)) throw new Error("仅支持处理 T3 Code 事项的权限审批");
      work.phase = "waiting";
      work.progress = `等待你处理 T3 Code 权限：${reason}`;
      touchWork(l, work.id);

      const hasOpenCard = l.data.attentions.some(
        (a) =>
          a.workId === work.id &&
          a.assignmentId === assignment.id &&
          a.state === "open" &&
          a.remoteRequest?.kind === "approval",
      );
      const whereHint = hasOpenCard ? "聊天中的审批卡片或 T3 Code" : "T3 Code";
      const extra = args.message?.trim();
      const summary = extra
        ? `「${work.title}」的 T3 Code 权限请求需要你处理（原因：${reason}）。${extra} 请在${whereHint}处理。`
        : `「${work.title}」的 T3 Code 权限请求需要你处理（原因：${reason}），请在${whereHint}处理。`;

      addMessage(l, {
        threadId: work.threadId,
        author: { kind: "bot", id: bot.id },
        kind: "text",
        text: summary,
        ...workMessageMeta(work, "receipt"),
        requestId: `t3-perm-escalate:${taskId}`,
      });
      clearThreadActivity(l, work.threadId);
      const result: RespondT3PermissionResult = {
        status: "escalated",
        workId: work.id,
        summary,
        deliveredToChat: true,
      };
      l.requests[taskKey] = JSON.stringify(result);
      changed(l);
      return result;
    });
  }

  const dispatcher = app.dispatchers.get(preAssignment.assignee);
  if (!dispatcher?.respondRequest) throw new Error("T3 Code 执行器当前不支持权限回传");
  if (!preAssignment.sessionRef) throw new Error("T3 Code 派工缺少会话引用");
  if (!targetAttention?.remoteRequest || targetAttention.remoteRequest.kind !== "approval") {
    throw new Error("当前事项没有待处理的 T3 Code 权限审批卡片");
  }
  if (targetAttention.replyPending) throw new Error("该卡片答复正在提交中");

  const reportId = targetAttention.id.startsWith("report-attention:")
    ? targetAttention.id.slice("report-attention:".length)
    : targetAttention.id;
  const value: "批准" | "拒绝" = args.decision === "approve" ? "批准" : "拒绝";
  if (!targetAttention.remoteRequest.options.includes(value)) {
    throw new Error(`T3 Code 审批卡未提供「${value}」选项`);
  }

  const res = await dispatcher.respondRequest(preAssignment.sessionRef, reportId, {
    inputId: `bot-t3-perm:${taskId}`,
    value,
  });
  if ("error" in res) {
    throw new Error(res.error);
  }
  const auditText = `Bot 代审 T3 Code 权限（${res.value}）：${reason}`;
  return app.mutateState((l) => {
    if (l.requests[taskKey]) return parseCachedT3PermResult(l.requests[taskKey]!, args);
    const card = l.data.attentions.find((item) => item.id === targetAttention!.id);
    if (card && card.state === "open") {
      card.state = "resolved";
      card.value = res.value;
      card.answeredVia = res.resolvedBy === "t3" ? { kind: "t3" } : { kind: "bot", messageIds: [] };
      delete card.replyPending;
    }
    recordHerdrBotApproval(l, preWork.id, preAssignment.id, auditText);
    const result: RespondT3PermissionResult = {
      status: "submitted",
      workId: preWork.id,
      decision: args.decision as "approve" | "reject",
      actionSummary: res.value,
      summary: auditText,
    };
    l.requests[taskKey] = JSON.stringify(result);
    changed(l);
    return result;
  });
}

export async function respondOpenCodePermissionAsBot(
  app: DeepBotApp,
  botId: string,
  args: RespondT3PermissionArgs,
  taskId: string,
): Promise<RespondT3PermissionResult> {
  const reason = args.reason?.trim() ?? "";
  if (!reason) throw new Error("必须填写处理原因 reason");
  if (args.decision !== "approve" && args.decision !== "reject" && args.decision !== "escalate") {
    throw new Error('decision 仅支持 "approve"、"reject" 或 "escalate"');
  }
  const taskKey = `opencode-perm:${taskId}`;
  const pre = await app.ledgerSnapshot();
  const preBot = pre.data.bots.find((b) => b.id === botId);
  if (!preBot) throw new Error("Bot 不存在");
  app.assertBotExecutable(preBot);
  if (pre.requests[taskKey]) {
    return parseCachedT3PermResult(pre.requests[taskKey]!, args);
  }
  const preWork = pre.data.works.find((w) => w.id === args.workId && w.ownerBotId === preBot.id);
  if (!preWork || preWork.state !== "open") {
    throw new Error("事项不存在、不属于当前 Bot 或已结束");
  }
  const preAssignment = pre.data.assignments.find(
    (a) => a.id === preWork.assignmentId && a.workId === preWork.id && a.state === "running",
  );
  if (!preAssignment) {
    throw new Error("事项当前没有运行中的活动派工");
  }
  const isOpenCodeConnector = (l: Readonly<Ledger>, assignee: string) =>
    assignee === "opencode" ||
    app.dispatchers.get(assignee) instanceof OpenCodeConnector ||
    l.data.connectors.some((c) => c.id === assignee && Boolean(c.opencode));
  if (!isOpenCodeConnector(pre, preAssignment.assignee)) {
    throw new Error("仅支持处理 OpenCode Dev 事项的权限审批");
  }

  const openApprovalCards = pre.data.attentions.filter(
    (item) =>
      item.workId === preWork.id &&
      item.assignmentId === preAssignment.id &&
      item.state === "open" &&
      item.remoteRequest?.kind === "approval",
  );
  let targetAttention: Attention | undefined;
  if (args.attentionId?.trim()) {
    const requestedId = args.attentionId.trim();
    const found = pre.data.attentions.find(
      (item) => item.id === requestedId && item.workId === preWork.id && item.botId === preBot.id,
    );
    if (!found) throw new Error(`未找到对应的 OpenCode Dev 审批卡片：${requestedId}`);
    if (found.state !== "open") throw new Error("该 OpenCode Dev 审批卡片已处理");
    if (found.assignmentId !== preAssignment.id) throw new Error("该卡片不属于当前运行中的派工");
    if (found.remoteRequest?.kind !== "approval") {
      throw new Error("仅支持处理 OpenCode Dev 权限审批卡片；普通提问请用 question_answer");
    }
    targetAttention = found;
  } else if (openApprovalCards.length === 1) {
    targetAttention = openApprovalCards[0];
  } else if (openApprovalCards.length > 1) {
    throw new Error("当前事项存在多张未决的 OpenCode Dev 审批卡片，请指定 attentionId");
  } else if (args.decision !== "escalate") {
    throw new Error("当前事项没有待处理的 OpenCode Dev 权限审批卡片");
  }

  if (args.decision !== "escalate") {
    if (pre.data.settings.permissions.herdrBotApproval !== true) {
      throw new Error("「允许 Bot 自主代审执行器权限」开关已关闭，OpenCode Dev 权限审批必须由用户本人处理");
    }
    if (preWork.opencodeRequireApproval === true) {
      throw new Error("该事项要求全部 OpenCode Dev 操作由用户本人审批，禁止 Bot 代审");
    }
    if ((preWork.requestedBy ?? "me") !== "me" || preWork.guestTouched === true) {
      throw new Error("共享访客发起或参与的事项禁止 Bot 代审权限，必须由主人本人在卡片上确认");
    }
    if (
      args.decision === "approve" &&
      targetAttention?.remoteRequest?.kind === "approval" &&
      isHighRiskT3Approval(targetAttention.remoteRequest.risk)
    ) {
      const reasons = targetAttention.remoteRequest.risk?.reasons?.join("；") || "高风险或无法验证安全边界";
      throw new Error(`该 OpenCode Dev 权限请求属于高风险操作（${reasons}），禁止 Bot 自动批准，请调用 decision="escalate" 转交用户本人处理`);
    }
  }

  if (args.decision === "escalate") {
    return app.mutateState((l) => {
      const bot = l.data.bots.find((b) => b.id === botId);
      if (!bot) throw new Error("Bot 不存在");
      app.assertBotExecutable(bot);
      if (l.requests[taskKey]) return parseCachedT3PermResult(l.requests[taskKey]!, args);
      const work = l.data.works.find((w) => w.id === args.workId && w.ownerBotId === bot.id);
      if (!work || work.state !== "open") throw new Error("事项不存在、不属于当前 Bot 或已结束");
      const assignment = l.data.assignments.find(
        (a) => a.id === work.assignmentId && a.workId === work.id && a.state === "running",
      );
      if (!assignment) throw new Error("事项当前没有运行中的活动派工");
      if (!isOpenCodeConnector(l, assignment.assignee)) throw new Error("仅支持处理 OpenCode Dev 事项的权限审批");
      work.phase = "waiting";
      work.progress = `等待你处理 OpenCode Dev 权限：${reason}`;
      touchWork(l, work.id);

      const hasOpenCard = l.data.attentions.some(
        (a) =>
          a.workId === work.id &&
          a.assignmentId === assignment.id &&
          a.state === "open" &&
          a.remoteRequest?.kind === "approval",
      );
      const whereHint = hasOpenCard ? "聊天中的审批卡片或 OpenCode Dev 桌面端" : "OpenCode Dev 桌面端";
      const extra = args.message?.trim();
      const summary = extra
        ? `「${work.title}」的 OpenCode Dev 权限请求需要你处理（原因：${reason}）。${extra} 请在${whereHint}处理。`
        : `「${work.title}」的 OpenCode Dev 权限请求需要你处理（原因：${reason}），请在${whereHint}处理。`;

      addMessage(l, {
        threadId: work.threadId,
        author: { kind: "bot", id: bot.id },
        kind: "text",
        text: summary,
        ...workMessageMeta(work, "receipt"),
        requestId: `opencode-perm-escalate:${taskId}`,
      });
      clearThreadActivity(l, work.threadId);
      const result: RespondT3PermissionResult = {
        status: "escalated",
        workId: work.id,
        summary,
        deliveredToChat: true,
      };
      l.requests[taskKey] = JSON.stringify(result);
      changed(l);
      return result;
    });
  }

  const dispatcher = app.dispatchers.get(preAssignment.assignee);
  if (!dispatcher?.respondRequest) throw new Error("OpenCode Dev 执行器当前不支持权限回传");
  if (!preAssignment.sessionRef) throw new Error("OpenCode Dev 派工缺少会话引用");
  if (!targetAttention?.remoteRequest || targetAttention.remoteRequest.kind !== "approval") {
    throw new Error("当前事项没有待处理的 OpenCode Dev 权限审批卡片");
  }
  if (targetAttention.replyPending) throw new Error("该卡片答复正在提交中");

  const reportId = targetAttention.id.startsWith("report-attention:")
    ? targetAttention.id.slice("report-attention:".length)
    : targetAttention.id;
  const value: "批准" | "拒绝" = args.decision === "approve" ? "批准" : "拒绝";
  if (!targetAttention.remoteRequest.options.includes(value)) {
    throw new Error(`OpenCode Dev 审批卡未提供「${value}」选项`);
  }

  const res = await dispatcher.respondRequest(preAssignment.sessionRef, reportId, {
    inputId: `bot-opencode-perm:${taskId}`,
    value,
  });
  if ("error" in res) {
    throw new Error(res.error);
  }
  const auditText = `Bot 代审 OpenCode Dev 权限（${res.value}）：${reason}`;
  return app.mutateState((l) => {
    if (l.requests[taskKey]) return parseCachedT3PermResult(l.requests[taskKey]!, args);
    const card = l.data.attentions.find((item) => item.id === targetAttention!.id);
    if (card && card.state === "open") {
      card.state = "resolved";
      card.value = res.value;
      card.answeredVia = res.resolvedBy === "opencode" ? { kind: "opencode" } : { kind: "bot", messageIds: [] };
      delete card.replyPending;
    }
    recordHerdrBotApproval(l, preWork.id, preAssignment.id, auditText);
    const result: RespondT3PermissionResult = {
      status: "submitted",
      workId: preWork.id,
      decision: args.decision as "approve" | "reject",
      actionSummary: res.value,
      summary: auditText,
    };
    l.requests[taskKey] = JSON.stringify(result);
    changed(l);
    return result;
  });
}

export function openAttention(
  l: Ledger,
  input: Omit<Attention, "state" | "createdAt" | "requestedBy" | "requestedByName" | "viewerMayAnswer">,
  hostedImages?: Record<string, HostedMessageImage>,
) {
  const old = l.data.attentions.find((a) => a.id === input.id);
  if (old) return old;
  const work = input.workId ? l.data.works.find(w => w.id === input.workId && w.threadId === input.threadId) : undefined;
  const requester = input.workId ? { requestedBy: work?.requestedBy ?? "me" as const, ...(work?.requestedByName ? { requestedByName: work.requestedByName } : {}) } :
    triggerRequester((l.activeSources?.[input.threadId] ?? []).map(id => l.data.messages.find(m => m.id === id && m.threadId === input.threadId)));
  const attributed = isShareAnswerableAttention(input);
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
    ...(work ? { workId: work.id, workTitle: work.title } : a.workId ? { workId: a.workId } : {}),
  });
  return a;
}

export function resolveRemoteAttention(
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
