import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { ConnectorStatus, HerdrAgentProfile } from "../protocol.ts";
import { arrayOf, boolean, isRecord, recordOf, shape, string } from "../wire-values.ts";
import { interactiveShellPath } from "./support.ts";

export type HerdrProfile = HerdrAgentProfile & { installed?: boolean };
export type HerdrMachineConfig = {
  enabled?: boolean;
  alias?: string;
  defaultFolder?: string;
  allowedFolders?: string[];
  agents?: HerdrProfile[];
  defaultAgent?: string;
};
export type HerdrConfig = {
  agents: HerdrProfile[];
  defaultAgent?: string;
  controlExisting: boolean;
  hc: string;
  app: string;
  machines?: Record<string, HerdrMachineConfig>;
};

/** Compatibility defaults for Core-only setups and Herdr apps that have yet to publish their launch menu. */
export const DEFAULT_HERDR_AGENTS: HerdrAgentProfile[] = [
  { id: "claude", name: "Claude Code", command: "claude", modelFlag: "--model", models: ["opus", "sonnet", "haiku"] },
  { id: "codex", name: "Codex", command: "codex", args: ["--no-daemon", "-c", "check_for_update_on_startup=false"], modelFlag: "--model" },
  { id: "pi", name: "pi", command: "pi", modelFlag: "--model" },
  { id: "opencode", name: "OpenCode", command: "opencode", modelFlag: "--model" },
];

const strings = arrayOf(string);
const profileShape = shape({ id: string, command: string }, { name: string, args: strings, modelFlag: string, models: strings, defaultModel: string });
const machineConfigShape = shape({}, {
  enabled: boolean,
  alias: string,
  defaultFolder: string,
  allowedFolders: strings,
  agents: arrayOf(profileShape),
  defaultAgent: string,
});
const configShape = shape({}, {
  agents: arrayOf(profileShape),
  defaultAgent: string,
  controlExisting: boolean,
  hc: string,
  app: string,
  machines: recordOf(machineConfigShape),
});
export const HERDR_AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
export const HERDR_MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9_.:/@[\]-]{0,127}$/;
const menuAgent = shape({ key: string, name: string, run: strings, installed: boolean });
const REMOTE_CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[/\\]/;

export function remoteHerdrId(machine: string): string {
  return `herdr:${machine}`;
}

export function parseHerdrMachine(id: string | undefined): string | undefined {
  if (!id || !id.startsWith("herdr:")) return undefined;
  const machine = id.slice(6);
  return HERDR_MACHINE_NAME.test(machine) ? machine : undefined;
}

function normalizeRemotePath(folder: string): string {
  const trimmed = folder.trim();
  if (trimmed === "/" || trimmed === "~") return trimmed;
  if (WINDOWS_DRIVE_PATH.test(trimmed)) {
    const normalized = trimmed.replace(/\//g, "\\");
    return /^[A-Za-z]:\\+$/.test(normalized) ? `${normalized.slice(0, 2)}\\` : normalized.replace(/\\+$/, "");
  }
  return trimmed.replace(/\/+$/, "");
}

export function remoteWithin(root: string, target: string): boolean {
  const normRoot = normalizeRemotePath(root);
  const normTarget = normalizeRemotePath(target);
  if (WINDOWS_DRIVE_PATH.test(normRoot) || WINDOWS_DRIVE_PATH.test(normTarget)) {
    const a = normRoot.toLowerCase();
    const b = normTarget.toLowerCase();
    if (a === b) return true;
    const prefix = a.endsWith("\\") ? a : `${a}\\`;
    return b.startsWith(prefix);
  }
  if (normRoot === normTarget) return true;
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  return normTarget.startsWith(prefix);
}

/**
 * Syntax-only validation for remote Herdr folders: never touches local filesystem (`realpath`/`stat`).
 * Accepts POSIX absolute paths (`/…`), remote home (`~` or `~/…`), or Windows drive paths (`C:\…`).
 */
export function validateRemoteFolder(folder: string, allowedFolders?: readonly string[]): string {
  const raw = folder.trim();
  if (!raw) throw new Error("远端工作目录不能为空");
  if (REMOTE_CONTROL_CHARS.test(raw)) throw new Error("远端工作目录包含无效控制字符");
  const isPosix = raw.startsWith("/");
  const isHome = raw === "~" || raw.startsWith("~/");
  const isWindows = WINDOWS_DRIVE_PATH.test(raw);
  if (!isPosix && !isHome && !isWindows) {
    throw new Error(`远端工作目录必须使用绝对路径或 ~ 开头：${raw}`);
  }
  const segments = raw.split(/[/\\]/);
  if (segments.some(seg => seg === "..")) {
    throw new Error(`远端工作目录不允许包含上级跳转（..）：${raw}`);
  }
  const normalized = normalizeRemotePath(raw);
  if (allowedFolders?.length) {
    const permitted = allowedFolders.some(root => remoteWithin(root, normalized));
    if (!permitted) {
      throw new Error(`远端目录「${normalized}」不在该机器允许的目录范围内`);
    }
  }
  return normalized;
}

function herdrAppHome(context?: HerdrPathContext) {
  const env = context?.env ?? process.env;
  const home = context?.homeDir ?? env.HOME ?? homedir();
  return env.HERDR_APP_HOME || join(env.XDG_CONFIG_HOME || join(home, ".config"), "herdr-app");
}

/** The stock new-menu mod persists knownAgents() by machine. The empty key is this machine. */
export function readMenuAgents(machine = "", context?: HerdrPathContext): HerdrProfile[] | undefined {
  let shared: unknown;
  try { shared = JSON.parse(readFileSync(join(herdrAppHome(context), "shared.json"), "utf8")); }
  catch { return undefined; }
  const machines = isRecord(shared) ? shared["new-menu.agents"] : undefined;
  const entries = isRecord(machines) ? machines[machine] : undefined;
  if (!Array.isArray(entries)) return undefined;
  return entries.filter(menuAgent).flatMap(({ key, name, run, installed }) => {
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

function validateProfiles(agents: HerdrAgentProfile[] | undefined, scope: string): { list: HerdrProfile[] | undefined; ids: Set<string> } {
  const configured = agents?.map(agent => ({ ...agent, name: agent.name || agent.id }));
  const ids = new Set<string>();
  for (const agent of configured ?? []) {
    if (!HERDR_AGENT_ID.test(agent.id) || ids.has(agent.id)) throw new Error(`${scope} 智能体 ID 无效或重复：${agent.id}`);
    ids.add(agent.id);
  }
  return { list: configured, ids };
}

export function readHerdrConfig(dataDir: string, context?: HerdrPathContext): HerdrConfig {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(dataDir, "connectors.json"), "utf8")); }
  catch { raw = {}; }
  const entry = isRecord(raw) ? raw.herdr : undefined;
  if (entry !== undefined && !configShape(entry)) throw new Error("connectors.json 的 herdr 设置无效");
  const { list: configured, ids } = validateProfiles(entry?.agents, "herdr");
  if (entry?.defaultAgent !== undefined && !HERDR_AGENT_ID.test(entry.defaultAgent))
    throw new Error(`herdr 默认智能体 ID 无效：${entry.defaultAgent}`);
  let machines: Record<string, HerdrMachineConfig> | undefined;
  if (entry?.machines) {
    machines = {};
    for (const [machineName, cfg] of Object.entries(entry.machines)) {
      if (!HERDR_MACHINE_NAME.test(machineName)) throw new Error(`herdr 远端机器名无效：${machineName}`);
      const { list: machineAgents } = validateProfiles(cfg.agents, `herdr.machines.${machineName}`);
      if (cfg.defaultAgent !== undefined && !HERDR_AGENT_ID.test(cfg.defaultAgent)) {
        throw new Error(`herdr.machines.${machineName} 默认智能体 ID 无效：${cfg.defaultAgent}`);
      }
      const allowedFolders = cfg.allowedFolders?.map(folder => validateRemoteFolder(folder));
      const defaultFolder = cfg.defaultFolder !== undefined ? validateRemoteFolder(cfg.defaultFolder, allowedFolders) : undefined;
      machines[machineName] = {
        ...(cfg.enabled !== undefined ? { enabled: cfg.enabled } : {}),
        ...(cfg.alias?.trim() ? { alias: cfg.alias.trim() } : {}),
        ...(defaultFolder !== undefined ? { defaultFolder } : {}),
        ...(allowedFolders?.length ? { allowedFolders } : {}),
        ...(machineAgents ? { agents: machineAgents } : {}),
        ...(cfg.defaultAgent ? { defaultAgent: cfg.defaultAgent } : {}),
      };
    }
  }
  const menu = readMenuAgents("", context);
  const agents = menu ? [...(configured ?? []), ...menu.filter(agent => !ids.has(agent.id))] : configured ?? DEFAULT_HERDR_AGENTS;
  return {
    agents,
    ...(entry?.defaultAgent ? { defaultAgent: entry.defaultAgent } : {}),
    controlExisting: entry?.controlExisting ?? false,
    hc: entry?.hc ?? "hc",
    app: entry?.app ?? "herdr-app",
    ...(machines ? { machines } : {}),
  };
}

function portableBaseAgents(base: HerdrConfig): HerdrProfile[] {
  const out: HerdrProfile[] = [];
  const seen = new Set<string>();
  const push = (profile: HerdrProfile) => {
    const key = profile.id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...profile, installed: false });
  };
  for (const agent of base.agents) {
    if (!hasPathSeparator(agent.command)) {
      push(agent);
    } else {
      const fallback = DEFAULT_HERDR_AGENTS.find(item => item.id.toLowerCase() === agent.id.toLowerCase());
      if (fallback) push(fallback);
    }
  }
  for (const agent of DEFAULT_HERDR_AGENTS) push(agent);
  return out;
}

/** Build the effective HerdrConfig for a specific remote machine, never probing local PATH. */
export function readHerdrMachineConfig(base: HerdrConfig, machine: string, context?: HerdrPathContext): HerdrConfig {
  const cfg = base.machines?.[machine];
  const configured = cfg?.agents?.map(agent => ({ ...agent, name: agent.name || agent.id, installed: agent.installed ?? true }));
  const ids = new Set((configured ?? []).map(agent => agent.id));
  const menu = readMenuAgents(machine, context);
  const agents: HerdrProfile[] = menu
    ? [...(configured ?? []), ...menu.filter(agent => !ids.has(agent.id))]
    : configured?.length
      ? configured
      : portableBaseAgents(base);
  const defaultAgent = cfg?.defaultAgent
    ?? (base.defaultAgent && agents.some(agent => agent.id.toLowerCase() === base.defaultAgent!.toLowerCase()) ? base.defaultAgent : undefined);
  return {
    agents,
    ...(defaultAgent ? { defaultAgent } : {}),
    controlExisting: base.controlExisting,
    hc: base.hc,
    app: base.app,
  };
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
  const direct = findIn(ownDirs) ?? findIn(commonDirs) ?? findIn(readShell(false));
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

function installed(agent: HerdrProfile, context?: HerdrPathContext, remote = false): boolean {
  if (remote) return agent.installed === true;
  return agent.installed ?? !!findAgentCommand(agent.command, context);
}

export function herdrAgentStatuses(config: HerdrConfig, context?: HerdrPathContext, remote = false): NonNullable<ConnectorStatus["herdr"]>["agents"] {
  return config.agents.map(agent => ({
    id: agent.id, name: agent.name ?? agent.id, models: agent.models ?? [],
    ...(agent.defaultModel ? { defaultModel: agent.defaultModel } : {}),
    installed: installed(agent, context, remote),
  }));
}

export function findHerdrAgent(config: HerdrConfig, id: string) {
  const requested = id.toLowerCase();
  return config.agents.find(agent => agent.id.toLowerCase() === requested)
    ?? config.agents.find(agent => agent.name?.toLowerCase() === requested);
}

function findPortableFallback(fallbackProfiles: readonly HerdrProfile[] | undefined, id: string): HerdrProfile | undefined {
  if (!fallbackProfiles?.length) return undefined;
  const requested = id.toLowerCase();
  const match = fallbackProfiles.find(agent => agent.id.toLowerCase() === requested)
    ?? fallbackProfiles.find(agent => agent.name?.toLowerCase() === requested);
  if (!match || hasPathSeparator(match.command)) return undefined;
  return { ...match, installed: false };
}

/** Validate the selection without gating named dispatches on installation. */
export function resolveHerdrSelection(
  config: HerdrConfig,
  agentId?: string,
  requestedModel?: string,
  tryNamed = false,
  context?: HerdrPathContext,
  remote = false,
  fallbackProfiles?: readonly HerdrProfile[],
) {
  const id = agentId?.trim() || config.defaultAgent;
  const known = id
    ? findHerdrAgent(config, id)
    : config.agents.find(agent => installed(agent, context, remote)) ?? (remote ? config.agents[0] : undefined);
  if (!known && !id) throw new Error(remote ? "远端机器没有可启动的 Herdr 智能体" : "本机没有可启动的 Herdr 智能体");
  if (id && !known) {
    if (!HERDR_AGENT_ID.test(id)) throw new Error(`Herdr 智能体 ID 无效：${id}`);
    if (!tryNamed) throw new Error(`没有名为 ${id} 的 Herdr 智能体，可用：${config.agents.map(agent => agent.id).join("、")}`);
  }
  const portableFallback = !known && id && remote ? findPortableFallback(fallbackProfiles, id) : undefined;
  const profile: HerdrProfile = known ?? portableFallback ?? { id: id!, command: id!, modelFlag: "--model" };
  const name = profile.name ?? profile.id;
  const model = requestedModel?.trim() || profile.defaultModel;
  if (model !== undefined && !MODEL.test(model)) throw new Error(`模型名无效：${model}`);
  if (model && !profile.modelFlag) throw new Error(`${name} 未配置模型参数，不能选择模型`);
  return { profile, name, model, unlisted: !known };
}

export const isAgyProgram = (name: unknown) => typeof name === "string" && /^(?:agy|antigravity)(?:\.exe)?$/i.test(name);

function agySettings(args: string[]) {
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  const index = options.findIndex(arg => /^--?settings(?:=|$)/.test(arg));
  if (index < 0) return undefined;
  const flag = args[index]!;
  const inline = flag.includes("=");
  const valueIndex = inline ? index : index + 1;
  const prefix = inline ? flag.slice(0, flag.indexOf("=") + 1) : "";
  if (options.slice(index + 1).some(arg => /^--?settings(?:=|$)/.test(arg))) return null;
  const value = options[valueIndex]?.slice(prefix.length);
  if (!value?.trimStart().startsWith("{")) return null;
  try {
    const settings: unknown = JSON.parse(value);
    return isRecord(settings) ? { valueIndex, prefix, settings } : null;
  } catch { return null; }
}

export function hasPinnedAgyQueue(argv: unknown): boolean {
  return Array.isArray(argv) && argv.every(arg => typeof arg === "string")
    && agySettings(argv)?.settings.queuedMessages === "queue";
}

/** Reuse inline session settings. A file can live on a remote host and must stay a file argument. */
function launchArgs(profile: HerdrProfile): string[] {
  const args = [...(profile.args ?? [])];
  if (!isAgyProgram(profile.command.split(/[\\/]/).at(-1))) return args;
  const existing = agySettings(args);
  if (existing === undefined) return ["--settings", '{"queuedMessages":"queue"}', ...args];
  if (existing) args[existing.valueIndex] = existing.prefix + JSON.stringify({ ...existing.settings, queuedMessages: "queue" });
  return args;
}

export function resolveLaunch(
  config: HerdrConfig,
  agentId?: string,
  requestedModel?: string,
  tryNamed = false,
  context?: HerdrPathContext,
  remote = false,
  fallbackProfiles?: readonly HerdrProfile[],
) {
  const launch = resolveHerdrSelection(config, agentId, requestedModel, tryNamed, context, remote, fallbackProfiles);
  const { profile, model } = launch;
  if (remote) {
    // Never resolve remote commands against the local PATH: let the remote host's login shell / PATH resolve them.
    const argv: [string, ...string[]] = [profile.command, ...launchArgs(profile), ...(model && profile.modelFlag ? [profile.modelFlag, model] : [])];
    return { ...launch, argv };
  }
  const command = profile.installed ? profile.command : findAgentCommand(profile.command, context);
  if (!command && !tryNamed)
    throw new Error(`本机未安装 ${launch.name}（在 DeepBot 和终端的 PATH 里都找不到 ${profile.command}）`);
  const argv: [string, ...string[]] = [command ?? profile.command, ...launchArgs(profile), ...(model && profile.modelFlag ? [profile.modelFlag, model] : [])];
  return { ...launch, argv };
}
