import { fingerprint } from "../runtime/fingerprint.ts";
import { isLoopbackHost } from "../runtime/http.ts";
import { resolve } from "node:path";
import type {
  ApprovalExecutorMeta,
  Brief,
  ConnectorStatus,
  DispatchCapabilities,
  Permissions,
  RemoteAnswers,
  RemoteQuestion,
  Report,
  SessionRef,
  T3ModelOption,
  T3ModelRequest,
  T3ModelSelection,
  T3Project,
  T3RuntimeMode,
  T3ThreadProgress,
  WorkInputDelivery,
} from "../protocol.ts";
import { briefText, type Connector, type ConnectorTool, type DispatchInput, type DispatchPort, type DispatchSendResult } from "./port.ts";
import { writeT3Settings } from "./config.ts";
import { McpClient, McpHttpError } from "./mcp.ts";
import { T3FileRecords, type T3Records } from "./t3-records.ts";
import { KeyedSerial } from "./support.ts";
import { parseT3Credential, resolveT3ApprovalCredential, resolveT3Credential, t3EnvironmentId } from "./t3-pairing.ts";
import { approvalAction, assessT3ApprovalRisk, liveApprovals, T3ApprovalClient } from "./t3-approvals.ts";
import {
  hasT3ModelRequest,
  normalizeT3ModelSelection,
  parseT3Capabilities,
  resolveT3ModelRequest,
  type T3Capabilities,
} from "./t3-models.ts";
import { t3Questions, validateT3Answers } from "./t3-questions.ts";
import { within } from "../policy/gate.ts";
import type { ActiveApprovalContext } from "../policy/approval-policy.ts";
import { arrayOf, boolean, errorMessage, isArray, isRecord, jsonField, nullable, number, oneOf, requireShape, shape, string } from "../wire-values.ts";

export { normalizeT3ModelSelection };

type PendingRequest = { requestId: string; reportId: string; kind: "question" | "approval" | "external"; questions?: RemoteQuestion[] };
type InputDelivery = "steered" | "started" | "restarted" | "queued" | "unconfirmed";
type T3Input = {
  inputId: string; text: string; state: "sending" | "sent";
  clientRequestId?: string; runId?: string; messageId?: string; delivery?: InputDelivery;
  requestedDelivery?: WorkInputDelivery;
  degradedFrom?: WorkInputDelivery;
  degradedReason?: string;
  blockedByRequest?: boolean;
};
export type T3Record = {
  assignmentId: string; brief: Brief; reports: Report[]; ref?: SessionRef;
  runId?: string; cancelled?: boolean;
  firstRunId?: string;
  adoptedRuns?: string[];
  settledRuns?: string[];
  runtimeMode?: T3RuntimeMode;
  projectRoot?: string;
  modelSelection?: T3ModelSelection;
  pendingRequests?: PendingRequest[];
  inputs: T3Input[];
  lastPollAt?: number;
}
export interface T3Options {
  remote?: { id: string; name: string; environmentId: string; enabled: boolean };
  dataDir: string; url?: string | undefined; token?: string | undefined; pollMs?: number;
  provider?: string | undefined; model?: string | undefined;
  runtimeMode?: T3RuntimeMode | undefined; approvalToken?: string | undefined;
  activePermissions?: (assignmentId: string) => Promise<Permissions | undefined>;
  activeApprovalContext?: (assignmentId: string) => Promise<ActiveApprovalContext | undefined>;
}

/** Tools that start, steer or stop T3 work. Only the dispatch path uses them, so every T3 thread DeepBot opens is a tracked work. */
export const T3_DISPATCH_TOOLS = ["t3_thread_launch", "t3_thread_send", "t3_thread_interrupt"];
const PROJECT_TOOL = "t3_project_list";
const REQUIRED_REMOTE_TOOLS = [...T3_DISPATCH_TOOLS, PROJECT_TOOL, "t3_thread_read"];
const PORT_REQUIRED = "请在「我的设置 → 执行器 → T3 Code」填写本机端口（1–65535）";

function portOf(url: URL) {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

function endpointForPort(port: string, existing?: string) {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error(PORT_REQUIRED);
  const url = new URL(existing ?? "http://127.0.0.1/mcp");
  if (!isLoopbackHost(url.hostname)) throw new Error("此连接使用已配置的远端地址，请在对应的执行器中管理");
  if (existing && Number(port) === Number(portOf(url))) return existing;
  url.port = String(Number(port));
  return url.href;
}
const DEFAULT_RUNTIME_MODE = "full-access";
const runtimeModeValue = oneOf("approval-required", "auto-accept-edits", "auto", "full-access");
const optionalText = nullable(string);
const threadSummary = shape({}, { threadId: optionalText, link: optionalText, status: optionalText,
  latestRunId: optionalText, activeRunId: optionalText, pendingRequestCount: number, itemCount: number,
  blockedOnThreadWait: nullable(boolean), pendingBackgroundTasks: nullable(arrayOf(jsonField)) });
const timelineItem = shape(
  { type: string },
  {
    position: nullable(number),
    itemId: optionalText,
    runId: optionalText,
    messageId: optionalText,
    text: optionalText,
    status: optionalText,
    textTruncated: nullable(boolean),
    nextTextOffset: nullable(number),
  },
);
type TimelineItem = {
  type: string;
  position?: number | null;
  itemId?: string | null;
  runId?: string | null;
  messageId?: string | null;
  text?: string | null;
  status?: string | null;
  textTruncated?: boolean | null;
  nextTextOffset?: number | null;
};
function hasNonBlankText(text: string | null | undefined): text is string {
  return typeof text === "string" && text.trim().length > 0;
}
function timelineItemKey(item: TimelineItem): string | undefined {
  return item.itemId ?? item.messageId ?? (item.position != null ? `pos:${item.position}` : undefined);
}
function isCacheableTimelineItem(item: TimelineItem, activeRunId: string | null | undefined): boolean {
  if (item.position == null || item.status !== "completed") return false;
  if (item.type === "assistant_message") {
    if (activeRunId && item.runId === activeRunId) return false;
    if (!hasNonBlankText(item.text)) return false;
  }
  return true;
}
type ThreadSummary = {
  threadId?: string | null; link?: string | null; status?: string | null;
  latestRunId?: string | null; activeRunId?: string | null; pendingRequestCount?: number; itemCount?: number;
  blockedOnThreadWait?: boolean | null; pendingBackgroundTasks?: unknown[] | null;
};
const WAIT_TOOL = "t3_thread_wait";
const threadWaitResult = shape(
  { timedOut: boolean },
  { threadId: optionalText, runId: optionalText, status: optionalText, resultRun: nullable(shape({ runId: string, status: string })) },
);
const threadPage = shape({}, {
  thread: nullable(threadSummary), items: arrayOf(timelineItem), recentRuns: arrayOf(shape({ runId: string, status: string }, { startedAt: optionalText })),
  hasMore: boolean, nextPosition: nullable(number),
});
const projectPage = shape(
  { projects: arrayOf(shape({ id: string, workspaceRoot: string }, { title: string, defaultModelSelection: nullable(jsonField) })) },
  { nextCursor: nullable(number) },
);
const launchedThread = shape(
  { threadId: string },
  { runId: optionalText, latestRunId: optionalText, link: optionalText, modelSelection: nullable(jsonField) },
);

/** Extract only explicit T3 connector model overrides; DeepBot's own runtime model never overrides T3. */
export function resolveExplicitT3ConnectorModel(t3: { provider?: string | undefined; model?: string | undefined }): {
  provider?: string;
  model?: string;
} {
  const provider = t3.provider?.trim() || undefined;
  const model = t3.model?.trim() || undefined;
  if (!provider && !model) return {};
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

/** Resolve the modelSelection sent to `t3_thread_launch`: explicit brief > explicit connector > project default > omit. */
export function resolveT3LaunchModelSelection(input: {
  explicit?: T3ModelSelection | undefined;
  connector?: { provider?: string | undefined; model?: string | undefined } | undefined;
  projectDefault?: T3ModelSelection | null | undefined;
}): T3ModelSelection | undefined {
  const explicit = normalizeT3ModelSelection(input.explicit);
  if (explicit) return explicit;
  const connectorProvider = input.connector?.provider?.trim();
  const connectorModel = input.connector?.model?.trim();
  if (connectorProvider && connectorModel) {
    return normalizeT3ModelSelection({ instanceId: connectorProvider, model: connectorModel });
  }
  return normalizeT3ModelSelection(input.projectDefault);
}

function cleanT3ServerError(error: unknown): string {
  const raw = errorMessage(error);
  const jsonStart = raw.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart));
      if (isRecord(parsed) && typeof parsed.message === "string" && parsed.message.trim()) {
        return parsed.message.trim();
      }
    } catch {}
  }
  return raw;
}

function isT3TransportOrAuthError(error: unknown): boolean {
  if (error instanceof McpHttpError) return true;
  const msg = errorMessage(error);
  return /HTTP 401|HTTP 403|超时|无法连接|已更新|已断开|不匹配|timeout|ECONNREFUSED|fetch failed/i.test(msg);
}

const sentMessage = shape({ runId: string, messageId: string, delivery: oneOf("steered", "started", "restarted", "queued") });
const failedStatus = oneOf("failed", "cancelled", "interrupted", "rolled_back");
const STEERED_BLOCKED_TEXT = "补充已交给 T3 Code；它正在等你回答提问，提问解除前不会读取";
const deliveryText: Record<InputDelivery, string> = {
  steered: "补充已送达 T3 Code 当前运行",
  started: "补充已送达 T3 Code，已安排后续执行",
  restarted: "补充已送达 T3 Code，运行已重启",
  queued: "补充在 T3 Code 排队，等待送达",
  unconfirmed: "T3 Code 补充排队已结束，送达未确认",
};
function inputProgressText(input: Pick<T3Input, "delivery" | "requestedDelivery" | "degradedFrom" | "degradedReason" | "blockedByRequest">): string {
  const delivery = input.delivery;
  if (!delivery) return "";
  if (delivery === "steered" && input.blockedByRequest) return STEERED_BLOCKED_TEXT;
  if (input.degradedFrom === "immediate" && delivery === "queued") {
    const why = input.degradedReason ? `（${input.degradedReason}）` : "";
    return `T3 Code 当前不支持立即发送${why}，已降级为排队等待送达`;
  }
  if (input.degradedFrom === "queue" && (delivery === "steered" || delivery === "restarted")) {
    const why = input.degradedReason ? `（${input.degradedReason}）` : "";
    return `T3 Code 当前不支持排队模式${why}，已降级为送达当前运行`;
  }
  if (input.requestedDelivery === "immediate" && delivery === "steered") {
    return "补充已送达 T3 Code 当前运行（立即插话）";
  }
  if (input.requestedDelivery === "immediate" && delivery === "started") {
    return "补充已送达 T3 Code，已开始执行（立即发送）";
  }
  return deliveryText[delivery];
}
function normalizeAnswerValues(raw: unknown): string[] {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : [];
  }
  if (isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map(item => item.trim())
      .filter(Boolean);
  }
  return [];
}
function formatResolvedT3Answers(answers: Record<string, unknown>, questions?: readonly RemoteQuestion[]): string | undefined {
  const collected: string[] = [];
  if (questions?.length) {
    for (const question of questions) {
      const raw = Object.hasOwn(answers, question.id)
        ? answers[question.id]
        : Object.hasOwn(answers, question.question)
          ? answers[question.question]
          : undefined;
      for (const value of normalizeAnswerValues(raw)) {
        const matched = question.options.find(option => option.value === value || option.label === value);
        collected.push(matched?.label ?? value);
      }
    }
  }
  if (!collected.length) {
    for (const raw of Object.values(answers)) collected.push(...normalizeAnswerValues(raw));
  }
  const text = collected.join(" / ").trim();
  return text ? Array.from(text).slice(0, 300).join("") : undefined;
}
function parseJsonRecordOrArray(text: string | null | undefined): unknown {
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}
const PENDING_TOOL = "t3_pending_request";
const CAPABILITIES: DispatchCapabilities = { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false };
const internalTool = (name: string) => T3_DISPATCH_TOOLS.includes(name) || name === PENDING_TOOL || name === WAIT_TOOL;

/** T3 MCP dispatch and questions, with a separately authorized device connection for approvals. */
export class T3CodeConnector implements Connector, DispatchPort {
  get id() { return this.options.remote?.id ?? "t3code"; }
  get name() { return this.options.remote?.name ?? "T3 Code"; }
  readonly description = "查询项目和线程，在项目里派活并处理 T3 Code 请求";
  readonly dispatch = this;
  private records: T3Records;
  private lastPoll = new Map<string, number>();
  private readCache = new Map<string, { afterPosition: number; itemCount: number; messages: TimelineItem[] }>();
  private terminalRefreshed = new Map<string, string>();
  private remoteIdentityCache: { url: string; environmentId: string; checkedAt: number } | undefined;
  private capabilitiesCache: { value: T3Capabilities; fetchedAt: number } | undefined;
  useRecords(records: T3Records) { this.records = records; }
  private serial: KeyedSerial;
  private activeClient?: McpClient;
  private options: T3Options;
  private listed: Promise<ConnectorTool[]> | undefined;
  private approval: T3ApprovalClient | undefined;
  private closed = false;
  constructor(options: T3Options, previous?: T3CodeConnector) {
    this.options = options;
    this.serial = previous?.serial ?? new KeyedSerial();
    if (!!options.provider !== !!options.model) throw new Error("DEEPBOT_T3_PROVIDER 和 DEEPBOT_T3_MODEL 必须同时设置");
    if (options.url) this.activeClient = this.createClient(options.url, options.token);
    if (options.url && options.approvalToken && options.remote?.enabled !== false) this.approval = new T3ApprovalClient(options.url, options.approvalToken);
    this.records = previous?.records ?? new T3FileRecords(options.dataDir, this.id);
  }
  private get client() {
    if (!this.activeClient) throw new Error(PORT_REQUIRED);
    return this.activeClient;
  }
  private get runtimeMode() { return this.options.runtimeMode ?? DEFAULT_RUNTIME_MODE; }
  private createClient(url: string, token?: string) {
    return new McpClient(
      { url, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) },
      "T3 Code", { allowPrivateHttp: !!this.options.remote },
    );
  }
  private async checkEnvironment(signal = AbortSignal.timeout(3500), force = false) {
    if (this.closed) throw new Error("T3 Code 连接已更新，请重试");
    const remote = this.options.remote;
    if (!remote) return;
    if (!remote.enabled) throw new Error("执行器已断开，请在连接设置中重连");
    await this.checkRemoteIdentity(remote.environmentId, signal, force);
    if (this.closed) throw new Error("T3 Code 连接已更新，请重试");
  }
  private async checkRemoteIdentity(environmentId: string, signal: AbortSignal, force = false) {
    const url = this.options.url!;
    const now = Date.now();
    if (!force && this.remoteIdentityCache && this.remoteIdentityCache.url === url &&
        this.remoteIdentityCache.environmentId === environmentId && now - this.remoteIdentityCache.checkedAt < 30_000) {
      return;
    }
    if (await t3EnvironmentId(url, signal) !== environmentId) {
      this.remoteIdentityCache = undefined;
      throw new Error("T3 Code 环境与已配对的电脑不匹配");
    }
    this.remoteIdentityCache = { url, environmentId, checkedAt: Date.now() };
  }
  async attachmentEnvironment(remote: boolean): Promise<string | undefined> {
    const url = this.options.url;
    if (!url || this.closed) return undefined;
    const isRemote = !!this.options.remote || !isLoopbackHost(new URL(url).hostname);
    if (isRemote !== remote) return undefined;
    if (this.options.remote) {
      await this.checkEnvironment();
      return this.options.remote.environmentId;
    }
    return t3EnvironmentId(url, AbortSignal.timeout(3500));
  }
  private async callJson(tool: string, args: Record<string, unknown>, signal?: AbortSignal) {
    await this.checkEnvironment(signal);
    return this.client.callJson(tool, args, signal);
  }
  private async discoverDispatch(signal = AbortSignal.timeout(3500), forceIdentity = false) {
    await this.checkEnvironment(signal, forceIdentity);
    const tools = await this.discover(this.client, signal);
    if (REQUIRED_REMOTE_TOOLS.some(name => !tools.some(tool => tool.name === name)))
      throw new Error("此 T3 Code 连接缺少派工权限或必要工具");
    this.listed = Promise.resolve(tools);
    return tools;
  }
  async validateRemote(signal: AbortSignal) {
    await this.discoverDispatch(signal, true);
    await this.projectPage(0, signal);
    await this.approval?.check(signal);
  }
  private async discover(client: McpClient, signal?: AbortSignal) {
    try {
      return await client.listTools(signal);
    } catch (error) {
      if (error instanceof McpHttpError) {
        if (error.status === 401) throw new Error("T3 Code MCP HTTP 401，密钥无效或缺失");
        if (error.status === 403) throw new Error("该密钥无权连接 T3 Code");
        throw error;
      }
      if (signal?.aborted) throw new Error("连接 T3 Code 超时");
      // The remote server's response can contain credential material.
      throw new Error("无法连接 T3 Code，请核对服务是否启动以及连接设置中的地址和端口");
    }
  }
  async configureToken(value: unknown, signal: AbortSignal) {
    await this.configure({ token: value }, signal);
  }
  async configure(input: { localPort?: string; token?: unknown; approvalCredential?: unknown; runtimeMode?: T3RuntimeMode }, signal: AbortSignal) {
    if (input.runtimeMode !== undefined && !runtimeModeValue(input.runtimeMode)) throw new Error("T3 Code 执行模式无效");
    const mode = input.runtimeMode ?? this.runtimeMode;
    const { localPort, token: credential, approvalCredential } = input;
    if (localPort === undefined && credential === undefined && approvalCredential === undefined) {
      if (!input.runtimeMode) throw new Error("请填写 T3 Code 连接配置");
      writeT3Settings(this.options.dataDir, { runtimeMode: mode });
      this.options.runtimeMode = mode;
      return;
    }
    const url = localPort === undefined ? this.options.url : endpointForPort(localPort, this.options.url);
    if (!url) throw new Error(PORT_REQUIRED);
    const endpoint = new URL(url);
    const changedOrigin = this.options.url && new URL(this.options.url).origin !== endpoint.origin;
    if (changedOrigin && this.options.token && credential === undefined) throw new Error("更换端口时，请填写新端口的派活连接凭据");
    if (changedOrigin && this.options.approvalToken && approvalCredential === undefined) throw new Error("更换端口时，请填写新端口的审批连接凭据");
    // Validate the second link before consuming the first single-use code.
    if (approvalCredential !== undefined) parseT3Credential(approvalCredential, endpoint, mode);
    const token = credential === undefined ? this.options.token : await resolveT3Credential(credential, url, signal, mode);
    const client = this.createClient(url, token);
    const approvalOnly = credential === undefined && (
      (approvalCredential !== undefined && url === this.options.url) || (!token && !!(approvalCredential || this.options.approvalToken))
    );
    try {
      const tools = approvalOnly ? undefined : await this.discover(client, signal);
      if (tools && new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("T3 Code 返回了重复的工具名称");
      const approvalToken = approvalCredential === undefined ? this.options.approvalToken : await resolveT3ApprovalCredential(approvalCredential, url, signal);
      const approval = approvalToken ? new T3ApprovalClient(url, approvalToken) : undefined;
      if (approvalCredential !== undefined || localPort !== undefined) await approval?.check(signal);
      if (signal.aborted) throw new Error("连接 T3 Code 超时");
      writeT3Settings(this.options.dataDir, { runtimeMode: mode, savedUrl: url,
        ...(credential !== undefined && token ? { savedToken: token } : {}), ...(approvalCredential !== undefined && approvalToken ? { approvalToken } : {}) });
      if (tools || url !== this.options.url) {
        const previous = this.activeClient;
        this.activeClient = client;
        this.listed = tools && Promise.resolve(tools);
        void previous?.close();
      }
      this.options = { ...this.options, url, token, approvalToken, runtimeMode: mode };
      this.approval = approval;
    } catch (error) {
      void client.close();
      throw error;
    }
  }
  capabilities(): DispatchCapabilities { return { ...CAPABILITIES, permissionRelay: !!this.approval }; }
  private all(): Promise<ConnectorTool[]> {
    const client = this.client;
    this.listed ??= this.discover(client).catch((error) => {
      if (client === this.client) this.listed = undefined;
      throw error;
    });
    return this.listed;
  }
  async tools(): Promise<ConnectorTool[]> {
    if (this.options.remote) return [];
    return (await this.all()).filter((tool) => !internalTool(tool.name));
  }
  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (this.options.remote || internalTool(name)) throw new Error("T3 Code 的线程操作要通过事项派活");
    const client = this.client;
    if (!(await this.all()).some(tool => tool.name === name)) throw new Error("当前 T3 Code 凭据未授权这个工具");
    return client.call(name, args, signal);
  }
  async available(): Promise<{ available: boolean; reason?: string }> {
    try {
      await (this.options.remote ? this.discoverDispatch() : this.all());
      return { available: true };
    }
    catch (error) { return { available: false, reason: errorMessage(error) }; }
  }
  async capabilitiesInfo(options?: { refresh?: boolean; signal?: AbortSignal }): Promise<T3Capabilities> {
    const now = Date.now();
    if (!options?.refresh && this.capabilitiesCache && now - this.capabilitiesCache.fetchedAt < 30_000) {
      return this.capabilitiesCache.value;
    }
    const listed = await this.all();
    if (!listed.some(tool => tool.name === "orchestrator_capabilities")) return {};
    const raw = await this.callJson("orchestrator_capabilities", {}, options?.signal ?? AbortSignal.timeout(5000));
    const parsed = parseT3Capabilities(raw);
    this.capabilitiesCache = { value: parsed, fetchedAt: Date.now() };
    return parsed;
  }
  async searchCapabilities(query: string, signal?: AbortSignal): Promise<T3Capabilities | undefined> {
    const trimmed = query.trim();
    if (!trimmed) return undefined;
    const listed = await this.all();
    if (!listed.some(tool => tool.name === "orchestrator_capabilities")) return undefined;
    const raw = await this.callJson("orchestrator_capabilities", { search: trimmed }, signal ?? AbortSignal.timeout(5000));
    return parseT3Capabilities(raw);
  }
  async resolveLaunchSelection(input: {
    cwd?: string | undefined;
    t3ProjectId?: string | undefined;
    request?: T3ModelRequest | undefined;
    explicitSelection?: T3ModelSelection | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<T3ModelSelection | undefined> {
    const signal = input.signal ?? AbortSignal.timeout(10_000);
    const caps = await this.capabilitiesInfo({ signal }).catch(() => ({} as T3Capabilities));
    let projectDefault: T3ModelSelection | undefined;
    if (input.t3ProjectId || input.cwd) {
      const project = await this.resolveProject(input.cwd ?? "", input.t3ProjectId).catch(() => undefined);
      projectDefault = project?.defaultModelSelection;
    }
    return resolveT3ModelRequest({
      request: input.request,
      explicitSelection: input.explicitSelection,
      connector: { provider: this.options.provider, model: this.options.model },
      projectDefault,
      capabilities: caps,
      searchCapabilities: (query) => this.searchCapabilities(query, signal),
    });
  }
  async status(): Promise<ConnectorStatus> {
    const state = await this.available();
    const listed = state.available ? await this.all() : undefined;
    const remote = this.options.remote;
    const [caps, approvalReason] = await Promise.all([
      listed?.some(tool => tool.name === "orchestrator_capabilities")
        ? this.capabilitiesInfo({ refresh: true, signal: AbortSignal.timeout(3500) }).catch(() => ({} as T3Capabilities))
        : ({} as T3Capabilities),
      !remote || state.available ? this.approval?.check(AbortSignal.timeout(3500)).then(() => undefined, errorMessage) : undefined,
    ]);
    const grantedMode = caps.runtimeMode;
    const endpoint = this.options.url ? new URL(this.options.url) : undefined;
    const desktopLocal = !remote && (!endpoint || isLoopbackHost(endpoint.hostname));
    const approvalAvailable = !!this.approval && !approvalReason && (!remote || state.available);
    return {
      id: this.id, name: this.name, transport: "mcp", builtin: !remote,
      ...(remote ? { removable: true, remoteT3: { url: this.options.url!, enabled: remote.enabled, hasApprovalCredential: !!this.options.approvalToken } } : {}),
      description: "查询项目和线程，在项目里派活并处理 T3 Code 请求",
      ...state,
      ...(!remote && listed ? { tools: listed.filter(tool => !internalTool(tool.name)).length } : {}),
      ...(!listed || T3_DISPATCH_TOOLS.every(name => listed.some(tool => tool.name === name)) ? { dispatch: { ...CAPABILITIES, permissionRelay: approvalAvailable } } : {}),
      t3: {
        runtimeMode: this.runtimeMode,
        ...(grantedMode ? { grantedMode } : {}),
        approvalAvailable,
        ...(approvalReason ? { approvalReason } : {}),
        desktopLocal: desktopLocal && !!endpoint,
        ...(desktopLocal ? { localPort: endpoint ? portOf(endpoint) : "" } : {}),
        ...(caps.providers ? { providers: caps.providers } : {}),
      },
    };
  }
  async start(input: { assignmentId: string; brief: Brief }): Promise<SessionRef> {
    return this.serial.run(input.assignmentId, async () => {
      const existing = await this.records.get(input.assignmentId);
      if (existing?.ref) return existing.ref;
      if (!this.options.remote && !(await this.all()).some(tool => tool.name === "t3_thread_launch")) throw new Error("此 T3 Code 连接缺少派工权限，请使用派活配对凭据");
      const record: T3Record = existing ?? { ...input, reports: [], inputs: [] };
      const runtimeMode = record.runtimeMode ??= record.brief.t3RequireApproval ? "approval-required" : this.runtimeMode;
      await this.records.put(record);
      const project = await this.resolveProject(record.brief.cwd, record.brief.t3ProjectId);
      const hasConnectorOverride = Boolean(this.options.provider?.trim() && this.options.model?.trim());
      const wantsCatalog =
        Boolean(record.brief.t3ModelSelection) ||
        hasT3ModelRequest(record.brief.t3ModelRequest) ||
        (!hasConnectorOverride && Boolean(project.defaultModelSelection?.options?.length));
      const caps = wantsCatalog ? await this.capabilitiesInfo().catch(() => ({} as T3Capabilities)) : undefined;
      const modelSelection = await resolveT3ModelRequest({
        request: record.brief.t3ModelRequest,
        explicitSelection: record.brief.t3ModelSelection,
        connector: { provider: this.options.provider, model: this.options.model },
        projectDefault: project.defaultModelSelection,
        capabilities: caps,
        searchCapabilities: (query) => this.searchCapabilities(query),
      });
      const launched = await this.callJson("t3_thread_launch", {
        projectId: project.id,
        title: `[${record.brief.botName}] ${record.brief.goal}`.slice(0, 200),
        message: briefText(input.assignmentId, this.options.remote
          ? { ...record.brief, cwd: project.workspaceRoot, connectedFolders: [] }
          : record.brief),
        // T3 deduplicates by this key, so a launch retried after a crash reuses the thread it started.
        clientRequestId: `deepbot:start:${input.assignmentId}`,
        runtimeMode,
        ...(modelSelection ? { modelSelection } : {}),
      }).catch(error => {
        const cleaned = cleanT3ServerError(error);
        if (runtimeMode === "full-access" && /runtime.?mode|full-access|approval-required/i.test(cleaned))
          throw new Error(`T3 Code 无法使用完全访问模式，请在连接器设置核对配对权限和 T3 提供方支持。${cleaned}`);
        if (/model_unavailable|is not advertised|rejected options|is disabled for project|no default model/i.test(cleaned))
          throw new Error(`T3 Code 拒绝了模型配置：${cleaned}`);
        throw error;
      });
      const thread = requireShape(launched, launchedThread, "T3 Code 未返回有效 threadId");
      const runId = thread.runId ?? thread.latestRunId;
      if (runId == null) delete record.runId;
      else record.runId = runId;
      if (record.runId === undefined) delete record.firstRunId;
      else record.firstRunId = record.runId;
      const launchedSelection = normalizeT3ModelSelection(thread.modelSelection) ?? modelSelection;
      if (launchedSelection) record.modelSelection = launchedSelection;
      record.projectRoot = project.workspaceRoot;
      record.ref = { assignee: this.id, id: input.assignmentId, conversationId: thread.threadId,
        ...(thread.link ? { url: thread.link } : {}),
        ...(this.options.remote ? { remoteCwd: project.workspaceRoot } : {}),
      };
      await this.records.report(record, { kind: "progress", text: "T3 Code 已接收派工", ...(record.ref.url ? { externalUrl: record.ref.url } : {}) }, "started");
      await this.records.put(record);
      return record.ref;
    });
  }
  async send(session: SessionRef, { inputId, text, delivery: requestedDelivery }: DispatchInput): Promise<void | DispatchSendResult> {
    return this.serial.run(session.id, async () => {
      const record = await this.require(session);
      if (record.cancelled) throw new Error("派工已取消");
      let prior = record.inputs.find((item) => item.inputId === inputId);
      if (prior?.state === "sent") {
        return prior.degradedFrom ? { degradedNotice: inputProgressText(prior) } : undefined;
      }
      const threadId = record.ref!.conversationId!;
      // T3 deduplicates across threads; local effect IDs can repeat in separate databases.
      prior ??= {
        inputId,
        text,
        state: "sending",
        clientRequestId: `deepbot:input:${fingerprint([threadId, inputId], 40)}`,
        ...(requestedDelivery ? { requestedDelivery } : {}),
      };
      if (requestedDelivery && !prior.requestedDelivery) prior.requestedDelivery = requestedDelivery;
      if (!record.inputs.includes(prior)) record.inputs.push(prior);
      await this.records.put(record);
      // In-flight inputs from the old connector must retry with the original key.
      const clientRequestId = prior.clientRequestId ?? `deepbot:input:${inputId}`;
      const desired = prior.requestedDelivery;
      const primaryMode = desired === "immediate" ? "steer" : desired === "queue" ? "queue" : "auto";
      let sent: unknown;
      let fallbackReason: string | undefined;
      try {
        sent = await this.callJson("t3_thread_send", { threadId, message: prior.text, mode: primaryMode, clientRequestId });
      } catch (error) {
        if (primaryMode === "auto" || isT3TransportOrAuthError(error)) throw error;
        fallbackReason = cleanT3ServerError(error);
        sent = await this.callJson("t3_thread_send", {
          threadId,
          message: prior.text,
          mode: "auto",
          clientRequestId: `${clientRequestId}:fallback`,
        });
      }
      const { runId, messageId, delivery } = requireShape(sent, sentMessage, "T3 Code 返回的消息确认无效");
      let degradedFrom: WorkInputDelivery | undefined;
      let degradedReason: string | undefined;
      if (desired === "immediate" && delivery === "queued") {
        degradedFrom = "immediate";
        degradedReason = fallbackReason ?? "当前运行暂不支持立即插话";
      } else if (desired === "queue" && (delivery === "steered" || delivery === "restarted")) {
        degradedFrom = "queue";
        degradedReason = fallbackReason ?? "当前运行未接受排队模式";
      }
      let blockedByRequest = Boolean(record.pendingRequests?.length);
      if (!blockedByRequest && delivery === "steered") {
        const page = await this.callJson("t3_thread_read", { threadId, view: "messages", limit: 1, maxCharsPerItem: 256, runLimit: 1 }).catch(() => undefined);
        if (threadPage(page) && (page.thread?.pendingRequestCount ?? 0) > 0) blockedByRequest = true;
      }
      Object.assign(prior, { runId, messageId, delivery, state: "sent" });
      if (degradedFrom) {
        prior.degradedFrom = degradedFrom;
        if (degradedReason) prior.degradedReason = degradedReason;
      } else {
        delete prior.degradedFrom;
        delete prior.degradedReason;
      }
      if (delivery === "steered" && blockedByRequest) prior.blockedByRequest = true;
      else delete prior.blockedByRequest;
      if (delivery !== "queued") {
        record.runId = runId;
        this.unmarkSettledRun(record, runId);
      }
      const progressText = inputProgressText(prior);
      await this.records.report(record, { kind: "progress", text: progressText }, `sent:${inputId}`);
      await this.records.put(record);
      return degradedFrom ? { degradedNotice: progressText } : undefined;
    });
  }
  async inspectProgress(session: SessionRef): Promise<T3ThreadProgress | undefined> {
    return this.serial.run(session.id, async () => {
      const record = await this.require(session);
      const threadId = record.ref!.conversationId!;
      const listed = await this.all().catch(() => [] as ConnectorTool[]);
      const hasQueue = listed.some(tool => tool.name === "t3_queue");
      const hasConfigure = listed.some(tool => tool.name === "t3_thread_configure");
      const signal = AbortSignal.timeout(5000);
      const [msgRaw, actRaw, queueRaw, cfgRaw] = await Promise.all([
        this.callJson("t3_thread_read", { threadId, view: "messages", limit: 10, maxCharsPerItem: 2000, runLimit: 10 }, signal),
        this.callJson("t3_thread_read", { threadId, view: "activity", limit: 15, maxCharsPerItem: 500, runLimit: 10 }, signal).catch(() => undefined),
        hasQueue ? this.callJson("t3_queue", { action: "list", threadId, limit: 10 }, signal).catch(() => undefined) : undefined,
        hasConfigure ? this.callJson("t3_thread_configure", { threadId }, signal).catch(() => undefined) : undefined,
      ]);
      const msgPage = requireShape(msgRaw, threadPage, "T3 Code 返回的消息页无效");
      const thread = msgPage.thread ?? {};
      const actPage = threadPage(actRaw) ? actRaw : undefined;
      const queuedMessages: T3ThreadProgress["queuedMessages"] = [];
      if (isRecord(queueRaw) && isArray(queueRaw.items)) {
        for (const item of queueRaw.items) {
          if (!isRecord(item)) continue;
          const runId = typeof item.runId === "string" ? item.runId : typeof item.queuedRunId === "string" ? item.queuedRunId : undefined;
          const text = typeof item.text === "string" ? item.text.slice(0, 200) : typeof item.preview === "string" ? item.preview.slice(0, 200) : undefined;
          const status = typeof item.status === "string" ? item.status : undefined;
          queuedMessages.push({ ...(runId ? { runId } : {}), ...(text ? { text } : {}), ...(status ? { status } : {}) });
        }
      }
      const cfgSelection = isRecord(cfgRaw) ? normalizeT3ModelSelection(cfgRaw.modelSelection) : undefined;
      const modelSelection = cfgSelection ?? record.modelSelection;
      const runtimeMode = (isRecord(cfgRaw) && typeof cfgRaw.runtimeMode === "string" ? cfgRaw.runtimeMode : undefined) ?? record.runtimeMode;
      const recentActivity = (actPage?.items ?? [])
        .slice(-8)
        .map((item) => ({
          type: item.type,
          ...(item.status !== undefined ? { status: item.status } : {}),
          summary: (item.text ?? "").replace(/\s+/g, " ").trim().slice(0, 240) || item.type,
        }));
      const latestAssistant = (msgPage.items ?? []).findLast(item => item.type === "assistant_message" && item.text?.trim())?.text?.trim().slice(-600);
      const url = thread.link ?? record.ref?.url;
      return {
        assignee: this.id,
        threadId,
        ...(url ? { url } : {}),
        status: thread.status ?? "unknown",
        ...(thread.activeRunId !== undefined ? { activeRunId: thread.activeRunId } : {}),
        ...(thread.latestRunId !== undefined ? { latestRunId: thread.latestRunId } : {}),
        ...(modelSelection ? { modelSelection } : {}),
        ...(runtimeMode ? { runtimeMode } : {}),
        pendingRequestCount: thread.pendingRequestCount ?? 0,
        delegatedWaiting: this.hasDirectDelegatedWait(thread) || thread.status === "waiting",
        queuedMessages,
        recentRuns: (msgPage.recentRuns ?? []).slice(0, 10),
        recentActivity,
        ...(latestAssistant ? { latestAssistantMessage: latestAssistant } : {}),
      };
    });
  }
  async cancel(session: SessionRef, reason: string): Promise<void> {
    await this.serial.run(session.id, async () => {
      const record = await this.require(session);
      if (record.cancelled) return;
      await this.callJson("t3_thread_interrupt", { threadId: record.ref!.conversationId, ...(record.runId ? { runId: record.runId } : {}), stop: true, reason, clientRequestId: `deepbot:cancel:${record.assignmentId}` });
      record.cancelled = true; await this.records.put(record);
    });
  }
  async isSettled(session: SessionRef): Promise<boolean> {
    return this.serial.run(session.id, async () => {
      const record = await this.require(session);
      const current = await this.read(record);
      const thread = current.thread;
      if (!thread || thread.activeRunId || (thread.pendingRequestCount ?? 0) > 0) return false;
      if (this.hasDirectDelegatedWait(thread) || thread.status === "waiting") return false;
      const settlement = await this.inspectDelegatedSettlement(record, thread, current.messages, { persist: false });
      if (settlement.delegatedActive) return false;
      return !!thread.status && ["idle", "completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(thread.status);
    });
  }
  async respondRequest(session: SessionRef, reportId: string, input: { inputId: string; value: string; answers?: RemoteAnswers }): Promise<{ value: string; resolvedBy?: "self" | "t3" } | { error: string }> {
    return this.serial.run(session.id, async () => {
      const record = await this.require(session);
      if (record.cancelled) return { error: "派工已停止" };
      const pending = record.pendingRequests?.find(request => request.reportId === reportId);
      if (!pending) {
        const prior = await this.records.after(record);
        const selfReply = prior.find(entry => entry.id === `${record.assignmentId}:reply:${reportId}`);
        if (selfReply) return { value: selfReply.resolvedRequests?.[0]?.value ?? input.value, resolvedBy: "self" };
        const priorResolved = prior.find(entry => entry.resolvedRequests?.some(r => r.reportId === reportId));
        return { value: priorResolved?.resolvedRequests?.find(r => r.reportId === reportId)?.value ?? "T3 Code 已处理", resolvedBy: "t3" };
      }
      const threadId = record.ref!.conversationId!;
      try {
        await this.checkEnvironment();
        if (pending.kind === "question") {
          const requestIds = await this.questionIds(threadId);
          if (!requestIds.includes(pending.requestId)) {
            const actual = await this.readResolvedQuestionAnswer(threadId, pending).catch(() => undefined);
            const value = actual ? `在 T3 Code 选择：${actual}` : "T3 Code 已处理";
            if (record.pendingRequests) record.pendingRequests = record.pendingRequests.filter(entry => entry.reportId !== reportId);
            const unresolved = await this.records.unresolved(record, [reportId]);
            if (unresolved.length) {
              await this.records.report(record, { kind: "progress", text: "T3 Code 已更新待回复请求", resolvedRequests: unresolved.map(id => ({ reportId: id, value })) }, `t3-resolved:${fingerprint(unresolved, 24)}`);
            }
            await this.records.put(record);
            return { value, resolvedBy: "t3" };
          }
          const questions = await this.readQuestion(threadId, pending.requestId);
          const answers = validateT3Answers(questions, input.answers);
          const result = await this.callJson(PENDING_TOOL, { action: "respond", threadId, requestId: pending.requestId, answers });
          if (!isRecord(result) || !number(result.sequence)) throw new Error("T3 Code 未确认收到答复");
        } else if (pending.kind === "approval" && this.approval) {
          const projection = await this.approval.projection(threadId);
          const request = liveApprovals(projection, this.ownedRuns(record)).find(({ item }) => item.requestId === pending.requestId);
          if (!request) return { value: "T3 Code 已处理或请求已失效", resolvedBy: "t3" };
          const value = input.value === "批准" ? "批准" : input.value === "拒绝" ? "拒绝" : undefined;
          if (!value || !request.options.includes(value)) return { error: "T3 Code 审批选项已变化，请打开 T3 Code 处理" };
          await this.checkEnvironment();
          await this.approval.respond(threadId, pending.requestId, `deepbot:reply:${input.inputId}`, value === "批准" ? "accept" : "decline");
        } else return { error: "请打开 T3 Code 处理此请求" };
      } catch (error) {
        return { error: errorMessage(error) };
      }
      await this.records.report(record, { kind: "progress", text: "T3 Code 已收到答复", resolvedRequests: [{ reportId, value: input.value }] }, `reply:${reportId}`);
      if (record.pendingRequests) record.pendingRequests = record.pendingRequests.filter(entry => entry.reportId !== reportId);
      await this.records.put(record);
      return { value: input.value, resolvedBy: "self" };
    });
  }
  async reattach(session: SessionRef): Promise<"alive" | "lost"> {
    const record = await this.records.get(session.id);
    if (!record?.ref || record.ref.assignee !== session.assignee || session.assignee !== this.id || record.ref.conversationId !== session.conversationId) return "lost";
    try { const current = await this.read(record); return current.thread?.threadId === record.ref.conversationId ? "alive" : "lost"; }
    catch (error) {
      // Transport errors are not proof the remote execution disappeared.
      if (/thread_not_found|not found|不存在|unknown thread/i.test(errorMessage(error))) return "lost";
      throw error;
    }
  }
  async buffered(session: SessionRef, cursor?: string): Promise<Report[]> {
    if (!this.records.boardBacked) return [];
    const record = await this.records.get(session.id);
    if (!record?.ref || record.ref.assignee !== session.assignee || record.ref.conversationId !== session.conversationId) return [];
    // Legacy queue slots need a remote reconciliation before their apparent terminal failure is interpreted.
    if (record.inputs.some(input => input.state === "sent" && !input.delivery && input.runId !== record.firstRunId)) return [];
    return this.replay(record, cursor);
  }
  private async replay(record: T3Record, cursor?: string) {
    const obsolete = new Set(record.inputs.filter(input => input.delivery === "unconfirmed").map(input => `${record.assignmentId}:ended:${input.runId}:cancelled`));
    return (await this.records.after(record, cursor)).filter(report =>
      !obsolete.has(report.id) && (report.kind !== "ready" || hasNonBlankText(report.text)));
  }
  async *events(session: SessionRef, cursor?: string): AsyncIterable<Report> {
    const record = await this.serial.run(session.id, async () => {
      const current = await this.require(session);
      if (!current.cancelled && Date.now() - (this.lastPoll.get(session.id) ?? 0) >= (this.options.pollMs ?? 1500)) {
        let result = await this.read(current);
        this.lastPoll.set(session.id, Date.now());
        if (result.thread?.link && current.ref) current.ref.url = result.thread.link;
        let thread = result.thread ?? {};
        let messages = result.messages;
        let runs = result.recentRuns ?? [];
        for (const input of current.inputs) {
          if (!input.runId || input.state !== "sent") continue;
          const previousDelivery = input.delivery;
          const run = runs.find(candidate => candidate.runId === input.runId);
          if (input.delivery === "queued") {
            const message = messages.find(item => item.type === "user_message" && item.messageId === input.messageId);
            if (message?.runId && (message.runId !== input.runId || run?.status !== "queued")) {
              input.delivery = message.runId === input.runId ? "started" : "steered";
              input.runId = message.runId;
              this.unmarkSettledRun(current, message.runId);
              if (input.delivery === "steered" && (thread.pendingRequestCount ?? 0) > 0) input.blockedByRequest = true;
            } else if (failedStatus(run?.status)) input.delivery = "unconfirmed";
          } else if (!input.delivery && input.runId !== current.firstRunId && run?.status === "cancelled" && run.startedAt === null) {
            // Old records kept only the queued run ID, without a message identity.
            input.delivery = "unconfirmed";
          }
          if (input.delivery && input.delivery !== previousDelivery) {
            await this.records.report(current, { kind: "progress", text: inputProgressText(input) }, `delivery:${input.inputId}`);
          }
        }
        const settlement = await this.inspectDelegatedSettlement(current, thread, messages, { persist: true });
        const staleTarget = !settlement.delegatedActive && settlement.targetRunId && settlement.targetStatus &&
          runs.find(candidate => candidate.runId === settlement.targetRunId)?.status !== settlement.targetStatus;
        if (settlement.adoptedAny || staleTarget) {
          result = await this.read(current);
          if (result.thread?.link && current.ref) current.ref.url = result.thread.link;
          thread = result.thread ?? {};
          messages = result.messages;
          runs = result.recentRuns ?? [];
        }
        await this.syncRequests(current, thread);
        if ((thread.pendingRequestCount ?? 0) === 0 && !current.pendingRequests?.length) {
          for (const input of current.inputs) delete input.blockedByRequest;
        }
        const owned = this.ownedRuns(current);
        let activeRunId = thread.activeRunId && owned.has(thread.activeRunId) ? thread.activeRunId : undefined;
        // recentRuns is newest first. Only runs linked to this assignment can provide its result.
        const runId = !settlement.delegatedActive && settlement.targetRunId && owned.has(settlement.targetRunId)
          ? settlement.targetRunId
          : (activeRunId ?? runs.find(run => owned.has(run.runId))?.runId ?? [...owned].at(-1));
        if (runId) current.runId = runId;
        let exact = messages.filter(item => !runId || item.runId === runId);
        let lastAssistant = exact.findLast(item => item.type === "assistant_message");
        let run = runs.find(item => item.runId === runId);
        let status = run?.status ?? (runId && thread.latestRunId !== runId ? undefined : thread.status);
        const queued = current.inputs.some(input => input.delivery === "queued");
        const lastInput = current.inputs.at(-1);
        const delivery = queued ? "queued" : lastInput?.delivery;
        const supplementText = queued ? deliveryText.queued : (lastInput ? inputProgressText(lastInput) : "");
        const supplement = supplementText ? `${supplementText}\n` : "";
        let waitingWithoutRequest = (thread.pendingRequestCount ?? 0) === 0 && thread.status === "waiting";
        let delegatedWaiting = settlement.delegatedActive || waitingWithoutRequest;
        let settled = !activeRunId && !queued && !delegatedWaiting;
        const threadId = current.ref!.conversationId!;
        const terminalKeyOf = (
          targetThread: ThreadSummary,
          targetStatus: string | null | undefined,
          targetAssistant: TimelineItem | undefined,
        ) => `${runId ?? targetThread.latestRunId ?? ""}:${targetStatus ?? ""}:${targetThread.itemCount ?? ""}:${targetAssistant?.position ?? ""}`;
        if ((thread.pendingRequestCount ?? 0) === 0 && settled && (status === "completed" || failedStatus(status))) {
          const lastKey = lastAssistant ? timelineItemKey(lastAssistant) : undefined;
          const needsRefresh = result.usedCache &&
            (!lastAssistant || !lastKey || !result.freshKeys.has(lastKey) || !hasNonBlankText(lastAssistant.text));
          const terminalKey = terminalKeyOf(thread, status, lastAssistant);
          if (needsRefresh && this.terminalRefreshed.get(threadId) !== terminalKey) {
            result = lastAssistant?.position != null
              ? await this.read(current, { rewindTo: Math.max(-1, lastAssistant.position - 1) })
              : await this.read(current, { fresh: true });
            if (result.thread?.link && current.ref) current.ref.url = result.thread.link;
            thread = result.thread ?? {};
            messages = result.messages;
            runs = result.recentRuns ?? [];
            activeRunId = thread.activeRunId && owned.has(thread.activeRunId) ? thread.activeRunId : undefined;
            exact = messages.filter(item => !runId || item.runId === runId);
            lastAssistant = exact.findLast(item => item.type === "assistant_message");
            run = runs.find(item => item.runId === runId);
            status = run?.status ?? (runId && thread.latestRunId !== runId ? undefined : thread.status);
            waitingWithoutRequest = (thread.pendingRequestCount ?? 0) === 0 && thread.status === "waiting";
            delegatedWaiting = settlement.delegatedActive || waitingWithoutRequest;
            settled = !activeRunId && !queued && !delegatedWaiting;
            const refreshedWriting = Boolean(lastAssistant?.status && lastAssistant.status !== "completed");
            if (settled && !refreshedWriting && (hasNonBlankText(lastAssistant?.text) || failedStatus(status))) {
              this.terminalRefreshed.set(threadId, terminalKeyOf(thread, status, lastAssistant));
            }
          } else if (!needsRefresh && !(lastAssistant?.status && lastAssistant.status !== "completed") && (hasNonBlankText(lastAssistant?.text) || failedStatus(status))) {
            this.terminalRefreshed.set(threadId, terminalKey);
          }
        }
        const lastAssistantWriting = Boolean(lastAssistant?.status && lastAssistant.status !== "completed");
        let last = exact.findLast(item => item.type === "assistant_message" && hasNonBlankText(item.text));
        if ((thread.pendingRequestCount ?? 0) === 0 && settled && !lastAssistantWriting && (status === "completed" || failedStatus(status)) && last?.textTruncated) {
          last = await this.hydrateItemText(threadId, last);
        }
        const lastText = hasNonBlankText(last?.text) ? last.text : undefined;
        const externalUrl = current.ref?.url;
        if ((thread.pendingRequestCount ?? 0) === 0) {
          if (settled && !lastAssistantWriting && status === "completed" && lastText) {
            const text = delivery === "unconfirmed" ? supplement + lastText : lastText;
            await this.records.report(current, { kind: "ready", text, evidence: [{ ...(externalUrl ? { url: externalUrl } : {}), text: `T3 Code 运行 ${runId ?? thread.latestRunId} 的完成汇报；尚需 Bot 验收` }], ...(externalUrl ? { externalUrl } : {}) }, `ready:${runId ?? thread.latestRunId}:${fingerprint(text, 24)}`);
          } else if (settled && failedStatus(status)) {
            await this.records.report(current, { kind: "failed", text: `${supplement}T3 Code 执行结束：${status}${lastText ? `\n${lastText}` : ""}`, ...(externalUrl ? { externalUrl } : {}) }, `ended:${runId}:${status}`);
          } else {
            const progress = lastText
              ? lastText.slice(-1000)
              : activeRunId
                ? `T3 Code：${status ?? thread.status ?? "执行中"}`
                : delegatedWaiting
                  ? "T3 Code：子智能体执行中"
                  : `T3 Code：${status ?? thread.status ?? "执行中"}`;
            await this.records.report(current, { kind: "progress", text: supplement + progress, ...(externalUrl ? { externalUrl } : {}) }, `progress:${fingerprint([thread.status, thread.itemCount, delegatedWaiting, supplement, progress], 24)}`);
          }
        }
        await this.records.put(current);
      }
      return current;
    });
    yield* await this.replay(record, cursor);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.approval?.close();
    const remote = this.options.remote;
    await this.activeClient?.close(remote ? () => this.checkRemoteIdentity(remote.environmentId, AbortSignal.timeout(1000), true) : undefined);
  }
  private hasDirectDelegatedWait(thread: ThreadSummary): boolean {
    return thread.blockedOnThreadWait === true || (thread.pendingBackgroundTasks?.length ?? 0) > 0;
  }
  private isUnconfirmedRun(record: T3Record, runId: string): boolean {
    return record.inputs.some(input => input.runId === runId && input.delivery === "unconfirmed");
  }
  private unmarkSettledRun(record: T3Record, runId: string) {
    if (record.settledRuns?.includes(runId)) {
      record.settledRuns = record.settledRuns.filter(id => id !== runId);
    }
  }
  private isContinuationCandidate(record: T3Record, messages: readonly TimelineItem[], runId: string | null | undefined): runId is string {
    if (!runId || this.isUnconfirmedRun(record, runId)) return false;
    return !messages.some(item =>
      item.type === "user_message" &&
      item.runId === runId &&
      !record.inputs.some(input => input.messageId && input.messageId === item.messageId));
  }
  private adoptRun(record: T3Record, runId: string | null | undefined): boolean {
    if (!runId || this.isUnconfirmedRun(record, runId)) return false;
    if (this.ownedRuns(record).has(runId)) return false;
    record.adoptedRuns = [...(record.adoptedRuns ?? []), runId];
    return true;
  }
  private async inspectDelegatedSettlement(
    record: T3Record,
    thread: ThreadSummary,
    messages: readonly TimelineItem[],
    options: { persist: boolean },
  ): Promise<{ delegatedActive: boolean; adoptedAny: boolean; targetRunId?: string; targetStatus?: string }> {
    let delegatedActive = this.hasDirectDelegatedWait(thread);
    const supportsWait = (await this.all()).some(tool => tool.name === WAIT_TOOL);
    if (!supportsWait) return { delegatedActive, adoptedAny: false };
    const threadId = record.ref!.conversationId!;
    const settledSet = new Set(record.settledRuns ?? []);
    const anchors = [...new Set([record.runId, record.firstRunId].filter((id): id is string => !!id && !settledSet.has(id)))];
    let adoptedAny = false;
    let targetRunId: string | undefined;
    let targetStatus: string | undefined;
    for (const rootAnchor of anchors) {
      let target = rootAnchor;
      const chain = [rootAnchor];
      for (let hop = 0; hop < 8; hop++) {
        if (settledSet.has(target)) {
          if (!delegatedActive) for (const id of chain) settledSet.add(id);
          break;
        }
        const raw = await this.callJson(WAIT_TOOL, {
          threadId, runId: target, timeoutMs: 1, untilDelegatedWorkSettled: true,
        }, AbortSignal.timeout(3500));
        const wait = requireShape(raw, threadWaitResult, "T3 Code 返回的线程等待状态无效");
        if (wait.timedOut) {
          delegatedActive = true;
          const candidate = thread.activeRunId ?? ((thread.pendingRequestCount ?? 0) > 0 ? thread.latestRunId : undefined);
          if (this.isContinuationCandidate(record, messages, candidate)) {
            if (options.persist && this.adoptRun(record, candidate)) adoptedAny = true;
            target = candidate;
          }
          if (rootAnchor === anchors[0]) targetRunId = target;
          break;
        }
        const resolvedId = wait.resultRun?.runId ?? wait.runId;
        if (resolvedId && resolvedId !== target && !this.isUnconfirmedRun(record, resolvedId)) {
          if (options.persist && this.adoptRun(record, resolvedId)) adoptedAny = true;
          target = resolvedId;
          chain.push(resolvedId);
          targetRunId = resolvedId;
          targetStatus = wait.resultRun?.status ?? wait.status ?? undefined;
          if (settledSet.has(resolvedId)) {
            if (!delegatedActive) for (const id of chain) settledSet.add(id);
            break;
          }
          continue;
        }
        if (!delegatedActive) for (const id of chain) settledSet.add(id);
        if (!targetRunId && rootAnchor === anchors[0]) {
          targetRunId = resolvedId ?? target;
          targetStatus = wait.resultRun?.status ?? wait.status ?? undefined;
        }
        break;
      }
    }
    if (options.persist && settledSet.size) record.settledRuns = [...settledSet];
    return {
      delegatedActive,
      adoptedAny,
      ...(targetRunId ? { targetRunId } : {}),
      ...(targetStatus ? { targetStatus } : {}),
    };
  }
  private ownedRuns(record: T3Record) {
    const runs = new Set([record.firstRunId, record.runId, ...(record.adoptedRuns ?? []), ...record.inputs.map(input => input.runId)].filter((id): id is string => !!id));
    for (const input of record.inputs) {
      if (input.runId && input.delivery === "unconfirmed") runs.delete(input.runId);
    }
    return runs;
  }
  private async questionIds(threadId: string): Promise<string[]> {
    const result = await this.callJson(PENDING_TOOL, { action: "list", threadId });
    if (!isRecord(result) || !arrayOf(string)(result.requestIds)) throw new Error("T3 Code 未返回待答复的问题");
    return result.requestIds;
  }
  private async readQuestion(threadId: string, requestId: string) {
    const result = await this.callJson(PENDING_TOOL, { action: "read", threadId, requestId });
    return isRecord(result) && result.requestId === requestId ? t3Questions(result.questions) : [];
  }
  private async readActivity(threadId: string) {
    const raw = await this.callJson("t3_thread_read", { threadId, view: "activity", limit: 100, maxCharsPerItem: 20_000 }).catch(() => undefined);
    return threadPage(raw) ? raw.items ?? [] : [];
  }
  private async readResolvedQuestionAnswer(threadId: string, entry: PendingRequest, items?: Awaited<ReturnType<T3CodeConnector["readActivity"]>>): Promise<string | undefined> {
    const activity = items ?? await this.readActivity(threadId);
    const encodedReq = encodeURIComponent(entry.requestId);
    let expectedQuestions = entry.questions;
    for (const item of activity) {
      if (item.type !== "user_input_request") continue;
      const itemId = item.itemId ?? "";
      let decodedItemId = itemId;
      try { decodedItemId = decodeURIComponent(itemId); } catch {}
      if (itemId !== `turn-item:runtime-request:${encodedReq}` && !itemId.includes(entry.requestId) && !decodedItemId.includes(entry.requestId)) continue;
      const parsed = parseJsonRecordOrArray(item.text);
      if (isRecord(parsed)) {
        if (!expectedQuestions && isArray(parsed.questions)) expectedQuestions = t3Questions(parsed.questions);
        if (isRecord(parsed.answers)) {
          const formatted = formatResolvedT3Answers(parsed.answers, expectedQuestions);
          if (formatted) return formatted;
        }
      } else if (!expectedQuestions && isArray(parsed)) {
        expectedQuestions = t3Questions(parsed);
      }
    }
    const nativeId = /:native-request:([^:]+):/.exec(entry.requestId)?.[1];
    for (let i = activity.length - 1; i >= 0; i--) {
      const item = activity[i]!;
      if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
      const parsed = parseJsonRecordOrArray(item.text);
      if (!isRecord(parsed) || !isRecord(parsed.output) || !isRecord(parsed.output.answers)) continue;
      const itemId = item.itemId ?? "";
      const nativeMatch = Boolean(nativeId && itemId.includes(nativeId)) || itemId === `turn-item:dynamic:${entry.requestId}` || parsed.requestId === entry.requestId;
      const questions = expectedQuestions ?? (isArray(parsed.output.questions) ? t3Questions(parsed.output.questions)
        : isRecord(parsed.input) && isArray(parsed.input.questions) ? t3Questions(parsed.input.questions) : undefined);
      const answerKeys = Object.keys(parsed.output.answers);
      const questionMatch = Boolean(questions?.length && questions.some(q => answerKeys.includes(q.id) || answerKeys.includes(q.question)));
      if (!nativeMatch && !questionMatch) continue;
      const formatted = formatResolvedT3Answers(parsed.output.answers, questions);
      if (formatted) return formatted;
    }
    return undefined;
  }
  private async syncRequests(record: T3Record, thread: { pendingRequestCount?: number; activeRunId?: string | null; latestRunId?: string | null }) {
    const waiting = (thread.pendingRequestCount ?? 0) > 0;
    const previous = record.pendingRequests ?? [];
    const runs = this.ownedRuns(record);
    const runId = thread.activeRunId ?? thread.latestRunId;
    const threadId = record.ref!.conversationId!;
    const externalUrl = record.ref!.url;
    const link = externalUrl ? { externalUrl } : {};
    const executor: ApprovalExecutorMeta = {
      kind: "t3",
      assignee: this.id,
      label: this.name,
      ...(this.options.remote ? { machine: this.options.remote.name } : {}),
    };
    const pending: PendingRequest[] = [];
    const handled = 0;
    if (waiting && runId && runs.has(runId)) {
      const supportsQuestions = (await this.all()).some(tool => tool.name === PENDING_TOOL);
      if (supportsQuestions) {
        const ids = await this.questionIds(threadId).catch(() => undefined);
        if (!ids) pending.push(...previous.filter(request => request.kind === "question"));
        else for (const requestId of ids) {
          const existing = previous.find(request => request.requestId === requestId && request.kind === "question");
          if (existing) { pending.push(existing); continue; }
          // A question can be answered in T3 between listing it and reading its content.
          const questions = await this.readQuestion(threadId, requestId).catch(() => []);
          if (!questions.length) continue;
          const report = await this.records.report(record, {
            kind: "question", text: questions.length === 1 ? questions[0]!.question : "T3 Code 有几个问题要确认",
            remoteRequest: { kind: "question", questions, executor }, ...link,
          }, `t3-question:${requestId}`);
          pending.push({ kind: "question", requestId, reportId: report.id, questions });
        }
      }
      const approval = this.approval;
      const projection = approval && await this.checkEnvironment()
        .then(() => approval.projection(threadId)).catch(() => undefined);
      if (!projection) pending.push(...previous.filter(request => request.kind === "approval"));
      if (approval && projection) for (const request of liveApprovals(projection, runs)) {
        const requestId = request.item.requestId;
        const existing = previous.find(entry => entry.requestId === requestId && entry.kind === "approval");
        if (existing) { pending.push(existing); continue; }
        const action = approvalAction(request);
        const workspace = projection.thread.worktreePath ?? record.projectRoot ?? record.brief.cwd;
        const approvalContext = await this.options.activeApprovalContext?.(record.assignmentId);
        const permissions = approvalContext?.permissions ?? await this.options.activePermissions?.(record.assignmentId);
        const risk = await assessT3ApprovalRisk(request, executor, {
          brief: record.brief,
          workspace,
          approvalContext,
          permissions,
        });
        if (this.options.remote) {
          risk.hardBlocked = true;
          if (!risk.reasons.includes("远端 T3 Code 权限审批需由用户本人确认")) {
            risk.reasons.push("远端 T3 Code 权限审批需由用户本人确认");
          }
        }
        const report = await this.records.report(record, {
          kind: "permission",
          text: `T3 Code 请求${action.description}`,
          action,
          remoteRequest: { kind: "approval", options: request.options, executor, risk, singleShotOnly: true },
          ...link,
        }, `t3-approval:${requestId}`);
        pending.push({ kind: "approval", requestId, reportId: report.id });
      }
    }
    if (waiting && (thread.pendingRequestCount ?? 0) > pending.length + handled) {
      const existing = previous.find(request => request.kind === "external");
      if (existing) pending.push(existing);
      else {
        const activity = await this.callJson("t3_thread_read", { threadId, view: "activity", limit: 50, maxCharsPerItem: 2000 }).catch(() => undefined);
        const item = threadPage(activity) ? activity.items?.find(candidate => candidate.type === "approval_request" && candidate.status === "waiting" && candidate.runId === runId) : undefined;
        const requestId = `wait:${runId}:${this.records.length(record)}`;
        const report = await this.records.report(record, {
          kind: "permission", text: "请在 T3 Code 处理待回复请求", remoteRequest: { kind: "external", executor }, ...link,
          ...(typeof item?.text === "string" && item.text ? { action: { kind: "command", description: item.text } } : {}),
        }, requestId);
        pending.push({ kind: "external", requestId, reportId: report.id });
      }
    }
    record.pendingRequests = pending;
    const resolved = previous.filter(entry => !pending.some(request => request.reportId === entry.reportId)).map(entry => entry.reportId);
    // Close the count-based cards left by older versions when a fresh poll can replace or clear them.
    const newResolutions = await this.records.unresolved(record, resolved);
    if (newResolutions.length) {
      const resolvedQuestionEntries = newResolutions
        .map(reportId => previous.find(entry => entry.reportId === reportId && entry.kind === "question"))
        .filter((entry): entry is PendingRequest => !!entry);
      const activity = resolvedQuestionEntries.length ? await this.readActivity(threadId) : [];
      const resolvedItems = await Promise.all(newResolutions.map(async reportId => {
        const entry = previous.find(candidate => candidate.reportId === reportId);
        if (entry?.kind === "question") {
          const answer = await this.readResolvedQuestionAnswer(threadId, entry, activity);
          if (answer) return { reportId, value: `在 T3 Code 选择：${answer}` };
        }
        return { reportId, value: waiting ? "请查看当前 T3 Code 请求" : "T3 Code 已处理" };
      }));
      await this.records.report(record, {
        kind: "progress", text: "T3 Code 已更新待回复请求",
        resolvedRequests: resolvedItems,
      }, `t3-resolved:${fingerprint(newResolutions, 24)}`);
    }
  }
  private async require(session: SessionRef): Promise<T3Record> {
    if (session.assignee !== this.id) throw new Error("派活对象不匹配");
    const record = await this.records.get(session.id);
    if (!record?.ref || record.ref.conversationId !== session.conversationId) throw new Error("T3 Code 派工记录不存在");
    return record;
  }
  private async hydrateItemText(threadId: string, item: TimelineItem): Promise<TimelineItem> {
    if (!item.textTruncated || !item.itemId || typeof item.nextTextOffset !== "number") return item;
    let text = item.text ?? "";
    let offset = item.nextTextOffset;
    let truncated = Boolean(item.textTruncated);
    // Bound continuation reads so a misbehaving server cannot loop indefinitely.
    for (let chunk = 0; chunk < 50 && truncated; chunk++) {
      const page = requireShape(
        await this.callJson("t3_thread_read", {
          threadId,
          itemId: item.itemId,
          textOffset: offset,
          maxCharsPerItem: 20_000,
        }),
        threadPage,
        "T3 Code 返回的消息页无效",
      );
      const next = (page.items ?? []).find(candidate => candidate.itemId === item.itemId) ?? page.items?.[0];
      if (!next?.text) break;
      text += next.text;
      truncated = Boolean(next.textTruncated);
      if (!truncated) break;
      if (typeof next.nextTextOffset !== "number" || next.nextTextOffset <= offset) break;
      offset = next.nextTextOffset;
    }
    const hydrated: TimelineItem = {
      ...item,
      text,
      textTruncated: truncated,
      nextTextOffset: truncated ? offset : null,
    };
    const cached = this.readCache.get(threadId);
    const key = timelineItemKey(hydrated);
    if (cached && key) {
      const idx = cached.messages.findIndex(candidate => timelineItemKey(candidate) === key);
      if (idx >= 0) cached.messages[idx] = hydrated;
    }
    return hydrated;
  }
  private async read(record: T3Record, options?: { fresh?: boolean; rewindTo?: number }): Promise<{
    thread?: ThreadSummary | null;
    items?: TimelineItem[];
    recentRuns?: { runId: string; status: string; startedAt?: string | null }[];
    hasMore?: boolean;
    nextPosition?: number | null;
    messages: TimelineItem[];
    usedCache: boolean;
    freshKeys: Set<string>;
  }> {
    const threadId = record.ref!.conversationId!;
    const args = { threadId, view: "messages", limit: 100, maxCharsPerItem: 20_000, runLimit: 50 };
    if (options?.fresh) this.readCache.delete(threadId);
    const stored = options?.fresh ? undefined : this.readCache.get(threadId);
    let baseCached: { afterPosition: number; itemCount: number; messages: TimelineItem[] } | undefined;
    if (stored && options?.rewindTo !== undefined) {
      if (options.rewindTo >= 0) {
        const startAfter = Math.min(stored.afterPosition, options.rewindTo);
        baseCached = {
          afterPosition: startAfter,
          itemCount: stored.itemCount,
          messages: stored.messages.filter(item => item.position != null && item.position <= startAfter),
        };
      }
    } else {
      baseCached = stored;
    }
    const usedCache = Boolean(baseCached);
    let afterPosition = baseCached ? baseCached.afterPosition : -1;
    const baseMessages: TimelineItem[] = baseCached ? [...baseCached.messages] : [];
    const messages: TimelineItem[] = [...baseMessages];
    const seenIndex = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
      const key = timelineItemKey(messages[i]!);
      if (key) seenIndex.set(key, i);
    }
    const fetchedMessages: TimelineItem[] = [];
    const freshKeys = new Set<string>();
    // Advance cache watermark only across contiguous finalized items so streaming replies are always re-read in-place.
    for (;;) {
      const page = requireShape(await this.callJson("t3_thread_read", { ...args, afterPosition }), threadPage, "T3 Code 返回的消息页无效");
      const rolledBack = page.thread?.status === "rolled_back" ||
        (baseCached && page.thread?.itemCount !== undefined && page.thread.itemCount < baseCached.itemCount) ||
        (baseCached && page.nextPosition != null && page.nextPosition < baseCached.afterPosition);
      if (baseCached && rolledBack) {
        this.readCache.delete(threadId);
        this.terminalRefreshed.delete(threadId);
        return this.read(record, { fresh: true });
      }
      for (const item of page.items ?? []) {
        if (item.type !== "user_message" && item.type !== "assistant_message") continue;
        fetchedMessages.push(item);
        const key = timelineItemKey(item);
        if (key) freshKeys.add(key);
        if (key && seenIndex.has(key)) {
          messages[seenIndex.get(key)!] = item;
        } else {
          if (key) seenIndex.set(key, messages.length);
          messages.push(item);
        }
      }
      if (messages.length > 10_000) throw new Error("T3 Code 消息数量超过同步上限");
      if (!page.hasMore) {
        if (page.thread?.status === "rolled_back") {
          this.readCache.delete(threadId);
        } else {
          let safeAfter = baseCached ? baseCached.afterPosition : -1;
          const committed: TimelineItem[] = [...baseMessages];
          const committedIndex = new Map<string, number>();
          for (let i = 0; i < committed.length; i++) {
            const key = timelineItemKey(committed[i]!);
            if (key) committedIndex.set(key, i);
          }
          const activeRun = page.thread?.activeRunId;
          for (const item of fetchedMessages) {
            if (!isCacheableTimelineItem(item, activeRun)) break;
            const key = timelineItemKey(item);
            if (key && committedIndex.has(key)) {
              committed[committedIndex.get(key)!] = item;
            } else {
              if (key) committedIndex.set(key, committed.length);
              committed.push(item);
            }
            safeAfter = Math.max(safeAfter, item.position!);
          }
          if (safeAfter >= 0) {
            this.readCache.set(threadId, {
              afterPosition: safeAfter,
              itemCount: page.thread?.itemCount ?? committed.length,
              messages: committed,
            });
          } else {
            this.readCache.delete(threadId);
          }
        }
        return { ...page, messages, usedCache, freshKeys };
      }
      if (page.nextPosition == null || page.nextPosition <= afterPosition) throw new Error("T3 Code 返回的消息分页游标无效");
      afterPosition = page.nextPosition;
    }
  }
  private async projectPage(cursor: number, signal?: AbortSignal) {
    const response = await this.callJson(PROJECT_TOOL, { cursor, limit: 100 }, signal);
    return requireShape(response, projectPage, "T3 Code 返回的项目列表无效");
  }
  async projects(signal?: AbortSignal) {
    let cursor: number | null | undefined = 0;
    const seen = new Set<number>();
    const projects: T3Project[] = [];
    while (cursor != null) {
      if (seen.has(cursor) || seen.size >= 100) throw new Error("T3 Code 返回的项目分页游标无效或项目过多");
      seen.add(cursor);
      const page = await this.projectPage(cursor, signal);
      projects.push(...page.projects.map(({ id, workspaceRoot, title, defaultModelSelection }) => {
        const selection = normalizeT3ModelSelection(defaultModelSelection);
        return {
          id,
          workspaceRoot,
          ...(title ? { title } : {}),
          ...(selection ? { defaultModelSelection: selection } : {}),
        };
      }));
      cursor = page.nextCursor;
    }
    return projects;
  }
  private async resolveProject(cwd: string, projectId?: string) {
    const projects = await this.projects(this.options.remote ? AbortSignal.timeout(10_000) : undefined);
    if (projectId) {
      const project = projects.find(entry => entry.id === projectId);
      if (!project) throw new Error("所选执行器上找不到指定的 T3 Code 项目");
      return project;
    }
    const matching = projects.filter(project => within(resolve(project.workspaceRoot), resolve(cwd)));
    const result = matching.sort((left, right) => right.workspaceRoot.length - left.workspaceRoot.length)[0];
    if (!result) throw new Error(this.options.remote
      ? `所选执行器上没有匹配目录的项目：${cwd}。请先查询此执行器的项目，再指定项目派工`
      : `工作目录尚未登记为 T3 Code 项目：${cwd}。可先用 T3 的 t3_project_create 登记`);
    return result;
  }
}
