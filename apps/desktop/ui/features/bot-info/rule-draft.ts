import type { ConnectorStatus, RouteRule } from "../../state/runtime";
import type { HerdrWorkspaceGroup } from "../../state/herdr";
import {
  findHerdrAgentInfo,
  formatHerdrThinkingLabel,
  herdrConnectorForAssignee,
  isHerdrRuleAssignee,
  resolveHerdrSpaceLabel,
  sanitizeHerdrRulePatch,
} from "./herdr-rule-model";

export type RuleDraft = {
  id: string;
  botId: string;
  isNew: boolean;
  name: string;
  keywords: string;
  directory: string;
  category: string;
  assignee: string;
  askFirst: boolean;
  enabled: boolean;
  herdrAgent: string;
  herdrModel: string;
  herdrThinkingLevel: string;
  herdrSpace: string;
  herdrWorktree: boolean;
};

export function parseRuleKeywords(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function createEmptyRuleDraft(botId: string, id: string): RuleDraft {
  return {
    id,
    botId,
    isNew: true,
    name: "",
    keywords: "",
    directory: "",
    category: "",
    assignee: "self",
    askFirst: false,
    enabled: true,
    herdrAgent: "",
    herdrModel: "",
    herdrThinkingLevel: "",
    herdrSpace: "",
    herdrWorktree: false,
  };
}

export function ruleToDraft(rule: RouteRule): RuleDraft {
  return {
    id: rule.id,
    botId: rule.botId,
    isNew: false,
    name: rule.name,
    keywords: (rule.match.keywords ?? []).join(", "),
    directory: rule.match.directory ?? "",
    category: rule.match.category ?? "",
    assignee: rule.assignee,
    askFirst: rule.askFirst,
    enabled: rule.enabled,
    herdrAgent: rule.herdrAgent ?? "",
    herdrModel: rule.herdrModel ?? "",
    herdrThinkingLevel: rule.herdrThinkingLevel ?? "",
    herdrSpace: rule.herdrSpace ?? "",
    herdrWorktree: rule.herdrWorktree === true,
  };
}

export function isRuleDraftValid(draft: RuleDraft): boolean {
  return Boolean(
    parseRuleKeywords(draft.keywords).length > 0 ||
      draft.directory.trim() ||
      draft.category.trim(),
  );
}

export function draftToRule(
  draft: RuleDraft,
  connectors: readonly ConnectorStatus[],
): RouteRule {
  const keywords = parseRuleKeywords(draft.keywords);
  const directory = draft.directory.trim();
  const category = draft.category.trim();
  const fallbackName = keywords.length
    ? draft.keywords.trim()
    : directory || category;
  const name = draft.name.trim() || fallbackName;
  const isHerdr = isHerdrRuleAssignee(draft.assignee);
  const raw: RouteRule = {
    id: draft.id,
    botId: draft.botId,
    name,
    match: {
      ...(keywords.length ? { keywords } : {}),
      ...(directory ? { directory } : {}),
      ...(category ? { category } : {}),
    },
    assignee: draft.assignee,
    ...(isHerdr && draft.herdrAgent.trim() ? { herdrAgent: draft.herdrAgent.trim() } : {}),
    ...(isHerdr && draft.herdrModel.trim() ? { herdrModel: draft.herdrModel.trim() } : {}),
    ...(isHerdr && draft.herdrThinkingLevel.trim()
      ? { herdrThinkingLevel: draft.herdrThinkingLevel.trim().toLowerCase() }
      : {}),
    ...(isHerdr && draft.herdrSpace.trim() ? { herdrSpace: draft.herdrSpace.trim() } : {}),
    ...(isHerdr && draft.herdrWorktree ? { herdrWorktree: true } : {}),
    askFirst: draft.askFirst,
    enabled: draft.enabled,
    confirmed: true,
  };
  return sanitizeHerdrRulePatch(raw, connectors);
}

export function formatRuleTriggerSummary(rule: RouteRule): string {
  const parts: string[] = [];
  if (rule.match.keywords?.length) {
    parts.push(`关键词 ${rule.match.keywords.join("、")}`);
  }
  if (rule.match.directory) {
    parts.push(`目录 ${rule.match.directory}`);
  }
  if (rule.match.category) {
    parts.push(`类别 ${rule.match.category}`);
  }
  return parts.length ? `触发：${parts.join(" · ")}` : "触发：未设置条件";
}

export function formatRuleTargetSummary(
  rule: RouteRule,
  assigneeTitle: string,
  connectors: readonly ConnectorStatus[],
  workspaces: readonly HerdrWorkspaceGroup[],
): string {
  const parts: string[] = [assigneeTitle];
  if (isHerdrRuleAssignee(rule.assignee)) {
    const connector = herdrConnectorForAssignee(connectors, rule.assignee);
    const agentInfo = findHerdrAgentInfo(connector, rule.herdrAgent);
    const agentLabel = agentInfo?.name ?? rule.herdrAgent;
    const modelEntry = agentInfo?.modelCatalog?.find(
      (m) => m.id.toLowerCase() === (rule.herdrModel ?? "").toLowerCase(),
    );
    const modelLabel = modelEntry?.label ?? rule.herdrModel;
    const thinkingLabel = rule.herdrThinkingLevel
      ? `思考 ${formatHerdrThinkingLabel(rule.herdrThinkingLevel)}`
      : undefined;
    const spaceLabel = resolveHerdrSpaceLabel(workspaces, rule.herdrSpace);
    if (agentLabel) parts.push(agentLabel);
    if (modelLabel) parts.push(modelLabel);
    if (thinkingLabel) parts.push(thinkingLabel);
    if (spaceLabel) parts.push(`空间 ${spaceLabel}`);
    if (rule.herdrWorktree) parts.push("独立 worktree");
  }
  return `派给：${parts.join(" · ")}`;
}
