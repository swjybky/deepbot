import type { ExecutorSettings, LocalAgentId } from "../../../../packages/agent/src/protocol";
import { canSend, command, runtime } from "./runtime";

export const thinkingLevels: { value: ExecutorSettings["thinkingLevel"]; title: string }[] = [
  { value: "off", title: "关闭" },
  { value: "minimal", title: "最低" },
  { value: "low", title: "低" },
  { value: "medium", title: "中" },
  { value: "high", title: "高" },
  { value: "xhigh", title: "很高" },
  { value: "max", title: "最高" },
];

const autoRefreshedAgents = new Set<string>();

/** Triggers a one-shot background model catalog fetch when an installed local agent only has the default placeholder. */
export function ensureLocalAgentModelsLoaded(agentId: LocalAgentId) {
  const agent = (runtime().localAgents ?? []).find((a) => a.id === agentId);
  if (!agent || !agent.supported || !agent.installed) return;
  if (agent.models.length > 1 || autoRefreshedAgents.has(agentId) || !canSend()) return;
  autoRefreshedAgents.add(agentId);
  command({ type: "agent.refresh", agentId });
}
