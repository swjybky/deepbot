import type { LocalAgentId, LocalAgentStatus } from "../protocol.ts";
import { findAgentCommand } from "../connectors/herdr-agents.ts";
import { errorMessage } from "../wire-values.ts";
import { readJson, writePrivateJson } from "./private-json.ts";
import { listAgyModels, resolveAgyCommand, splitAcpModelSelection, testAgyConnection } from "./agy-cli.ts";
import { AgyAcpSession } from "./agy-acp-session.ts";
import { localAgentAdapterName, resolveLocalAgentTransport } from "./local-agent-cli.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type LocalAgentSpec = {
  id: LocalAgentId;
  name: string;
  command: string;
  description: string;
  supported: true;
  detect: (env: NodeJS.ProcessEnv, dataDir: string | undefined) => string | undefined;
};

const SPECS: readonly LocalAgentSpec[] = [
  {
    id: "antigravity",
    name: "反重力",
    command: "agy",
    description: "本机反重力 CLI 订阅智能体，原生支持文件、图片与工具执行",
    supported: true,
    detect: (env) => {
      try {
        return resolveAgyCommand(env);
      } catch {
        return undefined;
      }
    },
  },
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    description: "本机 Claude Code CLI 订阅智能体，复用本机登录",
    supported: true,
    detect: (env, dataDir) => resolveLocalAgentTransport("claude", env, dataDir)?.command,
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    description: "本机 Codex CLI 订阅智能体，复用本机登录",
    supported: true,
    detect: (env, dataDir) => resolveLocalAgentTransport("codex", env, dataDir)?.command,
  },
];

/** Legacy v1 format persisted only model catalogs; migrated to v2 on the next detection. */
type StoredCatalogEntry = { models: string[]; modelsUpdatedAt: number };
type StoredCatalogsV1 = { version: 1; catalogs: Partial<Record<LocalAgentId, StoredCatalogEntry>> };

/** Full persisted local-agent detection snapshot (v2), trusted across restarts until manual refresh. */
type StoredLocalAgentEntry = {
  installed: boolean;
  commandPath?: string;
  models: string[];
  reason?: string;
  modelsUpdatedAt?: number;
  catalogDegraded?: boolean;
};
type StoredLocalAgentsV2 = {
  version: 2;
  detectedAt: number;
  agents: Partial<Record<LocalAgentId, StoredLocalAgentEntry>>;
};

type LoadedLocalAgentCache =
  | { version: 2; detectedAt: number; agents: Partial<Record<LocalAgentId, StoredLocalAgentEntry>> }
  | { version: 1; catalogs: Partial<Record<LocalAgentId, StoredCatalogEntry>> };

function cleanModelIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function readStoredCache(path: string | undefined): LoadedLocalAgentCache | undefined {
  if (!path) return undefined;
  try {
    const raw = readJson(path) as Partial<StoredLocalAgentsV2> | Partial<StoredCatalogsV1> | null;
    if (!raw || typeof raw !== "object") return undefined;
    if (raw.version === 2 && "agents" in raw && raw.agents && typeof raw.agents === "object") {
      const agents: Partial<Record<LocalAgentId, StoredLocalAgentEntry>> = {};
      let count = 0;
      for (const spec of SPECS) {
        const entry = raw.agents[spec.id];
        if (!entry || typeof entry !== "object" || typeof entry.installed !== "boolean") continue;
        const cleanedModels = cleanModelIds(entry.models);
        const installed = entry.installed;
        const models = installed ? (cleanedModels.length > 0 ? cleanedModels : ["default"]) : [];
        const commandPath = installed && typeof entry.commandPath === "string" && entry.commandPath.trim()
          ? entry.commandPath.trim()
          : undefined;
        const reason = typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim() : undefined;
        const modelsUpdatedAt = installed && typeof entry.modelsUpdatedAt === "number" && Number.isFinite(entry.modelsUpdatedAt)
          ? entry.modelsUpdatedAt
          : undefined;
        const catalogDegraded = installed && typeof entry.catalogDegraded === "boolean"
          ? entry.catalogDegraded
          : undefined;
        agents[spec.id] = {
          installed,
          ...(commandPath ? { commandPath } : {}),
          models,
          ...(reason ? { reason } : {}),
          ...(modelsUpdatedAt !== undefined ? { modelsUpdatedAt } : {}),
          ...(catalogDegraded !== undefined ? { catalogDegraded } : {}),
        };
        count += 1;
      }
      if (count > 0) {
        const detectedAt = typeof raw.detectedAt === "number" && Number.isFinite(raw.detectedAt) ? raw.detectedAt : Date.now();
        return { version: 2, detectedAt, agents };
      }
      return undefined;
    }
    if (raw.version === 1 && "catalogs" in raw && raw.catalogs && typeof raw.catalogs === "object") {
      const catalogs: Partial<Record<LocalAgentId, StoredCatalogEntry>> = {};
      for (const spec of SPECS) {
        const entry = raw.catalogs[spec.id];
        if (!entry || !Array.isArray(entry.models) || typeof entry.modelsUpdatedAt !== "number") continue;
        const models = cleanModelIds(entry.models);
        if (models.some(id => id !== "default")) catalogs[spec.id] = { models, modelsUpdatedAt: entry.modelsUpdatedAt };
      }
      return { version: 1, catalogs };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Counts concrete models for status messages: deduplicates bracketed effort combos to base models, while keeping Antigravity counts unchanged. */
function countDisplayModels(concrete: readonly string[]): number {
  if (!concrete.some((id) => id.includes("["))) return concrete.length;
  const families = new Set<string>();
  for (const id of concrete) {
    const { baseModel } = splitAcpModelSelection(id);
    if (baseModel && baseModel !== "default") families.add(baseModel);
  }
  return families.size || concrete.length;
}

function statusFromStoredEntry(spec: LocalAgentSpec, entry: StoredLocalAgentEntry | undefined): LocalAgentStatus {
  if (!entry) {
    return {
      id: spec.id,
      name: spec.name,
      command: spec.command,
      description: spec.description,
      supported: true,
      installed: false,
      models: [],
      reason: "尚未检测，请点击「刷新检测」",
    };
  }
  return {
    id: spec.id,
    name: spec.name,
    command: spec.command,
    description: spec.description,
    supported: true,
    installed: entry.installed,
    ...(entry.installed && entry.commandPath ? { commandPath: entry.commandPath } : {}),
    models: entry.installed ? (entry.models.length ? [...entry.models] : ["default"]) : [],
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.installed && entry.modelsUpdatedAt !== undefined ? { modelsUpdatedAt: entry.modelsUpdatedAt } : {}),
    ...(entry.installed && entry.catalogDegraded !== undefined ? { catalogDegraded: entry.catalogDegraded } : {}),
  };
}

/**
 * Local CLI agent detection & model catalog registry backed by a persistent cache.
 * Trust-cache policy: restarts restore the full cached snapshot without rescanning;
 * detection runs only on first launch (no v2 cache) or explicit user refresh.
 */
export class LocalAgentRegistry {
  private readonly cache = new Map<LocalAgentId, LocalAgentStatus>();
  private readonly envProvider: () => NodeJS.ProcessEnv;
  private readonly catalogPath: string | undefined;
  private readonly dataDir: string | undefined;
  private readonly legacyCatalogs: Partial<Record<LocalAgentId, StoredCatalogEntry>> = {};
  private persistedCache = false;
  private detectedAt: number | undefined;

  constructor(envProvider: () => NodeJS.ProcessEnv, catalogPath?: string, dataDir?: string) {
    this.envProvider = envProvider;
    this.catalogPath = catalogPath;
    this.dataDir = dataDir;
    const loaded = readStoredCache(catalogPath);
    if (loaded?.version === 2) {
      this.persistedCache = true;
      this.detectedAt = loaded.detectedAt;
      for (const spec of SPECS) {
        this.cache.set(spec.id, statusFromStoredEntry(spec, loaded.agents[spec.id]));
      }
    } else if (loaded?.version === 1) {
      Object.assign(this.legacyCatalogs, loaded.catalogs);
    }
  }

  /** Whether a full v2 detection cache was loaded from disk (no startup rescan needed). */
  hasPersistedCache(): boolean {
    return this.persistedCache;
  }

  private persistCache() {
    if (!this.catalogPath) return;
    const agents: Partial<Record<LocalAgentId, StoredLocalAgentEntry>> = {};
    for (const spec of SPECS) {
      const current = this.cache.get(spec.id);
      if (!current) continue;
      agents[spec.id] = {
        installed: current.installed,
        ...(current.installed && current.commandPath ? { commandPath: current.commandPath } : {}),
        models: current.installed ? (current.models.length ? [...current.models] : ["default"]) : [],
        ...(current.reason ? { reason: current.reason } : {}),
        ...(current.installed && current.modelsUpdatedAt !== undefined ? { modelsUpdatedAt: current.modelsUpdatedAt } : {}),
        ...(current.installed && current.catalogDegraded !== undefined ? { catalogDegraded: current.catalogDegraded } : {}),
      };
    }
    const payload: StoredLocalAgentsV2 = {
      version: 2,
      detectedAt: this.detectedAt ?? Date.now(),
      agents,
    };
    try {
      writePrivateJson(this.catalogPath, payload);
      this.persistedCache = true;
    } catch {
      // Keep in-memory cache intact; the next manual refresh will retry persisting.
    }
  }

  private detectSpec(spec: LocalAgentSpec, env: NodeJS.ProcessEnv): LocalAgentStatus {
    const prev: Partial<LocalAgentStatus> | undefined = this.cache.get(spec.id) ?? this.legacyCatalogs[spec.id];
    const commandPath = spec.detect(env, this.dataDir);
    const installed = Boolean(commandPath);
    const models = installed && spec.supported
      ? (prev?.models?.length ? [...prev.models] : ["default"])
      : [];
    const baseInstalled = spec.id === "antigravity" ? installed : Boolean(findAgentCommand(spec.command, { env }));
    const reason = !installed
      ? baseInstalled
        ? `已检测到 ${spec.name} CLI，但缺少 ${localAgentAdapterName(spec.id)} ACP 适配器`
        : `未在本机检测到 ${spec.command}`
      : prev?.catalogDegraded
        ? prev.reason
        : undefined;
    const status: LocalAgentStatus = {
      id: spec.id,
      name: spec.name,
      command: spec.command,
      description: spec.description,
      supported: true,
      installed,
      ...(commandPath ? { commandPath } : {}),
      models,
      ...(reason ? { reason } : {}),
      ...(installed && spec.supported && prev?.modelsUpdatedAt !== undefined
        ? { modelsUpdatedAt: prev.modelsUpdatedAt }
        : {}),
      ...(installed && spec.supported && prev?.catalogDegraded !== undefined
        ? { catalogDegraded: prev.catalogDegraded }
        : {}),
      ...(installed && spec.supported && prev?.unavailableModels?.length
        ? { unavailableModels: [...prev.unavailableModels] }
        : {}),
    };
    this.cache.set(spec.id, status);
    return status;
  }

  /** Synchronous binary detection across all known local CLI agents (or one specific agent) and persist cache. */
  detect(agentId?: LocalAgentId): LocalAgentStatus[] {
    const env = this.envProvider();
    if (agentId) {
      const target = SPECS.find((s) => s.id === agentId);
      if (target) this.detectSpec(target, env);
      for (const spec of SPECS) {
        if (!this.cache.has(spec.id)) this.cache.set(spec.id, statusFromStoredEntry(spec, undefined));
      }
    } else {
      for (const spec of SPECS) this.detectSpec(spec, env);
    }
    this.detectedAt = Date.now();
    this.persistCache();
    return this.statuses();
  }

  statuses(): LocalAgentStatus[] {
    if (this.cache.size === 0) return this.detect();
    return SPECS.map((spec) => {
      const current = this.cache.get(spec.id) ?? statusFromStoredEntry(spec, undefined);
      return {
        ...current,
        models: [...current.models],
        ...(current.unavailableModels ? { unavailableModels: [...current.unavailableModels] } : {}),
      };
    });
  }

  private applyHealthyCatalog(
    agentId: LocalAgentId,
    current: LocalAgentStatus,
    nextModels: string[],
    concrete: readonly string[],
  ): boolean {
    const nextUnavailable = current.unavailableModels?.filter(id => !concrete.includes(id));
    const modelsChanged =
      nextModels.length !== current.models.length ||
      nextModels.some((id, idx) => current.models[idx] !== id);
    const unavailableChanged =
      (nextUnavailable?.length ?? 0) !== (current.unavailableModels?.length ?? 0);
    const next: LocalAgentStatus = {
      ...current,
      models: nextModels,
      modelsUpdatedAt: Date.now(),
      catalogDegraded: false,
    };
    delete next.reason;
    if (nextUnavailable?.length) next.unavailableModels = nextUnavailable;
    else delete next.unavailableModels;
    this.cache.set(agentId, next);
    this.persistCache();
    return modelsChanged || unavailableChanged || current.catalogDegraded === true;
  }

  /**
   * Synchronizes concrete model IDs advertised by a live ACP session (`session/new` / `session/load`)
   * into the cached catalog without triggering detection or overwriting last-known-good models with an empty list.
   */
  observeLiveCatalog(agentId: LocalAgentId, advertisedModels: readonly string[]): boolean {
    const concrete = [...new Set(advertisedModels.map(id => id.trim()).filter(id => id && id !== "default"))];
    if (concrete.length === 0) return false;
    const current = this.cache.get(agentId);
    if (!current || !current.supported || !current.installed) return false;
    return this.applyHealthyCatalog(agentId, current, ["default", ...concrete], concrete);
  }

  /** Synchronizes in-memory circuit-breaker unavailable concrete model IDs for UI hinting. */
  setUnavailableModels(agentId: LocalAgentId, unavailable: readonly string[]): boolean {
    const current = this.cache.get(agentId);
    if (!current || !current.supported || !current.installed) return false;
    const normalized = [...new Set(unavailable.map(id => id.trim()).filter(id => id && id !== "default"))].sort();
    const prev = current.unavailableModels ?? [];
    if (normalized.length === prev.length && normalized.every((id, idx) => prev[idx] === id)) {
      return false;
    }
    const next: LocalAgentStatus = { ...current };
    if (normalized.length > 0) next.unavailableModels = normalized;
    else delete next.unavailableModels;
    this.cache.set(agentId, next);
    return true;
  }

  /** Re-detect local CLI binaries and fetch available model catalogs for installed supported agents, persisting full cache. */
  async refresh(
    agentId?: LocalAgentId,
    signal?: AbortSignal,
  ): Promise<{ statuses: LocalAgentStatus[]; message: string; models?: string[]; ok: boolean }> {
    this.detect(agentId);
    const env = this.envProvider();
    const targets = agentId ? SPECS.filter((s) => s.id === agentId) : SPECS;
    let message = "已刷新本机智能体检测状态";
    let ok = true;
    let models: string[] | undefined;

    for (const spec of targets) {
      const current = this.cache.get(spec.id)!;
      if (!current.installed) {
        if (agentId === spec.id) {
          ok = false;
          message = current.reason ?? `本机未安装${spec.name} CLI（${spec.command}），请先安装并在终端完成登录`;
        }
        continue;
      }
      if (spec.id === "antigravity") {
        try {
          const loaded = await listAgyModels(env, signal);
          const concrete = loaded.filter(id => id !== "default");
          const existingConcrete = current.models.filter(id => id !== "default");
          if (concrete.length === 0) {
            // Preserve last-known-good models when upstream returns an empty page transiently.
            const retained = existingConcrete.length > 0 ? [...current.models] : ["default"];
            const degradedReason = existingConcrete.length > 0
              ? "本次刷新未获取到具体模型，暂时沿用上次可用列表"
              : "本次刷新未获取到可用模型，请确认本机 agy 登录与网络状态";
            const next: LocalAgentStatus = {
              ...current,
              models: retained,
              catalogDegraded: true,
              reason: degradedReason,
            };
            this.cache.set(spec.id, next);
            this.persistCache();
            models = retained;
            if (agentId === spec.id) {
              ok = false;
              message = degradedReason;
            }
            continue;
          }
          this.applyHealthyCatalog(spec.id, current, loaded, concrete);
          models = loaded;
          message = `已加载${spec.name} ${countDisplayModels(concrete)} 个模型`;
        } catch (err) {
          const errText = errorMessage(err);
          const next: LocalAgentStatus = {
            ...current,
            models: current.models.length ? [...current.models] : ["default"],
            catalogDegraded: true,
            reason: errText,
          };
          this.cache.set(spec.id, next);
          this.persistCache();
          if (agentId === spec.id) {
            ok = false;
            message = errText;
          }
        }
      } else {
        try {
          const loaded = await this.loadAcpModels(spec.id, signal);
          const concrete = loaded.filter(id => id !== "default");
          const existingConcrete = current.models.filter(id => id !== "default");
          if (concrete.length === 0) {
            const retained = existingConcrete.length > 0 ? [...current.models] : ["default"];
            const degradedReason = existingConcrete.length > 0
              ? `本次刷新未获取到 ${spec.name} 的具体模型，暂时沿用上次可用列表`
              : `本次刷新未获取到 ${spec.name} 的可用模型，请确认本机登录与网络状态`;
            this.cache.set(spec.id, { ...current, models: retained, catalogDegraded: true, reason: degradedReason });
            this.persistCache();
            models = retained;
            if (agentId === spec.id) {
              ok = false;
              message = degradedReason;
            }
            continue;
          }
          this.applyHealthyCatalog(spec.id, current, loaded, concrete);
          models = loaded;
          message = `已加载${spec.name} ${countDisplayModels(concrete)} 个模型`;
        } catch (err) {
          const errText = errorMessage(err);
          const next: LocalAgentStatus = {
            ...current,
            models: current.models.length ? [...current.models] : ["default"],
            catalogDegraded: true,
            reason: errText,
          };
          this.cache.set(spec.id, next);
          this.persistCache();
          if (agentId === spec.id) {
            ok = false;
            message = errText;
          }
        }
      }
    }
    return { statuses: this.statuses(), message, ...(models ? { models } : {}), ok };
  }

  /** Tests connectivity against the cached agent without triggering automatic re-detection or cache overwrites. */
  async test(
    agentId: LocalAgentId,
    model?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; message: string; models?: string[] }> {
    const current = this.statuses().find((a) => a.id === agentId);
    if (!current) return { ok: false, message: `未知本机智能体：${agentId}` };
    if (!current.installed) {
      return {
        ok: false,
        message: `${current.reason ?? `本机未安装${current.name} CLI（${current.command}）`}；如已安装请先点击「刷新检测」`,
      };
    }
    if (agentId === "antigravity") {
      try {
        const res = await testAgyConnection(this.envProvider(), model?.trim() || "default", signal);
        return { ok: true, message: res.message, models: [...current.models] };
      } catch (err) {
        return { ok: false, message: errorMessage(err) };
      }
    }
    try {
      const modelId = model?.trim() || "default";
      const transport = resolveLocalAgentTransport(agentId, this.envProvider(), this.dataDir);
      if (!transport) {
        return {
          ok: false,
          message: `未找到可用的 ${current.name}（${localAgentAdapterName(agentId)}）适配器，可能因本机环境变化已失效；请点击「刷新检测」更新缓存`,
        };
      }
      const folder = await mkdtemp(join(tmpdir(), `deepbot-${agentId}-`));
      const session = new AgyAcpSession(async () => false, {
        role: "front",
        agentId,
        transport,
      });
      const onAbort = () => session.kill({ byHost: true, message: `${current.name} 测试已取消` });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const opened = await session.ensureOpen({ env: this.envProvider(), cwd: folder, modelId });
        let reply = "";
        await session.prompt([{ type: "text", text: "请只回复：连接成功" }], { onReplyChunk: chunk => { reply += chunk; }, onThought: () => {}, onToolUpdate: () => {} });
        return {
          ok: true,
          message: `${current.name} 连接成功（${opened.currentModel ?? modelId}）${reply.trim() ? `：${reply.trim().slice(0, 80)}` : ""}`,
          models: [...current.models],
        };
      } finally {
        signal?.removeEventListener("abort", onAbort);
        session.kill({ byHost: true });
        await rm(folder, { recursive: true, force: true }).catch(() => {});
      }
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  private async loadAcpModels(agentId: LocalAgentId, signal?: AbortSignal): Promise<string[]> {
    const folder = await mkdtemp(join(tmpdir(), `deepbot-${agentId}-`));
    const transport = resolveLocalAgentTransport(agentId, this.envProvider(), this.dataDir);
    const session = new AgyAcpSession(async () => false, {
      role: "front",
      agentId,
      ...(transport ? { transport } : {}),
    });
    const onAbort = () => session.kill({ byHost: true, message: `${agentId} 模型刷新已取消` });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const discovered = await session.discoverModels({
        env: this.envProvider(),
        cwd: folder,
        preferSessionOptions: agentId === "claude",
      });
      return ["default", ...(discovered.models ?? []), ...(discovered.currentModel ? [discovered.currentModel] : [])]
        .filter((id, index, all) => id && all.indexOf(id) === index);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      session.kill({ byHost: true });
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  }
}
