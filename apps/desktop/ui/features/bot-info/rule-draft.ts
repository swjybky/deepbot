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
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,，]/)) {
    const item = part.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

export function addRuleKeywords(existingRaw: string, additionRaw: string): string {
  return parseRuleKeywords([existingRaw, additionRaw].filter(Boolean).join(", ")).join(", ");
}

export function removeRuleKeyword(existingRaw: string, keyword: string): string {
  const target = keyword.trim();
  return parseRuleKeywords(existingRaw)
    .filter((item) => item !== target)
    .join(", ");
}

export function mergeDraftKeywords(draftKeywords: string, pendingInput: string): string[] {
  return parseRuleKeywords([draftKeywords, pendingInput].filter(Boolean).join(", "));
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

function shortDirectoryLabel(path: string): string {
  const parts = path.trim().split(/[/\\]/).filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : (parts.at(-1) ?? path.trim());
}

export function formatRuleCompactTrigger(rule: RouteRule): string {
  const parts: string[] = [];
  if (rule.match.keywords?.length) {
    parts.push(`关键词 ${rule.match.keywords.join("、")}`);
  }
  if (rule.match.directory) {
    parts.push(`目录 ${shortDirectoryLabel(rule.match.directory)}`);
  }
  if (rule.match.category) {
    parts.push(`类别 ${rule.match.category}`);
  }
  return parts.length ? parts.join(" · ") : "未设置条件";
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

export function formatRuleCompactTarget(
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
  return parts.join(" · ");
}

export function formatRuleTargetSummary(
  rule: RouteRule,
  assigneeTitle: string,
  connectors: readonly ConnectorStatus[],
  workspaces: readonly HerdrWorkspaceGroup[],
): string {
  return `派给：${formatRuleCompactTarget(rule, assigneeTitle, connectors, workspaces)}`;
}

export function formatRuleLivePreview(
  draft: RuleDraft,
  assigneeTitle: string,
  connectors: readonly ConnectorStatus[],
  workspaces: readonly HerdrWorkspaceGroup[],
  pendingKeywordInput = "",
): string {
  const keywords = mergeDraftKeywords(draft.keywords, pendingKeywordInput);
  const directory = draft.directory.trim();
  const category = draft.category.trim();

  const condParts: string[] = [];
  if (keywords.length > 0) {
    condParts.push(
      keywords.includes("*")
        ? "任意任务（*）"
        : `关键词包含「${keywords.join(" / ")}」`,
    );
  }
  if (directory) {
    condParts.push(`目录位于「${shortDirectoryLabel(directory)}」`);
  }
  if (category) {
    condParts.push(`动作类别为「${category}」`);
  }

  const targetParts: string[] = [assigneeTitle];
  if (isHerdrRuleAssignee(draft.assignee)) {
    const connector = herdrConnectorForAssignee(connectors, draft.assignee);
    const agentInfo = findHerdrAgentInfo(connector, draft.herdrAgent);
    const agentLabel = agentInfo?.name ?? draft.herdrAgent.trim();
    const modelEntry = agentInfo?.modelCatalog?.find(
      (m) => m.id.toLowerCase() === draft.herdrModel.trim().toLowerCase(),
    );
    const modelLabel = modelEntry?.label ?? draft.herdrModel.trim();
    const thinkingLabel = draft.herdrThinkingLevel.trim()
      ? `${formatHerdrThinkingLabel(draft.herdrThinkingLevel)}思考`
      : "";
    const spaceLabel = resolveHerdrSpaceLabel(workspaces, draft.herdrSpace);
    if (agentLabel) targetParts.push(agentLabel);
    if (modelLabel) targetParts.push(modelLabel);
    if (thinkingLabel) targetParts.push(thinkingLabel);
    if (spaceLabel) targetParts.push(`空间 ${spaceLabel}`);
    if (draft.herdrWorktree) targetParts.push("独立 worktree");
  }

  const condSentence = condParts.length > 0
    ? condParts.join(" 且 ")
    : "（请至少填写关键词、目录或动作类别中的一项）";
  const askSuffix = draft.askFirst ? "，派发前先问我" : "，直接派工";
  const disabledSuffix = draft.enabled ? "" : "（当前已停用）";
  return `当 ${condSentence} 时，交给 ${targetParts.join(" · ")}${askSuffix}。${disabledSuffix}`;
}
