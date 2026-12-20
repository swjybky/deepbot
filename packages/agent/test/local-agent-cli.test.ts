import assert from "node:assert/strict";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildAgyEnv } from "../src/runtime/agy-cli.ts";
import { buildLocalAgentEnv, resolveClaudeCodeExecutable } from "../src/runtime/local-agent-cli.ts";

test("Claude SDK adapter is pinned to the existing claude executable and profile directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "deepbot-local-agent-cli-"));
  const binDir = join(root, "bin");
  const home = join(root, "home");
  const claudePath = join(binDir, "claude");
  await mkdir(binDir, { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(claudePath, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(claudePath, 0o755);
  try {
    const env = { HOME: home, PATH: binDir };
    assert.equal(resolveClaudeCodeExecutable(env), claudePath);
    const childEnv = buildLocalAgentEnv("claude", env);
    assert.equal(childEnv.CLAUDE_CODE_EXECUTABLE, claudePath);
    assert.equal(childEnv.CLAUDE_CONFIG_DIR, join(home, ".claude"));
    assert.equal(buildAgyEnv(childEnv).CLAUDE_CODE_EXECUTABLE, claudePath);
    assert.equal(buildAgyEnv(childEnv).CLAUDE_CONFIG_DIR, join(home, ".claude"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("non-Claude local agents keep the caller environment unchanged", () => {
  const env = { HOME: "/tmp/deepbot-test-home", PATH: "/tmp/deepbot-test-bin" };
  assert.equal(buildLocalAgentEnv("codex", env), env);
  assert.equal(buildLocalAgentEnv("antigravity", env), env);
});
