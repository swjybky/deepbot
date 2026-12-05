import { randomUUID } from "node:crypto";
import { DurableRecords, KeyedSerial } from "../connectors/support.ts";
import { allowedPath } from "../policy/gate.ts";
import type { Brief, LocalAgentId, Report, SessionRef } from "../protocol.ts";
import { errorMessage } from "../wire-values.ts";
import { AgyRpcError, classifyAgyFailure } from "./agy-cli.ts";
import type { BridgeMcpServer } from "./bridge-mcp.ts";
import {
  AgyAcpSession,
  extractCandidatePaths,
  isDeepBotMcpTool,
  WEB_READ_TOOLS,
  WORKER_SAFE_BUILTIN_TOOLS,
  WRITE_FILE_TOOLS,
  type AgyOpenMode,
  type AgyOpenResult,
} from "./agy-acp-session.ts";
import {
  classifyAgyAttemptFailure,
  evaluateZeroSideEffectRebuild,
  logAgyRecoveryEvent,
  MAX_WORKER_SIDE_EFFECT_RECOVERIES,
  type AgyModelBreaker,
} from "./agy-breaker.ts";
import type { AgyRuntimeHost } from "./agy-runtime.ts";

export type AgyWorkerToolLog = {
  entryId: number;
  tool: string;
  text: string;
  isError: boolean;
  timestamp: number;
};

type AgyWorkerInput = {
  inputId: string;
  text: string;
  state: "queued" | "running" | "done";
  output: string;
};

type AgyWorkerRecord = {
  assignmentId: string;
  brief: Brief;
  model: string;
  sessionId?: string;
  ref?: SessionRef;
  inputs: AgyWorkerInput[];
  reports: Report[];
  toolLogs: AgyWorkerToolLog[];
  cancelled: boolean;
  turnCount: number;
  modelRecoveryCount?: number;
  lastRecoveredAt?: number;
};

type WorkerSessionSlot = {
  assignmentId: string;
  conversationId: string;
  acp: AgyAcpSession;
  bridge: Awaited<ReturnType<BridgeMcpServer["openSession"]>>;
  activeTaskId: string;
};

export interface AgyWorkerRuntimeBridge {
  readonly host: AgyRuntimeHost;
  readonly breaker: AgyModelBreaker;
  isClosing(): boolean;
  workerRecoveryBackoffMs(): number;
  syncUnavailableModels(agentId?: LocalAgentId): void;
  recordModelConfirmedFailure(modelId: string, reason: string, immediateOpen?: boolean): void;
  triggerCatalogRefresh(agentId?: LocalAgentId): void;
  formatActionableModelError(modelId: string, error?: unknown): string;
}

/** Manages durable background SelfWorker sessions powered by `agy acp`. */
export class AgyWorkerRunner {
  private readonly runtime: AgyWorkerRuntimeBridge;
  private readonly workerSerial = new KeyedSerial();
  private readonly workerSlots = new Map<string, WorkerSessionSlot>();
  private readonly pumpingWorkers = new Set<string>();
  private workerStore: DurableRecords<AgyWorkerRecord> | undefined;
  private nextLogEntryId = 1;

  constructor(runtime: AgyWorkerRuntimeBridge) {
    this.runtime = runtime;
  }

  private get records(): DurableRecords<AgyWorkerRecord> {
    return (this.workerStore ??= new DurableRecords<AgyWorkerRecord>(this.runtime.host.dataDir, "self-agy"));
  }

  slotCount(): number {
    return this.workerSlots.size;
  }

  private disposeWorkerSlot(assignmentId: string, slot: WorkerSessionSlot, byHost = true): void {
    slot.acp.kill({ byHost });
    slot.bridge.revoke();
    if (this.workerSlots.get(assignmentId) === slot) {
      this.workerSlots.delete(assignmentId);
    }
  }

  private async resolveWorkerModel(record: AgyWorkerRecord): Promise<string> {
    const latest = await this.runtime.host.resolveBotAntigravityModel?.(record.brief.botId);
    if (latest !== undefined && latest !== record.model) {
      record.model = latest;
      this.records.put(record);
    }
    return record.model;
  }

  async startWorker(input: {
    assignmentId: string;
    brief: Brief;
    modelId: string;
    reuseSessionId?: string;
    extraDirectories: string[];
  }): Promise<SessionRef> {
    return this.workerSerial.run(input.assignmentId, async () => {
      let record = this.records.get(input.assignmentId);
      if (record?.ref) {
        await this.resolveWorkerModel(record);
        return record.ref;
      }
      const latestModel = input.modelId;
      record ??= {
        assignmentId: input.assignmentId,
        brief: input.brief,
        model: latestModel,
        inputs: [],
        reports: [],
        toolLogs: [],
        cancelled: false,
        turnCount: 0,
      };
      this.records.put(record);

      const breakerDecision = this.runtime.breaker.beforeAttempt("antigravity", latestModel);
      if (!breakerDecision.allowed) {
        this.runtime.triggerCatalogRefresh("antigravity");
        logAgyRecoveryEvent({
          scope: "worker",
          threadOrAssignmentId: input.assignmentId,
          modelId: latestModel,
          generation: 0,
          processAgeMs: 0,
          failureKind: "model_not_found",
          hasSideEffects: false,
          action: "breaker_open",
          outcome: "failed",
        });
        throw new AgyRpcError({
          message: this.runtime.formatActionableModelError(latestModel),
          method: "session/set_model",
          code: -32602,
          modelId: latestModel,
          failureKind: "model_not_found",
        });
      }

      const openOnce = async (reuseSessionId?: string): Promise<{ slot: WorkerSessionSlot; opened: AgyOpenResult }> => {
        const preliminaryId = reuseSessionId ?? `pending-${randomUUID()}`;
        const slot = await this.ensureWorkerSlot(input.assignmentId, `agy:${preliminaryId}`);
        try {
          const opened = await slot.acp.ensureOpen({
            env: this.runtime.host.env(),
            cwd: input.brief.cwd,
            additionalDirectories: input.extraDirectories,
            mcpServer: slot.bridge.mcpServer,
            ...(reuseSessionId ? { resumeSessionId: reuseSessionId } : {}),
            modelId: latestModel,
            onAdvertisedModels: models => this.runtime.host.onAdvertisedModels?.(models),
          });
          return { slot, opened };
        } catch (error) {
          this.disposeWorkerSlot(input.assignmentId, slot, false);
          throw error;
        }
      };

      let slot: WorkerSessionSlot;
      let opened: AgyOpenResult;
      try {
        ({ slot, opened } = await openOnce(input.reuseSessionId));
      } catch (error) {
        const { rpcError, failureKind } = classifyAgyAttemptFailure(error, false);
        if (failureKind === "cancelled_by_host") {
          this.runtime.breaker.releaseHalfOpenProbe("antigravity", latestModel);
          throw error;
        }
        if (failureKind === "model_not_found" && input.reuseSessionId && !rpcError?.rejectedByAdvertisedCatalog) {
          try {
            ({ slot, opened } = await openOnce(undefined));
          } catch (retryError) {
            const retry = classifyAgyAttemptFailure(retryError, false);
            if (retry.failureKind === "model_not_found") {
              this.runtime.recordModelConfirmedFailure(
                latestModel,
                errorMessage(retryError),
                Boolean(retry.rpcError?.rejectedByAdvertisedCatalog),
              );
            } else {
              this.runtime.breaker.releaseHalfOpenProbe("antigravity", latestModel);
            }
            throw retryError;
          }
        } else {
          if (failureKind === "model_not_found") {
            this.runtime.recordModelConfirmedFailure(
              latestModel,
              errorMessage(error),
              Boolean(rpcError?.rejectedByAdvertisedCatalog),
            );
          } else {
            this.runtime.breaker.releaseHalfOpenProbe("antigravity", latestModel);
          }
          throw error;
        }
      }

      if (this.runtime.breaker.recordSuccess("antigravity", latestModel)) {
        this.runtime.syncUnavailableModels("antigravity");
      }
      const conversationId = `agy:${opened.sessionId}`;
      slot.conversationId = conversationId;
      record = this.records.get(input.assignmentId)!;
      record.model = latestModel;
      record.sessionId = opened.sessionId;
      record.turnCount = opened.openMode === "created_fresh" ? 0 : Math.max(1, record.turnCount);
      record.ref = {
        assignee: "self",
        id: input.assignmentId,
        conversationId,
      };
      this.records.put(record);
      return record.ref;
    });
  }

  async sendWorker(ref: SessionRef, input: { inputId: string; text: string }): Promise<void> {
    await this.workerSerial.run(ref.id, async () => {
      const record = this.records.get(ref.id);
      if (!record || !record.ref) throw new Error("后台执行会话不存在");
      if (record.cancelled) throw new Error("派工已停止");
      await this.resolveWorkerModel(record);
      if (record.inputs.some(item => item.inputId === input.inputId)) return;
      record.inputs.push({ inputId: input.inputId, text: input.text, state: "queued", output: "" });
      this.records.put(record);
      this.pumpWorker(ref.id);
    });
  }

  async cancelWorker(ref: SessionRef): Promise<void> {
    await this.workerSerial.run(ref.id, async () => {
      const record = this.records.get(ref.id);
      if (!record || record.cancelled) return;
      record.cancelled = true;
      this.records.put(record);
      const slot = this.workerSlots.get(ref.id);
      if (slot) {
        slot.acp.cancelTurn();
        this.disposeWorkerSlot(ref.id, slot, true);
      }
    });
  }

  async reattachWorker(ref: SessionRef): Promise<"alive" | "lost"> {
    return this.workerSerial.run(ref.id, async () => {
      const record = this.records.get(ref.id);
      if (!record?.sessionId || record.cancelled) return "lost";
      await this.resolveWorkerModel(record);
      const interrupted = record.inputs.find(item => item.state === "running");
      if (interrupted) {
        interrupted.state = "done";
        const recoveryId = `recover:${interrupted.inputId}`;
        if (!record.inputs.some(item => item.inputId === recoveryId)) {
          record.inputs.push({
            inputId: recoveryId,
            text: "DeepBot 重启后恢复了此后台会话。上一轮在运行中被中断，未知副作用命令不会自动重放；请先检查当前目录和文件现场，再继续完成未完的派工目标。",
            state: "queued",
            output: "",
          });
        }
        this.records.put(record);
      }
      if (record.inputs.some(item => item.state === "queued")) {
        this.pumpWorker(ref.id);
      }
      return "alive";
    });
  }

  workerEvents(ref: SessionRef, cursor?: string): Report[] {
    const record = this.records.get(ref.id);
    if (!record) return [];
    return this.records.after(record, cursor);
  }

  workerExecutionLog(assignmentId: string, before?: number): {
    assignmentId: string;
    entryId: number;
    tool: string;
    kind: string;
    details: unknown;
  }[] {
    const record = this.records.get(assignmentId);
    if (!record) return [];
    return [...record.toolLogs]
      .filter(entry => before === undefined || entry.entryId < before)
      .reverse()
      .slice(0, 40)
      .map(entry => ({
        assignmentId,
        entryId: entry.entryId,
        tool: entry.tool,
        kind: "result",
        details: {
          text: entry.text,
          isError: entry.isError,
          timestamp: entry.timestamp,
        },
      }));
  }

  private async ensureWorkerSlot(assignmentId: string, conversationId: string): Promise<WorkerSessionSlot> {
    const existing = this.workerSlots.get(assignmentId);
    if (existing) return existing;
    let slotRef: WorkerSessionSlot | undefined;
    const bridge = await this.runtime.host.bridgeMcp.openSession({
      tools: () =>
        this.runtime.host.workerToolsFor(
          slotRef?.conversationId ?? conversationId,
          () => slotRef?.activeTaskId ?? `agy-worker-${randomUUID()}`,
        ),
    });
    const acp = new AgyAcpSession(
      async ({ name, rawInput, locations }) => {
        if (isDeepBotMcpTool(name, rawInput)) return true;
        const cid = slotRef?.conversationId ?? conversationId;
        const wctx = await this.runtime.host.workingContext(cid);
        if (WEB_READ_TOOLS.has(name)) return wctx.settings.permissions.browser;
        if (WRITE_FILE_TOOLS.has(name)) {
          const paths = extractCandidatePaths(rawInput, locations);
          if (!paths.length) return false;
          const allowedCtx = { ...wctx, roots: [...wctx.roots, this.runtime.host.tmpFolder()] };
          for (const candidate of paths) {
            await allowedPath(allowedCtx, candidate);
          }
          return true;
        }
        if (WORKER_SAFE_BUILTIN_TOOLS.has(name)) return true;
        return false;
      },
      { role: "worker" },
    );
    const slot: WorkerSessionSlot = {
      assignmentId,
      conversationId,
      acp,
      bridge,
      activeTaskId: `agy-worker-${randomUUID()}`,
    };
    slotRef = slot;
    this.workerSlots.set(assignmentId, slot);
    return slot;
  }

  private failWorkerInput(record: AgyWorkerRecord, inputId: string, text: string): void {
    const savedInput = record.inputs.find(item => item.inputId === inputId);
    if (savedInput) savedInput.state = "done";
    this.records.report(record, { kind: "failed", text }, `failed:${inputId}`);
  }

  private pumpWorker(assignmentId: string): void {
    if (this.runtime.isClosing() || this.pumpingWorkers.has(assignmentId)) return;
    this.pumpingWorkers.add(assignmentId);
    void (async () => {
      let failedFatal = false;
      try {
        while (!this.runtime.isClosing()) {
          let record = this.records.get(assignmentId);
          if (!record || record.cancelled || !record.sessionId) break;
          const nextInput = record.inputs.find(item => item.state === "queued");
          if (!nextInput) break;
          nextInput.state = "running";
          nextInput.output = "";
          this.records.put(record);

          const recordToolLog = (tool: string, text: string, isError: boolean) => {
            const cur = this.records.get(assignmentId);
            if (!cur) return;
            const entryId = (cur.toolLogs.at(-1)?.entryId ?? 0) + (this.nextLogEntryId++);
            cur.toolLogs = [
              ...cur.toolLogs.slice(-199),
              { entryId, tool, text: text.slice(0, 8000), isError, timestamp: Date.now() },
            ];
            this.records.put(cur);
          };

          let zeroSideEffectAttempt = 0;
          let forceFresh = false;
          let continueOuter = false;

          while (!this.runtime.isClosing()) {
            record = this.records.get(assignmentId);
            if (!record || record.cancelled || !record.sessionId) {
              failedFatal = true;
              break;
            }
            const activeModel = await this.resolveWorkerModel(record);
            const breakerDecision = this.runtime.breaker.beforeAttempt("antigravity", activeModel);
            if (!breakerDecision.allowed) {
              this.runtime.triggerCatalogRefresh("antigravity");
              logAgyRecoveryEvent({
                scope: "worker",
                threadOrAssignmentId: assignmentId,
                modelId: activeModel,
                generation: 0,
                processAgeMs: 0,
                failureKind: "model_not_found",
                hasSideEffects: false,
                action: "breaker_open",
                outcome: "failed",
              });
              this.failWorkerInput(
                record,
                nextInput.inputId,
                `后台执行未完成：${this.runtime.formatActionableModelError(activeModel)}`,
              );
              failedFatal = true;
              break;
            }

            const slot = await this.ensureWorkerSlot(assignmentId, `agy:${record.sessionId}`);
            const wasReusedLive = slot.acp.isHealthy();
            slot.activeTaskId = `agy-worker-${randomUUID()}`;
            slot.bridge.drainCalls();
            let terminatedForWait = false;
            let finalSegmentText = "";
            let workerToolStepCount = 0;
            let mcpCallCount = 0;
            let roundIndex = record.turnCount + 1;
            let openedMode: AgyOpenMode | undefined;

            slot.bridge.setHooks({
              onStep: ev => {
                mcpCallCount += 1;
                if (ev.state === "running") {
                  finalSegmentText = "";
                  if (!["report_progress", "report_question", "pass_wait"].includes(ev.name)) {
                    void this.runtime.host.syncWorkerProgress(assignmentId, `第 ${roundIndex} 轮 · 正在执行 ${ev.name}`);
                  }
                }
              },
              onTerminate: () => {
                terminatedForWait = true;
              },
            });

            try {
              const wctx = await this.runtime.host.workingContext(slot.conversationId).catch(() => undefined);
              const extraDirs = wctx ? [...new Set([...wctx.roots, this.runtime.host.tmpFolder()])] : [this.runtime.host.tmpFolder()];
              const opened = await slot.acp.ensureOpen({
                env: this.runtime.host.env(),
                cwd: record.brief.cwd,
                additionalDirectories: extraDirs,
                mcpServer: slot.bridge.mcpServer,
                ...(!forceFresh && record.sessionId ? { resumeSessionId: record.sessionId } : {}),
                modelId: activeModel,
                onAdvertisedModels: models => this.runtime.host.onAdvertisedModels?.(models),
              });
              openedMode = opened.openMode;
              record = this.records.get(assignmentId)!;
              record.sessionId = opened.sessionId;
              slot.conversationId = `agy:${opened.sessionId}`;
              if (record.ref) record.ref.conversationId = slot.conversationId;
              if (opened.openMode === "created_fresh") record.turnCount = 0;
              this.records.put(record);

              const promptBlocks: string[] = [];
              if (record.turnCount === 0) {
                promptBlocks.push(this.runtime.host.workerSystemContract(record.brief));
              }
              promptBlocks.push(nextInput.text);

              let lastWorkerStatus = "";
              const reportWorkerStatus = (status: string) => {
                if (status === lastWorkerStatus) return;
                lastWorkerStatus = status;
                void this.runtime.host.syncWorkerProgress(assignmentId, status);
              };
              await slot.acp.prompt(
                [{ type: "text", text: promptBlocks.join("\n\n") }],
                {
                  onThought: () => {
                    reportWorkerStatus(`第 ${roundIndex} 轮 · 正在思考与整理下一步`);
                  },
                  onToolUpdate: step => {
                    workerToolStepCount += 1;
                    if (step.state === "running") {
                      finalSegmentText = "";
                      reportWorkerStatus(`第 ${roundIndex} 轮 · 正在执行 ${step.name}`);
                    } else {
                      roundIndex += 1;
                      recordToolLog(
                        step.name,
                        step.rawArgs !== undefined ? JSON.stringify(step.rawArgs) : step.state,
                        step.state === "failed",
                      );
                    }
                  },
                  onReplyChunk: chunk => {
                    if (!terminatedForWait) finalSegmentText += chunk;
                  },
                },
              );

              const mcpCalls = slot.bridge.drainCalls();
              for (const call of mcpCalls) {
                recordToolLog(call.name, call.outputText, call.isError);
              }

              record = this.records.get(assignmentId)!;
              if (record.cancelled || this.runtime.isClosing()) {
                this.runtime.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                failedFatal = true;
                break;
              }

              if (zeroSideEffectAttempt > 0) {
                if (this.runtime.breaker.recordPoisonRecovered("antigravity", activeModel)) {
                  this.runtime.syncUnavailableModels("antigravity");
                }
                logAgyRecoveryEvent({
                  scope: "worker",
                  threadOrAssignmentId: assignmentId,
                  modelId: activeModel,
                  generation: opened.generation,
                  processAgeMs: slot.acp.processAgeMs(),
                  failureKind: "model_not_found",
                  hasSideEffects: false,
                  action: opened.openMode === "created_fresh" ? "recycle_and_retry_new" : "recycle_and_retry_load",
                  outcome: "recovered",
                });
              } else if (this.runtime.breaker.recordSuccess("antigravity", activeModel)) {
                this.runtime.syncUnavailableModels("antigravity");
              }

              const savedInput = record.inputs.find(item => item.inputId === nextInput.inputId);
              if (savedInput) {
                savedInput.state = "done";
                savedInput.output = finalSegmentText.trim();
              }
              record.turnCount += 1;
              this.records.put(record);

              const waiting = terminatedForWait || await this.runtime.host.isWorkerWaiting(assignmentId, record.brief.workId);
              if (waiting) {
                continueOuter = true;
                break;
              }

              const text = finalSegmentText.trim();
              if (!text) {
                this.records.report(
                  record,
                  {
                    kind: "blocked",
                    text: "后台执行本轮结束但未提交结果，需要负责人检查并继续派工",
                  },
                  `blocked:${nextInput.inputId}`,
                );
                continueOuter = true;
                break;
              }
              const evidence = await this.runtime.host.workerArtifacts(record.brief.workId);
              this.records.report(
                record,
                {
                  kind: "ready",
                  text,
                  ...(evidence?.length ? { evidence } : {}),
                },
                `ready:${nextInput.inputId}`,
              );
              continueOuter = true;
              break;
            } catch (error) {
              const mcpCalls = slot.bridge.drainCalls();
              for (const call of mcpCalls) {
                recordToolLog(call.name, call.outputText, call.isError);
              }
              record = this.records.get(assignmentId);
              const { rpcError, failureKind, recoverable } = classifyAgyAttemptFailure(
                error,
                !record || record.cancelled || this.runtime.isClosing(),
              );

              if (failureKind === "cancelled_by_host") {
                this.runtime.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                failedFatal = true;
                break;
              }

              const hasSideEffects =
                workerToolStepCount > 0 ||
                mcpCallCount > 0 ||
                mcpCalls.length > 0 ||
                finalSegmentText.length > 0;
              const errGen = rpcError?.generation ?? slot.acp.generation;
              const errAge = rpcError?.processAgeMs ?? slot.acp.processAgeMs();

              if (recoverable) {
                slot.acp.markPoisoned();
                this.disposeWorkerSlot(assignmentId, slot, false);

                if (!hasSideEffects) {
                  const decision = evaluateZeroSideEffectRebuild({
                    rpcError,
                    failureKind,
                    forceFresh,
                    openedMode,
                    attempts: zeroSideEffectAttempt,
                    wasReusedLive,
                  });
                  if (decision.canRebuild) {
                    zeroSideEffectAttempt += 1;
                    if (decision.shouldDropBadSession) forceFresh = true;
                    await this.runtime.host.syncWorkerProgress(assignmentId, "反重力模型缓存异常，正在重建进程重试…");
                    continue;
                  }
                  if (failureKind === "model_not_found") {
                    this.runtime.recordModelConfirmedFailure(activeModel, errorMessage(error), decision.rejectedByCatalog);
                  } else {
                    this.runtime.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                  }
                  logAgyRecoveryEvent({
                    scope: "worker",
                    threadOrAssignmentId: assignmentId,
                    modelId: activeModel,
                    generation: errGen,
                    processAgeMs: errAge,
                    failureKind,
                    hasSideEffects: false,
                    action: this.runtime.breaker.isOpen("antigravity", activeModel) ? "breaker_open" : "recycle_and_retry_load",
                    outcome: "failed",
                  });
                  this.failWorkerInput(
                    record!,
                    nextInput.inputId,
                    `后台执行未完成：${failureKind === "model_not_found" ? this.runtime.formatActionableModelError(activeModel, error) : errorMessage(error)}`,
                  );
                  failedFatal = true;
                  break;
                }

                // Mid-turn failure AFTER external side effects: never replay original input.
                const usedRecoveries = record!.modelRecoveryCount ?? 0;
                const breakerOpen = this.runtime.breaker.isOpen("antigravity", activeModel);
                if (!breakerOpen && usedRecoveries < MAX_WORKER_SIDE_EFFECT_RECOVERIES) {
                  this.runtime.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                  const nextCount = usedRecoveries + 1;
                  const savedIndex = record!.inputs.findIndex(item => item.inputId === nextInput.inputId);
                  if (savedIndex >= 0) record!.inputs[savedIndex]!.state = "done";
                  record!.modelRecoveryCount = nextCount;
                  record!.lastRecoveredAt = Date.now();
                  const recoveryId = `model-recover:${nextInput.inputId}:${nextCount}`;
                  if (!record!.inputs.some(item => item.inputId === recoveryId)) {
                    const recoveryInput: AgyWorkerInput = {
                      inputId: recoveryId,
                      text: "后台反重力进程因模型缓存失效已自动重建，上一轮在运行中途中断。未知副作用命令不会自动重放；请先检查当前目录和文件现场，不要重复已完成的操作，再继续完成未完的派工目标。",
                      state: "queued",
                      output: "",
                    };
                    if (savedIndex >= 0) record!.inputs.splice(savedIndex + 1, 0, recoveryInput);
                    else record!.inputs.push(recoveryInput);
                  }
                  this.records.put(record!);
                  recordToolLog(
                    "agy_recovery",
                    `反重力进程在执行中途遭遇 ${failureKind}，已销毁旧进程并排队核对现场续跑（第 ${nextCount}/${MAX_WORKER_SIDE_EFFECT_RECOVERIES} 次）`,
                    true,
                  );
                  await this.runtime.host.syncWorkerProgress(assignmentId, "反重力进程模型缓存失效，已自动重建进程核对现场继续");
                  logAgyRecoveryEvent({
                    scope: "worker",
                    threadOrAssignmentId: assignmentId,
                    modelId: activeModel,
                    generation: errGen,
                    processAgeMs: errAge,
                    failureKind,
                    hasSideEffects: true,
                    action: "quarantine_and_continue_worker",
                    outcome: "recovered",
                  });
                  if (nextCount >= 2) {
                    const backoffMs = this.runtime.workerRecoveryBackoffMs();
                    if (backoffMs > 0) {
                      await new Promise<void>(resolve => setTimeout(resolve, backoffMs));
                    }
                  }
                  continueOuter = true;
                  break;
                }

                // Side-effect recovery budget exhausted or breaker open.
                if (failureKind === "model_not_found") {
                  this.runtime.recordModelConfirmedFailure(activeModel, errorMessage(error));
                } else {
                  this.runtime.breaker.releaseHalfOpenProbe("antigravity", activeModel);
                }
                logAgyRecoveryEvent({
                  scope: "worker",
                  threadOrAssignmentId: assignmentId,
                  modelId: activeModel,
                  generation: errGen,
                  processAgeMs: errAge,
                  failureKind,
                  hasSideEffects: true,
                  action: "quarantine_no_replay",
                  outcome: "failed",
                });
                this.failWorkerInput(
                  record!,
                  nextInput.inputId,
                  `后台执行未完成：反重力进程多次因模型缓存异常中断（已达续跑上限），请检查现场后重试或切换模型`,
                );
                failedFatal = true;
                break;
              }

              // Non-recoverable failure (e.g. auth_error, rpc_timeout, unknown).
              this.runtime.breaker.releaseHalfOpenProbe("antigravity", activeModel);
              if (!slot.acp.isHealthy()) {
                this.disposeWorkerSlot(assignmentId, slot, false);
              }
              this.failWorkerInput(
                record!,
                nextInput.inputId,
                `后台执行未完成：${failureKind === "auth_error" ? classifyAgyFailure(errorMessage(error), { modelId: activeModel }) : errorMessage(error)}`,
              );
              failedFatal = true;
              break;
            } finally {
              slot.bridge.setHooks({});
            }
          }

          if (failedFatal || !continueOuter) break;
        }
      } finally {
        this.pumpingWorkers.delete(assignmentId);
        const latest = this.records.get(assignmentId);
        const currentSlot = this.workerSlots.get(assignmentId);
        const hasQueued = Boolean(latest?.inputs.some(item => item.state === "queued"));
        if (currentSlot && (failedFatal || !latest || latest.cancelled || !currentSlot.acp.isHealthy() || !hasQueued)) {
          // Always tear down idle, unhealthy, or failed worker slots so poisoned processes never leak.
          this.disposeWorkerSlot(assignmentId, currentSlot, !latest || latest.cancelled);
        }
        if (!failedFatal && !this.runtime.isClosing() && latest && !latest.cancelled && hasQueued) {
          this.pumpWorker(assignmentId);
        }
      }
    })();
  }

  close(): void {
    for (const [assignmentId, slot] of [...this.workerSlots.entries()]) {
      this.disposeWorkerSlot(assignmentId, slot, true);
    }
    this.workerSlots.clear();
  }
}
