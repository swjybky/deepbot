import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRecord, number, shape } from "../wire-values.ts";
import { findAgentCommand } from "./herdr-agents.ts";
import { baseEnvironment, pidAlive } from "./support.ts";
import { issueT3Credentials, type T3Credentials } from "./t3-pairing.ts";

export type LocalT3 = { home: string; endpoint: string };

const run = promisify(execFile);
const runtimeFile = shape({ pid: number, port: number });

/** T3 Code keeps this file while its server runs, so the person never has to look up a port. */
export async function findLocalT3(env: NodeJS.ProcessEnv = process.env): Promise<LocalT3 | undefined> {
  const home = env.T3CODE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".t3");
  let runtime: unknown;
  try {
    runtime = JSON.parse(await readFile(join(home, "userdata", "server-runtime.json"), "utf8"));
  } catch {
    return undefined;
  }
  return runtimeFile(runtime) && pidAlive(runtime.pid) ? { home, endpoint: `http://127.0.0.1:${runtime.port}/mcp` } : undefined;
}

/** Authorize DeepBot with T3 Code's own command, which only the account that runs T3 Code can use. */
export async function pairLocalT3({ home, endpoint }: LocalT3, signal: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<T3Credentials> {
  const command = findAgentCommand(join(home, "bin", "t3"), { env }) ?? findAgentCommand("t3", { env });
  if (!command) throw new Error("没有找到 t3 命令，请在下方粘贴 T3 Code 的配对链接");
  return issueT3Credentials(endpoint, async scopes => {
    try {
      const { stdout } = await run(command, [
        // The t3 launcher falls back to its own data directory, which may belong to another T3 Code.
        "auth", "pairing", "create", "--base-dir", home, "--json", "--ttl", "5m", "--label", "DeepBot",
        ...scopes.flatMap(scope => ["--scope", scope]),
      ], { env: { ...baseEnvironment(env), T3CODE_HOME: home }, signal, windowsHide: true });
      const issued: unknown = JSON.parse(stdout);
      if (isRecord(issued) && typeof issued.credential === "string") return issued.credential;
    } catch {
      if (signal.aborted) throw new Error("连接 T3 Code 超时");
    }
    throw new Error("T3 Code 没有签发授权，请在下方粘贴它的配对链接");
  }, signal);
}
