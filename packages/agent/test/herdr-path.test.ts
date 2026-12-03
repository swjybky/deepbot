import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrConnector } from "../src/connectors/herdr.ts";
import { findAgentCommand, resolveLaunch, type HerdrConfig } from "../src/connectors/herdr-agents.ts";

const MINIMAL_GUI_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

function writeExecutable(path: string, content: string) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function writeFakeHerdrBinaries(binDir: string, logFile: string) {
  mkdirSync(binDir, { recursive: true });
  const hc = join(binDir, "hc");
  const app = join(binDir, "herdr-app");
  writeExecutable(hc, `#!/bin/sh
printf 'hc|%s|%s\\n' "$*" "$PATH" >> ${JSON.stringify(logFile)}
if [ "$1" = "server" ]; then echo '{"ok":true}'; exit 0; fi
if [ "$1" = "get" ]; then echo '{"address":"t9","state":"live","labels":{"deepbot.started":"1"},"status":{"state":"idle","app":"claude"}}'; exit 0; fi
if [ "$1" = "ls" ]; then echo '{"terminals":[]}'; exit 0; fi
echo '{}'
`);
  writeExecutable(app, `#!/bin/sh
state_file=${JSON.stringify(join(binDir, ".app-running"))}
printf 'app|%s|%s\\n' "$*" "$PATH" >> ${JSON.stringify(logFile)}
if [ "$1" = "status" ]; then
  if [ -f "$state_file" ]; then echo '{"ok":true}'; exit 0; fi
  exit 1
fi
if [ "$1" = "ls" ]; then echo '{"spaces":[]}'; exit 0; fi
if [ "$1" = "do" ]; then echo '{"focused":true}'; exit 0; fi
if [ $# -eq 0 ]; then
  touch "$state_file"
  exit 0
fi
echo '{}'
`);
  return { hc, app };
}

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof (result as Promise<void>).then === "function") {
      return (result as Promise<void>).finally(restore);
    }
    restore();
  } catch (error) {
    restore();
    throw error;
  }
}

// Its own file: exercises interactive shell PATH probing with controlled process.env.
test("Herdr finds agents that only the interactive shell's PATH has, and launches them by absolute path", async (t) => {
  // 2026-12-01: pi lived in nvm's bin, which ~/.bashrc adds; DeepBot started from the app menu said "本机未安装 pi".
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const agent = join(bin, "shell-only-agent");
  writeExecutable(agent, "#!/bin/sh\n");
  // Stands in for the person's shell: rc files may print noise before the PATH line.
  const shell = join(dir, "fake-shell");
  writeExecutable(shell, `#!/bin/sh\necho "rc noise"\nprintf '\\n__DEEPBOT_PATH__%s\\n' "${bin}:/usr/bin"\n`);

  await withEnv({ PATH: MINIMAL_GUI_PATH, SHELL: shell, HOME: dir, HERDR_APP_HOME: dir }, () => {
    assert.equal(findAgentCommand("shell-only-agent"), agent);
    assert.equal(findAgentCommand("no-such-agent-anywhere"), undefined);
    const config = (agents: HerdrConfig["agents"]): HerdrConfig => ({ hc: "hc", app: "herdr-app", controlExisting: false, agents });
    assert.deepEqual(resolveLaunch(config([{ id: "pi", command: "shell-only-agent", modelFlag: "--model" }]), "pi", "glm").argv, [agent, "--model", "glm"]);
    assert.throws(() => resolveLaunch(config([{ id: "x", command: "no-such-agent-anywhere" }]), "x"),
      /本机未安装 x（在 DeepBot 和终端的 PATH 里都找不到 no-such-agent-anywhere）/);
  });
});

test("Herdr discovers, runs, and launches hc and herdr-app under minimal GUI PATH via interactive shell PATH", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-gui-shell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const brewBin = join(dir, "opt-homebrew-bin");
  const logFile = join(dir, "invocations.log");
  writeFakeHerdrBinaries(brewBin, logFile);
  const shell = join(dir, "fake-shell");
  writeExecutable(shell, `#!/bin/sh\nprintf '\\n__DEEPBOT_PATH__%s\\n' "${brewBin}:${MINIMAL_GUI_PATH}"\n`);

  await withEnv({ PATH: MINIMAL_GUI_PATH, SHELL: shell, HOME: dir, HERDR_APP_HOME: dir }, async () => {
    const connector = new HerdrConnector({ dataDir: dir, openTimeoutMs: 2_000 });
    const status = await connector.status();
    assert.equal(status.available, true);
    assert.equal(status.herdr?.desktopAvailable, true);
    assert.equal(status.reason, undefined);

    assert.deepEqual(await connector.dispatch.available(), { available: true });
    await connector.callTool("herdr_overview", {});
    await connector.openTerminal("t9");

    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    assert.ok(lines.some(line => line.startsWith("hc|server status --json|") && line.includes(brewBin)));
    assert.ok(lines.some(line => line.startsWith("app|do pane.focus ") && line.includes(brewBin)));
    assert.ok(lines.some(line => line.startsWith("app||") && line.includes(brewBin)));
  });
});

test("Herdr discovers hc and herdr-app in user local bin even when GUI PATH and shell PATH omit it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-local-bin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const localBin = join(dir, ".local", "bin");
  const logFile = join(dir, "invocations.log");
  writeFakeHerdrBinaries(localBin, logFile);
  const shell = join(dir, "empty-shell");
  writeExecutable(shell, `#!/bin/sh\nprintf '\\n__DEEPBOT_PATH__%s\\n' "${MINIMAL_GUI_PATH}"\n`);

  await withEnv({ PATH: MINIMAL_GUI_PATH, SHELL: shell, HOME: dir, HERDR_APP_HOME: dir }, async () => {
    const connector = new HerdrConnector({ dataDir: dir, openTimeoutMs: 2_000 });
    const status = await connector.status();
    assert.equal(status.available, true);
    assert.equal(status.herdr?.desktopAvailable, true);
    assert.deepEqual(await connector.dispatch.available(), { available: true });
    await connector.openTerminal("t9");
    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    assert.ok(lines.some(line => line.startsWith("hc|get --json -- t9|") && line.includes(localBin)));
    assert.ok(lines.some(line => line.startsWith("app|do pane.focus ") && line.includes(localBin)));
  });
});

test("Herdr honors explicit connectors.json absolute paths over auto-discovery and reports accurate missing errors", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-explicit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const autoBin = join(dir, "auto-bin");
  const customBin = join(dir, "custom-bin");
  const autoLog = join(dir, "auto.log");
  const customLog = join(dir, "custom.log");
  writeFakeHerdrBinaries(autoBin, autoLog);
  const custom = writeFakeHerdrBinaries(customBin, customLog);
  const shell = join(dir, "fake-shell");
  writeExecutable(shell, `#!/bin/sh\nprintf '\\n__DEEPBOT_PATH__%s\\n' "${autoBin}:${MINIMAL_GUI_PATH}"\n`);

  await withEnv({ PATH: MINIMAL_GUI_PATH, SHELL: shell, HOME: dir, HERDR_APP_HOME: dir }, async () => {
    // Explicit absolute paths take priority over shell PATH discovery.
    writeFileSync(join(dir, "connectors.json"), JSON.stringify({ herdr: { hc: custom.hc, app: custom.app } }));
    const customConnector = new HerdrConnector({ dataDir: dir, openTimeoutMs: 2_000 });
    const status = await customConnector.status();
    assert.equal(status.available, true);
    assert.equal(status.herdr?.desktopAvailable, true);
    await customConnector.dispatch.available();
    await customConnector.openTerminal("t9");
    assert.ok(readFileSync(customLog, "utf8").includes("hc|server status --json|"));
    assert.throws(() => readFileSync(autoLog, "utf8"), /ENOENT/);

    // Nonexistent explicit path must not silently fall back to auto-discovered binaries.
    const missingHc = join(dir, "missing", "hc");
    writeFileSync(join(dir, "connectors.json"), JSON.stringify({ herdr: { hc: missingHc, app: custom.app } }));
    const missingHcConnector = new HerdrConnector({ dataDir: dir });
    const missingHcStatus = await missingHcConnector.status();
    assert.equal(missingHcStatus.available, false);
    assert.equal(missingHcStatus.reason, `未找到 ${missingHc}，请先安装 Herdr`);
    assert.deepEqual(await missingHcConnector.dispatch.available(), { available: false, reason: `未找到 ${missingHc}，请先安装 Herdr` });
  });
});

test("Herdr reports clear unavailable reasons when hc or herdr-app is genuinely not installed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shell = join(dir, "empty-shell");
  writeExecutable(shell, `#!/bin/sh\nprintf '\\n__DEEPBOT_PATH__%s\\n' "${MINIMAL_GUI_PATH}"\n`);

  await withEnv({ PATH: MINIMAL_GUI_PATH, SHELL: shell, HOME: dir, HERDR_APP_HOME: dir }, async () => {
    const connector = new HerdrConnector({ dataDir: dir });
    const status = await connector.status();
    assert.equal(status.available, false);
    assert.equal(status.herdr?.desktopAvailable, false);
    assert.equal(status.reason, "未找到 hc，请先安装 Herdr");
    assert.deepEqual(await connector.dispatch.available(), { available: false, reason: "未找到 hc，请先安装 Herdr" });
    await assert.rejects(connector.openTerminal("t9"), /未找到 Herdr 桌面端（herdr-app），请先安装 Herdr/);
  });
});
