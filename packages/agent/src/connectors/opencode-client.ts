import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OpenCodeModelEntry, OpenCodeModelRequest, OpenCodeModelSelection } from "../protocol.ts";
import { isLoopbackHost, readHttpText, requestHttp } from "../runtime/http.ts";
import { errorMessage, isArray, isRecord } from "../wire-values.ts";

export type OpenCodeServiceFile = {
  id?: string;
  version?: string;
  url: string;
  pid?: number;
  password: string;
  sourcePath: string;
  alive?: boolean;
};

export type OpenCodeEndpoint = {
  url: string;
  password?: string;
  source: "configured" | "discovered";
  serviceFile?: OpenCodeServiceFile;
};

export type OpenCodeServerInfo = {
  version?: string;
  pid?: number;
  hostname?: string;
  urls?: string[];
};

export type OpenCodeModelInfo = {
  id: string;
  modelID?: string;
  providerID: string;
  name?: string;
  type?: string;
  enabled?: boolean;
  variants?: { id: string }[];
};

export type OpenCodeSessionInfo = {
  id: string;
  projectID?: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  outcome?: "succeeded" | "failed" | "interrupted";
  title?: string;
  time?: { created?: number; updated?: number; busy?: number; idle?: number };
  location?: { directory?: string };
};

export type OpenCodeInboxItem = {
  id: string;
  sessionID: string;
  time?: { created?: number };
  type: string;
  payload?: { text?: string };
  delivery?: "steer" | "queue";
};

export type OpenCodeToolPart = {
  type: "tool";
  id: string;
  name: string;
  state: {
    status: "streaming" | "running" | "completed" | "error";
    input?: Record<string, unknown>;
    error?: { type?: string; message?: string };
  };
};

export type OpenCodeAssistantPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text?: string }
  | OpenCodeToolPart;

export type OpenCodeMessage =
  | { id: string; type: "user"; text: string; time?: { created?: number } }
  | {
      id: string;
      type: "assistant";
      agent?: string;
      model?: { id: string; providerID: string; variant?: string };
      content: OpenCodeAssistantPart[];
      finish?: string;
      time?: { created?: number; completed?: number };
    }
  | {
      id: string;
      type: "idle";
      outcome: "succeeded" | "failed" | "interrupted";
      error?: { type?: string; message?: string };
      time?: { created?: number };
    }
  | { id: string; type: string; time?: { created?: number } };

export type OpenCodePermissionRequest = {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  source?: { type: string; messageID?: string; id?: string };
  message?: string;
};

export type OpenCodeFormOption = {
  value: string;
  label?: string;
  description?: string;
};

export type OpenCodeFormField = {
  key: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external" | string;
  options?: OpenCodeFormOption[];
  enum?: string[];
  default?: unknown;
};

export type OpenCodeFormInfo = {
  id: string;
  sessionID: string;
  title: string;
  metadata?: Record<string, unknown>;
  fields: OpenCodeFormField[];
};

export type OpenCodeV2Event = {
  id?: string;
  created?: number;
  type: string;
  data?: Record<string, unknown>;
};

export class OpenCodeHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Normalize and enforce local-only loopback HTTP URLs for OpenCode desktop. */
export function normalizeOpenCodeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("OpenCode Rune 连接地址不能为空");
  let candidate = trimmed;
  if (/^\d{1,5}$/.test(candidate)) {
    const port = Number(candidate);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("OpenCode Rune 端口号无效（应为 1–65535）");
    }
    candidate = `http://127.0.0.1:${port}`;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("OpenCode Rune 连接地址格式无效，请填写如 http://127.0.0.1:49374");
  }
  if (parsed.protocol !== "http:") {
    throw new Error("OpenCode Rune 执行器仅支持本机 HTTP 地址（http://127.0.0.1:端口）");
  }
  if (parsed.username || parsed.password) {
    throw new Error("OpenCode Rune 连接地址不能内嵌用户名或密码，请使用密码输入框或自动发现");
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error("OpenCode Rune 执行器仅支持本机连接（127.0.0.1 / localhost），不支持远端地址");
  }
  if (parsed.pathname && parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("OpenCode Rune 连接地址只应填写主机和端口，例如 http://127.0.0.1:49374");
  }
  return parsed.origin;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function defaultOpenCodeServicePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const paths: string[] = [];
  if (env.DEEPBOT_OPENCODE_SERVICE_FILE?.trim()) {
    paths.push(env.DEEPBOT_OPENCODE_SERVICE_FILE.trim());
  }
  const home = env.HOME?.trim() || homedir();
  if (home) {
    // OpenCode Rune desktop profile state directory.
    paths.push(join(home, ".local", "share", "opencode-rune", "profile", "xdg", "state", "opencode", "service.json"));
    // Standard OpenCode XDG state directory.
    const xdgState = env.XDG_STATE_HOME?.trim() || join(home, ".local", "state");
    paths.push(join(xdgState, "opencode", "service.json"));
  }
  return [...new Set(paths)];
}

export function discoverLocalOpenCodeService(env: NodeJS.ProcessEnv = process.env): OpenCodeServiceFile | undefined {
  let fallback: OpenCodeServiceFile | undefined;
  for (const filePath of defaultOpenCodeServicePaths(env)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(raw) || typeof raw.url !== "string" || typeof raw.password !== "string") continue;
    let url: string;
    try {
      url = normalizeOpenCodeUrl(raw.url);
    } catch {
      continue;
    }
    const pid = typeof raw.pid === "number" && Number.isInteger(raw.pid) ? raw.pid : undefined;
    const alive = pid !== undefined ? pidAlive(pid) : undefined;
    const candidate: OpenCodeServiceFile = {
      ...(typeof raw.id === "string" ? { id: raw.id } : {}),
      ...(typeof raw.version === "string" ? { version: raw.version } : {}),
      url,
      ...(pid !== undefined ? { pid } : {}),
      password: raw.password,
      sourcePath: filePath,
      ...(alive !== undefined ? { alive } : {}),
    };
    if (alive === true) return candidate;
    fallback ??= candidate;
  }
  return fallback;
}

export function resolveOpenCodeEndpoint(
  config: { url?: string; password?: string },
  env: NodeJS.ProcessEnv = process.env,
): OpenCodeEndpoint | undefined {
  const discovered = discoverLocalOpenCodeService(env);
  const configuredRaw = config.url?.trim();
  const configuredPassword = config.password?.trim() || undefined;
  if (configuredRaw) {
    const url = normalizeOpenCodeUrl(configuredRaw);
    const matchedPassword = configuredPassword ?? discovered?.password;
    return {
      url,
      ...(matchedPassword ? { password: matchedPassword } : {}),
      source: "configured",
      ...(discovered ? { serviceFile: discovered } : {}),
    };
  }
  if (discovered) {
    const password = configuredPassword ?? discovered.password;
    return {
      url: discovered.url,
      ...(password ? { password } : {}),
      source: "discovered",
      serviceFile: discovered,
    };
  }
  return undefined;
}

export function openCodeSessionDeepLink(sessionID: string): string {
  return `opencode-rune://session?id=${encodeURIComponent(sessionID)}`;
}

function sameLoopbackPort(a: string, b: string): boolean {
  try {
    const left = new URL(normalizeOpenCodeUrl(a));
    const right = new URL(normalizeOpenCodeUrl(b));
    return isLoopbackHost(left.hostname)
      && isLoopbackHost(right.hostname)
      && (left.port || "80") === (right.port || "80");
  } catch {
    return false;
  }
}

export function shouldOpenOpenCodeDesktop(
  endpoint: OpenCodeEndpoint,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const flag = env.DEEPBOT_OPENCODE_AUTO_OPEN?.trim().toLowerCase();
  if (flag === "0" || flag === "false") return false;
  if (!endpoint.serviceFile || endpoint.serviceFile.alive === false) return false;
  return sameLoopbackPort(endpoint.url, endpoint.serviceFile.url);
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== "win32") accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findOpenCodeRuneBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const candidates: string[] = [];
  const explicit = env.DEEPBOT_OPENCODE_BIN?.trim();
  if (explicit) candidates.push(explicit);

  const binName = platform === "win32" ? "opencode-rune.exe" : "opencode-rune";
  const pathSep = platform === "win32" ? ";" : ":";
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const dir of pathEnv.split(pathSep)) {
    const trimmed = dir.trim();
    if (trimmed) candidates.push(join(trimmed, binName));
  }

  const home = env.HOME?.trim() || (env === process.env ? homedir() : "");
  if (platform === "darwin") {
    candidates.push("/Applications/OpenCode Rune.app/Contents/MacOS/OpenCode Rune");
    if (home) {
      candidates.push(join(home, "Applications", "OpenCode Rune.app", "Contents", "MacOS", "OpenCode Rune"));
      candidates.push(join(home, ".local", "bin", "opencode-rune"));
    }
    candidates.push("/opt/homebrew/bin/opencode-rune", "/usr/local/bin/opencode-rune");
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      candidates.push(join(localAppData, "Programs", "OpenCode Rune", "opencode-rune.exe"));
    }
  } else {
    if (home) candidates.push(join(home, ".local", "bin", "opencode-rune"));
    candidates.push("/usr/local/bin/opencode-rune", "/usr/bin/opencode-rune");
  }

  for (const candidate of new Set(candidates)) {
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return undefined;
}

export function openOpenCodeDesktopSession(
  sessionID: string,
  endpoint: OpenCodeEndpoint,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<{ opened: boolean; launcher?: string; reason?: string }> {
  if (!shouldOpenOpenCodeDesktop(endpoint, env)) {
    return Promise.resolve({ opened: false, reason: "not-local-desktop" });
  }
  const deepLink = openCodeSessionDeepLink(sessionID);
  const bin = findOpenCodeRuneBinary(env, platform);
  let cmd: string | undefined = bin;
  let args: string[] = [deepLink];
  if (!cmd) {
    if (platform === "darwin") {
      cmd = "open";
    } else if (platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
      cmd = "xdg-open";
    } else {
      return Promise.resolve({ opened: false, reason: "launcher-not-found" });
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { opened: boolean; launcher?: string; reason?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd!, args, { env, detached: true, stdio: "ignore", windowsHide: true });
    } catch (error) {
      finish({ opened: false, launcher: cmd, reason: errorMessage(error) });
      return;
    }
    child.once("error", (error) => finish({ opened: false, launcher: cmd, reason: error.message }));
    child.once("exit", (code, signal) => {
      if (code === 0) finish({ opened: true, launcher: cmd });
      else finish({ opened: false, launcher: cmd, reason: signal ? `signal ${signal}` : `exit ${code ?? 1}` });
    });
    child.unref();
    const timer = setTimeout(() => finish({ opened: true, launcher: cmd }), 100);
    timer.unref?.();
  });
}

export class OpenCodeClient {
  readonly url: string;
  private readonly authHeader: string | undefined;

  constructor(endpoint: { url: string; password?: string }) {
    this.url = normalizeOpenCodeUrl(endpoint.url);
    this.authHeader = endpoint.password
      ? `Basic ${Buffer.from(`opencode:${endpoint.password}`).toString("base64")}`
      : undefined;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      accept: "application/json",
      ...(this.authHeader ? { authorization: this.authHeader } : {}),
      ...extra,
    };
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    options?: { body?: unknown; signal?: AbortSignal | undefined; timeoutMs?: number },
  ): Promise<T> {
    const target = new URL(path, this.url);
    const hasBody = options?.body !== undefined;
    let response: Response;
    try {
      response = await requestHttp(
        target,
        {
          method,
          headers: this.headers(hasBody ? { "content-type": "application/json" } : undefined),
          ...(hasBody ? { body: JSON.stringify(options!.body) } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        options?.timeoutMs ?? 15_000,
      );
    } catch (error) {
      throw new Error(`无法连接本机 OpenCode Rune 服务（${this.url}）：${errorMessage(error)}`);
    }
    if (response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return undefined as T;
    }
    const text = await readHttpText(response, 8 * 1024 * 1024, "OpenCode Rune 响应体过大");
    if (!response.ok) {
      let detail = text.trim();
      try {
        const parsed = JSON.parse(text);
        if (isRecord(parsed) && typeof parsed.message === "string" && parsed.message.trim()) {
          detail = parsed.message.trim();
        }
      } catch {}
      if (response.status === 401 || response.status === 403) {
        throw new OpenCodeHttpError(response.status, "OpenCode Rune 认证失败，请核对本机 service.json 或访问密码");
      }
      throw new OpenCodeHttpError(
        response.status,
        `OpenCode Rune 接口 ${method} ${path} 返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 300)}` : ""}`,
      );
    }
    if (!text.trim()) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`OpenCode Rune 接口 ${method} ${path} 返回了非 JSON 响应`);
    }
  }

  async info(signal?: AbortSignal): Promise<OpenCodeServerInfo> {
    const raw = await this.requestJson<unknown>("GET", "/api/info", { signal, timeoutMs: 4000 });
    if (!isRecord(raw)) throw new Error("OpenCode Rune /api/info 返回格式无效");
    return {
      ...(typeof raw.version === "string" ? { version: raw.version } : {}),
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
      ...(typeof raw.hostname === "string" ? { hostname: raw.hostname } : {}),
      ...(isArray(raw.urls) ? { urls: raw.urls.filter((u): u is string => typeof u === "string") } : {}),
    };
  }

  async listModels(signal?: AbortSignal): Promise<OpenCodeModelInfo[]> {
    const raw = await this.requestJson<unknown>("GET", "/api/model", { signal, timeoutMs: 6000 });
    if (!isRecord(raw) || !isArray(raw.data)) return [];
    const models: OpenCodeModelInfo[] = [];
    for (const item of raw.data) {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.providerID !== "string") continue;
      if (item.enabled === false) continue;
      if (typeof item.type === "string" && item.type !== "chat") continue;
      const variants = isArray(item.variants)
        ? item.variants.filter((v): v is { id: string } => isRecord(v) && typeof v.id === "string").map(v => ({ id: v.id }))
        : undefined;
      models.push({
        id: item.id,
        ...(typeof item.modelID === "string" ? { modelID: item.modelID } : {}),
        providerID: item.providerID,
        ...(typeof item.name === "string" ? { name: item.name } : {}),
        ...(typeof item.type === "string" ? { type: item.type } : {}),
        enabled: true,
        ...(variants?.length ? { variants } : {}),
      });
    }
    return models;
  }

  async defaultModel(signal?: AbortSignal): Promise<OpenCodeModelSelection | undefined> {
    const raw = await this.requestJson<unknown>("GET", "/api/model/default", { signal, timeoutMs: 5000 });
    if (!isRecord(raw) || !isRecord(raw.data)) return undefined;
    const data = raw.data;
    if (typeof data.providerID !== "string" || typeof data.id !== "string") return undefined;
    return {
      providerID: data.providerID,
      modelID: data.id,
    };
  }

  async createSession(
    body: {
      title?: string;
      agent?: string;
      model?: { providerID: string; id: string; variant?: string };
      location?: { directory: string };
      metadata?: Record<string, unknown>;
      permissions?: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[];
    },
    signal?: AbortSignal,
  ): Promise<OpenCodeSessionInfo> {
    const raw = await this.requestJson<unknown>("POST", "/api/session", { body, signal });
    if (!isRecord(raw) || !isRecord(raw.data) || typeof raw.data.id !== "string") {
      throw new Error("OpenCode Rune 创建会话未返回有效 sessionID");
    }
    return raw.data as unknown as OpenCodeSessionInfo;
  }

  async getSession(sessionID: string, signal?: AbortSignal): Promise<OpenCodeSessionInfo> {
    const raw = await this.requestJson<unknown>("GET", `/api/session/${encodeURIComponent(sessionID)}`, { signal });
    if (!isRecord(raw) || !isRecord(raw.data) || typeof raw.data.id !== "string") {
      throw new Error("OpenCode Rune 未返回有效的会话信息");
    }
    return raw.data as unknown as OpenCodeSessionInfo;
  }

  async listActiveSessions(signal?: AbortSignal): Promise<Record<string, { type: string }>> {
    const raw = await this.requestJson<unknown>("GET", "/api/session/active", { signal, timeoutMs: 5000 });
    if (!isRecord(raw) || !isRecord(raw.data)) return {};
    const out: Record<string, { type: string }> = {};
    for (const [k, v] of Object.entries(raw.data)) {
      if (isRecord(v) && typeof v.type === "string") out[k] = { type: v.type };
    }
    return out;
  }

  async promptSession(
    sessionID: string,
    body: {
      id?: string;
      text: string;
      delivery?: "steer" | "queue";
      resume?: boolean;
      metadata?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<OpenCodeInboxItem> {
    const raw = await this.requestJson<unknown>("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      body,
      signal,
    });
    if (!isRecord(raw) || !isRecord(raw.data) || typeof raw.data.id !== "string") {
      throw new Error("OpenCode Rune 发送消息未返回有效确认");
    }
    return raw.data as unknown as OpenCodeInboxItem;
  }

  async interruptSession(sessionID: string, signal?: AbortSignal): Promise<{ interrupted: boolean }> {
    const raw = await this.requestJson<unknown>("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`, {
      signal,
    });
    return { interrupted: Boolean(isRecord(raw) && raw.interrupted) };
  }

  async listMessages(
    sessionID: string,
    params?: { limit?: number; order?: "asc" | "desc" },
    signal?: AbortSignal,
  ): Promise<OpenCodeMessage[]> {
    const query = new URLSearchParams();
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    if (params?.order) query.set("order", params.order);
    const qs = query.toString();
    const raw = await this.requestJson<unknown>(
      "GET",
      `/api/session/${encodeURIComponent(sessionID)}/message${qs ? `?${qs}` : ""}`,
      { signal },
    );
    if (!isRecord(raw) || !isArray(raw.data)) return [];
    return raw.data as unknown as OpenCodeMessage[];
  }

  async listInbox(sessionID: string, signal?: AbortSignal): Promise<OpenCodeInboxItem[]> {
    const raw = await this.requestJson<unknown>("GET", `/api/session/${encodeURIComponent(sessionID)}/inbox`, { signal });
    if (!isRecord(raw) || !isArray(raw.data)) return [];
    return raw.data as unknown as OpenCodeInboxItem[];
  }

  async listPermissions(sessionID: string, signal?: AbortSignal): Promise<OpenCodePermissionRequest[]> {
    const raw = await this.requestJson<unknown>("GET", `/api/session/${encodeURIComponent(sessionID)}/permission`, { signal });
    if (!isRecord(raw) || !isArray(raw.data)) return [];
    return raw.data as unknown as OpenCodePermissionRequest[];
  }

  async replyPermission(
    sessionID: string,
    requestID: string,
    body: { decision: "once" | "always" | "reject"; message?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestJson<void>(
      "POST",
      `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
      { body, signal },
    );
  }

  async listForms(sessionID: string, signal?: AbortSignal): Promise<OpenCodeFormInfo[]> {
    const raw = await this.requestJson<unknown>("GET", `/api/session/${encodeURIComponent(sessionID)}/form`, { signal });
    if (!isRecord(raw) || !isArray(raw.data)) return [];
    return raw.data as unknown as OpenCodeFormInfo[];
  }

  async replyForm(
    sessionID: string,
    formID: string,
    body: { answer: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestJson<void>(
      "POST",
      `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}/reply`,
      { body, signal },
    );
  }

  /** Subscribe to GET /api/event SSE stream until aborted or closed. */
  async subscribeEvents(signal: AbortSignal, onEvent: (event: OpenCodeV2Event) => void): Promise<void> {
    const target = new URL("/api/event", this.url);
    const response = await fetch(target, {
      method: "GET",
      headers: this.headers({ accept: "text/event-stream" }),
      redirect: "error",
      signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new OpenCodeHttpError(response.status, `OpenCode Rune 事件流连接失败（HTTP ${response.status}）`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];
    const flush = () => {
      if (!dataLines.length) return;
      const payload = dataLines.join("\n").trim();
      dataLines = [];
      if (!payload) return;
      try {
        const parsed = JSON.parse(payload);
        if (isRecord(parsed) && typeof parsed.type === "string") {
          onEvent(parsed as unknown as OpenCodeV2Event);
        }
      } catch {}
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl < 0) break;
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line === "") {
            flush();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
      flush();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

export function hasOpenCodeModelRequest(request: OpenCodeModelRequest | undefined): boolean {
  return Boolean(request && (request.provider?.trim() || request.model?.trim() || request.thinkingLevel?.trim()));
}

export function parseOpenCodeModelRequest(input: {
  opencodeProvider?: string | undefined;
  opencodeModel?: string | undefined;
  opencodeThinkingLevel?: string | undefined;
}): OpenCodeModelRequest | undefined {
  let provider = input.opencodeProvider?.trim() || undefined;
  let model = input.opencodeModel?.trim() || undefined;
  const thinkingLevel = input.opencodeThinkingLevel?.trim() || undefined;
  if (input.opencodeProvider !== undefined && !provider) {
    throw new Error("opencodeProvider 不能为空");
  }
  if (input.opencodeModel !== undefined && !model) {
    throw new Error("opencodeModel 不能为空");
  }
  if (input.opencodeThinkingLevel !== undefined && !thinkingLevel) {
    throw new Error("opencodeThinkingLevel 不能为空");
  }
  if (model && !provider && model.includes("/")) {
    const slash = model.indexOf("/");
    const p = model.slice(0, slash).trim();
    const m = model.slice(slash + 1).trim();
    if (p && m) {
      provider = p;
      model = m;
    }
  }
  if (!provider && !model && !thinkingLevel) return undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

export function resolveOpenCodeModelRequest(input: {
  request?: OpenCodeModelRequest | undefined;
  explicitSelection?: OpenCodeModelSelection | undefined;
  models: readonly OpenCodeModelInfo[];
  defaultModel?: OpenCodeModelSelection | undefined;
}): OpenCodeModelSelection | undefined {
  if (input.explicitSelection) {
    const { providerID, modelID, variant } = input.explicitSelection;
    if (!providerID.trim() || !modelID.trim()) {
      throw new Error("OpenCode Rune 模型配置缺少有效的 providerID 或 modelID");
    }
    return {
      providerID: providerID.trim(),
      modelID: modelID.trim(),
      ...(variant?.trim() ? { variant: variant.trim() } : {}),
    };
  }
  const req = input.request;
  if (!hasOpenCodeModelRequest(req)) return undefined;
  const providerQuery = req!.provider?.trim().toLowerCase();
  const modelQuery = req!.model?.trim().toLowerCase();
  const thinkingQuery = req!.thinkingLevel?.trim();

  let matched: OpenCodeModelInfo | undefined;
  if (modelQuery || providerQuery) {
    const candidates = input.models.filter((m) => {
      if (providerQuery && m.providerID.toLowerCase() !== providerQuery) return false;
      if (!modelQuery) return true;
      return (
        m.id.toLowerCase() === modelQuery ||
        m.modelID?.toLowerCase() === modelQuery ||
        m.name?.toLowerCase() === modelQuery ||
        `${m.providerID}/${m.id}`.toLowerCase() === modelQuery
      );
    });
    if (candidates.length === 0) {
      const target = [req!.provider, req!.model].filter(Boolean).join("/");
      throw new Error(`OpenCode Rune 未找到可用模型「${target}」，请参考派活对象的 opencodeModels 列表`);
    }
    if (candidates.length > 1 && !providerQuery && modelQuery) {
      const defMatch = input.defaultModel
        ? candidates.find((c) => c.providerID === input.defaultModel!.providerID)
        : undefined;
      matched = defMatch ?? candidates[0]!;
    } else {
      matched = candidates[0]!;
    }
  } else if (input.defaultModel) {
    matched =
      input.models.find(
        (m) => m.providerID === input.defaultModel!.providerID && m.id === input.defaultModel!.modelID,
      ) ?? {
        id: input.defaultModel.modelID,
        providerID: input.defaultModel.providerID,
      };
  } else {
    throw new Error("无法确定 OpenCode Rune 默认模型，请同时指定 opencodeModel");
  }

  let variant: string | undefined;
  if (thinkingQuery) {
    const supported = (matched.variants ?? []).map((v) => v.id);
    if (supported.length > 0) {
      const exact = supported.find((v) => v.toLowerCase() === thinkingQuery.toLowerCase());
      if (!exact) {
        throw new Error(
          `OpenCode Rune 模型 ${matched.providerID}/${matched.id} 不支持思考等级「${thinkingQuery}」（支持：${supported.join("、")}）`,
        );
      }
      variant = exact;
    } else {
      variant = thinkingQuery;
    }
  }
  return {
    providerID: matched.providerID,
    modelID: matched.id,
    ...(variant ? { variant } : {}),
  };
}

export function toOpenCodeModelEntries(models: readonly OpenCodeModelInfo[]): OpenCodeModelEntry[] {
  return models.slice(0, 80).map((m) => ({
    providerID: m.providerID,
    id: m.id,
    ...(m.name ? { name: m.name } : {}),
    ...(m.variants?.length ? { variants: m.variants.map((v) => v.id) } : {}),
  }));
}

export function formatFrontOpenCodeModels(models: readonly OpenCodeModelEntry[]) {
  return models.slice(0, 30).map((m) => ({
    provider: m.providerID,
    model: m.id,
    ...(m.name && m.name !== m.id ? { name: m.name } : {}),
    ...(m.variants?.length ? { thinkingLevels: m.variants } : {}),
  }));
}
