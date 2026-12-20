import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LocalAgentId } from "../protocol.ts";
import { findAgentCommand } from "../connectors/herdr-agents.ts";
import { resolveAgyCommand } from "./agy-cli.ts";

/** The executable and argv used to speak ACP with one of the local subscription agents. */
export type LocalAgentTransport = {
  command: string;
  args: string[];
};

function existing(path: string | undefined): string | undefined {
  if (!path?.trim()) return undefined;
  try {
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function explicitArgs(env: NodeJS.ProcessEnv, agentId: LocalAgentId): string[] | undefined {
  const key = agentId === "claude" ? "DEEPBOT_CLAUDE_ACP_ARGS" : "DEEPBOT_CODEX_ACP_ARGS";
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every(item => typeof item === "string")) return parsed;
  } catch {
    // A whitespace-separated override is convenient for local test shims.
  }
  return raw.split(/\s+/).filter(Boolean);
}

function resolveAdapter(env: NodeJS.ProcessEnv, dataDir: string | undefined, agentId: LocalAgentId): string | undefined {
  const envKey = agentId === "claude" ? "DEEPBOT_CLAUDE_ACP_COMMAND" : "DEEPBOT_CODEX_ACP_COMMAND";
  const explicit = existing(env[envKey]);
  if (explicit) return explicit;
  const packageNames = agentId === "claude" ? ["claude-agent-acp", "claude-code-acp"] : ["codex-acp"];
  // Only inspect the active DeepBot data root. This keeps isolated verification
  // instances from discovering or launching adapters against the user's login.
  const roots = [dataDir, env.DEEPBOT_DATA_DIR]
    .filter((root, index, all): root is string => Boolean(root) && all.indexOf(root) === index);
  for (const root of roots) {
    for (const packageName of packageNames) {
      const candidate = existing(join(root, "tools", packageName, "node_modules", ".bin", packageName))
        ?? existing(join(root, "tools", "claude-code-acp", "node_modules", ".bin", packageName));
      if (candidate) return candidate;
    }
  }
  for (const packageName of packageNames) {
    const resolved = findAgentCommand(packageName, { env });
    if (resolved) return resolved;
  }
  return undefined;
}

/** Resolves the ACP adapter while preserving the local CLI's existing login directory. */
export function resolveLocalAgentTransport(
  agentId: LocalAgentId,
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
): LocalAgentTransport | undefined {
  if (agentId === "antigravity") {
    try {
      return { command: resolveAgyCommand(env), args: ["acp", "--include-default-customizations=false"] };
    } catch {
      return undefined;
    }
  }
  const command = resolveAdapter(env, dataDir, agentId);
  return command ? { command, args: explicitArgs(env, agentId) ?? [] } : undefined;
}

export function localAgentAdapterName(agentId: LocalAgentId): string {
  if (agentId === "antigravity") return "agy";
  return agentId === "claude" ? "claude-agent-acp" : "codex-acp";
}

/**
 * Returns the Claude Code executable that the SDK-backed ACP adapter should
 * launch. Pointing the adapter at the user's existing CLI keeps its normal
 * Claude Code auth/profile resolution instead of silently switching to the
 * SDK package's bundled binary.
 */
export function resolveClaudeCodeExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env.CLAUDE_CODE_EXECUTABLE?.trim();
  if (configured) {
    return findAgentCommand(configured, { env });
  }
  return findAgentCommand("claude", { env });
}

/**
 * Child-process environment for local agents. Claude Code reads its existing
 * subscription/API profile from the normal HOME/.claude location. We only
 * pass paths and environment selectors, never credential contents.
 */
export function buildLocalAgentEnv(
  agentId: LocalAgentId,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (agentId !== "claude") return env;
  const executable = resolveClaudeCodeExecutable(env);
  const configuredProfile = env.CLAUDE_CONFIG_DIR?.trim();
  const home = env.HOME?.trim() || homedir();
  const defaultProfile = join(home, ".claude");
  return {
    ...env,
    ...(executable ? { CLAUDE_CODE_EXECUTABLE: executable } : {}),
    ...(configuredProfile || !existsSync(defaultProfile)
      ? {}
      : { CLAUDE_CONFIG_DIR: defaultProfile }),
  };
}

export function localAgentDisplayName(agentId: LocalAgentId): string {
  if (agentId === "antigravity") return "反重力";
  return agentId === "claude" ? "Claude Code" : "Codex";
}
