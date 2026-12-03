import {
  configure,
  type LiveState,
  type EntryId,
} from "@earendil-works/pi-durable";
import { formatDispatchBrief, type DispatchPort } from "../connectors/port.ts";
import type { Brief, DispatchCapabilities, Report, SessionRef } from "../protocol.ts";
import type { DeepBotApp } from "../runtime/app.ts";
import { ctx, textOf } from "../runtime/conversation-values.ts";
import { changed, isCurrentAssignment } from "../work/ledger.ts";

/** Format a concise, un-escaped assignment prompt matching the shared dispatch body contract. */
export function formatBriefPrompt(brief: Brief, _reused = false): string {
  return formatDispatchBrief(brief);
}

/** Summarize Pi Durable's live run state into a compact progress line for the activity panel. */
export function summarizeLiveState(live: LiveState): string | undefined {
  if (live.compactions?.some((c) => c.blocking)) {
    return "正在自动压缩上下文…";
  }
  if (live.generation?.retry) {
    return `模型请求等待重试（第 ${live.generation.attempt} 次）`;
  }
  const running = (live.tools ?? []).filter(
    (t) => t.status === "running" && !["report_progress", "report_question", "pass_wait"].includes(t.name),
  );
  const turn = (live.run?.turns ?? 0) + 1;
  if (running.length) {
    const labels = running.map((t) => {
      if (t.name !== "codemode") return t.name;
      const nested = (live.nestedTools ?? []).filter(
        (n) => n.parentCallId === t.callId && n.status === "running",
      );
      if (!nested.length) return "codemode";
      const names = nested.slice(0, 2).map((n) => n.name).join(",");
      return `codemode(${names}${nested.length > 2 ? ",…" : ""})`;
    });
    const bashOut = [...running]
      .reverse()
      .find((t) => t.name === "bash" && t.output?.trim())
      ?.output?.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
      .replace(/\r/g, "");
    const lastLine = bashOut
      ?.split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .at(-1);
    const tail = lastLine
      ? lastLine.length > 72
        ? `${lastLine.slice(0, 71)}…`
        : lastLine
      : "";
    return `第 ${turn} 轮 · 正在执行 ${labels.join("、")}${tail ? `：${tail}` : ""}`;
  }
  if ((live.run?.turns ?? 0) > 0) {
    return `第 ${turn} 轮 · 正在思考与整理下一步`;
  }
  return undefined;
}

/** The Bot's own background worker: a coding-agent conversation per assignment, in the work's folder. */
export class SelfWorker implements DispatchPort {
  readonly id = "self";
  readonly name = "Bot 自己";
  app: DeepBotApp;
  constructor(app: DeepBotApp) {
    this.app = app;
  }
  capabilities(): DispatchCapabilities {
    return { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: true };
  }
  async available() {
    return { available: true };
  }
  async start(input: {
    assignmentId: string;
    brief: Brief;
  }): Promise<SessionRef> {
    const ledger = await this.app.ledgerSnapshot();
    const bot = ledger.data.bots.find((b) => b.id === input.brief.botId);
    if (!bot) throw new Error("Bot 不存在");
    this.app.assertBotExecutable(bot);
    const current = ledger.data.assignments.find((x) => x.id === input.assignmentId);
    const prev = current
      ? ledger.data.assignments
          .filter((x) => x.workId === current.workId && x.id !== input.assignmentId)
          .at(-1)
      : undefined;
    const agyModel = this.app.antigravityModelForBot(bot) ?? this.app.antigravityModelForBrief(input.brief);
    if (agyModel !== undefined) {
      const reuseAgySessionId =
        prev?.assignee === "self" && prev.sessionRef?.conversationId?.startsWith("agy:")
          ? prev.sessionRef.conversationId.slice("agy:".length)
          : undefined;
      const existingRef = await this.app.mutateState((l) => {
        const a = l.data.assignments.find((a) => a.id === input.assignmentId);
        if (!a || !isCurrentAssignment(l, a)) throw new Error("派工已停止");
        if (!a.taskId) throw new Error("后台执行必须由持久后台任务持有");
        return a.sessionRef;
      });
      const extraDirectories = [
        ...new Set([
          bot.workspace,
          ledger.data.sharedFolder,
          ...bot.folders,
          ...ledger.data.settings.connectedFolders,
          this.app.tmpFolder(),
        ]),
      ];
      const ref =
        existingRef ??
        (await this.app.agyRuntime.startWorker({
          assignmentId: input.assignmentId,
          brief: input.brief,
          modelId: agyModel,
          ...(reuseAgySessionId ? { reuseSessionId: reuseAgySessionId } : {}),
          extraDirectories,
        }));
      await this.app.mutateState((l) => {
        const a = l.data.assignments.find((a) => a.id === input.assignmentId);
        if (!a || !isCurrentAssignment(l, a)) throw new Error("派工已停止");
        a.sessionRef = ref;
        changed(l);
      });
      await this.send(ref, {
        inputId: `initial:${input.assignmentId}`,
        text: formatBriefPrompt(input.brief, Boolean(reuseAgySessionId)),
      });
      return ref;
    }
    let reuseConversationId: string | undefined;
    if (prev?.assignee === "self" && prev.sessionRef?.conversationId &&
        !prev.sessionRef.conversationId.startsWith("agy:") &&
        await this.app.sessionConversation(prev.sessionRef.conversationId))
      reuseConversationId = prev.sessionRef.conversationId;
    const agent = await this.app.workerAgent(input.brief, ledger.data.settings.executor);
    const { ref, reused } = await this.app.mutateState(async (l, tx) => {
      const a = l.data.assignments.find((a) => a.id === input.assignmentId);
      if (!a || !isCurrentAssignment(l, a)) throw new Error("派工已停止");
      if (a.sessionRef) return { ref: a.sessionRef, reused: false };
      if (!a.taskId) throw new Error("后台执行必须由持久后台任务持有");
      if (reuseConversationId) {
        const ref: SessionRef = {
          assignee: this.id,
          id: a.id,
          conversationId: reuseConversationId,
        };
        a.sessionRef = ref;
        changed(l);
        return { ref, reused: true };
      }
      const c = await tx.createConversation({
        ownership: { kind: "ownerless" },
      });
      await configure(tx, c.id, agent);
      const ref: SessionRef = {
        assignee: this.id,
        id: a.id,
        conversationId: String(c.id),
      };
      a.sessionRef = ref;
      changed(l);
      return { ref, reused: false };
    });
    await this.send(ref, {
      inputId: `initial:${input.assignmentId}`,
      text: formatBriefPrompt(input.brief, reused),
    });
    return ref;
  }
  async send(
    ref: SessionRef,
    input: { inputId: string; text: string },
  ): Promise<void> {
    if (ref.conversationId?.startsWith("agy:")) {
      const l = await this.app.ledgerSnapshot();
      const current = l.data.assignments.find((a) => a.id === ref.id);
      if (!current || !isCurrentAssignment(l, current)) throw new Error("派工已停止");
      const bot = l.data.bots.find((b) => b.id === current.brief.botId);
      if (!bot) throw new Error("Bot 不存在");
      this.app.assertBotExecutable(bot);
      await this.app.agyRuntime.sendWorker(ref, input);
      await this.app.mutateState((l) => {
        const a = l.data.assignments.find((a) => a.id === ref.id);
        if (!a || !isCurrentAssignment(l, a)) throw new Error("派工已停止");
        if (!a.inputIds.includes(input.inputId)) a.inputIds.push(input.inputId);
        changed(l);
      });
      return;
    }
    const c = await this.app.sessionConversation(ref.conversationId);
    if (!c) throw new Error("后台执行会话不存在");
    // A reopened or restarted work runs with the current executor settings and model alias.
    const l = await this.app.ledgerSnapshot();
    const current = l.data.assignments.find((a) => a.id === ref.id);
    if (!current || !isCurrentAssignment(l, current)) throw new Error("派工已停止");
    const bot = l.data.bots.find((b) => b.id === current.brief.botId);
    if (!bot) throw new Error("Bot 不存在");
    this.app.assertBotExecutable(bot);
    const agent = await this.app.workerAgent(current.brief, l.data.settings.executor);
    await this.app.mutateState(async (l, tx) => {
      const a = l.data.assignments.find((a) => a.id === ref.id);
      if (!a || !isCurrentAssignment(l, a) || a.sessionRef?.conversationId !== String(c.id))
        throw new Error("派工已停止");
      if (a.inputIds.includes(input.inputId)) return;
      await configure(tx, c.id, agent);
      const sid = await c.submit(tx, {
        type: "input",
        content: input.text,
        requestId: input.inputId,
        whenBusy: "steer",
      });
      if (!l.selfSubmissions[a.id]) l.selfSubmissions[a.id] = [];
      l.selfSubmissions[a.id]!.push(String(sid));
      a.inputIds.push(input.inputId);
    });
  }
  async cancel(ref: SessionRef, _reason: string): Promise<void> {
    if (!ref.conversationId) throw new Error("缺少后台执行会话标识");
    // A reopened work can reuse this conversation after the previous stop is confirmed.
    const { data } = await this.app.ledgerSnapshot();
    const owner = data.assignments.findLast(a => a.sessionRef?.conversationId === ref.conversationId && a.assignee === this.id);
    if (owner?.id !== ref.id) throw new Error("后台会话已归属其他派工");
    if (ref.conversationId.startsWith("agy:")) {
      await this.app.agyRuntime.cancelWorker(ref);
      return;
    }
    const c = await this.app.sessionConversation(ref.conversationId);
    if (!c) throw new Error("后台执行会话不存在");
    const signal = AbortSignal.timeout(5000);
    try {
      await c.abort({ ...ctx, abortSignal: signal }, { background: true });
    } catch (error) {
      if (signal.aborted) throw new Error("5 秒内未确认后台会话停止", { cause: error });
      throw error;
    }
  }
  async reattach(ref: SessionRef): Promise<"alive" | "lost"> {
    if (ref.conversationId?.startsWith("agy:")) {
      return this.app.agyRuntime.reattachWorker(ref);
    }
    return await this.app.sessionConversation(ref.conversationId) ? "alive" : "lost";
  }
  private async syncLiveProgress(assignmentId: string, live: LiveState) {
    const status = summarizeLiveState(live);
    if (!status) return;
    await this.app.syncWorkerProgress(assignmentId, status);
  }
  async *events(ref: SessionRef, cursor?: string): AsyncIterable<Report> {
    if (ref.conversationId?.startsWith("agy:")) {
      for (const report of this.app.agyRuntime.workerEvents(ref, cursor)) {
        yield report;
      }
      return;
    }
    const live = await this.app.sessionLive(ref.conversationId);
    if (live?.run) {
      await this.syncLiveProgress(ref.id, live);
      return;
    }
    const l = await this.app.ledgerSnapshot();
    const a = l.data.assignments.find((a) => a.id === ref.id);
    if (!a) return;
    for (const sid of (l.selfSubmissions[a.id] ?? []).slice(-1)) {
      const record = await this.app.sessionSubmissionStatus(sid);
      if (!record) continue;
      if (record.status !== "done" && record.status !== "unanswered") continue;
      const id = `self:${a.id}:${sid}`;
      if (l.selfSeen.includes(id) || await this.app.hasReport(id, a.id))
        continue;
      if (record.status === "unanswered") {
        yield {
          id,
          assignmentId: a.id,
          kind: "failed",
          text: `后台执行未完成：${"reason" in record ? record.reason : "未知错误"}`,
          createdAt: Date.now(),
        };
        continue;
      }
      let text = "";
      let stopReason: string | undefined;
      if (record.type === "input" && record.status === "done") {
        const e = await this.app.sessionEntry(record.answer as EntryId);
        const m = e?.model?.[0];
        if (m?.role === "assistant") {
          stopReason = m.stopReason;
          if (!m.content.some((x) => x.type === "toolCall"))
            text = textOf(m.content);
        }
      }
      if (stopReason === "length") {
        const continues = a.inputIds.filter((x) =>
          x.startsWith("length-continue:"),
        ).length;
        if (continues < 3) {
          await this.send(ref, {
            inputId: `length-continue:${a.id}:${sid}`,
            text: "上一条回复因达到单次输出长度上限被截断，请紧接截断处继续完成派工目标并核验结果，不要重复已完成的操作。",
          });
          await this.app.updateLedger((draft) => {
            if (!draft.selfSeen.includes(id)) draft.selfSeen.push(id);
          });
        } else {
          yield {
            id,
            assignmentId: a.id,
            kind: "blocked",
            text: "后台执行连续触发单次输出长度上限，需要负责人检查进展后继续派工",
            createdAt: Date.now(),
          };
        }
        continue;
      }
      const work = l.data.works.find((w) => w.id === a.workId);
      const hasPendingReply = l.effects.some(
        (e) => e.assignmentId === a.id && e.kind === "send",
      );
      const waiting =
        work?.phase === "waiting" ||
        hasPendingReply ||
        l.data.attentions.some(
          (x) => x.assignmentId === a.id && x.state === "open",
        );
      if (!text.trim() || waiting) {
        if (!waiting)
          yield {
            id,
            assignmentId: a.id,
            kind: "blocked",
            text: "后台执行本轮结束但未提交结果，需要负责人检查并继续派工",
            createdAt: Date.now(),
          };
        else
          await this.app.updateLedger((draft) => {
            if (!draft.selfSeen.includes(id)) draft.selfSeen.push(id);
          });
        continue;
      }
      const evidence = l.data.artifacts
        .filter((x) => x.workId === a.workId)
        .map((x) => ({
          ...(x.path ? { path: x.path } : {}),
          ...(x.hash ? { hash: x.hash } : {}),
          ...(x.url ? { url: x.url } : {}),
          ...(x.text ? { text: x.text } : {}),
        }));
      yield {
        id,
        assignmentId: a.id,
        kind: "ready",
        text,
        evidence,
        createdAt: Date.now(),
      };
    }
  }
}
