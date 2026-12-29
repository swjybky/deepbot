import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startHerdrBridge } from "@deepbot/herdr-bridge";
import { closeStatus, formatHerdrShellCommand, HerdrConnector, shellQuoteArg } from "../src/connectors/herdr.ts";
import { fakeHerdr } from "../test/fixtures/herdr-core.ts";
import {
  extraDirsForLaunch,
  parseBridgeSpaces,
  resolveSpaceMatch,
  validateLocalSpaceFolder,
  withAddDirsForHerdr,
} from "../src/connectors/herdr-bridge-client.ts";
import { defaultSettings } from "../src/defaults.ts";
import { isAgentMessage } from "../src/wire.ts";

test("herdr.bridge protocol message validates on the wire", () => {
  assert.equal(
    isAgentMessage({
      type: "herdr.bridge",
      bridge: { url: "http://127.0.0.1:41234", token: "abc123" },
      seq: 0,
    }),
    true
  );
  assert.equal(
    isAgentMessage({
      type: "herdr.bridge",
      bridge: { url: "http://127.0.0.1:41234" },
      seq: 0,
    }),
    false
  );
});

test("startHerdrBridge enforces loopback token auth and serves info and terminal page", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-bridge-test-"));
  const bridge = await startHerdrBridge({ dataDir });
  try {
    assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(bridge.token.length >= 32);

    const unauth = await fetch(`${bridge.url}/api/herdr/info`);
    assert.equal(unauth.status, 401);

    const infoRes = await fetch(`${bridge.url}/api/herdr/info`, {
      headers: { authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(infoRes.status, 200);
    const info = (await infoRes.json()) as { online?: unknown; host?: unknown };
    assert.equal(typeof info.online, "boolean");
    assert.equal(typeof info.host, "string");

    const termRes = await fetch(`${bridge.url}/terminal?pane=hc:t1&token=${encodeURIComponent(bridge.token)}`);
    assert.equal(termRes.status, 200);
    const html = await termRes.text();
    assert.ok(html.includes("id=\"terminal\""));
    assert.ok(html.includes("xterm"));

    // Workspace files & git endpoints backed by Alma gitService + pathContainment
    const wsDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-ws-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: wsDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wsDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: wsDir });
      writeFileSync(join(wsDir, "hello.txt"), "line1\n");
      execFileSync("git", ["add", "hello.txt"], { cwd: wsDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: wsDir });
      writeFileSync(join(wsDir, "hello.txt"), "line1\nline2\n");

      const auth = { authorization: `Bearer ${bridge.token}` };
      const filesRes = await fetch(`${bridge.url}/api/herdr/workspace/files?cwd=${encodeURIComponent(wsDir)}`, { headers: auth });
      assert.equal(filesRes.status, 200);
      const filesJson = (await filesRes.json()) as { entries: { name: string }[] };
      assert.ok(filesJson.entries.some((e) => e.name === "hello.txt"));

      const readRes = await fetch(`${bridge.url}/api/herdr/workspace/file?cwd=${encodeURIComponent(wsDir)}&path=hello.txt`, { headers: auth });
      assert.equal(readRes.status, 200);
      const readJson = (await readRes.json()) as { content: string };
      assert.equal(readJson.content, "line1\nline2\n");

      const traversalRes = await fetch(`${bridge.url}/api/herdr/workspace/file?cwd=${encodeURIComponent(wsDir)}&path=../../etc/passwd`, { headers: auth });
      assert.equal(traversalRes.status, 403);

      const statusRes = await fetch(`${bridge.url}/api/herdr/workspace/git/status?cwd=${encodeURIComponent(wsDir)}`, { headers: auth });
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as { isGitRepo: boolean; unstaged: { path: string }[] };
      assert.equal(statusJson.isGitRepo, true);
      assert.ok(statusJson.unstaged.some((c) => c.path === "hello.txt"));

      const diffRes = await fetch(`${bridge.url}/api/herdr/workspace/git/diff?cwd=${encodeURIComponent(wsDir)}&path=hello.txt`, { headers: auth });
      assert.equal(diffRes.status, 200);
      const diffJson = (await diffRes.json()) as { diff: string };
      assert.ok(diffJson.diff.includes("+line2"));
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  } finally {
    await bridge.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("HerdrConnector internalOnly skips external herdr-app and labels hc run with herdr.space", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-internal-"));
  const calls: { bin: string; args: string[] }[] = [];
  const fakeRun = async (bin: string, args: string[]) => {
    calls.push({ bin, args });
    if (args[0] === "run") return { code: 0, stdout: JSON.stringify({ address: "t42" }), stderr: "" };
    if (args[0] === "wait") return { code: 0, stdout: JSON.stringify({ state: "live", status: "idle" }), stderr: "" };
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ address: "t42", state: "live", status: "idle", turn: 0 }), stderr: "" };
    if (args[0] === "send") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  };
  try {
    const connector = new HerdrConnector({
      dataDir,
      internalOnly: true,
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
    const status = await connector.status();
    assert.equal(status.available, true);
    assert.equal(status.herdr?.desktopAvailable, true);
    assert.equal(status.reason, undefined);

    const ref = await connector.dispatch.start({
      assignmentId: "a-int-1",
      brief: {
        workId: "w-int-1",
        botId: "xiaocai",
        botName: "小菜",
        threadId: "dm:xiaocai",
        goal: "检查内置 Herdr 派活",
        criteria: [],
        scope: "当前目录",
        cwd: "/tmp/my-project",
        instructions: "",
        model: "m",
        provider: "openai",
        permissions: defaultSettings().permissions,
        connectedFolders: [],
        context: "",
      },
    });
    assert.equal(ref.conversationId, "t42");
    assert.equal(calls.some((c) => c.bin.includes("herdr-app")), false);
    const runCall = calls.find((c) => c.args[0] === "run");
    assert.ok(runCall, "expected hc run --bg call");
    assert.ok(
      runCall.args.some((arg) => arg.startsWith("herdr.space=deepbot-my-project-")),
      `expected herdr.space label in hc run args: ${JSON.stringify(runCall.args)}`
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("startHerdrBridge exposes /api/herdr/snapshot behind bearer token auth", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-snap-"));
  const bridge = await startHerdrBridge({ dataDir });
  try {
    const unauth = await fetch(`${bridge.url}/api/herdr/snapshot`);
    assert.equal(unauth.status, 401);

    const res = await fetch(`${bridge.url}/api/herdr/snapshot`, {
      headers: { authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { online?: unknown; snapshot?: unknown };
    assert.equal(typeof json.online, "boolean");
    assert.ok("snapshot" in json);
  } finally {
    await bridge.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Herdr bridge pure helpers match spaces by priority, build launch extraDirs, format --add-dir, and guard sensitive paths", async () => {
  const spaces = parseBridgeSpaces({
    workspaces: [
      { workspace_id: "hc:sp1", label: "主项目", folder: "/work/backend", extra_dirs: ["/work/shared", "/work/frontend"] },
      { workspace_id: "hc:sp2", label: "纯前端", folder: "/work/frontend" },
      { workspace_id: "hc:sp3", label: "远端机", folder: "/srv/app", machine: "vps1" },
    ],
    panes: [
      { pane_id: "hc:t1", tab_id: "hc:tb1", workspace_id: "hc:sp1", agent: "claude", agent_status: "working", cwd: "/work/backend", title: "重构" },
      { pane_id: "hc:t2", tab_id: "hc:tb2", workspace_id: "hc:sp1", agent: "codex", agent_status: "blocked", cwd: "/work/backend", title: "审批" },
    ],
  });
  assert.equal(spaces.length, 3);
  assert.deepEqual(spaces[0]!.counts, { total: 2, working: 1, blocked: 1, done: 0, idle: 0 });

  // Priority: main_exact beats extra_exact; explicit matches ID, spaceKey, or exact name; machine is strictly scoped.
  assert.equal(resolveSpaceMatch(spaces, { cwd: "/work/frontend" }).matched?.id, "hc:sp2");
  assert.equal(resolveSpaceMatch(spaces, { cwd: "/work/frontend" }).matchKind, "main_exact");
  assert.equal(resolveSpaceMatch(spaces, { cwd: "/work/shared/utils" }).matched?.id, "hc:sp1");
  assert.equal(resolveSpaceMatch(spaces, { cwd: "/work/shared/utils" }).matchKind, "extra_sub");
  assert.equal(resolveSpaceMatch(spaces, { space: "sp1" }).matched?.id, "hc:sp1");
  assert.equal(resolveSpaceMatch(spaces, { space: "主项目" }).matched?.id, "hc:sp1");
  assert.equal(resolveSpaceMatch(spaces, { cwd: "/srv/app" }).matched, undefined);
  assert.equal(resolveSpaceMatch(spaces, { cwd: "/srv/app", machine: "vps1" }).matched?.id, "hc:sp3");

  // extraDirsForLaunch excludes current cwd and keeps all other space folders
  assert.deepEqual(extraDirsForLaunch(spaces[0]!, "/work/frontend"), ["/work/backend", "/work/shared"]);
  assert.deepEqual(extraDirsForLaunch(spaces[0]!, "/work/backend"), ["/work/shared", "/work/frontend"]);

  // withAddDirsForHerdr orders flags properly per agent and signals fallback for unsupported agents
  const claudeArgs = withAddDirsForHerdr("claude", ["claude", "--model", "opus"], ["/work/shared"]);
  assert.equal(claudeArgs.appliedViaFlag, true);
  assert.deepEqual(claudeArgs.argv, ["claude", "--model", "opus", "--add-dir", "/work/shared"]);

  const codexArgs = withAddDirsForHerdr("codex", ["codex", "--no-daemon"], ["/work/shared"]);
  assert.equal(codexArgs.appliedViaFlag, true);
  assert.deepEqual(codexArgs.argv, ["codex", "--add-dir", "/work/shared", "--no-daemon"]);

  const piArgs = withAddDirsForHerdr("pi", ["pi", "--model", "x"], ["/work/shared"]);
  assert.equal(piArgs.appliedViaFlag, false);
  assert.deepEqual(piArgs.argv, ["pi", "--model", "x"]);

  // Sensitive paths are rejected while normal project directories pass
  const safeDir = realpathSync(mkdtempSync(join(tmpdir(), "deepbot-safe-dir-")));
  try {
    assert.equal(await validateLocalSpaceFolder(safeDir), safeDir);
    await assert.rejects(validateLocalSpaceFolder("/"), /敏感目录/);
    await assert.rejects(validateLocalSpaceFolder("/etc"), /敏感目录/);
    await assert.rejects(validateLocalSpaceFolder("~/.ssh", { checkExists: false }), /敏感目录/);
    await assert.rejects(validateLocalSpaceFolder("/tmp/../etc", { checkExists: false }), /上级跳转/);
  } finally {
    rmSync(safeDir, { recursive: true, force: true });
  }
});

test("HerdrDispatch with bridge reuses existing spaces, supports herdrWorktree, falls back to brief for non-add-dir agents, and cleans temp shells", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-disp-bridge-"));
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "deepbot-herdr-repo-")));
  const extraDir = realpathSync(mkdtempSync(join(tmpdir(), "deepbot-herdr-extra-")));
  const wtDir = join(repoDir, ".wt-branch");
  mkdirSync(wtDir, { recursive: true });

  const token = "disp-bridge-token";
  const spaces = new Map<string, { id: string; label: string; folder: string; extraDirs: string[] }>();
  let seq = 1;
  const bridgeServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end("{}");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && url.pathname === "/api/herdr/snapshot") {
      res.end(JSON.stringify({
        online: true,
        snapshot: {
          workspaces: [...spaces.values()].map((s) => ({
            workspace_id: s.id,
            label: s.label,
            folder: s.folder,
            extra_dirs: s.extraDirs,
          })),
          tabs: [],
          panes: [],
        },
      }));
      return;
    }
    if (req.method === "PUT" && url.pathname === "/api/herdr/workspace-dirs") {
      const ws = spaces.get(String(body.workspace));
      if (ws) ws.extraDirs = body.dirs;
      res.end(JSON.stringify({ workspace: body.workspace, dirs: body.dirs }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/herdr/rpc") {
      const { method, params } = body as { method: string; params: Record<string, unknown> };
      if (method === "workspace.create") {
        const id = `hc:sp${seq++}`;
        spaces.set(id, {
          id,
          label: String(params.label ?? "ws"),
          folder: String(params.cwd ?? ""),
          extraDirs: Array.isArray(params.extra_dirs) ? params.extra_dirs.map(String) : [],
        });
        res.end(JSON.stringify({ result: { workspace: { workspace_id: id }, root_pane: { pane_id: `hc:t-init-${seq}` } } }));
        return;
      }
      if (method === "tab.create") {
        res.end(JSON.stringify({
          result: {
            root_pane: { pane_id: `hc:t-wt-${seq++}` },
            worktree: { path: wtDir, branch: "herdr/wt-demo" },
          },
        }));
        return;
      }
      if (method === "workspace.rename") {
        const ws = spaces.get(String(params.workspace_id));
        if (ws) ws.label = String(params.label);
        res.end(JSON.stringify({ result: { ok: true } }));
        return;
      }
      res.end(JSON.stringify({ result: {} }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => bridgeServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (bridgeServer.address() as { port: number }).port;

  const hcCalls: string[][] = [];
  const sentTexts: string[] = [];
  let termSeq = 50;
  const fakeRun = async (_bin: string, args: string[]) => {
    hcCalls.push(args);
    if (args[0] === "run") return { code: 0, stdout: JSON.stringify({ address: `t${termSeq++}` }), stderr: "" };
    if (args[0] === "wait") return { code: 0, stdout: JSON.stringify({ state: "live", status: "idle" }), stderr: "" };
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ address: args.at(-1), state: "live", status: { state: "idle", app: "pi" }, turn: 0 }), stderr: "" };
    if (args[0] === "send") {
      sentTexts.push(args.at(-1) ?? "");
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  };

  try {
    const connector = new HerdrConnector({
      dataDir,
      internalOnly: true,
      bridge: { url: `http://127.0.0.1:${port}`, token },
      observeMs: 0,
      bootMs: 0,
      run: fakeRun,
      config: {
        hc: process.execPath,
        app: "/nonexistent/herdr-app",
        controlExisting: false,
        agents: [
          { id: "claude", name: "Claude Code", command: process.execPath },
          { id: "pi", name: "Pi", command: process.execPath },
        ],
      },
    });

    // Dispatch with no existing space -> auto creates space `sp1` and cleans up temporary initial shell
    await connector.dispatch.start({
      assignmentId: "a-auto-1",
      brief: {
        workId: "w-auto-1",
        botId: "xiaocai",
        botName: "小菜",
        threadId: "dm:xiaocai",
        goal: "在独立 worktree 中运行 Pi",
        criteria: [],
        scope: "",
        cwd: repoDir,
        instructions: "",
        model: "m",
        provider: "openai",
        permissions: defaultSettings().permissions,
        herdrAgent: "pi",
        herdrWorktree: true,
        herdrExtraDirs: [extraDir],
        connectedFolders: [],
        context: "",
      },
    });

    assert.equal(spaces.size, 1);
    const runCall = hcCalls.find((args) => args[0] === "run")!;
    assert.ok(runCall.includes("--keep"), `expected --keep in ${JSON.stringify(runCall)}`);
    assert.equal(runCall.includes("--"), false, `expected shell-only hc run without -- argv: ${JSON.stringify(runCall)}`);
    assert.ok(runCall.includes("herdr.space=sp1"));
    const cwdIdx = runCall.indexOf("--cwd");
    assert.equal(runCall[cwdIdx + 1], wtDir, "worktree dispatch should run in worktree path");
    // Temporary shells from workspace.create and tab.create were cleaned up
    assert.ok(hcCalls.some((args) => args[0] === "kill" && args.at(-1)?.startsWith("t-init-")));
    assert.ok(hcCalls.some((args) => args[0] === "kill" && args.at(-1)?.startsWith("t-wt-")));
    // First hc send launches Pi inside the persistent shell; second hc send delivers the startup brief.
    assert.equal(sentTexts[0], process.execPath);
    // Pi does not take --add-dir, so mounted space folders were injected into its startup brief
    assert.ok(sentTexts[1]?.includes("当前空间关联目录"), `expected space folders in brief: ${sentTexts[1]}`);
    assert.ok(sentTexts[1]?.includes(extraDir));

    // Rename space and verify herdr_space_rename works
    await connector.callTool("herdr_space_rename", { space: "hc:sp1", name: "核心仓库空间" });
    assert.equal(spaces.get("hc:sp1")?.label, "核心仓库空间");
  } finally {
    bridgeServer.closeAllConnections();
    await new Promise<void>((resolve) => bridgeServer.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(extraDir, { recursive: true, force: true });
  }
});

test("formatHerdrShellCommand quotes spaces, JSON args, single quotes, and empty tokens safely", () => {
  assert.equal(shellQuoteArg("claude"), "claude");
  assert.equal(shellQuoteArg("check_for_update_on_startup=false"), "check_for_update_on_startup=false");
  assert.equal(shellQuoteArg(""), "''");
  assert.equal(
    formatHerdrShellCommand(["agy", "--settings", '{"queuedMessages":"queue"}', "--add-dir", "/tmp/my dir/a'b"]),
    `agy --settings '{"queuedMessages":"queue"}' --add-dir '/tmp/my dir/a'\\''b'`,
  );
});

test("launchAgentInShell retries unsettled shell output and cleans up empty shell on failure", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-shell-launch-"));
  const calls: string[][] = [];
  let sendAttempts = 0;
  try {
    const retryConnector = new HerdrConnector({
      dataDir,
      internalOnly: true,
      observeMs: 0,
      bootMs: 500,
      config: { hc: process.execPath, app: "/nonexistent/herdr-app", controlExisting: false, agents: [] },
      run: async (_bin, args) => {
        calls.push(args);
        if (args[0] === "run") return { code: 0, stdout: JSON.stringify({ address: "t77" }), stderr: "" };
        if (args[0] === "send") {
          sendAttempts += 1;
          if (sendAttempts === 1) {
            return {
              code: 1,
              stdout: "",
              stderr: JSON.stringify({ error: { kind: "unavailable", message: "t77 is still starting: its output has not settled" } }),
            };
          }
          return { code: 0, stdout: JSON.stringify({ started: null, status: null, turn: 0 }), stderr: "" };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    const addr = await retryConnector.launchAgentInShell({
      config: retryConnector.config(),
      argv: ["claude", "--model", "opus"],
      spaceKey: "sp-retry",
      cwd: "/tmp/proj",
      bootMs: 500,
    });
    assert.equal(addr, "t77");
    assert.equal(sendAttempts, 2);
    const runCall = calls.find((a) => a[0] === "run")!;
    assert.deepEqual(runCall, [
      "run", "--bg", "--json", "--keep", "--no-parent", "--outlive-parent",
      "--cwd", "/tmp/proj", "--label", "deepbot.started=1", "--label", "herdr.space=sp-retry",
    ]);

    // Failure while sending the launch command kills and removes the empty shell terminal.
    const failCalls: string[][] = [];
    const failConnector = new HerdrConnector({
      dataDir,
      internalOnly: true,
      observeMs: 0,
      bootMs: 0,
      config: { hc: process.execPath, app: "/nonexistent/herdr-app", controlExisting: false, agents: [] },
      run: async (_bin, args) => {
        failCalls.push(args);
        if (args[0] === "run") return { code: 0, stdout: JSON.stringify({ address: "t78" }), stderr: "" };
        if (args[0] === "send") {
          return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "failed", message: "broken pipe" } }) };
        }
        return { code: 0, stdout: JSON.stringify({ removed: "t78" }), stderr: "" };
      },
    });
    await assert.rejects(
      failConnector.launchAgentInShell({
        config: failConnector.config(),
        argv: ["claude"],
        spaceKey: "sp-fail",
        bootMs: 0,
      }),
      /broken pipe/,
    );
    assert.ok(failCalls.some((a) => a[0] === "kill" && a.at(-1) === "t78"));
    assert.ok(failCalls.some((a) => a[0] === "rm" && a.at(-1) === "t78"));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("herdr_agent_start waits for agent foreground handoff before sending task and never sends task to shell", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-start-task-"));
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "deepbot-herdr-start-repo-")));
  const startSnapshot = async () => ({
    online: true,
    spaces: [{
      id: "hc:sp-start",
      spaceKey: "sp-start",
      name: "start-space",
      folder: repoDir,
      extraDirs: [],
      panes: [],
      counts: { total: 0, working: 0, blocked: 0, done: 0, idle: 0 },
    }],
  });
  const bridgeClient = {
    ensureOnline: startSnapshot,
    snapshot: startSnapshot,
  } as unknown as NonNullable<ConstructorParameters<typeof HerdrConnector>[0]["bridgeClient"]>;

  try {
    // 1. Waits while foreground is still bash, then sends task once claude takes foreground.
    const sends: string[] = [];
    let getCount = 0;
    const okConnector = new HerdrConnector({
      dataDir,
      internalOnly: true,
      bridgeClient,
      observeMs: 0,
      bootMs: 500,
      config: {
        hc: process.execPath,
        app: "/nonexistent/herdr-app",
        controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: process.execPath }],
      },
      run: async (_bin, args) => {
        if (args[0] === "run") return { code: 0, stdout: JSON.stringify({ address: "t81" }), stderr: "" };
        if (args[0] === "send") {
          sends.push(args.at(-1)!);
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
        }
        if (args[0] === "get") {
          getCount += 1;
          const payload = getCount < 2
            ? { address: "t81", state: "live", pid: 2000, argv: ["/bin/bash"], status: null, foreground: { name: "bash", pid: 2000 } }
            : { address: "t81", state: "live", pid: 2000, argv: ["/bin/bash"], status: { state: "idle", app: "claude" }, foreground: { name: "claude", pid: 2001 } };
          return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    const res = await okConnector.callTool("herdr_agent_start", { agent: "claude", space: "hc:sp-start", task: "检查状态" }) as Record<string, unknown>;
    assert.equal(res.terminal, "t81");
    assert.equal(getCount, 2);
    assert.deepEqual(sends, [process.execPath, "检查状态"]);

    // 2. If foreground stays at bash past bootMs, refuses to type task into shell.
    const stuckSends: string[] = [];
    const stuckConnector = new HerdrConnector({
      dataDir,
      internalOnly: true,
      bridgeClient,
      observeMs: 0,
      bootMs: 60,
      config: {
        hc: process.execPath,
        app: "/nonexistent/herdr-app",
        controlExisting: false,
        agents: [{ id: "claude", name: "Claude Code", command: process.execPath }],
      },
      run: async (_bin, args) => {
        if (args[0] === "run") return { code: 0, stdout: JSON.stringify({ address: "t82" }), stderr: "" };
        if (args[0] === "send") {
          stuckSends.push(args.at(-1)!);
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
        }
        if (args[0] === "get") {
          return {
            code: 0,
            stdout: JSON.stringify({ address: "t82", state: "live", pid: 2000, argv: ["/bin/bash"], status: null, foreground: { name: "bash", pid: 2000 } }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    await assert.rejects(
      stuckConnector.callTool("herdr_agent_start", { agent: "claude", space: "hc:sp-start", task: "rm -rf /tmp/x" }),
      /前台仍是 bash.*初始任务没有发出/,
    );
    assert.deepEqual(stuckSends, [process.execPath]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("outer-shell dispatch preserves sleeping session across auto-sleep/wake, fails unfinished shell exit, and integrates with herdr_agent_close", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-sleep-lifecycle-"));
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "deepbot-herdr-sleep-repo-")));
  const core = fakeHerdr(false, { app: "claude", foreground: "claude", status: "idle" });
  let paneSleeping = false;
  let activeTerminal = "t9";
  const lifeSnapshot = async () => ({
    online: true,
    spaces: [{
      id: "hc:sp-life",
      spaceKey: "sp-life",
      name: "life",
      folder: repoDir,
      extraDirs: [],
      panes: [{
        paneId: `hc:${activeTerminal}`,
        tabId: "hc:tab-1",
        terminal: activeTerminal,
        agent: "claude",
        status: "idle",
        title: "派活对话",
        cwd: repoDir,
        ...(paneSleeping ? { sleeping: true } : {}),
      }],
      counts: { total: 1, working: 0, blocked: 0, done: 0, idle: 1 },
    }],
  });
  const bridgeClient = {
    ensureOnline: lifeSnapshot,
    snapshot: lifeSnapshot,
  } as unknown as NonNullable<ConstructorParameters<typeof HerdrConnector>[0]["bridgeClient"]>;

  const connector = new HerdrConnector({
    dataDir,
    internalOnly: true,
    bridgeClient,
    observeMs: 0,
    bootMs: 500,
    run: core.run,
    config: {
      hc: process.execPath,
      app: "/nonexistent/herdr-app",
      controlExisting: false,
      agents: [{ id: "claude", name: "Claude Code", command: process.execPath }],
    },
  });

  const collect = async (session: Awaited<ReturnType<typeof connector.dispatch.start>>, cursor?: string) => {
    const out = [];
    for await (const r of connector.dispatch.events(session, cursor)) out.push(r);
    return out;
  };

  try {
    const session = await connector.dispatch.start({
      assignmentId: "a-sleep-1",
      brief: {
        workId: "w-sleep-1",
        botId: "xiaobo",
        botName: "小波",
        threadId: "dm:xiaobo",
        goal: "修复休眠兼容",
        criteria: ["通过测试"],
        scope: "",
        cwd: repoDir,
        instructions: "",
        model: "m",
        provider: "test",
        permissions: defaultSettings().permissions,
        herdrSpace: "hc:sp-life",
        connectedFolders: [],
        context: "",
      },
    });
    activeTerminal = session.conversationId!;
    const term = core.terminals.get(activeTerminal)!;
    assert.equal(term.keep, true);
    assert.deepEqual(term.rootArgv, ["/bin/bash"]);

    // While agent is booting/running under outer shell with no OSC status yet, closeStatus strictly protects it as working.
    assert.equal(
      closeStatus({
        state: "live",
        pid: 1000,
        argv: ["/bin/bash"],
        status: null,
        foreground: { name: "claude", pid: 1001, argv: ["claude"] },
      }),
      "working",
    );

    // Complete round 1.
    term.status = "working";
    let reports = await collect(session);
    let cursor = reports.at(-1)?.id;
    term.status = "done";
    term.turn = 1;
    term.screen = "round 1 finished";
    reports = await collect(session, cursor);
    assert.equal(reports.some((r) => r.kind === "ready"), true);
    cursor = reports.at(-1)?.id;

    // Simulate idle auto-sleep: agent exits back to outer bash shell and bridge marks pane sleeping=true.
    paneSleeping = true;
    term.app = null;
    term.status = "";
    term.foreground = "bash";
    term.pid = term.rootPid ?? 1000;
    term.argv = ["/bin/bash"];
    term.labels["alma.session"] = "claude:id:sess-sleep-1";

    // track() must NOT mark the assignment ended or emit failed/exited while sleeping.
    const duringSleep = await collect(session, cursor);
    assert.deepEqual(duringSleep, []);
    assert.equal(await connector.dispatch.isSettled(session), true);

    // Direct send while asleep refuses to type into outer bash and gives a clear sleeping hint.
    await assert.rejects(
      connector.dispatch.send(session, { inputId: "send-asleep", text: "继续排查" }),
      /已休眠.*前台是 bash/,
    );
    assert.equal(core.sent.length, 1);

    // Simulate waking the sleeping chat in embedded Herdr UI: agent returns to foreground.
    paneSleeping = false;
    term.app = "claude";
    term.status = "idle";
    term.foreground = "claude";
    term.pid = 1002;
    term.argv = ["claude", "--resume", "sess-sleep-1"];

    await connector.dispatch.send(session, { inputId: "send-after-wake", text: "补充一个回归验证" });
    assert.equal(core.sent.length, 2);
    term.status = "working";
    reports = await collect(session, cursor);
    cursor = reports.at(-1)?.id;
    term.status = "done";
    term.turn = 2;
    term.screen = "round 2 finished after wake";
    reports = await collect(session, cursor);
    assert.equal(reports.some((r) => r.kind === "ready"), true);

    // Put back to sleep and close directly via herdr_agent_close without calling herdr_overview first.
    connector.invalidateSpacesCache();
    paneSleeping = true;
    term.app = null;
    term.status = "";
    term.foreground = "bash";
    term.pid = term.rootPid ?? 1000;
    term.argv = ["/bin/bash"];
    delete term.labels["alma.session"];
    const closed = await connector.callTool("herdr_agent_close", { terminal: activeTerminal });
    assert.deepEqual(closed, { terminal: activeTerminal, outcome: "closed", closeStatus: "sleeping" });
    assert.equal(core.terminals.has(activeTerminal), false);

    // Contrast: an unfinished round whose agent crashes back to outer shell (not sleeping, even with alma.session)
    // MUST still be reported as failed.
    paneSleeping = false;
    const session2 = await connector.dispatch.start({
      assignmentId: "a-crash-2",
      brief: {
        workId: "w-crash-2",
        botId: "xiaobo",
        botName: "小波",
        threadId: "dm:xiaobo",
        goal: "未完成崩溃检测",
        criteria: [],
        scope: "",
        cwd: repoDir,
        instructions: "",
        model: "m",
        provider: "test",
        permissions: defaultSettings().permissions,
        herdrSpace: "hc:sp-life",
        connectedFolders: [],
        context: "",
      },
    });
    const term2 = core.terminals.get(session2.conversationId!)!;
    term2.app = null;
    term2.status = "";
    term2.foreground = "bash";
    term2.pid = term2.rootPid ?? 1000;
    term2.argv = ["/bin/bash"];
    term2.labels["alma.session"] = "claude:id:crashed-1";
    term2.screen = "Fatal error: crashed";
    const crashReports = await collect(session2);
    const failed = crashReports.find((r) => r.kind === "failed");
    assert.ok(failed, "unfinished exit back to outer shell must fail");
    assert.match(failed.text, /终端回到了 bash[\s\S]*这一轮没有完成/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});
