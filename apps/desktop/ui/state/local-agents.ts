import { signal } from "nsh";
import type { ExecutorSettings, LocalAgentId, LocalAgentStatus, ReadonlyDeep } from "../../../../packages/agent/src/protocol";
import { canSend, command, requestPending, runtime } from "./runtime";

export const thinkingLevels: { value: ExecutorSettings["thinkingLevel"]; title: string }[] = [
  { value: "off", title: "关闭" },
  { value: "minimal", title: "最低" },
  { value: "low", title: "低" },
  { value: "medium", title: "中" },
  { value: "high", title: "高" },
  { value: "xhigh", title: "很高" },
  { value: "max", title: "最高" },
];

export const LOCAL_AGENT_REFRESH_SUCCESS_TTL_MS = 10 * 60_000;
export const LOCAL_AGENT_REFRESH_FAILURE_RETRY_MS = 15_000;
export const LOCAL_AGENT_REFRESH_INFLIGHT_MS = 25_000;

export type LocalAgentRefreshRecord = {
  at: number;
  ok: boolean;
  pending: boolean;
  requestId?: string;
};

const autoRefreshedAgents = new Map<string, LocalAgentRefreshRecord>();
const refreshRequestIds = signal<Record<string, string>>({});

export function shouldAutoRefreshLocalAgent(
  agent: ReadonlyDeep<LocalAgentStatus>,
  record: Readonly<LocalAgentRefreshRecord> | undefined,
  now = Date.now(),
): boolean {
  if (!agent.supported || !agent.installed) return false;
  if (record?.pending && now - record.at < LOCAL_AGENT_REFRESH_INFLIGHT_MS) return false;
  if (record && !record.pending && !record.ok) {
    return now - record.at >= LOCAL_AGENT_REFRESH_FAILURE_RETRY_MS;
  }
  const hasConcrete = agent.models.some((id) => id !== "default");
  if (!hasConcrete) {
    return !record || now - record.at >= LOCAL_AGENT_REFRESH_FAILURE_RETRY_MS;
  }
  if (agent.catalogDegraded) {
    return !record || now - record.at >= LOCAL_AGENT_REFRESH_FAILURE_RETRY_MS;
  }
  const updatedAt = agent.modelsUpdatedAt ?? (record?.ok ? record.at : undefined);
  if (updatedAt === undefined) return false;
  return now - updatedAt >= LOCAL_AGENT_REFRESH_SUCCESS_TTL_MS;
}

export function localAgentRefreshing(agentId: LocalAgentId | undefined): boolean {
  if (!agentId) return false;
  const reqId = refreshRequestIds()[agentId];
  return Boolean(reqId && requestPending(reqId));
}

export function recordLocalAgentRefreshResult(agentId: LocalAgentId, ok: boolean, now = Date.now()): void {
  const prev = autoRefreshedAgents.get(agentId);
  autoRefreshedAgents.set(agentId, {
    at: now,
    ok,
    pending: false,
    ...(prev?.requestId ? { requestId: prev.requestId } : {}),
  });
}

export function syncLocalAgentsFromSnapshot(
  localAgents: readonly ReadonlyDeep<LocalAgentStatus>[] | undefined,
  now = Date.now(),
): void {
  if (!localAgents) return;
  for (const agent of localAgents) {
    if (!agent.supported || !agent.installed) continue;
    const prev = autoRefreshedAgents.get(agent.id);
    if (agent.catalogDegraded) {
      if (!prev || prev.ok) {
        autoRefreshedAgents.set(agent.id, { at: now, ok: false, pending: false });
      }
      continue;
    }
    if (agent.modelsUpdatedAt !== undefined && (!prev || !prev.pending)) {
      autoRefreshedAgents.set(agent.id, {
        at: Math.max(agent.modelsUpdatedAt, prev?.ok ? prev.at : 0),
        ok: true,
        pending: false,
      });
    }
  }
}

export function resetLocalAgentRefreshState(): void {
  autoRefreshedAgents.clear();
  refreshRequestIds.set({});
}

/** Triggers a TTL-aware background model catalog fetch with failure retry backoff. */
export function ensureLocalAgentModelsLoaded(
  agentId: LocalAgentId,
  options?: { force?: boolean; now?: number },
): string | undefined {
  const agent = (runtime().localAgents ?? []).find((a) => a.id === agentId);
  if (!agent || !agent.supported || !agent.installed || !canSend()) return undefined;
  const now = options?.now ?? Date.now();
  const prev = autoRefreshedAgents.get(agentId);
  if (!options?.force && !shouldAutoRefreshLocalAgent(agent, prev, now)) return undefined;
  const reqId = command({ type: "agent.refresh", agentId });
  autoRefreshedAgents.set(agentId, { at: now, ok: prev?.ok ?? false, pending: true, requestId: reqId });
  refreshRequestIds.set({ ...refreshRequestIds(), [agentId]: reqId });
  return reqId;
}

/** Forces an immediate model catalog refresh (for explicit user "刷新模型" clicks). */
export function refreshLocalAgentModels(agentId: LocalAgentId, now = Date.now()): string | undefined {
  return ensureLocalAgentModelsLoaded(agentId, { force: true, now });
}
