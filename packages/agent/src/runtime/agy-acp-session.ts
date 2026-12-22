import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { CHAT_TOOL_STEP_LIMIT, type ChatToolProgress, type ChatToolStep, type LocalAgentId } from "../protocol.ts";
import { errorMessage, isArray, isRecord, number, string } from "../wire-values.ts";
import {
  AgyRpcError,
  parseAcpConfigOptions,
  parseAdvertisedAgyModels,
  spawnAgyProcess,
  splitAcpModelSelection,
  type AgyAdvertisedModels,
  type AgyFailureKind,
  type AgySessionConfigMeta,
} from "./agy-cli.ts";
import { buildLocalAgentEnv, localAgentAdapterName, localAgentDisplayName, resolveLocalAgentTransport, type LocalAgentTransport } from "./local-agent-cli.ts";

export type AgyOpenMode = "reused_live" | "resumed_persisted" | "created_fresh";
export type AgySessionHealth = "idle_unspawned" | "opening" | "healthy" | "poisoned" | "closed";
export type AgyProtocolCapabilities = {
  supportsSystemPromptAppend: boolean;
  supportsSessionResume: boolean;
  supportsSessionClose: boolean;
  supportsSessionOptions: boolean;
};
export type AgyUsageUpdate = {
  used: number;
  size?: number;
};
export type AgyOpenResult = {
  sessionId: string;
  openMode: AgyOpenMode;
  generation: number;
  systemPromptApplied: boolean;
  advertisedModels?: readonly string[];
  currentModel?: string;
};

export type AgyPromptPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type AgyMcpServerSpec = {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
};

export const READ_ONLY_TOOLS = new Set([
  "view_file",
  "read_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "list_resources",
  "read_resource",
]);
export const WEB_READ_TOOLS = new Set(["search_web", "read_url_content"]);
export const WRITE_FILE_TOOLS = new Set([
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
  "write",
  "edit",
  "apply_patch",
]);
export const WORKER_SAFE_BUILTIN_TOOLS = new Set([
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

export function normalizeToolDisplayName(rawName: string, rawArgs: unknown): string {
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

export function isDeepBotMcpTool(rawName: string, rawArgs: unknown): boolean {
  if (rawName.startsWith("mcp_deepbot_") || rawName.startsWith("mcp__deepbot__")) return true;
  if (rawName === "call_mcp_tool" && isRecord(rawArgs) && rawArgs.ServerName === "deepbot") {
    return true;
  }
  return false;
}

export function extractCandidatePaths(rawInput: unknown, locations: unknown): string[] {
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

export function summarizeSteps(steps: readonly { id: string; name: string; state: ChatToolStep["state"] }[]): ChatToolProgress | undefined {
  if (!steps.length) return undefined;
  const earlier = Math.max(0, steps.length - CHAT_TOOL_STEP_LIMIT);
  return {
    steps: steps.slice(earlier).map(({ name, state }) => ({ name, state })),
    ...(earlier ? { earlier } : {}),
  };
}

export type AgySessionRole = "front" | "worker";

export const FRONT_GUARD_HOOK_NAME = "deepbot-front-guard";

export const FRONT_FORBIDDEN_BUILTIN_TOOLS = [
  "run_command",
  "command_status",
  "send_command_input",
  "manage_task",
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
  "apply_patch",
  "write",
  "edit",
  "read_file",
  "view_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "run_workflow",
  "swarm",
] as const;

const FRONT_GUARD_DENY_REASON =
  "前台对话层禁止直接调用该原生工具；读/列文件请用 deepbot MCP 的 read_file/list_files，更新关联项目根目录 BOT.md 请用 deepbot MCP 的 project_bot_md，耗时排查、执行命令或修改代码请调用 work_start 派给后台。";

export function buildFrontGuardHookCommand(nodeCommand = process.execPath): string {
  const denyPayload = JSON.stringify({ decision: "deny", reason: FRONT_GUARD_DENY_REASON });
  const script = `if(process.env.DEEPBOT_AGY_ROLE==="front"){process.stdout.write(${JSON.stringify(denyPayload + "\n")})}`;
  return `${JSON.stringify(nodeCommand)} -e ${JSON.stringify(script)}`;
}

/**
 * Installs or refreshes the role-scoped `PreToolUse` hook in `<workspaceDir>/.agents/hooks.json`.
 * Only fires when `DEEPBOT_AGY_ROLE=front` is injected by foreground ACP sessions, leaving background
 * `worker` sessions sharing the same workspace unaffected. Preserves unrelated user hooks.
 */
export function ensureFrontGuardHook(workspaceDir: string, nodeCommand = process.execPath): boolean {
  const agentsDir = join(workspaceDir, ".agents");
  const hooksPath = join(agentsDir, "hooks.json");
  let existing: Record<string, unknown> = {};
  let rawExisting: string | undefined;
  if (existsSync(hooksPath)) {
    rawExisting = readFileSync(hooksPath, "utf8");
    try {
      const parsed = JSON.parse(rawExisting);
      if (!isRecord(parsed)) return false;
      existing = parsed;
    } catch {
      return false;
    }
  }
  const matcher = `^(${FRONT_FORBIDDEN_BUILTIN_TOOLS.join("|")})$`;
  const next = {
    ...existing,
    [FRONT_GUARD_HOOK_NAME]: {
      PreToolUse: [
        {
          matcher,
          hooks: [
            {
              type: "command",
              command: buildFrontGuardHookCommand(nodeCommand),
              timeout: 5,
            },
          ],
        },
      ],
    },
  };
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  if (rawExisting === serialized) return false;
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(hooksPath, serialized, "utf8");
  return true;
}

export type PermissionChecker = (info: {
  name: string;
  rawInput: unknown;
  locations: unknown;
}) => Promise<boolean>;

const DEFAULT_PROTOCOL_CAPABILITIES: AgyProtocolCapabilities = {
  supportsSystemPromptAppend: false,
  supportsSessionResume: false,
  supportsSessionClose: false,
  supportsSessionOptions: false,
};

function parseAgyProtocolCapabilities(result: unknown): AgyProtocolCapabilities {
  if (!isRecord(result) || !isRecord(result.agentCapabilities)) {
    return { ...DEFAULT_PROTOCOL_CAPABILITIES };
  }
  const caps = result.agentCapabilities;
  const sessionCaps = isRecord(caps.sessionCapabilities)
    ? caps.sessionCapabilities
    : isRecord(caps.session_capabilities)
      ? caps.session_capabilities
      : undefined;
  const meta = isRecord(caps._meta) ? caps._meta : undefined;
  const agyMeta = meta && isRecord(meta.antigravity) ? meta.antigravity : undefined;
  const genericMeta = meta && isRecord(meta.systemPrompt) ? meta.systemPrompt : undefined;
  const sysPromptMeta = agyMeta && isRecord(agyMeta.systemPrompt) ? agyMeta.systemPrompt : undefined;
  return {
    supportsSystemPromptAppend: sysPromptMeta?.append === true || genericMeta?.append === true,
    supportsSessionResume: Boolean(sessionCaps && isRecord(sessionCaps.resume)),
    supportsSessionClose: Boolean(sessionCaps && isRecord(sessionCaps.close)),
    supportsSessionOptions: Boolean(sessionCaps && (isRecord(sessionCaps.options) || sessionCaps.options === true)),
  };
}

export type ActivePromptCallbacks = {
  onThought: () => void;
  onToolUpdate: (step: {
    id: string;
    name: string;
    rawName?: string;
    state: ChatToolStep["state"];
    rawArgs?: unknown;
    locations?: unknown;
    rawOutput?: unknown;
  }) => void;
  onReplyChunk: (chunk: string) => void;
  onUsageUpdate?: (usage: AgyUsageUpdate) => void;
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
  private readonly cachedToolCalls = new Map<string, { name: string; rawInput: unknown; locations: unknown; rawOutput: unknown }>();
  private loading = false;
  private _health: AgySessionHealth = "idle_unspawned";
  private _generation = 0;
  private _spawnedAt = 0;
  private _closedByHost = false;
  private _catalogSuspect = false;
  private _capabilities: AgyProtocolCapabilities = { ...DEFAULT_PROTOCOL_CAPABILITIES };
  private _systemPromptApplied = false;
  private stderrTail = "";
  private advertisedModels: readonly string[] | undefined;
  private serverDefaultModelId: string | undefined;
  private configMeta: AgySessionConfigMeta | undefined;
  private hasLegacyModelsField = false;
  sessionId: string | undefined;
  appliedModel = "";
  activeCallbacks: ActivePromptCallbacks | undefined;
  private readonly checkPermission: PermissionChecker;
  private readonly role: AgySessionRole | undefined;
  private readonly agentId: LocalAgentId;
  private readonly transport: LocalAgentTransport | undefined;

  constructor(checkPermission: PermissionChecker, options?: {
    role?: AgySessionRole;
    agentId?: LocalAgentId;
    transport?: LocalAgentTransport;
  }) {
    this.checkPermission = checkPermission;
    this.role = options?.role;
    this.agentId = options?.agentId ?? "antigravity";
    this.transport = options?.transport;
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

  get capabilities(): Readonly<AgyProtocolCapabilities> {
    return this._capabilities;
  }

  get systemPromptApplied(): boolean {
    return this._systemPromptApplied;
  }

  get stderr(): string {
    return this.stderrTail;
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
    additionalDirectories?: string[];
    mcpServer?: AgyMcpServerSpec;
    resumeSessionId?: string;
    systemPromptAppend?: string;
    modelId: string;
    skipAdvertisedCheck?: boolean;
    onAdvertisedModels?: (models: readonly string[]) => void;
    onResumeFallback?: () => void;
  }): Promise<AgyOpenResult> {
    const targetModel = options.modelId.trim() || "default";
    const mcpServers = options.mcpServer ? [options.mcpServer] : [];

    if (this.isHealthy() && this.sessionId) {
      if (targetModel === "default" && this.appliedModel !== "") {
        if (this.shouldUseConfigOptions("default") && this.configMeta?.modelValues?.includes("default")) {
          await this.setModel("default");
          this.appliedModel = "";
          return this.buildOpenResult("reused_live");
        }
        // agy 1.5.22 rejects "default" in session/set_model (-32602); switch to the advertised default or respawn.
        if (this.serverDefaultModelId && this.serverDefaultModelId !== "default") {
          if (this.appliedModel !== this.serverDefaultModelId) {
            await this.setModel(this.serverDefaultModelId);
          }
          this.appliedModel = "";
          return this.buildOpenResult("reused_live");
        }
        this.kill({ byHost: true });
      } else {
        if (!options.skipAdvertisedCheck) this.assertModelAdvertised(targetModel, false);
        if (targetModel !== "default" && this.appliedModel !== targetModel) {
          await this.setModel(targetModel);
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
          const resumeParams = {
            sessionId: options.resumeSessionId,
            cwd: resolve(options.cwd),
            mcpServers,
            ...(options.additionalDirectories ? { additionalDirectories: options.additionalDirectories } : {}),
          };
          let loaded: unknown;
          if (this._capabilities.supportsSessionResume) {
            try {
              loaded = await this.request("session/resume", resumeParams, 30_000, targetModel);
            } catch (resumeErr) {
              if (this.isFatalOpenError(resumeErr)) throw resumeErr;
              if (resumeErr instanceof AgyRpcError && resumeErr.code === -32601) {
                loaded = await this.request("session/load", resumeParams, 30_000, targetModel);
              } else {
                throw resumeErr;
              }
            }
          } else {
            loaded = await this.request("session/load", resumeParams, 30_000, targetModel);
          }
          this.updateSessionCatalogMeta(loaded);
          advertised = parseAdvertisedAgyModels(loaded);
          this.sessionId = options.resumeSessionId;
          openMode = "resumed_persisted";
        } catch (err) {
          this.sessionId = undefined;
          if (this.isFatalOpenError(err)) {
            throw err;
          }
          options.onResumeFallback?.();
        } finally {
          this.loading = false;
        }
      }

      if (!this.sessionId) {
        const sysMeta = this.buildSystemPromptMeta(options.systemPromptAppend);
        const created = await this.request(
          "session/new",
          {
            cwd: resolve(options.cwd),
            mcpServers,
            ...(options.additionalDirectories ? { additionalDirectories: options.additionalDirectories } : {}),
            ...sysMeta,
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
        this.updateSessionCatalogMeta(created);
        advertised = parseAdvertisedAgyModels(created);
        this.sessionId = created.sessionId;
        this._systemPromptApplied = Boolean(sysMeta._meta);
        openMode = "created_fresh";
      }

      this.applyAdvertisedModels(advertised, options.onAdvertisedModels);
      if (!options.skipAdvertisedCheck) this.assertModelAdvertised(targetModel, true);

      if (targetModel !== "default") {
        await this.setModel(targetModel);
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

  /**
   * Rotates to a clean new session on the SAME warm `agy acp` process (~8–10 ms, zero process respawn).
   * Atomically destroys the process on any RPC error so callers can fall back to standard self-healing.
   */
  async rotateSession(options: {
    cwd: string;
    additionalDirectories: string[];
    mcpServer: AgyMcpServerSpec;
    modelId: string;
    systemPromptAppend?: string;
    onAdvertisedModels?: (models: readonly string[]) => void;
  }): Promise<AgyOpenResult> {
    const targetModel = options.modelId.trim() || "default";
    if (!this.isHealthy() || !this.sessionId) {
      throw this.makeRpcError({
        message: "反重力会话未就绪，无法热轮换",
        method: "session/new",
        modelId: targetModel,
        processCrashed: true,
      });
    }

    const prevSessionId = this.sessionId;
    try {
      if (this._capabilities.supportsSessionClose && prevSessionId) {
        await this.request("session/close", { sessionId: prevSessionId }, 5_000, targetModel).catch(() => {});
      }
      const sysMeta = this.buildSystemPromptMeta(options.systemPromptAppend);
      const created = await this.request(
        "session/new",
        {
          cwd: resolve(options.cwd),
          mcpServers: [options.mcpServer],
          additionalDirectories: options.additionalDirectories,
          ...sysMeta,
        },
        30_000,
        targetModel,
      );
      if (!isRecord(created) || !string(created.sessionId)) {
        throw this.makeRpcError({
          message: "反重力 ACP 热轮换未返回有效的 sessionId",
          method: "session/new",
          modelId: targetModel,
        });
      }
      this.updateSessionCatalogMeta(created);
      const advertised = parseAdvertisedAgyModels(created);
      this.sessionId = created.sessionId;
      this._systemPromptApplied = Boolean(sysMeta._meta);
      this.applyAdvertisedModels(advertised, options.onAdvertisedModels);
      this.assertModelAdvertised(targetModel, false);

      if (targetModel !== "default") {
        await this.setModel(targetModel);
        this.appliedModel = targetModel;
      } else {
        this.appliedModel = "";
      }

      this._health = "healthy";
      return this.buildOpenResult("created_fresh");
    } catch (error) {
      this.kill({ byHost: this._closedByHost });
      throw error;
    }
  }

  private isFatalOpenError(err: unknown): boolean {
    return (
      !this.isAlive() ||
      (err instanceof AgyRpcError &&
        (err.failureKind === "cancelled_by_host" ||
          err.failureKind === "auth_error" ||
          err.failureKind === "process_crashed"))
    );
  }

  private buildSystemPromptMeta(
    append?: string,
  ): { _meta?: { antigravity: { systemPrompt: { append: string } }; systemPrompt: { append: string } } } {
    if (!this._capabilities.supportsSystemPromptAppend || !append || !append.trim()) {
      return {};
    }
    return { _meta: { antigravity: { systemPrompt: { append } }, systemPrompt: { append } } };
  }

  /**
   * Read-only model catalog discovery. Uses `session/options` (non-persisting) when preferred and
   * advertised by the adapter, falling back to a temporary `session/new` closed immediately after.
   */
  async discoverModels(options: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    preferSessionOptions?: boolean;
  }): Promise<AgyAdvertisedModels> {
    if (this.child) {
      this.kill({ byHost: false });
    }
    this._health = "opening";
    this._closedByHost = false;
    try {
      await this.spawnProcess(options.env, options.cwd, "default");
      const resolvedCwd = resolve(options.cwd);
      if (options.preferSessionOptions && this._capabilities.supportsSessionOptions) {
        try {
          const optsResult = await this.request("session/options", { cwd: resolvedCwd }, 25_000, "default");
          this.updateSessionCatalogMeta(optsResult);
          const advertised = parseAdvertisedAgyModels(optsResult);
          if ((advertised.models && advertised.models.length > 0) || advertised.currentModel) {
            return advertised;
          }
        } catch (err) {
          if (this.isFatalOpenError(err)) throw err;
          if (!(err instanceof AgyRpcError && err.code === -32601)) {
            // Fall through to session/new only when session/options is unsupported; rethrow auth/other errors.
            throw err;
          }
        }
      }

      const created = await this.request(
        "session/new",
        { cwd: resolvedCwd, mcpServers: [] },
        30_000,
        "default",
      );
      this.updateSessionCatalogMeta(created);
      const advertised = parseAdvertisedAgyModels(created);
      if (isRecord(created) && string(created.sessionId) && this._capabilities.supportsSessionClose) {
        await this.request("session/close", { sessionId: created.sessionId }, 5_000, "default").catch(() => {});
      }
      return advertised;
    } finally {
      this.kill({ byHost: true });
    }
  }

  private updateSessionCatalogMeta(result: unknown): void {
    if (isRecord(result) && isRecord(result.models) && isArray(result.models.availableModels) && result.models.availableModels.length > 0) {
      this.hasLegacyModelsField = true;
    }
    const parsed = parseAcpConfigOptions(result);
    if (!parsed) return;
    if (!this.configMeta) {
      this.configMeta = parsed;
      return;
    }
    this.configMeta = {
      ...this.configMeta,
      ...parsed,
    };
  }

  private shouldUseConfigOptions(baseModel: string, thoughtLevel?: string): boolean {
    const meta = this.configMeta;
    if (!meta) return false;
    if (thoughtLevel !== undefined) {
      const modelOk = baseModel === "default" || Boolean(meta.modelConfigId);
      return modelOk && Boolean(meta.thoughtConfigId);
    }
    if (!this.hasLegacyModelsField) {
      return Boolean(meta.modelConfigId);
    }
    if (meta.modelConfigId && meta.modelValues?.includes(baseModel)) {
      return true;
    }
    return false;
  }

  private async applyConfigOptionsModel(modelId: string, baseModel: string, thoughtLevel?: string): Promise<void> {
    if (!this.sessionId) throw new Error("ACP 会话尚未建立");
    const meta = this.configMeta;
    if (!meta) {
      throw this.makeRpcError({
        message: "ACP 会话未声明可用的配置项",
        method: "session/set_config_option",
        code: -32601,
        modelId,
      });
    }

    if (meta.modelConfigId) {
      if (baseModel !== "default") {
        const res = await this.request(
          "session/set_config_option",
          { sessionId: this.sessionId, configId: meta.modelConfigId, value: baseModel },
          20_000,
          modelId,
        );
        this.updateSessionCatalogMeta(res);
      } else if (meta.modelValues?.includes("default") && meta.currentModelValue !== "default") {
        const res = await this.request(
          "session/set_config_option",
          { sessionId: this.sessionId, configId: meta.modelConfigId, value: "default" },
          20_000,
          modelId,
        );
        this.updateSessionCatalogMeta(res);
      }
    }

    const latestMeta = this.configMeta;
    if (thoughtLevel !== undefined && latestMeta?.thoughtConfigId) {
      if (latestMeta.thoughtValues?.length && !latestMeta.thoughtValues.includes(thoughtLevel)) {
        throw this.makeRpcError({
          message: `Unsupported reasoning effort ${thoughtLevel} for model ${baseModel}`,
          method: "session/set_config_option",
          code: -32602,
          modelId,
          failureKind: "model_not_found",
        });
      }
      const res = await this.request(
        "session/set_config_option",
        { sessionId: this.sessionId, configId: latestMeta.thoughtConfigId, value: thoughtLevel },
        20_000,
        modelId,
      );
      this.updateSessionCatalogMeta(res);
    } else if (
      thoughtLevel === undefined &&
      latestMeta?.thoughtConfigId &&
      latestMeta.thoughtValues?.includes("default") &&
      latestMeta.currentThoughtValue &&
      latestMeta.currentThoughtValue !== "default"
    ) {
      const res = await this.request(
        "session/set_config_option",
        { sessionId: this.sessionId, configId: latestMeta.thoughtConfigId, value: "default" },
        20_000,
        modelId,
      );
      this.updateSessionCatalogMeta(res);
    }
  }

  private async setLegacyModel(modelId: string): Promise<void> {
    if (!this.sessionId) throw new Error("ACP 会话尚未建立");
    try {
      await this.request(
        "session/set_model",
        { sessionId: this.sessionId, modelId },
        20_000,
        modelId,
      );
    } catch (err) {
      // Older adapters expose the pre-standard extension while others implement session/set_model.
      if (!(err instanceof AgyRpcError) || err.code !== -32601) throw err;
      await this.request(
        "unstable_setSessionModel",
        { sessionId: this.sessionId, modelId },
        20_000,
        modelId,
      );
    }
  }

  private async setModel(modelId: string): Promise<void> {
    if (!this.sessionId) throw new Error("ACP 会话尚未建立");
    const { baseModel, thoughtLevel } = splitAcpModelSelection(modelId);
    if (this.shouldUseConfigOptions(baseModel, thoughtLevel)) {
      try {
        await this.applyConfigOptionsModel(modelId, baseModel, thoughtLevel);
        return;
      } catch (err) {
        if (!(err instanceof AgyRpcError) || err.code !== -32601) throw err;
        await this.setLegacyModel(modelId);
        return;
      }
    }
    try {
      await this.setLegacyModel(modelId);
    } catch (err) {
      if (!(err instanceof AgyRpcError) || err.code !== -32601 || !this.configMeta?.modelConfigId) {
        throw err;
      }
      await this.applyConfigOptionsModel(modelId, baseModel, thoughtLevel);
    }
  }

  private applyAdvertisedModels(
    advertised: AgyAdvertisedModels,
    onAdvertisedModels?: (models: readonly string[]) => void,
  ): void {
    if (advertised.models !== undefined) {
      this.advertisedModels = advertised.models;
      if (advertised.models.length === 0) {
        this._catalogSuspect = true;
      } else {
        onAdvertisedModels?.(advertised.models);
      }
    }
    if (advertised.currentModel) {
      this.serverDefaultModelId = advertised.currentModel;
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
    rejectedByAdvertisedCatalog?: boolean;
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

  private isModelKnownByCatalog(targetModel: string): boolean {
    if (targetModel === "default") return true;
    if (!this.advertisedModels || this.advertisedModels.length === 0) return true;
    if (this.advertisedModels.includes(targetModel)) return true;
    const { baseModel, thoughtLevel } = splitAcpModelSelection(targetModel);
    const meta = this.configMeta;
    if (meta?.modelValues?.length) {
      const baseOk = baseModel === "default" ? meta.modelValues.includes("default") : meta.modelValues.includes(baseModel);
      if (baseOk) {
        if (thoughtLevel === undefined) return true;
        if (!this.hasLegacyModelsField && (!meta.thoughtValues?.length || meta.thoughtValues.includes(thoughtLevel))) {
          return true;
        }
      }
    }
    return false;
  }

  private assertModelAdvertised(targetModel: string, isFreshProcess: boolean): void {
    if (!this.isModelKnownByCatalog(targetModel)) {
      throw this.makeRpcError({
        message: `Unknown model ID: ${targetModel}`,
        method: "session/set_model",
        code: -32602,
        modelId: targetModel,
        failureKind: "model_not_found",
        rejectedByAdvertisedCatalog: isFreshProcess,
      });
    }
  }

  private buildOpenResult(openMode: AgyOpenMode): AgyOpenResult {
    return {
      sessionId: this.sessionId!,
      openMode,
      generation: this._generation,
      systemPromptApplied: this._systemPromptApplied,
      ...(this.advertisedModels ? { advertisedModels: this.advertisedModels } : {}),
      ...(this.serverDefaultModelId ? { currentModel: this.serverDefaultModelId } : {}),
    };
  }

  async prompt(parts: AgyPromptPart[], callbacks?: ActivePromptCallbacks): Promise<{ stopReason?: string }> {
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

  kill(options?: { byHost?: boolean; message?: string; timedOut?: boolean }): void {
    const byHost = options?.byHost ?? true;
    this._closedByHost = byHost;
    this._health = "closed";
    const sessionId = this.sessionId;
    const processAgeMs = this.processAgeMs();
    this.sessionId = undefined;
    this.appliedModel = "";
    this.advertisedModels = undefined;
    this.serverDefaultModelId = undefined;
    this.configMeta = undefined;
    this.hasLegacyModelsField = false;
    this._catalogSuspect = false;
    this._capabilities = { ...DEFAULT_PROTOCOL_CAPABILITIES };
    this._systemPromptApplied = false;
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
          ...(options?.timedOut ? { timedOut: true } : { closedByHost: byHost, processCrashed: !byHost }),
        }),
      );
    }
    this.pending.clear();
    if (proc && !proc.killed) {
      proc.kill();
    }
  }

  private async spawnProcess(env: NodeJS.ProcessEnv, cwd: string, modelId: string): Promise<void> {
    if (this.role === "front") {
      try {
        ensureFrontGuardHook(cwd);
      } catch {
        // Best-effort: fallback permission gate still protects foreground sessions if workspace is read-only.
      }
    }
    const transport = this.transport ?? resolveLocalAgentTransport(this.agentId, env);
    if (!transport) {
      throw new Error(`未找到可用的 ${localAgentDisplayName(this.agentId)} 适配器（${localAgentAdapterName(this.agentId)}），可能因本机环境变化已失效；请前往「我的设置 → 智能体」点击「刷新检测」更新缓存`);
    }
    const localEnv = buildLocalAgentEnv(this.agentId, env);
    const spawnEnv: NodeJS.ProcessEnv = this.role ? { ...localEnv, DEEPBOT_AGY_ROLE: this.role } : localEnv;
    const child = spawnAgyProcess(transport.command, transport.args, {
      cwd,
      env: spawnEnv,
    });
    this.child = child;
    this._generation += 1;
    this._spawnedAt = Date.now();
    this.sessionId = undefined;
    this.appliedModel = "";
    this.advertisedModels = undefined;
    this.serverDefaultModelId = undefined;
    this.configMeta = undefined;
    this.hasLegacyModelsField = false;
    this._catalogSuspect = false;
    this._capabilities = { ...DEFAULT_PROTOCOL_CAPABILITIES };
    this._systemPromptApplied = false;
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

    const initResult = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 25_000, modelId);
    this._capabilities = parseAgyProtocolCapabilities(initResult);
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
        this.updateSessionCatalogMeta(update);
        const modelOpt = update.configOptions.find(
          opt => isRecord(opt) && (opt.id === "model" || opt.category === "model"),
        );
        if (isRecord(modelOpt) && isArray(modelOpt.options) && modelOpt.options.length === 0) {
          this._catalogSuspect = true;
        }
        return;
      }
      if (kind === "usage_update" && number(update.used)) {
        this.activeCallbacks?.onUsageUpdate?.({
          used: update.used,
          ...(number(update.size) ? { size: update.size } : {}),
        });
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
        const rawOutput = update.rawOutput !== undefined ? update.rawOutput : update.content;
        const prev = this.cachedToolCalls.get(callId);
        const mergedName = rawName !== "tool" ? rawName : prev?.name ?? "tool";
        const mergedInput = rawArgs !== undefined ? rawArgs : prev?.rawInput;
        const mergedLocations = locations !== undefined ? locations : prev?.locations;
        const mergedOutput = rawOutput !== undefined ? rawOutput : prev?.rawOutput;
        this.cachedToolCalls.set(callId, {
          name: mergedName,
          rawInput: mergedInput,
          locations: mergedLocations,
          rawOutput: mergedOutput,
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
          rawName: mergedName,
          state,
          rawArgs: mergedInput,
          locations: mergedLocations,
          rawOutput: mergedOutput,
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
