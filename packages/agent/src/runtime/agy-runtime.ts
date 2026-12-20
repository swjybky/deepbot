import { randomUUID } from "node:crypto";
import { KeyedSerial } from "../connectors/support.ts";
import { type WorkingContext } from "../policy/gate.ts";
import {
  type Brief,
  type ChatActivity,
  type ChatToolProgress,
  type ChatToolStep,
  type LocalAgentId,
  type Message,
  type Report,
  type SessionRef,
} from "../protocol.ts";
import { errorMessage } from "../wire-values.ts";
import {
  AgyRpcError,
  classifyAgyFailure,
  type AgyFailureKind,
} from "./agy-cli.ts";
import type { BridgeCallRecord, BridgeMcpServer, BridgeToolDefinition } from "./bridge-mcp.ts";
import { isDispatchTool, isSilentControlTool } from "./chat-tools.ts";
import { extractProducedPathsFromToolCall } from "./outbound-images.ts";
import type {
  CliFrontSessionRecord,
  FrontDispatchAnchor,
  FrontHandoffMessage,
  FrontHandoffPacket,
  FrontStateHashes,
  FrontStateSlice,
} from "../work/ledger.ts";
import {
  DEFAULT_FRONT_CONTEXT_BUDGET,
  evaluateFrontContextBudget,
  evaluatePostTurnRotation,
  HANDOFF_PACKET_MAX_CHARS,
  isPendingStopConfirmationMessage,
  renderFrontHandoffPacket,
  renderFrontStateDelta,
  type FrontContextBudgetConfig,
  type FrontContextRotateEvent,
  type FrontRotationDecision,
  type FrontRotationReason,
} from "./agy-context.ts";
import {
  AgyModelBreaker,
  classifyAgyAttemptFailure,
  DEFAULT_BREAKER_COOLDOWNS_MS,
  DEFAULT_BREAKER_WINDOW_MS,
  DEFAULT_CATALOG_REFRESH_MIN_INTERVAL_MS,
  DEFAULT_WORKER_RECOVERY_BACKOFF_MS,
  evaluateZeroSideEffectRebuild,
  logAgyRecoveryEvent,
  type ModelBreakerEntry,
  type ModelBreakerState,
} from "./agy-breaker.ts";
import {
  AgyAcpSession,
  isDeepBotMcpTool,
  summarizeSteps,
  WEB_READ_TOOLS,
  type AgyOpenMode,
  type AgyOpenResult,
  type AgyPromptPart,
  type AgyProtocolCapabilities,
  type AgySessionHealth,
  type AgyUsageUpdate,
} from "./agy-acp-session.ts";
import { localAgentDisplayName, type LocalAgentTransport } from "./local-agent-cli.ts";
import { AgyWorkerRunner, type AgyWorkerToolLog } from "./agy-worker.ts";

export {
  AgyAcpSession,
  AgyModelBreaker,
  AgyRpcError,
  DEFAULT_FRONT_CONTEXT_BUDGET,
  evaluateFrontContextBudget,
  evaluatePostTurnRotation,
  HANDOFF_PACKET_MAX_CHARS,
  isPendingStopConfirmationMessage,
  renderFrontHandoffPacket,
  renderFrontStateDelta,
  type AgyFailureKind,
  type AgyOpenMode,
  type AgyOpenResult,
  type AgyPromptPart,
  type AgyProtocolCapabilities,
  type AgySessionHealth,
  type AgyUsageUpdate,
  type AgyWorkerToolLog,
  type FrontContextBudgetConfig,
  type FrontContextRotateEvent,
  type FrontDispatchAnchor,
  type FrontHandoffMessage,
  type FrontHandoffPacket,
  type FrontRotationDecision,
  type FrontRotationReason,
  type ModelBreakerEntry,
  type ModelBreakerState,
};

export type AgyRuntimeOptions = {
  warmDebounceMs?: number;
  frontIdleMs?: number;
  frontMaxProcessAgeMs?: number;
  frontMaxSessionTurns?: number;
  frontMaxSessionDeltaTokens?: number;
  frontMaxSessionTotalTokens?: number;
  frontHardDeltaTokens?: number;
  frontFallbackMaxChars?: number;
  frontStaleGapMs?: number;
  frontHeavyReviewDeltaTokens?: number;
  breakerWindowMs?: number;
  breakerThreshold?: number;
  breakerCooldownsMs?: readonly number[];
  catalogRefreshMinIntervalMs?: number;
  workerRecoveryBackoffMs?: number;
};

export interface AgyRuntimeHost {
  readonly dataDir: string;
  readonly bridgeMcp: BridgeMcpServer;
  env(): NodeJS.ProcessEnv;
  tmpFolder(): string;
  workingContext(conversationId: string): Promise<WorkingContext>;
  findMessage(messageId: string, threadId: string): Promise<Message | undefined>;
  frontToolsFor(conversationId: string, getTaskId: () => string): BridgeToolDefinition[];
  workerToolsFor(conversationId: string, getTaskId: () => string): BridgeToolDefinition[];
  frontSystemContract(botId: string): Promise<{ text: string; hash: string }>;
  workerSystemContract(brief: Brief): string;
  getFrontSessionState(
    threadId: string,
    options?: { excludeMessageIds?: readonly string[] },
  ): Promise<{
    sessionId?: string;
    model?: string;
    turnCount?: number;
    recentContext?: string;
    handoffPacket?: FrontHandoffPacket;
    hasOpenAttentions?: boolean;
    pendingStopConfirmation?: boolean;
    baseTokens?: number;
    lastUsedTokens?: number;
    estimatedChars?: number;
    lastActiveAt?: number;
    systemContractHash?: string;
    stateHashes?: FrontStateHashes;
    lastBoardEmpty?: boolean;
    rotationPending?: boolean;
  }>;
  saveFrontSessionState(
    threadId: string,
    state: Omit<CliFrontSessionRecord, "engine">,
  ): Promise<void>;
  clearFrontSessionState?: (threadId: string) => Promise<void>;
  resolveBotAntigravityModel?: (botId: string) => Promise<string | undefined>;
  requestCatalogRefresh?: (agentId: LocalAgentId) => void;
  localAgentTransport?: (agentId: LocalAgentId) => LocalAgentTransport | undefined;
  onUnavailableModelsChanged?: (agentId: LocalAgentId, unavailable: readonly string[]) => void;
  projectFrontLive(
    threadId: string,
    state: { typing: boolean; activity?: ChatActivity; tools?: ChatToolProgress; error?: string },
  ): Promise<void>;
  commitFrontTurn(
    threadId: string,
    outcome: {
      botId: string;
      requestId: string;
      userMessageIds: string[];
      finalText: string;
      calls: BridgeCallRecord[];
      producedPaths?: string[];
      outputTexts?: string[];
      aborted: boolean;
      error?: string;
    },
  ): Promise<void>;
  onFrontTurnIdle?: (threadId: string) => void;
  onAdvertisedModels?: (models: readonly string[], agentId?: LocalAgentId) => void;
  syncWorkerProgress(assignmentId: string, progress: string): Promise<void>;
  isWorkerWaiting(assignmentId: string, workId: string): Promise<boolean>;
  workerArtifacts(workId: string): Promise<Report["evidence"]>;
}

const FRONT_IDLE_MS = 15 * 60_000;
const FRONT_MAX_PROCESS_AGE_MS = 30 * 60_000;
const FRONT_WARM_DEBOUNCE_MS = 300;

type FrontSessionSlot = {
  threadId: string;
  botId: string;
  conversationId: string;
  agentId: LocalAgentId;
  acp: AgyAcpSession;
  bridge: Awaited<ReturnType<BridgeMcpServer["openSession"]>>;
  activeTurn?: {
    taskId: string;
    requestId: string;
    hasToolCalls: boolean;
    aborted: boolean;
    settled: Promise<void>;
    producedPaths: Set<string>;
    outputTexts: string[];
  };
  idleTimer?: ReturnType<typeof setTimeout>;
};

export class AgyRuntime {
  private readonly host: AgyRuntimeHost;
  private readonly options: AgyRuntimeOptions;
  private readonly frontSerial = new KeyedSerial();
  private readonly frontSlots = new Map<string, FrontSessionSlot>();
  private readonly frontEpochs = new Map<string, number>();
  private readonly warmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeFrontInputs = new Map<string, { requestId: string; userMessageIds: readonly string[] }>();
  private readonly pendingFrontCounts = new Map<string, number>();
  private readonly lastCatalogRefreshAt = new Map<LocalAgentId, number>();
  private readonly breaker: AgyModelBreaker;
  private readonly workers: AgyWorkerRunner;
  private closing = false;

  constructor(host: AgyRuntimeHost, options: AgyRuntimeOptions = {}) {
    this.host = host;
    this.options = options;
    const windowMs = this.resolveTimingMs(
      options.breakerWindowMs,
      "DEEPBOT_AGY_BREAKER_WINDOW_MS",
      DEFAULT_BREAKER_WINDOW_MS,
    );
    const cooldownsMs = this.resolveCooldownsMs(options.breakerCooldownsMs);
    this.breaker = new AgyModelBreaker({
      windowMs,
      ...(options.breakerThreshold !== undefined ? { threshold: options.breakerThreshold } : {}),
      cooldownsMs,
    });
    this.workers = new AgyWorkerRunner({
      host: this.host,
      breaker: this.breaker,
      isClosing: () => this.closing,
      workerRecoveryBackoffMs: () => this.workerRecoveryBackoffMs(),
      syncUnavailableModels: agentId => this.syncUnavailableModels(agentId),
      recordModelConfirmedFailure: (modelId, reason, immediateOpen) =>
        this.recordModelConfirmedFailure("antigravity", modelId, reason, immediateOpen),
      triggerCatalogRefresh: agentId => this.triggerCatalogRefresh(agentId),
      formatActionableModelError: (modelId, error) => this.formatActionableModelError(modelId, error),
    });
  }

  private resolveCooldownsMs(explicit: readonly number[] | undefined): readonly number[] {
    if (explicit && explicit.length > 0) return explicit;
    const raw = this.host.env().DEEPBOT_AGY_BREAKER_COOLDOWN_MS;
    if (raw && raw.trim()) {
      const parsed = raw
        .split(",")
        .map(item => Number(item.trim()))
        .filter(n => Number.isFinite(n) && n >= 0);
      if (parsed.length > 0) return parsed;
    }
    return DEFAULT_BREAKER_COOLDOWNS_MS;
  }

  private catalogRefreshMinIntervalMs(): number {
    return this.resolveTimingMs(
      this.options.catalogRefreshMinIntervalMs,
      "DEEPBOT_AGY_REFRESH_THROTTLE_MS",
      DEFAULT_CATALOG_REFRESH_MIN_INTERVAL_MS,
    );
  }

  private workerRecoveryBackoffMs(): number {
    return this.resolveTimingMs(
      this.options.workerRecoveryBackoffMs,
      "DEEPBOT_AGY_WORKER_RECOVERY_BACKOFF_MS",
      DEFAULT_WORKER_RECOVERY_BACKOFF_MS,
    );
  }

  modelBreakerEntry(modelId: string, agentId: LocalAgentId = "antigravity"): Readonly<ModelBreakerEntry> | undefined {
    return this.breaker.entry(agentId, modelId);
  }

  unavailableModels(agentId: LocalAgentId = "antigravity"): string[] {
    return this.breaker.unavailableModels(agentId);
  }

  onCatalogRefreshed(agentId: LocalAgentId, concreteModels: readonly string[]): void {
    if (this.breaker.onCatalogObserved(agentId, concreteModels)) {
      this.syncUnavailableModels(agentId);
    }
  }

  onModelTestSucceeded(agentId: LocalAgentId, modelId: string): void {
    if (this.breaker.resetModel(agentId, modelId)) {
      this.syncUnavailableModels(agentId);
    }
  }

  private syncUnavailableModels(agentId: LocalAgentId = "antigravity"): void {
    this.host.onUnavailableModelsChanged?.(agentId, this.breaker.unavailableModels(agentId));
  }

  private recordModelConfirmedFailure(agentId: LocalAgentId, modelId: string, reason: string, immediateOpen = false): void {
    const recorded = this.breaker.recordConfirmedFailure(agentId, modelId, {
      reason,
      immediateOpen,
    });
    if (recorded.unavailableChanged) this.syncUnavailableModels(agentId);
    this.triggerCatalogRefresh(agentId);
  }

  private triggerCatalogRefresh(agentId: LocalAgentId = "antigravity"): void {
    if (this.closing || !this.host.requestCatalogRefresh) return;
    const now = Date.now();
    const last = this.lastCatalogRefreshAt.get(agentId) ?? 0;
    if (now - last < this.catalogRefreshMinIntervalMs()) return;
    this.lastCatalogRefreshAt.set(agentId, now);
    this.host.requestCatalogRefresh(agentId);
  }

  private formatActionableModelError(modelId: string, error?: unknown, agentId: LocalAgentId = "antigravity"): string {
    if (error instanceof AgyRpcError) {
      return classifyAgyFailure(error.message, {
        method: error.method,
        ...(error.code !== undefined ? { code: error.code } : {}),
        modelId,
        agentName: localAgentDisplayName(agentId),
      });
    }
    return classifyAgyFailure(`Unknown model ID: ${modelId}`, {
      method: "session/set_model",
      code: -32602,
      modelId,
      agentName: localAgentDisplayName(agentId),
    });
  }

  private resolveTimingMs(explicit: number | undefined, envKey: string, fallback: number): number {
    if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) return explicit;
    const raw = this.host.env()[envKey];
    if (raw !== undefined && raw.trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return fallback;
  }

  private logContextRotateEvent(event: FrontContextRotateEvent): void {
    try {
      process.stderr.write(`${JSON.stringify({ event: "agy.context.rotate", ...event })}\n`);
    } catch {
      // Ignore stderr write failures.
    }
  }

  private frontContextBudget(): FrontContextBudgetConfig {
    return {
      maxTurns: this.resolveTimingMs(
        this.options.frontMaxSessionTurns,
        "DEEPBOT_AGY_FRONT_MAX_TURNS",
        DEFAULT_FRONT_CONTEXT_BUDGET.maxTurns,
      ),
      maxDeltaTokens: this.resolveTimingMs(
        this.options.frontMaxSessionDeltaTokens,
        "DEEPBOT_AGY_FRONT_MAX_DELTA_TOKENS",
        DEFAULT_FRONT_CONTEXT_BUDGET.maxDeltaTokens,
      ),
      maxTotalTokens: this.resolveTimingMs(
        this.options.frontMaxSessionTotalTokens,
        "DEEPBOT_AGY_FRONT_MAX_TOTAL_TOKENS",
        DEFAULT_FRONT_CONTEXT_BUDGET.maxTotalTokens,
      ),
      hardDeltaTokens: this.resolveTimingMs(
        this.options.frontHardDeltaTokens,
        "DEEPBOT_AGY_FRONT_HARD_DELTA_TOKENS",
        DEFAULT_FRONT_CONTEXT_BUDGET.hardDeltaTokens,
      ),
      fallbackMaxChars: this.resolveTimingMs(
        this.options.frontFallbackMaxChars,
        "DEEPBOT_AGY_FRONT_MAX_CHARS",
        DEFAULT_FRONT_CONTEXT_BUDGET.fallbackMaxChars,
      ),
      staleGapMs: this.resolveTimingMs(
        this.options.frontStaleGapMs,
        "DEEPBOT_AGY_FRONT_STALE_GAP_MS",
        DEFAULT_FRONT_CONTEXT_BUDGET.staleGapMs,
      ),
      heavyReviewDeltaTokens: this.resolveTimingMs(
        this.options.frontHeavyReviewDeltaTokens,
        "DEEPBOT_AGY_FRONT_HEAVY_REVIEW_TOKENS",
        DEFAULT_FRONT_CONTEXT_BUDGET.heavyReviewDeltaTokens,
      ),
    };
  }

  private frontIdleMs(): number {
    return this.resolveTimingMs(this.options.frontIdleMs, "DEEPBOT_AGY_FRONT_IDLE_MS", FRONT_IDLE_MS);
  }

  private frontMaxProcessAgeMs(): number {
    return this.resolveTimingMs(
      this.options.frontMaxProcessAgeMs,
      "DEEPBOT_AGY_FRONT_MAX_AGE_MS",
      FRONT_MAX_PROCESS_AGE_MS,
    );
  }

  private warmDebounceMs(): number {
    return this.resolveTimingMs(this.options.warmDebounceMs, "DEEPBOT_AGY_WARM_DEBOUNCE_MS", FRONT_WARM_DEBOUNCE_MS);
  }

  private currentFrontEpoch(threadId: string): number {
    return this.frontEpochs.get(threadId) ?? 0;
  }

  private cancelWarmTimer(threadId: string): void {
    const timer = this.warmTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.warmTimers.delete(threadId);
    }
  }

  private bumpFrontEpoch(threadId: string): number {
    this.cancelWarmTimer(threadId);
    const next = this.currentFrontEpoch(threadId) + 1;
    this.frontEpochs.set(threadId, next);
    return next;
  }

  private disposeFrontSlot(threadId: string, slot: FrontSessionSlot, byHost = true): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      delete slot.idleTimer;
    }
    slot.acp.kill({ byHost });
    slot.bridge.revoke();
    if (this.frontSlots.get(threadId) === slot) {
      this.frontSlots.delete(threadId);
    }
  }

  frontSlotCount(): number {
    return this.frontSlots.size;
  }

  workerSlotCount(): number {
    return this.workers.slotCount();
  }

  frontSlotSnapshot(threadId: string): {
    health: AgySessionHealth;
    generation: number;
    sessionId?: string;
    appliedModel: string;
    spawnedAt: number;
    capabilities: Readonly<AgyProtocolCapabilities>;
    systemPromptApplied: boolean;
  } | undefined {
    const slot = this.frontSlots.get(threadId);
    if (!slot) return undefined;
    return {
      health: slot.acp.health,
      generation: slot.acp.generation,
      ...(slot.acp.sessionId ? { sessionId: slot.acp.sessionId } : {}),
      appliedModel: slot.acp.appliedModel,
      spawnedAt: slot.acp.spawnedAt,
      capabilities: { ...slot.acp.capabilities },
      systemPromptApplied: slot.acp.systemPromptApplied,
    };
  }

  activeFrontInput(conversationId: string) {
    return this.activeFrontInputs.get(conversationId);
  }

  hasActiveFrontTurn(threadId: string): boolean {
    return Boolean(this.frontSlots.get(threadId)?.activeTurn) || (this.pendingFrontCounts.get(threadId) ?? 0) > 0;
  }

  activeFrontTurnEvidence(threadId: string): {
    producedPaths: string[];
    outputTexts: string[];
    calls: readonly BridgeCallRecord[];
  } {
    const slot = this.frontSlots.get(threadId);
    if (!slot?.activeTurn) return { producedPaths: [], outputTexts: [], calls: [] };
    return {
      producedPaths: [...slot.activeTurn.producedPaths],
      outputTexts: [...slot.activeTurn.outputTexts],
      calls: slot.bridge.peekCalls(),
    };
  }

  /** Pre-warm a Bot's foreground `agy acp` session in `<bot.workspace>` without running a prompt. */
  warmFront(input: {
    botId: string;
    threadId: string;
    conversationId: string;
    workspace: string;
    additionalDirectories: string[];
    modelId: string;
    agentId?: LocalAgentId;
  }): void {
    if (this.closing) return;
    const agentId = input.agentId ?? "antigravity";
    const normalizedInput = { ...input, agentId };
    if (this.breaker.isOpen(agentId, input.modelId)) return;
    this.cancelWarmTimer(input.threadId);
    const scheduledEpoch = this.currentFrontEpoch(input.threadId);
    const debounceMs = this.warmDebounceMs();
    const timer = setTimeout(() => {
      this.warmTimers.delete(input.threadId);
      if (
        this.closing ||
        this.currentFrontEpoch(input.threadId) !== scheduledEpoch ||
        this.hasActiveFrontTurn(input.threadId) ||
        this.breaker.isOpen(agentId, input.modelId)
      ) {
        return;
      }
      void this.frontSerial.run(input.threadId, async () => {
        if (
          this.closing ||
          this.currentFrontEpoch(input.threadId) !== scheduledEpoch ||
          this.hasActiveFrontTurn(input.threadId) ||
          this.breaker.isOpen(agentId, input.modelId)
        ) {
          return;
        }
        const slot = await this.ensureFrontSlot(normalizedInput);
        if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch || this.hasActiveFrontTurn(input.threadId)) {
          if (!slot.acp.isHealthy()) this.disposeFrontSlot(input.threadId, slot, true);
          return;
        }
        try {
          const persisted = await this.host.getFrontSessionState(input.threadId);
          const systemContract = await this.host.frontSystemContract(input.botId);
          const guardActive = Boolean(persisted.hasOpenAttentions || persisted.pendingStopConfirmation);
          const budgetDecision =
            persisted.model === input.modelId
              ? evaluateFrontContextBudget({
                  persisted,
                  systemContractHash: systemContract.hash,
                  now: Date.now(),
                  guardActive,
                  budget: this.frontContextBudget(),
                })
              : { shouldRotate: false, deferred: false, hardLimitExceeded: false };
          let opened: AgyOpenResult;
          if (budgetDecision.shouldRotate && budgetDecision.reason) {
            const rotateStart = Date.now();
            if (slot.acp.isHealthy() && slot.acp.processAgeMs() < this.frontMaxProcessAgeMs()) {
              opened = await slot.acp.rotateSession({
                cwd: input.workspace,
                additionalDirectories: input.additionalDirectories,
                mcpServer: slot.bridge.mcpServer,
                modelId: input.modelId,
                systemPromptAppend: systemContract.text,
                onAdvertisedModels: models => this.host.onAdvertisedModels?.(models, agentId),
              });
              this.logContextRotateEvent({
                scope: "front",
                threadId: input.threadId,
                modelId: input.modelId,
                mode: "warm_hot",
                reason: budgetDecision.reason,
                generation: opened.generation,
                oldTurnCount: persisted.turnCount ?? 0,
                ...(budgetDecision.deltaTokens !== undefined ? { deltaTokens: budgetDecision.deltaTokens } : {}),
                ...(budgetDecision.totalTokens !== undefined ? { totalTokens: budgetDecision.totalTokens } : {}),
                durationMs: Date.now() - rotateStart,
              });
            } else {
              if (slot.acp.isHealthy()) {
                slot.acp.kill({ byHost: true });
              }
              opened = await slot.acp.ensureOpen({
                env: this.host.env(),
                cwd: input.workspace,
                additionalDirectories: input.additionalDirectories,
                mcpServer: slot.bridge.mcpServer,
                systemPromptAppend: systemContract.text,
                modelId: input.modelId,
                onAdvertisedModels: models => this.host.onAdvertisedModels?.(models, agentId),
              });
              this.logContextRotateEvent({
                scope: "front",
                threadId: input.threadId,
                modelId: input.modelId,
                mode: "warm_cold_fresh",
                reason: budgetDecision.reason,
                generation: opened.generation,
                oldTurnCount: persisted.turnCount ?? 0,
                ...(budgetDecision.deltaTokens !== undefined ? { deltaTokens: budgetDecision.deltaTokens } : {}),
                ...(budgetDecision.totalTokens !== undefined ? { totalTokens: budgetDecision.totalTokens } : {}),
                durationMs: Date.now() - rotateStart,
              });
            }
          } else {
            const canResume = persisted.model === input.modelId ? persisted.sessionId : undefined;
            opened = await slot.acp.ensureOpen({
              env: this.host.env(),
              cwd: input.workspace,
              additionalDirectories: input.additionalDirectories,
              mcpServer: slot.bridge.mcpServer,
              ...(canResume ? { resumeSessionId: canResume } : {}),
              systemPromptAppend: systemContract.text,
              modelId: input.modelId,
              onAdvertisedModels: models => this.host.onAdvertisedModels?.(models, agentId),
              onResumeFallback: () => {
                void this.host.clearFrontSessionState?.(input.threadId).catch(() => {});
              },
            });
          }
          if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch) {
            this.disposeFrontSlot(input.threadId, slot, true);
            return;
          }
          if (opened.openMode === "created_fresh") {
            await this.host.saveFrontSessionState(input.threadId, {
              sessionId: opened.sessionId,
              model: input.modelId,
              turnCount: 0,
              ...(opened.systemPromptApplied ? { systemContractHash: systemContract.hash } : {}),
            });
          } else {
            await this.host.saveFrontSessionState(input.threadId, {
              sessionId: opened.sessionId,
              model: input.modelId,
              turnCount: persisted.turnCount ?? 0,
              ...(persisted.baseTokens !== undefined ? { baseTokens: persisted.baseTokens } : {}),
              ...(persisted.lastUsedTokens !== undefined ? { lastUsedTokens: persisted.lastUsedTokens } : {}),
              ...(persisted.estimatedChars !== undefined ? { estimatedChars: persisted.estimatedChars } : {}),
              ...(persisted.lastActiveAt !== undefined ? { lastActiveAt: persisted.lastActiveAt } : {}),
              ...(persisted.systemContractHash !== undefined ? { systemContractHash: persisted.systemContractHash } : {}),
              ...(persisted.stateHashes !== undefined ? { stateHashes: persisted.stateHashes } : {}),
              ...(persisted.lastBoardEmpty !== undefined ? { lastBoardEmpty: persisted.lastBoardEmpty } : {}),
              ...(persisted.rotationPending !== undefined ? { rotationPending: persisted.rotationPending } : {}),
            });
          }
          if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch) {
            this.disposeFrontSlot(input.threadId, slot, true);
            return;
          }
          this.scheduleFrontIdle(slot);
        } catch {
          // Warmup is best-effort, but half-initialized slots must never linger.
          if (!slot.acp.isHealthy() || this.currentFrontEpoch(input.threadId) !== scheduledEpoch || this.closing) {
            this.disposeFrontSlot(input.threadId, slot, false);
          }
        }
      }).catch(() => {
        // Warmup is best-effort; actual turn dispatch surfaces real errors to the user.
      });
    }, debounceMs);
    this.warmTimers.set(input.threadId, timer);
  }

  /** Interrupt an active batch answer before any tool calls have executed, matching Pi Durable semantics. */
  async interruptFrontAnswer(threadId: string): Promise<boolean> {
    const slot = this.frontSlots.get(threadId);
    const active = slot?.activeTurn;
    if (!slot || !active || active.hasToolCalls || !active.requestId.startsWith("batch:")) {
      return false;
    }
    active.aborted = true;
    slot.acp.cancelTurn();
    await active.settled.catch(() => {});
    return true;
  }

  enqueueFrontTurn(input: {
    botId: string;
    threadId: string;
    conversationId: string;
    workspace: string;
    additionalDirectories: string[];
    modelId: string;
    agentId: LocalAgentId;
    requestId: string;
    userMessageIds: string[];
    stateSlices: FrontStateSlice[];
    turnText: string;
    boardJson?: string;
    openAttentionsJson?: string;
    images: { data: string; mimeType: string }[];
  }): void {
    if (this.closing) return;
    this.cancelWarmTimer(input.threadId);
    const turnEpoch = this.currentFrontEpoch(input.threadId);
    this.pendingFrontCounts.set(input.threadId, (this.pendingFrontCounts.get(input.threadId) ?? 0) + 1);
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
    void this.frontSerial.run(input.threadId, async () => {
      const finishPendingCount = (): number => {
        const nextCount = (this.pendingFrontCounts.get(input.threadId) ?? 1) - 1;
        if (nextCount <= 0) this.pendingFrontCounts.delete(input.threadId);
        else this.pendingFrontCounts.set(input.threadId, nextCount);
        return nextCount;
      };
      const isHostCancelled = () => this.closing || this.currentFrontEpoch(input.threadId) !== turnEpoch;

      if (isHostCancelled()) {
        finishPendingCount();
        resolveSettled();
        return;
      }

      const breakerDecision = this.breaker.beforeAttempt(input.agentId, input.modelId);
      if (!breakerDecision.allowed) {
        this.triggerCatalogRefresh(input.agentId);
        logAgyRecoveryEvent({
          scope: "front",
          threadOrAssignmentId: input.threadId,
          modelId: input.modelId,
          generation: 0,
          processAgeMs: 0,
          failureKind: "model_not_found",
          hasSideEffects: false,
          action: "breaker_open",
          outcome: "failed",
        });
        await this.host.commitFrontTurn(input.threadId, {
          botId: input.botId,
          requestId: input.requestId,
          userMessageIds: input.userMessageIds,
          finalText: "",
          calls: [],
          aborted: false,
          error: this.formatActionableModelError(input.modelId, undefined, input.agentId),
        });
        const nextCount = finishPendingCount();
        resolveSettled();
        if (nextCount <= 0 && !this.closing) this.host.onFrontTurnIdle?.(input.threadId);
        return;
      }

      const existing = this.frontSlots.get(input.threadId);
      if (
        existing &&
        existing.acp.isHealthy() &&
        existing.acp.processAgeMs() >= this.frontMaxProcessAgeMs()
      ) {
        // Soft idle rotation between turns: recycle aged process while preserving persisted cliSessions.
        this.disposeFrontSlot(input.threadId, existing, true);
      }

      const taskId = `agy-front-${randomUUID()}`;
      const turn = {
        taskId,
        requestId: input.requestId,
        hasToolCalls: false,
        aborted: false,
        settled,
        producedPaths: new Set<string>(),
        outputTexts: [] as string[],
      };
      this.activeFrontInputs.set(input.conversationId, { requestId: input.requestId, userMessageIds: input.userMessageIds });

      const stepList: { id: string; name: string; state: ChatToolStep["state"] }[] = [];
      let finalSegmentText = "";
      let terminatedByTool = false;
      let receiptDelivered = false;
      let mcpCallStarted = false;
      let currentActivity: ChatActivity = "processing";
      let liveChain = Promise.resolve();
      let lastLiveKey = "";

      const liveStateKey = (state: { typing: boolean; activity?: ChatActivity; tools?: ChatToolProgress }) =>
        `${state.typing ? 1 : 0}|${state.activity ?? ""}|${state.tools ? `${state.tools.earlier ?? 0}:${state.tools.steps.map(s => `${s.name}:${s.state}`).join(",")}` : ""}`;

      const queueLive = (state: { typing: boolean; activity?: ChatActivity; tools?: ChatToolProgress }) => {
        const key = liveStateKey(state);
        if (key === lastLiveKey) return;
        lastLiveKey = key;
        liveChain = liveChain
          .then(() => this.host.projectFrontLive(input.threadId, state))
          .catch(() => {});
      };

      const clearLive = () => {
        queueLive({ typing: false });
      };

      const publishLive = (nextActivity?: ChatActivity) => {
        if (nextActivity) currentActivity = nextActivity;
        const progress = summarizeSteps(stepList);
        queueLive({
          typing: true,
          activity: currentActivity,
          ...(progress ? { tools: progress } : {}),
        });
      };

      const recordStep = (id: string, name: string, state: ChatToolStep["state"]) => {
        turn.hasToolCalls = true;
        if (state === "running") {
          // Discard pre-tool narration so only independent post-tool text becomes a chat bubble.
          finalSegmentText = "";
        }
        const existingStep = stepList.find(item => item.id === id);
        if (existingStep) existingStep.state = state;
        else stepList.push({ id, name, state });
      };

      const upsertStep = (id: string, name: string, state: ChatToolStep["state"]) => {
        recordStep(id, name, state);
        publishLive(isDispatchTool(name) ? "dispatch" : "tool");
      };

      const bindSlot = (slot: FrontSessionSlot) => {
        if (slot.idleTimer) {
          clearTimeout(slot.idleTimer);
          delete slot.idleTimer;
        }
        slot.activeTurn = turn;
        slot.bridge.drainCalls();
        slot.bridge.setHooks({
          onStep: ev => {
            mcpCallStarted = true;
            if (isSilentControlTool(ev.name)) {
              turn.hasToolCalls = true;
              if (ev.terminate) {
                terminatedByTool = true;
                clearLive();
              }
              return;
            }
            if (ev.state === "running") {
              receiptDelivered = false;
              upsertStep(ev.callId, ev.name, "running");
              return;
            }
            recordStep(ev.callId, ev.name, ev.state);
            if (ev.terminate) {
              terminatedByTool = true;
              clearLive();
              return;
            }
            if (ev.state === "done" && ev.receipt === true) {
              receiptDelivered = true;
              if (!stepList.some(item => item.state === "running")) {
                clearLive();
              }
              return;
            }
            receiptDelivered = false;
            publishLive(isDispatchTool(ev.name) ? "dispatch" : "tool");
          },
          onTerminate: () => {
            terminatedByTool = true;
            clearLive();
          },
        });
      };

      let activeSlot: FrontSessionSlot | undefined;
      let recoveryAttempts = 0;
      let forceFresh = false;
      let recoveryAction: "recycle_and_retry_load" | "recycle_and_retry_new" = "recycle_and_retry_load";

      try {
        activeSlot = await this.ensureFrontSlot(input);
        bindSlot(activeSlot);

        while (true) {
          const slot = activeSlot;
          const wasReusedLive = slot.acp.isHealthy();
          let resumeFallbackTriggered = false;
          let openedMode: AgyOpenMode | undefined;
          try {
            const persisted = await this.host.getFrontSessionState(input.threadId, {
              excludeMessageIds: input.userMessageIds,
            });
            const systemContract = await this.host.frontSystemContract(input.botId);
            const budget = this.frontContextBudget();
            const preGuardActive = Boolean(persisted.hasOpenAttentions || persisted.pendingStopConfirmation);
            const preDecision =
              !forceFresh && persisted.model === input.modelId
                ? evaluateFrontContextBudget({
                    persisted,
                    systemContractHash: systemContract.hash,
                    now: Date.now(),
                    guardActive: preGuardActive,
                    budget,
                  })
                : { shouldRotate: false, deferred: false, hardLimitExceeded: false };

            let opened: AgyOpenResult;
            if (!forceFresh && preDecision.shouldRotate && preDecision.reason) {
              const rotateStart = Date.now();
              if (slot.acp.isHealthy() && slot.acp.processAgeMs() < this.frontMaxProcessAgeMs()) {
                opened = await slot.acp.rotateSession({
                  cwd: input.workspace,
                  additionalDirectories: input.additionalDirectories,
                  mcpServer: slot.bridge.mcpServer,
                  modelId: input.modelId,
                  systemPromptAppend: systemContract.text,
                  onAdvertisedModels: models => this.host.onAdvertisedModels?.(models, input.agentId),
                });
                this.logContextRotateEvent({
                  scope: "front",
                  threadId: input.threadId,
                  modelId: input.modelId,
                  mode: "pre_turn_hot",
                  reason: preDecision.reason,
                  generation: opened.generation,
                  oldTurnCount: persisted.turnCount ?? 0,
                  ...(preDecision.deltaTokens !== undefined ? { deltaTokens: preDecision.deltaTokens } : {}),
                  ...(preDecision.totalTokens !== undefined ? { totalTokens: preDecision.totalTokens } : {}),
                  durationMs: Date.now() - rotateStart,
                });
              } else {
                if (slot.acp.isHealthy()) {
                  // Merge aged process soft rotation with session rotation in a single fresh spawn.
                  slot.acp.kill({ byHost: true });
                }
                opened = await slot.acp.ensureOpen({
                  env: this.host.env(),
                  cwd: input.workspace,
                  additionalDirectories: input.additionalDirectories,
                  mcpServer: slot.bridge.mcpServer,
                  systemPromptAppend: systemContract.text,
                  modelId: input.modelId,
                  onAdvertisedModels: models => this.host.onAdvertisedModels?.(models, input.agentId),
                });
                this.logContextRotateEvent({
                  scope: "front",
                  threadId: input.threadId,
                  modelId: input.modelId,
                  mode: "cold_fresh",
                  reason: preDecision.reason,
                  generation: opened.generation,
                  oldTurnCount: persisted.turnCount ?? 0,
                  ...(preDecision.deltaTokens !== undefined ? { deltaTokens: preDecision.deltaTokens } : {}),
                  ...(preDecision.totalTokens !== undefined ? { totalTokens: preDecision.totalTokens } : {}),
                  durationMs: Date.now() - rotateStart,
                });
              }
            } else {
              const canResume = !forceFresh && persisted.model === input.modelId ? persisted.sessionId : undefined;
              opened = await slot.acp.ensureOpen({
                env: this.host.env(),
                cwd: input.workspace,
                additionalDirectories: input.additionalDirectories,
                mcpServer: slot.bridge.mcpServer,
                ...(canResume ? { resumeSessionId: canResume } : {}),
                systemPromptAppend: systemContract.text,
                modelId: input.modelId,
                onAdvertisedModels: models => this.host.onAdvertisedModels?.(models, input.agentId),
                onResumeFallback: () => {
                  resumeFallbackTriggered = true;
                  void this.host.clearFrontSessionState?.(input.threadId).catch(() => {});
                },
              });
            }
            openedMode = opened.openMode;
            const isFreshSession = opened.openMode === "created_fresh";
            const turnCount = isFreshSession ? 0 : (persisted.turnCount ?? 0);
            const contractAppliedViaSystemPrompt =
              opened.systemPromptApplied ||
              (opened.openMode === "resumed_persisted" &&
                slot.acp.capabilities.supportsSystemPromptAppend &&
                Boolean(persisted.systemContractHash));
            const preambleParts: string[] = [];
            if (turnCount === 0) {
              if (!contractAppliedViaSystemPrompt) {
                preambleParts.push(systemContract.text);
              }
              const handoffBlock = renderFrontHandoffPacket(persisted.handoffPacket);
              if (handoffBlock) {
                preambleParts.push(handoffBlock);
              } else if (persisted.recentContext) {
                preambleParts.push(`近期对话背景（切换引擎/恢复会话参考，无需重复回答旧消息）：\n${persisted.recentContext}`);
              }
            }
            const isStateBaseline = isFreshSession || turnCount === 0 || !persisted.stateHashes;
            const stateDelta = renderFrontStateDelta(
              input.stateSlices,
              isStateBaseline ? undefined : persisted.stateHashes,
              isStateBaseline,
            );
            if (stateDelta.block) {
              preambleParts.push(stateDelta.block);
            }
            const isBoardEmpty = !input.boardJson;
            const prevBoardEmpty = isFreshSession || turnCount === 0 ? undefined : persisted.lastBoardEmpty;
            const tailLines: string[] = [];
            if (input.boardJson) {
              tailLines.push(`当前事项看板：${input.boardJson}`);
            } else if (prevBoardEmpty === false) {
              tailLines.push("当前事项看板：无进行中事项");
            }
            if (input.openAttentionsJson) {
              tailLines.push(`待答复提问：${input.openAttentionsJson}`);
            }
            preambleParts.push(tailLines.length ? `${input.turnText}\n\n${tailLines.join("\n")}` : input.turnText);

            const promptText = preambleParts.join("\n\n");
            const promptParts: AgyPromptPart[] = [
              { type: "text", text: promptText },
              ...input.images.map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
            ];

            let latestUsedTokens: number | undefined;
            await slot.acp.prompt(promptParts, {
              onThought: () => {
                if (terminatedByTool || receiptDelivered) return;
                publishLive("thinking");
              },
              onToolUpdate: step => {
                if (step.state === "done") {
                  const extracted = extractProducedPathsFromToolCall({
                    name: step.rawName ?? step.name,
                    rawInput: step.rawArgs,
                    locations: step.locations,
                    output: step.rawOutput,
                  });
                  for (const p of extracted.paths) turn.producedPaths.add(p);
                  turn.outputTexts.push(...extracted.outputTexts);
                }
                if (terminatedByTool || isSilentControlTool(step.name)) return;
                if (step.state === "running") receiptDelivered = false;
                upsertStep(step.id, step.name, step.state);
              },
              onReplyChunk: chunk => {
                if (!terminatedByTool) {
                  finalSegmentText += chunk;
                  if (finalSegmentText.trim()) {
                    receiptDelivered = false;
                    publishLive("reply");
                  }
                }
              },
              onUsageUpdate: usage => {
                // agy 1.5.22 emits an initial used=0 frame before reporting positive token usage.
                if (usage.used > 0) {
                  latestUsedTokens = usage.used;
                }
              },
            });

            if (turn.aborted || isHostCancelled()) {
              turn.aborted = true;
              this.breaker.releaseHalfOpenProbe(input.agentId, input.modelId);
              await liveChain;
              const calls = slot.bridge.drainCalls();
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls,
                aborted: true,
              });
              break;
            }

            if (recoveryAttempts > 0) {
              const changed = this.breaker.recordPoisonRecovered(input.agentId, input.modelId);
              if (changed) this.syncUnavailableModels(input.agentId);
              logAgyRecoveryEvent({
                scope: "front",
                threadOrAssignmentId: input.threadId,
                modelId: input.modelId,
                generation: opened.generation,
                processAgeMs: slot.acp.processAgeMs(),
                failureKind: "model_not_found",
                hasSideEffects: false,
                action: resumeFallbackTriggered || forceFresh ? "recycle_and_retry_new" : recoveryAction,
                outcome: "recovered",
              });
            } else {
              const changed = this.breaker.recordSuccess(input.agentId, input.modelId);
              if (changed) this.syncUnavailableModels(input.agentId);
            }

            await liveChain;
            const calls = slot.bridge.drainCalls();
            await this.host.commitFrontTurn(input.threadId, {
              botId: input.botId,
              requestId: input.requestId,
              userMessageIds: input.userMessageIds,
              finalText: terminatedByTool ? "" : finalSegmentText.trim(),
              calls,
              producedPaths: [...turn.producedPaths],
              outputTexts: [...turn.outputTexts],
              aborted: turn.aborted,
            });

            if (!isHostCancelled()) {
              const nextTurnCount = turnCount + 1;
              const prevBaseTokens = isFreshSession || turnCount === 0 ? undefined : persisted.baseTokens;
              const nextBaseTokens = prevBaseTokens ?? latestUsedTokens;
              const nextLastUsedTokens = latestUsedTokens ?? (isFreshSession || turnCount === 0 ? undefined : persisted.lastUsedTokens);
              const nextEstimatedChars =
                (isFreshSession || turnCount === 0 ? 0 : (persisted.estimatedChars ?? 0)) +
                promptText.length +
                finalSegmentText.length;
              const postDecision = evaluatePostTurnRotation({
                turnCount: nextTurnCount,
                ...(nextBaseTokens !== undefined ? { baseTokens: nextBaseTokens } : {}),
                ...(nextLastUsedTokens !== undefined ? { lastUsedTokens: nextLastUsedTokens } : {}),
                estimatedChars: nextEstimatedChars,
                prevRotationPending: !isFreshSession && persisted.rotationPending === true,
                calls,
                budget,
              });
              await this.host.saveFrontSessionState(input.threadId, {
                sessionId: opened.sessionId,
                model: input.modelId,
                turnCount: nextTurnCount,
                ...(nextBaseTokens !== undefined ? { baseTokens: nextBaseTokens } : {}),
                ...(nextLastUsedTokens !== undefined ? { lastUsedTokens: nextLastUsedTokens } : {}),
                estimatedChars: nextEstimatedChars,
                lastActiveAt: Date.now(),
                systemContractHash: systemContract.hash,
                stateHashes: stateDelta.nextHashes,
                lastBoardEmpty: isBoardEmpty,
                ...(postDecision.shouldMarkPending ? { rotationPending: true } : {}),
              });

              // Inter-turn idle background pre-rotation (~8 ms, zero user-perceived latency on next turn).
              const queuedCount = this.pendingFrontCounts.get(input.threadId) ?? 1;
              if (
                postDecision.shouldMarkPending &&
                postDecision.reason &&
                queuedCount <= 1 &&
                !this.closing &&
                !isHostCancelled() &&
                slot.acp.isHealthy() &&
                !this.breaker.isOpen(input.agentId, input.modelId)
              ) {
                const postState = await this.host.getFrontSessionState(input.threadId);
                const postGuardActive = Boolean(postState.hasOpenAttentions || postState.pendingStopConfirmation);
                if (!postGuardActive || postDecision.hardLimitExceeded) {
                  if (slot.acp.processAgeMs() >= this.frontMaxProcessAgeMs()) {
                    // Merge aged process disposal with pending rotation so next turn cold-starts fresh once.
                    this.disposeFrontSlot(input.threadId, slot, true);
                    activeSlot = undefined;
                  } else {
                    const rotateStart = Date.now();
                    try {
                      const nextContract = await this.host.frontSystemContract(input.botId);
                      const rotated = await slot.acp.rotateSession({
                        cwd: input.workspace,
                        additionalDirectories: input.additionalDirectories,
                        mcpServer: slot.bridge.mcpServer,
                        modelId: input.modelId,
                        systemPromptAppend: nextContract.text,
                        onAdvertisedModels: models => this.host.onAdvertisedModels?.(models, input.agentId),
                      });
                      if (isHostCancelled()) {
                        this.disposeFrontSlot(input.threadId, slot, true);
                        activeSlot = undefined;
                      } else {
                        await this.host.saveFrontSessionState(input.threadId, {
                          sessionId: rotated.sessionId,
                          model: input.modelId,
                          turnCount: 0,
                          ...(rotated.systemPromptApplied ? { systemContractHash: nextContract.hash } : {}),
                          lastBoardEmpty: isBoardEmpty,
                        });
                        this.logContextRotateEvent({
                          scope: "front",
                          threadId: input.threadId,
                          modelId: input.modelId,
                          mode: "idle_pre_rotate",
                          reason: postDecision.reason,
                          generation: rotated.generation,
                          oldTurnCount: nextTurnCount,
                          ...(postDecision.deltaTokens !== undefined ? { deltaTokens: postDecision.deltaTokens } : {}),
                          ...(postDecision.totalTokens !== undefined ? { totalTokens: postDecision.totalTokens } : {}),
                          durationMs: Date.now() - rotateStart,
                        });
                      }
                    } catch {
                      // rotateSession already tore down the process; leave rotationPending=true for next turn cold fresh.
                      this.disposeFrontSlot(input.threadId, slot, false);
                      activeSlot = undefined;
                    }
                  }
                }
              }
            }
            break;
          } catch (error) {
            const { rpcError, failureKind, recoverable } = classifyAgyAttemptFailure(
              error,
              turn.aborted || isHostCancelled(),
            );

            if (failureKind === "cancelled_by_host") {
              turn.aborted = true;
              this.breaker.releaseHalfOpenProbe(input.agentId, input.modelId);
              await liveChain;
              const calls = slot.bridge.drainCalls();
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls,
                aborted: true,
              });
              break;
            }

            if (!recoverable) {
              this.breaker.releaseHalfOpenProbe(input.agentId, input.modelId);
              await liveChain;
              const calls = slot.bridge.drainCalls();
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls,
                aborted: false,
                error: failureKind === "auth_error"
                  ? classifyAgyFailure(errorMessage(error), { modelId: input.modelId, agentName: localAgentDisplayName(input.agentId) })
                  : errorMessage(error),
              });
              break;
            }

            const hasSideEffects =
              mcpCallStarted ||
              slot.bridge.peekCalls().length > 0 ||
              stepList.length > 0 ||
              finalSegmentText.length > 0;
            const errGen = rpcError?.generation ?? slot.acp.generation;
            const errAge = rpcError?.processAgeMs ?? slot.acp.processAgeMs();

            // Immediately poison & dispose the broken process so idleTimer never revives it.
            slot.bridge.setHooks({});
            const drainedCalls = slot.bridge.drainCalls();
            slot.acp.markPoisoned();
            this.disposeFrontSlot(input.threadId, slot, false);
            activeSlot = undefined;

            if (terminatedByTool) {
              this.breaker.releaseHalfOpenProbe(input.agentId, input.modelId);
              logAgyRecoveryEvent({
                scope: "front",
                threadOrAssignmentId: input.threadId,
                modelId: input.modelId,
                generation: errGen,
                processAgeMs: errAge,
                failureKind,
                hasSideEffects: true,
                action: "silent_recycle_after_terminate",
                outcome: "recovered",
              });
              await liveChain;
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls: drainedCalls,
                aborted: false,
              });
              break;
            }

            if (hasSideEffects) {
              // Never replay a prompt after external side effects (e.g. work_start) have already run.
              this.breaker.releaseHalfOpenProbe(input.agentId, input.modelId);
              logAgyRecoveryEvent({
                scope: "front",
                threadOrAssignmentId: input.threadId,
                modelId: input.modelId,
                generation: errGen,
                processAgeMs: errAge,
                failureKind,
                hasSideEffects: true,
                action: "quarantine_no_replay",
                outcome: "failed",
              });
              const honestNotice =
                failureKind === "model_not_found"
                  ? "反重力引擎模型缓存异常，本轮在已执行部分操作后中断；后台进程已自动重置，请核对刚才的动作结果并直接继续对话。"
                  : "反重力进程在已执行部分操作后异常退出；后台进程已自动重置，请核对刚才的动作结果并直接继续对话。";
              await liveChain;
              await this.host.commitFrontTurn(input.threadId, {
                botId: input.botId,
                requestId: input.requestId,
                userMessageIds: input.userMessageIds,
                finalText: "",
                calls: drainedCalls,
                aborted: false,
                error: honestNotice,
              });
              break;
            }

            // Zero-side-effect path: decide whether to rebuild once or confirm model unavailability.
            const decision = evaluateZeroSideEffectRebuild({
              rpcError,
              failureKind,
              forceFresh,
              openedMode,
              attempts: recoveryAttempts,
              wasReusedLive,
            });

            if (decision.canRebuild && !isHostCancelled()) {
              recoveryAttempts += 1;
              if (decision.shouldDropBadSession) {
                forceFresh = true;
                await this.host.clearFrontSessionState?.(input.threadId).catch(() => {});
              }
              recoveryAction = forceFresh ? "recycle_and_retry_new" : "recycle_and_retry_load";
              publishLive("processing");
              activeSlot = await this.ensureFrontSlot(input);
              if (isHostCancelled()) {
                this.disposeFrontSlot(input.threadId, activeSlot, true);
                activeSlot = undefined;
                turn.aborted = true;
                this.breaker.releaseHalfOpenProbe(input.agentId, input.modelId);
                await liveChain;
                await this.host.commitFrontTurn(input.threadId, {
                  botId: input.botId,
                  requestId: input.requestId,
                  userMessageIds: input.userMessageIds,
                  finalText: "",
                  calls: [],
                  aborted: true,
                });
                break;
              }
              bindSlot(activeSlot);
              continue;
            }

            // Rebuild exhausted or fresh process directly confirmed model_not_found.
            if (failureKind === "model_not_found") {
              this.recordModelConfirmedFailure(input.agentId, input.modelId, errorMessage(error), decision.rejectedByCatalog);
            } else {
              this.breaker.releaseHalfOpenProbe(input.agentId, input.modelId);
            }
            logAgyRecoveryEvent({
              scope: "front",
              threadOrAssignmentId: input.threadId,
              modelId: input.modelId,
              generation: errGen,
              processAgeMs: errAge,
              failureKind,
              hasSideEffects: false,
              action: this.breaker.isOpen(input.agentId, input.modelId) ? "breaker_open" : recoveryAction,
              outcome: "failed",
            });
            await liveChain;
            await this.host.commitFrontTurn(input.threadId, {
              botId: input.botId,
              requestId: input.requestId,
              userMessageIds: input.userMessageIds,
              finalText: "",
              calls: drainedCalls,
              aborted: false,
              error: failureKind === "model_not_found"
                ? this.formatActionableModelError(input.modelId, error, input.agentId)
                : errorMessage(error),
            });
            break;
          }
        }
      } finally {
        this.activeFrontInputs.delete(input.conversationId);
        const currentSlot = activeSlot ?? this.frontSlots.get(input.threadId);
        if (currentSlot) {
          currentSlot.bridge.setHooks({});
          if (currentSlot.activeTurn === turn) delete currentSlot.activeTurn;
        }
        const nextCount = finishPendingCount();
        resolveSettled();
        if (currentSlot && this.frontSlots.get(input.threadId) === currentSlot) {
          if (!currentSlot.acp.isHealthy() || isHostCancelled()) {
            this.disposeFrontSlot(input.threadId, currentSlot, isHostCancelled());
          } else if (nextCount <= 0 && currentSlot.acp.processAgeMs() >= this.frontMaxProcessAgeMs()) {
            this.disposeFrontSlot(input.threadId, currentSlot, true);
          } else {
            this.scheduleFrontIdle(currentSlot);
          }
        }
        if (nextCount <= 0 && !this.closing) this.host.onFrontTurnIdle?.(input.threadId);
      }
    });
  }

  dropBot(threadId: string): void {
    this.bumpFrontEpoch(threadId);
    this.pendingFrontCounts.delete(threadId);
    const slot = this.frontSlots.get(threadId);
    if (!slot) return;
    this.disposeFrontSlot(threadId, slot, true);
  }

  private scheduleFrontIdle(slot: FrontSessionSlot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    if (this.closing || !slot.acp.isHealthy() || this.frontSlots.get(slot.threadId) !== slot) return;
    slot.idleTimer = setTimeout(() => {
      if (slot.activeTurn) return;
      this.disposeFrontSlot(slot.threadId, slot, true);
    }, this.frontIdleMs());
  }

  private async ensureFrontSlot(input: {
    botId: string;
    threadId: string;
    conversationId: string;
    agentId: LocalAgentId;
  }): Promise<FrontSessionSlot> {
    const existing = this.frontSlots.get(input.threadId);
    if (existing && existing.agentId === input.agentId) return existing;
    if (existing) this.disposeFrontSlot(input.threadId, existing, true);
    let slotRef: FrontSessionSlot | undefined;
    const bridge = await this.host.bridgeMcp.openSession({
      paginateOutput: true,
      tools: () =>
        this.host.frontToolsFor(
          input.conversationId,
          () => slotRef?.activeTurn?.taskId ?? `agy-front-${randomUUID()}`,
        ),
    });
    const transport = this.host.localAgentTransport?.(input.agentId);
    const acp = new AgyAcpSession(
      async ({ name, rawInput }) => {
        if (isDeepBotMcpTool(name, rawInput)) return true;
        const wctx = await this.host.workingContext(input.conversationId);
        if (WEB_READ_TOOLS.has(name)) return wctx.settings.permissions.browser;
        // Foreground only uses DeepBot MCP tools (and browser web search when enabled);
        // native file/shell/subagent tools are blocked here and by the PreToolUse hook.
        return false;
      },
      {
        role: "front",
        agentId: input.agentId,
        ...(transport ? { transport } : {}),
      },
    );
    const slot: FrontSessionSlot = {
      threadId: input.threadId,
      botId: input.botId,
      conversationId: input.conversationId,
      agentId: input.agentId,
      acp,
      bridge,
    };
    slotRef = slot;
    this.frontSlots.set(input.threadId, slot);
    return slot;
  }

  // ==================== Background SelfWorker (Agy) ====================

  startWorker(input: {
    assignmentId: string;
    brief: Brief;
    modelId: string;
    reuseSessionId?: string;
    extraDirectories: string[];
  }): Promise<SessionRef> {
    return this.workers.startWorker(input);
  }

  sendWorker(ref: SessionRef, input: { inputId: string; text: string }): Promise<void> {
    return this.workers.sendWorker(ref, input);
  }

  cancelWorker(ref: SessionRef): Promise<void> {
    return this.workers.cancelWorker(ref);
  }

  reattachWorker(ref: SessionRef): Promise<"alive" | "lost"> {
    return this.workers.reattachWorker(ref);
  }

  workerEvents(ref: SessionRef, cursor?: string): Report[] {
    return this.workers.workerEvents(ref, cursor);
  }

  workerExecutionLog(assignmentId: string, before?: number): {
    assignmentId: string;
    entryId: number;
    tool: string;
    kind: string;
    details: unknown;
  }[] {
    return this.workers.workerExecutionLog(assignmentId, before);
  }

  close(): void {
    this.closing = true;
    for (const timer of this.warmTimers.values()) {
      clearTimeout(timer);
    }
    this.warmTimers.clear();
    for (const [threadId, slot] of [...this.frontSlots.entries()]) {
      this.disposeFrontSlot(threadId, slot, true);
    }
    this.frontSlots.clear();
    this.workers.close();
    this.activeFrontInputs.clear();
  }
}
