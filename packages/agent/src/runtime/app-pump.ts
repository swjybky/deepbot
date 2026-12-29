import { setTimeout as delay } from "node:timers/promises";
import {
  defineTask,
  LiveDoc,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { errorMessage } from "../wire-values.ts";
import { DEFAULT_BOT_MAX_CONCURRENT } from "../defaults.ts";
import type { EventPayload, HostedMessageImage, Message, Report } from "../protocol.ts";
import { T3CodeConnector } from "../connectors/t3code.ts";
import { OpenCodeConnector } from "../connectors/opencode.ts";
import { isHighRiskT3Approval } from "../connectors/t3-approvals.ts";
import {
  addMessage,
  changed,
  copy,
  isCurrentAssignment,
  queueInput,
  touchWork,
  workMessageMeta,
  type Ledger,
} from "../work/ledger.ts";
import { buildFrontStateSlices } from "../bot/tools.ts";
import { isScheduleTrigger, isWorkDoneTrigger } from "../work/routine.ts";
import { evaluateBotRelayGuard, resolveBotMessageAccess } from "../bot/team.ts";
import { DispatchInputUnconfirmed, formatDispatchFiles } from "../connectors/port.ts";
import { readChatImage } from "./chat-images.ts";
import { extractMarkdownImageTargets } from "./preview-source.ts";
import type { AgyRuntime } from "./agy-runtime.ts";
import { ctx, finalChatText } from "./conversation-values.ts";
import { foregroundRunProgress, runEntries, sameTools } from "./chat-tools.ts";
import { guestMayAnswer } from "../multihost/share-access.ts";
import { formatBotAnswerReceipt } from "./app-attentions.ts";
import type { DeepBotApp } from "./app.ts";

const POLL_MS = 750;

class ReportRejected extends Error {}

export function createAppTasks(app: DeepBotApp) {
  const pumpTask = defineTask<{}, { phase: "tick" }, null>({
    name: "deepbot.pump",
    version: 1,
    initial: () => ({ phase: "tick" }),
    phases: {
      // Kept registered so legacy sleeping/running tasks can finish after an upgrade.
      tick: async (_task, runtime, context) => {
        if (app.options.pumpMode !== "durable") {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
          return;
        }
        try { await app.tick(); } catch (error) {
          if (app.closing) throw error;
          console.error("deepbot pump:", errorMessage(error));
        }
        await runtime.sleepUntil(Date.now() + (app.options.tickMs ?? 350), { phase: "tick" }, context);
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        context,
      ),
  });
  // Assignments whose poll has committed since this process started. One commit clears the count of
  // crashes that cut the task off. Later polls wait in memory, so a quiet assignment writes nothing.
  const settled = new Set<TaskId>();
  const assignmentTask = defineTask<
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
          const l = await app.ledgerSnapshot();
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
          const reserved = await app.mutateState((l) => {
            const current = l.data.assignments.find((x) => x.id === a.id)!;
            if (current.state === "ended") return false;
            // The brief records the work's owner, independent of its executor.
            const botId = current.brief.botId;
            const botRecord = l.data.bots.find((b) => b.id === botId);
            if (botRecord && !app.isBotExecutableQuiet(botRecord)) return false;
            const limit = botRecord?.maxConcurrent ?? DEFAULT_BOT_MAX_CONCURRENT;
            const active = l.data.assignments.filter(
              (x) => x.state === "running" && x.brief.botId === botId,
            ).length;
            const previousCancel = app.pendingCancellation(l, a.workId, a.id);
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
          const dispatcher = app.dispatchers.get(a.assignee);
          if (!dispatcher) throw new Error(`派活对象 ${a.assignee} 未配置`);
          const status = await dispatcher.available();
          if (!status.available)
            throw new Error(status.reason ?? "派活对象不可用");
          const work = l.data.works.find(w => w.id === a.workId)!;
          const filePaths = await app.dispatchFilePaths(work, dispatcher, work.attachmentMessageIds);
          const beforeLaunch = await app.ledgerSnapshot();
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
          await app.mutateState((l) => {
            const a = l.data.assignments.find(
              (x) => x.id === task.input.assignmentId,
            )!;
            a.sessionRef = ref;
            if (
              a.state === "ended" &&
              app.dispatchers.has(a.assignee) &&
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
          await runtime.commit(tx => app.editLedger(tx, async l => {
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
          if (app.closing) throw error;
          await app.acceptReport({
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
        while (true) {
          const a = app.board ? await app.board.pollBinding(app.harness, ctx, task.input.assignmentId) :
            (await app.ledgerSnapshot()).data.assignments.find(a => a.id === task.input.assignmentId);
          const dispatcher = a && app.dispatchers.get(a.assignee);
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
                expectedCursor = await app.acceptReport(report, { assignmentId: a.id, taskId: String(task.id), ref, expectedCursor });
              } catch (error) {
                throw new ReportRejected(`${a.id} ${report?.id}: ${errorMessage(error)}`, { cause: error });
              }
            };
            if (dispatcher instanceof T3CodeConnector) for (const report of await dispatcher.buffered(ref, expectedCursor)) {
              if (app.closing) throw new Error("sidecar closing");
              await consume(report);
            }
            if ((await dispatcher.reattach(ref)) === "lost") {
              await app.recoverAssignment(a.id);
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
              if (app.closing) break;
              await consume(report);
            }
          } catch (error) {
            if (app.closing) throw error;
            if (error instanceof ReportRejected) console.error("deepbot report:", error.message);
            else if (app.dispatchers.has(a.assignee)) await app.acceptReport({
              id: `poll-error:${a.id}:${Math.floor(Date.now() / 60000)}`,
              assignmentId: a.id,
              kind: "blocked",
              text: errorMessage(error),
              createdAt: Date.now(),
            });
          }
          if (!settled.has(task.id)) {
            settled.add(task.id);
            await runtime.sleepUntil(Date.now() + POLL_MS, { phase: "poll" }, context);
            return;
          }
          // Rejects when the task is cancelled or the app closes.
          await delay(POLL_MS, undefined, { signal: runtime.signal });
        }
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        context,
      ),
  });
  const effectTask = defineTask<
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
          done = await app.processEffect(task.input.effectId);
        } catch (error) {
          if (app.closing) throw error;
          await app.mutateState((l) => {
            const effect = l.effects.find(
              (e) => e.id === task.input.effectId,
            );
            const detail = errorMessage(error);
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
  return { pumpTask, assignmentTask, effectTask };
}

function formatCompactMinuteIso(date = new Date()): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export async function deliverBotMessage(
  app: DeepBotApp,
  params: {
    senderBotId: string;
    targetBotId: string;
    text: string;
    teamId?: string;
    taskId: string;
  },
): Promise<string> {
  const trimmed = params.text.trim();
  if (!trimmed) throw new Error("消息内容不能为空");
  if (trimmed.length > 100_000) throw new Error("消息内容过长");
  const requestId = `bot-msg:${params.taskId}`;
  const hostedImages = await app.prepareOutboundHostedImages({
    botId: params.senderBotId,
    text: trimmed,
  });
  let delivered = false;
  const receipt = await app.mutateState((l) => {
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
    if (!app.isBotExecutableQuiet(target)) {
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
      ...(app.options.botRelayLimits ? { limits: app.options.botRelayLimits } : {}),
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
  if (delivered) app.wakePump();
  return receipt;
}

export async function runTick(app: DeepBotApp) {
  if (app.closing) return;
  // Every admission/dispatch intent is already persisted; failures never drop an inbox item.
  let l = await app.ledgerSnapshot();
  const busyThreadsThisTick = new Set<string>();
  for (const input of l.inbox.filter((i) => i.due <= Date.now())) {
    const thread = l.data.threads.find((t) => t.id === input.threadId);
    const bot = thread ? l.data.bots.find((b) => b.threadId === thread.id) : undefined;
    if (!thread || !bot || !app.isBotExecutableQuiet(bot)) continue;
    const isUserBatch = input.id.startsWith("batch:");
    // Keep non-batch wakeups (routines, reports, relays) persisted in l.inbox while a foreground turn is active.
    if (!isUserBatch && (busyThreadsThisTick.has(thread.id) || app.hasActiveFrontRun(thread.id))) {
      continue;
    }
    const c = (await app.harness.conversation(
      Number(thread.conversationId) as ConversationId,
      ctx,
    ))!;
    const resolvedMessages = await Promise.all(
      input.messageIds.map(id =>
        l.data.messages.find(m => m.id === id) ?? app.findMessage(id, input.threadId),
      ),
    );
    const images = await Promise.all(
      resolvedMessages.flatMap(message =>
        (message?.images ?? []).map(image => readChatImage(app.options.dataDir, image).catch(() => null)),
      ),
    );
    const isAgyBot = app.isAntigravityBot(bot);
    const isLocalAgent = app.isLocalAgentBot(bot);
    const interrupted =
      input.id.startsWith("batch:") &&
      (isLocalAgent
        ? await app.agyRuntime.interruptFrontAnswer(thread.id)
        : await interruptAnswer(app, Number(thread.conversationId) as ConversationId));
    if (isAgyBot) {
      await app.reconcileBotAgentsBeforeTurn(bot.id);
    }
    await app.skills.refreshIfStale();
    await app.refreshHerdrMachinesIfStale().catch(() => {});
    await app.refreshHerdrSpacesCache().catch(() => {});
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
      tickCommit = await app.updateLedger(async (l, tx) => {
        const inboxIdx = l.inbox.findIndex((i) => i.id === input.id);
        if (inboxIdx < 0) return undefined;
        const currentInput = l.inbox[inboxIdx]!;
        if (app.closing || currentInput.due > Date.now() || currentInput.text !== input.text ||
            JSON.stringify(currentInput.messageIds) !== JSON.stringify(input.messageIds) || !app.isBotExecutableQuiet(bot)) return undefined;
        if (!isUserBatch) {
          if (isLocalAgent) {
            if (app.agyRuntime.hasActiveFrontTurn(thread.id)) return undefined;
          } else {
            const live = await tx.doc(LiveDoc, Number(thread.conversationId) as ConversationId);
            if (live?.run) {
              app.activePiFrontThreads.add(thread.id);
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
            assignee: l.data.assignments.find((a) => a.id === w.assignmentId)?.assignee,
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
        const herdrBotApprovalEnabled = l.data.settings.permissions.herdrBotApproval === true;
        const openAttentions = l.data.attentions
          .filter((a) => a.threadId === thread.id && a.state === "open" && resolvedMessages.every(m =>
            m?.author.kind !== "person" || m.author.id === "me" || guestMayAnswer(app.multihost.principalForGuestMessage(m), a)))
          .map((a) => {
            const kind = a.remoteRequest?.kind ?? a.kind;
            const canBotAnswer = a.kind === "decision" && (!a.remoteRequest || a.remoteRequest.kind === "question");
            const assignment = a.assignmentId ? l.data.assignments.find((x) => x.id === a.assignmentId) : undefined;
            const isHerdrCard = Boolean(
              a.remoteRequest &&
              (a.remoteRequest.kind === "approval" || a.remoteRequest.kind === "question") &&
              (a.remoteRequest.executor?.kind === "herdr" ||
                assignment?.assignee === "herdr" ||
                (assignment && l.data.connectors.some((c) => c.id === assignment.assignee && Boolean(c.herdr)))),
            );
            const isRemoteHerdrCard = Boolean(
              a.remoteRequest?.executor?.machine ||
              (assignment &&
                (assignment.assignee.startsWith("herdr:") ||
                  l.data.connectors.some((c) => c.id === assignment.assignee && Boolean(c.herdr?.machine)))),
            );
            const isOpenCodeCard = Boolean(
              !isHerdrCard &&
              a.remoteRequest?.kind === "approval" &&
              (a.remoteRequest.executor?.kind === "opencode" ||
                assignment?.assignee === "opencode" ||
                (assignment && app.dispatchers.get(assignment.assignee) instanceof OpenCodeConnector) ||
                (assignment && l.data.connectors.some((c) => c.id === assignment.assignee && Boolean(c.opencode)))),
            );
            const isT3Card = Boolean(
              !isHerdrCard &&
              !isOpenCodeCard &&
              a.remoteRequest?.kind === "approval" &&
              (a.remoteRequest.executor?.kind === "t3" ||
                assignment?.assignee === "t3code" ||
                (assignment && app.dispatchers.get(assignment.assignee) instanceof T3CodeConnector) ||
                (assignment && l.data.connectors.some((c) => c.id === assignment.assignee && Boolean(c.t3 || c.remoteT3)))),
            );
            const isRemoteT3Card = Boolean(
              isT3Card &&
              (a.remoteRequest?.executor?.machine ||
                (assignment &&
                  (assignment.assignee.startsWith("t3-remote-") ||
                    l.data.connectors.some((c) => c.id === assignment.assignee && Boolean(c.remoteT3))))),
            );
            const workForCard = a.workId ? l.data.works.find((w) => w.id === a.workId) : undefined;
            const highRiskT3 = (isT3Card || isOpenCodeCard) && a.remoteRequest?.kind === "approval" && isHighRiskT3Approval(a.remoteRequest.risk);
            const canBotApproveHerdr = herdrBotApprovalEnabled && isHerdrCard && !isRemoteHerdrCard;
            const canBotApproveT3 = Boolean(
              herdrBotApprovalEnabled &&
              isT3Card &&
              !isRemoteT3Card &&
              !highRiskT3 &&
              !workForCard?.t3RequireApproval &&
              (workForCard?.requestedBy ?? "me") === "me" &&
              !workForCard?.guestTouched,
            );
            const canBotApproveOpenCode = Boolean(
              herdrBotApprovalEnabled &&
              isOpenCodeCard &&
              !highRiskT3 &&
              !workForCard?.opencodeRequireApproval &&
              (workForCard?.requestedBy ?? "me") === "me" &&
              !workForCard?.guestTouched,
            );
            return {
              attentionId: a.id,
              ...(a.workId ? { workId: a.workId } : {}),
              kind,
              canBotAnswer,
              ...(canBotApproveHerdr ? { canBotApproveHerdr: true } : {}),
              ...(canBotApproveT3 ? { canBotApproveT3: true } : {}),
              ...(canBotApproveOpenCode ? { canBotApproveOpenCode: true } : {}),
              ...(highRiskT3 ? { highRisk: true } : {}),
              ...(a.remoteRequest?.kind === "approval" && a.remoteRequest.risk ? { risk: a.remoteRequest.risk } : {}),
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
        const localAgent = app.localAgentModelForBot(currentBot);
        if (localAgent !== undefined) {
          const agyTurnText = `${interrupted ? "（你上一轮的回答被这批新消息打断，没有发给用户。把此前未答复的用户消息和本批放在一起理解：后一句可能取消、修正或补充前一句，也可能是另一件事，各自处理。）\n" : ""}当前时间：${formatCompactMinuteIso()}\n本批事件：\n${currentInput.text}`;
          agyDispatch = {
            botId: currentBot.id,
            threadId: thread.id,
            conversationId: thread.conversationId,
            workspace: currentBot.workspace,
            additionalDirectories: [],
            modelId: localAgent.model,
            agentId: localAgent.agentId,
            requestId: input.id,
            userMessageIds: messageIds,
            stateSlices: buildFrontStateSlices(app, l, currentBot, thread.id),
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
        const coveredByDelta = app.recordDeltaCommit(seqBefore, l.seq);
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
      if (tickDeltaCandidateSeq !== undefined) app.deltaSeqs.delete(tickDeltaCandidateSeq);
      throw error;
    }
    if (tickCommit) {
      busyThreadsThisTick.add(thread.id);
      if (!agyDispatch) app.activePiFrontThreads.add(thread.id);
      if (tickCommit.coveredByDelta) {
        app.lastPublishedSeq = Math.max(app.lastPublishedSeq, tickCommit.seq);
      }
      if (tickCommit.delta) {
        app.emitAgentEvent({ ...tickCommit.delta, seq: tickCommit.seq });
      }
      if (agyDispatch) {
        app.agyRuntime.enqueueFrontTurn(agyDispatch);
      }
    }
  }
  if ((await app.ledgerSnapshot()).effects.some(e => !e.taskId)) {
    await app.mutateState(async (l, tx) => {
      for (const effect of l.effects) await scheduleEffect(app, tx, effect);
    });
  }
  const hasActivePiRun = await projectForeground(app);
  l = await app.ledgerSnapshot();
  for (const routine of l.data.routines.filter(
    (r) => r.enabled && isScheduleTrigger(r.trigger) && r.trigger.nextRunAt <= Date.now(),
  )) {
    if (!isScheduleTrigger(routine.trigger)) continue;
    const scheduledAt = routine.trigger.nextRunAt;
    const botOwner = l.data.bots.find((b) => b.id === routine.botId);
    if (!botOwner || !app.isBotExecutableQuiet(botOwner)) continue;
    const occurrence = `routine:${routine.id}:${scheduledAt}`;
    // Persist the trigger and next deadline together; replay creates no duplicate occurrence.
    await app.mutateState((l) => {
      const r = l.data.routines.find((r) => r.id === routine.id);
      if (!r?.enabled || !isScheduleTrigger(r.trigger) || r.trigger.nextRunAt !== scheduledAt) return;
      const bot = l.data.bots.find((b) => b.id === r.botId)!;
      if (!app.isBotExecutableQuiet(bot)) return;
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
    if (!botOwner || !app.isBotExecutableQuiet(botOwner)) continue;
    const targetWorkId = routine.trigger.workId;
    const targetWork = l.data.works.find((w) => w.id === targetWorkId && w.ownerBotId === routine.botId);
    if (targetWork) {
      if (targetWork.state !== "ended" || reconciledWorkIds.has(targetWork.id)) continue;
      reconciledWorkIds.add(targetWork.id);
      await app.mutateState((l) => {
        const w = l.data.works.find((item) => item.id === targetWorkId && item.ownerBotId === routine.botId);
        if (w && w.state === "ended") app.settleWorkTriggeredRoutines(l, w);
      });
    } else {
      await app.mutateState((l) => {
        const r = l.data.routines.find((item) => item.id === routine.id && item.botId === routine.botId);
        if (!r?.enabled || !isWorkDoneTrigger(r.trigger)) return;
        const bot = l.data.bots.find((b) => b.id === r.botId);
        if (!bot || !app.isBotExecutableQuiet(bot)) return;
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
  const next = await app.ledgerSnapshot();
  let hasDeferredInbox = false;
  for (const item of next.inbox) {
    const bot = next.data.bots.find(b => b.threadId === item.threadId);
    if (!bot || !app.isBotExecutableQuiet(bot)) continue;
    if (!item.id.startsWith("batch:") && app.hasActiveFrontRun(item.threadId)) {
      hasDeferredInbox = true;
      continue;
    }
    app.wakePump(item.due);
  }
  for (const routine of next.data.routines) {
    const bot = next.data.bots.find(b => b.id === routine.botId);
    if (routine.enabled && isScheduleTrigger(routine.trigger) && bot && app.isBotExecutableQuiet(bot)) {
      app.wakePump(routine.trigger.nextRunAt);
    }
  }
  if (hasActivePiRun || hasDeferredInbox || Object.values(next.data.typing).some(Boolean)) {
    app.wakePump(Date.now() + (app.options.tickMs ?? 350));
  }
}

export async function scheduleEffect(app: DeepBotApp, tx: Tx, effect: Ledger["effects"][number]) {
  if (effect.taskId) return;
  effect.taskId = String(await tx.createTask(app.effectTask, { effectId: effect.id }, {
    conversationId: app.root.id,
    ownership: { kind: "conversation" },
    background: true,
  }));
}

export async function processEffect(app: DeepBotApp, effectId: string): Promise<boolean> {
  const l = await app.ledgerSnapshot();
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
    app.mutateState((l) => {
      l.effects = l.effects.filter((e) => e.id !== effect.id);
    });
  if (!a || (a.state === "ended" && effect.kind !== "cancel")) {
    if (effect.kind === "remote-reply" && effect.botAnswer) {
      await app.mutateState((l) => {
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
            ...workMessageMeta(work, "receipt", attention.workId),
          });
          l.requests[receiptId] = "done";
        }
      });
      return true;
    }
    await discard();
    return true;
  }
  const dispatcher = app.dispatchers.get(a.assignee);
  if (!dispatcher && effect.kind !== "cancel") { await discard(); return true; }
  if (!a.sessionRef && effect.kind !== "cancel") return false;
  if (effect.kind === "remote-reply") {
    const reportId = effect.reportId!;
    const attention = l.data.attentions.find(entry => entry.assignmentId === a.id && entry.id === `report-attention:${reportId}`);
    if (attention?.state !== "open") {
      if (effect.botAnswer && attention) {
        await app.mutateState((l) => {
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
              ...workMessageMeta(work, "receipt", attention.workId),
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
      const authorization = app.multihost.pendingGuestApproval(effect.shareGrantId, attention);
      if (authorization === "pending-directory") return false;
      if (authorization === "revoked") {
        await app.mutateState(state => {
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
    const applied = await app.mutateState(l => {
      if (!l.effects.some(entry => entry.id === effect.id)) return false;
      l.effects = l.effects.filter(entry => entry.id !== effect.id);
      if ("value" in result) {
        const externalVia = result.resolvedBy === "t3"
          ? ({ kind: "t3" } as const)
          : result.resolvedBy === "opencode"
            ? ({ kind: "opencode" } as const)
            : undefined;
        app.resolveRemoteAttention(l, a.id, reportId, result.value, externalVia);
        if (effect.botAnswer) {
          const current = l.data.attentions.find(entry => entry.id === attention.id) ?? attention;
          const work = current.workId ? l.data.works.find(w => w.id === current.workId) : undefined;
          const receiptId = `bot-answer-receipt:${current.id}`;
          if (!l.requests[receiptId]) {
            const text = result.resolvedBy === "t3"
              ? `该提问已先在 T3 Code 处理（${result.value}），未重复提交。`
              : result.resolvedBy === "opencode"
                ? `该提问已先在 OpenCode Dev 处理（${result.value}），未重复提交。`
                : formatBotAnswerReceipt(effect.botAnswer.confirmedAt, result.value, effect.botAnswer.reply);
            addMessage(l, {
              threadId: current.threadId,
              author: { kind: "bot", id: current.botId },
              kind: "text",
              text,
              requestId: receiptId,
              attentionReplyTo: current.id,
              ...workMessageMeta(work, "receipt", current.workId),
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
            ...workMessageMeta(work, "receipt", attention.workId),
          });
        }
        changed(l);
      }
      return true;
    });
    if (applied && "error" in result) app.emitAgentEvent({ type: "error", requestId: effect.id, message: result.error, seq: await app.sequence() });
    return true;
  }
  let unconfirmed: DispatchInputUnconfirmed | undefined;
  let degradedNotice: string | undefined;
  if (effect.kind === "cancel") {
    const taskId = a.taskId ? Number(a.taskId) as TaskId : undefined;
    let ref = a.sessionRef;
    // A remote launch may already be in flight. Let the tracker publish the handle before acknowledging the stop.
    if (taskId && a.assignee !== "self" && !ref && dispatcher) {
      await app.harness.waitForTask(taskId, { ...ctx, abortSignal: AbortSignal.timeout(5000) });
      ref = (await app.ledgerSnapshot()).data.assignments.find(item => item.id === a.id)?.sessionRef;
    }
    if (ref && dispatcher) {
      if (dispatcher.capabilities().cancel) await dispatcher.cancel(ref, effect.text);
      else if (!dispatcher.isSettled || !(await dispatcher.isSettled(ref))) return false;
    }
    // The monitor can already be terminal. Only the dispatcher can stop the execution referenced by the ledger.
    if (taskId) {
      const tracking = { ...ctx, abortSignal: AbortSignal.timeout(5000) };
      await app.harness.abortTask(taskId, tracking);
      await app.harness.waitForTask(taskId, tracking);
    }
  } else if (effect.kind === "permission")
    await dispatcher?.respondPermission?.(
      a.sessionRef!,
      effect.reportId!,
      effect.approved!,
    );
  else {
    const work = l.data.works.find(w => w.id === a.workId);
    const paths = work && dispatcher ? await app.dispatchFilePaths(work, dispatcher, effect.attachmentMessageIds) : [];
    if (paths.length) {
      const fresh = await app.ledgerSnapshot();
      const current = fresh.data.assignments.find(assignment => assignment.id === a.id);
      if (!current || !isCurrentAssignment(fresh, current)) {
        await discard();
        return true;
      }
    }
    try {
      const sentResult = await dispatcher?.send(a.sessionRef!, {
        inputId: effect.id,
        text: formatDispatchFiles(effect.text, paths),
        delivery: effect.delivery ?? "queue",
      });
      if (sentResult && typeof sentResult === "object" && typeof sentResult.degradedNotice === "string" && sentResult.degradedNotice.trim()) {
        degradedNotice = sentResult.degradedNotice.trim();
      }
    } catch (error) {
      if (!(error instanceof DispatchInputUnconfirmed)) throw error;
      unconfirmed = error;
    }
  }
  await app.mutateState((l) => {
    if (!l.effects.some(e => e.id === effect.id)) return;
    const previousError = l.effects.find((e) => e.id === effect.id)?.lastError;
    l.effects = l.effects.filter(e => e.id !== effect.id &&
      !(effect.kind === "cancel" && e.kind === "cancel" && e.assignmentId === effect.assignmentId));
    const current = l.data.assignments.find(x => x.id === effect.assignmentId);
    if (!current) return;
    if (!current.inputIds.includes(effect.id))
      current.inputIds.push(effect.id);
    if (unconfirmed) {
      const work = l.data.works.find(w => w.id === current.workId);
      if (!work) return;
      const requestId = `work-input-unconfirmed:${effect.id}`;
      const text = `补充消息已停止自动重试。${unconfirmed.message}`;
      addMessage(l, {
        threadId: work.threadId, author: { kind: "bot", id: work.ownerBotId },
        kind: "text", text, requestId, ...workMessageMeta(work, "receipt"),
      });
      l.requests[requestId] = text;
      if (isCurrentAssignment(l, current)) {
        work.progress = text;
        touchWork(l, work.id);
      }
      return;
    }
    if (degradedNotice) {
      const work = l.data.works.find(w => w.id === current.workId);
      if (work) {
        const requestId = `work-input-degraded:${effect.id}`;
        if (!l.requests[requestId]) {
          addMessage(l, {
            threadId: work.threadId, author: { kind: "bot", id: work.ownerBotId },
            kind: "text", text: degradedNotice, requestId, ...workMessageMeta(work, "receipt"),
          });
          l.requests[requestId] = degradedNotice;
        }
        if (isCurrentAssignment(l, current) && !l.data.attentions.some((q) => q.workId === work.id && q.state === "open")) {
          work.progress = degradedNotice;
          touchWork(l, work.id);
        }
      }
    }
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
            ? `补充已交给 ${app.assigneeName(l, current.assignee)} 排队`
            : `补充已转交 ${app.assigneeName(l, current.assignee)}`;
          touchWork(l, work.id);
        }
      }
    }
    if (effect.kind === "cancel") {
      const work = l.data.works.find(w => w.id === current.workId && w.outcome === "cancelled");
      if (work && !app.pendingCancellation(l, work.id)) {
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
  if (effect.kind === "cancel" && a.assignee === "self") void app.cleanTmpIfIdle().catch(() => {});
  return true;
}

export async function interruptAnswer(app: DeepBotApp, cid: ConversationId): Promise<boolean> {
  const live = await app.harness.snapshot(LiveDoc, cid, ctx);
  const run = live?.run;
  if (!run?.inputs.length || run.afterRun || live?.tools?.length) return false;
  for (const id of run.inputs) {
    const record = await (await app.harness.submission(id, ctx))?.status(ctx);
    if (!record?.requestId?.startsWith("batch:")) return false;
  }
  // Wait for the run to end: queued input after an aborted run would otherwise sit until yet another input.
  await app.harness.abortTask(run.taskId, ctx);
  await app.harness.waitForTask(run.taskId, { ...ctx, abortSignal: app.connectorShutdown.signal });
  return true;
}

export async function projectForeground(app: DeepBotApp): Promise<boolean> {
  const l = await app.ledgerSnapshot();
  const activePi = new Set<string>();
  for (const t of l.data.threads) {
    const botForThread = l.data.bots.find((b) => b.threadId === t.id);
    if (botForThread && app.isLocalAgentBot(botForThread)) continue;
    const cid = Number(t.conversationId) as ConversationId;
    const conv = await app.harness.conversation(cid, ctx);
    if (!conv) continue;
    const live = await app.harness.snapshot(LiveDoc, cid, ctx);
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
    const pending = Boolean(botPre && app.isBotExecutableQuiet(botPre) && l.inbox.some(i => i.threadId === t.id));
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
        const hosted = await app.prepareOutboundHostedImages({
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
      projCommit = await app.updateLedger(async (l, tx) => {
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
                ? await app.prepareOutboundHostedImages({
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
        const pending = app.isBotExecutableQuiet(bot) && l.inbox.some((i) => i.threadId === t.id);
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
          ? await app.archiveOverflowForThread(tx, l, t.id)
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
          ...(bot.unreadCount === undefined ? {} : { unreadCount: bot.unreadCount }),
        };
        const coveredByDelta = app.recordDeltaCommit(seqBefore, l.seq);
        if (coveredByDelta) projDeltaCandidateSeq = l.seq;
        return { seq: l.seq, coveredByDelta, delta, ...(budgetFailure ? { budgetFailure } : {}) };
      });
    } catch (error) {
      if (projDeltaCandidateSeq !== undefined) app.deltaSeqs.delete(projDeltaCandidateSeq);
      throw error;
    }
    if (projCommit?.delta) {
      if (projCommit.coveredByDelta) {
        app.lastPublishedSeq = Math.max(app.lastPublishedSeq, projCommit.seq);
      }
      app.emitAgentEvent({ ...projCommit.delta, seq: projCommit.seq });
    }
    const budgetFailure = projCommit?.budgetFailure;
    if (budgetFailure) {
      const current = await app.ledgerSnapshot();
      const bot = current.data.bots.find((b) => b.threadId === t.id)!;
      const last = current.data.messages
        .filter((m) => m.threadId === t.id && m.author.kind === "person")
        .slice(-3);
      if (last.length)
        try {
          await app.createWork(
            bot.id,
            {
              title: "继续处理未完成的请求",
              goal: last.map((m) => m.text).join("\n"),
              sourceMessageIds: last.map((m) => m.id),
            },
            `budget:${cid}:${budgetFailure.first ?? last.at(-1)!.id}`,
          );
        } catch (error) {
          console.error("deepbot budget transfer:", String(error));
        }
    }
  }
  const freedThreads = [...app.activePiFrontThreads].filter((id) => !activePi.has(id));
  app.activePiFrontThreads.clear();
  for (const id of activePi) app.activePiFrontThreads.add(id);
  if (freedThreads.length > 0 && l.inbox.some((item) => freedThreads.includes(item.threadId))) {
    app.wakePump();
  }
  return activePi.size > 0;
}
