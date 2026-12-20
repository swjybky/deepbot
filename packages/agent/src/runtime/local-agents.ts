import type { LocalAgentId, LocalAgentStatus } from "../protocol.ts";
import { findAgentCommand } from "../connectors/herdr-agents.ts";
import { errorMessage } from "../wire-values.ts";
import { readJson, writePrivateJson } from "./private-json.ts";
import { listAgyModels, resolveAgyCommand, testAgyConnection } from "./agy-cli.ts";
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

/** Last healthy model catalog per agent, persisted so a restart doesn't wait on (or lose to) a failed `agy models`. */
type StoredCatalogs = { version: 1; catalogs: Partial<Record<LocalAgentId, { models: string[]; modelsUpdatedAt: number }>> };

function readStoredCatalogs(path: string | undefined): StoredCatalogs["catalogs"] {
  if (!path) return {};
  try {
    const raw = readJson(path) as Partial<StoredCatalogs>;
    if (raw?.version !== 1 || !raw.catalogs || typeof raw.catalogs !== "object") return {};
    const catalogs: StoredCatalogs["catalogs"] = {};
    for (const spec of SPECS) {
      const entry = raw.catalogs[spec.id];
      if (!entry || !Array.isArray(entry.models) || typeof entry.modelsUpdatedAt !== "number") continue;
      const models = entry.models.filter((id): id is string => typeof id === "string" && id.trim() !== "");
      if (models.some(id => id !== "default")) catalogs[spec.id] = { models, modelsUpdatedAt: entry.modelsUpdatedAt };
    }
    return catalogs;
  } catch {
    return {};
  }
}

/** Auto-detects installed local CLI agents and loads their available model catalogs on demand. */
export class LocalAgentRegistry {
  private readonly cache = new Map<LocalAgentId, LocalAgentStatus>();
  private readonly envProvider: () => NodeJS.ProcessEnv;
  private readonly catalogPath: string | undefined;
  private readonly dataDir: string | undefined;
  private readonly stored: StoredCatalogs["catalogs"];

  constructor(envProvider: () => NodeJS.ProcessEnv, catalogPath?: string, dataDir?: string) {
    this.envProvider = envProvider;
    this.catalogPath = catalogPath;
    this.dataDir = dataDir;
    this.stored = readStoredCatalogs(catalogPath);
  }

  private persistCatalog(agentId: LocalAgentId, models: string[], modelsUpdatedAt: number) {
    const catalogs = { ...this.stored, [agentId]: { models: [...models], modelsUpdatedAt } };
    try {
      if (this.catalogPath) writePrivateJson(this.catalogPath, { version: 1, catalogs } satisfies StoredCatalogs);
    } catch {
      return; // In-memory catalog stays valid; leaving `stored` stale makes the next healthy refresh retry the write.
    }
    Object.assign(this.stored, catalogs);
  }

  /** Fast synchronous binary detection across known local CLI agents. */
  detect(): LocalAgentStatus[] {
    const env = this.envProvider();
    return SPECS.map((spec) => {
      const prev: Partial<LocalAgentStatus> | undefined = this.cache.get(spec.id) ?? this.stored[spec.id];
      const commandPath = spec.detect(env, this.dataDir);
      const installed = Boolean(commandPath);
      const models = installed && spec.supported
        ? (prev?.models?.length ? [...prev.models] : ["default"])
        : [];
      const baseInstalled = spec.id === "antigravity" ? installed : Boolean(findAgentCommand(spec.command));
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
    });
  }

  statuses(): LocalAgentStatus[] {
    if (this.cache.size === 0) return this.detect();
    return SPECS.map((spec) => {
      const current = this.cache.get(spec.id)!;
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
    if (modelsChanged || this.stored[agentId] === undefined) this.persistCatalog(agentId, nextModels, next.modelsUpdatedAt!);
    delete next.reason;
    if (nextUnavailable?.length) next.unavailableModels = nextUnavailable;
    else delete next.unavailableModels;
    this.cache.set(agentId, next);
    return modelsChanged || unavailableChanged || current.catalogDegraded === true;
  }

  /**
   * Synchronizes concrete model IDs advertised by a live ACP session (`session/new` / `session/load`)
   * into the cached catalog without ever overwriting last-known-good models with an empty list.
   */
  observeLiveCatalog(agentId: LocalAgentId, advertisedModels: readonly string[]): boolean {
    const concrete = [...new Set(advertisedModels.map(id => id.trim()).filter(id => id && id !== "default"))];
    if (concrete.length === 0) return false;
    if (this.cache.size === 0) this.detect();
    const current = this.cache.get(agentId);
    if (!current || !current.supported || !current.installed) return false;
    return this.applyHealthyCatalog(agentId, current, ["default", ...concrete], concrete);
  }

  /** Synchronizes circuit-breaker unavailable concrete model IDs for UI hinting. */
  setUnavailableModels(agentId: LocalAgentId, unavailable: readonly string[]): boolean {
    if (this.cache.size === 0) this.detect();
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

  /** Re-detect local CLI binaries and fetch available model catalogs for installed supported agents. */
  async refresh(
    agentId?: LocalAgentId,
    signal?: AbortSignal,
  ): Promise<{ statuses: LocalAgentStatus[]; message: string; models?: string[]; ok: boolean }> {
    this.detect();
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
            models = retained;
            if (agentId === spec.id) {
              ok = false;
              message = degradedReason;
            }
            continue;
          }
          this.applyHealthyCatalog(spec.id, current, loaded, concrete);
          models = loaded;
          message = `已加载${spec.name} ${concrete.length} 个模型`;
        } catch (err) {
          const errText = errorMessage(err);
          const next: LocalAgentStatus = {
            ...current,
            models: current.models.length ? [...current.models] : ["default"],
            catalogDegraded: true,
            reason: errText,
          };
          this.cache.set(spec.id, next);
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
            models = retained;
            if (agentId === spec.id) {
              ok = false;
              message = degradedReason;
            }
            continue;
          }
          this.applyHealthyCatalog(spec.id, current, loaded, concrete);
          models = loaded;
          message = `已加载${spec.name} ${concrete.length} 个模型`;
        } catch (err) {
          const errText = errorMessage(err);
          const next: LocalAgentStatus = {
            ...current,
            models: current.models.length ? [...current.models] : ["default"],
            catalogDegraded: true,
            reason: errText,
          };
          this.cache.set(spec.id, next);
          if (agentId === spec.id) {
            ok = false;
            message = errText;
          }
        }
      }
    }
    return { statuses: this.statuses(), message, ...(models ? { models } : {}), ok };
  }

  async test(
    agentId: LocalAgentId,
    model?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; message: string; models?: string[] }> {
    this.detect();
    const current = this.cache.get(agentId);
    if (!current) return { ok: false, message: `未知本机智能体：${agentId}` };
    if (!current.installed) {
      return { ok: false, message: current.reason ?? `本机未安装${current.name} CLI（${current.command}），请先安装并在终端完成登录` };
    }
    if (agentId === "antigravity") {
      try {
        const res = await testAgyConnection(this.envProvider(), model?.trim() || "default", signal);
        const refreshed = await this.refresh("antigravity", signal);
        return { ok: true, message: res.message, ...(refreshed.models ? { models: refreshed.models } : {}) };
      } catch (err) {
        return { ok: false, message: errorMessage(err) };
      }
    }
    try {
      const modelId = model?.trim() || "default";
      const folder = await mkdtemp(join(tmpdir(), `deepbot-${agentId}-`));
      const transport = resolveLocalAgentTransport(agentId, this.envProvider(), this.dataDir);
      const session = new AgyAcpSession(async () => false, {
        role: "front",
        agentId,
        ...(transport ? { transport } : {}),
      });
      const onAbort = () => session.kill({ byHost: true, message: `${current.name} 测试已取消` });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const opened = await session.ensureOpen({ env: this.envProvider(), cwd: folder, modelId });
        let reply = "";
        await session.prompt([{ type: "text", text: "请只回复：连接成功" }], { onReplyChunk: chunk => { reply += chunk; }, onThought: () => {}, onToolUpdate: () => {} });
        const refreshed = await this.refresh(agentId, signal);
        return {
          ok: true,
          message: `${current.name} 连接成功（${opened.currentModel ?? modelId}）${reply.trim() ? `：${reply.trim().slice(0, 80)}` : ""}`,
          ...(refreshed.models ? { models: refreshed.models } : {}),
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
      const opened = await session.ensureOpen({ env: this.envProvider(), cwd: folder, modelId: "default", skipAdvertisedCheck: true });
      return ["default", ...(opened.advertisedModels ?? []), ...(opened.currentModel ? [opened.currentModel] : [])]
        .filter((id, index, all) => id && all.indexOf(id) === index);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      session.kill({ byHost: true });
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  }
}
