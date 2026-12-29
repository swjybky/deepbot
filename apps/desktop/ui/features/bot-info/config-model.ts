import { DEFAULT_BOT_MAX_CONCURRENT } from "../../../../../packages/agent/src/defaults";
import type {
  BotAgentConfig,
  ExecutorSettings,
  LocalAgentId,
  LocalAgentStatus,
  ModelConfig,
  ReadonlyDeep,
  RouteRule,
  Routine,
  SkillEntry,
} from "../../../../../packages/agent/src/protocol";
import {
  groupAgentModels,
  isAgentModelUnavailable,
  parseAgentModelId,
  type AgentThinkingLevel,
} from "../../components/BotModelSelector";

export const MIN_BOT_CONCURRENT = 1;
export const MAX_BOT_CONCURRENT = 20;

const THINKING_LABEL: Record<AgentThinkingLevel | ExecutorSettings["thinkingLevel"], string> = {
  none: "关闭",
  off: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
};

export function normalizeBotConcurrency(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_BOT_CONCURRENT) {
    return DEFAULT_BOT_MAX_CONCURRENT;
  }
  return Math.floor(value);
}

export function stepBotConcurrency(current: number | undefined, delta: -1 | 1): number {
  const base = normalizeBotConcurrency(current);
  const ceiling = Math.max(MAX_BOT_CONCURRENT, base);
  return Math.max(MIN_BOT_CONCURRENT, Math.min(ceiling, base + delta));
}

export function canStepBotConcurrency(current: number | undefined): {
  value: number;
  canDec: boolean;
  canInc: boolean;
} {
  const value = normalizeBotConcurrency(current);
  return {
    value,
    canDec: value > MIN_BOT_CONCURRENT,
    canInc: value < MAX_BOT_CONCURRENT,
  };
}

export interface InstructionsSummary {
  preview: string;
  charCount: number;
  empty: boolean;
}

export function summarizeInstructions(text: string | undefined): InstructionsSummary {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return { preview: "", charCount: 0, empty: true };
  const preview = trimmed.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  return {
    preview,
    charCount: Array.from(trimmed).length,
    empty: false,
  };
}

export interface BotModelSummary {
  engineLabel: string;
  modelLabel: string;
  thinkingLabel: string;
  unavailable: boolean;
  degraded: boolean;
  degradedReason?: string;
  agentId?: LocalAgentId;
}

export function summarizeBotModel(input: {
  modelConfigId: string;
  modelConfigs: readonly ReadonlyDeep<ModelConfig>[];
  localAgents: readonly ReadonlyDeep<LocalAgentStatus>[];
  agentConfig?: ReadonlyDeep<BotAgentConfig> | undefined;
  thinkingLevel?: ExecutorSettings["thinkingLevel"] | undefined;
}): BotModelSummary {
  const agentId = input.agentConfig?.agentId;
  if (agentId) {
    const agent = input.localAgents.find((item) => item.id === agentId);
    const engineLabel = agent?.name ?? (agentId === "antigravity" ? "反重力" : agentId);
    const families = groupAgentModels(agent?.models ?? ["default"], input.agentConfig?.model);
    const parsed = parseAgentModelId(input.agentConfig?.model ?? "default");
    const family = families.find((f) => f.id === parsed.familyId) ?? families[0];
    const unavailable = isAgentModelUnavailable(agent, input.agentConfig?.model);
    const degraded = Boolean(agent?.catalogDegraded);
    const baseTitle = family?.title ?? input.agentConfig?.model ?? "默认（跟随本机）";
    const modelLabel = unavailable ? `${baseTitle}（当前不可用）` : baseTitle;
    let thinkingLabel = "";
    if (family && family.levels.length > 0) {
      if (parsed.level && THINKING_LABEL[parsed.level]) {
        thinkingLabel = THINKING_LABEL[parsed.level];
      } else if (family.baseModelId !== undefined) {
        thinkingLabel = "默认";
      } else {
        const preferred = family.levels.includes("high")
          ? "high"
          : family.levels.includes("medium")
            ? "medium"
            : family.levels[0];
        thinkingLabel = preferred ? THINKING_LABEL[preferred] : "";
      }
    }
    return {
      engineLabel,
      modelLabel,
      thinkingLabel,
      unavailable,
      degraded,
      ...(agent?.reason ? { degradedReason: agent.reason } : {}),
      agentId,
    };
  }

  const config = input.modelConfigs.find((item) => item.id === input.modelConfigId);
  const modelLabel = config?.name ?? (input.modelConfigId || "未选择模型");
  const thinkingLabel = input.thinkingLevel ? (THINKING_LABEL[input.thinkingLevel] ?? "跟随默认") : "跟随默认";
  return {
    engineLabel: "自定义模型",
    modelLabel,
    thinkingLabel,
    unavailable: false,
    degraded: false,
  };
}

export interface BotSkillsSummary {
  enabledCount: number;
  totalCount: number;
  issueCount: number;
  enabledChips: readonly ReadonlyDeep<SkillEntry>[];
  overflowCount: number;
  emptyCatalog: boolean;
}

export function summarizeBotSkills(
  skills: readonly ReadonlyDeep<SkillEntry>[],
  botSkillIds: readonly string[] | undefined,
): BotSkillsSummary {
  const enabledSet = new Set(botSkillIds ?? []);
  const knownIds = new Set(skills.map((s) => s.id));
  const enabledReady: ReadonlyDeep<SkillEntry>[] = [];
  let unhealthyEnabled = 0;

  for (const skill of skills) {
    if (!enabledSet.has(skill.id)) continue;
    if (skill.health === "ready") enabledReady.push(skill);
    else unhealthyEnabled++;
  }

  let staleCount = 0;
  for (const id of enabledSet) {
    if (!knownIds.has(id)) staleCount++;
  }

  return {
    enabledCount: enabledReady.length,
    totalCount: skills.length,
    issueCount: unhealthyEnabled + staleCount,
    enabledChips: enabledReady.slice(0, 3),
    overflowCount: Math.max(0, enabledReady.length - 3),
    emptyCatalog: skills.length === 0 && enabledSet.size === 0,
  };
}

export type BotSkillRowItem =
  | { kind: "stale"; id: string }
  | { kind: "unhealthy"; skill: ReadonlyDeep<SkillEntry>; enabled: boolean }
  | { kind: "ready"; skill: ReadonlyDeep<SkillEntry>; enabled: boolean };

export interface GroupedBotSkills {
  issues: readonly BotSkillRowItem[];
  enabled: readonly BotSkillRowItem[];
  available: readonly BotSkillRowItem[];
  totalMatches: number;
}

export function filterAndGroupBotSkills(
  skills: readonly ReadonlyDeep<SkillEntry>[],
  botSkillIds: readonly string[] | undefined,
  query: string,
): GroupedBotSkills {
  const q = query.trim().toLowerCase();
  const enabledSet = new Set(botSkillIds ?? []);
  const knownIds = new Set(skills.map((s) => s.id));
  const matches = (parts: readonly (string | undefined)[]) =>
    !q || parts.some((part) => Boolean(part && part.toLowerCase().includes(q)));

  const issues: BotSkillRowItem[] = [];
  const enabled: BotSkillRowItem[] = [];
  const available: BotSkillRowItem[] = [];

  for (const id of botSkillIds ?? []) {
    if (knownIds.has(id)) continue;
    if (matches([id, "已移除", "失效"])) {
      issues.push({ kind: "stale", id });
    }
  }

  const unhealthyEnabled: BotSkillRowItem[] = [];
  const unhealthyDisabled: BotSkillRowItem[] = [];

  for (const skill of skills) {
    const isEnabled = enabledSet.has(skill.id);
    if (!matches([skill.id, skill.name, skill.description, skill.reason])) continue;
    if (skill.health !== "ready") {
      const item: BotSkillRowItem = { kind: "unhealthy", skill, enabled: isEnabled };
      if (isEnabled) unhealthyEnabled.push(item);
      else unhealthyDisabled.push(item);
    } else if (isEnabled) {
      enabled.push({ kind: "ready", skill, enabled: true });
    } else {
      available.push({ kind: "ready", skill, enabled: false });
    }
  }

  const byName = (a: BotSkillRowItem, b: BotSkillRowItem) => {
    const nameA = a.kind === "stale" ? a.id : a.skill.name;
    const nameB = b.kind === "stale" ? b.id : b.skill.name;
    return nameA.localeCompare(nameB);
  };

  enabled.sort(byName);
  available.sort(byName);
  unhealthyEnabled.sort(byName);
  unhealthyDisabled.sort(byName);

  const allIssues = [...issues, ...unhealthyEnabled, ...unhealthyDisabled];
  return {
    issues: allIssues,
    enabled,
    available,
    totalMatches: allIssues.length + enabled.length + available.length,
  };
}

export function folderDisplayName(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;
}

export interface AutomationSummary {
  rulesTotal: number;
  rulesEnabled: number;
  routinesTotal: number;
  routinesActive: number;
  routinesEnabled: number;
}

export function summarizeAutomation(
  rules: readonly ReadonlyDeep<RouteRule>[],
  routines: readonly ReadonlyDeep<Routine>[],
  botId: string,
): AutomationSummary {
  let rulesTotal = 0;
  let rulesEnabled = 0;
  for (const rule of rules) {
    if (rule.botId !== botId) continue;
    rulesTotal++;
    if (rule.enabled) rulesEnabled++;
  }

  let routinesTotal = 0;
  let routinesActive = 0;
  let routinesEnabled = 0;
  for (const routine of routines) {
    if (routine.botId !== botId) continue;
    routinesTotal++;
    if (!routine.settlement) {
      routinesActive++;
      if (routine.enabled) routinesEnabled++;
    }
  }

  return { rulesTotal, rulesEnabled, routinesTotal, routinesActive, routinesEnabled };
}
