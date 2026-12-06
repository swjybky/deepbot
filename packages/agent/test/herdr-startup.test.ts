import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HerdrConnector, type HerdrRun } from "../src/connectors/herdr.ts";
import type { HerdrConfig } from "../src/connectors/herdr-agents.ts";
import {
  classifyHerdrStartupScreen,
  extractDialogPaths,
  isSafeAutoTrustPath,
} from "../src/connectors/herdr-startup.ts";
import type { Brief } from "../src/protocol.ts";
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
    "/home/tester/.ssh",
    "~/.codex",
    "~/.gemini/antigravity",
    "~/.claude",
    "/tmp/workspace/../etc",
  ]) {
    assert.equal(isSafeAutoTrustPath(unsafe, home), false, `expected unsafe: ${unsafe}`);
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
    assert.deepEqual(wrappedRes.keys, ["down", "enter"]);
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
  await assert.rejects(stuckPort.start({ assignmentId: "a-stuck", brief: brief() }), /正在等你在 Herdr 里处理/);
  assert.equal(stuckCore.keysSent.length, 1, "must not spam keys on an unchanged trust dialog");
  assert.equal(stuckCore.sent.length, 0);

  // 3. Multi-step onboarding: color scheme -> Terms of Service -> MUST stop at Terms of Service without accepting.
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
  await assert.rejects(tosPort.start({ assignmentId: "a-tos", brief: brief() }), /服务条款或隐私协议确认/);
  assert.equal(tosCore.keysSent.length, 1, "may only advance theme step and must stop at ToS");
  assert.equal(tosCore.sent.length, 0);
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
  await assert.rejects(
    remoteTrust!.dispatch.start({ assignmentId: "a-remote-trust", brief: brief({ cwd: "/srv/app", herdrAgent: "antigravity" }) }),
    /正在等你在 Herdr 里处理/,
  );
  assert.equal(trustCore.keysSent.length, 0);
  assert.equal(trustCore.sent.length, 0);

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
