import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OpenCodeConnector,
} from "../src/connectors/opencode.ts";
import {
  discoverLocalOpenCodeService,
  findOpenCodeRuneBinary,
  normalizeOpenCodeUrl,
  openCodeSessionDeepLink,
  parseOpenCodeModelRequest,
  resolveOpenCodeEndpoint,
  resolveOpenCodeModelRequest,
  shouldOpenOpenCodeDesktop,
  type OpenCodeFormInfo,
  type OpenCodeMessage,
  type OpenCodeModelInfo,
  type OpenCodePermissionRequest,
} from "../src/connectors/opencode-client.ts";
import { openCodeApprovalAction, openCodeApprovalProposal, openCodeFormQuestions, toOpenCodeFormAnswer } from "../src/connectors/opencode-approvals.ts";
import type { Brief, Permissions } from "../src/protocol.ts";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";

function createTestModels() {
  const model: Model<Api> = {
    id: "test-model",
    name: "Test Model",
    api: "test",
    provider: "test",
    baseUrl: "http://test.invalid",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = () => {
    const events = new AssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(() => {
      events.push({ type: "start", partial: message });
      events.push({ type: "done", reason: "stop", message });
    });
    return events;
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: "test",
      models: [model],
      api: { stream, streamSimple: stream },
      auth: { apiKey: { name: "test", login: async () => ({ type: "api_key", key: "test" }), resolve: async () => ({ auth: { apiKey: "test" } }) } },
    }),
  );
  return { models, provider: "test", modelId: "test-model" };
}

const DEFAULT_PERMS: Permissions = {
  files: true,
  browser: true,
  confirmPublish: true,
  deleteFiles: false,
  herdrBotApproval: false,
};

function makeBrief(cwd: string, extra?: Partial<Brief>): Brief {
  return {
    workId: "work:1",
    botId: "xiaocai",
    botName: "小菜",
    threadId: "dm:xiaocai",
    goal: "测试 OpenCode 派活",
    criteria: ["输出验收结果"],
    scope: cwd,
    cwd,
    instructions: "",
    model: "test-model",
    provider: "test",
    permissions: { ...DEFAULT_PERMS },
    connectedFolders: [cwd],
    context: "",
    ...extra,
  };
}

type MockSession = {
  id: string;
  title?: string | undefined;
  location?: { directory?: string } | undefined;
  model?: { providerID: string; id: string; variant?: string } | undefined;
  permissions?: { action: string; resource: string; effect: string }[] | undefined;
  active: boolean;
  outcome?: "succeeded" | "failed" | "interrupted";
  messages: OpenCodeMessage[]; // stored newest-first for GET /message?order=desc
  inbox: { id: string; sessionID: string; type: "user"; payload: { text: string }; delivery: "steer" | "queue" }[];
  pendingPerms: OpenCodePermissionRequest[];
  pendingForms: OpenCodeFormInfo[];
};

async function startMockOpenCodeServer(password = "test-secret-pw") {
  const sessions = new Map<string, MockSession>();
  const sseClients = new Set<ServerResponse>();
  const receivedPrompts: { sessionID: string; body: Record<string, unknown> }[] = [];
  const receivedPermReplies: { sessionID: string; requestID: string; body: Record<string, unknown> }[] = [];
  const receivedFormReplies: { sessionID: string; formID: string; body: Record<string, unknown> }[] = [];
  const interruptedSessions: string[] = [];
  let seq = 0;

  const models: OpenCodeModelInfo[] = [
    {
      id: "gemini-4-neon",
      modelID: "gemini-4-neon",
      providerID: "google-ai-plan",
      name: "Gemini 4 Neon",
      type: "chat",
      enabled: true,
      variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
    },
    {
      id: "flint-v1.1-free",
      modelID: "flint-v1.1-free",
      providerID: "opencode",
      name: "Flint 1.1 Free",
      type: "chat",
      enabled: true,
      variants: [],
    },
  ];

  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

  const emitSse = (event: Record<string, unknown>) => {
    const chunk = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try { res.write(chunk); } catch {}
    }
  };

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let data = "";
      req.on("data", (chunk) => { data += chunk; });
      req.on("end", () => resolve(data));
    });

  const server = createServer(async (req, res) => {
    if (password && req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: { stream: "ok" } })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (method === "GET" && path === "/api/info") {
      return sendJson(200, { version: "0.0.0-dev-test", pid: process.pid, hostname: "localhost" });
    }
    if (method === "GET" && path === "/api/model") {
      return sendJson(200, { location: { directory: "/tmp" }, data: models });
    }
    if (method === "GET" && path === "/api/model/default") {
      return sendJson(200, { location: { directory: "/tmp" }, data: models[0] });
    }
    if (method === "GET" && path === "/api/session/active") {
      const data: Record<string, { type: string }> = {};
      for (const s of sessions.values()) {
        if (s.active) data[s.id] = { type: "running" };
      }
      return sendJson(200, { data });
    }
    if (method === "POST" && path === "/api/session") {
      const body = JSON.parse(await readBody(req) || "{}") as Record<string, unknown>;
      const id = `ses_mock_${++seq}`;
      const session: MockSession = {
        id,
        title: typeof body.title === "string" ? body.title : undefined,
        location: body.location as { directory?: string } | undefined,
        model: body.model as { providerID: string; id: string; variant?: string } | undefined,
        permissions: body.permissions as { action: string; resource: string; effect: string }[] | undefined,
        active: false,
        messages: [],
        inbox: [],
        pendingPerms: [],
        pendingForms: [],
      };
      sessions.set(id, session);
      return sendJson(200, { data: { id: session.id, title: session.title, location: session.location, model: session.model } });
    }

    const sessionMatch = /^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (sessionMatch) {
      const sid = decodeURIComponent(sessionMatch[1]!);
      const sub = sessionMatch[2] ?? "";
      const session = sessions.get(sid);
      if (!session) return sendJson(404, { message: "session not found" });

      if (method === "GET" && sub === "") {
        return sendJson(200, {
          data: {
            id: session.id,
            title: session.title,
            location: session.location,
            model: session.model,
            ...(session.outcome ? { outcome: session.outcome } : {}),
          },
        });
      }
      if (method === "POST" && sub === "prompt") {
        const body = JSON.parse(await readBody(req) || "{}") as Record<string, unknown>;
        receivedPrompts.push({ sessionID: sid, body });
        const msgId = typeof body.id === "string" ? body.id : `msg_user_${++seq}`;
        const delivery = body.delivery === "queue" ? "queue" : "steer";
        session.active = true;
        session.messages.unshift({ id: msgId, type: "user", text: String(body.text ?? "") });
        return sendJson(200, {
          data: { id: msgId, sessionID: sid, type: "user", payload: { text: String(body.text ?? "") }, delivery },
        });
      }
      if (method === "POST" && sub === "interrupt") {
        interruptedSessions.push(sid);
        session.active = false;
        session.outcome = "interrupted";
        return sendJson(200, { interrupted: true });
      }
      if (method === "GET" && sub === "message") {
        return sendJson(200, { data: session.messages, cursor: { previous: null, next: null } });
      }
      if (method === "GET" && sub === "inbox") {
        return sendJson(200, { data: session.inbox });
      }
      if (method === "GET" && sub === "permission") {
        return sendJson(200, { data: session.pendingPerms });
      }
      const permReply = /^permission\/([^/]+)\/reply$/.exec(sub);
      if (method === "POST" && permReply) {
        const requestID = decodeURIComponent(permReply[1]!);
        const body = JSON.parse(await readBody(req) || "{}") as Record<string, unknown>;
        receivedPermReplies.push({ sessionID: sid, requestID, body });
        session.pendingPerms = session.pendingPerms.filter((p) => p.id !== requestID);
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === "GET" && sub === "form") {
        return sendJson(200, { data: session.pendingForms });
      }
      const formReply = /^form\/([^/]+)\/reply$/.exec(sub);
      if (method === "POST" && formReply) {
        const formID = decodeURIComponent(formReply[1]!);
        const body = JSON.parse(await readBody(req) || "{}") as Record<string, unknown>;
        receivedFormReplies.push({ sessionID: sid, formID, body });
        session.pendingForms = session.pendingForms.filter((f) => f.id !== formID);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    sendJson(404, { message: "not found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    password,
    sessions,
    receivedPrompts,
    receivedPermReplies,
    receivedFormReplies,
    interruptedSessions,
    emitSse,
    close: async () => {
      for (const r of sseClients) { try { r.end(); } catch {} }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("normalizeOpenCodeUrl enforces local loopback HTTP only", () => {
  assert.equal(normalizeOpenCodeUrl("49374"), "http://127.0.0.1:49374");
  assert.equal(normalizeOpenCodeUrl("127.0.0.1:49374"), "http://127.0.0.1:49374");
  assert.equal(normalizeOpenCodeUrl("http://localhost:4096/"), "http://localhost:4096");
  assert.throws(() => normalizeOpenCodeUrl("http://192.168.1.5:49374"), /仅支持本机/);
  assert.throws(() => normalizeOpenCodeUrl("https://127.0.0.1:49374"), /HTTP/);
  assert.throws(() => normalizeOpenCodeUrl("http://user:pass@127.0.0.1:49374"), /内嵌/);
  assert.throws(() => normalizeOpenCodeUrl("http://127.0.0.1:49374/api"), /主机和端口/);
});

test("discoverLocalOpenCodeService reads service.json and resolveOpenCodeEndpoint merges overrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-oc-disc-"));
  try {
    const svcPath = join(dir, "service.json");
    writeFileSync(svcPath, JSON.stringify({
      id: "svc-1",
      version: "0.0.0-dev-1427",
      url: "http://127.0.0.1:49374",
      pid: process.pid,
      password: "discovered-password",
    }));
    const env = { DEEPBOT_OPENCODE_SERVICE_FILE: svcPath, HOME: dir };
    const found = discoverLocalOpenCodeService(env);
    assert.equal(found?.url, "http://127.0.0.1:49374");
    assert.equal(found?.password, "discovered-password");
    assert.equal(found?.alive, true);

    const auto = resolveOpenCodeEndpoint({}, env);
    assert.equal(auto?.source, "discovered");
    assert.equal(auto?.url, "http://127.0.0.1:49374");
    assert.equal(auto?.password, "discovered-password");

    const manual = resolveOpenCodeEndpoint({ url: "http://localhost:4096" }, env);
    assert.equal(manual?.source, "configured");
    assert.equal(manual?.url, "http://localhost:4096");
    assert.equal(manual?.password, "discovered-password");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode model & variant resolution validates catalog entries", () => {
  const models: OpenCodeModelInfo[] = [
    {
      id: "gemini-4-neon",
      providerID: "google-ai-plan",
      name: "Gemini 4 Neon",
      variants: [{ id: "low" }, { id: "high" }],
    },
  ];
  const parsed = parseOpenCodeModelRequest({ opencodeModel: "google-ai-plan/gemini-4-neon", opencodeThinkingLevel: "HIGH" });
  const resolved = resolveOpenCodeModelRequest({ request: parsed, models });
  assert.deepEqual(resolved, { providerID: "google-ai-plan", modelID: "gemini-4-neon", variant: "high" });

  assert.throws(
    () => resolveOpenCodeModelRequest({ request: { model: "gemini-4-neon", thinkingLevel: "ultra" }, models }),
    /不支持思考等级/,
  );
  assert.throws(
    () => resolveOpenCodeModelRequest({ request: { model: "nonexistent" }, models }),
    /未找到可用模型/,
  );
});

test("OpenCode approval & form mapping helpers produce structured DeepBot payloads", () => {
  const perm: OpenCodePermissionRequest = {
    id: "per_1",
    sessionID: "ses_1",
    action: "shell",
    resources: ["git status"],
  };
  const action = openCodeApprovalAction(perm);
  assert.equal(action.kind, "command");
  assert.equal(action.description, "执行命令");
  assert.equal(action.content, "git status");

  const proposal = openCodeApprovalProposal(perm, { kind: "opencode", assignee: "opencode", label: "OpenCode Dev" });
  assert.equal(proposal.requestKind, "command");
  assert.equal(proposal.command, "git status");
  assert.equal(proposal.parseConfidence, "structured");

  const form: OpenCodeFormInfo = {
    id: "frm_1",
    sessionID: "ses_1",
    title: "确认选项",
    fields: [
      { key: "env", title: "目标环境", type: "string", options: [{ value: "dev", label: "开发" }, { value: "prod", label: "生产" }] },
      { key: "confirm", title: "继续吗", type: "boolean" },
    ],
  };
  const questions = openCodeFormQuestions(form);
  assert.equal(questions.length, 2);
  assert.deepEqual(toOpenCodeFormAnswer(form, { env: ["dev"], confirm: ["true"] }), { env: "dev", confirm: true });
});

test("OpenCodeConnector full lifecycle: configure, start, progress, permission, follow-up, ready, cancel, reattach", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-oc-conn-"));
  const mock = await startMockOpenCodeServer("pw-123");
  const connector = new OpenCodeConnector({
    dataDir: dir,
    pollMs: 10,
    env: { HOME: dir },
  });
  try {
    // Initially unavailable because isolated HOME has no service.json
    const initial = await connector.status();
    assert.equal(initial.available, false);
    assert.equal(initial.id, "opencode");
    assert.equal(initial.name, "OpenCode Dev");
    assert.equal(initial.transport, "http");

    // One click reads the address and password from the running app's own service file.
    assert.equal(await connector.connectLocal(AbortSignal.timeout(5000)), false);
    const service = join(dir, ".local", "state", "opencode");
    mkdirSync(service, { recursive: true });
    writeFileSync(join(service, "service.json"), JSON.stringify({ url: mock.url, password: mock.password, pid: process.pid }));
    assert.equal(await connector.connectLocal(AbortSignal.timeout(5000)), true);

    const readyStatus = await connector.status();
    assert.equal(readyStatus.available, true);
    assert.equal(readyStatus.opencode?.version, "0.0.0-dev-test");
    assert.equal(readyStatus.opencode?.defaultModel?.modelID, "gemini-4-neon");
    assert.equal(readyStatus.opencode?.models?.length, 2);

    // Start assignment with explicit model + thinkingLevel + requireApproval
    const brief = makeBrief(dir, {
      opencodeModelRequest: { provider: "google-ai-plan", model: "gemini-4-neon", thinkingLevel: "high" },
      opencodeRequireApproval: true,
    });
    const ref = await connector.start({ assignmentId: "a1", brief });
    assert.equal(ref.assignee, "opencode");
    assert.ok(ref.conversationId?.startsWith("ses_mock_"));
    assert.equal(ref.url, openCodeSessionDeepLink(ref.conversationId!));
    // Retry start is idempotent
    const ref2 = await connector.start({ assignmentId: "a1", brief });
    assert.equal(ref2.conversationId, ref.conversationId);
    assert.equal(ref2.url, ref.url);
    assert.equal(mock.sessions.size, 1);

    const session = mock.sessions.get(ref.conversationId!)!;
    assert.deepEqual(session.model, { providerID: "google-ai-plan", id: "gemini-4-neon", variant: "high" });
    assert.deepEqual(session.permissions, [{ action: "*", resource: "*", effect: "ask" }]);
    assert.equal(mock.receivedPrompts[0]?.body.text, `Bot：小菜\n\n目标：${brief.goal}`);
    assert.equal(String(mock.receivedPrompts[0]?.body.text ?? "").includes("验收标准"), false);

    // Simulate pending permission request
    session.pendingPerms.push({
      id: "per_shell_1",
      sessionID: session.id,
      action: "shell",
      resources: ["echo hello"],
    });
    mock.emitSse({ type: "permission.asked", data: { sessionID: session.id, id: "per_shell_1" } });

    const batch1: import("../src/protocol.ts").Report[] = [];
    for await (const r of connector.events(ref)) batch1.push(r);
    const permReport = batch1.find((r) => r.kind === "permission");
    assert.ok(permReport);
    assert.equal(permReport.remoteRequest?.kind, "approval");
    assert.equal(permReport.remoteRequest?.executor?.kind, "opencode");
    assert.equal(permReport.remoteRequest?.executor?.label, "OpenCode Dev");

    // inspectProgress reflects waiting + pendingRequestCount
    const progress1 = await connector.inspectProgress(ref);
    assert.equal(progress1?.status, "waiting");
    assert.equal(progress1?.pendingRequestCount, 1);
    assert.equal(progress1?.modelSelection?.model, "gemini-4-neon");

    // Approve permission via respondRequest
    const replyRes = await connector.respondRequest(ref, permReport.id, { inputId: "in-approve", value: "批准" });
    assert.deepEqual(replyRes, { value: "批准", resolvedBy: "self" });
    assert.equal(mock.receivedPermReplies.length, 1);
    assert.deepEqual(mock.receivedPermReplies[0]!.body, { decision: "once" });

    // Complete first turn
    session.messages.unshift(
      { id: "msg_idle_1", type: "idle", outcome: "succeeded" },
      { id: "msg_asst_1", type: "assistant", content: [{ type: "text", text: "第一轮完成结果" }] },
    );
    session.active = false;
    session.outcome = "succeeded";
    mock.emitSse({ type: "session.execution.succeeded", data: { sessionID: session.id } });

    let cursor = batch1.at(-1)!.id;
    const batch2: import("../src/protocol.ts").Report[] = [];
    for await (const r of connector.events(ref, cursor)) batch2.push(r);
    const ready1 = batch2.find((r) => r.kind === "ready");
    assert.ok(ready1);
    assert.equal(ready1.text, "第一轮完成结果");
    assert.equal(await connector.isSettled(ref), true);

    // Send follow-up message (immediate -> steer) and verify it does NOT reuse old idle
    await connector.send(ref, { inputId: "fu-1", text: "请补充第二段", delivery: "immediate" });
    assert.equal(mock.receivedPrompts.at(-1)!.body.delivery, "steer");
    cursor = batch2.at(-1)!.id;
    const batch3: import("../src/protocol.ts").Report[] = [];
    for await (const r of connector.events(ref, cursor)) batch3.push(r);
    assert.equal(batch3.some((r) => r.kind === "ready"), false);

    // Finish second turn
    session.messages.unshift(
      { id: "msg_idle_2", type: "idle", outcome: "succeeded" },
      { id: "msg_asst_2", type: "assistant", content: [{ type: "text", text: "第二轮补充结果" }] },
    );
    session.active = false;
    mock.emitSse({ type: "session.execution.succeeded", data: { sessionID: session.id } });
    await new Promise((r) => setTimeout(r, 25));

    cursor = batch3.at(-1)!.id;
    const batch4: import("../src/protocol.ts").Report[] = [];
    for await (const r of connector.events(ref, cursor)) batch4.push(r);
    const ready2 = batch4.find((r) => r.kind === "ready");
    assert.ok(ready2);
    assert.equal(ready2.text, "第二轮补充结果");

    // Reattach & cancel
    assert.equal(await connector.reattach(ref), "alive");
    await connector.cancel(ref, "用户取消");
    assert.deepEqual(mock.interruptedSessions, [session.id]);
    assert.equal(await connector.reattach({ ...ref, conversationId: "ses_missing" }), "lost");
  } finally {
    await connector.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DeepBotApp integrates OpenCode permission delegation switch and high-risk blocking", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-oc-app-"));
  const mock = await startMockOpenCodeServer("app-pw");
  let app: DeepBotApp | undefined;
  try {
    const oc = new OpenCodeConnector({
      dataDir: dir,
      url: mock.url,
      password: mock.password,
      pollMs: 10,
      env: { HOME: dir },
      activePermissions: async (assignmentId) => app?.activeAssignmentPermissions(assignmentId),
      activeApprovalContext: async (assignmentId) => app?.activeApprovalContext(assignmentId),
    });
    const fake = createTestModels();
    app = await DeepBotApp.open({
      dataDir: dir,
      storage: new MemoryStorage(),
      models: fake.models,
      provider: fake.provider,
      modelId: fake.modelId,
      connectors: [oc],
      debounceMs: 10,
    });

    // Verify mentionedAssignees picks opencode cleanly, and defers to Herdr when Herdr is registered & named
    const snap = await app.ledgerSnapshot();
    assert.equal(app.mentionedAssignees(snap, ["派给 OpenCode 桌面端帮我查一下"]).named, "opencode");
    assert.equal(app.mentionedAssignees(snap, ["用 OpenCode Dev 帮我写测试"]).named, "opencode");
    assert.equal(app.mentionedAssignees(snap, ["用 OpenCode Rune 帮我写测试"]).named, "opencode");
    assert.equal(app.mentionedAssignees(snap, ["用 OpenCode 帮我写测试"]).named, "opencode");
    const snapWithHerdr = structuredClone(snap);
    snapWithHerdr.data.connectors.push({
      id: "herdr", name: "Herdr", transport: "mcp", builtin: true, description: "", available: true,
      dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false },
      herdr: { controlExisting: false, agents: [{ id: "opencode", name: "OpenCode", models: [], installed: true }] },
    });
    assert.equal(app.mentionedAssignees(snapWithHerdr, ["在 Herdr 里用 OpenCode"]).named, "herdr");

    // Create work assigned to OpenCode with model & thinkingLevel
    const work = await app.createWork(
      "xiaocai",
      {
        title: "OpenCode 审批测试",
        goal: "运行测试命令",
        criteria: ["命令执行完成"],
        assignee: "opencode",
        opencodeModel: "google-ai-plan/gemini-4-neon",
        opencodeThinkingLevel: "high",
      },
      "oc-perm-test",
    );
    assert.equal(work.opencodeModel?.selection.modelID, "gemini-4-neon");
    assert.equal(work.opencodeModel?.selection.variant, "high");

    // Wait for assignment to attach to mock OpenCode session
    let sessionId: string | undefined;
    for (let i = 0; i < 40; i++) {
      const s = await app.ledgerSnapshot();
      const a = s.data.assignments.find((item) => item.workId === work.id);
      if (a?.sessionRef?.conversationId) {
        sessionId = a.sessionRef.conversationId;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(sessionId);
    const session = mock.sessions.get(sessionId)!;

    // 1. Low-risk permission request: blocked when herdrBotApproval is OFF
    session.pendingPerms.push({
      id: "per_low_1",
      sessionID: session.id,
      action: "shell",
      resources: ["git status"],
    });
    mock.emitSse({ type: "permission.asked", data: { sessionID: session.id, id: "per_low_1" } });

    let lowCardId: string | undefined;
    for (let i = 0; i < 40; i++) {
      const s = await app.ledgerSnapshot();
      const card = s.data.attentions.find((a) => a.workId === work.id && a.state === "open" && a.remoteRequest?.kind === "approval");
      if (card) {
        lowCardId = card.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(lowCardId);

    await assert.rejects(
      () => app!.respondOpenCodePermissionAsBot("xiaocai", {
        workId: work.id,
        attentionId: lowCardId!,
        decision: "approve",
        reason: "只读检查",
      }, "task-off"),
      /开关已关闭/,
    );

    // 2. Turn ON herdrBotApproval -> Bot can now approve low-risk permission
    await app.command({
      type: "settings.update",
      requestId: "req-enable-delegate",
      settings: { permissions: { ...DEFAULT_PERMS, herdrBotApproval: true } },
    });

    const approved = await app.respondOpenCodePermissionAsBot("xiaocai", {
      workId: work.id,
      attentionId: lowCardId,
      decision: "approve",
      reason: "git status 只读低风险",
    }, "task-on-low");
    assert.equal(approved.status, "submitted");
    assert.equal(mock.receivedPermReplies.at(-1)?.requestID, "per_low_1");
    assert.deepEqual(mock.receivedPermReplies.at(-1)?.body, { decision: "once" });

    // 3. High-risk permission request (rm -rf) MUST still be hard-blocked even when switch is ON!
    session.pendingPerms.push({
      id: "per_high_1",
      sessionID: session.id,
      action: "shell",
      resources: ["rm -rf /tmp/something"],
    });
    mock.emitSse({ type: "permission.asked", data: { sessionID: session.id, id: "per_high_1" } });

    let highCardId: string | undefined;
    for (let i = 0; i < 40; i++) {
      const s = await app.ledgerSnapshot();
      const card = s.data.attentions.find((a) => a.workId === work.id && a.state === "open" && a.id !== lowCardId);
      if (card) {
        highCardId = card.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(highCardId);

    await assert.rejects(
      () => app!.respondOpenCodePermissionAsBot("xiaocai", {
        workId: work.id,
        attentionId: highCardId!,
        decision: "approve",
        reason: "尝试放行删除",
      }, "task-on-high"),
      /高风险/,
    );

    const escalated = await app.respondOpenCodePermissionAsBot("xiaocai", {
      workId: work.id,
      attentionId: highCardId,
      decision: "escalate",
      reason: "涉及删除操作需用户确认",
    }, "task-on-escalate");
    assert.equal(escalated.status, "escalated");
  } finally {
    await app?.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCodeConnector opens dispatched session in local OpenCode Dev desktop once via deep link", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-oc-open-"));
  const mock = await startMockOpenCodeServer("open-pw");
  try {
    const svcDir = join(dir, ".local", "share", "opencode-rune", "profile", "xdg", "state", "opencode");
    mkdirSync(svcDir, { recursive: true });
    writeFileSync(join(svcDir, "service.json"), JSON.stringify({
      id: "svc-local",
      version: "0.0.0-dev-1427",
      url: mock.url,
      pid: process.pid,
      password: mock.password,
    }));

    const binDir = join(dir, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    const openedLog = join(dir, "opened.log");
    const fakeBin = join(binDir, "opencode-rune");
    writeFileSync(fakeBin, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${openedLog}"\n`);
    chmodSync(fakeBin, 0o755);

    // Intentionally omit ~/.local/bin from PATH to mirror GNOME .desktop launches.
    const connector = new OpenCodeConnector({
      dataDir: dir,
      pollMs: 10,
      env: { HOME: dir, PATH: "/usr/bin:/bin" },
    });
    try {
      const brief = makeBrief(dir);
      const ref = await connector.start({ assignmentId: "a-open-1", brief });
      const expectedLink = `opencode-rune://session?id=${encodeURIComponent(ref.conversationId!)}`;

      let lines: string[] = [];
      for (let i = 0; i < 40; i++) {
        if (existsSync(openedLog)) {
          lines = readFileSync(openedLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
          if (lines.length > 0) break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.deepEqual(lines, [expectedLink]);

      // Idempotent start retry and follow-up send must NOT spam-reopen the desktop tab.
      await connector.start({ assignmentId: "a-open-1", brief });
      await connector.send(ref, { inputId: "fu-open-1", text: "继续推进", delivery: "immediate" });
      await new Promise((r) => setTimeout(r, 80));
      const linesAfter = readFileSync(openedLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
      assert.deepEqual(linesAfter, [expectedLink]);
    } finally {
      await connector.close();
    }
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode desktop auto-open guardrails respect local service match, opt-out env, and launcher failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-oc-guard-"));
  const mock = await startMockOpenCodeServer("guard-pw");
  try {
    assert.equal(openCodeSessionDeepLink("ses_a/b"), "opencode-rune://session?id=ses_a%2Fb");

    const localEndpoint = {
      url: "http://localhost:49374",
      source: "configured" as const,
      serviceFile: {
        url: "http://127.0.0.1:49374",
        password: "pw",
        sourcePath: join(dir, "service.json"),
        alive: true,
      },
    };
    assert.equal(shouldOpenOpenCodeDesktop(localEndpoint, {}), true);
    assert.equal(shouldOpenOpenCodeDesktop(localEndpoint, { DEEPBOT_OPENCODE_AUTO_OPEN: "0" }), false);
    assert.equal(shouldOpenOpenCodeDesktop(localEndpoint, { DEEPBOT_OPENCODE_AUTO_OPEN: "false" }), false);
    assert.equal(shouldOpenOpenCodeDesktop({ url: "http://127.0.0.1:49374", source: "configured" }, {}), false);
    assert.equal(
      shouldOpenOpenCodeDesktop({
        ...localEndpoint,
        url: "http://127.0.0.1:4096",
      }, {}),
      false,
    );
    assert.equal(
      shouldOpenOpenCodeDesktop({
        ...localEndpoint,
        serviceFile: { ...localEndpoint.serviceFile, alive: false },
      }, {}),
      false,
    );

    const customBin = join(dir, "custom-rune");
    writeFileSync(customBin, "#!/bin/sh\nexit 1\n");
    chmodSync(customBin, 0o755);
    assert.equal(findOpenCodeRuneBinary({ HOME: dir, PATH: "", DEEPBOT_OPENCODE_BIN: customBin }, "linux"), customBin);
    assert.equal(findOpenCodeRuneBinary({ HOME: dir, PATH: "" }, "linux"), undefined);

    // Launcher failure (exit 1) must never fail OpenCodeConnector.start().
    const svcPath = join(dir, "service.json");
    writeFileSync(svcPath, JSON.stringify({ url: mock.url, pid: process.pid, password: mock.password }));
    const connector = new OpenCodeConnector({
      dataDir: dir,
      pollMs: 10,
      env: { HOME: dir, PATH: "", DEEPBOT_OPENCODE_SERVICE_FILE: svcPath, DEEPBOT_OPENCODE_BIN: customBin },
    });
    try {
      const ref = await connector.start({ assignmentId: "a-guard-1", brief: makeBrief(dir) });
      assert.ok(ref.conversationId?.startsWith("ses_mock_"));
    } finally {
      await connector.close();
    }
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
