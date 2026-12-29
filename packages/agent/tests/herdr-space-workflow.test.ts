import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Message as ModelMessage, Model, StreamOptions, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { buildFrontStateSlices } from "../src/bot/tools.ts";
import type { AgentMessage } from "../src/protocol.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function eventually(check: () => unknown | Promise<unknown>, label: string, timeout = 7000) {
  const deadline = Date.now() + timeout;
  let error: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (e) {
      error = e;
    }
    await sleep(15);
  }
  throw new Error(`Timeout: ${label}${error ? ` (${String(error)})` : ""}`);
}

const content = (m: ModelMessage | undefined) =>
  !m ? "" : typeof m.content === "string" ? m.content : m.content.filter((x) => x.type === "text").map((x) => x.text).join("");
const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];
const call = (name: string, args: ToolCall["arguments"] = {}): AssistantMessage["content"] => [
  { type: "toolCall", id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args },
];

type Script = (messages: ModelMessage[]) => AssistantMessage["content"] | Promise<AssistantMessage["content"]>;

function mockModels(script: Script) {
  const requests: ModelMessage[][] = [];
  const model: Model<Api> = {
    id: "test-model",
    name: "Test model",
    api: "test",
    provider: "test",
    baseUrl: "http://test.invalid",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = (_model: Model<Api>, context: TranscriptContext, _options?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    const messages = structuredClone(context.messages);
    requests.push(messages);
    const result: AssistantMessage = {
      role: "assistant",
      content: [],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(async () => {
      events.push({ type: "start", partial: result });
      try {
        result.content = await script(messages);
        const reason = result.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop";
        result.stopReason = reason;
        events.push({ type: "done", reason, message: result });
      } catch (e) {
        result.stopReason = "error";
        result.errorMessage = String(e);
        events.push({ type: "error", reason: "error", error: result });
      }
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
  return { models, requests };
}

type FakeSpaceRecord = {
  id: string;
  label: string;
  folder: string;
  extraDirs: string[];
  panes: { pane_id: string; tab_id: string; workspace_id: string; agent: string; agent_status: string; cwd: string; title: string }[];
};

async function startFakeBridgeServer() {
  const token = "fake-bridge-token-123456";
  const spaces = new Map<string, FakeSpaceRecord>();
  const closedSpaces: string[] = [];
  let seq = 1;

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { code: "unauthorized", message: "bad token" } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    const sendJson = (status: number, payload: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(payload));
    };

    if (req.method === "GET" && parsedUrl.pathname === "/api/herdr/snapshot") {
      const workspaces = [...spaces.values()].map((s) => ({
        workspace_id: s.id,
        label: s.label,
        folder: s.folder,
        extra_dirs: s.extraDirs,
      }));
      const panes = [...spaces.values()].flatMap((s) => s.panes);
      return sendJson(200, { online: true, snapshot: { workspaces, tabs: [], panes } });
    }

    if (req.method === "PUT" && parsedUrl.pathname === "/api/herdr/workspace-dirs") {
      const ws = spaces.get(String(body.workspace ?? ""));
      if (!ws) return sendJson(404, { error: { message: "workspace not found" } });
      ws.extraDirs = Array.isArray(body.dirs) ? body.dirs.map(String) : [];
      return sendJson(200, { workspace: ws.id, dirs: ws.extraDirs });
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/herdr/workspace/git/status") {
      return sendJson(200, {
        isGitRepo: true,
        branch: "main",
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [{ path: "src/index.ts", status: "M", staged: false }],
        conflicted: [],
      });
    }

    if (req.method === "POST" && parsedUrl.pathname === "/api/herdr/rpc") {
      const { method, params } = body as { method: string; params: Record<string, unknown> };
      if (method === "workspace.create") {
        const key = `sp${seq++}`;
        const id = `hc:${key}`;
        const paneId = `hc:t-shell-${seq}`;
        const folder = String(params.cwd ?? "");
        const label = String(params.label ?? "workspace");
        const extraDirs = Array.isArray(params.extra_dirs) ? params.extra_dirs.map(String) : [];
        spaces.set(id, {
          id,
          label,
          folder,
          extraDirs,
          panes: [{ pane_id: paneId, tab_id: `hc:tab-${seq}`, workspace_id: id, agent: "", agent_status: "idle", cwd: folder, title: label }],
        });
        return sendJson(200, { result: { workspace: { workspace_id: id }, root_pane: { pane_id: paneId } } });
      }
      if (method === "workspace.rename") {
        const ws = spaces.get(String(params.workspace_id ?? ""));
        if (!ws) return sendJson(200, { error: { message: "workspace not found" } });
        ws.label = String(params.label ?? ws.label);
        return sendJson(200, { result: { ok: true } });
      }
      if (method === "workspace.close") {
        const id = String(params.workspace_id ?? "");
        if (!spaces.has(id)) return sendJson(200, { error: { message: "workspace not found" } });
        spaces.delete(id);
        closedSpaces.push(id);
        return sendJson(200, { result: { ok: true } });
      }
      if (method === "tab.create") {
        const ws = spaces.get(String(params.workspace_id ?? ""));
        if (!ws) return sendJson(200, { error: { message: "workspace not found" } });
        const paneId = `hc:t-wt-${seq++}`;
        const baseCwd = String(params.cwd ?? ws.folder);
        const wtPath = `${baseCwd}/.worktree-test`;
        await mkdir(wtPath, { recursive: true });
        return sendJson(200, {
          result: {
            root_pane: { pane_id: paneId },
            ...(params.worktree ? { worktree: { path: wtPath, branch: "herdr/feat-1" } } : {}),
          },
        });
      }
      return sendJson(200, { result: {} });
    }

    sendJson(404, { error: { message: `unknown route ${parsedUrl.pathname}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    spaces,
    closedSpaces,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("Bot creates a multi-folder Herdr space, routes future threads into it without folder_remember, verifies files in extraDirs, and closes space only after user confirmation", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-herdr-workflow-"));
  const backendDir = await realpath(await mkdtemp(join(tmpdir(), "deepbot-proj-backend-")));
  const frontendDir = await realpath(await mkdtemp(join(tmpdir(), "deepbot-proj-frontend-")));
  await writeFile(join(frontendDir, "ui-check.txt"), "frontend verified ok");

  const bridge = await startFakeBridgeServer();
  const hcCalls: string[][] = [];
  let termSeq = 10;
  const fakeRun = async (_bin: string, args: string[]) => {
    hcCalls.push(args);
    if (args[0] === "server" && args[1] === "status") return { code: 0, stdout: JSON.stringify({ running: true }), stderr: "" };
    if (args[0] === "machine" && args[1] === "ls") return { code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" };
    if (args[0] === "run") {
      const addr = `t${termSeq++}`;
      return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
    }
    if (args[0] === "wait") return { code: 0, stdout: JSON.stringify({ state: "live", status: "idle" }), stderr: "" };
    if (args[0] === "get") {
      const addr = args.at(-1)!;
      return { code: 0, stdout: JSON.stringify({ address: addr, state: "live", status: { state: "idle", app: "claude" }, turn: 0, labels: { "deepbot.started": "1" } }), stderr: "" };
    }
    if (args[0] === "send") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    if (args[0] === "kill") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    if (args[0] === "rm") {
      const addr = args.at(-1)!;
      return { code: 0, stdout: JSON.stringify({ removed: addr }), stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  };

  const connector = new HerdrConnector({
    dataDir,
    internalOnly: true,
    bridge: { url: bridge.url, token: bridge.token },
    observeMs: 0,
    bootMs: 0,
    run: fakeRun,
    config: {
      hc: process.execPath,
      app: "/nonexistent/herdr-app",
      controlExisting: false,
      agents: [{ id: "claude", name: "Claude Code", command: process.execPath }],
    },
  });

  let createdSpaceId = "";
  const events: AgentMessage[] = [];
  const mock = mockModels((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    if (last?.role === "toolResult") return call("pass");
    if (prompt.includes("派活结构化汇报")) return call("pass");
    if (prompt.includes("帮这个文件夹开个空间并定规矩")) {
      return call("route_propose", {
        name: "后端空间派活",
        keywords: ["*"],
        directory: backendDir,
        assignee: "herdr",
        herdrSpace: createdSpaceId,
        herdrWorktree: true,
        askFirst: false,
      });
    }
    if (prompt.includes("在空间里修前端")) {
      return call("work_start", {
        reply: "已在支付联调空间启动修复",
        title: "修复前端联调",
        goal: "修复 frontend 目录的登录状态",
        assignee: "herdr",
        herdrSpace: createdSpaceId,
        folder: frontendDir,
      });
    }
    if (prompt.includes("帮我把支付联调空间关掉")) {
      return call("herdr_space_close", { space: createdSpaceId });
    }
    return text("ok");
  });

  const app = await DeepBotApp.open({
    dataDir,
    ...mock,
    provider: "test",
    modelId: "test-model",
    tickMs: 20,
    debounceMs: 10,
    storage: new MemoryStorage(),
    connectors: [connector],
    emit: (e) => events.push(e),
  });

  try {
    // 1. Bot creates a Herdr space for backendDir and mounts frontendDir directly (no folder_remember needed)
    const created = (await connector.callTool("herdr_space_new", {
      name: "支付联调",
      folder: backendDir,
    })) as { space: string; spaceKey: string; extraDirs: string[] };
    createdSpaceId = created.space;
    assert.equal(created.space, "hc:sp1");

    const updated = (await connector.callTool("herdr_space_folders", {
      space: createdSpaceId,
      action: "add",
      folders: [frontendDir],
    })) as { extraDirs: string[] };
    assert.deepEqual(updated.extraDirs, [frontendDir]);

    // Ensure connector itself rejects unguarded herdr_space_close in internalOnly mode
    const exposedNames = (await connector.tools()).map((t) => t.name);
    assert.equal(exposedNames.includes("herdr_space_close"), false);
    assert.equal(exposedNames.includes("herdr_space_folders"), true);
    assert.equal(exposedNames.includes("herdr_space_inspect"), true);
    assert.equal(exposedNames.includes("herdr_space_rename"), true);
    await assert.rejects(connector.callTool("herdr_space_close", { space: createdSpaceId }), /确认卡片/);

    // 2. Refresh cache and verify Bot's foreground state slice sees the live space & extraDirs
    await app.refreshHerdrSpacesCache(true);
    const l0 = await app.ledger();
    const bot = l0.data.bots.find((b) => b.id === "xiaocai")!;
    const slices = buildFrontStateSlices(app, l0, bot, bot.threadId);
    const spaceSlice = slices.find((s) => s.key === "herdrSpaces");
    assert.ok(spaceSlice && spaceSlice.content.includes("支付联调"), "herdrSpaces slice should include space name");
    assert.ok(spaceSlice.content.includes(frontendDir), "herdrSpaces slice should include mounted extraDirs");

    // 3. Bot proposes a RouteRule binding this folder to the Herdr space + worktree; user confirms it
    await app.command({
      type: "message.send",
      requestId: "req-rule",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "帮这个文件夹开个空间并定规矩",
    });
    await eventually(
      async () => (await app.ledger()).data.attentions.some((a) => a.kind === "rule" && a.state === "open"),
      "rule confirmation card opened",
    );
    const ruleCard = (await app.ledger()).data.attentions.find((a) => a.kind === "rule" && a.state === "open")!;
    assert.equal(ruleCard.rule?.herdrSpace, createdSpaceId);
    assert.equal(ruleCard.rule?.herdrWorktree, true);
    assert.ok(ruleCard.question.includes("支付联调"));
    await app.command({
      type: "attention.reply",
      requestId: "req-rule-confirm",
      attentionId: ruleCard.id,
      value: "确认",
    });
    const confirmedRule = (await app.ledger()).data.rules.find((r) => r.id === ruleCard.rule!.id)!;
    assert.equal(confirmedRule.confirmed, true);
    assert.equal(confirmedRule.herdrSpace, createdSpaceId);

    // 4. Bot dispatches a thread into frontendDir (mounted in the space, NOT in bot.folders!)
    await app.command({
      type: "message.send",
      requestId: "req-dispatch",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "在空间里修前端",
    });
    await eventually(
      async () => (await app.ledger()).data.assignments.some((a) => a.assignee === "herdr" && a.sessionRef?.conversationId),
      "Herdr assignment launched into space",
    );
    const ledgerAfterDispatch = await app.ledger();
    const work = ledgerAfterDispatch.data.works.find((w) => w.title === "修复前端联调")!;
    const assignment = ledgerAfterDispatch.data.assignments.find((a) => a.workId === work.id)!;
    assert.equal(work.cwd, frontendDir);
    assert.equal(work.herdrLaunch?.space, createdSpaceId);
    assert.equal(assignment.brief.herdrSpace, createdSpaceId);

    // Verify hc run started a persistent --keep shell in real spaceKey (`sp1`, never `deepbot-*-hash`)
    // and launched the agent inside it with --add-dir backendDir!
    const runCall = hcCalls.find((args) => args[0] === "run")!;
    assert.ok(runCall.includes("--keep"), `expected --keep in ${JSON.stringify(runCall)}`);
    assert.equal(runCall.includes("--"), false, `expected persistent shell launch without -- argv: ${JSON.stringify(runCall)}`);
    assert.ok(runCall.includes("herdr.space=sp1"), `expected herdr.space=sp1 in ${JSON.stringify(runCall)}`);
    assert.equal(runCall.some((arg) => arg.startsWith("herdr.space=deepbot-")), false);
    const launchSend = hcCalls.find((args) => args[0] === "send" && args.at(-2) === assignment.sessionRef?.conversationId);
    assert.ok(launchSend, "expected shell launch command send");
    const launchedCmd = launchSend.at(-1) ?? "";
    assert.ok(launchedCmd.includes(`--add-dir ${backendDir}`) || launchedCmd.includes(`--add-dir '${backendDir}'`), `expected --add-dir ${backendDir} in ${launchedCmd}`);

    // Verify Bot's foreground verification context can read files inside mounted extraDirs!
    const fgCtx = await app.workingContext(ledgerAfterDispatch.data.threads.find((t) => t.id === "dm:xiaocai")!.conversationId);
    assert.ok(fgCtx.roots.includes(frontendDir), "foreground verification roots must include space mounted frontendDir");
    assert.ok(fgCtx.roots.includes(backendDir), "foreground verification roots must include space main backendDir");

    // 5. Bot requests closing the space -> opens confirmation card, cannot be confirmed by plain text, executes on card confirm!
    await app.command({
      type: "message.send",
      requestId: "req-close-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "帮我把支付联调空间关掉",
    });
    await eventually(
      async () => (await app.ledger()).data.attentions.some((a) => a.herdrSpaceClose?.spaceId === createdSpaceId && a.state === "open"),
      "herdr space close confirmation card opened",
    );
    const closeCard = (await app.ledger()).data.attentions.find((a) => a.herdrSpaceClose?.spaceId === createdSpaceId && a.state === "open")!;
    assert.deepEqual(closeCard.options, ["关闭空间", "取消"]);
    assert.equal(closeCard.herdrSpaceClose?.name, "支付联调");
    assert.equal(closeCard.herdrSpaceClose?.folder, backendDir);
    assert.deepEqual(closeCard.herdrSpaceClose?.extraDirs, [frontendDir]);

    // Plain text "同意" must NOT resolve the close confirmation card
    await app.command({
      type: "message.send",
      requestId: "req-close-text-bypass",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "同意",
    });
    assert.equal(bridge.closedSpaces.length, 0);
    assert.equal((await app.ledger()).data.attentions.find((a) => a.id === closeCard.id)?.state, "open");

    // Clicking "取消" keeps the space open
    await app.command({
      type: "attention.reply",
      requestId: "req-close-cancel",
      attentionId: closeCard.id,
      value: "取消",
    });
    assert.equal(bridge.closedSpaces.length, 0);
    assert.ok(bridge.spaces.has(createdSpaceId));

    // Request close again and click "关闭空间" -> actually closes via bridge!
    await app.command({
      type: "message.send",
      requestId: "req-close-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "帮我把支付联调空间关掉",
    });
    await eventually(
      async () => (await app.ledger()).data.attentions.some((a) => a.id !== closeCard.id && a.herdrSpaceClose?.spaceId === createdSpaceId && a.state === "open"),
      "second herdr space close confirmation card opened",
    );
    const closeCard2 = (await app.ledger()).data.attentions.find((a) => a.id !== closeCard.id && a.herdrSpaceClose?.spaceId === createdSpaceId && a.state === "open")!;
    await app.command({
      type: "attention.reply",
      requestId: "req-close-confirm",
      attentionId: closeCard2.id,
      value: "关闭空间",
    });
    assert.deepEqual(bridge.closedSpaces, [createdSpaceId]);
    assert.equal(bridge.spaces.has(createdSpaceId), false);
    const closedNotice = (await app.ledger()).data.messages.find((m) => m.requestId === `herdr-space-close-answer:${closeCard2.id}`);
    assert.ok(closedNotice?.text.includes("已关闭 Herdr 空间「支付联调」"));
  } finally {
    await app.close();
    await bridge.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(backendDir, { recursive: true, force: true });
    await rm(frontendDir, { recursive: true, force: true });
  }
});
