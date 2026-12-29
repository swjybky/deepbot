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
  assert.ok(runCall.includes("--keep"), "remote background launch must keep outer shell");
  assert.ok(runCall.includes("--on"));
  assert.equal(runCall[runCall.indexOf("--on") + 1], "vps");
  assert.equal(runCall.includes("--cwd"), false, "empty remote cwd must omit --cwd");
  assert.equal(runCall.includes("--"), false, "hc run starts outer shell before launching agent");
  const launchCmd = bgCore.launchedCommands.find(c => c.terminal === "vps/t9")?.command ?? "";
  assert.equal(launchCmd.split(" ")[0], "codex", "remote command must stay bare, never resolved to local absolute path");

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
      /远端 Herdr（vps）的权限请求只能由用户本人审批/,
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
    assert.match(guidance, /只能由用户本人审批/);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("local Herdr dispatch locks to local machine even when Herdr's active space is on a remote machine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-local-lock-"));
  const remoteMachine = "100.76.248.119";
  const localCwd = "/home/swj/project/deepbot";
  const rejectLocalOnRemote = (_machine: string, folder: string) => folder.startsWith("/home/swj");

  try {
    // Case 1: Active space is remote, another local space exists -> local dispatch MUST target the local space, NOT the active remote space.
    const mixedCore = fakeHerdr(
      true,
      { app: "claude", foreground: "claude" },
      {
        machines: [{ id: "75a806e044531c0a01f5c4cd91cd02d2", name: remoteMachine, host: "wenjiademacbook-air", state: "connected" }],
        spaces: [
          { id: "sp-local-deepbot", name: "deepbot", folder: "/home/swj", machine: null, active: false },
          { id: `${remoteMachine}/sp-remote-active`, name: "deepwrite", folder: "/Users/wenjia/project/deepwrite", machine: remoteMachine, active: true },
        ],
        rejectRemoteFolder: rejectLocalOnRemote,
      },
    );
    const mixedHerdr = new HerdrConnector({
      dataDir: dir,
      config: {
        hc: herdrBin,
        app: herdrBin,
        controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", installed: true }],
      },
      run: mixedCore.run,
      observeMs: 0,
    });
    const localRef = await mixedHerdr.dispatch.start({
      assignmentId: "a-local-mixed",
      brief: {
        workId: "w-local-1", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
        goal: "在本机跑检查", criteria: ["通过"], scope: localCwd, cwd: localCwd,
        instructions: "", model: "m", provider: "test",
        permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
        connectedFolders: [], context: "", herdrAgent: "claude",
      },
    });
    assert.equal(localRef.assignee, "herdr");
    assert.equal(localRef.conversationId?.includes("/"), false, "local Herdr dispatch must create a local terminal without machine prefix");
    const localTabCall = mixedCore.calls.find(c => c[0] === "do" && c[1] === "tab.new");
    assert.ok(localTabCall, "expected tab.new targeting the existing local space");
    assert.equal(JSON.parse(localTabCall[2]!).space, "sp-local-deepbot");

    // Case 2: Active space is remote and NO local space exists -> local dispatch MUST create a local space with machine: "".
    const remoteOnlyCore = fakeHerdr(
      true,
      { app: "claude", foreground: "claude" },
      {
        machines: [{ id: "75a806e044531c0a01f5c4cd91cd02d2", name: remoteMachine, host: "wenjiademacbook-air", state: "connected" }],
        spaces: [
          { id: `${remoteMachine}/sp-only-remote`, name: "deepwrite", folder: "/Users/wenjia/project/deepwrite", machine: remoteMachine, active: true },
        ],
        rejectRemoteFolder: rejectLocalOnRemote,
      },
    );
    const remoteOnlyHerdr = new HerdrConnector({
      dataDir: dir,
      config: {
        hc: herdrBin,
        app: herdrBin,
        controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", installed: true }],
      },
      run: remoteOnlyCore.run,
      observeMs: 0,
    });
    const localCreatedRef = await remoteOnlyHerdr.dispatch.start({
      assignmentId: "a-local-newspace",
      brief: {
        workId: "w-local-2", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
        goal: "无本机空间时仍锁定本机", criteria: ["通过"], scope: localCwd, cwd: localCwd,
        instructions: "", model: "m", provider: "test",
        permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
        connectedFolders: [], context: "", herdrAgent: "claude",
      },
    });
    assert.equal(localCreatedRef.conversationId?.includes("/"), false);
    const localSpaceNew = remoteOnlyCore.calls.find(c => c[0] === "do" && c[1] === "space.new");
    assert.ok(localSpaceNew, "expected space.new with machine:'' when no local space exists");
    assert.equal(JSON.parse(localSpaceNew[2]!).machine, "");

    // Case 3: Remote dispatch still routes accurately to the remote machine space even when local space is active.
    const localActiveCore = fakeHerdr(
      true,
      { app: "claude", foreground: "claude" },
      {
        machines: [{ id: "75a806e044531c0a01f5c4cd91cd02d2", name: remoteMachine, host: "wenjiademacbook-air", state: "connected" }],
        spaces: [
          { id: "sp-local-active", name: "deepbot", folder: "/home/swj", machine: null, active: true },
          { id: `${remoteMachine}/sp-remote-mac`, name: "deepwrite", folder: "/Users/wenjia/project/deepwrite", machine: remoteMachine, active: false },
        ],
        remoteCwd: "/Users/wenjia/project/deepwrite",
      },
    );
    const localActiveHerdr = new HerdrConnector({
      dataDir: dir,
      config: {
        hc: herdrBin,
        app: herdrBin,
        controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: "claude", modelFlag: "--model", installed: true }],
      },
      run: localActiveCore.run,
      observeMs: 0,
    });
    const [macRemote] = await localActiveHerdr.remoteConnectors(true);
    const remoteRef = await macRemote!.dispatch.start({
      assignmentId: "a-remote-mac",
      brief: {
        workId: "w-remote-mac", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
        goal: "在远端 Mac 上运行", criteria: ["通过"], scope: "/Users/wenjia/project/deepwrite", cwd: "/Users/wenjia/project/deepwrite",
        instructions: "", model: "m", provider: "test",
        permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
        connectedFolders: [], context: "", herdrAgent: "claude",
      },
    });
    assert.equal(remoteRef.assignee, `herdr:${remoteMachine}`);
    assert.ok(remoteRef.conversationId?.startsWith(`${remoteMachine}/`));
    const remoteTabCall = localActiveCore.calls.find(c => c[0] === "do" && c[1] === "tab.new");
    assert.ok(remoteTabCall);
    assert.equal(JSON.parse(remoteTabCall[2]!).space, `${remoteMachine}/sp-remote-mac`);

    // Case 4: Remote space IDs (containing dots and slash) are accepted by herdr_space_close and herdr_agent_start,
    // and herdr_agent_start without space locks local when active space is remote.
    await mixedHerdr.callTool("herdr_space_close", { space: `${remoteMachine}/sp-remote-active` });
    const startedLocalTool = await mixedHerdr.callTool("herdr_agent_start", { agent: "claude", folder: localCwd }) as Record<string, unknown>;
    assert.equal(String(startedLocalTool.terminal ?? "").includes("/"), false);

    // Case 5: If herdr-app ls fails, local dispatch still explicitly creates a local space with machine: "".
    const lsFailCalls: string[][] = [];
    const lsFailCore = fakeHerdr(true, { app: "claude", foreground: "claude" }, { spaces: [] });
    const lsFailHerdr = new HerdrConnector({
      dataDir: dir,
      config: {
        hc: herdrBin,
        app: herdrBin,
        controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", installed: true }],
      },
      run: async (bin, args, timeout) => {
        lsFailCalls.push(args);
        if (args[0] === "ls" && !args.includes("--json")) {
          return { code: 1, stdout: "", stderr: "ls failed" };
        }
        return lsFailCore.run(bin, args, timeout);
      },
      observeMs: 0,
    });
    const lsFailRef = await lsFailHerdr.dispatch.start({
      assignmentId: "a-ls-fail",
      brief: {
        workId: "w-ls-fail", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
        goal: "ls 失败时仍锁定本机", criteria: ["通过"], scope: localCwd, cwd: localCwd,
        instructions: "", model: "m", provider: "test",
        permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
        connectedFolders: [], context: "", herdrAgent: "claude",
      },
    });
    assert.equal(lsFailRef.conversationId?.includes("/"), false);
    const lsFailSpaceNew = lsFailCalls.find(c => c[0] === "do" && c[1] === "space.new");
    assert.ok(lsFailSpaceNew);
    assert.equal(JSON.parse(lsFailSpaceNew[2]!).machine, "");

    // Case 6: Post-launch boundary guard aborts before delivery if terminal address belongs to the wrong machine.
    const misroutedCore = fakeHerdr(true, { app: "claude", foreground: "claude" }, {
      spaces: [{ id: "sp-local", name: "deepbot", machine: null, active: true }],
    });
    const misroutedHerdr = new HerdrConnector({
      dataDir: dir,
      config: {
        hc: herdrBin,
        app: herdrBin,
        controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", installed: true }],
      },
      run: async (bin, args, timeout) => {
        if (args[0] === "do" && args[1] === "tab.new") {
          return { code: 0, stdout: JSON.stringify({ pane: "p1", terminal: `${remoteMachine}/t99` }), stderr: "" };
        }
        return misroutedCore.run(bin, args, timeout);
      },
      observeMs: 0,
    });
    await assert.rejects(
      () => misroutedHerdr.dispatch.start({
        assignmentId: "a-misrouted",
        brief: {
          workId: "w-misrouted", botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
          goal: "拒绝跨机误投", criteria: ["无"], scope: localCwd, cwd: localCwd,
          instructions: "", model: "m", provider: "test",
          permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
          connectedFolders: [], context: "", herdrAgent: "claude",
        },
      }),
      /本机 Herdr 派活意外落到了远端终端/,
    );
    assert.equal(misroutedCore.sent.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remote Herdr machines connected after startup auto-sync into Bot dynamic state, on-demand work_start, and host-aware routing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-auto-sync-"));
  const remoteMachine = "100.76.248.119";
  const remoteId = `herdr:${remoteMachine}`;
  const core = fakeHerdr(
    true,
    { app: "claude", foreground: "claude" },
    {
      machines: [],
      spaces: [{ id: "sp-local", name: "deepbot", folder: "/home/swj", machine: null, active: true }],
      remoteCwd: "/Users/wenjia/project/deepwrite",
    },
  );
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: {
      hc: herdrBin,
      app: herdrBin,
      controlExisting: false,
      agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", installed: true }],
    },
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
    // Initially no remote machine is connected.
    assert.equal((await app.ledgerSnapshot()).data.connectors.some(c => c.id === remoteId), false);

    // User connects remote MacBook in Herdr AFTER DeepBot started.
    core.machines.push({
      id: "75a806e044531c0a01f5c4cd91cd02d2",
      name: remoteMachine,
      host: "wenjiademacbook-air",
      state: "connected",
    });

    // 1) Calling herdr_overview observes the newly connected machine and automatically syncs it into ledger & dispatchers.
    const overview = await herdr.callTool("herdr_overview", {}) as { machines?: Array<{ name: string; assignee?: string }> };
    assert.equal(overview.machines?.[0]?.name, remoteMachine);
    assert.equal(overview.machines?.[0]?.assignee, remoteId);
    const ledgerAfterOverview = await app.ledgerSnapshot();
    const synced = ledgerAfterOverview.data.connectors.find(c => c.id === remoteId);
    assert.ok(synced, "herdr_overview must sync newly connected remote Herdr machine into ledger connectors");
    assert.equal(synced.available, true);
    assert.ok(app.dispatchers.has(remoteId));

    // Dynamic state exposes both localHerdr and remote machineHost clearly.
    const bot = ledgerAfterOverview.data.bots[0]!;
    const rendered = renderFrontDynamicState(app, ledgerAfterOverview, bot);
    const slices = buildFrontStateSlices(app, ledgerAfterOverview, bot);
    const dispatchSlice = slices.find(s => s.key === "dispatchers")!.content;
    assert.match(rendered, /"localHerdr":true/);
    assert.match(rendered, /"machineHost":"wenjiademacbook-air"/);
    assert.match(dispatchSlice, /"id":"herdr:100\.76\.248\.119"/);
    assert.match(dispatchSlice, /"machineHost":"wenjiademacbook-air"/);

    // 2) Host-aware mention routing & preserving explicit remote assignee under generic "用 Herdr".
    assert.equal(app.namedAssignee(ledgerAfterOverview as never, ["在 wenjiademacbook-air 上用 Herdr 跑测试"]), remoteId);
    assert.equal(app.namedAssignee(ledgerAfterOverview as never, ["用 Herdr 在 100.76.248.119 上跑测试"]), remoteId);

    // Generic "用 Herdr 在远端 MacBook 上跑" + Bot explicitly selecting herdr:100.76.248.119 MUST stay remote (not downgrade to local herdr).
    await app.command({
      type: "message.send",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "用 Herdr 帮我在远端 MacBook 上跑个测试",
      requestId: "msg-generic-remote",
    });
    const genericMsgId = (await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "msg-generic-remote")!.id;
    const remoteWork = await app.createWork("xiaocai", {
      title: "远端 Mac 测试",
      goal: "在远端运行测试",
      criteria: ["完成"],
      assignee: remoteId,
      folder: "/Users/wenjia/project/deepwrite",
      sourceMessageIds: [genericMsgId],
    }, "work-generic-remote");
    const remoteAssign = (await app.ledgerSnapshot()).data.assignments.find(a => a.workId === remoteWork.id);
    assert.equal(remoteAssign?.assignee, remoteId);
    assert.equal(remoteWork.cwd, "/Users/wenjia/project/deepwrite");

    // Explicit "用本机 Herdr" MUST lock to local "herdr" even if Bot tried passing remoteId.
    await app.command({
      type: "message.send",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "这次用本机 Herdr 跑测试",
      requestId: "msg-explicit-local",
    });
    const localMsgId = (await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "msg-explicit-local")!.id;
    const localWork = await app.createWork("xiaocai", {
      title: "本机显式锁定",
      goal: "在本机跑测试",
      criteria: ["完成"],
      assignee: remoteId,
      sourceMessageIds: [localMsgId],
    }, "work-explicit-local");
    const localAssign = (await app.ledgerSnapshot()).data.assignments.find(a => a.workId === localWork.id);
    assert.equal(localAssign?.assignee, "herdr");

    // 3) A brand-new remote machine connected right before createWork is discovered on demand without manual refresh.
    core.machines.push({
      id: "m-fresh",
      name: "studio-mac",
      host: "mac-studio",
      state: "connected",
    });
    await app.command({
      type: "message.send",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "帮我跑个检查",
      requestId: "msg-fresh-remote",
    });
    const freshMsgId = (await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "msg-fresh-remote")!.id;
    const freshWork = await app.createWork("xiaocai", {
      title: "按需发现远端机器",
      goal: "在新连上的机器上跑检查",
      criteria: ["完成"],
      assignee: "herdr:studio-mac",
      folder: "/Users/wenjia/studio",
      sourceMessageIds: [freshMsgId],
    }, "work-fresh-remote");
    assert.equal(freshWork.cwd, "/Users/wenjia/studio");
    assert.equal((await app.ledgerSnapshot()).data.assignments.find(a => a.workId === freshWork.id)?.assignee, "herdr:studio-mac");
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("foreground Bot turn automatically refreshes remote Herdr machines into dynamic state without manual refresh", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-turn-refresh-"));
  const remoteMachine = "100.76.248.119";
  const remoteId = `herdr:${remoteMachine}`;
  const core = fakeHerdr(true, { app: "claude", foreground: "claude" }, { machines: [] });
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: {
      hc: herdrBin,
      app: herdrBin,
      controlExisting: false,
      agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", installed: true }],
    },
    run: core.run,
    observeMs: 0,
  });
  let seenStateSection = "";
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
  const stream = (_m: Model<Api>, context: TranscriptContext) => {
    for (const m of context.messages) {
      if (m.role === "system" && m.sections && "deepbot_state" in m.sections) {
        seenStateSection = m.sections.deepbot_state ?? "";
      }
    }
    const events = new AssistantMessageEventStream();
    const result: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "看到了远端机器" }],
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
  const app = new DeepBotApp({
    dataDir: dir,
    storage: new MemoryStorage(),
    models,
    provider: "test",
    modelId: "test-model",
    connectors: [herdr],
    debounceMs: 10,
    tickMs: 25,
  });
  await app.start();
  try {
    assert.equal((await app.ledgerSnapshot()).data.connectors.some(c => c.id === remoteId), false);
    // Remote machine connects after DeepBot startup, and user chats without clicking manual refresh.
    core.machines.push({
      id: "75a806e044531c0a01f5c4cd91cd02d2",
      name: remoteMachine,
      host: "wenjiademacbook-air",
      state: "connected",
    });
    await app.command({
      type: "message.send",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "看看现在有哪些派活机器",
      requestId: "msg-turn-refresh",
    });
    await eventually(() => seenStateSection.length > 0, "Bot front turn receives deepbot_state section");
    assert.match(seenStateSection, /"id":"herdr:100\.76\.248\.119"/);
    assert.match(seenStateSection, /"machineHost":"wenjiademacbook-air"/);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("remote Herdr dispatch with arbitrary agent never falls back to local herdr, supports shared collaborator naming, and aligns fallback/rule behavior", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-remote-parity-"));
  const herdrAppHome = join(dir, "herdr-app");
  await mkdir(herdrAppHome, { recursive: true });
  // Local menu announces antigravity (run: ["agy"]); remote 100.112.60.86 has NO per-machine menu entry yet,
  // while remote 100.112.60.87 has a partial menu without antigravity.
  await writeFile(
    join(herdrAppHome, "shared.json"),
    JSON.stringify({
      "new-menu.agents": {
        "": [
          { key: "claude", name: "Claude Code", run: ["claude"], installed: true },
          { key: "antigravity", name: "Antigravity", run: ["agy"], installed: true },
        ],
        "100.112.60.87": [
          { key: "claude", name: "Claude Code", run: ["claude"], installed: true },
        ],
      },
    }),
  );

  const remoteA = "100.112.60.86";
  const remoteB = "100.112.60.87";
  const core = fakeHerdr(
    true,
    { app: "antigravity", foreground: "agy" },
    {
      machines: [
        { id: "m-a", name: remoteA, host: "mac-studio", state: "connected" },
        { id: "m-b", name: remoteB, host: "linux-box", state: "connected" },
      ],
      spaces: [
        { id: "sp-local", name: "deepbot", folder: dir, machine: null, active: true },
        { id: `${remoteA}/sp-a`, name: "DeepBot · 100.112.60.86", folder: "/srv/a", machine: remoteA, active: false },
        { id: `${remoteB}/sp-b`, name: "DeepBot · 100.112.60.87", folder: "/srv/b", machine: remoteB, active: false },
      ],
      remoteCwd: "/srv/a",
    },
  );
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: {
      hc: herdrBin,
      app: herdrBin,
      controlExisting: false,
      agents: [
        { id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", models: ["opus"], installed: true },
        { id: "antigravity", name: "Antigravity", command: "agy", modelFlag: "--model", installed: true },
      ],
      machines: {
        [remoteA]: { defaultFolder: "/srv/a" },
        [remoteB]: { defaultFolder: "C:\\work\\app" },
      },
    },
    run: core.run,
    observeMs: 0,
    pathContext: { env: { HERDR_APP_HOME: herdrAppHome }, isExecutable: p => p === herdrBin },
  });
  const app = new DeepBotApp({
    dataDir: dir,
    storage: new MemoryStorage(),
    models: quietModels(),
    provider: "test",
    modelId: "test-model",
    connectors: [herdr],
    debounceMs: 600_000,
    tickMs: 25,
  });
  await app.start();
  try {
    // 1) Dynamic state exposes remote fallback agents cleanly WITHOUT `unconfirmed: true`,
    //    inheriting portable bare-command profiles (antigravity -> agy) while never copying local binary paths.
    const snap = await app.ledgerSnapshot();
    const bot = snap.data.bots[0]!;
    const dispatchSlice = buildFrontStateSlices(app, snap, bot).find(s => s.key === "dispatchers")!.content;
    const dispatchers = JSON.parse(dispatchSlice) as Array<{ id: string; herdrAgents?: Array<Record<string, unknown>> }>;
    const remoteADisp = dispatchers.find(d => d.id === `herdr:${remoteA}`);
    assert.ok(remoteADisp?.herdrAgents?.some(a => a.id === "antigravity"), "remote fallback inherits portable antigravity profile");
    assert.equal(
      remoteADisp?.herdrAgents?.some(a => "unconfirmed" in a),
      false,
      "remote herdrAgents must not emit asymmetric unconfirmed:true flag",
    );

    // 2) Add a catch-all local Herdr rule ("*" -> "herdr" with claude).
    await app.command({
      type: "rule.upsert",
      requestId: "rule-local-catchall",
      rule: {
        id: "r-local-all",
        botId: "xiaocai",
        name: "默认本机 Herdr",
        match: { keywords: ["*"] },
        assignee: "herdr",
        herdrAgent: "claude",
        askFirst: false,
        enabled: true,
        confirmed: true,
      },
    });

    // 2a) User names remote machine directly (without the literal word "Herdr") + antigravity -> stays on remoteA!
    await app.command({
      type: "message.send",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: `在 ${remoteA} 上跑 antigravity 检查代码`,
      requestId: "msg-remote-direct",
    });
    const directMsgId = (await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "msg-remote-direct")!.id;
    const directWork = await app.createWork("xiaocai", {
      title: "远端直派 antigravity",
      goal: "检查代码",
      criteria: ["完成"],
      assignee: `herdr:${remoteA}`,
      herdrAgent: "antigravity",
      sourceMessageIds: [directMsgId],
    }, "work-remote-direct");
    const directAssign = (await app.ledgerSnapshot()).data.assignments.find(a => a.workId === directWork.id);
    assert.equal(directAssign?.assignee, `herdr:${remoteA}`, "must stay on remote machine, never pulled back to local herdr");
    assert.deepEqual(directWork.herdrLaunch, { assignee: `herdr:${remoteA}`, agent: "antigravity" });
    assert.equal(directWork.cwd, "/srv/a");

    // 2b) User refers to remote machine informally ("去那台电脑") + Bot explicitly picks herdr:remoteA -> local "*" rule MUST NOT pull back to local herdr!
    await app.command({
      type: "message.send",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "去那台电脑用 antigravity 跑一下测试",
      requestId: "msg-remote-informal",
    });
    const informalMsgId = (await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "msg-remote-informal")!.id;
    const informalWork = await app.createWork("xiaocai", {
      title: "远端显式 assignee 不被本机规矩拉回",
      goal: "跑测试",
      criteria: ["完成"],
      assignee: `herdr:${remoteA}`,
      herdrAgent: "antigravity",
      sourceMessageIds: [informalMsgId],
    }, "work-remote-informal");
    const informalAssign = (await app.ledgerSnapshot()).data.assignments.find(a => a.workId === informalWork.id);
    assert.equal(informalAssign?.assignee, `herdr:${remoteA}`, "local herdr rule must not override explicit remote herdr:<machine>");
    assert.deepEqual(informalWork.herdrLaunch, { assignee: `herdr:${remoteA}`, agent: "antigravity" });

    // 3) Unlisted agent on remoteB (menu only lists claude) + shared Bot collaborator message (author.id !== "me") -> MUST pass and run on remoteB!
    const guestMsgId = "msg-guest-remote-ag";
    await app.mutateState(l => {
      l.data.messages.push({
        id: guestMsgId,
        threadId: "dm:xiaocai",
        author: { kind: "person", id: "acct:guest-collab", name: "协作者" },
        kind: "text",
        text: `用 ${remoteB} 的 antigravity 跑一下验证`,
        createdAt: Date.now(),
        requestId: "req-guest-remote-ag",
      });
    });
    const collabWork = await app.createWork("xiaocai", {
      title: "协作者远端未列出智能体",
      goal: "远端跑 antigravity",
      criteria: ["完成"],
      assignee: `herdr:${remoteB}`,
      herdrAgent: "antigravity",
      sourceMessageIds: [guestMsgId],
    }, "work-guest-remote-ag");
    const collabAssign = (await app.ledgerSnapshot()).data.assignments.find(a => a.workId === collabWork.id);
    assert.equal(collabAssign?.assignee, `herdr:${remoteB}`, "collaborator explicit remote dispatch stays on remoteB");
    assert.deepEqual(collabWork.herdrLaunch, { assignee: `herdr:${remoteB}`, agent: "antigravity" });

    // Unlisted custom agent (not in any menu) explicitly named by collaborator on remoteB also passes and launches via hc run --on remoteB.
    const customMsgId = "msg-guest-custom-cli";
    await app.mutateState(l => {
      l.data.messages.push({
        id: customMsgId,
        threadId: "dm:xiaocai",
        author: { kind: "person", id: "acct:guest-collab", name: "协作者" },
        kind: "text",
        text: `派给 herdr:${remoteB} 的 custom-cli 跑一下`,
        createdAt: Date.now(),
        requestId: "req-guest-custom-cli",
      });
    });
    const customWork = await app.createWork("xiaocai", {
      title: "协作者远端自定义智能体",
      goal: "远端跑 custom-cli",
      criteria: ["完成"],
      assignee: `herdr:${remoteB}`,
      herdrAgent: "custom-cli",
      sourceMessageIds: [customMsgId],
    }, "work-guest-custom-cli");
    assert.deepEqual(customWork.herdrLaunch, { assignee: `herdr:${remoteB}`, agent: "custom-cli" });

    // Verify remoteB actually launches antigravity with portable bare command "agy" (not "antigravity") and on remoteB!
    const remoteBDispatch = app.dispatchers.get(`herdr:${remoteB}`)!;
    const remoteBRef = await remoteBDispatch.start({
      assignmentId: "a-remote-b-ag",
      brief: {
        workId: collabWork.id, botId: "xiaocai", botName: "小菜", threadId: "dm:xiaocai",
        goal: "远端跑 antigravity", criteria: ["完成"], scope: "C:\\work\\app", cwd: "C:\\work\\app",
        instructions: "", model: "m", provider: "test",
        permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
        connectedFolders: [], context: "", herdrAgent: "antigravity",
      },
    });
    assert.ok(remoteBRef.conversationId?.startsWith(`${remoteB}/`), "must start on remoteB");
    const runOrTab = core.calls.find(c =>
      (c[0] === "run" && c.includes(remoteB)) ||
      (c[0] === "do" && c[1] === "tab.new" && c[2]?.includes(`${remoteB}/sp-b`)),
    );
    assert.ok(runOrTab, "expected launch call targeting remoteB");
    const launchedCmd = runOrTab[0] === "run"
      ? (core.launchedCommands.find(c => c.terminal === remoteBRef.conversationId)?.command ?? "")
      : runOrTab.join(" ");
    assert.ok(launchedCmd.includes("agy"), "portable agy command from base config should be used on remoteB");

    // 4) Remote rule with Windows directory matches remoteB defaultFolder when folder is omitted.
    await app.command({
      type: "rule.upsert",
      requestId: "rule-remote-win",
      rule: {
        id: "r-remote-win",
        botId: "xiaocai",
        name: "远端 Windows 目录规矩",
        match: { directory: "C:\\work\\app" },
        assignee: `herdr:${remoteB}`,
        herdrAgent: "antigravity",
        herdrModel: "gemini-pro",
        askFirst: false,
        enabled: true,
        confirmed: true,
      },
    });
    await app.command({
      type: "message.send",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "帮我检查远端构建",
      requestId: "msg-remote-win-rule",
    });
    const winRuleMsgId = (await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "msg-remote-win-rule")!.id;
    const winRuleWork = await app.createWork("xiaocai", {
      title: "远端目录规矩",
      goal: "检查构建",
      criteria: ["完成"],
      assignee: `herdr:${remoteB}`,
      sourceMessageIds: [winRuleMsgId],
    }, "work-remote-win-rule");
    assert.deepEqual(winRuleWork.herdrLaunch, { assignee: `herdr:${remoteB}`, agent: "antigravity", model: "gemini-pro" });
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("work_reassign between local and remote Herdr preserves herdrAgent and herdrModel instead of falling back to default claude", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-reassign-"));
  const remoteA = "100.112.60.86";
  const remoteB = "100.112.60.87";
  const core = fakeHerdr(
    false,
    { app: "antigravity", foreground: "agy" },
    {
      machines: [
        { id: "m-a", name: remoteA, host: "mac-a", state: "connected" },
        { id: "m-b", name: remoteB, host: "mac-b", state: "connected" },
      ],
      remoteCwd: "/srv/a",
    },
  );
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: {
      hc: herdrBin,
      app: herdrBin,
      controlExisting: false,
      agents: [
        { id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", models: ["opus"], installed: true },
        { id: "antigravity", name: "Antigravity", command: "agy", modelFlag: "--model", installed: true },
      ],
      machines: {
        [remoteA]: { defaultFolder: "/srv/a" },
        [remoteB]: { defaultFolder: "/srv/b" },
      },
    },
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
    debounceMs: 600_000,
    tickMs: 25,
  });
  await app.start();
  try {
    // Start on local herdr with antigravity + custom model.
    const work = await app.createWork("xiaocai", {
      title: "改派保留智能体",
      goal: "实现功能",
      criteria: ["通过测试"],
      assignee: "herdr",
      herdrAgent: "antigravity",
      herdrModel: "gemini-pro",
    }, "work-reassign-keep");
    assert.deepEqual(work.herdrLaunch, { assignee: "herdr", agent: "antigravity", model: "gemini-pro" });

    // 1) Reassign local herdr -> remoteA: must preserve antigravity + gemini-pro!
    await app.mutateState(async (l, tx) => {
      await app.reassign(l, tx, work.id, `herdr:${remoteA}`, "r-to-remote-a");
    });
    const afterRemoteA = await app.ledgerSnapshot();
    const workA = afterRemoteA.data.works.find(w => w.id === work.id)!;
    const assignA = afterRemoteA.data.assignments.find(a => a.id === workA.assignmentId)!;
    assert.equal(assignA.assignee, `herdr:${remoteA}`);
    assert.deepEqual(workA.herdrLaunch, { assignee: `herdr:${remoteA}`, agent: "antigravity", model: "gemini-pro" });
    assert.equal(assignA.brief.herdrAgent, "antigravity");
    assert.equal(assignA.brief.herdrModel, "gemini-pro");
    assert.equal(workA.cwd, "/srv/a");

    // 2) Reassign remoteA -> remoteB: must preserve antigravity + gemini-pro!
    await app.mutateState(async (l, tx) => {
      await app.reassign(l, tx, work.id, `herdr:${remoteB}`, "r-to-remote-b");
    });
    const afterRemoteB = await app.ledgerSnapshot();
    const workB = afterRemoteB.data.works.find(w => w.id === work.id)!;
    const assignB = afterRemoteB.data.assignments.find(a => a.id === workB.assignmentId)!;
    assert.equal(assignB.assignee, `herdr:${remoteB}`);
    assert.deepEqual(workB.herdrLaunch, { assignee: `herdr:${remoteB}`, agent: "antigravity", model: "gemini-pro" });
    assert.equal(assignB.brief.herdrAgent, "antigravity");
    assert.equal(assignB.brief.herdrModel, "gemini-pro");
    assert.equal(workB.cwd, "/srv/b");

    // 3) Reassign remoteB -> local herdr: must preserve antigravity + gemini-pro!
    await app.mutateState(async (l, tx) => {
      await app.reassign(l, tx, work.id, "herdr", "r-to-local");
    });
    const afterLocal = await app.ledgerSnapshot();
    const workL = afterLocal.data.works.find(w => w.id === work.id)!;
    const assignL = afterLocal.data.assignments.find(a => a.id === workL.assignmentId)!;
    assert.equal(assignL.assignee, "herdr");
    assert.deepEqual(workL.herdrLaunch, { assignee: "herdr", agent: "antigravity", model: "gemini-pro" });
    assert.equal(assignL.brief.herdrAgent, "antigravity");
    assert.equal(assignL.brief.herdrModel, "gemini-pro");

    // 4) Explicitly switching herdrAgent during reassign drops the previous agent's model unless overridden,
    //    and rejects unrequested unlisted agents or non-Herdr targets with herdrAgent.
    await app.mutateState(async (l, tx) => {
      await app.reassign(l, tx, work.id, `herdr:${remoteA}`, "r-switch-agent", undefined, { herdrAgent: "claude" });
    });
    const afterSwitch = await app.ledgerSnapshot();
    const workSwitched = afterSwitch.data.works.find(w => w.id === work.id)!;
    const assignSwitched = afterSwitch.data.assignments.find(a => a.id === workSwitched.assignmentId)!;
    assert.deepEqual(workSwitched.herdrLaunch, { assignee: `herdr:${remoteA}`, agent: "claude" });
    assert.equal(assignSwitched.brief.herdrAgent, "claude");
    assert.equal(assignSwitched.brief.herdrModel, undefined);

    await assert.rejects(
      app.mutateState(async (l, tx) => {
        await app.reassign(l, tx, work.id, `herdr:${remoteA}`, "r-bad-unlisted", undefined, { herdrAgent: "never-mentioned-cli" });
      }),
      /用户明确点名/,
    );
    await assert.rejects(
      app.mutateState(async (l, tx) => {
        await app.reassign(l, tx, work.id, "self", "r-bad-self", undefined, { herdrAgent: "claude" });
      }),
      /只对 Herdr 生效/,
    );
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("completely unlisted agent (like antigravity absent from both local and remote menus) still dispatches strictly to target remote machine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepbot-herdr-remote-unlisted-"));
  const remoteMachine = "100.112.60.86";
  const core = fakeHerdr(
    true,
    { app: "antigravity", foreground: "agy" },
    {
      machines: [{ id: "m-86", name: remoteMachine, host: "mac-mini", state: "connected" }],
      spaces: [{ id: "sp-local", name: "deepbot", folder: dir, machine: null, active: true }],
      remoteCwd: "/Users/dev/app",
    },
  );
  const herdr = new HerdrConnector({
    dataDir: dir,
    config: {
      hc: herdrBin,
      app: herdrBin,
      controlExisting: false,
      agents: [{ id: "claude", name: "Claude Code", command: herdrBin, modelFlag: "--model", installed: true }],
    },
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
    debounceMs: 600_000,
    tickMs: 25,
  });
  await app.start();
  try {
    // Even with a local catch-all Herdr rule, naming an unlisted agent for a remote machine MUST run on remoteMachine.
    await app.command({
      type: "rule.upsert",
      requestId: "rule-local-only",
      rule: {
        id: "r-local-only",
        botId: "xiaocai",
        name: "默认本机",
        match: { keywords: ["*"] },
        assignee: "herdr",
        herdrAgent: "claude",
        askFirst: false,
        enabled: true,
        confirmed: true,
      },
    });
    await app.command({
      type: "message.send",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: `在 ${remoteMachine} 上用 antigravity 启动检查`,
      requestId: "msg-unlisted-remote",
    });
    const msgId = (await app.ledgerSnapshot()).data.messages.find(m => m.requestId === "msg-unlisted-remote")!.id;
    const work = await app.createWork("xiaocai", {
      title: "远端未列出 antigravity",
      goal: "启动检查",
      criteria: ["完成"],
      assignee: `herdr:${remoteMachine}`,
      herdrAgent: "antigravity",
      folder: "/Users/dev/app",
      sourceMessageIds: [msgId],
    }, "work-unlisted-remote");
    const assign = (await app.ledgerSnapshot()).data.assignments.find(a => a.workId === work.id)!;
    assert.equal(assign.assignee, `herdr:${remoteMachine}`);
    assert.deepEqual(work.herdrLaunch, { assignee: `herdr:${remoteMachine}`, agent: "antigravity" });
    assert.equal(assign.brief.herdrAgent, "antigravity");

    // Directly start on remote dispatcher to verify hc run --on 100.112.60.86 -- antigravity (never local).
    const remoteDispatch = app.dispatchers.get(`herdr:${remoteMachine}`)!;
    const ref = await remoteDispatch.start({ assignmentId: "a-unlisted-remote", brief: assign.brief });
    assert.ok(ref.conversationId?.startsWith(`${remoteMachine}/`));
    const runCall = core.calls.find(c => c[0] === "run");
    assert.ok(runCall, "unlisted agent launches via hc run");
    assert.ok(runCall.includes("--keep"));
    assert.equal(runCall[runCall.indexOf("--on") + 1], remoteMachine);
    assert.equal(runCall.includes("--"), false);
    assert.equal(core.launchedCommands.find(c => c.terminal === ref.conversationId)?.command.split(" ")[0], "antigravity");
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
