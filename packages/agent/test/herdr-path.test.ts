import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAgentCommand, resolveLaunch, type HerdrConfig } from "../src/connectors/herdr-agents.ts";

// Its own file: the interactive shell's PATH is read once per process.
test("Herdr finds agents that only the interactive shell's PATH has, and launches them by absolute path", () => {
  // 2026-12-01: pi lived in nvm's bin, which ~/.bashrc adds; DeepBot started from the app menu said "本机未安装 pi".
  const dir = mkdtempSync(join(tmpdir(), "deepbot-herdr-path-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const agent = join(bin, "shell-only-agent");
  writeFileSync(agent, "#!/bin/sh\n");
  chmodSync(agent, 0o755);
  // Stands in for the person's shell: rc files may print noise before the PATH line.
  const shell = join(dir, "fake-shell");
  writeFileSync(shell, `#!/bin/sh\necho "rc noise"\nprintf '\\n__DEEPBOT_PATH__%s\\n' "${bin}:/usr/bin"\n`);
  chmodSync(shell, 0o755);
  process.env.SHELL = shell;

  assert.equal(findAgentCommand("shell-only-agent"), agent);
  assert.equal(findAgentCommand("no-such-agent-anywhere"), undefined);
  const config = (agents: HerdrConfig["agents"]): HerdrConfig => ({ hc: "hc", app: "herdr-app", controlExisting: false, agents });
  assert.deepEqual(resolveLaunch(config([{ id: "pi", command: "shell-only-agent", modelFlag: "--model" }]), "pi", "glm").argv, [agent, "--model", "glm"]);
  assert.throws(() => resolveLaunch(config([{ id: "x", command: "no-such-agent-anywhere" }]), "x"),
    /本机未安装 x（在 DeepBot 和终端的 PATH 里都找不到 no-such-agent-anywhere）/);
});
