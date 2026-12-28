import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";
import { OpenCodeConnector } from "../src/connectors/opencode.ts";
import { T3CodeConnector } from "../src/connectors/t3code.ts";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import { startT3Fixture } from "../test/fixtures/t3-mcp.mjs";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";

function quietModels() {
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

async function startMinimalOpenCodeServer() {
  let seq = 0;
  const models = [
    {
      id: "gemini-4-neon",
      modelID: "gemini-4-neon",
      providerID: "google-ai-plan",
      name: "Gemini 4 Neon",
      type: "chat",
      enabled: true,
      variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    },
  ];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const method = req.method ?? "GET";
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (method === "GET" && path === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: { stream: "ok" } })}\n\n`);
      return;
    }
    if (method === "GET" && path === "/api/info") return send(200, { version: "0.0.0-test", pid: process.pid, hostname: "localhost" });
    if (method === "GET" && path === "/api/model") return send(200, { location: { directory: "/tmp" }, data: models });
    if (method === "GET" && path === "/api/model/default") return send(200, { location: { directory: "/tmp" }, data: models[0] });
    if (method === "GET" && path === "/api/session/active") return send(200, { data: {} });
    if (method === "POST" && path === "/api/session") return send(200, { data: { id: `ses_route_${++seq}` } });
    if (method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(path)) return send(200, { data: { id: `msg_${++seq}` } });
    if (method === "GET" && /^\/api\/session\/[^/]+$/.test(path)) return send(200, { data: { id: path.split("/").pop() } });
    if (method === "GET" && /^\/api\/session\/[^/]+\/(?:message|inbox|permission|form)$/.test(path)) return send(200, { data: [] });
    send(404, { message: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

test("dispatch assignee priority is user-named -> explicit requested -> rules -> self across OpenCode, T3, Herdr (local/remote) and self", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-route-priority-"));
  const herdrAppHome = join(dir, "herdr-app");
  await mkdir(herdrAppHome, { recursive: true });
  await writeFile(
    join(herdrAppHome, "shared.json"),
    JSON.stringify({
      "new-menu.agents": {
        "": [
          { key: "antigravity", name: "Antigravity", run: ["agy"], installed: true },
          { key: "claude", name: "Claude Code", run: ["claude"], installed: true },
        ],
        vps: [
          { key: "claude", name: "Claude Code", run: ["claude"], installed: true },
          { key: "antigravity", name: "Antigravity", run: ["agy"], installed: true },
        ],
      },
    }),
  );

  const ocServer = await startMinimalOpenCodeServer();
  const t3Server = await startT3Fixture({ root: dir });
  const herdrCore = fakeHerdr(true, { app: "antigravity", foreground: "antigravity" }, {
    machines: [{ name: "vps", host: "ubuntu@10.0.0.2", state: "connected" }],
  });

  const oc = new OpenCodeConnector({
    dataDir: dir,
    url: ocServer.url,
    pollMs: 100,
    env: { HOME: dir, DEEPBOT_OPENCODE_AUTO_OPEN: "0" },
  });
  const t3 = new T3CodeConnector({ dataDir: dir, url: t3Server.url, token: "secret" });
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: {
      hc: process.execPath,
      app: process.execPath,
      controlExisting: false,
      agents: [
        { id: "antigravity", name: "Antigravity", command: "agy", args: [], models: [] },
        { id: "claude", name: "Claude Code", command: "claude", args: [], models: [] },
      ],
      machines: {
        vps: { defaultFolder: "/srv/vps", allowedFolders: ["/srv/vps"] },
      },
    },
    run: herdrCore.run,
    pathContext: { env: { HERDR_APP_HOME: herdrAppHome } },
  });

  const fake = quietModels();
  const app = await DeepBotApp.open({
    dataDir: dir,
    storage: new MemoryStorage(),
    models: fake.models,
    provider: fake.provider,
    modelId: fake.modelId,
    connectors: [oc, t3, herdr],
    debounceMs: 600_000,
    tickMs: 50,
  });

  const sendPerson = async (requestId: string, text: string) => {
    await app.command({ type: "message.send", botId: "xiaocai", threadId: "dm:xiaocai", text, requestId });
    return (await app.ledgerSnapshot()).data.messages.find((m) => m.requestId === requestId)!.id;
  };
  const assigneeOf = async (workId: string) =>
    (await app.ledgerSnapshot()).data.assignments.find((a) => a.workId === workId)?.assignee;

  try {
    // Replicate two catch-all rules: default Herdr Antigravity, then newer default T3 Code.
    await app.command({
      type: "rule.upsert",
      requestId: "rule-herdr-all",
      rule: {
        id: "r-herdr-all",
        botId: "xiaocai",
        name: "默认 Herdr Antigravity",
        match: { keywords: ["*"] },
        assignee: "herdr",
        herdrAgent: "antigravity",
        askFirst: false,
        enabled: true,
        confirmed: true,
      },
    });
    await app.command({
      type: "rule.upsert",
      requestId: "rule-t3-all",
      rule: {
        id: "r-t3-all",
        botId: "xiaocai",
        name: "默认 T3 Code",
        match: { keywords: ["*"] },
        assignee: "t3code",
        askFirst: false,
        enabled: true,
        confirmed: true,
      },
    });

    const genericMsg = await sendPerson("msg-generic", "拍一个活去测试一下");

    // 1. Explicit opencode beats catch-all rules and actually dispatches to OpenCode Dev.
    const ocWork = await app.createWork("xiaocai", {
      title: "指定 OpenCode 测试",
      goal: "运行测试",
      criteria: ["完成"],
      assignee: "opencode",
      sourceMessageIds: [genericMsg],
    }, "explicit-opencode");
    assert.equal(await assigneeOf(ocWork.id), "opencode");

    // 2. Explicit opencode + model/thinkingLevel succeeds without executor/model mismatch error.
    const ocModelWork = await app.createWork("xiaocai", {
      title: "指定 OpenCode 带模型",
      goal: "带模型运行测试",
      criteria: ["完成"],
      assignee: "opencode",
      opencodeModel: "google-ai-plan/gemini-4-neon",
      opencodeThinkingLevel: "high",
      sourceMessageIds: [genericMsg],
    }, "explicit-opencode-model");
    assert.equal(await assigneeOf(ocModelWork.id), "opencode");
    assert.deepEqual(ocModelWork.opencodeModel, {
      assignee: "opencode",
      selection: { providerID: "google-ai-plan", modelID: "gemini-4-neon", variant: "high" },
    });

    // 2b. OpenCode model option alone infers opencode and beats catch-all rules.
    const inferredOcWork = await app.createWork("xiaocai", {
      title: "仅传 OpenCode 模型参数",
      goal: "推断 OpenCode",
      criteria: ["完成"],
      opencodeModel: "google-ai-plan/gemini-4-neon",
      sourceMessageIds: [genericMsg],
    }, "inferred-opencode-model");
    assert.equal(await assigneeOf(inferredOcWork.id), "opencode");

    // 3. Explicit local herdr & remote herdr:vps beat newer T3 catch-all rule.
    const localHerdrWork = await app.createWork("xiaocai", {
      title: "显式指定本机 Herdr",
      goal: "本机 Herdr 测试",
      criteria: ["完成"],
      assignee: "herdr",
      sourceMessageIds: [genericMsg],
    }, "explicit-local-herdr");
    assert.equal(await assigneeOf(localHerdrWork.id), "herdr");
    assert.deepEqual(localHerdrWork.herdrLaunch, { assignee: "herdr", agent: "antigravity" });

    const remoteHerdrWork = await app.createWork("xiaocai", {
      title: "显式指定远端 Herdr",
      goal: "远端 Herdr 测试",
      criteria: ["完成"],
      assignee: "herdr:vps",
      herdrAgent: "claude",
      sourceMessageIds: [genericMsg],
    }, "explicit-remote-herdr");
    assert.equal(await assigneeOf(remoteHerdrWork.id), "herdr:vps");
    assert.deepEqual(remoteHerdrWork.herdrLaunch, { assignee: "herdr:vps", agent: "claude" });

    // 4. Explicit t3code beats a newer Herdr catch-all rule, and explicit self beats rules too.
    await app.command({
      type: "rule.upsert",
      requestId: "rule-herdr-newest",
      rule: {
        id: "r-herdr-newest",
        botId: "xiaocai",
        name: "默认 Herdr Antigravity",
        match: { keywords: ["*"] },
        assignee: "herdr",
        herdrAgent: "antigravity",
        askFirst: false,
        enabled: true,
        confirmed: true,
      },
    });
    const explicitT3Work = await app.createWork("xiaocai", {
      title: "显式指定 T3 Code",
      goal: "T3 测试",
      criteria: ["完成"],
      assignee: "t3code",
      sourceMessageIds: [genericMsg],
    }, "explicit-t3code");
    assert.equal(await assigneeOf(explicitT3Work.id), "t3code");

    const explicitSelfWork = await app.createWork("xiaocai", {
      title: "显式指定 self",
      goal: "self 测试",
      criteria: ["完成"],
      assignee: "self",
      sourceMessageIds: [genericMsg],
    }, "explicit-self");
    assert.equal(await assigneeOf(explicitSelfWork.id), "self");

    // 5. Without explicit assignee, the latest confirmed catch-all rule still takes effect.
    const ruleWork = await app.createWork("xiaocai", {
      title: "未指定走规矩",
      goal: "默认走规矩",
      criteria: ["完成"],
      sourceMessageIds: [genericMsg],
    }, "fallback-rule");
    assert.equal(await assigneeOf(ruleWork.id), "herdr");
    assert.deepEqual(ruleWork.herdrLaunch, { assignee: "herdr", agent: "antigravity" });

    // 5b. An askFirst rule on t3code prompts when unassigned, but does NOT block an explicit opencode request.
    await app.command({
      type: "rule.upsert",
      requestId: "rule-t3-askfirst",
      rule: {
        id: "r-t3-askfirst",
        botId: "xiaocai",
        name: "默认 T3 Code 先确认",
        match: { keywords: ["*"] },
        assignee: "t3code",
        askFirst: true,
        enabled: true,
        confirmed: true,
      },
    });
    const askFirstWork = await app.createWork("xiaocai", {
      title: "未指定触发先问",
      goal: "走 T3 先确认",
      criteria: ["完成"],
      sourceMessageIds: [genericMsg],
    }, "rule-askfirst");
    assert.equal(askFirstWork.assignmentId, undefined);
    assert.ok((await app.ledgerSnapshot()).data.attentions.some((a) => a.workId === askFirstWork.id && a.kind === "decision"));

    const ocBypassAskFirst = await app.createWork("xiaocai", {
      title: "指定 OpenCode 不受 T3 先问规矩拦截",
      goal: "直接派给 OpenCode",
      criteria: ["完成"],
      assignee: "opencode",
      sourceMessageIds: [genericMsg],
    }, "explicit-opencode-no-askfirst");
    assert.equal(await assigneeOf(ocBypassAskFirst.id), "opencode");

    // 6. User explicitly naming an executor in chat still beats frontend explicit assignee.
    const namedT3Msg = await sendPerson("msg-named-t3", "这次用 T3 Code 帮我跑一下");
    const userNamedWork = await app.createWork("xiaocai", {
      title: "用户原话点名优先",
      goal: "原话点名 T3",
      criteria: ["完成"],
      assignee: "opencode",
      sourceMessageIds: [namedT3Msg],
    }, "user-named-beats-requested");
    assert.equal(await assigneeOf(userNamedWork.id), "t3code");

    await assert.rejects(
      app.createWork("xiaocai", {
        title: "用户点名与模型冲突仍报错",
        goal: "原话点名 T3 却传 OpenCode 模型",
        criteria: ["完成"],
        assignee: "opencode",
        opencodeModel: "google-ai-plan/gemini-4-neon",
        sourceMessageIds: [namedT3Msg],
      }, "user-named-model-conflict"),
      /实际派活对象与指定 OpenCode Dev 模型所属执行器不同/,
    );

    // 7. With no naming, no explicit assignee, and no enabled rule, fallback is self.
    for (const r of (await app.ledgerSnapshot()).data.rules) {
      await app.command({ type: "rule.upsert", requestId: `disable-${r.id}`, rule: { ...r, enabled: false } });
    }
    const defaultSelfWork = await app.createWork("xiaocai", {
      title: "兜底 self",
      goal: "无规矩无指定",
      criteria: ["完成"],
      sourceMessageIds: [genericMsg],
    }, "default-self");
    assert.equal(await assigneeOf(defaultSelfWork.id), "self");
  } finally {
    await app.close();
    await ocServer.close();
    await t3Server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
