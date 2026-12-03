import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DurableRecords, KeyedSerial } from "../connectors/support.ts";
import { allowedPath, pathInRoots, within, type WorkingContext } from "../policy/gate.ts";
import { CHAT_FILE_FOLDER, isChatFilePath } from "./chat-files.ts";
import {
  CHAT_TOOL_STEP_LIMIT,
  type Brief,
  type ChatActivity,
  type ChatToolProgress,
  type ChatToolStep,
  type Message,
  type Report,
  type SessionRef,
} from "../protocol.ts";
import { errorMessage, isArray, isRecord, number, string } from "../wire-values.ts";
import {
  AgyRpcError,
  parseAdvertisedAgyModels,
  resolveAgyCommand,
  spawnAgyProcess,
  type AgyAdvertisedModels,
  type AgyFailureKind,
} from "./agy-cli.ts";
import type { BridgeCallRecord, BridgeMcpServer, BridgeToolDefinition } from "./bridge-mcp.ts";
import { isDispatchTool, isSilentControlTool } from "./chat-tools.ts";

export { AgyRpcError, type AgyFailureKind };

export type AgyOpenMode = "reused_live" | "resumed_persisted" | "created_fresh";
export type AgySessionHealth = "idle_unspawned" | "opening" | "healthy" | "poisoned" | "closed";
export type AgyOpenResult = {
  sessionId: string;
  openMode: AgyOpenMode;
  generation: number;
  advertisedModels?: readonly string[];
  currentModel?: string;
};

export type AgyRuntimeOptions = {
  warmDebounceMs?: number;
  frontIdleMs?: number;
  frontMaxProcessAgeMs?: number;
};

export type AgyPromptPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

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
  frontSystemContract(botId: string): Promise<string>;
  workerSystemContract(brief: Brief): string;
  getFrontSessionState(threadId: string): Promise<{
    sessionId?: string;
    model?: string;
    turnCount?: number;
    recentContext?: string;
  }>;
  saveFrontSessionState(
    threadId: string,
    state: { sessionId: string; model: string; turnCount: number },
  ): Promise<void>;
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
      aborted: boolean;
      error?: string;
    },
  ): Promise<void>;
  onFrontTurnIdle?: (threadId: string) => void;
  onAdvertisedModels?: (models: readonly string[]) => void;
  syncWorkerProgress(assignmentId: string, progress: string): Promise<void>;
  isWorkerWaiting(assignmentId: string, workId: string): Promise<boolean>;
  workerArtifacts(workId: string): Promise<Report["evidence"]>;
}

const FRONT_IDLE_MS = 15 * 60_000;
const FRONT_MAX_PROCESS_AGE_MS = 30 * 60_000;
const FRONT_WARM_DEBOUNCE_MS = 300;
const READ_ONLY_TOOLS = new Set([
  "view_file",
  "read_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "list_resources",
  "read_resource",
]);
const WEB_READ_TOOLS = new Set(["search_web", "read_url_content"]);
const WRITE_FILE_TOOLS = new Set([
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
  "write",
  "edit",
  "apply_patch",
]);
const WORKER_SAFE_BUILTIN_TOOLS = new Set([
  ...READ_ONLY_TOOLS,
  "run_command",
  "command_status",
  "send_command_input",
  "manage_task",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "wait",
  "wait_5_seconds",
  "finish",
]);

function normalizeToolDisplayName(rawName: string, rawArgs: unknown): string {
  const trimmed = rawName.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (trimmed.startsWith("mcp__deepbot__")) {
    return trimmed.slice("mcp__deepbot__".length).slice(0, 64) || "tool";
  }
  if (trimmed.startsWith("mcp_deepbot_")) {
    return trimmed.slice("mcp_deepbot_".length).slice(0, 64) || "tool";
  }
  if (trimmed === "call_mcp_tool" && isRecord(rawArgs) && string(rawArgs.ToolName)) {
    return rawArgs.ToolName.trim().slice(0, 64) || "tool";
  }
  return (trimmed || "tool").slice(0, 64);
}

function isDeepBotMcpTool(rawName: string, rawArgs: unknown): boolean {
  if (rawName.startsWith("mcp_deepbot_") || rawName.startsWith("mcp__deepbot__")) return true;
  if (rawName === "call_mcp_tool" && isRecord(rawArgs) && rawArgs.ServerName === "deepbot") {
    return true;
  }
  return false;
}

function extractCandidatePaths(rawInput: unknown, locations: unknown): string[] {
  const found: string[] = [];
  if (isRecord(rawInput)) {
    for (const key of ["Path", "TargetFile", "SearchPath", "DirectoryPath", "TargetDirectory", "path", "file_path"]) {
      const val = rawInput[key];
      if (string(val) && val.trim()) found.push(val.trim());
    }
  }
  if (isArray(locations)) {
    for (const loc of locations) {
      if (isRecord(loc) && string(loc.path) && loc.path.trim()) {
        found.push(loc.path.trim());
      }
    }
  }
  return found;
}

function summarizeSteps(steps: readonly { id: string; name: string; state: ChatToolStep["state"] }[]): ChatToolProgress | undefined {
  if (!steps.length) return undefined;
  const earlier = Math.max(0, steps.length - CHAT_TOOL_STEP_LIMIT);
  return {
    steps: steps.slice(earlier).map(({ name, state }) => ({ name, state })),
    ...(earlier ? { earlier } : {}),
  };
}

type PermissionChecker = (info: {
  name: string;
  rawInput: unknown;
  locations: unknown;
}) => Promise<boolean>;

type ActivePromptCallbacks = {
  onThought: () => void;
  onToolUpdate: (step: { id: string; name: string; state: ChatToolStep["state"]; rawArgs?: unknown }) => void;
  onReplyChunk: (chunk: string) => void;
};

export class AgyAcpSession {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextRpcId = 1;
  private readonly pending = new Map<
    number,
    {
      method: string;
      modelId: string;
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly cachedToolCalls = new Map<string, { name: string; rawInput: unknown; locations: unknown }>();
  private loading = false;
  private _health: AgySessionHealth = "idle_unspawned";
  private _generation = 0;
  private _spawnedAt = 0;
  private _closedByHost = false;
  private _catalogSuspect = false;
  private stderrTail = "";
  private advertisedModels: readonly string[] | undefined;
  private serverDefaultModelId: string | undefined;
  sessionId: string | undefined;
  appliedModel = "";
  activeCallbacks: ActivePromptCallbacks | undefined;
  private readonly checkPermission: PermissionChecker;

  constructor(checkPermission: PermissionChecker) {
    this.checkPermission = checkPermission;
  }

  get health(): AgySessionHealth {
    return this._health;
  }

  get generation(): number {
    return this._generation;
  }

  get spawnedAt(): number {
    return this._spawnedAt;
  }

  get closedByHost(): boolean {
    return this._closedByHost;
  }

  get catalogSuspect(): boolean {
    return this._catalogSuspect;
  }

  processAgeMs(now = Date.now()): number {
    return this._spawnedAt > 0 ? Math.max(0, now - this._spawnedAt) : 0;
  }

  isAlive(): boolean {
    return (this._health === "opening" || this._health === "healthy") && this.child !== undefined;
  }

  isHealthy(): boolean {
    return this._health === "healthy" && this.child !== undefined && this.sessionId !== undefined;
  }

  markPoisoned(): void {
    if (this._health !== "closed") {
      this._health = "poisoned";
    }
  }

  async ensureOpen(options: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    additionalDirectories: string[];
    mcpServer: {
      type: "http";
      name: string;
      url: string;
      headers: { name: string; value: string }[];
    };
    resumeSessionId?: string;
    modelId: string;
    onAdvertisedModels?: (models: readonly string[]) => void;
  }): Promise<AgyOpenResult> {
    const targetModel = options.modelId.trim() || "default";

    if (this.isHealthy() && this.sessionId) {
      if (targetModel === "default" && this.appliedModel !== "") {
        // agy 1.5.22 rejects "default" in session/set_model (-32602); switch to the advertised default or respawn.
        if (this.serverDefaultModelId) {
          if (this.appliedModel !== this.serverDefaultModelId) {
            await this.request(
              "session/set_model",
              { sessionId: this.sessionId, modelId: this.serverDefaultModelId },
              20_000,
              this.serverDefaultModelId,
            );
          }
          this.appliedModel = "";
          return this.buildOpenResult("reused_live");
        }
        this.kill({ byHost: true });
      } else {
        this.assertModelAdvertised(targetModel);
        if (targetModel !== "default" && this.appliedModel !== targetModel) {
          await this.request(
            "session/set_model",
            { sessionId: this.sessionId, modelId: targetModel },
            20_000,
            targetModel,
          );
          this.appliedModel = targetModel;
        }
        return this.buildOpenResult("reused_live");
      }
    }

    if (this.child) {
      this.kill({ byHost: false });
    }
    this._health = "opening";
    this._closedByHost = false;

    try {
      await this.spawnProcess(options.env, options.cwd, targetModel);
      let openMode: AgyOpenMode = "created_fresh";
      let advertised: AgyAdvertisedModels = {};

      if (options.resumeSessionId) {
        this.loading = true;
        try {
          const loaded = await this.request(
            "session/load",
            {
              sessionId: options.resumeSessionId,
              cwd: resolve(options.cwd),
              mcpServers: [options.mcpServer],
              additionalDirectories: options.additionalDirectories,
            },
            30_000,
            targetModel,
          );
          advertised = parseAdvertisedAgyModels(loaded);
          this.sessionId = options.resumeSessionId;
          openMode = "resumed_persisted";
        } catch (err) {
          this.sessionId = undefined;
          if (
            !this.isAlive() ||
            (err instanceof AgyRpcError &&
              (err.failureKind === "cancelled_by_host" ||
                err.failureKind === "auth_error" ||
                err.failureKind === "process_crashed"))
          ) {
            throw err;
          }
        } finally {
          this.loading = false;
        }
      }

      if (!this.sessionId) {
        const created = await this.request(
          "session/new",
          {
            cwd: resolve(options.cwd),
            mcpServers: [options.mcpServer],
            additionalDirectories: options.additionalDirectories,
          },
          30_000,
          targetModel,
        );
        if (!isRecord(created) || !string(created.sessionId)) {
          throw this.makeRpcError({
            message: "反重力 ACP 未返回有效的 sessionId",
            method: "session/new",
            modelId: targetModel,
          });
        }
        advertised = parseAdvertisedAgyModels(created);
        this.sessionId = created.sessionId;
        openMode = "created_fresh";
      }

      if (advertised.models !== undefined) {
        this.advertisedModels = advertised.models;
        if (advertised.models.length === 0) {
          this._catalogSuspect = true;
        } else {
          options.onAdvertisedModels?.(advertised.models);
        }
      }
      if (advertised.currentModel) {
        this.serverDefaultModelId = advertised.currentModel;
      }

      this.assertModelAdvertised(targetModel);

      if (targetModel !== "default") {
        await this.request(
          "session/set_model",
          { sessionId: this.sessionId, modelId: targetModel },
          20_000,
          targetModel,
        );
        this.appliedModel = targetModel;
      } else {
        this.appliedModel = "";
      }

      this._health = "healthy";
      return this.buildOpenResult(openMode);
    } catch (error) {
      // Any opening step failure atomically tears down the half-initialized child process.
      this.kill({ byHost: this._closedByHost });
      throw error;
    }
  }

  private makeRpcError(params: {
    message: string;
    method: string;
    code?: number;
    data?: unknown;
    modelId?: string;
    sessionId?: string;
    processAgeMs?: number;
    failureKind?: AgyFailureKind;
    closedByHost?: boolean;
    timedOut?: boolean;
    processCrashed?: boolean;
  }): AgyRpcError {
    const sid = params.sessionId ?? this.sessionId;
    return new AgyRpcError({
      ...params,
      stderrTail: this.stderrTail,
      generation: this._generation,
      processAgeMs: params.processAgeMs ?? this.processAgeMs(),
      modelId: params.modelId ?? (this.appliedModel || "default"),
      ...(sid ? { sessionId: sid } : {}),
    });
  }

  private assertModelAdvertised(targetModel: string): void {
    if (
      targetModel !== "default" &&
      this.advertisedModels &&
      this.advertisedModels.length > 0 &&
      !this.advertisedModels.includes(targetModel)
    ) {
      throw this.makeRpcError({
        message: `Unknown model ID: ${targetModel}`,
        method: "session/set_model",
        code: -32602,
        modelId: targetModel,
        failureKind: "model_not_found",
      });
    }
  }

  private buildOpenResult(openMode: AgyOpenMode): AgyOpenResult {
    return {
      sessionId: this.sessionId!,
      openMode,
      generation: this._generation,
      ...(this.advertisedModels ? { advertisedModels: this.advertisedModels } : {}),
      ...(this.serverDefaultModelId ? { currentModel: this.serverDefaultModelId } : {}),
    };
  }

  async prompt(parts: AgyPromptPart[], callbacks: ActivePromptCallbacks): Promise<{ stopReason?: string }> {
    if (!this.isHealthy() || !this.sessionId) {
      throw this.makeRpcError({
        message: "反重力会话尚未就绪",
        method: "session/prompt",
        processCrashed: true,
      });
    }
    this.activeCallbacks = callbacks;
    this.cachedToolCalls.clear();
    try {
      const result = await this.request(
        "session/prompt",
        { sessionId: this.sessionId, prompt: parts },
        0,
        this.appliedModel || "default",
      );
      return {
        ...(isRecord(result) && string(result.stopReason) ? { stopReason: result.stopReason } : {}),
      };
    } finally {
      if (this.activeCallbacks === callbacks) {
        this.activeCallbacks = undefined;
      }
    }
  }

  cancelTurn(): void {
    if (!this.child || !this.isAlive() || !this.sessionId) return;
    this.sendRaw({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionId },
    });
  }

  kill(options?: { byHost?: boolean; message?: string }): void {
    const byHost = options?.byHost ?? true;
    this._closedByHost = byHost;
    this._health = "closed";
    const sessionId = this.sessionId;
    const processAgeMs = this.processAgeMs();
    this.sessionId = undefined;
    this.appliedModel = "";
    this.advertisedModels = undefined;
    this.serverDefaultModelId = undefined;
    this._catalogSuspect = false;
    const proc = this.child;
    this.child = undefined;
    for (const waiter of this.pending.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(
        this.makeRpcError({
          message: options?.message ?? "反重力会话已关闭",
          method: waiter.method,
          processAgeMs,
          modelId: waiter.modelId,
          ...(sessionId ? { sessionId } : {}),
          closedByHost: byHost,
          processCrashed: !byHost,
        }),
      );
    }
    this.pending.clear();
    if (proc && !proc.killed) {
      proc.kill();
    }
  }

  private async spawnProcess(env: NodeJS.ProcessEnv, cwd: string, modelId: string): Promise<void> {
    const command = resolveAgyCommand(env);
    const child = spawnAgyProcess(command, ["acp", "--include-default-customizations=false"], {
      cwd,
      env,
    });
    this.child = child;
    this._generation += 1;
    this._spawnedAt = Date.now();
    this.sessionId = undefined;
    this.appliedModel = "";
    this.advertisedModels = undefined;
    this.serverDefaultModelId = undefined;
    this._catalogSuspect = false;
    this.stderrTail = "";
    const outDec = new StringDecoder("utf8");
    const errDec = new StringDecoder("utf8");
    let buffer = "";

    const onExit = (reason?: Error) => {
      if (this.child !== child) return;
      this.child = undefined;
      const byHost = this._closedByHost;
      const sessionId = this.sessionId;
      const processAgeMs = this.processAgeMs();
      this._health = "closed";
      this.sessionId = undefined;
      this.appliedModel = "";
      const detail = reason ? errorMessage(reason) : this.stderrTail.trim().split("\n").at(-1) || "反重力进程已退出";
      for (const waiter of this.pending.values()) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.reject(
          this.makeRpcError({
            message: detail,
            method: waiter.method,
            processAgeMs,
            modelId: waiter.modelId,
            ...(sessionId ? { sessionId } : {}),
            closedByHost: byHost,
            processCrashed: !byHost,
          }),
        );
      }
      this.pending.clear();
    };

    child.stdin.on("error", err => onExit(err));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + errDec.write(chunk)).slice(-16_000);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += outDec.write(chunk);
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(trimmed); } catch { continue; }
        void this.onFrame(parsed);
      }
    });
    child.once("error", err => onExit(err));
    child.once("close", () => onExit());

    await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 25_000, modelId);
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child || !this.isAlive() || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Stdin error listener transitions the session cleanly.
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    modelId = this.appliedModel || "default",
  ): Promise<unknown> {
    if (!this.child || !this.isAlive()) {
      return Promise.reject(
        this.makeRpcError({
          message: "反重力进程未运行",
          method,
          modelId,
          closedByHost: this._closedByHost,
          processCrashed: !this._closedByHost,
        }),
      );
    }
    const id = this.nextRpcId++;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            rejectPromise(
              this.makeRpcError({
                message: `反重力 ${method} 请求超时`,
                method,
                modelId,
                timedOut: true,
              }),
            );
          }, timeoutMs)
        : undefined;
      this.pending.set(id, {
        method,
        modelId,
        resolve: resolvePromise,
        reject: rejectPromise,
        ...(timer ? { timer } : {}),
      });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  private async onFrame(raw: unknown): Promise<void> {
    if (!isRecord(raw)) return;
    if (!string(raw.method) && number(raw.id)) {
      const waiter = this.pending.get(raw.id);
      if (!waiter) return;
      this.pending.delete(raw.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (isRecord(raw.error)) {
        const code = number(raw.error.code) ? raw.error.code : undefined;
        const message = string(raw.error.message) ? raw.error.message : "反重力 ACP 错误";
        waiter.reject(
          this.makeRpcError({
            message,
            method: waiter.method,
            ...(code !== undefined ? { code } : {}),
            ...(raw.error.data !== undefined ? { data: raw.error.data } : {}),
            modelId: waiter.modelId,
          }),
        );
      } else {
        waiter.resolve(raw.result);
      }
      return;
    }
    if (raw.method === "session/update") {
      if (this.loading) return;
      const params = isRecord(raw.params) ? raw.params : undefined;
      if (!params || params.sessionId !== this.sessionId) return;
      const update = isRecord(params.update) ? params.update : undefined;
      if (!update || !string(update.sessionUpdate)) return;
      const kind = update.sessionUpdate;
      if (kind === "config_option_update" && isArray(update.configOptions)) {
        const modelOpt = update.configOptions.find(
          opt => isRecord(opt) && (opt.id === "model" || opt.category === "model"),
        );
        if (isRecord(modelOpt) && isArray(modelOpt.options) && modelOpt.options.length === 0) {
          this._catalogSuspect = true;
        }
        return;
      }
      if (kind === "agent_thought_chunk") {
        this.activeCallbacks?.onThought();
        return;
      }
      if (kind === "agent_message_chunk" && isRecord(update.content) && string(update.content.text)) {
        this.activeCallbacks?.onReplyChunk(update.content.text);
        return;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        const callId = string(update.toolCallId) ? update.toolCallId : `call-${randomUUID()}`;
        const rawName = string(update.name) ? update.name : string(update.title) ? update.title : "tool";
        const rawArgs = update.args ?? update.rawInput;
        const locations = update.locations;
        const prev = this.cachedToolCalls.get(callId);
        const mergedName = rawName !== "tool" ? rawName : prev?.name ?? "tool";
        const mergedInput = rawArgs !== undefined ? rawArgs : prev?.rawInput;
        const mergedLocations = locations !== undefined ? locations : prev?.locations;
        this.cachedToolCalls.set(callId, {
          name: mergedName,
          rawInput: mergedInput,
          locations: mergedLocations,
        });
        if (isDeepBotMcpTool(mergedName, mergedInput)) {
          // BridgeMcpServer directly reports exact DeepBot MCP tool start/finish states.
          return;
        }
        if (mergedName === "call_mcp_tool" && (!isRecord(mergedInput) || !string(mergedInput.ServerName))) {
          // Wait for ServerName so DeepBot MCP calls (especially pass) don't flash as generic tools.
          return;
        }
        const statusStr = string(update.status) ? update.status : "running";
        const state: ChatToolStep["state"] =
          statusStr === "completed" || statusStr === "done" || statusStr === "succeeded"
            ? "done"
            : statusStr === "failed" || statusStr === "error" || statusStr === "cancelled"
              ? "failed"
              : "running";
        this.activeCallbacks?.onToolUpdate({
          id: callId,
          name: normalizeToolDisplayName(mergedName, mergedInput),
          state,
          rawArgs: mergedInput,
        });
      }
      return;
    }
    if (raw.method === "session/request_permission" && (number(raw.id) || string(raw.id))) {
      const rpcId = raw.id;
      const params = isRecord(raw.params) ? raw.params : {};
      const toolObj = isRecord(params.toolCall) ? params.toolCall : {};
      const callId = string(toolObj.toolCallId) ? toolObj.toolCallId : "";
      const cached = callId ? this.cachedToolCalls.get(callId) : undefined;
      const name = string(toolObj.name)
        ? toolObj.name
        : cached?.name ?? (string(toolObj.title) ? toolObj.title : "");
      const rawInput = toolObj.rawInput !== undefined ? toolObj.rawInput : toolObj.args ?? cached?.rawInput;
      const locations = toolObj.locations !== undefined ? toolObj.locations : cached?.locations;
      const options = isArray(params.options) ? params.options : [];
      let allowed = false;
      try {
        allowed = await this.checkPermission({ name, rawInput, locations });
      } catch {
        allowed = false;
      }
      const chosen = allowed
        ? options.find(opt => isRecord(opt) && (opt.kind === "allow_once" || opt.kind === "allow_always") && string(opt.optionId))
        : options.find(opt => isRecord(opt) && opt.kind === "reject_once" && string(opt.optionId));
      const outcome = isRecord(chosen) && string(chosen.optionId)
        ? { outcome: "selected", optionId: chosen.optionId }
        : { outcome: "cancelled" };
      this.sendRaw({ jsonrpc: "2.0", id: rpcId, result: { outcome } });
    }
  }
}

type FrontSessionSlot = {
  threadId: string;
  botId: string;
  conversationId: string;
  acp: AgyAcpSession;
  bridge: Awaited<ReturnType<BridgeMcpServer["openSession"]>>;
  activeTurn?: {
    taskId: string;
    requestId: string;
    hasToolCalls: boolean;
    aborted: boolean;
    settled: Promise<void>;
  };
  idleTimer?: ReturnType<typeof setTimeout>;
};

type WorkerSessionSlot = {
  assignmentId: string;
  conversationId: string;
  acp: AgyAcpSession;
  bridge: Awaited<ReturnType<BridgeMcpServer["openSession"]>>;
  activeTaskId: string;
  pumping: boolean;
};

export class AgyRuntime {
  private readonly host: AgyRuntimeHost;
  private readonly options: AgyRuntimeOptions;
  private readonly frontSerial = new KeyedSerial();
  private readonly workerSerial = new KeyedSerial();
  private readonly frontSlots = new Map<string, FrontSessionSlot>();
  private readonly workerSlots = new Map<string, WorkerSessionSlot>();
  private readonly frontEpochs = new Map<string, number>();
  private readonly warmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeRequestIds = new Map<string, string>();
  private readonly pendingFrontCounts = new Map<string, number>();
  private workerStore: DurableRecords<AgyWorkerRecord> | undefined;
  private nextLogEntryId = 1;
  private closing = false;

  constructor(host: AgyRuntimeHost, options: AgyRuntimeOptions = {}) {
    this.host = host;
    this.options = options;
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

  private disposeWorkerSlot(assignmentId: string, slot: WorkerSessionSlot, byHost = true): void {
    slot.acp.kill({ byHost });
    slot.bridge.revoke();
    if (this.workerSlots.get(assignmentId) === slot) {
      this.workerSlots.delete(assignmentId);
    }
  }

  frontSlotCount(): number {
    return this.frontSlots.size;
  }

  workerSlotCount(): number {
    return this.workerSlots.size;
  }

  frontSlotSnapshot(threadId: string): {
    health: AgySessionHealth;
    generation: number;
    sessionId?: string;
    appliedModel: string;
    spawnedAt: number;
  } | undefined {
    const slot = this.frontSlots.get(threadId);
    if (!slot) return undefined;
    return {
      health: slot.acp.health,
      generation: slot.acp.generation,
      ...(slot.acp.sessionId ? { sessionId: slot.acp.sessionId } : {}),
      appliedModel: slot.acp.appliedModel,
      spawnedAt: slot.acp.spawnedAt,
    };
  }

  private get records(): DurableRecords<AgyWorkerRecord> {
    return (this.workerStore ??= new DurableRecords<AgyWorkerRecord>(this.host.dataDir, "self-agy"));
  }

  activeRequestId(conversationId: string): string | undefined {
    return this.activeRequestIds.get(conversationId);
  }

  hasActiveFrontTurn(threadId: string): boolean {
    return Boolean(this.frontSlots.get(threadId)?.activeTurn) || (this.pendingFrontCounts.get(threadId) ?? 0) > 0;
  }

  /** Pre-warm a Bot's foreground `agy acp` session in `<bot.workspace>` without running a prompt. */
  warmFront(input: {
    botId: string;
    threadId: string;
    conversationId: string;
    workspace: string;
    additionalDirectories: string[];
    modelId: string;
  }): void {
    if (this.closing) return;
    this.cancelWarmTimer(input.threadId);
    const scheduledEpoch = this.currentFrontEpoch(input.threadId);
    const debounceMs = this.warmDebounceMs();
    const timer = setTimeout(() => {
      this.warmTimers.delete(input.threadId);
      if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch || this.hasActiveFrontTurn(input.threadId)) {
        return;
      }
      void this.frontSerial.run(input.threadId, async () => {
        if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch || this.hasActiveFrontTurn(input.threadId)) {
          return;
        }
        const slot = await this.ensureFrontSlot(input);
        if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch || this.hasActiveFrontTurn(input.threadId)) {
          if (!slot.acp.isHealthy()) this.disposeFrontSlot(input.threadId, slot, true);
          return;
        }
        try {
          const persisted = await this.host.getFrontSessionState(input.threadId);
          const canResume = persisted.model === input.modelId ? persisted.sessionId : undefined;
          const opened = await slot.acp.ensureOpen({
            env: this.host.env(),
            cwd: input.workspace,
            additionalDirectories: input.additionalDirectories,
            mcpServer: slot.bridge.mcpServer,
            ...(canResume ? { resumeSessionId: canResume } : {}),
            modelId: input.modelId,
            onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
          });
          if (this.closing || this.currentFrontEpoch(input.threadId) !== scheduledEpoch) {
            this.disposeFrontSlot(input.threadId, slot, true);
            return;
          }
          await this.host.saveFrontSessionState(input.threadId, {
            sessionId: opened.sessionId,
            model: input.modelId,
            turnCount: opened.openMode === "created_fresh" ? 0 : (persisted.turnCount ?? 0),
          });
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
    requestId: string;
    userMessageIds: string[];
    dynamicState: string;
    turnText: string;
    images: { data: string; mimeType: string }[];
  }): void {
    if (this.closing) return;
    this.cancelWarmTimer(input.threadId);
    const turnEpoch = this.currentFrontEpoch(input.threadId);
    this.pendingFrontCounts.set(input.threadId, (this.pendingFrontCounts.get(input.threadId) ?? 0) + 1);
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
    void this.frontSerial.run(input.threadId, async () => {
      if (this.closing || this.currentFrontEpoch(input.threadId) !== turnEpoch) {
        const nextCount = (this.pendingFrontCounts.get(input.threadId) ?? 1) - 1;
        if (nextCount <= 0) this.pendingFrontCounts.delete(input.threadId);
        else this.pendingFrontCounts.set(input.threadId, nextCount);
        resolveSettled();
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
      const slot = await this.ensureFrontSlot(input);
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer);
        delete slot.idleTimer;
      }
      const taskId = `agy-front-${randomUUID()}`;
      const turn = {
        taskId,
        requestId: input.requestId,
        hasToolCalls: false,
        aborted: false,
        settled,
      };
      slot.activeTurn = turn;
      this.activeRequestIds.set(input.conversationId, input.requestId);

      const stepList: { id: string; name: string; state: ChatToolStep["state"] }[] = [];
      let finalSegmentText = "";
      let terminatedByTool = false;
      let receiptDelivered = false;
      let currentActivity: ChatActivity = "processing";
      let liveChain = Promise.resolve();

      const queueLive = (state: { typing: boolean; activity?: ChatActivity; tools?: ChatToolProgress }) => {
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
        const existing = stepList.find(item => item.id === id);
        if (existing) existing.state = state;
        else stepList.push({ id, name, state });
      };

      const upsertStep = (id: string, name: string, state: ChatToolStep["state"]) => {
        recordStep(id, name, state);
        publishLive(isDispatchTool(name) ? "dispatch" : "tool");
      };

      slot.bridge.drainCalls();
      slot.bridge.setHooks({
        onStep: ev => {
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

      try {
        const persisted = await this.host.getFrontSessionState(input.threadId);
        const canResume = persisted.model === input.modelId ? persisted.sessionId : undefined;
        const opened = await slot.acp.ensureOpen({
          env: this.host.env(),
          cwd: input.workspace,
          additionalDirectories: input.additionalDirectories,
          mcpServer: slot.bridge.mcpServer,
          ...(canResume ? { resumeSessionId: canResume } : {}),
          modelId: input.modelId,
          onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
        });
        const turnCount = opened.openMode === "created_fresh" ? 0 : (persisted.turnCount ?? 0);
        const preambleParts: string[] = [];
        if (turnCount === 0) {
          preambleParts.push(await this.host.frontSystemContract(input.botId));
          if (persisted.recentContext) {
            preambleParts.push(`近期对话背景（切换引擎/恢复会话参考，无需重复回答旧消息）：\n${persisted.recentContext}`);
          }
        }
        preambleParts.push(`当前 Bot 状态：\n${input.dynamicState}`);
        preambleParts.push(input.turnText);

        const promptParts: AgyPromptPart[] = [
          { type: "text", text: preambleParts.join("\n\n") },
          ...input.images.map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
        ];

        await slot.acp.prompt(promptParts, {
          onThought: () => {
            if (terminatedByTool || receiptDelivered) return;
            publishLive("thinking");
          },
          onToolUpdate: step => {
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
        });

        if (!this.closing && this.currentFrontEpoch(input.threadId) === turnEpoch) {
          await this.host.saveFrontSessionState(input.threadId, {
            sessionId: opened.sessionId,
            model: input.modelId,
            turnCount: turnCount + 1,
          });
        }

        await liveChain;
        const calls = slot.bridge.drainCalls();
        await this.host.commitFrontTurn(input.threadId, {
          botId: input.botId,
          requestId: input.requestId,
          userMessageIds: input.userMessageIds,
          finalText: terminatedByTool ? "" : finalSegmentText.trim(),
          calls,
          aborted: turn.aborted,
        });
      } catch (error) {
        if (error instanceof AgyRpcError && error.failureKind === "cancelled_by_host") {
          turn.aborted = true;
        }
        await liveChain;
        const calls = slot.bridge.drainCalls();
        await this.host.commitFrontTurn(input.threadId, {
          botId: input.botId,
          requestId: input.requestId,
          userMessageIds: input.userMessageIds,
          finalText: "",
          calls,
          aborted: turn.aborted,
          ...(turn.aborted ? {} : { error: errorMessage(error) }),
        });
      } finally {
        this.activeRequestIds.delete(input.conversationId);
        slot.bridge.setHooks({});
        if (slot.activeTurn === turn) delete slot.activeTurn;
        const nextCount = (this.pendingFrontCounts.get(input.threadId) ?? 1) - 1;
        if (nextCount <= 0) this.pendingFrontCounts.delete(input.threadId);
        else this.pendingFrontCounts.set(input.threadId, nextCount);
        resolveSettled();
        if (this.frontSlots.get(input.threadId) === slot) {
          if (!slot.acp.isHealthy() || this.closing || this.currentFrontEpoch(input.threadId) !== turnEpoch) {
            this.disposeFrontSlot(input.threadId, slot, this.closing || this.currentFrontEpoch(input.threadId) !== turnEpoch);
          } else if (nextCount <= 0 && slot.acp.processAgeMs() >= this.frontMaxProcessAgeMs()) {
            this.disposeFrontSlot(input.threadId, slot, true);
          } else {
            this.scheduleFrontIdle(slot);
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
  }): Promise<FrontSessionSlot> {
    const existing = this.frontSlots.get(input.threadId);
    if (existing) return existing;
    let slotRef: FrontSessionSlot | undefined;
    const bridge = await this.host.bridgeMcp.openSession({
      tools: () =>
        this.host.frontToolsFor(
          input.conversationId,
          () => slotRef?.activeTurn?.taskId ?? `agy-front-${randomUUID()}`,
        ),
    });
    const acp = new AgyAcpSession(async ({ name, rawInput, locations }) => {
      if (isDeepBotMcpTool(name, rawInput)) return true;
      const wctx = await this.host.workingContext(input.conversationId);
      if (WEB_READ_TOOLS.has(name)) return wctx.settings.permissions.browser;
      if (READ_ONLY_TOOLS.has(name)) {
        const paths = extractCandidatePaths(rawInput, locations);
        const dataDir = realpathSync(this.host.dataDir);
        const uploads = join(realpathSync(wctx.cwd), CHAT_FILE_FOLDER);
        // Recursive content search must not include the upload directory.
        if (name === "grep_search" && !paths.length) paths.push(wctx.cwd);
        const roots = [wctx.cwd, ...wctx.roots];
        for (const candidate of paths) {
          const path = await pathInRoots(candidate, wctx.cwd, roots);
          if (isChatFilePath(dataDir, path) || name === "grep_search" && within(path, uploads) && existsSync(uploads)) return false;
        }
        return true;
      }
      // Foreground never runs arbitrary shell commands or mutates files directly; long tasks use work_start(self).
      return false;
    });
    const slot: FrontSessionSlot = {
      threadId: input.threadId,
      botId: input.botId,
      conversationId: input.conversationId,
      acp,
      bridge,
    };
    slotRef = slot;
    this.frontSlots.set(input.threadId, slot);
    return slot;
  }

  // ==================== Background SelfWorker (Agy) ====================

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
        return record.ref;
      }
      record ??= {
        assignmentId: input.assignmentId,
        brief: input.brief,
        model: input.modelId,
        inputs: [],
        reports: [],
        toolLogs: [],
        cancelled: false,
        turnCount: 0,
      };
      this.records.put(record);
      const preliminaryId = input.reuseSessionId ?? `pending-${randomUUID()}`;
      const slot = await this.ensureWorkerSlot(input.assignmentId, `agy:${preliminaryId}`);
      let opened: AgyOpenResult;
      try {
        opened = await slot.acp.ensureOpen({
          env: this.host.env(),
          cwd: input.brief.cwd,
          additionalDirectories: input.extraDirectories,
          mcpServer: slot.bridge.mcpServer,
          ...(input.reuseSessionId ? { resumeSessionId: input.reuseSessionId } : {}),
          modelId: input.modelId,
          onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
        });
      } catch (error) {
        this.disposeWorkerSlot(input.assignmentId, slot, false);
        throw error;
      }
      const conversationId = `agy:${opened.sessionId}`;
      slot.conversationId = conversationId;
      record = this.records.get(input.assignmentId)!;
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
    const bridge = await this.host.bridgeMcp.openSession({
      tools: () =>
        this.host.workerToolsFor(
          slotRef?.conversationId ?? conversationId,
          () => slotRef?.activeTaskId ?? `agy-worker-${randomUUID()}`,
        ),
    });
    const acp = new AgyAcpSession(async ({ name, rawInput, locations }) => {
      if (isDeepBotMcpTool(name, rawInput)) return true;
      const cid = slotRef?.conversationId ?? conversationId;
      const wctx = await this.host.workingContext(cid);
      if (WEB_READ_TOOLS.has(name)) return wctx.settings.permissions.browser;
      if (WRITE_FILE_TOOLS.has(name)) {
        const paths = extractCandidatePaths(rawInput, locations);
        if (!paths.length) return false;
        const allowedCtx = { ...wctx, roots: [...wctx.roots, this.host.tmpFolder()] };
        for (const candidate of paths) {
          await allowedPath(allowedCtx, candidate);
        }
        return true;
      }
      if (WORKER_SAFE_BUILTIN_TOOLS.has(name)) return true;
      return false;
    });
    const slot: WorkerSessionSlot = {
      assignmentId,
      conversationId,
      acp,
      bridge,
      activeTaskId: `agy-worker-${randomUUID()}`,
      pumping: false,
    };
    slotRef = slot;
    this.workerSlots.set(assignmentId, slot);
    return slot;
  }

  private pumpWorker(assignmentId: string): void {
    if (this.closing) return;
    void (async () => {
      const initialRecord = this.records.get(assignmentId);
      if (!initialRecord?.sessionId || initialRecord.cancelled) return;
      const slot = await this.ensureWorkerSlot(assignmentId, `agy:${initialRecord.sessionId}`);
      if (slot.pumping) return;
      slot.pumping = true;
      try {
        while (!this.closing) {
          let record = this.records.get(assignmentId);
          if (!record || record.cancelled || !record.sessionId) break;
          const nextInput = record.inputs.find(item => item.state === "queued");
          if (!nextInput) break;
          nextInput.state = "running";
          nextInput.output = "";
          this.records.put(record);

          slot.activeTaskId = `agy-worker-${randomUUID()}`;
          slot.bridge.drainCalls();
          let terminatedForWait = false;
          let finalSegmentText = "";
          let roundIndex = record.turnCount + 1;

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

          slot.bridge.setHooks({
            onStep: ev => {
              if (ev.state === "running") {
                finalSegmentText = "";
                if (!["report_progress", "report_question", "pass_wait"].includes(ev.name)) {
                  void this.host.syncWorkerProgress(assignmentId, `第 ${roundIndex} 轮 · 正在执行 ${ev.name}`);
                }
              }
            },
            onTerminate: () => {
              terminatedForWait = true;
            },
          });

          try {
            const wctx = await this.host.workingContext(slot.conversationId).catch(() => undefined);
            const extraDirs = wctx ? [...new Set([...wctx.roots, this.host.tmpFolder()])] : [this.host.tmpFolder()];
            const opened = await slot.acp.ensureOpen({
              env: this.host.env(),
              cwd: record.brief.cwd,
              additionalDirectories: extraDirs,
              mcpServer: slot.bridge.mcpServer,
              resumeSessionId: record.sessionId,
              modelId: record.model,
              onAdvertisedModels: models => this.host.onAdvertisedModels?.(models),
            });
            record = this.records.get(assignmentId)!;
            record.sessionId = opened.sessionId;
            slot.conversationId = `agy:${opened.sessionId}`;
            if (record.ref) record.ref.conversationId = slot.conversationId;
            if (opened.openMode === "created_fresh") record.turnCount = 0;
            this.records.put(record);

            const promptBlocks: string[] = [];
            if (record.turnCount === 0) {
              promptBlocks.push(this.host.workerSystemContract(record.brief));
            }
            promptBlocks.push(nextInput.text);

            await slot.acp.prompt(
              [{ type: "text", text: promptBlocks.join("\n\n") }],
              {
                onThought: () => {
                  void this.host.syncWorkerProgress(assignmentId, `第 ${roundIndex} 轮 · 正在思考与整理下一步`);
                },
                onToolUpdate: step => {
                  if (step.state === "running") {
                    finalSegmentText = "";
                    void this.host.syncWorkerProgress(assignmentId, `第 ${roundIndex} 轮 · 正在执行 ${step.name}`);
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
            const savedInput = record.inputs.find(item => item.inputId === nextInput.inputId);
            if (savedInput) {
              savedInput.state = "done";
              savedInput.output = finalSegmentText.trim();
            }
            record.turnCount += 1;
            this.records.put(record);
            if (record.cancelled) break;

            const waiting = terminatedForWait || await this.host.isWorkerWaiting(assignmentId, record.brief.workId);
            if (waiting) continue;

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
              continue;
            }
            const evidence = await this.host.workerArtifacts(record.brief.workId);
            this.records.report(
              record,
              {
                kind: "ready",
                text,
                ...(evidence?.length ? { evidence } : {}),
              },
              `ready:${nextInput.inputId}`,
            );
          } catch (error) {
            const mcpCalls = slot.bridge.drainCalls();
            for (const call of mcpCalls) {
              recordToolLog(call.name, call.outputText, call.isError);
            }
            record = this.records.get(assignmentId);
            if (!record || record.cancelled || this.closing) break;
            const savedInput = record.inputs.find(item => item.inputId === nextInput.inputId);
            if (savedInput) savedInput.state = "done";
            this.records.report(
              record,
              {
                kind: "failed",
                text: `后台执行未完成：${errorMessage(error)}`,
              },
              `failed:${nextInput.inputId}`,
            );
            break;
          } finally {
            slot.bridge.setHooks({});
          }
        }
      } finally {
        slot.pumping = false;
        const latest = this.records.get(assignmentId);
        if (!latest || latest.cancelled || !slot.acp.isHealthy() || !latest.inputs.some(item => item.state === "queued")) {
          // Release idle or unhealthy worker process; sessionId stays persisted for reopen/reattach via session/load.
          this.disposeWorkerSlot(assignmentId, slot, !latest || latest.cancelled);
        }
      }
    })();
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
    for (const [assignmentId, slot] of [...this.workerSlots.entries()]) {
      this.disposeWorkerSlot(assignmentId, slot, true);
    }
    this.workerSlots.clear();
    this.activeRequestIds.clear();
  }
}
