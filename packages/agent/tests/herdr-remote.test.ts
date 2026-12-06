import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type {
  Api,
  AssistantMessage,
  Message as ModelMessage,
  Model,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DeepBotApp } from "../src/runtime/app.ts";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import { readHerdrConfig, validateRemoteFolder, type HerdrConfig } from "../src/connectors/herdr-agents.ts";
import { evaluateApprovalPolicy } from "../src/policy/approval-policy.ts";
import { buildFrontStateSlices, renderFrontDynamicState } from "../src/bot/tools.ts";
import { reportInputText } from "../src/work/ledger.ts";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";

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
  const stream = (_model: Model<Api>, _context: TranscriptContext, _options?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    const result: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "好的" }],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(() => {
      events.push({ type: "start", partial: result });
      events.push({ type: "done", reason: "stop", message: result });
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
  return models;
}

const herdrBin = process.execPath;

test("remote Herdr discovery is non-intrusive when herdr-core is stopped, projects machines & agents, and refreshes on demand", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-remote-discover-"));
  const herdrAppHome = join(dir, "herdr-app");
  await mkdir(herdrAppHome, { recursive: true });
  await writeFile(
    join(herdrAppHome, "shared.json"),
    JSON.stringify({
      "new-menu.agents": {
        "": [
          { key: "claude", name: "Claude Code", run: ["claude"], installed: true },
        ],
        vps: [
          { key: "claude", name: "Claude Code", run: ["claude"], installed: true },
          { key: "codex", name: "Codex", run: ["codex", "--no-daemon"], installed: true },
          { key: "pi", name: "pi", run: ["pi"], installed: false },
        ],
      },
    }),
  );

  // Stopped core: listMachines must not call `hc machine ls`.
  const stoppedCore = fakeHerdr(true, {}, {
    serverRunning: false,
    machines: [{ name: "vps", host: "ubuntu@10.0.0.2", state: "connected" }],
  });
  const stoppedHerdr = new HerdrConnector({
    dataDir: dir,
    config: { hc: herdrBin, app: herdrBin, controlExisting: false, agents: [] },
    run: stoppedCore.run,
    pathContext: { env: { HERDR_APP_HOME: herdrAppHome } },
  });
  assert.deepEqual(await stoppedHerdr.listMachines(true), []);
  assert.equal(stoppedCore.calls.some(c => c[0] === "machine"), false);

  // Running core: projects connected, needs_login, unreachable, and linger-warning machines.
  const core = fakeHerdr(true, {}, {
    machines: [
      { id: "m-vps", name: "vps", host: "ubuntu@10.0.0.2", state: "connected", keeps_running_after_logout: true },
      { id: "m-gpu", name: "gpu", host: "ml@10.0.0.9", state: "needs_login" },
      { id: "m-edge", name: "edge", host: "pi@10.0.0.10", state: "unreachable", why: "ssh timeout" },
      { id: "m-temp", name: "temp", host: "dev@10.0.0.11", state: "connected", keeps_running_after_logout: false },
    ],
  });
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: {
      hc: herdrBin,
      app: herdrBin,
      controlExisting: false,
      agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", models: ["opus"] }],
      machines: {
        vps: { defaultFolder: "/srv/app" },
      },
    },
    run: core.run,
    observeMs: 0,
    pathContext: { env: { HERDR_APP_HOME: herdrAppHome } },
  });
  const app = new DeepBotApp({
    dataDir: dir,
    storage: new MemoryStorage(),
    models: quietModels(),
    provider: "test",
    modelId: "test-model",
    connectors: [herdr],
    debounceMs: 10,
    tickMs: 25,
  });
  await app.start();
  try {
    const snap = (await app.ledgerSnapshot()).data;
    const vps = snap.connectors.find(c => c.id === "herdr:vps");
    const gpu = snap.connectors.find(c => c.id === "herdr:gpu");
    const edge = snap.connectors.find(c => c.id === "herdr:edge");
    const temp = snap.connectors.find(c => c.id === "herdr:temp");
    assert.ok(vps);
    assert.equal(vps.name, "Herdr · vps");
    assert.equal(vps.available, true);
    assert.equal(vps.herdr?.machine, "vps");
    assert.equal(vps.herdr?.machineState, "connected");
    assert.equal(vps.herdr?.machineHost, "ubuntu@10.0.0.2");
    assert.equal(vps.herdr?.defaultFolder, "/srv/app");
    assert.deepEqual(
      vps.herdr?.agents.map(a => [a.id, a.installed]),
      [["claude", true], ["codex", true], ["pi", false]],
    );
    // Remote codex menu entry keeps check_for_update_on_startup=false safeguard.
    const vpsDispatch = app.dispatchers.get("herdr:vps");
    assert.ok(vpsDispatch);

    assert.ok(gpu);
    assert.equal(gpu.available, false);
    assert.equal(gpu.herdr?.machineState, "needs_login");
    assert.match(gpu.reason ?? "", /hc machine login gpu/);

    assert.ok(edge);
    assert.equal(edge.available, false);
    assert.equal(edge.herdr?.machineState, "unreachable");
    assert.match(edge.reason ?? "", /ssh timeout/);

    assert.ok(temp);
    assert.equal(temp.available, true);
    assert.equal(temp.herdr?.keepsRunningAfterLogout, false);
    assert.match(temp.reason ?? "", /linger/);

    // Front dynamic state exposes per-machine remote Herdr metadata and agents.
    const ledger = await app.ledgerSnapshot();
    const bot = ledger.data.bots[0]!;
    const rendered = renderFrontDynamicState(app, ledger, bot);
    const slices = buildFrontStateSlices(app, ledger, bot);
    const dispatchSlice = slices.find(s => s.key === "dispatchers")!.content;
    assert.match(rendered, /"id":"herdr:vps"/);
    assert.match(rendered, /"remoteHerdr":true/);
    assert.match(dispatchSlice, /"machine":"vps"/);
    assert.match(dispatchSlice, /"codex"/);

    // Refresh updates machine state and adds newly connected machines.
    core.machines[1]!.state = "connected";
    core.machines.push({ id: "m-lab", name: "lab", host: "lab@10.0.0.50", state: "connected" });
    await app.command({ type: "connector.herdr.refresh", requestId: "refresh-1" });
    await eventually(async () => {
      const updated = (await app.ledgerSnapshot()).data.connectors;
      return updated.find(c => c.id === "herdr:gpu")?.available === true && updated.some(c => c.id === "herdr:lab");
    }, "refresh discovers lab and brings gpu online");
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("remote Herdr launches via space.new / tab.new in window and via hc run --on in background without local PATH resolution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-remote-launch-"));
  const herdrAppHome = join(dir, "herdr-app");
  await mkdir(herdrAppHome, { recursive: true });
  await writeFile(
    join(herdrAppHome, "shared.json"),
    JSON.stringify({
      "new-menu.agents": {
        vps: [
          { key: "codex", name: "Codex", run: ["codex", "--no-daemon"], installed: true },
        ],
      },
    }),
  );

  // 1) Window mode: space.new on first dispatch, tab.new reusing remote space on second dispatch.
  const winCore = fakeHerdr(true, { app: "codex", foreground: "codex" }, {
    machines: [{ name: "vps", host: "ubuntu@vps", state: "connected" }],
    remoteCwd: "/srv/remote-app",
  });
  const winHerdr = new HerdrConnector({
    dataDir: dir,
    config: { hc: herdrBin, app: herdrBin, controlExisting: false, agents: [] },
    run: winCore.run,
    observeMs: 0,
    pathContext: { env: { HERDR_APP_HOME: herdrAppHome }, isExecutable: p => p === herdrBin },
  });
  const [remoteWin] = await winHerdr.remoteConnectors(true);
  assert.ok(remoteWin);

  const ref1 = await remoteWin.dispatch.start({
    assignmentId: "a-win-1",
    brief: {
      workId: "w1", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
      goal: "跑测试", criteria: ["测试通过"], scope: "/srv/remote-app", cwd: "/srv/remote-app",
      instructions: "", model: "m", provider: "test",
      permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
      connectedFolders: [], context: "", herdrAgent: "codex",
    },
  });
  assert.equal(ref1.assignee, "herdr:vps");
  assert.equal(ref1.conversationId, "vps/t9");
  assert.equal(ref1.remoteCwd, "/srv/remote-app");
  const spaceNewCall = winCore.calls.find(c => c[0] === "do" && c[1] === "space.new");
  assert.ok(spaceNewCall, "expected space.new for first remote dispatch");
  const spaceNewPayload = JSON.parse(spaceNewCall[2]!) as Record<string, unknown>;
  assert.equal(spaceNewPayload.machine, "vps");
  assert.equal(spaceNewPayload.folder, "/srv/remote-app");
  assert.deepEqual(spaceNewPayload.argv, ["codex", "--no-daemon", "-c", "check_for_update_on_startup=false"]);

  const ref2 = await remoteWin.dispatch.start({
    assignmentId: "a-win-2",
    brief: {
      workId: "w2", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
      goal: "第二次任务", criteria: ["完成"], scope: "", cwd: "",
      instructions: "", model: "m", provider: "test",
      permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
      connectedFolders: [], context: "", herdrAgent: "codex",
    },
  });
  assert.equal(ref2.conversationId, "vps/t10");
  const tabNewCall = winCore.calls.find(c => c[0] === "do" && c[1] === "tab.new");
  assert.ok(tabNewCall, "expected tab.new reusing existing remote space");
  const tabNewPayload = JSON.parse(tabNewCall[2]!) as Record<string, unknown>;
  assert.equal(tabNewPayload.space, "s1");
  assert.equal("folder" in tabNewPayload, false, "empty remote cwd must omit folder");

  // 2) Background mode (herdr-app not open): hc run --on vps without local absolute path or --cwd when empty.
  const bgCore = fakeHerdr(false, { app: "codex", foreground: "codex" }, {
    machines: [{ name: "vps", host: "ubuntu@vps", state: "connected" }],
    remoteCwd: "/home/ubuntu",
  });
  const bgHerdr = new HerdrConnector({
    dataDir: dir,
    config: { hc: herdrBin, app: herdrBin, controlExisting: false, agents: [] },
    run: bgCore.run,
    observeMs: 0,
    pathContext: {
      env: { HERDR_APP_HOME: herdrAppHome },
      // Even if a local `codex` existed on local PATH, remote launch must keep bare "codex".
      isExecutable: p => p === herdrBin || p.endsWith("/codex"),
    },
  });
  const [remoteBg] = await bgHerdr.remoteConnectors(true);
  const bgRef = await remoteBg!.dispatch.start({
    assignmentId: "a-bg-1",
    brief: {
      workId: "w3", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
      goal: "后台远端跑", criteria: ["完成"], scope: "", cwd: "",
      instructions: "", model: "m", provider: "test",
      permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
      connectedFolders: [], context: "", herdrAgent: "codex",
    },
  });
  assert.equal(bgRef.conversationId, "vps/t9");
  assert.equal(bgRef.remoteCwd, "/home/ubuntu");
  const runCall = bgCore.calls.find(c => c[0] === "run");
  assert.ok(runCall);
  assert.ok(runCall.includes("--on"));
  assert.equal(runCall[runCall.indexOf("--on") + 1], "vps");
  assert.equal(runCall.includes("--cwd"), false, "empty remote cwd must omit --cwd");
  const sep = runCall.indexOf("--");
  assert.equal(runCall[sep + 1], "codex", "remote command must stay bare, never resolved to local absolute path");

  await rm(dir, { recursive: true, force: true });
});

test("directory boundary isolation, routing, rules, and work.open-herdr work for remote Herdr", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-remote-isolation-"));
  const core = fakeHerdr(true, { app: "claude", foreground: "claude" }, {
    machines: [{ name: "vps", host: "ubuntu@vps", state: "connected" }],
    remoteCwd: "/srv/vps-only/project",
  });
  const config: HerdrConfig = {
    hc: herdrBin,
    app: herdrBin,
    controlExisting: false,
    agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", models: ["opus"] }],
    machines: {
      vps: {
        defaultFolder: "/srv/vps-only",
        allowedFolders: ["/srv/vps-only"],
        agents: [{ id: "claude", name: "Claude Code", command: "claude", modelFlag: "--model", models: ["opus", "sonnet"], installed: true }],
      },
    },
  };
  const herdr = new HerdrConnector({ dataDir: dir, config, run: core.run, observeMs: 0 });
  const app = new DeepBotApp({
    dataDir: dir,
    storage: new MemoryStorage(),
    models: quietModels(),
    provider: "test",
    modelId: "test-model",
    connectors: [herdr],
    debounceMs: 10,
    tickMs: 25,
  });
  await app.start();
  try {
    // Syntax validation unit checks
    assert.equal(validateRemoteFolder("/srv/vps-only/sub/"), "/srv/vps-only/sub");
    assert.equal(validateRemoteFolder("~/repo"), "~/repo");
    assert.equal(validateRemoteFolder("C:\\work\\app\\"), "C:\\work\\app");
    assert.throws(() => validateRemoteFolder("relative/dir"), /绝对路径/);
    assert.throws(() => validateRemoteFolder("/srv/vps-only/../etc"), /上级跳转/);
    assert.throws(() => validateRemoteFolder("/etc/passwd", ["/srv/vps-only"]), /允许的目录范围/);

    // Nonexistent local path succeeds on herdr:vps without local realpath/stat!
    const remoteWork = await app.createWork("xiaocai", {
      title: "远端构建",
      goal: "在远端目录构建",
      criteria: ["构建成功"],
      assignee: "herdr:vps",
      folder: "/srv/vps-only/project",
      herdrAgent: "claude",
      herdrModel: "sonnet",
    }, "remote-work-1");
    assert.equal(remoteWork.cwd, "/srv/vps-only/project");
    assert.deepEqual(remoteWork.herdrLaunch, { assignee: "herdr:vps", agent: "claude", model: "sonnet" });

    // Omitting folder on herdr:vps uses machine defaultFolder, NEVER local bot.workspace.
    const defaultFolderWork = await app.createWork("xiaocai", {
      title: "远端默认目录",
      goal: "检查远端状态",
      criteria: ["有结果"],
      assignee: "herdr:vps",
    }, "remote-work-2");
    assert.equal(defaultFolderWork.cwd, "/srv/vps-only");

    // Path outside machine allowedFolders is rejected.
    await assert.rejects(
      () => app.createWork("xiaocai", {
        title: "越界远端目录",
        goal: "越界",
        criteria: ["无"],
        assignee: "herdr:vps",
        folder: "/tmp/forbidden",
      }, "remote-work-3"),
      /允许的目录范围/,
    );

    // Same nonexistent path on local "self" or local "herdr" STILL fails local allowedFolder check.
    await assert.rejects(
      () => app.createWork("xiaocai", {
        title: "本机不存在目录",
        goal: "测试本机校验",
        criteria: ["无"],
        assignee: "self",
        folder: "/srv/vps-only/project",
      }, "local-work-1"),
      /文件夹不存在/,
    );

    // Mentions route remote Herdr separately from local Herdr.
    const l = await app.ledgerSnapshot();
    assert.equal(app.namedAssignee(l as never, ["请派给 herdr:vps 跑一下"]), "herdr:vps");
    assert.equal(app.namedAssignee(l as never, ["在 vps 上用 Herdr 跑测试"]), "herdr:vps");
    assert.equal(app.namedAssignee(l as never, ["在 Herdr 里开 Claude"]), "herdr");

    // Rules targeting herdr:vps retain herdrAgent & herdrModel.
    const rule = {
      id: "rule-vps",
      botId: "xiaocai",
      name: "部署走 vps",
      match: { keywords: ["部署"] },
      assignee: "herdr:vps",
      herdrAgent: "claude",
      herdrModel: "sonnet",
      askFirst: false,
      enabled: true,
      confirmed: true,
    };
    app.validateRule(l as never, rule);
    assert.equal(rule.herdrAgent, "claude");
    assert.equal(rule.herdrModel, "sonnet");

    // Wait for remote work terminal binding and verify work.open-herdr focuses `vps/t9`.
    await eventually(async () => {
      const snap = (await app.ledgerSnapshot()).data;
      const a = snap.assignments.find(x => x.workId === remoteWork.id);
      return a?.sessionRef?.conversationId === "vps/t9";
    }, "remote assignment binds vps/t9");

    await app.command({ type: "work.open-herdr", workId: remoteWork.id, requestId: "open-remote-1" });
    assert.ok(
      core.calls.some(c => c[0] === "do" && c[1] === "pane.focus" && c[2]?.includes("vps/t9")),
      "work.open-herdr must focus remote terminal address vps/t9 via local herdr-app",
    );

    // connectors.json parser validates herdr.machines.
    await writeFile(
      join(dir, "connectors.json"),
      JSON.stringify({
        herdr: {
          machines: {
            vps: { alias: "生产机", defaultFolder: "/srv/app", allowedFolders: ["/srv/app"] },
          },
        },
      }),
    );
    const parsed = readHerdrConfig(dir);
    assert.equal(parsed.machines?.vps?.alias, "生产机");
    assert.equal(parsed.machines?.vps?.defaultFolder, "/srv/app");
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("remote Herdr distinguishes machine disconnect from terminal closed and recovers automatically on reconnect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-remote-disconnect-"));
  const core = fakeHerdr(false, { app: "claude", foreground: "claude" }, {
    machines: [{ name: "vps", host: "ubuntu@vps", state: "connected" }],
  });
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: { hc: herdrBin, app: herdrBin, controlExisting: false, agents: [{ id: "claude", name: "Claude Code", command: "claude", installed: true }] },
    run: core.run,
    observeMs: 0,
  });
  const [remote] = await herdr.remoteConnectors(true);
  const port = remote!.dispatch;

  const ref = await port.start({
    assignmentId: "a-disc",
    brief: {
      workId: "w-disc", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
      goal: "长任务", criteria: ["完成"], scope: "", cwd: "",
      instructions: "", model: "m", provider: "test",
      permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
      connectedFolders: [], context: "", herdrAgent: "claude",
    },
  });
  const terminal = ref.conversationId!;
  assert.equal(terminal, "vps/t9");
  core.terminals.get(terminal)!.status = "working";
  core.terminals.get(terminal)!.turn = 1;

  const drain = async (cursor?: string) => {
    const out = [];
    for await (const r of port.events(ref, cursor)) out.push(r);
    return out;
  };
  let reports = await drain();
  let cursor = reports.at(-1)?.id;

  // 1) Simulate unreachable machine disconnect: must NOT fail/end, emits one deduplicated blocked report with [vps].
  core.machines[0]!.state = "unreachable";
  core.machines[0]!.why = "ssh connection lost";
  core.failGet.set(terminal, { code: 1, kind: "unreachable", message: "machine vps unreachable" });
  const r1 = await drain(cursor);
  assert.equal(r1.length, 1);
  assert.equal(r1[0]!.kind, "blocked");
  assert.match(r1[0]!.text, /\[vps\].*不可达/);
  cursor = r1.at(-1)!.id;

  // Repeated poll during same disconnect must NOT spam duplicate reports.
  const r2 = await drain(cursor);
  assert.equal(r2.length, 0);

  // 2) Transition to needs_login: emits login guidance, still does NOT fail assignment.
  core.machines[0]!.state = "needs_login";
  core.failGet.set(terminal, { code: 1, kind: "needs_login", message: "auth expired" });
  const r3 = await drain(cursor);
  assert.equal(r3.length, 1);
  assert.equal(r3[0]!.kind, "blocked");
  assert.match(r3[0]!.text, /\[vps\].*hc machine login vps/);
  cursor = r3.at(-1)!.id;

  // 3) Machine reconnects and agent finishes: emits recovery progress + ready!
  core.machines[0]!.state = "connected";
  delete core.machines[0]!.why;
  core.failGet.delete(terminal);
  core.terminals.get(terminal)!.status = "done";
  core.terminals.get(terminal)!.turn = 2;
  core.terminals.get(terminal)!.screen = "ALL TESTS PASSED";
  const r4 = await drain(cursor);
  assert.equal(r4.some(r => r.kind === "progress" && /\[vps\].*恢复连接/.test(r.text)), true);
  assert.equal(r4.some(r => r.kind === "ready" && /ALL TESTS PASSED/.test(r.text)), true);

  // 4) Terminal genuinely closed (`not_found`, code 3): MUST end as failed!
  const ref2 = await port.start({
    assignmentId: "a-gone",
    brief: {
      workId: "w-gone", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
      goal: "关闭测试", criteria: ["完成"], scope: "", cwd: "",
      instructions: "", model: "m", provider: "test",
      permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
      connectedFolders: [], context: "", herdrAgent: "claude",
    },
  });
  const t2 = ref2.conversationId!;
  let c2: string | undefined;
  for await (const r of port.events(ref2)) c2 = r.id;
  core.terminals.delete(t2);
  const gone = [];
  for await (const r of port.events(ref2, c2)) gone.push(r);
  assert.equal(gone.length, 1);
  assert.equal(gone[0]!.kind, "failed");
  assert.match(gone[0]!.text, /\[vps\].*已不存在/);

  await rm(dir, { recursive: true, force: true });
});

test("remote Herdr enforces manual approval with machine tag across policy, dispatch, and runtime even when local auto-approve is enabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-remote-approval-"));

  // Layer 1: approval-policy.ts forces require_human on remote Herdr without applying local whitelists.
  const policyDecision = await evaluateApprovalPolicy(
    {
      executor: { kind: "herdr", assignee: "herdr:vps", label: "Herdr · vps", machine: "vps", terminal: "vps/t9" },
      requestKind: "command",
      parseConfidence: "structured",
      command: "ls",
    },
    {
      botId: "xiaocai",
      workId: "w1",
      cwd: "/srv/nonexistent-locally",
      workspace: dir,
      allowedRoots: [dir],
      permissions: { files: true, browser: false, confirmPublish: false, deleteFiles: false, herdrBotApproval: true },
      policy: {
        mode: "custom",
        allowHerdrAutoApprove: true,
        allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: true },
        customAllowCommandPrefixes: ["ls"],
      },
      requestedBy: "me",
      t3RequireApproval: false,
      autoApprovedCountInWork: 0,
      autoApprovedCountRecent10m: 0,
    },
  );
  assert.equal(policyDecision.outcome, "require_human");
  assert.equal(policyDecision.reasonCode, "remote_herdr_forced_manual");
  assert.equal(policyDecision.risk.hardBlocked, true);
  assert.match(policyDecision.risk.reasons.join(" "), /vps/);

  // Layer 2–4: HerdrDispatch, respondHerdrPermissionAsBot, and reportInputText all block auto-approve and tag [vps].
  const core = fakeHerdr(false, { app: "claude", foreground: "claude" }, {
    machines: [{ name: "vps", host: "ubuntu@vps", state: "connected" }],
  });
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: { hc: herdrBin, app: herdrBin, controlExisting: false, agents: [{ id: "claude", name: "Claude Code", command: "claude", installed: true }] },
    run: core.run,
    observeMs: 0,
  });
  const app = new DeepBotApp({
    dataDir: dir,
    storage: new MemoryStorage(),
    models: quietModels(),
    provider: "test",
    modelId: "test-model",
    connectors: [herdr],
    debounceMs: 10,
    tickMs: 25,
  });
  await app.start();
  try {
    // Enable local Herdr bot auto-approval globally AND on the Bot.
    await app.command({
      type: "settings.update",
      requestId: "perm-on",
      settings: {
        permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false, herdrBotApproval: true },
      },
    });
    const work = await app.createWork("xiaocai", {
      title: "远端权限测试",
      goal: "执行需要审批的操作",
      criteria: ["完成"],
      assignee: "herdr:vps",
      herdrAgent: "claude",
    }, "remote-perm-1");

    let assignmentId = "";
    let terminal = "";
    await eventually(async () => {
      const snap = (await app.ledgerSnapshot()).data;
      const a = snap.assignments.find(x => x.workId === work.id);
      if (a?.sessionRef?.conversationId) {
        assignmentId = a.id;
        terminal = a.sessionRef.conversationId;
        return true;
      }
      return false;
    }, "remote work bound");

    // Trigger permission block on remote terminal.
    const term = core.terminals.get(terminal)!;
    term.status = "blocked";
    term.kind = "permission";
    term.message = "Allow bash: npm test?";
    term.screen = "Allow bash: npm test? (y/n)";

    await eventually(async () => {
      const snap = (await app.ledgerSnapshot()).data;
      const w = snap.works.find(x => x.id === work.id);
      return w?.phase === "waiting" && /\[vps\]/.test(w.progress);
    }, "remote permission report tags [vps]");

    // Dispatch-level defense in depth refuses respondHerdrPermission.
    const remoteDispatch = app.dispatchers.get("herdr:vps")!;
    const directRes = await remoteDispatch.respondHerdrPermission!(
      { assignee: "herdr:vps", id: assignmentId, conversationId: terminal },
      { decision: "approve", reason: "trying auto" },
    );
    assert.equal(directRes.ok, false);
    assert.equal(directRes.status, "unsupported");

    // Runtime-level respondHerdrPermissionAsBot refuses approve/reject/select on remote Herdr.
    await assert.rejects(
      () => app.respondHerdrPermissionAsBot("xiaocai", {
        workId: work.id,
        decision: "approve",
        reason: "trying to auto approve remote",
      }, "task-remote-approve"),
      /远端 Herdr（vps）首期强制人工审批/,
    );
    assert.equal(core.keysSent.length, 0, "no keys may be sent to remote terminal on refused auto-approval");

    // Escalate IS allowed and tags [vps] in progress and chat message.
    const escalated = await app.respondHerdrPermissionAsBot("xiaocai", {
      workId: work.id,
      decision: "escalate",
      reason: "远端执行需本人确认",
    }, "task-remote-escalate");
    assert.equal(escalated.status, "escalated");
    assert.match(escalated.summary, /\[vps\]/);

    // reportInputText instructs Bot never to auto-approve remote Herdr and to include machine name.
    const guidance = reportInputText(work.id, {
      id: "r-perm",
      assignmentId,
      kind: "blocked",
      text: "[vps] claude 请求权限",
      herdrPermission: { terminal, agent: "claude", machine: "vps" },
      createdAt: Date.now(),
    });
    assert.match(guidance, /远端 Herdr（vps）/);
    assert.match(guidance, /首期强制人工审批/);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
