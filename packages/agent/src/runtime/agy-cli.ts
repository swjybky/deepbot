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

function classifyAgyFailure(raw: string): string {
  const lower = raw.toLowerCase();
  if (
    lower.includes("unauthenticated") ||
    lower.includes("not logged in") ||
    lower.includes("authentication") ||
    lower.includes("login") ||
    lower.includes("oauth") ||
    lower.includes("401")
  ) {
    return "本机反重力尚未登录或登录已过期，请在终端运行 agy 完成登录";
  }
  const clean = raw.trim().split("\n").map(line => line.trim()).filter(Boolean).at(-1);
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
      const line = rawLine.split("\r").at(-1)?.trim() ?? "";
      if (!line || line.startsWith("Fetching ") || line.startsWith("Available ")) continue;
      const id = line.split(/\t|\s{2,}/)[0]?.trim() ?? "";
      if (/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id) && !parsed.includes(id)) {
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
  const probeDir = mkdtempSync(join(tmpdir(), "deepbot-agy-probe-"));
  const child = spawnAgyProcess(command, ["acp", "--include-default-customizations=false"], {
    cwd: probeDir,
    env,
  });
  let stderr = "";
  let buffer = "";
  const outDec = new StringDecoder("utf8");
  const errDec = new StringDecoder("utf8");
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

  const rejectAll = (err: Error) => {
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
  };

  const rpc = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 64_000) stderr += errDec.write(chunk);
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
          waiter.reject(new Error(string(frame.error.message) ? frame.error.message : "ACP 请求失败"));
        } else {
          waiter.resolve(frame.result);
        }
      }
    }
  });
  child.once("error", err => rejectAll(err));
  child.once("close", () => rejectAll(new Error(stderr.trim() || "agy acp 进程提前退出")));

  const timer = setTimeout(() => {
    rejectAll(new Error("连接超时"));
    child.kill();
  }, 25_000);
  const onAbort = () => {
    rejectAll(new Error("已取消连接测试"));
    child.kill();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await rpc("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await rpc("session/new", { cwd: probeDir, mcpServers: [] });
    if (!isRecord(created) || !string(created.sessionId)) {
      throw new Error("反重力未返回有效会话");
    }
    const trimmedModel = modelId.trim();
    if (trimmedModel && trimmedModel !== "default") {
      await rpc("session/set_model", { sessionId: created.sessionId, modelId: trimmedModel });
    }
    await rpc("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Reply with OK only." }],
    });
    return { ok: true, message: "连接成功，本机反重力已返回响应" };
  } catch (error) {
    throw new Error(classifyAgyFailure(stderr || errorMessage(error)));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    child.kill();
    try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
