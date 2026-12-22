import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { findAgentCommand } from "../connectors/herdr-agents.ts";
import { errorMessage, isArray, isRecord, string } from "../wire-values.ts";
import { hasExplicitProxyEnv, mergeNoProxy } from "./system-proxy.ts";

const ENV_KEYS = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TERM",
  "TMPDIR", "TMP", "TEMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NODE_USE_ENV_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  // Local subscription CLIs may use either their on-disk login or these
  // standard environment overrides. Keep them inside the child process only.
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_EXECUTABLE",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CODEX_HOME", "CODEX_PATH", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "SystemRoot", "ComSpec", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "DEEPBOT_AGY_MOCK_STATE", "DEEPBOT_AGY_MOCK_AUTH", "DEEPBOT_AGY_MOCK_MODELS",
  "DEEPBOT_AGY_ROLE",
];

export function buildAgyEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ENV_KEYS) {
    const value = source[key];
    if (typeof value === "string") out[key] = value;
  }
  if (hasExplicitProxyEnv(out)) {
    const mergedNoProxy = mergeNoProxy(out.NO_PROXY, out.no_proxy);
    out.NO_PROXY = mergedNoProxy;
    out.no_proxy = mergedNoProxy;
    if (!out.NODE_USE_ENV_PROXY?.trim()) {
      out.NODE_USE_ENV_PROXY = "1";
    }
  }
  return out;
}

export function resolveAgyCommand(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DEEPBOT_AGY_COMMAND?.trim();
  const resolved = explicit ? findAgentCommand(explicit, { env }) : findAgentCommand("agy", { env });
  if (!resolved) {
    throw new Error(explicit ? `未找到指定的反重力 CLI：${explicit}，请前往「我的设置 → 智能体」点击「刷新检测」更新缓存` : "本机未安装反重力 CLI（agy），请先安装并在终端完成登录，然后点击「刷新检测」");
  }
  return resolved;
}

export function spawnAgyProcess(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv },
): ChildProcessWithoutNullStreams {
  return spawn(command, args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: buildAgyEnv(options.env),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

export type AgyFailureKind =
  | "cancelled_by_host"
  | "model_not_found"
  | "session_not_found"
  | "auth_error"
  | "process_crashed"
  | "rpc_timeout"
  | "unknown";

export type AgySessionConfigMeta = {
  modelConfigId?: string;
  modelValues?: readonly string[];
  currentModelValue?: string;
  thoughtConfigId?: string;
  thoughtValues?: readonly string[];
  currentThoughtValue?: string;
};

export type AgyAdvertisedModels = {
  /** Concrete model IDs advertised by `session/new`, `session/load`, or `session/options`. Undefined when absent. */
  models?: readonly string[];
  /** Server's default/current concrete model ID. */
  currentModel?: string;
};

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@[\]-]{0,127}$/;
const THOUGHT_LEVEL_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function splitAcpModelSelection(modelId: string): { baseModel: string; thoughtLevel?: string } {
  const trimmed = modelId.trim();
  if (!trimmed || trimmed === "default") return { baseModel: "default" };
  const match = /^(.+)\[([A-Za-z0-9_-]+)\]$/.exec(trimmed);
  if (match && match[1] && match[2]) {
    return { baseModel: match[1], thoughtLevel: match[2] };
  }
  return { baseModel: trimmed };
}

function extractConfigOptionValues(rawOptions: unknown): string[] {
  if (!isArray(rawOptions)) return [];
  const out: string[] = [];
  const push = (val: unknown) => {
    if (!string(val)) return;
    const trimmed = val.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  for (const item of rawOptions) {
    if (!isRecord(item)) continue;
    if (string(item.value)) {
      push(item.value);
    } else if (isArray(item.options)) {
      for (const nested of item.options) {
        if (isRecord(nested) && string(nested.value)) push(nested.value);
      }
    }
  }
  return out;
}

/** Extracts ACP v1 `configOptions` metadata for model and thought_level selects. */
export function parseAcpConfigOptions(result: unknown): AgySessionConfigMeta | undefined {
  const rawList = isArray(result)
    ? result
    : isRecord(result) && isArray(result.configOptions)
      ? result.configOptions
      : undefined;
  if (!rawList) return undefined;

  let modelConfigId: string | undefined;
  let modelValues: string[] | undefined;
  let currentModelValue: string | undefined;
  let thoughtConfigId: string | undefined;
  let thoughtValues: string[] | undefined;
  let currentThoughtValue: string | undefined;

  for (const entry of rawList) {
    if (!isRecord(entry)) continue;
    const id = string(entry.id) ? entry.id.trim() : "";
    const category = string(entry.category) ? entry.category.trim() : "";
    const current = string(entry.currentValue) && entry.currentValue.trim() ? entry.currentValue.trim() : undefined;

    if (!modelConfigId && (category === "model" || id === "model")) {
      modelConfigId = id || "model";
      modelValues = extractConfigOptionValues(entry.options).filter(
        (v) => v === "default" || MODEL_ID_RE.test(v),
      );
      if (current && (current === "default" || MODEL_ID_RE.test(current))) {
        currentModelValue = current;
      }
      continue;
    }

    if (
      !thoughtConfigId &&
      (category === "thought_level" || id === "effort" || id === "reasoning_effort" || id === "thought_level")
    ) {
      thoughtConfigId = id || "effort";
      thoughtValues = extractConfigOptionValues(entry.options).filter((v) => THOUGHT_LEVEL_RE.test(v));
      if (current && THOUGHT_LEVEL_RE.test(current)) {
        currentThoughtValue = current;
      }
    }
  }

  if (!modelConfigId && !thoughtConfigId) return undefined;
  return {
    ...(modelConfigId ? { modelConfigId } : {}),
    ...(modelValues ? { modelValues } : {}),
    ...(currentModelValue ? { currentModelValue } : {}),
    ...(thoughtConfigId ? { thoughtConfigId } : {}),
    ...(thoughtValues ? { thoughtValues } : {}),
    ...(currentThoughtValue ? { currentThoughtValue } : {}),
  };
}

export function classifyAgyFailureKind(input: {
  message: string;
  method?: string;
  code?: number;
  closedByHost?: boolean;
  timedOut?: boolean;
  processCrashed?: boolean;
}): AgyFailureKind {
  if (input.closedByHost) return "cancelled_by_host";
  const msg = input.message || "";
  if (
    /unknown model(?:\s+(?:key|id))?\b/i.test(msg) ||
    /model not found/i.test(msg) ||
    /failed to construct executor/i.test(msg) ||
    /failed to resolve cascade config/i.test(msg) ||
    ((input.method === "session/set_model" || input.method === "session/set_config_option" || /\bmodel\b/i.test(msg)) &&
      /invalid model|unsupported model|model\b.*\bunavailable|unknown config option|unsupported reasoning effort|invalid option/i.test(msg)) ||
    ((input.method === "session/set_model" || input.method === "session/set_config_option") && input.code === -32602)
  ) {
    return "model_not_found";
  }
  if (/unauthenticated|not logged in|authentication|login|oauth|\b401\b/i.test(msg)) {
    return "auth_error";
  }
  if (
    (input.method === "session/load" || input.method === "session/resume") &&
    (input.code === -32002 || /session not found|conversation\b.*\bnot found|unknown session/i.test(msg))
  ) {
    return "session_not_found";
  }
  if (input.timedOut || /请求超时|连接超时|\btimed?\s*out\b/i.test(msg)) {
    return "rpc_timeout";
  }
  if (input.processCrashed || /epipe|broken pipe|进程已退出|进程提前退出|进程未运行/i.test(msg)) {
    return "process_crashed";
  }
  return "unknown";
}

export class AgyRpcError extends Error {
  readonly method: string;
  readonly code?: number;
  readonly data?: unknown;
  readonly stderrTail: string;
  readonly generation: number;
  readonly processAgeMs: number;
  readonly modelId: string;
  readonly sessionId?: string;
  readonly failureKind: AgyFailureKind;
  readonly rejectedByAdvertisedCatalog: boolean;

  constructor(params: {
    message: string;
    method: string;
    code?: number;
    data?: unknown;
    stderrTail?: string;
    generation?: number;
    processAgeMs?: number;
    modelId?: string;
    sessionId?: string;
    failureKind?: AgyFailureKind;
    closedByHost?: boolean;
    timedOut?: boolean;
    processCrashed?: boolean;
    rejectedByAdvertisedCatalog?: boolean;
  }) {
    super(params.message);
    this.name = "AgyRpcError";
    this.method = params.method;
    if (params.code !== undefined) this.code = params.code;
    if (params.data !== undefined) this.data = params.data;
    this.stderrTail = params.stderrTail ?? "";
    this.generation = params.generation ?? 0;
    this.processAgeMs = params.processAgeMs ?? 0;
    this.modelId = params.modelId ?? "";
    if (params.sessionId !== undefined) this.sessionId = params.sessionId;
    this.rejectedByAdvertisedCatalog = Boolean(params.rejectedByAdvertisedCatalog);
    this.failureKind =
      params.failureKind ??
      classifyAgyFailureKind({
        message: params.message,
        method: params.method,
        ...(params.code !== undefined ? { code: params.code } : {}),
        ...(params.closedByHost ? { closedByHost: true } : {}),
        ...(params.timedOut ? { timedOut: true } : {}),
        ...(params.processCrashed ? { processCrashed: true } : {}),
      });
  }
}

/**
 * Defensively extracts concrete advertised model IDs from `session/new`, `session/load`, or `session/options`.
 * Prefers `result.models.availableModels` when present (Antigravity concrete IDs and Codex per-model effort combos),
 * and falls back to ACP v1 `result.configOptions` (`model` + `thought_level`, e.g. Claude Code).
 */
export function parseAdvertisedAgyModels(result: unknown): AgyAdvertisedModels {
  if (!isRecord(result)) return {};

  let legacyCurrent: string | undefined;
  if (isRecord(result.models)) {
    legacyCurrent =
      string(result.models.currentModelId) && result.models.currentModelId.trim()
        ? result.models.currentModelId.trim()
        : undefined;
    if (isArray(result.models.availableModels)) {
      const models: string[] = [];
      for (const item of result.models.availableModels) {
        if (!isRecord(item) || !string(item.modelId)) continue;
        const id = item.modelId.trim();
        if (id && id !== "default" && MODEL_ID_RE.test(id) && !models.includes(id)) {
          models.push(id);
        }
      }
      if (models.length > 0) {
        return {
          models,
          ...(legacyCurrent ? { currentModel: legacyCurrent } : {}),
        };
      }
      // If `result.models.availableModels` is explicitly empty and configOptions has no models, preserve empty list.
      const fallbackMeta = parseAcpConfigOptions(result);
      if (!fallbackMeta?.modelValues?.some((v) => v !== "default")) {
        return {
          models,
          ...(legacyCurrent ? { currentModel: legacyCurrent } : {}),
        };
      }
    }
  }

  const configMeta = parseAcpConfigOptions(result);
  if (!configMeta?.modelValues) {
    return legacyCurrent ? { currentModel: legacyCurrent } : {};
  }

  const baseModels = configMeta.modelValues.filter((v) => v !== "default" && MODEL_ID_RE.test(v));
  const hasDefaultModel = configMeta.modelValues.includes("default");
  const thoughtValues = configMeta.thoughtValues ?? [];
  const concreteThoughts = thoughtValues.filter((v) => v !== "default");
  const hasDefaultThought = thoughtValues.includes("default");

  const models: string[] = [];
  const push = (id: string) => {
    if (id && id !== "default" && !models.includes(id)) models.push(id);
  };

  if (concreteThoughts.length > 0) {
    for (const base of baseModels) {
      if (hasDefaultThought) push(base);
      for (const lvl of concreteThoughts) push(`${base}[${lvl}]`);
    }
    if (hasDefaultModel) {
      for (const lvl of concreteThoughts) push(`default[${lvl}]`);
    }
  } else {
    for (const base of baseModels) push(base);
  }

  let currentModel = legacyCurrent;
  if (!currentModel && configMeta.currentModelValue) {
    const curM = configMeta.currentModelValue;
    const curT = configMeta.currentThoughtValue;
    if (curT && curT !== "default" && concreteThoughts.includes(curT)) {
      currentModel = `${curM}[${curT}]`;
    } else {
      currentModel = curM;
    }
  }

  return {
    models,
    ...(currentModel ? { currentModel } : {}),
  };
}

export function classifyAgyFailure(
  raw: string,
  context?: { method?: string; code?: number; modelId?: string; agentName?: string },
): string {
  const kind = classifyAgyFailureKind({
    message: raw,
    ...(context?.method ? { method: context.method } : {}),
    ...(context?.code !== undefined ? { code: context.code } : {}),
  });
  const agentName = context?.agentName ?? "反重力";
  if (kind === "auth_error") {
    return `本机${agentName}尚未登录或登录已过期，请在终端完成登录`;
  }
  if (kind === "model_not_found") {
    const model = context?.modelId?.trim();
    const label = model && model !== "default" ? `（${model}）` : "";
    return `所选模型${label}当前不可用或已下线，请点击「刷新模型」后切换其他模型或改用默认模型`;
  }
  if (/ENOENT|未找到指定的|未安装|not found/i.test(raw) && !/session/i.test(raw)) {
    return `本机${agentName}命令不可用（可能因环境变化已移动或卸载），请前往「我的设置 → 智能体」点击「刷新检测」更新缓存`;
  }
  const clean = raw.replace(ANSI_ESCAPE_RE, "").trim().split("\n").map(line => line.trim()).filter(Boolean).at(-1);
  return clean ? `${agentName}连接失败：${clean.slice(0, 200)}（若本机环境已变化，请点击「刷新检测」）` : `连接失败，请确认本机${agentName}已安装并完成登录，然后点击「刷新检测」`;
}

export async function listAgyModels(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string[]> {
  const command = resolveAgyCommand(env);
  const child = spawnAgyProcess(command, ["models"], { env });
  let stdout = "";
  let stderr = "";
  const outDec = new StringDecoder("utf8");
  const errDec = new StringDecoder("utf8");
  child.stdout.on("data", (chunk: Buffer) => {
    if (stdout.length < 512_000) stdout += outDec.write(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 64_000) stderr += errDec.write(chunk);
  });
  const timer = setTimeout(() => { child.kill(); }, 15_000);
  const onAbort = () => { child.kill(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", exitCode => resolve(exitCode));
    });
    stdout += outDec.end();
    stderr += errDec.end();
    if (signal?.aborted) throw new Error("已取消模型拉取");
    if (code !== 0) throw new Error(classifyAgyFailure(stderr || stdout));
    const parsed: string[] = [];
    for (const rawLine of stdout.split("\n")) {
      const stripped = rawLine.replace(ANSI_ESCAPE_RE, "");
      const line = stripped.split("\r").at(-1)?.trim() ?? "";
      if (!line || line.startsWith("Fetching ") || line.startsWith("Available ")) continue;
      const id = line.split(/\t|\s{2,}/)[0]?.trim() ?? "";
      if (MODEL_ID_RE.test(id) && !parsed.includes(id)) {
        parsed.push(id);
      }
    }
    return ["default", ...parsed.filter(id => id !== "default")];
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    if (!child.killed) child.kill();
  }
}

export async function testAgyConnection(
  env: NodeJS.ProcessEnv,
  modelId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; message: string }> {
  resolveAgyCommand(env);
  const trimmedModel = modelId.trim();
  const probeDir = mkdtempSync(join(tmpdir(), "deepbot-agy-probe-"));
  const { AgyAcpSession } = await import("./agy-acp-session.ts");
  const session = new AgyAcpSession(async () => false);
  const timer = setTimeout(() => {
    session.kill({ byHost: true, message: "连接超时", timedOut: true });
  }, 25_000);
  const onAbort = () => {
    session.kill({ byHost: true, message: "已取消连接测试" });
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await session.ensureOpen({
      env,
      cwd: probeDir,
      modelId: trimmedModel || "default",
      skipAdvertisedCheck: true,
    });
    await session.prompt([{ type: "text", text: "Reply with OK only." }]);
    return { ok: true, message: "连接成功，本机反重力已返回响应" };
  } catch (error) {
    const stderr = session.stderr;
    if (error instanceof AgyRpcError) {
      if (error.failureKind === "cancelled_by_host") {
        throw new Error(error.message);
      }
      // Prefer the structured JSON-RPC error over routine startup stderr noise; only fall back to stderr on early exit.
      const primary =
        error.failureKind === "process_crashed"
          ? (stderr.trim() || error.message)
          : (error.message.trim() || stderr.trim());
      throw new Error(
        classifyAgyFailure(primary, {
          method: error.method,
          ...(error.code !== undefined ? { code: error.code } : {}),
          modelId: trimmedModel || "default",
        }),
      );
    }
    throw new Error(
      classifyAgyFailure(errorMessage(error) || stderr, {
        modelId: trimmedModel || "default",
      }),
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    session.kill({ byHost: true });
    try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
