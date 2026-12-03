import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { findAgentCommand } from "../connectors/herdr-agents.ts";
import { errorMessage, isArray, isRecord, number, string } from "../wire-values.ts";

const ENV_KEYS = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TERM",
  "TMPDIR", "TMP", "TEMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SystemRoot", "ComSpec", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "DEEPBOT_AGY_MOCK_STATE", "DEEPBOT_AGY_MOCK_AUTH", "DEEPBOT_AGY_MOCK_MODELS",
];

export function buildAgyEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ENV_KEYS) {
    const value = source[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

export function resolveAgyCommand(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DEEPBOT_AGY_COMMAND?.trim();
  const resolved = explicit ? findAgentCommand(explicit) : findAgentCommand("agy");
  if (!resolved) {
    throw new Error(explicit ? `未找到指定的反重力 CLI：${explicit}` : "本机未安装反重力 CLI（agy），请先安装并在终端完成登录");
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

export type AgyAdvertisedModels = {
  /** Concrete model IDs advertised by `session/new` or `session/load` (`result.models.availableModels`). Undefined when the field is absent. */
  models?: readonly string[];
  /** Server's default/current concrete model ID (`result.models.currentModelId`). */
  currentModel?: string;
};

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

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
    ((input.method === "session/set_model" || /\bmodel\b/i.test(msg)) &&
      /invalid model|unsupported model|model\b.*\bunavailable/i.test(msg)) ||
    (input.method === "session/set_model" && input.code === -32602)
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
 * Defensively extracts concrete advertised model IDs from `session/new` or `session/load`.
 * `configOptions` only carries model families (without thinking-level suffixes), so only
 * `result.models.availableModels` is trusted for concrete `session/set_model` IDs.
 */
export function parseAdvertisedAgyModels(result: unknown): AgyAdvertisedModels {
  if (!isRecord(result) || !isRecord(result.models)) return {};
  const currentModel =
    string(result.models.currentModelId) && result.models.currentModelId.trim()
      ? result.models.currentModelId.trim()
      : undefined;
  if (!isArray(result.models.availableModels)) {
    return currentModel ? { currentModel } : {};
  }
  const models: string[] = [];
  for (const item of result.models.availableModels) {
    if (!isRecord(item) || !string(item.modelId)) continue;
    const id = item.modelId.trim();
    if (id && id !== "default" && MODEL_ID_RE.test(id) && !models.includes(id)) {
      models.push(id);
    }
  }
  return {
    models,
    ...(currentModel ? { currentModel } : {}),
  };
}

export function classifyAgyFailure(
  raw: string,
  context?: { method?: string; code?: number; modelId?: string },
): string {
  const kind = classifyAgyFailureKind({
    message: raw,
    ...(context?.method ? { method: context.method } : {}),
    ...(context?.code !== undefined ? { code: context.code } : {}),
  });
  if (kind === "auth_error") {
    return "本机反重力尚未登录或登录已过期，请在终端运行 agy 完成登录";
  }
  if (kind === "model_not_found") {
    const model = context?.modelId?.trim();
    const label = model && model !== "default" ? `（${model}）` : "";
    return `所选模型${label}当前不可用或已下线，请点击「刷新模型」后切换其他模型或改用默认模型`;
  }
  const clean = raw.replace(ANSI_ESCAPE_RE, "").trim().split("\n").map(line => line.trim()).filter(Boolean).at(-1);
  return clean ? `反重力连接失败：${clean.slice(0, 200)}` : "连接失败，请确认本机 agy 已安装并完成登录";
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
  const command = resolveAgyCommand(env);
  const trimmedModel = modelId.trim();
  const probeDir = mkdtempSync(join(tmpdir(), "deepbot-agy-probe-"));
  const child = spawnAgyProcess(command, ["acp", "--include-default-customizations=false"], {
    cwd: probeDir,
    env,
  });
  let stderr = "";
  let buffer = "";
  let closedByHost = false;
  const spawnedAt = Date.now();
  const outDec = new StringDecoder("utf8");
  const errDec = new StringDecoder("utf8");
  let nextId = 1;
  const pending = new Map<
    number,
    { method: string; resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  const makeError = (
    method: string,
    extra: {
      message: string;
      code?: number;
      data?: unknown;
      closedByHost?: boolean;
      timedOut?: boolean;
      processCrashed?: boolean;
    },
  ) =>
    new AgyRpcError({
      ...extra,
      method,
      stderrTail: stderr,
      generation: 1,
      processAgeMs: Date.now() - spawnedAt,
      modelId: trimmedModel || "default",
    });

  const rejectAll = (factory: (method: string) => Error) => {
    for (const waiter of pending.values()) waiter.reject(factory(waiter.method));
    pending.clear();
  };

  const rpc = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { method, resolve, reject });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        pending.delete(id);
        reject(makeError(method, { message: errorMessage(err), processCrashed: true }));
      }
    });

  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 64_000) stderr += errDec.write(chunk);
  });
  child.stdin.on("error", err => {
    rejectAll(method => makeError(method, { message: errorMessage(err), closedByHost, processCrashed: !closedByHost }));
  });
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += outDec.write(chunk);
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let frame: unknown;
      try { frame = JSON.parse(trimmed); } catch { continue; }
      if (!isRecord(frame)) continue;
      if (string(frame.method) && frame.id !== undefined && frame.id !== null) {
        if (frame.method === "session/request_permission") {
          const options = isRecord(frame.params) && isArray(frame.params.options) ? frame.params.options : [];
          const reject = options.find(opt => isRecord(opt) && opt.kind === "reject_once" && string(opt.optionId));
          const outcome = isRecord(reject) && string(reject.optionId)
            ? { outcome: "selected", optionId: reject.optionId }
            : { outcome: "cancelled" };
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { outcome } })}\n`);
        }
        continue;
      }
      if (!string(frame.method) && number(frame.id)) {
        const waiter = pending.get(frame.id);
        if (!waiter) continue;
        pending.delete(frame.id);
        if (isRecord(frame.error)) {
          const code = number(frame.error.code) ? frame.error.code : undefined;
          const message = string(frame.error.message) ? frame.error.message : "ACP 请求失败";
          waiter.reject(
            makeError(waiter.method, {
              message,
              ...(code !== undefined ? { code } : {}),
              ...(frame.error.data !== undefined ? { data: frame.error.data } : {}),
            }),
          );
        } else {
          waiter.resolve(frame.result);
        }
      }
    }
  });
  child.once("error", err => {
    rejectAll(method => makeError(method, { message: errorMessage(err), closedByHost, processCrashed: !closedByHost }));
  });
  child.once("close", () => {
    rejectAll(method =>
      makeError(method, {
        message: stderr.trim() || "agy acp 进程提前退出",
        closedByHost,
        processCrashed: !closedByHost,
      }),
    );
  });

  const timer = setTimeout(() => {
    closedByHost = true;
    rejectAll(method => makeError(method, { message: "连接超时", timedOut: true }));
    child.kill();
  }, 25_000);
  const onAbort = () => {
    closedByHost = true;
    rejectAll(method => makeError(method, { message: "已取消连接测试", closedByHost: true }));
    child.kill();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await rpc("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await rpc("session/new", { cwd: probeDir, mcpServers: [] });
    if (!isRecord(created) || !string(created.sessionId)) {
      throw new Error("反重力未返回有效会话");
    }
    if (trimmedModel && trimmedModel !== "default") {
      await rpc("session/set_model", { sessionId: created.sessionId, modelId: trimmedModel });
    }
    await rpc("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Reply with OK only." }],
    });
    return { ok: true, message: "连接成功，本机反重力已返回响应" };
  } catch (error) {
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
    closedByHost = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    child.kill();
    try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
