import { errorMessage, isRecord } from "../wire-values.ts";
import type { ModelSettings } from "./model-config.ts";
import { resolveEffectiveProxyEnv } from "./system-proxy.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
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
import { isChatFilePath, savedChatFilePath, transferChatFile } from "./chat-files.ts";
import { normalizeStoredBotAvatar } from "./bot-avatar.ts";
import {
  DEFAULT_BLOUB_COLOR,
  DEFAULT_BLOUB_EXPRESSION,
  DEFAULT_BLOUB_MATERIAL,
  DEFAULT_BLOUB_SHAPE,
} from "../bloub-avatar.ts";
import type { createModels } from "@earendil-works/pi-ai/models";
import type {
  AgentMessage,
  Assignment,
  Attention,
  AttentionAnswerSource,
  Bot,
  Brief,
  ChatFile,
  DispatchCapabilities,
  EventPayload,
  ExecutorSettings,
  HostMessage,
  HostedMessageImage,
  LocalAgentId,
  Memory,
  Message,
  MessageWorkRole,
  RemoteAnswers,
  Report,
  RouteRule,
  Routine,
  SessionRef,
  T3ModelSelection,
  Work,
} from "../protocol.ts";
import { decodeHostMessage } from "../wire.ts";
import { DEFAULT_BOT_MAX_CONCURRENT } from "../defaults.ts";
import { within } from "../policy/gate.ts";
import { DEFAULT_BOT_APPROVAL_POLICY, normalizeBotApprovalPolicy, type ActiveApprovalContext } from "../policy/approval-policy.ts";
import type { ArtifactFileContext, SystemFileAction } from "./artifact-files.ts";
import {
  LedgerDoc,
  LedgerFenceDoc,
  CoreDoc,
  MessageArchivePageDoc,
  changed,
  copy,
  isCurrentAssignment,
  touchWork,
  type Ledger,
} from "../work/ledger.ts";
import {
  buildFrontToolSet,
  buildWorkerToolSet,
} from "../bot/tools.ts";
import { LedgerSizeMonitor, pruneReports, slimEndedAssignments, writeLedgerChanges } from "../work/ledger-retention.ts";
import { BoardStore, FormatDoc, VisibleDoc, type ReportFeed } from "../work/board-store.ts";
import { SelfWorker } from "../bot/self.ts";
import type { BotRelayLimits } from "../bot/team.ts";
import { formatDispatchFiles, type Connector, type DispatchPort } from "../connectors/port.ts";
import { warmInteractiveShellPath } from "../connectors/support.ts";
import { readPendingConnectorDeletion, readRemoteT3Settings, type ConnectorDeletion, type McpConnectorConfig } from "../connectors/config.ts";
import { ManagedMcp, mcpConversationBot, updateMcpBotAccess } from "../connectors/managed-mcp.ts";
import { MCP_TOOL_PREFIX, createConnectorTools, type ConnectorTools } from "../connectors/mcp-tools.ts";
import { T3BoardRecords } from "../connectors/t3-records.ts";
import { T3CodeConnector } from "../connectors/t3code.ts";
import { remoteT3Connector } from "../connectors/t3-remote.ts";
import { HerdrConnector, RemoteHerdrConnector } from "../connectors/herdr.ts";
import { HerdrDispatch } from "../connectors/herdr-dispatch.ts";
import { parseHerdrMachine } from "../connectors/herdr-agents.ts";
import { buildWorkingToolSet, type WorkingContext } from "./working-tools.ts";
import { AgyRuntime, type AgyRuntimeHost } from "./agy-runtime.ts";
import { BotAgentsFileSync } from "./bot-agents-file.ts";
import { LocalAgentRegistry } from "./local-agents.ts";
import { SkillRegistry } from "./skills.ts";
import { VoiceSettings } from "./voice.ts";
import {
  BridgeMcpServer,
  type BridgeCallRecord,
  type BridgeToolFactory,
} from "./bridge-mcp.ts";
import { ctx } from "./conversation-values.ts";
import { openSessionStorage, sessionDatabasePath } from "../storage/session.ts";
import { MultiHostManager, type AppMultihostBridge, type MultiHostOptions } from "../multihost/manager.ts";
import type { GuestPrincipal } from "../multihost/share-access.ts";

import {
  FRONT_INSTRUCTIONS,
  CHAT_FILE_INSTRUCTIONS,
  WORKER_INSTRUCTIONS,
  hasPendingStopConfirmation,
  buildFrontHandoffPacket,
  reconcileAllBotsAgentsOnBoot,
  reconcileBotAgentsBeforeTurn,
  refreshAgentsFileWatchers,
  warmBotIfAntigravity,
  createAgyHost,
} from "./app-agy-host.ts";
import {
  createMultihostBridge,
  countBotInFlight,
  exportBotBundle,
  activateStagedBot,
  archiveAndEvictBot,
  promoteLocalBot,
} from "./app-migration.ts";
import { archiveOldWorks } from "./work-archive.ts";
import {
  rememberChunkHints,
  syncThreadHistorySummary,
  archiveOverflowMessages,
  archiveOverflowForThread,
  findMessage,
  readThreadHistory,
  readPeerThreadHistory,
  searchThreadMessages,
  sayMessage,
  reactToMessage,
  prepareOutboundHostedImages,
} from "./app-history.ts";
import {
  answerAttention,
  answerAttentionAsBot,
  openAttention,
  resolveRemoteAttention,
  respondHerdrPermissionAsBot,
  respondT3PermissionAsBot,
  respondOpenCodePermissionAsBot,
  type RespondHerdrPermissionArgs,
  type RespondT3PermissionArgs,
} from "./app-attentions.ts";
import {
  namedAssignee,
  mentionedAssignees,
  routeWork,
  herdrAgents,
  herdrAgentNamed,
  requireDispatcher,
  t3Projects,
  inspectWorkT3Progress,
  resolveT3ModelForAssignee,
  resolveOpenCodeModelForAssignee,
  herdrLaunch,
  createWork,
  assigneeName,
  assignWork,
  pendingCancellation,
  queueAssignmentCancellation,
  cancelWork,
  reassignWork,
  recoverAssignment,
  artifactContext,
  artifactCommand,
  openFile,
  reportOwner,
  detailReports,
  hasReport,
  syncWorkerProgress,
  acceptReport,
  addArtifact,
  executionLog,
  reviewWork,
} from "./app-work.ts";
import {
  createAppTasks,
  deliverBotMessage,
  runTick,
  scheduleEffect,
  processEffect,
  interruptAnswer,
  projectForeground,
} from "./app-pump.ts";
import {
  completeConnectorDeletion,
  removeExecutorBindings,
  executeLocalCommand,
  validateRule,
  saveRule,
  deleteRule,
  saveRoutine,
  settleWorkTriggeredRoutines,
  deleteRoutine,
  saveMemory,
  forgetMemory,
} from "./app-commands.ts";
import { compactionForWindow, migrateLedger, projectInstructions } from "./app-setup.ts";
export { hasPendingStopConfirmation, buildFrontHandoffPacket };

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

export class DeepBotApp {
  options: AppOptions;
  /** @internal */ harness!: Harness;
  /** @internal */ root!: Conversation;
  /** @internal */ board?: BoardStore;
  /** Who can take work: "self" and every connector with dispatch. */
  dispatchers = new Map<string, DispatchPort>();
  connectors: Connector[] = [];
  front!: Extension;
  worker!: Extension;
  working!: Extension;
  /** @internal */ frontBridge: BridgeToolFactory[] = [];
  /** @internal */ workerBridge: BridgeToolFactory[] = [];
  /** @internal */ workingBridge: BridgeToolFactory[] = [];
  readonly bridgeMcp = new BridgeMcpServer();
  readonly agentsFiles = new BotAgentsFileSync();
  readonly localAgents: LocalAgentRegistry;
  readonly skills: SkillRegistry;
  readonly voiceSettings: VoiceSettings;
  readonly agyRuntime: AgyRuntime;
  /** @internal */ skillOpQueue: Promise<unknown> = Promise.resolve();
  codemode!: Extension;
  codingTools!: Extension;
  connectorTools!: Extension;
  private readonly registry = createRegistry();
  /** @internal */ readonly connectorToolGroups = new Map<string, ConnectorTools>();
  private readonly codemodeSandbox = new CodemodeSandbox({ timeoutMs: 120_000, memoryLimitBytes: 256 * 1024 * 1024 });
  /** @internal */ readonly connectorShutdown = new AbortController();
  /** @internal */ readonly mcp: ManagedMcp;
  /** @internal */ connectorUpdate = Promise.resolve();
  /** @internal */ watches: { stop(): Promise<unknown> }[] = [];
  /** @internal */ readonly fileOpens = new Map<string, { key: string; opened: Promise<void> }>();
  /** @internal */ readonly messageChunkHint = new Map<string, { threadId: string; chunkIndex: number }>();
  /** @internal */ lastPublishedSeq = -1;
  private readonly ledgerSize = new LedgerSizeMonitor();
  /** @internal */ readonly deltaSeqs = new Set<number>();
  /** @internal */ readonly activePiFrontThreads = new Set<string>();
  /** @internal */ imageProcessor!: Awaited<ReturnType<typeof createNodePhotonImages>>;
  closing = false;
  multihost!: MultiHostManager;
  modelQueries = new Map<string, { digest: string; result: Promise<EventPayload>; controller: AbortController }>();
  compactionOverrides = new Map<string, { reserveTokens: number; keepRecentTokens: number; backgroundTokens: number }>();
  /** @internal */ pumpTimer?: ReturnType<typeof setTimeout> | undefined;
  /** @internal */ pumpDeadline = Infinity;
  /** @internal */ pumpEnabled = false;
  /** @internal */ pumpRun: Promise<void> | undefined;
  /** @internal */ pumpWatch?: { detach(): void };
  private herdrRefreshRun: Promise<void> | undefined;
  private lastHerdrRefreshAt = 0;
  pumpTask;
  assignmentTask;
  effectTask;
  /** @internal */ emitAgentEvent(event: AgentMessage) {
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
    this.localAgents = new LocalAgentRegistry(
      () => this.options.modelSettings?.runtimeEnv() ?? resolveEffectiveProxyEnv(process.env),
      join(options.dataDir, "local-agents.json"),
      options.dataDir,
    );
    this.skills = new SkillRegistry(options.dataDir);
    this.voiceSettings = VoiceSettings.open(options.dataDir);
    this.agyRuntime = new AgyRuntime(this.createAgyHost());
    const tasks = createAppTasks(this);
    this.pumpTask = tasks.pumpTask;
    this.assignmentTask = tasks.assignmentTask;
    this.effectTask = tasks.effectTask;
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
    if (legacy) await this.slimLegacyLedger();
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
      warmInteractiveShellPath().then(async () => {
        const localHerdr = this.connectors.find((c): c is HerdrConnector => c instanceof HerdrConnector);
        if (localHerdr) {
          localHerdr.onMachinesObserved = () => this.refreshHerdrMachinesIfStale(false, true);
          localHerdr.onCatalogsUpdated = () => this.refreshHerdrCatalogSnapshot();
          const discovered = await localHerdr.remoteConnectors(true).catch(() => [] as RemoteHerdrConnector[]);
          this.lastHerdrRefreshAt = Date.now();
          const activeRemoteMachines = new Set(
            stored.data.assignments
              .filter(a => a.state !== "ended")
              .map(a => parseHerdrMachine(a.assignee))
              .filter((m): m is string => Boolean(m)),
          );
          const remoteList = [...discovered];
          const seenIds = new Set(remoteList.map(c => c.id));
          for (const machine of activeRemoteMachines) {
            const proxy = localHerdr.ensureRemoteConnector(machine);
            if (!seenIds.has(proxy.id)) {
              proxy.updateView(undefined);
              remoteList.push(proxy);
              seenIds.add(proxy.id);
            }
          }
          for (const remote of remoteList) {
            if (!this.connectors.some(c => c.id === remote.id)) this.connectors.push(remote);
            this.dispatchers.set(remote.dispatch.id, remote.dispatch);
          }
        }
        return Promise.all(this.connectors.map((c) => c.status()));
      }),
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
        normalizeStoredBotAvatar(bot);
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
      const archived = await archiveOldWorks(this, tx, l);
      if (archived) console.error(`deepbot archived ${archived} older ended works`);
      if (!this.board) pruneReports(l);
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
    const needsInitialLocalAgentScan = !this.localAgents.hasPersistedCache();
    if (needsInitialLocalAgentScan) this.localAgents.detect();
    this.publish(this.board ? await this.ledgerSnapshot() : watch.value as Ledger);
    if (needsInitialLocalAgentScan && this.options.modelSettings && this.localAgents.statuses().some(a => a.supported && a.installed)) {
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
        voiceConfig: this.voiceSettings.summary(),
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
      t3RequireApproval: Boolean(work.t3RequireApproval || work.opencodeRequireApproval),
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
  /** @internal */ rememberChunkHints(threadId: string, chunkIndex: number, messages: readonly Message[]) {
    rememberChunkHints(this, threadId, chunkIndex, messages);
  }
  /** @internal */ syncThreadHistorySummary(l: Ledger) {
    syncThreadHistorySummary(l);
  }
  /** @internal */ archiveOverflowMessages(tx: Tx, l: Ledger) {
    return archiveOverflowMessages(this, tx, l);
  }
  /** @internal */ recordDeltaCommit(seqBefore: number, seqAfter: number): boolean {
    if (seqAfter <= seqBefore) return false;
    if (seqBefore === this.lastPublishedSeq || this.deltaSeqs.has(seqBefore)) {
      this.deltaSeqs.add(seqAfter);
      return true;
    }
    return false;
  }
  /** @internal */ archiveOverflowForThread(tx: Tx, l: Ledger, threadId: string) {
    return archiveOverflowForThread(this, tx, l, threadId);
  }
  findMessage(messageId: string, threadId?: string) {
    return findMessage(this, messageId, threadId);
  }
  readThreadHistory(threadId: string, beforeMessageId?: string, limit?: number) {
    return readThreadHistory(this, threadId, beforeMessageId, limit);
  }
  readPeerThreadHistory(
    threadId: string,
    beforeMessageId: string | undefined,
    limit: number,
    authorize: (bot: Bot | undefined, seq: number) => void,
    guest?: GuestPrincipal,
  ) {
    return readPeerThreadHistory(this, threadId, beforeMessageId, limit, authorize, guest);
  }
  searchThreadMessages(threadId: string, terms: readonly string[], limit: number) {
    return searchThreadMessages(this, threadId, terms, limit);
  }
  sayMessage(input: {
    botId: string;
    threadId: string;
    text: string;
    requestId: string;
    workId?: string;
    workTitle?: string;
    workRole?: MessageWorkRole;
    hostedImages?: Record<string, HostedMessageImage>;
  }) {
    return sayMessage(this, input);
  }
  reactToMessage(threadId: string, messageId: string, emoji: string) {
    return reactToMessage(this, threadId, messageId, emoji);
  }
  async updateLedger<T>(fn: (l: Ledger, tx: Tx) => T | Promise<T>): Promise<T> {
    const result = await this.root.commit(tx => this.editLedger(tx, fn), ctx);
    this.board?.commitCache();
    return result;
  }
  /** @internal */ async editLedger<T>(tx: Tx, fn: (l: Ledger, tx: Tx) => T | Promise<T>, history = false): Promise<T> {
    if (this.board) return this.board.edit(tx, history, fn);
    return fn(await this.draft(tx), tx);
  }
  /** Repairs ledgers bloated by older versions before anything else copies them. Safe to repeat. */
  private async slimLegacyLedger() {
    await this.root.commit(async tx => {
      const draft = await this.draft(tx);
      const before = JSON.stringify(draft);
      const next = JSON.parse(before) as Ledger;
      // The total cap waits until older works took their reports into the archive.
      const removed = pruneReports(next, Infinity);
      slimEndedAssignments(next);
      const after = JSON.stringify(next);
      if (after === before) return;
      console.error(`deepbot ledger slimmed: ${before.length} -> ${after.length} chars, ${removed} reports removed`);
      Object.assign(draft, JSON.parse(after));
    }, ctx);
  }
  async mutate<T>(fn: (l: Ledger, tx: Tx) => T | Promise<T>): Promise<T> {
    return this.mutateState(fn, true);
  }
  async mutateState<T>(fn: (l: Ledger, tx: Tx) => T | Promise<T>, history = false): Promise<T> {
    if (this.board) {
      const result = await this.root.commit(tx => this.board!.edit(tx, history, async (l, tx) => {
        const out = await fn(l, tx);
        slimEndedAssignments(l);
        await archiveOldWorks(this, tx, l);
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
        slimEndedAssignments(next);
        await archiveOldWorks(this, tx, next);
        pruneReports(next);
        await this.archiveOverflowMessages(tx, next);
        const after = JSON.stringify(next);
        writeLedgerChanges(draft, before, after);
        this.ledgerSize.check(next, after.length);
      }
      return result;
    }, ctx);
  }
  defaultBot(input: Partial<Bot> & { id: string; name: string }, l: Ledger): Bot {
    return {
      threadId: `dm:${input.id}`,
      shape: DEFAULT_BLOUB_SHAPE,
      color: DEFAULT_BLOUB_COLOR,
      avatarExpression: DEFAULT_BLOUB_EXPRESSION,
      avatarMaterial: DEFAULT_BLOUB_MATERIAL,
      instructions: "",
      modelConfigId: l.data.defaultModelConfigId,
      maxConcurrent: DEFAULT_BOT_MAX_CONCURRENT,
      folders: [],
      readAt: 0,
      seenDoneWorkIds: [],
      ...input,
      // The workspace always follows the data root; the host cannot move it.
      workspace: this.workspaceOf(input.id),
    };
  }
  /** `<data root>/bots/<botId>/workspace`: where work unrelated to a project runs. */
  workspaceOf(botId: string) {
    return join(this.options.dataDir, "bots", botId.replace(/[^a-zA-Z0-9_-]/g, "_"), "workspace");
  }
  /** @internal */ async localExecutorEnvironment() {
    const local = this.dispatchers.get("t3code");
    return local instanceof T3CodeConnector ? local.attachmentEnvironment(false) : undefined;
  }
  /** @internal */ async dispatchFilePaths(work: Work, dispatcher: DispatchPort, sources?: readonly string[]) {
    if (!sources?.length) return [];
    // Phase 1 remote Herdr does not implement cross-machine attachment transfer; never leak local paths remotely.
    if (dispatcher instanceof HerdrDispatch && dispatcher.machine) return [];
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
      instructions: `${FRONT_INSTRUCTIONS}\n${CHAT_FILE_INSTRUCTIONS}\n你的名字是${bot.name}。你的 workspace：${bot.workspace}；公共文件夹：${this.sharedFolder()}。面向用户用事项标题，不要展示 workId、assignmentId、requestId 或内部工具编号。`,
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
      roots: a ? this.rootsOf(b, l) : [...this.rootsOf(b, l), ...this.herdrVerificationRoots(b, l)],
      settings: l.data.settings,
    };
  }
  /** Folders a Bot may read and work in: its workspace and folders, the shared folder, the connected folders. */
  rootsOf(bot: Readonly<Bot>, l: Readonly<Ledger>) {
    return [bot.workspace, this.sharedFolder(), ...bot.folders, ...l.data.settings.connectedFolders];
  }
  /** Additional read-only verification roots from this Bot's Herdr works (space main/extra folders). */
  herdrVerificationRoots(bot: Readonly<Bot>, l: Readonly<Ledger>): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const work of l.data.works) {
      if (work.ownerBotId !== bot.id || !work.herdrLaunch) continue;
      for (const dir of [work.cwd, ...(work.herdrLaunch.extraDirs ?? [])]) {
        const clean = dir?.trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }
  prepareOutboundHostedImages(input: {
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
  }) {
    return prepareOutboundHostedImages(this, input);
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
  /** @internal */ installConnectorTools() {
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
  /** @internal */ useBoardRecords(connector: Connector) {
    if (this.board && connector instanceof T3CodeConnector) connector.useRecords(new T3BoardRecords(connector.id, this.harness, this.root, this.board));
  }
  /** @internal */ completeConnectorDeletion(deletion: ConnectorDeletion) {
    return completeConnectorDeletion(this, deletion);
  }
  /** @internal */ removeExecutorBindings(l: Ledger, tx: Tx, id: string) {
    return removeExecutorBindings(this, l, tx, id);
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
  executeLocalCommand(cmd: HostMessage, captureOnly = false, guest?: GuestPrincipal) {
    return executeLocalCommand(this, cmd, captureOnly, guest);
  }
  validateRule(l: Ledger, r: RouteRule) {
    validateRule(this, l, r);
  }
  /** @internal */ saveRule(l: Ledger, rule: RouteRule) {
    saveRule(l, rule);
  }
  /** @internal */ deleteRule(l: Ledger, botId: string, ruleId: string) {
    deleteRule(this, l, botId, ruleId);
  }
  saveRoutine(l: Ledger, r: Routine, updateOnly = false) {
    saveRoutine(l, r, updateOnly);
  }
  /** @internal */ settleWorkTriggeredRoutines(l: Ledger, work: Work): void {
    settleWorkTriggeredRoutines(this, l, work);
  }
  /** @internal */ deleteRoutine(l: Ledger, botId: string, routineId: string) {
    deleteRoutine(this, l, botId, routineId);
  }
  saveMemory(l: Ledger, memory: Omit<Memory, "revision">) {
    saveMemory(l, memory);
  }
  forgetMemory(l: Ledger, id: string, botId?: string) {
    forgetMemory(l, id, botId);
  }
  answerAttention(
    l: Ledger,
    tx: Tx,
    a: Attention,
    value: string,
    source: Extract<HostMessage, { type: "message.send" | "message.send-images" | "message.send-files" | "attention.reply" }>,
    guest?: GuestPrincipal,
  ) {
    return answerAttention(this, l, tx, a, value, source, guest);
  }
  answerAttentionAsBot(
    botId: string,
    args: { attentionId: string; answers: RemoteAnswers | string; sourceMessageIds: string[]; reply?: string },
    taskId: string,
  ) {
    return answerAttentionAsBot(this, botId, args, taskId);
  }
  respondHerdrPermissionAsBot(
    botId: string,
    args: RespondHerdrPermissionArgs,
    taskId: string,
  ) {
    return respondHerdrPermissionAsBot(this, botId, args, taskId);
  }
  respondT3PermissionAsBot(
    botId: string,
    args: RespondT3PermissionArgs,
    taskId: string,
  ) {
    return respondT3PermissionAsBot(this, botId, args, taskId);
  }
  respondOpenCodePermissionAsBot(
    botId: string,
    args: RespondT3PermissionArgs,
    taskId: string,
  ) {
    return respondOpenCodePermissionAsBot(this, botId, args, taskId);
  }
  openAttention(
    l: Ledger,
    input: Omit<Attention, "state" | "createdAt" | "requestedBy" | "requestedByName" | "viewerMayAnswer">,
    hostedImages?: Record<string, HostedMessageImage>,
  ) {
    return openAttention(l, input, hostedImages);
  }
  /** @internal */ resolveRemoteAttention(
    l: Ledger,
    assignmentId: string,
    reportId: string,
    value: string,
    answeredVia?: AttentionAnswerSource,
  ) {
    resolveRemoteAttention(l, assignmentId, reportId, value, answeredVia);
  }
  namedAssignee(l: Ledger, texts: string[]): string | undefined {
    return namedAssignee(l, texts);
  }
  mentionedAssignees(l: Ledger, texts: string[]): { named?: string; refused: string[] } {
    return mentionedAssignees(l, texts);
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
    return routeWork(this, l, bot, goal, cwd, requested, sources, resolvedSources, herdrAgent, skipRecentChatFallback);
  }
  /** On-demand discovery before dispatching/reassigning to a `herdr:<machine>` that is unregistered or marked unavailable. */
  async ensureRemoteHerdrAvailable(assignee: string | undefined) {
    if (!assignee || !parseHerdrMachine(assignee)) return;
    const snap = await this.ledgerSnapshot();
    if (this.dispatchers.has(assignee) && snap.data.connectors.find(c => c.id === assignee)?.available) return;
    await this.refreshHerdrMachinesIfStale(true).catch(() => {});
  }

  /** Refresh remote Herdr machines when stale (or forced / reusing fresh overview cache), coalescing concurrent calls. */
  async refreshHerdrMachinesIfStale(force = false, reuseObservedCache = false) {
    if (this.closing) return;
    const localHerdr = this.connectors.find((c): c is HerdrConnector => c instanceof HerdrConnector);
    if (!localHerdr) return;
    if (!force && !reuseObservedCache && Date.now() - this.lastHerdrRefreshAt < localHerdr.machineCacheMs) {
      return;
    }
    if (this.herdrRefreshRun) {
      await this.herdrRefreshRun;
      if (!force && !reuseObservedCache) return;
    }
    const run = this.refreshHerdrMachines(!reuseObservedCache).finally(() => {
      if (this.herdrRefreshRun === run) this.herdrRefreshRun = undefined;
    });
    this.herdrRefreshRun = run;
    await run;
  }

  /** Rediscover remote Herdr machines from local herdr-core and sync connector statuses without dropping active assignments. */
  async refreshHerdrMachines(forceRefresh = true) {
    if (this.closing) return;
    const localHerdr = this.connectors.find((c): c is HerdrConnector => c instanceof HerdrConnector);
    if (!localHerdr) return;
    if (forceRefresh) {
      await localHerdr.refreshAgentCatalogs({ fast: false, force: true }).catch(() => {});
    }
    const discovered = await localHerdr.remoteConnectors(forceRefresh);
    this.lastHerdrRefreshAt = Date.now();
    const snap = await this.ledgerSnapshot();
    const activeMachines = new Set(
      snap.data.assignments
        .filter(a => a.state !== "ended")
        .map(a => parseHerdrMachine(a.assignee))
        .filter((m): m is string => Boolean(m)),
    );
    const nextRemotes: RemoteHerdrConnector[] = [...discovered];
    const seen = new Set(nextRemotes.map(c => c.id));
    for (const machine of activeMachines) {
      const proxy = localHerdr.ensureRemoteConnector(machine);
      if (!seen.has(proxy.id)) {
        proxy.updateView(undefined);
        nextRemotes.push(proxy);
        seen.add(proxy.id);
      }
    }
    const previousRemotes = this.connectors.filter((c): c is RemoteHerdrConnector => c instanceof RemoteHerdrConnector);
    for (const prev of previousRemotes) {
      if (!seen.has(prev.id)) this.dispatchers.delete(prev.id);
    }
    for (const remote of nextRemotes) {
      this.dispatchers.set(remote.dispatch.id, remote.dispatch);
    }
    const nonRemoteHerdr = this.connectors.filter(c => !(c instanceof RemoteHerdrConnector));
    const localIndex = nonRemoteHerdr.indexOf(localHerdr);
    this.connectors = localIndex >= 0
      ? [...nonRemoteHerdr.slice(0, localIndex + 1), ...nextRemotes, ...nonRemoteHerdr.slice(localIndex + 1)]
      : [...nonRemoteHerdr, ...nextRemotes];
    const [localStatus, ...remoteStatuses] = await Promise.all([
      localHerdr.status(),
      ...nextRemotes.map(c => c.status()),
    ]);
    const buildConnectors = (existing: Ledger["data"]["connectors"]) => {
      const others = existing.filter(c => c.id !== localHerdr.id && !c.herdr?.machine);
      const rawIdx = existing.findIndex(c => c.id === localHerdr.id);
      const insertAt = rawIdx >= 0
        ? existing.slice(0, rawIdx).filter(c => c.id !== localHerdr.id && !c.herdr?.machine).length
        : -1;
      return insertAt >= 0
        ? [...others.slice(0, insertAt), localStatus, ...remoteStatuses, ...others.slice(insertAt)]
        : [...others, localStatus, ...remoteStatuses];
    };
    const existing = (await this.ledgerSnapshot()).data.connectors;
    if (JSON.stringify(buildConnectors(existing)) === JSON.stringify(existing)) return;
    await this.mutateState((l) => {
      const next = buildConnectors(l.data.connectors);
      if (JSON.stringify(next) === JSON.stringify(l.data.connectors)) return;
      l.data.connectors = next;
      changed(l);
    });
  }
  /** Sync updated local Herdr agent model/effort catalogs into the connector snapshot without re-probing remote machines. */
  async refreshHerdrCatalogSnapshot() {
    if (this.closing) return;
    const localHerdr = this.herdrConnector();
    if (!localHerdr) return;
    const localStatus = await localHerdr.status().catch(() => undefined);
    if (!localStatus || this.closing) return;
    await this.mutateState((l) => {
      const idx = l.data.connectors.findIndex((c) => c.id === localHerdr.id);
      if (idx < 0) return;
      if (JSON.stringify(l.data.connectors[idx]) === JSON.stringify(localStatus)) return;
      l.data.connectors[idx] = localStatus;
      changed(l);
    });
  }
  async ensureHerdrAgentCatalog(assignee: string | undefined, agent?: string, cwd?: string) {
    if (assignee && assignee !== "herdr") return;
    const localHerdr = this.herdrConnector();
    if (!localHerdr) return;
    await localHerdr.ensureAgentCatalog(agent, cwd).catch(() => {});
  }
  herdrConnector(): HerdrConnector | undefined {
    return this.connectors.find((c): c is HerdrConnector => c instanceof HerdrConnector);
  }
  herdrSpacesCached() {
    return this.herdrConnector()?.cachedSpaces() ?? [];
  }
  async refreshHerdrSpacesCache(forceRefresh = false) {
    const herdr = this.herdrConnector();
    if (!herdr) return [];
    const listed = await herdr.listSpaces(forceRefresh);
    return listed.spaces;
  }
  async resolveHerdrSpace(query: { space?: string; cwd?: string; machine?: string }, forceRefresh = true) {
    const herdr = this.herdrConnector();
    if (!herdr) return { online: false, spaces: [], matched: undefined, matchKind: undefined, ambiguous: undefined };
    return herdr.resolveSpace(query, forceRefresh);
  }
  async closeHerdrSpace(space: string) {
    const herdr = this.herdrConnector();
    if (!herdr) throw new Error("Herdr 连接器未启用");
    return herdr.closeSpace(space);
  }
  herdrAgents(assignee = "herdr") {
    return herdrAgents(this, assignee);
  }
  herdrAgentNamed(texts: string[], expectedId?: string, assignee?: string) {
    return herdrAgentNamed(this, texts, expectedId, assignee);
  }
  requireDispatcher(l: Ledger, assignee: string) {
    requireDispatcher(this, l, assignee);
  }
  t3Projects(assignee: string) {
    return t3Projects(this, assignee);
  }
  inspectWorkT3Progress(workId: string) {
    return inspectWorkT3Progress(this, workId);
  }
  resolveT3ModelForAssignee(
    assignee: string,
    input: Parameters<typeof resolveT3ModelForAssignee>[2],
  ) {
    return resolveT3ModelForAssignee(this, assignee, input);
  }
  resolveOpenCodeModelForAssignee(
    assignee: string,
    input: Parameters<typeof resolveOpenCodeModelForAssignee>[2],
  ) {
    return resolveOpenCodeModelForAssignee(this, assignee, input);
  }
  /** @internal */ herdrLaunch(assignee: string, agent?: string, model?: string, personTexts?: string[], ruleAgent?: string, thinkingLevel?: string) {
    return herdrLaunch(this, assignee, agent, model, personTexts, ruleAgent, thinkingLevel);
  }
  createWork(botId: string, input: Parameters<typeof createWork>[2], key: string) {
    return createWork(this, botId, input, key);
  }
  assigneeName(l: Ledger, assignee: string) {
    return assigneeName(l, assignee);
  }
  assign(
    l: Ledger,
    tx: Tx,
    w: Work,
    assignee: string,
    key: string,
    options?: { kind: "new" } | { kind: "reopen"; goal: string } | { kind: "handoff" },
  ) {
    return assignWork(this, l, tx, w, assignee, key, options);
  }
  /** @internal */ pendingCancellation(l: Ledger, workId: string, except?: string) {
    return pendingCancellation(l, workId, except);
  }
  /** @internal */ queueAssignmentCancellation(tx: Tx, l: Ledger, a: Assignment, id: string, reason: string) {
    return queueAssignmentCancellation(this, tx, l, a, id, reason);
  }
  cancelWork(l: Ledger, tx: Tx, workId: string) {
    return cancelWork(this, l, tx, workId);
  }
  reassign(
    l: Ledger,
    tx: Tx,
    workId: string,
    assignee: string,
    key: string,
    t3ProjectId?: string,
    herdrOptions?: { herdrAgent?: string; herdrModel?: string; herdrThinkingLevel?: string; herdrSpace?: string; herdrWorktree?: boolean },
    t3Selection?: Parameters<typeof reassignWork>[8],
    opencodeSelection?: Parameters<typeof reassignWork>[9],
  ) {
    return reassignWork(this, l, tx, workId, assignee, key, t3ProjectId, herdrOptions, t3Selection, opencodeSelection);
  }
  recoverAssignment(assignmentId: string) {
    return recoverAssignment(this, assignmentId);
  }
  /** @internal */ artifactContext(l: Readonly<Ledger>, w: Work, cwd = w.cwd): ArtifactFileContext {
    return artifactContext(this, l, w, cwd);
  }
  /** @internal */ artifactCommand(
    cmd: Extract<HostMessage, { type: "artifact.preview" | "artifact.open" }>,
    emit?: (event: AgentMessage) => void,
  ) {
    return artifactCommand(this, cmd, emit);
  }
  /** @internal */ openFile(requestId: string, key: string, open: () => Promise<void>) {
    return openFile(this, requestId, key, open);
  }
  reportOwner(tx: Tx, ledger: Ledger, id: string) {
    return reportOwner(this, tx, ledger, id);
  }
  detailReports(owners: string[], l?: Readonly<Ledger>) {
    return detailReports(this, owners, l);
  }
  hasReport(id: string, owner: string) {
    return hasReport(this, id, owner);
  }
  syncWorkerProgress(assignmentId: string, status: string) {
    return syncWorkerProgress(this, assignmentId, status);
  }
  acceptReport(incoming: Report, feed?: ReportFeed) {
    return acceptReport(this, incoming, feed);
  }
  addArtifact(assignmentId: string, input: { path?: string; url?: string; text?: string }, key: string) {
    return addArtifact(this, assignmentId, input, key);
  }
  executionLog(workId: string, before?: number) {
    return executionLog(this, workId, before);
  }
  reviewWork(workId: string, accepted: boolean, checks: string[], text: string, key: string) {
    return reviewWork(this, workId, accepted, checks, text, key);
  }
  private stopPump() {
    this.pumpEnabled = false;
    clearTimeout(this.pumpTimer);
    this.pumpDeadline = Infinity;
  }
  deliverBotMessage(params: Parameters<typeof deliverBotMessage>[1]) {
    return deliverBotMessage(this, params);
  }
  /** @internal */ wakePump(deadline = Date.now()) {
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
    this.pumpRun = runTick(this);
    try { await this.pumpRun; } finally {
      this.pumpRun = undefined;
      if (this.pumpPending) this.wakePump();
      this.pumpPending = false;
    }
  }
  /** @internal */ scheduleEffect(tx: Tx, effect: Ledger["effects"][number]) {
    return scheduleEffect(this, tx, effect);
  }
  processEffect(effectId: string) {
    return processEffect(this, effectId);
  }
  interruptAnswer(cid: ConversationId) {
    return interruptAnswer(this, cid);
  }
  /** @internal */ hasActiveFrontRun(threadId: string): boolean {
    return this.activePiFrontThreads.has(threadId) || this.agyRuntime.hasActiveFrontTurn(threadId);
  }
  projectForeground() {
    return projectForeground(this);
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
    return createMultihostBridge(this);
  }
  countBotInFlight(botId: string) {
    return countBotInFlight(this, botId);
  }
  exportBotBundle(params: Parameters<typeof exportBotBundle>[1]) {
    return exportBotBundle(this, params);
  }
  activateStagedBot(params: Parameters<typeof activateStagedBot>[1]) {
    return activateStagedBot(this, params);
  }
  archiveAndEvictBot(params: Parameters<typeof archiveAndEvictBot>[1]) {
    return archiveAndEvictBot(this, params);
  }
  promoteLocalBot(params: Parameters<typeof promoteLocalBot>[1]) {
    return promoteLocalBot(this, params);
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
  activeCliInput(conversationId: string) {
    return this.agyRuntime.activeFrontInput(conversationId);
  }
  isLocalAgentBot(bot: Pick<Bot, "agentConfig">): boolean {
    return Boolean(bot.agentConfig);
  }
  isAntigravityBot(bot: Pick<Bot, "agentConfig">): boolean {
    return bot.agentConfig?.agentId === "antigravity";
  }
  localAgentModelForBot(bot: Pick<Bot, "agentConfig">): { agentId: LocalAgentId; model: string } | undefined {
    const agentId = bot.agentConfig?.agentId;
    return agentId ? { agentId, model: bot.agentConfig?.model?.trim() || "default" } : undefined;
  }
  antigravityModelForBot(bot: Pick<Bot, "agentConfig">): string | undefined {
    return bot.agentConfig?.agentId === "antigravity" ? (bot.agentConfig.model?.trim() || "default") : undefined;
  }
  antigravityModelForBrief(brief: Readonly<Brief>): string | undefined {
    return brief.agentConfig?.agentId === "antigravity" ? (brief.agentConfig.model?.trim() || "default") : undefined;
  }
  /** @internal */ reconcileAllBotsAgentsOnBoot() {
    return reconcileAllBotsAgentsOnBoot(this);
  }
  /** @internal */ reconcileBotAgentsBeforeTurn(botId: string) {
    return reconcileBotAgentsBeforeTurn(this, botId);
  }
  /** @internal */ refreshAgentsFileWatchers(l: Readonly<Ledger>) {
    refreshAgentsFileWatchers(this, l);
  }
  /** @internal */ warmBotIfAntigravity(botId: string) {
    return warmBotIfAntigravity(this, botId);
  }
  private createAgyHost(): AgyRuntimeHost {
    return createAgyHost(this);
  }
}
