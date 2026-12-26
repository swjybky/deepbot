import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import type { ConnectorStatus, HerdrAgentModelEntry, HerdrAgentProfile } from "../protocol.ts";
import { arrayOf, boolean, isRecord, recordOf, shape, string } from "../wire-values.ts";
import { interactiveShellPath } from "./support.ts";

export type HerdrProfile = HerdrAgentProfile & {
  installed?: boolean;
  /** Runtime-discovered default model from bridge `/api/herdr/models` (display only; does not force `--model`). */
  discoveredDefaultModel?: string;
  /** Runtime-discovered default effort from bridge `/api/herdr/models` (display only; does not force effort flags). */
  discoveredDefaultEffort?: string;
};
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

export type HerdrDiscoveredAgentCatalog = {
  models: HerdrAgentModelEntry[];
  efforts: string[];
  defaultModel?: string;
  defaultEffort?: string;
  supportsModel?: boolean;
  supportsThinkingLevel?: boolean;
};

const EFFORT_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
const AGY_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

export function orderHerdrEfforts(levels: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of levels) {
    const lv = raw.trim().toLowerCase();
    if (!lv || seen.has(lv)) continue;
    seen.add(lv);
    unique.push(lv);
  }
  const rank = (lv: string) => {
    const idx = EFFORT_ORDER.indexOf(lv as typeof EFFORT_ORDER[number]);
    return idx < 0 ? EFFORT_ORDER.length : idx;
  };
  return unique
    .map((lv, idx) => ({ lv, idx }))
    .sort((a, b) => rank(a.lv) - rank(b.lv) || a.idx - b.idx)
    .map((item) => item.lv);
}

export function canonicalHerdrAgentKey(agent: string | undefined): string {
  const key = (agent ?? "").trim().toLowerCase();
  if (key === "antigravity" || key === "antigravity-cli") return "agy";
  if (key === "claude-code") return "claude";
  return key;
}

/** Compatibility defaults for Core-only setups and Herdr apps that have yet to publish their launch menu. */
export const DEFAULT_HERDR_AGENTS: HerdrAgentProfile[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    modelFlag: "--model",
    models: ["opus", "sonnet", "haiku", "fable", "opusplan", "opus[1m]", "sonnet[1m]"],
    effortArgs: ["--effort", "{effort}"],
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    args: ["--no-daemon", "-c", "check_for_update_on_startup=false"],
    modelFlag: "--model",
    effortArgs: ["-c", "model_reasoning_effort={effort}"],
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "pi",
    name: "pi",
    command: "pi",
    modelFlag: "--model",
    effortArgs: ["--thinking", "{effort}"],
    efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "omp",
    name: "OMP",
    command: "omp",
    modelFlag: "--model",
    effortArgs: ["--thinking", "{effort}"],
    efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "agy",
    name: "Antigravity",
    command: "agy",
    modelFlag: "--model",
    effortArgs: ["--effort", "{effort}"],
    efforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "grok",
    name: "Grok Build",
    command: "grok",
    modelFlag: "--model",
    effortArgs: ["--reasoning-effort", "{effort}"],
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
  },
];

const BUILTIN_BY_KEY = new Map(DEFAULT_HERDR_AGENTS.map((entry) => [entry.id, entry]));

function builtinProfileFor(profile: Pick<HerdrAgentProfile, "id" | "command">): HerdrAgentProfile | undefined {
  const byId = BUILTIN_BY_KEY.get(canonicalHerdrAgentKey(profile.id));
  if (byId) return byId;
  const cmdBase = basename(profile.command.trim()).replace(/\.(js|mjs|cjs|exe)$/i, "");
  return BUILTIN_BY_KEY.get(canonicalHerdrAgentKey(cmdBase));
}

const strings = arrayOf(string);
const modelEntryShape = shape({ id: string }, { label: string, efforts: strings, defaultEffort: string });
const profileShape = shape(
  { id: string, command: string },
  {
    name: string,
    args: strings,
    modelFlag: string,
    models: strings,
    defaultModel: string,
    effortFlag: string,
    effortArgs: strings,
    efforts: strings,
    defaultEffort: string,
    modelCatalog: arrayOf(modelEntryShape),
  },
);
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
const THINKING_LEVEL = /^[A-Za-z0-9_-]{1,24}$/;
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
    const defaults = BUILTIN_BY_KEY.get(canonicalHerdrAgentKey(key));
    const modelFlag = defaults ? defaults.modelFlag : "--model";
    return [{
      id: key,
      name,
      command,
      args,
      ...(modelFlag ? { modelFlag } : {}),
      models: defaults?.models ? [...defaults.models] : [],
      ...(defaults?.effortArgs ? { effortArgs: [...defaults.effortArgs] } : {}),
      ...(defaults?.efforts ? { efforts: [...defaults.efforts] } : {}),
      installed,
    }];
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

export function splitAgyModelEffort(raw: string): { base: string; effort?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { base: "" };
  const paren = /^(.*\S)\s*\(([A-Za-z]+)\)$/.exec(trimmed);
  if (paren && AGY_EFFORTS.has(paren[2]!.toLowerCase())) {
    return { base: paren[1]!.trim(), effort: paren[2]!.toLowerCase() };
  }
  if (!/\s/.test(trimmed)) {
    const suffix = /^(.+)-([a-z]+)$/i.exec(trimmed);
    if (suffix && AGY_EFFORTS.has(suffix[2]!.toLowerCase())) {
      return { base: suffix[1]!, effort: suffix[2]!.toLowerCase() };
    }
  }
  return { base: trimmed };
}

/**
 * Normalizes raw `/api/herdr/models` entries into per-model catalog records.
 * For Antigravity (`agy`), collapses flat effort variants like `gemini-4-neon-high` /
 * `gemini-4-neon-medium` into one base model (`gemini-4-neon`) with its exact supported `efforts`,
 * while marking standalone models without effort variants (e.g. `gemini-pro-orchestrator-neon`)
 * with `efforts: []` (matching `agy`'s `--effort is not supported` check).
 */
export function normalizeHerdrAgentModelCatalog(
  agentId: string,
  rawModels: readonly HerdrAgentModelEntry[],
): HerdrAgentModelEntry[] {
  const key = canonicalHerdrAgentKey(agentId);
  if (key !== "agy") {
    const seen = new Set<string>();
    const out: HerdrAgentModelEntry[] = [];
    for (const item of rawModels) {
      const id = item.id.trim();
      if (!id || seen.has(id.toLowerCase())) continue;
      seen.add(id.toLowerCase());
      const efforts = item.efforts !== undefined ? orderHerdrEfforts(item.efforts) : undefined;
      const defaultEffort = item.defaultEffort?.trim().toLowerCase() || undefined;
      out.push({
        id,
        ...(item.label?.trim() && item.label.trim() !== id ? { label: item.label.trim() } : {}),
        ...(efforts !== undefined ? { efforts } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
      });
    }
    return out;
  }

  const order: string[] = [];
  const grouped = new Map<string, { id: string; label?: string; efforts: string[]; defaultEffort?: string; explicitEfforts?: string[] }>();

  for (const item of rawModels) {
    const id = item.id.trim();
    if (!id) continue;
    const idSplit = splitAgyModelEffort(id);
    const labelSplit = item.label ? splitAgyModelEffort(item.label) : undefined;

    // Already grouped entry (has explicit `efforts` array and no embedded suffix in id).
    if (!idSplit.effort && item.efforts !== undefined) {
      const groupKey = id.toLowerCase();
      let entry = grouped.get(groupKey);
      if (!entry) {
        entry = { id, efforts: [] };
        grouped.set(groupKey, entry);
        order.push(groupKey);
      }
      if (item.label?.trim() && item.label.trim() !== id && !entry.label) {
        entry.label = item.label.trim();
      }
      entry.explicitEfforts = orderHerdrEfforts([...(entry.explicitEfforts ?? []), ...item.efforts]);
      if (item.defaultEffort?.trim() && !entry.defaultEffort) {
        entry.defaultEffort = item.defaultEffort.trim().toLowerCase();
      }
      continue;
    }

    const baseId = idSplit.effort ? idSplit.base : id;
    const groupKey = baseId.toLowerCase();
    let entry = grouped.get(groupKey);
    if (!entry) {
      entry = { id: baseId, efforts: [] };
      grouped.set(groupKey, entry);
      order.push(groupKey);
    }
    const cleanLabel = labelSplit?.base?.trim() || item.label?.trim();
    if (cleanLabel && cleanLabel !== baseId && !entry.label) {
      entry.label = cleanLabel;
    }
    const effort = idSplit.effort || labelSplit?.effort;
    if (effort) {
      entry.efforts.push(effort);
      if (!entry.defaultEffort) entry.defaultEffort = effort;
    }
  }

  return order.map((groupKey) => {
    const entry = grouped.get(groupKey)!;
    const efforts = entry.explicitEfforts !== undefined
      ? entry.explicitEfforts
      : orderHerdrEfforts(entry.efforts);
    return {
      id: entry.id,
      ...(entry.label ? { label: entry.label } : {}),
      efforts,
      ...(entry.defaultEffort && efforts.includes(entry.defaultEffort) ? { defaultEffort: entry.defaultEffort } : {}),
    };
  });
}

function normalizeDefaultForAgy(
  rawModel: string | undefined,
  rawEffort: string | undefined,
  catalog: readonly HerdrAgentModelEntry[],
): { defaultModel?: string; defaultEffort?: string } {
  const model = rawModel?.trim() || undefined;
  let effort = rawEffort?.trim().toLowerCase() || undefined;
  if (!model) return { ...(effort ? { defaultEffort: effort } : {}) };
  const split = splitAgyModelEffort(model);
  const direct = catalog.find((entry) => entry.id.toLowerCase() === model.toLowerCase());
  if (direct) {
    return {
      defaultModel: direct.id,
      ...(effort && (!direct.efforts || direct.efforts.includes(effort)) ? { defaultEffort: effort } : {}),
    };
  }
  const baseHit = catalog.find((entry) => entry.id.toLowerCase() === split.base.toLowerCase());
  if (baseHit) {
    effort = effort || split.effort;
    return {
      defaultModel: baseHit.id,
      ...(effort && (!baseHit.efforts || baseHit.efforts.includes(effort)) ? { defaultEffort: effort } : {}),
    };
  }
  return {
    defaultModel: model,
    ...(effort || split.effort ? { defaultEffort: effort || split.effort } : {}),
  };
}

/** Merge live discovered agent catalogs (from herdr-bridge `/api/herdr/models`) into a HerdrConfig without mutating it. */
export function mergeHerdrDiscoveredCatalogs(
  config: HerdrConfig,
  catalogs: ReadonlyMap<string, HerdrDiscoveredAgentCatalog>,
): HerdrConfig {
  if (!catalogs.size) return config;
  const agents = config.agents.map((profile): HerdrProfile => {
    const key = canonicalHerdrAgentKey(profile.id);
    const builtin = builtinProfileFor(profile);
    const catalog = catalogs.get(key) ?? (builtin ? catalogs.get(builtin.id) : undefined);
    if (!catalog) return profile;

    const normalizedCatalog = normalizeHerdrAgentModelCatalog(key, catalog.models);
    const discoveredIds = normalizedCatalog.map((m) => m.id);
    const existingIds = (profile.models ?? []).map((id) => id.trim()).filter(Boolean);
    const builtinDefaultIds = builtin?.models ?? [];
    const usesOnlyBuiltinDefaults =
      existingIds.length === 0 ||
      (existingIds.length === builtinDefaultIds.length && existingIds.every((id, i) => id === builtinDefaultIds[i]));

    const mergedModels = discoveredIds.length
      ? usesOnlyBuiltinDefaults
        ? discoveredIds
        : [...existingIds, ...discoveredIds.filter((id) => !existingIds.some((e) => e.toLowerCase() === id.toLowerCase()))]
      : existingIds;

    let mergedEfforts = profile.efforts?.length ? [...profile.efforts] : [];
    if (catalog.efforts.length) {
      mergedEfforts = orderHerdrEfforts(catalog.efforts);
    } else if (!mergedEfforts.length && builtin?.efforts?.length) {
      mergedEfforts = [...builtin.efforts];
    }

    let discoveredDefaultModel: string | undefined;
    let discoveredDefaultEffort: string | undefined;
    if (key === "agy") {
      const normalized = normalizeDefaultForAgy(catalog.defaultModel, catalog.defaultEffort, normalizedCatalog);
      discoveredDefaultModel = normalized.defaultModel;
      discoveredDefaultEffort = normalized.defaultEffort;
    } else {
      discoveredDefaultModel = catalog.defaultModel;
      discoveredDefaultEffort = catalog.defaultEffort;
    }

    const supportsModel = catalog.supportsModel ?? Boolean(profile.modelFlag);
    const supportsThinkingLevel = catalog.supportsThinkingLevel ?? Boolean(profile.effortArgs?.length || profile.effortFlag || builtin?.effortArgs?.length);

    return {
      ...profile,
      ...(supportsModel && !profile.modelFlag && builtin?.modelFlag ? { modelFlag: builtin.modelFlag } : {}),
      ...(supportsThinkingLevel && !profile.effortArgs?.length && !profile.effortFlag && builtin?.effortArgs?.length
        ? { effortArgs: [...builtin.effortArgs] }
        : {}),
      models: mergedModels,
      ...(normalizedCatalog.length ? { modelCatalog: normalizedCatalog } : {}),
      ...(mergedEfforts.length ? { efforts: mergedEfforts } : {}),
      ...(discoveredDefaultModel ? { discoveredDefaultModel } : {}),
      ...(discoveredDefaultEffort ? { discoveredDefaultEffort } : {}),
    };
  });
  return { ...config, agents };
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

function effectiveEffortTemplate(profile: HerdrProfile): string[] | undefined {
  if (profile.effortArgs?.length) return profile.effortArgs;
  if (profile.effortFlag?.trim()) return [profile.effortFlag.trim(), "{effort}"];
  const builtin = builtinProfileFor(profile);
  if (builtin?.effortArgs?.length) return builtin.effortArgs;
  return undefined;
}

function effectiveEfforts(profile: HerdrProfile): string[] {
  if (profile.efforts?.length) return orderHerdrEfforts(profile.efforts);
  const builtin = builtinProfileFor(profile);
  if (builtin?.efforts?.length) return orderHerdrEfforts(builtin.efforts);
  return [];
}

export function herdrAgentStatuses(config: HerdrConfig, context?: HerdrPathContext, remote = false): NonNullable<ConnectorStatus["herdr"]>["agents"] {
  return config.agents.map(agent => {
    const efforts = effectiveEfforts(agent);
    const supportsModel = Boolean(agent.modelFlag);
    const supportsThinkingLevel = Boolean(effectiveEffortTemplate(agent));
    const displayDefaultModel = agent.defaultModel ?? agent.discoveredDefaultModel;
    const displayDefaultEffort = agent.defaultEffort ?? agent.discoveredDefaultEffort;
    return {
      id: agent.id,
      name: agent.name ?? agent.id,
      models: agent.models ?? [],
      ...(displayDefaultModel ? { defaultModel: displayDefaultModel } : {}),
      ...(supportsThinkingLevel && efforts.length ? { efforts } : {}),
      ...(supportsThinkingLevel && displayDefaultEffort ? { defaultEffort: displayDefaultEffort } : {}),
      ...(agent.modelCatalog?.length ? { modelCatalog: agent.modelCatalog } : {}),
      supportsModel,
      supportsThinkingLevel,
      installed: installed(agent, context, remote),
    };
  });
}

export function findHerdrAgent(config: HerdrConfig, id: string, remote = false) {
  const requested = id.trim().toLowerCase();
  const canonical = canonicalHerdrAgentKey(requested);
  const exact = config.agents.find(agent => agent.id.toLowerCase() === requested);
  if (exact) return exact;
  // On remote machines, avoid remapping an explicit unlisted command name (e.g. `antigravity`)
  // onto an unconfirmed portable fallback placeholder (`installed: false`).
  const aliasCandidates = remote ? config.agents.filter(agent => agent.installed === true) : config.agents;
  return aliasCandidates.find(agent => canonicalHerdrAgentKey(agent.id) === canonical)
    ?? aliasCandidates.find(agent => agent.name?.toLowerCase() === requested);
}

function findPortableFallback(fallbackProfiles: readonly HerdrProfile[] | undefined, id: string): HerdrProfile | undefined {
  if (!fallbackProfiles?.length) return undefined;
  const requested = id.trim().toLowerCase();
  const canonical = canonicalHerdrAgentKey(requested);
  const match = fallbackProfiles.find(agent => agent.id.toLowerCase() === requested)
    ?? fallbackProfiles.find(agent => canonicalHerdrAgentKey(agent.id) === canonical)
    ?? fallbackProfiles.find(agent => agent.name?.toLowerCase() === requested);
  if (!match || hasPathSeparator(match.command)) return undefined;
  return { ...match, installed: false };
}

function looseModelKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function matchCatalogModel(
  catalog: readonly HerdrAgentModelEntry[] | undefined,
  rawModel: string,
  agentKey: string,
): HerdrAgentModelEntry | undefined {
  if (!catalog?.length) return undefined;
  const trimmed = rawModel.trim();
  const lower = trimmed.toLowerCase();
  const exact = catalog.find((m) => m.id.toLowerCase() === lower)
    ?? catalog.find((m) => m.label?.toLowerCase() === lower);
  if (exact) return exact;
  if (agentKey === "agy") {
    const loose = looseModelKey(trimmed);
    const looseWithoutDigits = loose.replace(/^gemini\d+/, "gemini");
    return catalog.find((m) => {
      const idLoose = looseModelKey(m.id);
      const labelLoose = m.label ? looseModelKey(m.label) : "";
      return idLoose === loose
        || labelLoose === loose
        || idLoose.replace(/^gemini\d+/, "gemini") === looseWithoutDigits
        || (labelLoose !== "" && labelLoose.replace(/^gemini\d+/, "gemini") === looseWithoutDigits);
    });
  }
  return undefined;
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
  requestedThinkingLevel?: string,
) {
  const id = agentId?.trim() || config.defaultAgent;
  const known = id
    ? findHerdrAgent(config, id, remote)
    : config.agents.find(agent => installed(agent, context, remote)) ?? (remote ? config.agents[0] : undefined);
  if (!known && !id) throw new Error(remote ? "远端机器没有可启动的 Herdr 智能体" : "本机没有可启动的 Herdr 智能体");
  if (id && !known) {
    if (!HERDR_AGENT_ID.test(id)) throw new Error(`Herdr 智能体 ID 无效：${id}`);
    if (!tryNamed) throw new Error(`没有名为 ${id} 的 Herdr 智能体，可用：${config.agents.map(agent => agent.id).join("、")}`);
  }
  const portableFallback = !known && id && remote ? findPortableFallback(fallbackProfiles, id) : undefined;
  const builtinFallback = !known && id ? BUILTIN_BY_KEY.get(canonicalHerdrAgentKey(id)) : undefined;
  const profile: HerdrProfile = known
    ?? portableFallback
    ?? (builtinFallback
      ? {
          ...builtinFallback,
          id: id!,
          command: remote && id!.toLowerCase() !== builtinFallback.id ? id! : builtinFallback.command,
          installed: false,
        }
      : { id: id!, command: id!, modelFlag: "--model" });
  const name = profile.name ?? profile.id;
  const agentKey = canonicalHerdrAgentKey(profile.id);
  const isOpenCode = agentKey === "opencode" || canonicalHerdrAgentKey(basename(profile.command)) === "opencode";
  const effortTemplate = effectiveEffortTemplate(profile);
  const agentEfforts = effectiveEfforts(profile);

  const rawRequestedModel = requestedModel?.trim() || undefined;
  const rawRequestedThinking = requestedThinkingLevel?.trim() || undefined;

  if (rawRequestedModel && !profile.modelFlag) {
    throw new Error(
      isOpenCode
        ? `${name} 在 Herdr 交互终端中不支持通过启动参数指定模型，请改用 OpenCode Dev 执行器或留空使用默认`
        : `${name} 未配置模型参数，不能选择模型`,
    );
  }
  if (rawRequestedThinking && !effortTemplate) {
    throw new Error(
      isOpenCode
        ? `${name} 在 Herdr 交互终端中不支持通过启动参数指定思考等级，请改用 OpenCode Dev 执行器或留空使用默认`
        : `${name} 未配置思考等级参数，不能选择思考等级`,
    );
  }

  let thinkingLevel: string | undefined;
  if (rawRequestedThinking !== undefined) {
    if (!THINKING_LEVEL.test(rawRequestedThinking)) {
      throw new Error(`思考等级无效：${rawRequestedThinking}`);
    }
    thinkingLevel = rawRequestedThinking.toLowerCase();
  }

  let model = rawRequestedModel || profile.defaultModel;
  let matchedEntry: HerdrAgentModelEntry | undefined;

  if (model !== undefined) {
    if (agentKey === "agy") {
      const split = splitAgyModelEffort(model);
      const directHit = matchCatalogModel(profile.modelCatalog, model, agentKey);
      if (directHit) {
        matchedEntry = directHit;
        model = directHit.id;
      } else if (split.effort) {
        if (thinkingLevel && thinkingLevel !== split.effort) {
          throw new Error(
            `${name} 模型「${model}」已包含思考等级 ${split.effort}，与指定的思考等级 ${thinkingLevel} 冲突`,
          );
        }
        const baseHit = matchCatalogModel(profile.modelCatalog, split.base, agentKey);
        if (baseHit) {
          matchedEntry = baseHit;
          model = baseHit.id;
          thinkingLevel = thinkingLevel ?? split.effort;
        } else if (rawRequestedThinking && !/\s/.test(split.base)) {
          model = split.base;
          thinkingLevel = split.effort;
        }
      } else {
        const looseHit = matchCatalogModel(profile.modelCatalog, split.base, agentKey);
        if (looseHit) {
          matchedEntry = looseHit;
          model = looseHit.id;
        }
      }
    } else {
      const hit = matchCatalogModel(profile.modelCatalog, model, agentKey);
      if (hit) {
        matchedEntry = hit;
        model = hit.id;
      }
    }

    if (!MODEL.test(model)) {
      const available = profile.modelCatalog?.length
        ? `，可用：${profile.modelCatalog.slice(0, 8).map((m) => m.label ? `${m.id}（${m.label}）` : m.id).join("、")}`
        : "";
      throw new Error(`模型名无效：${model}${available}`);
    }
    if (!profile.modelFlag) throw new Error(`${name} 未配置模型参数，不能选择模型`);
  }

  // Only enforce thinking-level validation when explicitly requested or inferred from an agy variant.
  if (thinkingLevel !== undefined) {
    if (!effortTemplate) {
      throw new Error(`${name} 未配置思考等级参数，不能选择思考等级`);
    }
    if (matchedEntry?.efforts !== undefined) {
      if (matchedEntry.efforts.length === 0) {
        throw new Error(`${name} 的模型「${matchedEntry.label ?? matchedEntry.id}」不支持指定思考等级`);
      }
      if (!matchedEntry.efforts.includes(thinkingLevel)) {
        throw new Error(
          `${name} 的模型「${matchedEntry.label ?? matchedEntry.id}」不支持思考等级「${thinkingLevel}」，可选：${matchedEntry.efforts.join("、")}`,
        );
      }
    } else if (agentEfforts.length > 0 && !agentEfforts.includes(thinkingLevel)) {
      throw new Error(`${name} 不支持思考等级「${thinkingLevel}」，可选：${agentEfforts.join("、")}`);
    }
  }

  return { profile, name, model, thinkingLevel, unlisted: !known };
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

function hasEffortArg(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (
      a === "--effort" ||
      a.startsWith("--effort=") ||
      a === "--thinking" ||
      a.startsWith("--thinking=") ||
      a === "--reasoning-effort" ||
      a.startsWith("--reasoning-effort=") ||
      a.startsWith("model_reasoning_effort=")
    ) {
      return true;
    }
    if (a === "-c" && i + 1 < args.length && args[i + 1]!.startsWith("model_reasoning_effort=")) {
      return true;
    }
  }
  return false;
}

function buildEffortCliArgs(profile: HerdrProfile, baseArgs: readonly string[], model: string | undefined, thinkingLevel: string | undefined): string[] {
  if (!thinkingLevel || hasEffortArg(baseArgs)) return [];
  if (canonicalHerdrAgentKey(profile.id) === "agy" && model && splitAgyModelEffort(model).effort === thinkingLevel) {
    return [];
  }
  const template = effectiveEffortTemplate(profile);
  if (!template?.length) return [];
  return template.map((part) => part.replaceAll("{effort}", thinkingLevel));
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
  requestedThinkingLevel?: string,
) {
  const launch = resolveHerdrSelection(
    config,
    agentId,
    requestedModel,
    tryNamed,
    context,
    remote,
    fallbackProfiles,
    requestedThinkingLevel,
  );
  const { profile, model, thinkingLevel } = launch;
  const baseArgs = launchArgs(profile);
  const modelArgs = model && profile.modelFlag ? [profile.modelFlag, model] : [];
  const effortArgs = buildEffortCliArgs(profile, baseArgs, model, thinkingLevel);
  if (remote) {
    // Never resolve remote commands against the local PATH: let the remote host's login shell / PATH resolve them.
    const argv: [string, ...string[]] = [profile.command, ...baseArgs, ...modelArgs, ...effortArgs];
    return { ...launch, argv };
  }
  const command = profile.installed ? profile.command : findAgentCommand(profile.command, context);
  if (!command && !tryNamed)
    throw new Error(`本机未安装 ${launch.name}（在 DeepBot 和终端的 PATH 里都找不到 ${profile.command}）`);
  const argv: [string, ...string[]] = [command ?? profile.command, ...baseArgs, ...modelArgs, ...effortArgs];
  return { ...launch, argv };
}
