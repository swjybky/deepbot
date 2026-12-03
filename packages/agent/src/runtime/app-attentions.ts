import type { Tx } from "@earendil-works/pi-durable";
import type {
  Attention,
  AttentionAnswerSource,
  HostMessage,
  HostedMessageImage,
  Message,
  RemoteAnswers,
} from "../protocol.ts";
import {
  actionKey,
  addMessage,
  changed,
  clearThreadActivity,
  queueInput,
  touchWork,
  type Ledger,
} from "../work/ledger.ts";
import { validateT3Answers } from "../connectors/t3-questions.ts";
import {
  guestMayAnswer,
  isExecutorPermissionAttention,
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
  const approved = a.routineDeletion ? value === "删除" :
    /^(同意|批准|确认|继续|允许|yes|approve|approved)$/i.test(value.trim()) ||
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
