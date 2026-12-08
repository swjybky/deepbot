import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HerdrConnector, type HerdrRun } from "../src/connectors/herdr.ts";
import type { HerdrConfig } from "../src/connectors/herdr-agents.ts";
import { DurableRecords } from "../src/connectors/support.ts";
import {
  classifyHerdrStartupScreen,
  extractDialogPaths,
  isSafeAutoTrustPath,
} from "../src/connectors/herdr-startup.ts";
import type { Brief, Report } from "../src/protocol.ts";
import { fakeHerdr } from "./fixtures/herdr-core.ts";

const bin = process.execPath;
const baseConfig: HerdrConfig = {
  hc: bin,
  app: bin,
  controlExisting: false,
  agents: [{ id: "antigravity", name: "Antigravity", command: bin, modelFlag: "--model" }],
};

const brief = (extra: Partial<Brief> = {}): Brief => ({
  workId: "w-startup",
  botId: "b1",
  botName: "小波",
  threadId: "dm:b1",
  goal: "验证启动恢复",
  criteria: ["派活稳定启动"],
  scope: "",
  cwd: "/tmp/workspace/app",
  instructions: "",
  model: "m",
  provider: "p",
  permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
  connectedFolders: [],
  context: "",
  ...extra,
});

test("isSafeAutoTrustPath allows normal workspaces and rejects root, home, traversal, and sensitive dirs", () => {
  const home = "/home/tester";
  assert.equal(isSafeAutoTrustPath("/tmp/workspace/repo", home), true);
  assert.equal(isSafeAutoTrustPath("/home/tester/project/deepbot", home), true);
  assert.equal(isSafeAutoTrustPath("~/project/deepbot", home), true);

  for (const unsafe of [
    "",
    "relative/path",
    "/",
    "~",
    "/home/tester",
    "/etc",
    "/etc/nginx",
    "/proc",
    "/sys/kernel",
    "/home/tester/.deepbot",
    "/home/tester/.deepbot/data",
    "/home/tester/.deepbot/connectors.json",
    "/home/tester/.ssh",
    "~/.codex",
    "~/.gemini/antigravity",
    "~/.claude",
    "/tmp/workspace/../etc",
  ]) {
    assert.equal(isSafeAutoTrustPath(unsafe, home), false, `expected unsafe: ${unsafe}`);
  }

  // Managed roots exempt ONLY the specified bot workspace and shared dir under ~/.deepbot.
  const allowedRoots = [
    "/home/tester/.deepbot/bots/b1/workspace",
    "/home/tester/.deepbot/shared",
  ];
  for (const allowed of [
    "/home/tester/.deepbot/bots/b1/workspace",
    "/home/tester/.deepbot/bots/b1/workspace/repo",
    "~/.deepbot/bots/b1/workspace/nested",
    "/home/tester/.deepbot/shared",
    "/home/tester/.deepbot/shared/project",
  ]) {
    assert.equal(isSafeAutoTrustPath(allowed, home, allowedRoots), true, `expected allowed: ${allowed}`);
  }
  for (const stillUnsafe of [
    "/home/tester/.deepbot",
    "/home/tester/.deepbot/connectors.json",
    "/home/tester/.deepbot/bots",
    "/home/tester/.deepbot/bots/b2/workspace",
    "/home/tester/.deepbot/bots/b1/workspace-evil",
    "/home/tester/.deepbot/bots/b1/workspace/../../connectors.json",
    "/home/tester/.ssh",
    "/etc",
  ]) {
    assert.equal(isSafeAutoTrustPath(stillUnsafe, home, allowedRoots), false, `expected still unsafe: ${stillUnsafe}`);
  }
  // Never allow ~/.deepbot root itself, ~/.ssh, or /etc to be exempted via allowedSafeRoots.
  assert.equal(
    isSafeAutoTrustPath("/home/tester/.deepbot/connectors.json", home, ["/home/tester/.deepbot"]),
    false,
  );
  assert.equal(isSafeAutoTrustPath("/home/tester/.ssh/id_rsa", home, ["/home/tester/.ssh"]), false);
  assert.equal(isSafeAutoTrustPath("/etc/hosts", home, ["/etc"]), false);
});

test("extractDialogPaths and classifyHerdrStartupScreen support spaces, CJK names, multi-line wrapping, and trust option variants", () => {
  const home = "/home/tester";
  const cjkSpaceTarget = "/home/tester/工作区/我的 项目/深智仓库";
  const multiWrapScreen = [
    "工作区：",
    "/home/tester/工作区/",
    "我的",
    "项目/深智仓库",
    "是否信任该目录？",
    "> 是，信任此工作区 (Recommended)",
    "  不信任",
  ].join("\n");
  assert.ok(extractDialogPaths(multiWrapScreen).includes(cjkSpaceTarget));
  const cjkRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "permission", message: "信任该目录", turn: 0 },
    multiWrapScreen,
    cjkSpaceTarget,
    { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
  );
  assert.equal(cjkRes.kind, "folder_trust");
  if (cjkRes.kind === "folder_trust") {
    assert.deepEqual(cjkRes.keys, ["enter"]);
  }

  // Inline path with spaces and common English trust option variants.
  const spaceTarget = "/Users/alice/My Projects/deepbot app";
  for (const yesOption of [
    "Yes, trust this folder",
    "Yes, continue",
    "Trust folder",
    "Trust and continue",
    "Trust this directory (Enter)",
  ]) {
    const screen = [
      `Accessing workspace: ${spaceTarget}`,
      "Do you trust this folder?",
      "❯ No, exit",
      `  ${yesOption}`,
    ].join("\n");
    const res = classifyHerdrStartupScreen(
      { status: "blocked", kind: "permission", message: "Trust this folder?", turn: 0 },
      screen,
      spaceTarget,
      { allowFolderTrust: true, homeDir: "/Users/alice", resolveRealPath: () => undefined },
    );
    assert.equal(res.kind, "folder_trust", `expected folder_trust for option: ${yesOption}`);
    if (res.kind === "folder_trust") {
      assert.equal(res.phase, "navigate");
      assert.deepEqual(res.keys, ["down"]);
    }
    const focusedScreen = [
      `Accessing workspace: ${spaceTarget}`,
      "Do you trust this folder?",
      "  No, exit",
      `❯ ${yesOption}`,
    ].join("\n");
    const confirmRes = classifyHerdrStartupScreen(
      { status: "blocked", kind: "permission", message: "Trust this folder?", turn: 0 },
      focusedScreen,
      spaceTarget,
      { allowFolderTrust: true, homeDir: "/Users/alice", resolveRealPath: () => undefined },
    );
    assert.equal(confirmRes.kind, "folder_trust");
    if (confirmRes.kind === "folder_trust") {
      assert.equal(confirmRes.phase, "confirm");
      assert.deepEqual(confirmRes.keys, ["enter"]);
    }
  }

  // Must NOT match "Trust parent folder" or follow symlinks escaping to ~/.deepbot/connectors.json.
  const parentTrustScreen = [
    `Accessing workspace: ${spaceTarget}`,
    "Do you trust this folder?",
    "> Trust parent folder",
    "  Don't trust",
  ].join("\n");
  assert.equal(
    classifyHerdrStartupScreen(
      { status: "blocked", kind: "permission", message: "Trust this folder?", turn: 0 },
      parentTrustScreen,
      spaceTarget,
      { allowFolderTrust: true, homeDir: "/Users/alice", resolveRealPath: () => undefined },
    ).kind,
    "manual_blocked",
  );

  const symlinkEscapeRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "permission", message: "Trust this folder?", turn: 0 },
    [
      "Accessing workspace:",
      "/home/tester/.deepbot/bots/b1/workspace/escape",
      "Do you trust the contents of this project?",
      "> Yes, I trust this folder",
      "  No, exit",
    ].join("\n"),
    "/home/tester/.deepbot/bots/b1/workspace/escape",
    {
      allowFolderTrust: true,
      homeDir: home,
      allowedSafeRoots: ["/home/tester/.deepbot/bots/b1/workspace"],
      resolveRealPath: (p) => (p.endsWith("/escape") ? "/home/tester/.deepbot/connectors.json" : p),
    },
  );
  assert.equal(symlinkEscapeRes.kind, "manual_blocked");
  if (symlinkEscapeRes.kind === "manual_blocked") {
    assert.equal(symlinkEscapeRes.category, "untrusted_path");
  }
});

test("classifyHerdrStartupScreen matches tilde-abbreviated and wrapped folder trust paths", () => {
  const home = "/home/tester";
  const target = "/home/tester/project/very-long-workspace-name-for-herdr/repo";

  const tildeScreen = [
    "Accessing workspace:",
    "~/project/very-long-workspace-name-for-herdr/repo",
    "Do you trust the contents of this project?",
    "> Yes, I trust this folder",
    "  No, exit",
    "↑/↓ Navigate · enter Confirm",
  ].join("\n");
  const tildeRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "permission", message: "Trust this folder?", turn: 0 },
    tildeScreen,
    target,
    { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
  );
  assert.equal(tildeRes.kind, "folder_trust");
  if (tildeRes.kind === "folder_trust") {
    assert.deepEqual(tildeRes.keys, ["enter"]);
  }

  const wrappedScreen = [
    "Accessing workspace:",
    "/home/tester/project/very-long-workspace-",
    "name-for-herdr/repo",
    "Do you trust the contents of this project?",
    "❯ No, exit",
    "  Yes, I trust this folder",
    "Enter to confirm · Esc to cancel",
  ].join("\n");
  assert.ok(extractDialogPaths(wrappedScreen).includes(target));
  const wrappedRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "permission", message: "trust this folder", turn: 0 },
    wrappedScreen,
    target,
    { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
  );
  assert.equal(wrappedRes.kind, "folder_trust");
  if (wrappedRes.kind === "folder_trust") {
    assert.equal(wrappedRes.phase, "navigate");
    assert.deepEqual(wrappedRes.keys, ["down"]);
  }
});

test("classifyHerdrStartupScreen recognizes Claude and Codex ready banners without confusing changelog URL for a modal", () => {
  const claudeReadyScreen = [
    " ▐▛███▛█   Claude Code v2.1.332",
    "▝▜██████▀  Opus 5.5 · API Usage Billing",
    " ▝▝   ▝▝   /tmp/workspace/app",
    "  Updated: 60 features, 476 fixes, 187 other changes",
    "  code.claude.com/docs/en/changelog for details",
    "────────────────────────────────────────────────────────────",
    "❯",
    "────────────────────────────────────────────────────────────",
    "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
  ].join("\n");
  assert.equal(
    classifyHerdrStartupScreen(
      { status: "blocked", agent: "claude-code", turn: 0 },
      claudeReadyScreen,
      "/tmp/workspace/app",
      { allowFolderTrust: true },
    ).kind,
    "ready_banner",
  );

  const codexReadyScreen = [
    "› Ask Codex to do anything",
    "  GPT-6.1 Terra · /tmp/workspace/app",
    "  ← for agents · ? for shortcuts",
  ].join("\n");
  assert.equal(
    classifyHerdrStartupScreen(
      { status: "blocked", agent: "codex", turn: 0 },
      codexReadyScreen,
      "/tmp/workspace/app",
      { allowFolderTrust: true },
    ).kind,
    "ready_banner",
  );
});

test("classifyHerdrStartupScreen skips update prompt safely or fails closed when no safe skip exists", () => {
  const skippableUpdate = [
    "Update available: 1.5.25 -> 1.6.0",
    "> Update now",
    "  Skip for now",
    "↑/↓ Navigate · enter Confirm",
  ].join("\n");
  const skipRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "question", turn: 0 },
    skippableUpdate,
    "/tmp/workspace/app",
    { allowFolderTrust: true },
  );
  assert.equal(skipRes.kind, "dismissible_banner");
  if (skipRes.kind === "dismissible_banner") {
    assert.deepEqual(skipRes.keys, ["down", "enter"]);
  }

  const unsafeUpdate = [
    "Update available: 1.5.25 -> 1.6.0",
    "> Update now",
    "Press Enter to continue",
  ].join("\n");
  const unsafeRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "question", turn: 0 },
    unsafeUpdate,
    "/tmp/workspace/app",
    { allowFolderTrust: true },
  );
  assert.equal(unsafeRes.kind, "manual_blocked");
});

test("herdr dispatch handles race into exit code 9 on startup trust, stops stuck loops, and stops before ToS", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-startup-edge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Race: terminal flips to folder_trust right when hc send runs -> exit code 9 triggers trust confirmation and retry succeeds.
  const raceCore = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "idle",
    cwd: "/tmp/workspace/app",
    screen: "Antigravity CLI 1.5.25\n>\n? for shortcuts",
  });
  let firstSendRaced = false;
  const raceRun: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "send" && !firstSendRaced) {
      firstSendRaced = true;
      const term = raceCore.terminals.get("t9")!;
      term.status = "blocked";
      term.kind = "permission";
      term.message = "Trust this folder?";
      term.screen = [
        "Accessing workspace:",
        "/tmp/workspace/app",
        "Do you trust the contents of this project?",
        "> Yes, I trust this folder",
        "  No, exit",
        "↑/↓ Navigate · enter Confirm",
      ].join("\n");
      return { code: 9, stdout: "", stderr: JSON.stringify({ error: { kind: "blocked", message: "blocked" } }) };
    }
    const res = await raceCore.run(command, args, timeoutMs);
    if (args[0] === "keys") {
      const term = raceCore.terminals.get("t9")!;
      term.status = "idle";
      term.screen = "Antigravity CLI 1.5.25\n>\n? for shortcuts";
    }
    return res;
  };
  const racePort = new HerdrConnector({ dataDir: join(dir, "race"), config: baseConfig, run: raceRun, observeMs: 0, bootMs: 1_000 }).dispatch;
  await racePort.start({ assignmentId: "a-race", brief: brief() });
  assert.deepEqual(raceCore.keysSent, [{ terminal: "t9", keys: ["enter"] }]);
  assert.equal(raceCore.sent.length, 1);

  // 2. Stuck trust dialog (keys do not clear screen) -> sends keys at most ONCE, never loops infinitely.
  const stuckCore = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    kind: "permission",
    message: "Trust this folder?",
    cwd: "/tmp/workspace/app",
    screen: [
      "Accessing workspace:",
      "/tmp/workspace/app",
      "Do you trust the contents of this project?",
      "> Yes, I trust this folder",
      "  No, exit",
    ].join("\n"),
  });
  const stuckRun: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "keys") {
      stuckCore.keysSent.push({ terminal: "t9", keys: args.slice(args.indexOf("--") + 2) });
      // Intentionally leave terminal blocked on the exact same screen.
      return { code: 0, stdout: JSON.stringify({ sent: true }), stderr: "" };
    }
    return stuckCore.run(command, args, timeoutMs);
  };
  const stuckPort = new HerdrConnector({ dataDir: join(dir, "stuck"), config: baseConfig, run: stuckRun, observeMs: 0, bootMs: 300 }).dispatch;
  const stuckRef = await stuckPort.start({ assignmentId: "a-stuck", brief: brief() });
  assert.equal(stuckRef.conversationId, "t9");
  assert.equal(stuckCore.keysSent.length, 1, "must not spam keys on an unchanged trust dialog");
  assert.equal(stuckCore.sent.length, 0);
  const stuckReports = await collectReports(stuckPort, stuckRef);
  assert.equal(stuckReports.find((r) => r.kind === "blocked")?.herdrPermission?.terminal, "t9");
  assert.equal(stuckCore.keysSent.length, 1, "track() must not resend keys on a stuck trust dialog");

  // 3. Multi-step onboarding: color scheme -> Terms of Service -> MUST stop at Terms of Service without accepting and suspend into waiting.
  const tosCore = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    kind: "question",
    message: "Finish setup",
    screen: [
      "Welcome to Antigravity CLI!",
      "Choose your color scheme:",
      "  > terminal",
      "    dark",
      "    [Next]",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n"),
  });
  const tosRun: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "keys") {
      tosCore.keysSent.push({ terminal: "t9", keys: args.slice(args.indexOf("--") + 2) });
      const term = tosCore.terminals.get("t9")!;
      term.status = "blocked";
      term.kind = "question";
      term.message = "Finish setup";
      term.screen = [
        "Terms of Service & Data Use",
        "  > [x] Yes, I agree to help improve Antigravity CLI",
        "      subject to the Google Antigravity CLI Terms of Service and Google Privacy Policy.",
        "    [Previous]      [Done]",
        "  ↑/↓ Navigate · enter Toggle",
      ].join("\n");
      return { code: 0, stdout: JSON.stringify({ sent: true }), stderr: "" };
    }
    return tosCore.run(command, args, timeoutMs);
  };
  const tosPort = new HerdrConnector({ dataDir: join(dir, "tos"), config: baseConfig, run: tosRun, observeMs: 0, bootMs: 500 }).dispatch;
  const tosRef = await tosPort.start({ assignmentId: "a-tos", brief: brief() });
  assert.equal(tosRef.conversationId, "t9");
  assert.equal(tosCore.keysSent.length, 1, "may only advance theme step and must stop at ToS");
  assert.equal(tosCore.sent.length, 0);
  const tosReports = await collectReports(tosPort, tosRef);
  assert.match(tosReports.find((r) => r.kind === "progress")?.text ?? "", /服务条款或隐私协议确认/);
  assert.ok(tosReports.some((r) => r.kind === "blocked"));
});

test("remote Herdr keeps folder trust manual while still avoiding false-positive ready banner blocks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-remote-startup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const remoteConfig: HerdrConfig = {
    ...baseConfig,
    machines: {
      vps: {
        defaultFolder: "/srv/app",
        allowedFolders: ["/srv/app"],
        agents: [{ id: "antigravity", name: "Antigravity", command: "agy", installed: true }],
      },
    },
  };

  // 1. Remote folder trust MUST stay manual (Phase 1 remote approval boundary).
  const trustCore = fakeHerdr(false, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    kind: "permission",
    message: "Trust this folder?",
    cwd: "/srv/app",
    screen: [
      "Accessing workspace:",
      "/srv/app",
      "Do you trust the contents of this project?",
      "> Yes, I trust this folder",
      "  No, exit",
    ].join("\n"),
  }, { machines: [{ name: "vps", host: "ubuntu@vps", state: "connected" }] });
  const trustConnector = new HerdrConnector({ dataDir: join(dir, "r-trust"), config: remoteConfig, run: trustCore.run, observeMs: 0, bootMs: 400 });
  const [remoteTrust] = await trustConnector.remoteConnectors(true);
  const remoteTrustRef = await remoteTrust!.dispatch.start({
    assignmentId: "a-remote-trust",
    brief: brief({ cwd: "/srv/app", herdrAgent: "antigravity" }),
  });
  assert.equal(remoteTrustRef.conversationId, "vps/t9");
  assert.equal(trustCore.keysSent.length, 0);
  assert.equal(trustCore.sent.length, 0);
  const remoteReports = await collectReports(remoteTrust!.dispatch, remoteTrustRef);
  const remoteBlocked = remoteReports.find((r) => r.kind === "blocked");
  assert.ok(remoteBlocked);
  assert.equal(remoteBlocked.herdrPermission?.machine, "vps");
  assert.equal(trustCore.keysSent.length, 0);
  // Once user manually confirms on the remote machine, track() delivers the initial brief cleanly.
  const remoteTerm = trustCore.terminals.get("vps/t9")!;
  remoteTerm.status = "idle";
  delete remoteTerm.kind;
  delete remoteTerm.message;
  remoteTerm.screen = "Antigravity CLI 1.5.25\n>\n? for shortcuts";
  await collectReports(remoteTrust!.dispatch, remoteTrustRef, remoteReports.at(-1)?.id);
  assert.equal(trustCore.sent.length, 1);

  // 2. Remote harmless ready banner misreported as blocked -> still dispatches cleanly without failing.
  const bannerCore = fakeHerdr(false, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    cwd: "/srv/app",
    screen: [
      "      ▄▀▀▄        Antigravity CLI 1.5.25",
      "────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────",
      "? for shortcuts",
    ].join("\n"),
  }, { machines: [{ name: "vps", host: "ubuntu@vps", state: "connected" }] });
  const bannerConnector = new HerdrConnector({ dataDir: join(dir, "r-banner"), config: remoteConfig, run: bannerCore.run, observeMs: 0, bootMs: 400 });
  const [remoteBanner] = await bannerConnector.remoteConnectors(true);
  const ref = await remoteBanner!.dispatch.start({
    assignmentId: "a-remote-banner",
    brief: brief({ cwd: "/srv/app", herdrAgent: "antigravity" }),
  });
  assert.equal(ref.conversationId, "vps/t9");
  assert.equal(bannerCore.sent.length, 1);
  assert.equal(bannerCore.sent[0]!.force, true);
});

async function collectReports(
  port: HerdrConnector["dispatch"],
  session: Awaited<ReturnType<HerdrConnector["dispatch"]["start"]>>,
  cursor?: string,
) {
  const out = [];
  for await (const report of port.events(session, cursor)) out.push(report);
  return out;
}

test("herdr dispatch auto-trusts managed bot workspace and shared folder under ~/.deepbot while blocking root and sensitive files", async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), "deepbot-herdr-home-"));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  const dataDir = join(fakeHome, ".deepbot");
  const botWorkspace = join(dataDir, "bots", "b1", "workspace");
  const sharedDir = join(dataDir, "shared");
  const sensitiveFile = join(dataDir, "connectors.json");

  const makeTrustScreen = (dirPath: string) =>
    [
      "Accessing workspace:",
      dirPath,
      "Do you trust the contents of this project?",
      "> Yes, I trust this folder",
      "  No, exit",
      "↑/↓ Navigate · enter Confirm",
    ].join("\n");

  for (const allowedDir of [botWorkspace, sharedDir]) {
    const core = fakeHerdr(true, {
      app: "antigravity",
      foreground: "agy",
      status: "blocked",
      kind: "permission",
      message: "Trust this folder?",
      cwd: allowedDir,
      screen: makeTrustScreen(allowedDir),
    });
    const run: HerdrRun = async (command, args, timeoutMs) => {
      const res = await core.run(command, args, timeoutMs);
      if (args[0] === "keys") {
        const term = core.terminals.get("t9")!;
        term.status = "idle";
        delete term.kind;
        delete term.message;
        term.screen = "Antigravity CLI 1.5.25\n>\n? for shortcuts";
      }
      return res;
    };
    const port = new HerdrConnector({
      dataDir,
      config: baseConfig,
      run,
      observeMs: 0,
      bootMs: 1_000,
      pathContext: { homeDir: fakeHome },
    }).dispatch;
    const ref = await port.start({ assignmentId: `a-allow-${allowedDir}`, brief: brief({ botId: "b1", cwd: allowedDir }) });
    assert.equal(ref.conversationId, "t9");
    assert.deepEqual(core.keysSent, [{ terminal: "t9", keys: ["enter"] }]);
    assert.equal(core.sent.length, 1);
  }

  for (const blockedDir of [dataDir, sensitiveFile, join(dataDir, "bots", "other-bot", "workspace")]) {
    const core = fakeHerdr(true, {
      app: "antigravity",
      foreground: "agy",
      status: "blocked",
      kind: "permission",
      message: "Trust this folder?",
      cwd: blockedDir,
      screen: makeTrustScreen(blockedDir),
    });
    const port = new HerdrConnector({
      dataDir,
      config: baseConfig,
      run: core.run,
      observeMs: 0,
      bootMs: 500,
      pathContext: { homeDir: fakeHome },
    }).dispatch;
    const ref = await port.start({ assignmentId: `a-deny-${blockedDir}`, brief: brief({ botId: "b1", cwd: blockedDir }) });
    assert.equal(ref.conversationId, "t9");
    assert.equal(core.keysSent.length, 0, `must not auto-trust ${blockedDir}`);
    assert.equal(core.sent.length, 0, `must not deliver brief while blocked on ${blockedDir}`);
    const reports = await collectReports(port, ref);
    const blocked = reports.find((r) => r.kind === "blocked");
    assert.ok(blocked, `expected blocked report for ${blockedDir}`);
    assert.equal(blocked.herdrPermission?.terminal, "t9");
  }
});

test("herdr dispatch handles exit code 9 when hc get status has not synced to blocked yet", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-code9-unsynced-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const core = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "idle",
    cwd: "/tmp/workspace/app",
    screen: "Antigravity CLI 1.5.25\n>\n? for shortcuts",
  });
  let unsyncedBlockActive = true;
  let sendCalls = 0;
  const run: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "send" && unsyncedBlockActive) {
      sendCalls += 1;
      // Screen already shows trust dialog, but hc get status stays "idle" (unsynced).
      core.terminals.get("t9")!.screen = [
        "Accessing workspace:",
        "/tmp/workspace/app",
        "Do you trust the contents of this project?",
        "> Yes, I trust this folder",
        "  No, exit",
      ].join("\n");
      return { code: 9, stdout: "", stderr: JSON.stringify({ error: { kind: "blocked", message: "blocked" } }) };
    }
    const res = await core.run(command, args, timeoutMs);
    if (args[0] === "keys") {
      unsyncedBlockActive = false;
      core.terminals.get("t9")!.screen = "Antigravity CLI 1.5.25\n>\n? for shortcuts";
    }
    return res;
  };
  const port = new HerdrConnector({ dataDir: dir, config: baseConfig, run, observeMs: 0, bootMs: 1_000 }).dispatch;
  const ref = await port.start({ assignmentId: "a-code9-unsynced", brief: brief() });
  assert.equal(ref.conversationId, "t9");
  assert.equal(sendCalls, 1);
  assert.deepEqual(core.keysSent, [{ terminal: "t9", keys: ["enter"] }]);
  assert.equal(core.sent.length, 1);
});

test("herdr dispatch suspends startup manual blocks into waiting state and delivers initial brief idempotently once unblocked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-startup-suspend-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dataDir = join(dir, "recover");
  const core = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    kind: "permission",
    message: "Trust this folder?",
    cwd: "/etc",
    screen: [
      "Accessing workspace:",
      "/etc",
      "Do you trust the contents of this project?",
      "> Yes, I trust this folder",
      "  No, exit",
    ].join("\n"),
  });
  const port = new HerdrConnector({ dataDir, config: baseConfig, run: core.run, observeMs: 0, bootMs: 500 }).dispatch;
  const ref = await port.start({ assignmentId: "a-suspend-recover", brief: brief({ cwd: "/etc" }) });
  assert.equal(ref.conversationId, "t9");
  assert.equal(core.keysSent.length, 0);
  assert.equal(core.sent.length, 0);

  // 1. While still blocked, track() emits blocked with herdrPermission metadata so work stays waiting.
  const waitingReports = await collectReports(port, ref);
  const blocked = waitingReports.find((r) => r.kind === "blocked");
  assert.ok(blocked);
  assert.equal(blocked.herdrPermission?.terminal, "t9");
  assert.equal(core.sent.length, 0);
  let cursor = waitingReports.at(-1)?.id;

  // 2. Simulate user/Bot approving the popup: terminal transitions blocked -> working (booting) -> idle.
  const term = core.terminals.get("t9")!;
  term.status = "working";
  delete term.kind;
  delete term.message;
  term.screen = "Loading workspace...";
  const bootingReports = await collectReports(port, ref, cursor);
  assert.equal(bootingReports.some((r) => r.kind === "ready"), false, "must not mark ready before initial brief is sent");
  assert.equal(core.sent.length, 0);
  cursor = bootingReports.at(-1)?.id ?? cursor;

  // 3. Simulate restart/reconnect with a brand-new HerdrConnector instance before delivery.
  const restarted = new HerdrConnector({ dataDir, config: baseConfig, run: core.run, observeMs: 0, bootMs: 500 }).dispatch;
  assert.equal(await restarted.reattach(ref), "alive");
  term.status = "idle";
  term.screen = "Antigravity CLI 1.5.25\n>\n? for shortcuts";
  const deliveredReports = await collectReports(restarted, ref, cursor);
  assert.equal(core.sent.length, 1);
  assert.match(core.sent[0]!.text, /验证启动恢复/);
  assert.ok(deliveredReports.some((r) => r.kind === "progress"));
  cursor = deliveredReports.at(-1)?.id ?? cursor;

  // 4. Subsequent polls and another reconnect must never duplicate the initial brief.
  const restartedAgain = new HerdrConnector({ dataDir, config: baseConfig, run: core.run, observeMs: 0, bootMs: 500 }).dispatch;
  await collectReports(restartedAgain, ref, cursor);
  assert.equal(core.sent.length, 1);

  // 5. After brief delivery, normal working -> done lifecycle emits ready.
  term.status = "working";
  await collectReports(restartedAgain, ref, cursor);
  term.status = "done";
  term.turn = 1;
  term.screen = "全部完成";
  const finalReports = await collectReports(restartedAgain, ref, cursor);
  assert.ok(finalReports.some((r) => r.kind === "ready"));
});

test("deliver retains waitForReady lastActionAt during slow trust transition and avoids premature failure", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-last-action-at-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const trustScreen = [
    "Accessing workspace:",
    "/tmp/workspace/app",
    "Do you trust the contents of this project?",
    "> Yes, I trust this folder",
    "  No, exit",
  ].join("\n");
  const core = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    kind: "permission",
    message: "Trust this folder?",
    cwd: "/tmp/workspace/app",
    screen: trustScreen,
  });
  let getsAfterKeys = 0;
  const run: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "keys") {
      core.keysSent.push({ terminal: "t9", keys: args.slice(args.indexOf("--") + 2) });
      // Leave screen unchanged while transitioning; first get flaps to idle so waitForReady returns,
      // then deliver() sees the same blocked screen once before the transition finishes.
      core.terminals.get("t9")!.status = "idle";
      return { code: 0, stdout: JSON.stringify({ sent: true }), stderr: "" };
    }
    if (args[0] === "get" && core.keysSent.length > 0) {
      getsAfterKeys += 1;
      const term = core.terminals.get("t9")!;
      if (getsAfterKeys === 1) {
        term.status = "idle";
      } else if (getsAfterKeys === 2) {
        term.status = "blocked";
        term.kind = "permission";
        term.message = "Trust this folder?";
        term.screen = trustScreen;
      } else {
        term.status = "idle";
        delete term.kind;
        delete term.message;
        term.screen = "Antigravity CLI 1.5.25\n>\n? for shortcuts";
      }
    }
    return core.run(command, args, timeoutMs);
  };
  const port = new HerdrConnector({ dataDir: dir, config: baseConfig, run, observeMs: 0, bootMs: 1_200 }).dispatch;
  const ref = await port.start({ assignmentId: "a-transition", brief: brief() });
  assert.equal(ref.conversationId, "t9");
  assert.equal(core.keysSent.length, 1, "must wait within transition grace without spamming keys or suspending");
  assert.equal(core.sent.length, 1);
});

test("herdr startup waiting supports Bot permission approval, cancel, premature exit, and legacy/duplicate record compatibility", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-startup-lifecycle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Bot approval (respondHerdrPermission) unblocks startup popup -> next poll delivers initial brief.
  const approvalCore = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    kind: "permission",
    message: "Trust this folder?",
    cwd: "/etc",
    screen: "Accessing workspace:\n/etc\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit",
  });
  const approvalRun: HerdrRun = async (command, args, timeoutMs) => {
    const res = await approvalCore.run(command, args, timeoutMs);
    if (args[0] === "keys") {
      const term = approvalCore.terminals.get("t9")!;
      term.status = "idle";
      delete term.kind;
      delete term.message;
      term.screen = "Antigravity CLI 1.5.25\n>\n? for shortcuts";
    }
    return res;
  };
  const approvalPort = new HerdrConnector({ dataDir: join(dir, "bot-approve"), config: baseConfig, run: approvalRun, observeMs: 0, bootMs: 500 }).dispatch;
  const approvalRef = await approvalPort.start({ assignmentId: "a-bot-approve", brief: brief({ cwd: "/etc" }) });
  const initialReports = await collectReports(approvalPort, approvalRef);
  assert.equal(initialReports.find((r) => r.kind === "blocked")?.herdrPermission?.terminal, "t9");
  assert.equal(await approvalPort.isSettled(approvalRef), false);
  await assert.rejects(approvalPort.send(approvalRef, { inputId: "s-early", text: "补充" }), /首条任务指令尚未发出/);
  const responded = await approvalPort.respondHerdrPermission(approvalRef, { decision: "approve", reason: "主人授权" });
  assert.equal(responded.ok, true);
  await collectReports(approvalPort, approvalRef, initialReports.at(-1)?.id);
  assert.equal(approvalCore.sent.length, 1);

  // 2. Cancel while waiting on startup popup clears pendingStartupInput and never delivers brief.
  const cancelCore = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    kind: "permission",
    message: "Trust this folder?",
    cwd: "/etc",
    screen: "Accessing workspace:\n/etc\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit",
  });
  const cancelPort = new HerdrConnector({ dataDir: join(dir, "cancel"), config: baseConfig, run: cancelCore.run, observeMs: 0, bootMs: 500 }).dispatch;
  const cancelRef = await cancelPort.start({ assignmentId: "a-cancel", brief: brief({ cwd: "/etc" }) });
  await cancelPort.cancel(cancelRef, "用户取消");
  cancelCore.terminals.get("t9")!.status = "idle";
  await collectReports(cancelPort, cancelRef);
  assert.equal(cancelCore.sent.length, 0);

  // 3. Premature exit (e.g. user selects "No, exit" -> exitCode 0) fails cleanly without sending brief.
  const exitCore = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "blocked",
    kind: "permission",
    message: "Trust this folder?",
    cwd: "/etc",
    screen: "Accessing workspace:\n/etc\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit",
  });
  const exitPort = new HerdrConnector({ dataDir: join(dir, "exit"), config: baseConfig, run: exitCore.run, observeMs: 0, bootMs: 500 }).dispatch;
  const exitRef = await exitPort.start({ assignmentId: "a-exit", brief: brief({ cwd: "/etc" }) });
  const exitTerm = exitCore.terminals.get("t9")!;
  exitTerm.state = "finished";
  exitTerm.exit = 0;
  const exitReports = await collectReports(exitPort, exitRef);
  assert.ok(exitReports.some((r) => r.kind === "failed"));
  assert.equal(exitCore.sent.length, 0);

  // 4. Legacy persisted record (without pendingStartupInput) + record with already-sent inputId in inputs.
  const legacyDir = join(dir, "legacy");
  const legacyCore = fakeHerdr(true, {
    app: "antigravity",
    foreground: "agy",
    status: "done",
    turn: 1,
    screen: "历史任务已完成",
  });
  legacyCore.terminals.set("t9", {
    state: "live",
    status: "done",
    turn: 1,
    labels: { where: "deepbot / 旧任务" },
    screen: "历史任务已完成",
    app: "antigravity",
    foreground: "agy",
  });
  const store = new DurableRecords<{
    assignmentId: string;
    brief: Brief;
    reports: Report[];
    ref?: { assignee: string; id: string; conversationId: string };
    agent: string;
    terminal?: string;
    round: number;
    deliveredTurn: number;
    sawWorking: boolean;
    pendingStartupInput?: { inputId: string; text: string; requireAgent: boolean };
    inputs: string[];
    cancelled: boolean;
    ended: boolean;
  }>(legacyDir, "herdr");
  const legacyRef = { assignee: "herdr", id: "a-legacy", conversationId: "t9" };
  store.put({
    assignmentId: "a-legacy",
    brief: brief(),
    reports: [],
    ref: legacyRef,
    agent: "antigravity",
    terminal: "t9",
    round: 1,
    deliveredTurn: 0,
    sawWorking: true,
    inputs: ["start:a-legacy"],
    cancelled: false,
    ended: false,
  });
  const dupRef = { assignee: "herdr", id: "a-dup", conversationId: "t9" };
  store.put({
    assignmentId: "a-dup",
    brief: brief(),
    reports: [],
    ref: dupRef,
    agent: "antigravity",
    terminal: "t9",
    round: 1,
    deliveredTurn: 0,
    sawWorking: false,
    pendingStartupInput: { inputId: "start:a-dup", text: "不应重复发送", requireAgent: false },
    inputs: ["start:a-dup"],
    cancelled: false,
    ended: false,
  });
  const legacyPort = new HerdrConnector({ dataDir: legacyDir, config: baseConfig, run: legacyCore.run, observeMs: 0, bootMs: 500 }).dispatch;
  assert.equal(await legacyPort.reattach(legacyRef), "alive");
  const legacyReports = await collectReports(legacyPort, legacyRef);
  assert.ok(legacyReports.some((r) => r.kind === "ready"));
  assert.equal(legacyCore.sent.length, 0);

  await collectReports(legacyPort, dupRef);
  assert.equal(legacyCore.sent.length, 0, "must deduplicate pendingStartupInput when inputId is already in record.inputs");
  assert.equal(store.get("a-dup")?.pendingStartupInput, undefined);
});

test("herdr dispatch never sends Enter alongside Down on default-No folder trust and survives Claude 2.1.332 remount guard", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-trust-remount-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const claudeConfig: HerdrConfig = {
    hc: bin,
    app: bin,
    controlExisting: false,
    agents: [{ id: "claude", name: "Claude Code", command: bin, modelFlag: "--model" }],
  };
  const targetCwd = "/tmp/workspace/deepwrite";
  const makeClaudeTrustScreen = (selected: "cancel" | "confirm") =>
    [
      "────────────────────────────────────────────────────────────────────",
      " Accessing workspace:",
      "",
      ` ${targetCwd}`,
      "",
      " Quick safety check: Is this a project you created or one you trust?",
      "",
      " Claude Code'll be able to read, edit, and execute files here.",
      "",
      " Security guide",
      "",
      selected === "cancel" ? " ❯ No, exit" : "   No, exit",
      selected === "confirm" ? " ❯ Yes, I trust this folder" : "   Yes, I trust this folder",
      "",
      " Enter to confirm · Esc to cancel",
    ].join("\n");

  // Simulate Claude Code 2.1.332 TrustDialog:
  // - cancelFirst=true, focus="cancel" (❯ No, exit)
  // - When down + enter arrive in one batch (or enter arrives while focus is reset to cancel by remount),
  //   the remount between down and enter causes Enter to hit "No, exit" and drop back to bash.
  const core = fakeHerdr(true, {
    app: "claude-code",
    foreground: "claude",
    status: "blocked",
    kind: "permission",
    message: "trust this folder",
    cwd: targetCwd,
    screen: makeClaudeTrustScreen("cancel"),
  });
  let selected: "cancel" | "confirm" = "cancel";
  let remountBouncesRemaining = 1;
  const run: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "keys") {
      const keys = args.slice(args.indexOf("--") + 2);
      core.keysSent.push({ terminal: "t9", keys });
      const term = core.terminals.get("t9")!;
      // Reproduce the exact Claude Code 2.1.332 remount race: sending down+enter together
      // lets the 150ms remount reset focus back to "cancel" before enter arrives -> exits to bash.
      if (keys.includes("down") && keys.includes("enter")) {
        selected = "cancel";
        term.status = "";
        term.app = null;
        term.foreground = "bash";
        delete term.kind;
        delete term.message;
        term.screen = `${makeClaudeTrustScreen("cancel")}\n\nClaude Code didn't start because this folder isn't trusted.\n$ `;
        return { code: 0, stdout: JSON.stringify({ status: null, turn: 0 }), stderr: "" };
      }
      for (const key of keys) {
        if (key === "down") {
          if (remountBouncesRemaining > 0) {
            // First down arrived while held -> remount resets focus back to cancel.
            remountBouncesRemaining -= 1;
            selected = "cancel";
          } else {
            selected = "confirm";
          }
          term.screen = makeClaudeTrustScreen(selected);
        } else if (key === "enter") {
          if (selected === "cancel") {
            term.status = "";
            term.app = null;
            term.foreground = "bash";
            delete term.kind;
            delete term.message;
            term.screen = "Claude Code didn't start because this folder isn't trusted.\n$ ";
          } else {
            term.status = "idle";
            delete term.kind;
            delete term.message;
            term.screen = "Claude Code v2.1.332\n❯\n? for shortcuts";
          }
        }
      }
      return { code: 0, stdout: JSON.stringify({ status: term.status || null, turn: term.turn }), stderr: "" };
    }
    return core.run(command, args, timeoutMs);
  };

  const port = new HerdrConnector({ dataDir: dir, config: claudeConfig, run, observeMs: 0, bootMs: 1_500 }).dispatch;
  const ref = await port.start({
    assignmentId: "a-claude-trust-remount",
    brief: brief({ cwd: targetCwd, herdrAgent: "claude" }),
  });
  assert.equal(ref.conversationId, "t9");
  assert.deepEqual(
    core.keysSent.map((entry) => entry.keys),
    [["down"], ["down"], ["enter"]],
    "must navigate without enter, recover from a remount bounce, and confirm only once trust option is focused",
  );
  assert.equal(core.sent.length, 1);
});

test("classifyHerdrStartupScreen handles reverse focus, backstop prompts, bullets, CJK exit focus, and y/N prompts", () => {
  const home = "/home/tester";
  const target = "/home/tester/project/deepwrite";

  // 1. Default focus below trust option (numbered 2. No, exit) -> navigate ["up"] only, then confirm ["enter"].
  const upNavScreen = [
    `Accessing workspace: ${target}`,
    "Do you trust the contents of this directory?",
    "  1. Yes, continue",
    "❯ 2. No, quit",
  ].join("\n");
  const upRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "permission", turn: 0 },
    upNavScreen,
    target,
    { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
  );
  assert.equal(upRes.kind, "folder_trust");
  if (upRes.kind === "folder_trust") {
    assert.equal(upRes.phase, "navigate");
    assert.deepEqual(upRes.keys, ["up"]);
  }

  // 2. Claude 2.1.332 backstop trust dialog + 3-option menu where trust is 2 rows below cancel.
  const backstopScreen = [
    "Accessing workspace:",
    target,
    "Quick safety check: Is this a project you created or one you trust?",
    "⚠ This folder pre-approves 2 tool permissions in .claude/settings.json:",
    "  Bash(git status)",
    "❯ No, exit Claude Code",
    "  No, continue without these permissions",
    "  Yes, I trust this folder",
    "Enter to confirm · Esc to cancel",
  ].join("\n");
  const backstopRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "permission", message: "trust this folder", turn: 0 },
    backstopScreen,
    target,
    { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
  );
  assert.equal(backstopRes.kind, "folder_trust");
  if (backstopRes.kind === "folder_trust") {
    assert.equal(backstopRes.phase, "navigate");
    assert.deepEqual(backstopRes.keys, ["down", "down"]);
  }

  // 3. Prose bullet list (`* ...`) above menu must not corrupt selectedIndex or delta.
  const bulletedScreen = [
    "Accessing workspace:",
    target,
    "Do you trust the authors of the files in this folder?",
    "* Read and edit files",
    "* Execute local commands",
    "",
    "❯ No, exit!",
    "  Yes, trust folder",
  ].join("\n");
  const bulletRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "permission", turn: 0 },
    bulletedScreen,
    target,
    { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
  );
  assert.equal(bulletRes.kind, "folder_trust");
  if (bulletRes.kind === "folder_trust") {
    assert.equal(bulletRes.phase, "navigate");
    assert.deepEqual(bulletRes.keys, ["down"]);
  }

  // 4. Chinese prompt with default focus on "否，退出" -> navigate ["down"].
  const cjkCancelFirst = [
    `目录：${target}`,
    "是否信任当前目录？",
    "❯ 否，退出",
    "  是，信任此目录",
  ].join("\n");
  const cjkRes = classifyHerdrStartupScreen(
    { status: "blocked", kind: "permission", turn: 0 },
    cjkCancelFirst,
    target,
    { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
  );
  assert.equal(cjkRes.kind, "folder_trust");
  if (cjkRes.kind === "folder_trust") {
    assert.equal(cjkRes.phase, "navigate");
    assert.deepEqual(cjkRes.keys, ["down"]);
  }

  // 5. Explicit [y/N] text prompt -> confirm ["y", "enter"].
  const ynScreen = [
    "Accessing workspace:",
    `  ${target}`,
    "Quick safety check: is this a project you created or one you trust?",
    `Trust ${target}? [y/N]`,
  ].join("\n");
  const ynRes = classifyHerdrStartupScreen(
    { turn: 0 },
    ynScreen,
    target,
    { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
  );
  assert.equal(ynRes.kind, "folder_trust");
  if (ynRes.kind === "folder_trust") {
    assert.equal(ynRes.phase, "confirm");
    assert.deepEqual(ynRes.keys, ["y", "enter"]);
  }

  // 6. Ambiguous double-cursor inside menu must fail closed (never guess).
  const ambiguousCursor = [
    `Accessing workspace: ${target}`,
    "Do you trust this folder?",
    "❯ No, exit",
    "❯ Yes, I trust this folder",
  ].join("\n");
  assert.equal(
    classifyHerdrStartupScreen(
      { status: "blocked", kind: "permission", turn: 0 },
      ambiguousCursor,
      target,
      { allowFolderTrust: true, homeDir: home, resolveRealPath: () => undefined },
    ).kind,
    "manual_blocked",
  );
});

test("herdr dispatch settles newly observed folder trust, fails closed if focus never moves off exit, and catches late non-OSC trust in deliver", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-trust-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const claudeConfig: HerdrConfig = {
    hc: bin,
    app: bin,
    controlExisting: false,
    agents: [{ id: "claude", name: "Claude Code", command: bin, modelFlag: "--model" }],
  };
  const targetCwd = "/tmp/workspace/deepwrite";
  const cancelScreen = [
    "Accessing workspace:",
    targetCwd,
    "Quick safety check: Is this a project you created or one you trust?",
    "❯ No, exit",
    "  Yes, I trust this folder",
  ].join("\n");
  const confirmScreen = [
    "Accessing workspace:",
    targetCwd,
    "Quick safety check: Is this a project you created or one you trust?",
    "  No, exit",
    "❯ Yes, I trust this folder",
  ].join("\n");

  // 1. Non-zero observeMs enforces settle delay before sending the first key to folder trust.
  const settleCore = fakeHerdr(true, {
    app: "claude-code",
    foreground: "claude",
    status: "blocked",
    kind: "permission",
    message: "trust this folder",
    cwd: targetCwd,
    screen: cancelScreen,
  });
  let firstReadAt = 0;
  let firstKeyAt = 0;
  const settleRun: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "read" && firstReadAt === 0) firstReadAt = Date.now();
    if (args[0] === "keys") {
      if (firstKeyAt === 0) firstKeyAt = Date.now();
      const keys = args.slice(args.indexOf("--") + 2);
      settleCore.keysSent.push({ terminal: "t9", keys });
      const term = settleCore.terminals.get("t9")!;
      if (keys.length === 1 && keys[0] === "down") {
        term.screen = confirmScreen;
      } else if (keys.length === 1 && keys[0] === "enter") {
        term.status = "idle";
        delete term.kind;
        delete term.message;
        term.screen = "Claude Code v2.1.332\n❯\n? for shortcuts";
      }
      return { code: 0, stdout: JSON.stringify({ status: term.status, turn: 0 }), stderr: "" };
    }
    return settleCore.run(command, args, timeoutMs);
  };
  const settlePort = new HerdrConnector({ dataDir: join(dir, "settle"), config: claudeConfig, run: settleRun, observeMs: 50, bootMs: 1_200 }).dispatch;
  await settlePort.start({ assignmentId: "a-settle", brief: brief({ cwd: targetCwd, herdrAgent: "claude" }) });
  assert.ok(firstKeyAt - firstReadAt >= 90, `expected settle wait before first key, got ${firstKeyAt - firstReadAt}ms`);
  assert.deepEqual(settleCore.keysSent.map((e) => e.keys), [["down"], ["enter"]]);
  assert.equal(settleCore.sent.length, 1);

  // 2. If Down never moves focus off "No, exit", HerdrDispatch fails closed into waiting and NEVER presses Enter.
  const stuckNavCore = fakeHerdr(true, {
    app: "claude-code",
    foreground: "claude",
    status: "blocked",
    kind: "permission",
    message: "trust this folder",
    cwd: targetCwd,
    screen: cancelScreen,
  });
  const stuckNavRun: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "keys") {
      stuckNavCore.keysSent.push({ terminal: "t9", keys: args.slice(args.indexOf("--") + 2) });
      // Focus stays stuck on "No, exit".
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 0 }), stderr: "" };
    }
    return stuckNavCore.run(command, args, timeoutMs);
  };
  const stuckNavPort = new HerdrConnector({ dataDir: join(dir, "stuck-nav"), config: claudeConfig, run: stuckNavRun, observeMs: 0, bootMs: 600 }).dispatch;
  const stuckNavRef = await stuckNavPort.start({ assignmentId: "a-stuck-nav", brief: brief({ cwd: targetCwd, herdrAgent: "claude" }) });
  assert.equal(stuckNavRef.conversationId, "t9");
  assert.ok(stuckNavCore.keysSent.length >= 1 && stuckNavCore.keysSent.length <= 3);
  assert.ok(
    stuckNavCore.keysSent.every((entry) => entry.keys.every((k) => k === "down")),
    "must NEVER press enter while cursor remains on No, exit",
  );
  assert.equal(stuckNavCore.sent.length, 0);

  // 3. Late folder trust rendered on a non-OSC-7501 CLI right before deliver() sends -> handled via navigate+confirm before hc send.
  const lateCore = fakeHerdr(true, {
    app: null,
    foreground: "claude",
    status: "",
    cwd: targetCwd,
    screen: "",
  });
  let reads = 0;
  const lateRun: HerdrRun = async (command, args, timeoutMs) => {
    if (args[0] === "read") {
      reads += 1;
      const term = lateCore.terminals.get("t9")!;
      // First read (during waitForReady) is still blank; by deliver()'s read the trust dialog has rendered.
      if (reads === 2 && lateCore.keysSent.length === 0) {
        term.screen = cancelScreen;
      }
    }
    if (args[0] === "keys") {
      const keys = args.slice(args.indexOf("--") + 2);
      lateCore.keysSent.push({ terminal: "t9", keys });
      const term = lateCore.terminals.get("t9")!;
      if (keys.length === 1 && keys[0] === "down") {
        term.screen = confirmScreen;
      } else if (keys.length === 1 && keys[0] === "enter") {
        term.screen = "Claude Code v2.1.332\n❯\n? for shortcuts";
      }
      return { code: 0, stdout: JSON.stringify({ status: null, turn: 0 }), stderr: "" };
    }
    return lateCore.run(command, args, timeoutMs);
  };
  const latePort = new HerdrConnector({ dataDir: join(dir, "late-no-osc"), config: claudeConfig, run: lateRun, observeMs: 0, bootMs: 1_000 }).dispatch;
  await latePort.start({ assignmentId: "a-late-no-osc", brief: brief({ cwd: targetCwd, herdrAgent: "claude" }) });
  assert.deepEqual(lateCore.keysSent.map((e) => e.keys), [["down"], ["enter"]]);
  assert.equal(lateCore.sent.length, 1);
});
