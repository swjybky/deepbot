import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { ConnectorStatus, HerdrAgentProfile } from "../protocol.ts";
import { arrayOf, boolean, isRecord, shape, string } from "../wire-values.ts";
import { interactiveShellPath } from "./support.ts";

type HerdrProfile = HerdrAgentProfile & { installed?: boolean };
export type HerdrConfig = { agents: HerdrProfile[]; defaultAgent?: string; controlExisting: boolean; hc: string; app: string };

/** Compatibility defaults for Core-only setups and Herdr apps that have yet to publish their launch menu. */
export const DEFAULT_HERDR_AGENTS: HerdrAgentProfile[] = [
  { id: "claude", name: "Claude Code", command: "claude", modelFlag: "--model", models: ["opus", "sonnet", "haiku"] },
  { id: "codex", name: "Codex", command: "codex", args: ["--no-daemon", "-c", "check_for_update_on_startup=false"], modelFlag: "--model" },
  { id: "pi", name: "pi", command: "pi", modelFlag: "--model" },
  { id: "opencode", name: "OpenCode", command: "opencode", modelFlag: "--model" },
];

const strings = arrayOf(string);
const profileShape = shape({ id: string, command: string }, { name: string, args: strings, modelFlag: string, models: strings, defaultModel: string });
const configShape = shape({}, { agents: arrayOf(profileShape), defaultAgent: string, controlExisting: boolean, hc: string, app: string });
export const HERDR_AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9_.:/@[\]-]{0,127}$/;
const menuAgent = shape({ key: string, name: string, run: strings, installed: boolean });

function herdrAppHome() {
  return process.env.HERDR_APP_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "herdr-app");
}

/** The stock new-menu mod persists knownAgents() by machine. The empty key is this machine. */
function readMenuAgents(): HerdrProfile[] | undefined {
  let shared: unknown;
  try { shared = JSON.parse(readFileSync(join(herdrAppHome(), "shared.json"), "utf8")); }
  catch { return undefined; }
  const machines = isRecord(shared) ? shared["new-menu.agents"] : undefined;
  const local = isRecord(machines) ? machines[""] : undefined;
  if (!Array.isArray(local)) return undefined;
  return local.filter(menuAgent).flatMap(({ key, name, run, installed }) => {
    const [command, ...args] = run;
    if (!key.trim() || !command?.trim()) return [];
    // Keep Herdr's argv. Codex's update prompt can consume the first Enter and quit before delivery.
    if (key === "codex" && command === "codex" && !args.some(arg => arg.includes("check_for_update_on_startup"))) {
      args.push("-c", "check_for_update_on_startup=false");
    }
    const defaults = DEFAULT_HERDR_AGENTS.find(agent => agent.id === key);
    return [{ id: key, name, command, args, modelFlag: defaults?.modelFlag ?? "--model", models: defaults?.models ?? [], installed }];
  });
}

export function readHerdrConfig(dataDir: string): HerdrConfig {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(dataDir, "connectors.json"), "utf8")); }
  catch { raw = {}; }
  const entry = isRecord(raw) ? raw.herdr : undefined;
  if (entry !== undefined && !configShape(entry)) throw new Error("connectors.json 的 herdr 设置无效");
  const configured = entry?.agents?.map(agent => ({ ...agent, name: agent.name || agent.id }));
  const ids = new Set<string>();
  for (const agent of configured ?? []) {
    if (!HERDR_AGENT_ID.test(agent.id) || ids.has(agent.id)) throw new Error(`herdr 智能体 ID 无效或重复：${agent.id}`);
    ids.add(agent.id);
  }
  if (entry?.defaultAgent !== undefined && !HERDR_AGENT_ID.test(entry.defaultAgent))
    throw new Error(`herdr 默认智能体 ID 无效：${entry.defaultAgent}`);
  const menu = readMenuAgents();
  const agents = menu ? [...(configured ?? []), ...menu.filter(agent => !ids.has(agent.id))] : configured ?? DEFAULT_HERDR_AGENTS;
  return { agents, ...(entry?.defaultAgent ? { defaultAgent: entry.defaultAgent } : {}), controlExisting: entry?.controlExisting ?? false, hc: entry?.hc ?? "hc", app: entry?.app ?? "herdr-app" };
}

export type HerdrBinaryKind = "hc" | "app" | "agent";
export type HerdrPathContext = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  shellPath?: (refresh?: boolean) => string[];
  isExecutable?: (path: string) => boolean;
};

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function uniqueDirs(dirs: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

function commonHerdrDirs(platform: NodeJS.Platform, home: string): string[] {
  if (platform === "win32") return [];
  const userDirs = home ? [join(home, ".local", "bin"), join(home, "bin"), join(home, ".cargo", "bin")] : [];
  if (platform === "darwin") {
    return ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", ...userDirs];
  }
  return [...userDirs, "/usr/local/bin"];
}

function macAppBundleCandidates(bundleDir: string, kind: "hc" | "app"): string[] {
  if (kind === "app") {
    return [
      join(bundleDir, "Contents", "MacOS", "herdr-app"),
      join(bundleDir, "Contents", "MacOS", "Herdr"),
      join(bundleDir, "Contents", "Resources", "bin", "herdr-app"),
    ];
  }
  return [
    join(bundleDir, "Contents", "MacOS", "hc"),
    join(bundleDir, "Contents", "Resources", "bin", "hc"),
  ];
}

function hasPathSeparator(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function expandExplicitPath(command: string, home: string): string {
  return home && command.startsWith("~/") ? resolve(home, command.slice(2)) : resolve(command);
}

/**
 * Resolve a Herdr executable (`hc`, `herdr-app`, or an agent CLI). Explicit paths in connectors.json are strictly
 * honored without falling back; bare command names search process PATH, the interactive shell PATH, common install
 * directories (Homebrew, /usr/local/bin, user local bins), and macOS Herdr.app bundle locations.
 */
export function resolveHerdrBinary(command: string, kind: HerdrBinaryKind, context: HerdrPathContext = {}): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  const platform = context.platform ?? process.platform;
  const env = context.env ?? process.env;
  const home = context.homeDir ?? env.HOME ?? homedir();
  const check = context.isExecutable ?? isExecutableFile;

  if (hasPathSeparator(trimmed)) {
    const explicit = expandExplicitPath(trimmed, home);
    if (check(explicit)) return explicit;
    if (platform === "darwin" && kind === "app" && explicit.endsWith(".app")) {
      return macAppBundleCandidates(explicit, "app").find(check);
    }
    return undefined;
  }

  const findIn = (dirs: string[]) => {
    for (const dir of dirs) {
      const candidate = join(dir, trimmed);
      if (check(candidate)) return candidate;
    }
    return undefined;
  };

  const ownDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const readShell = context.shellPath ?? interactiveShellPath;
  const commonDirs = commonHerdrDirs(platform, home);
  const direct = findIn(ownDirs) ?? findIn(readShell(false)) ?? findIn(commonDirs);
  if (direct) return direct;

  if (platform === "darwin" && ((kind === "app" && trimmed === "herdr-app") || (kind === "hc" && trimmed === "hc"))) {
    const bundles = uniqueDirs(["/Applications/Herdr.app", ...(home ? [join(home, "Applications", "Herdr.app")] : [])]);
    for (const bundle of bundles) {
      const candidate = macAppBundleCandidates(bundle, kind).find(check);
      if (candidate) return candidate;
    }
  }

  return findIn(readShell(true));
}

/** Enriched PATH for spawned Herdr processes so hc and herdr-app can locate sibling binaries in minimal GUI sessions. */
export function herdrProcessPath(bin?: string, context: HerdrPathContext = {}): string {
  const platform = context.platform ?? process.platform;
  const env = context.env ?? process.env;
  const home = context.homeDir ?? env.HOME ?? homedir();
  const readShell = context.shellPath ?? interactiveShellPath;
  const ownDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const binDir = bin && hasPathSeparator(bin) ? dirname(expandExplicitPath(bin, home)) : undefined;
  return uniqueDirs([
    ...ownDirs,
    ...(binDir ? [binDir] : []),
    ...readShell(false),
    ...commonHerdrDirs(platform, home),
  ]).join(delimiter);
}

/** GUI sessions may lack paths set up by interactive shells, such as the nvm or Homebrew bin directory. */
export function findAgentCommand(command: string, context?: HerdrPathContext): string | undefined {
  return resolveHerdrBinary(command, "agent", context);
}

function installed(agent: HerdrProfile, context?: HerdrPathContext): boolean {
  return agent.installed ?? !!findAgentCommand(agent.command, context);
}

export function herdrAgentStatuses(config: HerdrConfig, context?: HerdrPathContext): NonNullable<ConnectorStatus["herdr"]>["agents"] {
  return config.agents.map(agent => ({
    id: agent.id, name: agent.name ?? agent.id, models: agent.models ?? [],
    ...(agent.defaultModel ? { defaultModel: agent.defaultModel } : {}),
    installed: installed(agent, context),
  }));
}

export function findHerdrAgent(config: HerdrConfig, id: string) {
  const requested = id.toLowerCase();
  return config.agents.find(agent => agent.id.toLowerCase() === requested)
    ?? config.agents.find(agent => agent.name?.toLowerCase() === requested);
}

/** Validate the selection without gating named dispatches on installation. */
export function resolveHerdrSelection(config: HerdrConfig, agentId?: string, requestedModel?: string, tryNamed = false, context?: HerdrPathContext) {
  const id = agentId?.trim() || config.defaultAgent;
  const known = id ? findHerdrAgent(config, id) : config.agents.find(agent => installed(agent, context));
  if (!known && !id) throw new Error("本机没有可启动的 Herdr 智能体");
  if (id && !known) {
    if (!HERDR_AGENT_ID.test(id)) throw new Error(`Herdr 智能体 ID 无效：${id}`);
    if (!tryNamed) throw new Error(`没有名为 ${id} 的 Herdr 智能体，可用：${config.agents.map(agent => agent.id).join("、")}`);
  }
  const profile: HerdrProfile = known ?? { id: id!, command: id!, modelFlag: "--model" };
  const name = profile.name ?? profile.id;
  const model = requestedModel?.trim() || profile.defaultModel;
  if (model !== undefined && !MODEL.test(model)) throw new Error(`模型名无效：${model}`);
  if (model && !profile.modelFlag) throw new Error(`${name} 未配置模型参数，不能选择模型`);
  return { profile, name, model, unlisted: !known };
}

export function resolveLaunch(config: HerdrConfig, agentId?: string, requestedModel?: string, tryNamed = false, context?: HerdrPathContext) {
  const launch = resolveHerdrSelection(config, agentId, requestedModel, tryNamed, context);
  const { profile, model } = launch;
  const command = profile.installed ? profile.command : findAgentCommand(profile.command, context);
  if (!command && !tryNamed)
    throw new Error(`本机未安装 ${launch.name}（在 DeepBot 和终端的 PATH 里都找不到 ${profile.command}）`);
  const argv: [string, ...string[]] = [command ?? profile.command, ...(profile.args ?? []), ...(model && profile.modelFlag ? [profile.modelFlag, model] : [])];
  return { ...launch, argv };
}
