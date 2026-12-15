import type { ActiveApprovalContext } from "../policy/approval-policy.ts";
import type {
  ApprovalExecutorMeta,
  Brief,
  ConnectorStatus,
  DispatchCapabilities,
  OpenCodeModelRequest,
  OpenCodeModelSelection,
  Permissions,
  RemoteAnswers,
  RemoteQuestion,
  Report,
  SessionRef,
  T3ThreadProgress,
  WorkInputDelivery,
} from "../protocol.ts";
import { errorMessage } from "../wire-values.ts";
import { fingerprint } from "../work/ledger.ts";
import { writeOpenCodeSettings } from "./config.ts";
import {
  assessOpenCodeApprovalRisk,
  openCodeApprovalAction,
  openCodeFormQuestions,
  toOpenCodeFormAnswer,
} from "./opencode-approvals.ts";
import {
  OpenCodeClient,
  OpenCodeHttpError,
  hasOpenCodeModelRequest,
  normalizeOpenCodeUrl,
  openOpenCodeDesktopSession,
  resolveOpenCodeEndpoint,
  resolveOpenCodeModelRequest,
  toOpenCodeModelEntries,
  type OpenCodeEndpoint,
  type OpenCodeFormInfo,
  type OpenCodeMessage,
  type OpenCodeModelInfo,
  type OpenCodeSessionInfo,
  type OpenCodeV2Event,
} from "./opencode-client.ts";
import { briefText, type Connector, type DispatchInput, type DispatchPort, type DispatchSendResult } from "./port.ts";
import { DurableRecords, KeyedSerial } from "./support.ts";

type OpenCodeInputRecord = {
  inputId: string;
  text: string;
  state: "sending" | "sent";
  messageId?: string;
  requestedDelivery?: WorkInputDelivery;
  actualDelivery?: "steer" | "queue";
};

type OpenCodePendingRequest =
  | { kind: "approval"; requestId: string; reportId: string }
  | { kind: "question"; requestId: string; reportId: string; form: OpenCodeFormInfo; questions: RemoteQuestion[] };

export type OpenCodeRecord = {
  assignmentId: string;
  brief: Brief;
  ref?: SessionRef;
  sessionId?: string;
  initialPromptSent?: boolean;
  desktopOpened?: boolean;
  initialMessageId?: string;
  lastSentMessageId?: string;
  lastSettledIdleId?: string;
  modelSelection?: OpenCodeModelSelection;
  cancelled?: boolean;
  inputs: OpenCodeInputRecord[];
  pendingRequests?: OpenCodePendingRequest[];
  reports: Report[];
};

const CAPABILITIES: DispatchCapabilities = {
  steer: true,
  cancel: true,
  reattach: true,
  permissionRelay: true,
  stream: true,
};

function extractAssistantText(messages: readonly OpenCodeMessage[], latestIdleIndex: number): string {
  // Messages from GET /api/session/{id}/message?order=desc are newest-first.
  // Collect assistant text chunks belonging to the turn that ended at latestIdleIndex.
  const chunks: string[] = [];
  for (let i = latestIdleIndex + 1; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.type === "idle" || msg.type === "user") break;
    if (msg.type === "assistant" && "content" in msg && Array.isArray(msg.content)) {
      const texts = msg.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text.trim())
        .filter(Boolean);
      if (texts.length) chunks.unshift(texts.join("\n"));
    }
  }
  return chunks.join("\n\n").trim();
}

function summarizeRecentActivity(messages: readonly OpenCodeMessage[]): T3ThreadProgress["recentActivity"] {
  const items: T3ThreadProgress["recentActivity"] = [];
  for (const msg of [...messages].reverse()) {
    if (msg.type !== "assistant" || !("content" in msg) || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part.type === "tool") {
        const inputPreview = part.state.input ? JSON.stringify(part.state.input).slice(0, 140) : "";
        items.push({
          type: `tool:${part.name}`,
          status: part.state.status,
          summary: `${part.name}${inputPreview ? ` ${inputPreview}` : ""}`.slice(0, 240),
        });
      } else if (part.type === "text" && part.text.trim()) {
        items.push({
          type: "assistant_text",
          summary: part.text.replace(/\s+/g, " ").trim().slice(0, 240),
        });
      }
    }
  }
  return items.slice(-8);
}

function latestProgressSnippet(messages: readonly OpenCodeMessage[]): string | undefined {
  for (const msg of messages) {
    if (msg.type !== "assistant" || !("content" in msg) || !Array.isArray(msg.content)) continue;
    for (let i = msg.content.length - 1; i >= 0; i--) {
      const part = msg.content[i]!;
      if (part.type === "tool") {
        if (part.state.status === "running" || part.state.status === "streaming") {
          return `OpenCode Rune：正在调用 ${part.name}`;
        }
      } else if (part.type === "text" && part.text.trim()) {
        return part.text.trim().slice(-1000);
      }
    }
  }
  return undefined;
}

export class OpenCodeConnector implements Connector, DispatchPort {
  readonly id = "opencode";
  readonly name = "OpenCode Rune";
  readonly dispatch: DispatchPort = this;
  private readonly records: DurableRecords<OpenCodeRecord>;
  private readonly serial = new KeyedSerial();
  private readonly lastPoll = new Map<string, number>();
  private readonly trackedSessions = new Map<string, string>(); // sessionID -> assignmentId
  private readonly liveHints = new Map<string, string>(); // sessionID -> transient SSE activity
  private configuredUrl: string | undefined;
  private configuredPassword: string | undefined;
  private modelsCache: { models: OpenCodeModelInfo[]; defaultModel?: OpenCodeModelSelection; fetchedAt: number } | undefined;
  private sseController: AbortController | undefined;
  private sseUrl: string | undefined;
  private closed = false;

  private readonly options: {
    dataDir: string;
    url?: string | undefined;
    password?: string | undefined;
    pollMs?: number | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    openSession?: ((sessionID: string, endpoint: OpenCodeEndpoint) => Promise<void> | void) | undefined;
    activePermissions?: (assignmentId: string) => Promise<Permissions | undefined>;
    activeApprovalContext?: (assignmentId: string) => Promise<ActiveApprovalContext | undefined>;
  };

  constructor(
    options: {
      dataDir: string;
      url?: string | undefined;
      password?: string | undefined;
      pollMs?: number | undefined;
      env?: NodeJS.ProcessEnv | undefined;
      openSession?: ((sessionID: string, endpoint: OpenCodeEndpoint) => Promise<void> | void) | undefined;
      activePermissions?: (assignmentId: string) => Promise<Permissions | undefined>;
      activeApprovalContext?: (assignmentId: string) => Promise<ActiveApprovalContext | undefined>;
    },
  ) {
    this.options = options;
    this.configuredUrl = options.url?.trim() || undefined;
    this.configuredPassword = options.password?.trim() || undefined;
    this.records = new DurableRecords<OpenCodeRecord>(options.dataDir, "opencode");
  }

  capabilities(): DispatchCapabilities {
    return { ...CAPABILITIES };
  }

  private env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private resolveEndpoint(): OpenCodeEndpoint | undefined {
    return resolveOpenCodeEndpoint(
      {
        ...(this.configuredUrl ? { url: this.configuredUrl } : {}),
        ...(this.configuredPassword ? { password: this.configuredPassword } : {}),
      },
      this.env(),
    );
  }

  private client(): { client: OpenCodeClient; endpoint: OpenCodeEndpoint } {
    const endpoint = this.resolveEndpoint();
    if (!endpoint) {
      throw new Error("未检测到运行中的 OpenCode Rune 桌面端，请先启动或点「配置连接」填写本机地址");
    }
    return { client: new OpenCodeClient(endpoint), endpoint };
  }

  async available(): Promise<{ available: boolean; reason?: string }> {
    let resolved: { client: OpenCodeClient; endpoint: OpenCodeEndpoint };
    try {
      resolved = this.client();
    } catch (error) {
      return { available: false, reason: errorMessage(error) };
    }
    try {
      await resolved.client.info(AbortSignal.timeout(3500));
      return { available: true };
    } catch (error) {
      return { available: false, reason: errorMessage(error) };
    }
  }

  async modelsInfo(options?: { refresh?: boolean; signal?: AbortSignal | undefined }): Promise<{
    models: OpenCodeModelInfo[];
    defaultModel?: OpenCodeModelSelection;
  }> {
    const now = Date.now();
    if (!options?.refresh && this.modelsCache && now - this.modelsCache.fetchedAt < 30_000) {
      return this.modelsCache;
    }
    const { client } = this.client();
    const signal = options?.signal ?? AbortSignal.timeout(5000);
    const [models, defaultModel] = await Promise.all([
      client.listModels(signal),
      client.defaultModel(signal).catch(() => undefined),
    ]);
    this.modelsCache = { models, ...(defaultModel ? { defaultModel } : {}), fetchedAt: Date.now() };
    return this.modelsCache;
  }

  async resolveLaunchSelection(input: {
    request?: OpenCodeModelRequest | undefined;
    explicitSelection?: OpenCodeModelSelection | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<OpenCodeModelSelection | undefined> {
    if (!input.explicitSelection && !hasOpenCodeModelRequest(input.request)) return undefined;
    const catalog = await this.modelsInfo({ signal: input.signal });
    return resolveOpenCodeModelRequest({
      request: input.request,
      explicitSelection: input.explicitSelection,
      models: catalog.models,
      defaultModel: catalog.defaultModel,
    });
  }

  async status(): Promise<ConnectorStatus> {
    let endpoint: OpenCodeEndpoint | undefined;
    let endpointError: string | undefined;
    try {
      endpoint = this.resolveEndpoint();
    } catch (error) {
      endpointError = errorMessage(error);
    }
    let available = false;
    let reason: string | undefined = endpointError;
    let version: string | undefined;
    let defaultModel: OpenCodeModelSelection | undefined;
    let models: OpenCodeModelInfo[] | undefined;

    if (endpoint) {
      const client = new OpenCodeClient(endpoint);
      const signal = AbortSignal.timeout(3500);
      try {
        const info = await client.info(signal);
        available = true;
        version = info.version;
        const catalog = await this.modelsInfo({ refresh: true, signal }).catch(() => undefined);
        if (catalog) {
          models = catalog.models;
          defaultModel = catalog.defaultModel;
        }
      } catch (error) {
        available = false;
        reason = errorMessage(error);
      }
    } else if (!reason) {
      reason = "未检测到运行中的 OpenCode Rune 桌面端，请先启动或点「配置连接」填写本机地址";
    }

    return {
      id: this.id,
      name: this.name,
      transport: "http",
      builtin: true,
      description: "在已安装的本机 OpenCode Rune 桌面端里派活执行，实时查看会话、进度与权限审批",
      available,
      ...(reason ? { reason } : {}),
      dispatch: { ...CAPABILITIES },
      opencode: {
        ...(this.configuredUrl ? { configuredUrl: this.configuredUrl } : {}),
        ...(endpoint ? { activeUrl: endpoint.url } : {}),
        hasPassword: Boolean(this.configuredPassword),
        ...(version ? { version } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(models?.length ? { models: toOpenCodeModelEntries(models) } : {}),
      },
    };
  }

  async configure(
    input: { url?: string; password?: string; clearPassword?: boolean; testOnly?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    const testOnly = input.testOnly === true;
    const nextUrl = testOnly
      ? this.configuredUrl
      : input.url !== undefined
        ? (input.url.trim() ? normalizeOpenCodeUrl(input.url) : undefined)
        : this.configuredUrl;
    const nextPassword = testOnly
      ? this.configuredPassword
      : input.clearPassword
        ? undefined
        : input.password !== undefined && input.password.trim()
          ? input.password.trim()
          : this.configuredPassword;

    const candidateEndpoint = resolveOpenCodeEndpoint(
      {
        ...(nextUrl ? { url: nextUrl } : {}),
        ...(nextPassword ? { password: nextPassword } : {}),
      },
      this.env(),
    );
    if (!candidateEndpoint) {
      if (!testOnly) {
        this.configuredUrl = nextUrl;
        this.configuredPassword = nextPassword;
        writeOpenCodeSettings(this.options.dataDir, { url: nextUrl, password: nextPassword });
      }
      throw new Error("未检测到运行中的本机 OpenCode Rune 桌面端，请先启动 OpenCode Rune 或填写本机连接地址（如 http://127.0.0.1:49374）");
    }

    const probe = new OpenCodeClient(candidateEndpoint);
    await probe.info(signal ?? AbortSignal.timeout(5000));

    if (!testOnly) {
      this.configuredUrl = nextUrl;
      this.configuredPassword = nextPassword;
      writeOpenCodeSettings(this.options.dataDir, { url: nextUrl, password: nextPassword });
    }
    this.modelsCache = undefined;
    if (this.sseUrl && this.sseUrl !== candidateEndpoint.url) {
      this.stopSse();
    }
  }

  private ensureSse(endpoint: OpenCodeEndpoint) {
    if (this.closed || this.trackedSessions.size === 0) return;
    if (this.sseController && this.sseUrl === endpoint.url) return;
    this.stopSse();
    const controller = new AbortController();
    this.sseController = controller;
    this.sseUrl = endpoint.url;
    const client = new OpenCodeClient(endpoint);
    void (async () => {
      let backoffMs = 500;
      while (!controller.signal.aborted && !this.closed && this.trackedSessions.size > 0) {
        try {
          await client.subscribeEvents(controller.signal, (event) => {
            backoffMs = 500;
            this.handleSseEvent(event);
          });
        } catch {
          if (controller.signal.aborted || this.closed) break;
        }
        if (controller.signal.aborted || this.closed || this.trackedSessions.size === 0) break;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, backoffMs);
          t.unref?.();
        });
        backoffMs = Math.min(backoffMs * 2, 5000);
      }
      if (this.sseController === controller) {
        this.sseController = undefined;
        this.sseUrl = undefined;
      }
    })();
  }

  private stopSse() {
    if (this.sseController) {
      this.sseController.abort();
      this.sseController = undefined;
      this.sseUrl = undefined;
    }
  }

  private handleSseEvent(event: OpenCodeV2Event) {
    const data = event.data;
    if (!data) return;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
    if (!sessionID) return;
    const assignmentId = this.trackedSessions.get(sessionID);
    if (!assignmentId) return;
    // Wake the next events() poll immediately for this assignment.
    this.lastPoll.delete(assignmentId);
    if (event.type === "session.tool.called" && typeof data.name === "string") {
      this.liveHints.set(sessionID, `OpenCode Rune：正在调用 ${data.name}`);
    } else if (event.type === "session.execution.started") {
      this.liveHints.set(sessionID, "OpenCode Rune：正在执行");
    } else if (
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted" ||
      event.type === "session.idle"
    ) {
      this.liveHints.delete(sessionID);
    }
  }

  async start(input: { assignmentId: string; brief: Brief }): Promise<SessionRef> {
    return this.serial.run(input.assignmentId, async () => {
      const existing = this.records.get(input.assignmentId);
      if (existing?.ref && existing.initialPromptSent) {
        if (existing.sessionId) this.trackedSessions.set(existing.sessionId, input.assignmentId);
        return existing.ref;
      }
      const { client, endpoint } = this.client();
      const record: OpenCodeRecord = existing ?? { ...input, reports: [], inputs: [] };

      let selection = record.modelSelection;
      if (!selection && (record.brief.opencodeModelSelection || hasOpenCodeModelRequest(record.brief.opencodeModelRequest))) {
        selection = await this.resolveLaunchSelection({
          explicitSelection: record.brief.opencodeModelSelection,
          request: record.brief.opencodeModelRequest,
        });
        if (selection) record.modelSelection = selection;
      }

      if (!record.sessionId) {
        const created = await client.createSession({
          title: `[${record.brief.botName}] ${record.brief.goal}`.slice(0, 120),
          location: { directory: record.brief.cwd },
          ...(selection
            ? {
                model: {
                  providerID: selection.providerID,
                  id: selection.modelID,
                  ...(selection.variant ? { variant: selection.variant } : {}),
                },
              }
            : {}),
          ...(record.brief.opencodeRequireApproval
            ? { permissions: [{ action: "*", resource: "*", effect: "ask" as const }] }
            : {}),
          metadata: {
            deepbot: {
              assignmentId: input.assignmentId,
              workId: record.brief.workId,
              botId: record.brief.botId,
            },
          },
        });
        record.sessionId = created.id;
        record.ref = {
          assignee: this.id,
          id: input.assignmentId,
          conversationId: created.id,
        };
        this.records.put(record);
      }

      if (!record.initialPromptSent) {
        const promptId = `msg_deepbot_start_${fingerprint(input.assignmentId, 24)}`;
        const sent = await client.promptSession(record.sessionId, {
          id: promptId,
          text: briefText(input.assignmentId, record.brief),
          delivery: "steer",
          resume: true,
        });
        record.initialPromptSent = true;
        record.initialMessageId = sent.id;
        record.lastSentMessageId = sent.id;
        this.records.report(record, { kind: "progress", text: "OpenCode Rune 桌面端已接收派工" }, "started");
        this.records.put(record);
      }

      this.trackedSessions.set(record.sessionId, input.assignmentId);
      this.ensureSse(endpoint);
      this.triggerDesktopOpen(record, endpoint);
      return record.ref!;
    });
  }

  private triggerDesktopOpen(record: OpenCodeRecord, endpoint: OpenCodeEndpoint): void {
    if (!record.sessionId || record.desktopOpened) return;
    record.desktopOpened = true;
    this.records.put(record);
    const sessionID = record.sessionId;
    const task = this.options.openSession
      ? Promise.resolve().then(() => this.options.openSession!(sessionID, endpoint))
      : openOpenCodeDesktopSession(sessionID, endpoint, this.env());
    void task.catch(() => undefined);
  }

  async send(session: SessionRef, { inputId, text, delivery }: DispatchInput): Promise<void | DispatchSendResult> {
    return this.serial.run(session.id, async () => {
      const record = this.require(session);
      if (record.cancelled) throw new Error("派工已取消");
      const existing = record.inputs.find((item) => item.inputId === inputId);
      if (existing?.state === "sent") return undefined;

      const { client, endpoint } = this.client();
      const entry: OpenCodeInputRecord = existing ?? {
        inputId,
        text,
        state: "sending",
        ...(delivery ? { requestedDelivery: delivery } : {}),
      };
      if (!record.inputs.includes(entry)) record.inputs.push(entry);
      this.records.put(record);

      const sessionID = record.ref!.conversationId!;
      const ocDelivery: "steer" | "queue" = delivery === "immediate" ? "steer" : "queue";
      const promptId = `msg_deepbot_in_${fingerprint([sessionID, inputId], 24)}`;
      const sent = await client.promptSession(sessionID, {
        id: promptId,
        text: entry.text,
        delivery: ocDelivery,
        resume: true,
      });
      entry.state = "sent";
      entry.messageId = sent.id;
      entry.actualDelivery = sent.delivery ?? ocDelivery;
      record.lastSentMessageId = sent.id;
      this.trackedSessions.set(sessionID, record.assignmentId);
      this.ensureSse(endpoint);
      this.lastPoll.delete(session.id);

      const progressText =
        entry.actualDelivery === "steer"
          ? "补充已立即送达 OpenCode Rune 桌面端"
          : "补充已提交 OpenCode Rune 桌面端排队处理";
      this.records.report(record, { kind: "progress", text: progressText }, `sent:${inputId}`);
      this.records.put(record);
      return undefined;
    });
  }

  async cancel(session: SessionRef, _reason: string): Promise<void> {
    await this.serial.run(session.id, async () => {
      const record = this.require(session);
      if (record.cancelled) return;
      const sessionID = record.ref!.conversationId!;
      try {
        const { client } = this.client();
        await client.interruptSession(sessionID, AbortSignal.timeout(5000));
      } catch (error) {
        if (!(error instanceof OpenCodeHttpError && error.status === 404)) throw error;
      }
      record.cancelled = true;
      this.trackedSessions.delete(sessionID);
      this.liveHints.delete(sessionID);
      this.records.put(record);
    });
  }

  async reattach(session: SessionRef): Promise<"alive" | "lost"> {
    const record = this.records.get(session.id);
    if (
      !record?.ref ||
      record.ref.assignee !== session.assignee ||
      session.assignee !== this.id ||
      record.ref.conversationId !== session.conversationId
    ) {
      return "lost";
    }
    const { client, endpoint } = this.client();
    try {
      const info = await client.getSession(record.ref.conversationId!, AbortSignal.timeout(5000));
      if (info.id !== record.ref.conversationId) return "lost";
      this.trackedSessions.set(info.id, record.assignmentId);
      this.ensureSse(endpoint);
      return "alive";
    } catch (error) {
      if (error instanceof OpenCodeHttpError && error.status === 404) return "lost";
      throw error;
    }
  }

  async isSettled(session: SessionRef): Promise<boolean> {
    return this.serial.run(session.id, async () => {
      const record = this.require(session);
      const sessionID = record.ref!.conversationId!;
      const { client } = this.client();
      const signal = AbortSignal.timeout(5000);
      const [active, permissions, forms, inbox] = await Promise.all([
        client.listActiveSessions(signal),
        client.listPermissions(sessionID, signal),
        client.listForms(sessionID, signal),
        client.listInbox(sessionID, signal).catch(() => []),
      ]);
      return !active[sessionID] && permissions.length === 0 && forms.length === 0 && inbox.length === 0;
    });
  }

  async inspectProgress(session: SessionRef): Promise<T3ThreadProgress | undefined> {
    return this.serial.run(session.id, async () => {
      const record = this.require(session);
      const sessionID = record.ref!.conversationId!;
      const { client } = this.client();
      const signal = AbortSignal.timeout(5000);
      const [info, active, messages, permissions, forms, inbox] = await Promise.all([
        client.getSession(sessionID, signal),
        client.listActiveSessions(signal),
        client.listMessages(sessionID, { limit: 20, order: "desc" }, signal),
        client.listPermissions(sessionID, signal).catch(() => []),
        client.listForms(sessionID, signal).catch(() => []),
        client.listInbox(sessionID, signal).catch(() => []),
      ]);
      const pendingRequestCount = permissions.length + forms.length;
      const isActive = Boolean(active[sessionID]);
      const status =
        pendingRequestCount > 0
          ? "waiting"
          : isActive
            ? active[sessionID]!.type || "running"
            : info.outcome ?? "idle";
      const model = info.model ?? (record.modelSelection
        ? {
            providerID: record.modelSelection.providerID,
            id: record.modelSelection.modelID,
            ...(record.modelSelection.variant ? { variant: record.modelSelection.variant } : {}),
          }
        : undefined);
      const latestAssistant = messages
        .find((m): m is Extract<OpenCodeMessage, { type: "assistant" }> => m.type === "assistant")
        ?.content.filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join("\n")
        .slice(-600);
      return {
        assignee: this.id,
        threadId: sessionID,
        status,
        ...(model
          ? {
              modelSelection: {
                instanceId: model.providerID,
                model: model.id,
                ...(model.variant ? { options: [{ id: "variant", value: model.variant }] } : {}),
              },
            }
          : {}),
        pendingRequestCount,
        delegatedWaiting: pendingRequestCount > 0,
        queuedMessages: inbox.map((item) => ({
          runId: item.id,
          ...(item.payload?.text ? { text: item.payload.text.slice(0, 200) } : {}),
          ...(item.delivery ? { status: item.delivery } : {}),
        })),
        recentRuns: [],
        recentActivity: summarizeRecentActivity(messages),
        ...(latestAssistant ? { latestAssistantMessage: latestAssistant } : {}),
      };
    });
  }

  async respondRequest(
    session: SessionRef,
    reportId: string,
    input: { inputId: string; value: string; answers?: RemoteAnswers },
  ): Promise<{ value: string; resolvedBy?: "self" | "t3" | "opencode" } | { error: string }> {
    return this.serial.run(session.id, async () => {
      const record = this.require(session);
      if (record.cancelled) return { error: "派工已停止" };
      const pending = record.pendingRequests?.find((request) => request.reportId === reportId);
      if (!pending) {
        const selfReply = record.reports.find((entry) => entry.id === `${record.assignmentId}:reply:${reportId}`);
        if (selfReply) return { value: selfReply.resolvedRequests?.[0]?.value ?? input.value, resolvedBy: "self" };
        const priorResolved = record.reports.find((entry) => entry.resolvedRequests?.some((r) => r.reportId === reportId));
        return {
          value: priorResolved?.resolvedRequests?.find((r) => r.reportId === reportId)?.value ?? "OpenCode Rune 已处理",
          resolvedBy: "opencode",
        };
      }

      const sessionID = record.ref!.conversationId!;
      const { client } = this.client();
      try {
        if (pending.kind === "approval") {
          const perms = await client.listPermissions(sessionID, AbortSignal.timeout(5000));
          if (!perms.some((p) => p.id === pending.requestId)) {
            this.removePending(record, reportId);
            this.records.report(
              record,
              { kind: "progress", text: "OpenCode Rune 权限请求已处理", resolvedRequests: [{ reportId, value: "OpenCode Rune 已处理" }] },
              `opencode-resolved:${reportId}`,
            );
            this.records.put(record);
            return { value: "OpenCode Rune 已处理", resolvedBy: "opencode" };
          }
          const decision = input.value === "批准" ? "once" : "reject";
          await client.replyPermission(sessionID, pending.requestId, { decision }, AbortSignal.timeout(6000));
        } else {
          const forms = await client.listForms(sessionID, AbortSignal.timeout(5000));
          if (!forms.some((f) => f.id === pending.requestId)) {
            this.removePending(record, reportId);
            this.records.report(
              record,
              { kind: "progress", text: "OpenCode Rune 提问已处理", resolvedRequests: [{ reportId, value: "OpenCode Rune 已处理" }] },
              `opencode-resolved:${reportId}`,
            );
            this.records.put(record);
            return { value: "OpenCode Rune 已处理", resolvedBy: "opencode" };
          }
          const answer = toOpenCodeFormAnswer(pending.form, input.answers ?? {});
          await client.replyForm(sessionID, pending.requestId, { answer }, AbortSignal.timeout(6000));
        }
      } catch (error) {
        if (error instanceof OpenCodeHttpError && error.status === 404) {
          this.removePending(record, reportId);
          this.records.put(record);
          return { value: "OpenCode Rune 已处理", resolvedBy: "opencode" };
        }
        return { error: errorMessage(error) };
      }

      this.removePending(record, reportId);
      this.records.report(
        record,
        {
          kind: "progress",
          text: pending.kind === "approval" ? `已向 OpenCode Rune 回传审批：${input.value}` : `已向 OpenCode Rune 提交答复：${input.value}`,
          resolvedRequests: [{ reportId, value: input.value }],
        },
        `reply:${reportId}`,
      );
      this.records.put(record);
      this.lastPoll.delete(session.id);
      return { value: input.value, resolvedBy: "self" };
    });
  }

  async *events(session: SessionRef, cursor?: string): AsyncIterable<Report> {
    const record = await this.serial.run(session.id, async () => {
      const current = this.require(session);
      const pollMs = this.options.pollMs ?? 1500;
      if (!current.cancelled && Date.now() - (this.lastPoll.get(session.id) ?? 0) >= pollMs) {
        const { client, endpoint } = this.client();
        const sessionID = current.ref!.conversationId!;
        this.trackedSessions.set(sessionID, current.assignmentId);
        this.ensureSse(endpoint);
        const signal = AbortSignal.timeout(8000);

        const [info, active, permissions, forms, inbox, messages] = await Promise.all([
          client.getSession(sessionID, signal),
          client.listActiveSessions(signal),
          client.listPermissions(sessionID, signal),
          client.listForms(sessionID, signal),
          client.listInbox(sessionID, signal).catch(() => []),
          client.listMessages(sessionID, { limit: 40, order: "desc" }, signal),
        ]);
        this.lastPoll.set(session.id, Date.now());

        await this.syncRequests(current, permissions, forms);

        const isActive = Boolean(active[sessionID]);
        const hasPending = (current.pendingRequests?.length ?? 0) > 0;
        const hasQueued = inbox.length > 0;

        if (!hasPending) {
          const latestIdleIndex = messages.findIndex((m) => m.type === "idle");
          const latestIdle = latestIdleIndex >= 0
            ? (messages[latestIdleIndex] as Extract<OpenCodeMessage, { type: "idle" }>)
            : undefined;
          const sentIndex = current.lastSentMessageId
            ? messages.findIndex((m) => m.id === current.lastSentMessageId)
            : -1;
          const idleIsAfterSent =
            Boolean(latestIdle) &&
            latestIdle!.id !== current.lastSettledIdleId &&
            (sentIndex < 0 || latestIdleIndex < sentIndex);

          if (!isActive && !hasQueued && idleIsAfterSent && latestIdle) {
            current.lastSettledIdleId = latestIdle.id;
            this.liveHints.delete(sessionID);
            const finalText = extractAssistantText(messages, latestIdleIndex);
            if (latestIdle.outcome === "succeeded") {
              const text = finalText || "OpenCode Rune 桌面端已完成执行";
              this.records.report(
                current,
                {
                  kind: "ready",
                  text,
                  evidence: [{ text }],
                },
                `ready:${latestIdle.id}`,
              );
            } else if (latestIdle.outcome === "failed") {
              const detail = latestIdle.error?.message || finalText || "执行失败";
              this.records.report(
                current,
                {
                  kind: "failed",
                  text: `OpenCode Rune 桌面端执行失败：${detail}`,
                },
                `failed:${latestIdle.id}`,
              );
            } else if (latestIdle.outcome === "interrupted") {
              this.records.report(
                current,
                {
                  kind: "failed",
                  text: finalText ? `OpenCode Rune 桌面端执行已中断\n${finalText}` : "OpenCode Rune 桌面端执行已中断",
                },
                `interrupted:${latestIdle.id}`,
              );
            }
          } else {
            const hint = this.liveHints.get(sessionID);
            const snippet = latestProgressSnippet(messages);
            const progress = snippet ?? hint ?? (isActive ? "OpenCode Rune 桌面端：正在执行" : hasQueued ? "OpenCode Rune 桌面端：排队处理中" : statusProgressFallback(info));
            if (progress) {
              this.records.report(
                current,
                { kind: "progress", text: progress },
                `progress:${fingerprint([isActive, hasQueued, progress], 24)}`,
              );
            }
          }
        }
        this.records.put(current);
      }
      return current;
    });
    yield* this.records.after(record, cursor);
  }

  private async syncRequests(
    record: OpenCodeRecord,
    permissions: Awaited<ReturnType<OpenCodeClient["listPermissions"]>>,
    forms: readonly OpenCodeFormInfo[],
  ) {
    const previous = record.pendingRequests ?? [];
    const executor: ApprovalExecutorMeta = {
      kind: "opencode",
      assignee: this.id,
      label: this.name,
    };
    const nextPending: OpenCodePendingRequest[] = [];

    for (const perm of permissions) {
      const existing = previous.find((entry) => entry.kind === "approval" && entry.requestId === perm.id);
      if (existing) {
        nextPending.push(existing);
        continue;
      }
      const action = openCodeApprovalAction(perm);
      const approvalContext = await this.options.activeApprovalContext?.(record.assignmentId);
      const permissionsSnapshot = approvalContext?.permissions ?? await this.options.activePermissions?.(record.assignmentId);
      const risk = await assessOpenCodeApprovalRisk(perm, executor, {
        brief: record.brief,
        workspace: record.brief.cwd,
        approvalContext,
        permissions: permissionsSnapshot,
      });
      const report = this.records.report(
        record,
        {
          kind: "permission",
          text: `OpenCode Rune 请求${action.description}`,
          action,
          remoteRequest: {
            kind: "approval",
            options: ["批准", "拒绝"],
            executor,
            risk,
            singleShotOnly: true,
          },
        },
        `opencode-approval:${perm.id}`,
      );
      nextPending.push({ kind: "approval", requestId: perm.id, reportId: report.id });
    }

    for (const form of forms) {
      const existing = previous.find((entry) => entry.kind === "question" && entry.requestId === form.id);
      if (existing) {
        nextPending.push(existing);
        continue;
      }
      const questions = openCodeFormQuestions(form);
      if (!questions.length) continue;
      const report = this.records.report(
        record,
        {
          kind: "question",
          text: questions.length === 1 ? questions[0]!.question : (form.title || "OpenCode Rune 有问题需要确认"),
          remoteRequest: { kind: "question", questions, executor },
        },
        `opencode-form:${form.id}`,
      );
      nextPending.push({ kind: "question", requestId: form.id, reportId: report.id, form, questions });
    }

    record.pendingRequests = nextPending;
    const disappeared = previous.filter((entry) => !nextPending.some((cur) => cur.reportId === entry.reportId));
    if (disappeared.length) {
      const resolvedItems = disappeared.map((entry) => ({
        reportId: entry.reportId,
        value: "OpenCode Rune 已处理",
      }));
      this.records.report(
        record,
        {
          kind: "progress",
          text: "OpenCode Rune 桌面端已处理待回复请求",
          resolvedRequests: resolvedItems,
        },
        `opencode-resolved:${fingerprint(disappeared.map((d) => d.reportId), 24)}`,
      );
    }
  }

  private removePending(record: OpenCodeRecord, reportId: string) {
    if (!record.pendingRequests?.length) return;
    record.pendingRequests = record.pendingRequests.filter((entry) => entry.reportId !== reportId);
  }

  private require(session: SessionRef): OpenCodeRecord {
    if (session.assignee !== this.id) throw new Error("派活对象不匹配");
    const record = this.records.get(session.id);
    if (!record?.ref || record.ref.conversationId !== session.conversationId) {
      throw new Error("OpenCode Rune 派工记录不存在");
    }
    return record;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopSse();
    this.trackedSessions.clear();
    this.liveHints.clear();
  }
}

function statusProgressFallback(info: OpenCodeSessionInfo): string {
  if (info.outcome === "succeeded") return "OpenCode Rune 桌面端：等待结果汇总";
  if (info.outcome === "failed") return "OpenCode Rune 桌面端：执行异常";
  return "OpenCode Rune 桌面端：等待执行";
}
