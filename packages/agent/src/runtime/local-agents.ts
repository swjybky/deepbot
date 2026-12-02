import type { LocalAgentId, LocalAgentStatus } from "../protocol.ts";
import { findAgentCommand } from "../connectors/herdr-agents.ts";
import { errorMessage } from "../wire-values.ts";
import { listAgyModels, resolveAgyCommand, testAgyConnection } from "./agy-cli.ts";

type LocalAgentSpec = {
  id: LocalAgentId;
  name: string;
  command: string;
  description: string;
  supported: boolean;
  detect: (env: NodeJS.ProcessEnv) => string | undefined;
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
    description: "本机 Claude Code CLI 订阅智能体",
    supported: false,
    detect: () => findAgentCommand("claude"),
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    description: "本机 Codex CLI 订阅智能体",
    supported: false,
    detect: () => findAgentCommand("codex"),
  },
];

/** Auto-detects installed local CLI agents and loads their available model catalogs on demand. */
export class LocalAgentRegistry {
  private readonly cache = new Map<LocalAgentId, LocalAgentStatus>();
  private readonly envProvider: () => NodeJS.ProcessEnv;

  constructor(envProvider: () => NodeJS.ProcessEnv) {
    this.envProvider = envProvider;
  }

  /** Fast synchronous binary detection across known local CLI agents. */
  detect(): LocalAgentStatus[] {
    const env = this.envProvider();
    return SPECS.map((spec) => {
      const prev = this.cache.get(spec.id);
      const commandPath = spec.detect(env);
      const installed = Boolean(commandPath);
      const models = installed && spec.supported
        ? (prev?.models.length ? [...prev.models] : ["default"])
        : [];
      const reason = !installed
        ? `未在本机检测到 ${spec.command}`
        : !spec.supported
          ? "已检测到本机安装，即将支持直接驱动"
          : undefined;
      const status: LocalAgentStatus = {
        id: spec.id,
        name: spec.name,
        command: spec.command,
        description: spec.description,
        supported: spec.supported,
        installed,
        ...(commandPath ? { commandPath } : {}),
        models,
        ...(reason ? { reason } : {}),
      };
      this.cache.set(spec.id, status);
      return status;
    });
  }

  statuses(): LocalAgentStatus[] {
    if (this.cache.size === 0) return this.detect();
    return SPECS.map((spec) => {
      const current = this.cache.get(spec.id)!;
      return { ...current, models: [...current.models] };
    });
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
      if (!spec.supported) {
        if (agentId === spec.id) {
          message = current.installed ? `${spec.name} 已检测到，即将支持` : `未在本机检测到 ${spec.name}（${spec.command}）`;
        }
        continue;
      }
      if (!current.installed) {
        if (agentId === spec.id) {
          ok = false;
          message = `本机未安装${spec.name} CLI（${spec.command}），请先安装并在终端完成登录`;
        }
        continue;
      }
      if (spec.id === "antigravity") {
        try {
          const loaded = await listAgyModels(env, signal);
          const next: LocalAgentStatus = { ...current, models: loaded };
          delete next.reason;
          this.cache.set(spec.id, next);
          models = loaded;
          message = `已加载${spec.name} ${Math.max(0, loaded.length - 1)} 个模型`;
        } catch (err) {
          const errText = errorMessage(err);
          const next: LocalAgentStatus = { ...current, models: current.models.length ? current.models : ["default"], reason: errText };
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
    if (!current.supported) {
      return { ok: false, message: `${current.name} 即将支持，敬请期待` };
    }
    if (!current.installed) {
      return { ok: false, message: `本机未安装${current.name} CLI（${current.command}），请先安装并在终端完成登录` };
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
    return { ok: false, message: `${current.name} 暂不支持测试连接` };
  }
}
