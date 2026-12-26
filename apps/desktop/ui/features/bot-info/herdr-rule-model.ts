import type { SelectOption } from "../../components";
import type { Assignment, ConnectorStatus, RouteRule, Work } from "../../state/runtime";
import type { HerdrWorkspaceGroup } from "../../state/herdr";

export type HerdrAgentInfo = NonNullable<ConnectorStatus["herdr"]>["agents"][number];

const THINKING_LABELS: Record<string, string> = {
  off: "关闭",
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
  ultra: "极限",
  auto: "自动",
};

export function isHerdrRuleAssignee(assignee: string | undefined): boolean {
  return assignee === "herdr" || Boolean(assignee?.startsWith("herdr:"));
}

export function herdrRuleMachine(assignee: string | undefined): string | undefined {
  if (!assignee || !assignee.startsWith("herdr:")) return undefined;
  return assignee.slice(6) || undefined;
}

export function herdrConnectorForAssignee(
  connectors: readonly ConnectorStatus[],
  assignee: string | undefined,
): ConnectorStatus | undefined {
  if (!isHerdrRuleAssignee(assignee)) return undefined;
  return connectors.find((c) => c.id === assignee && Boolean(c.herdr));
}

export function formatHerdrThinkingLabel(level: string | undefined): string {
  const key = (level ?? "").trim().toLowerCase();
  if (!key) return "";
  return THINKING_LABELS[key] ?? level!.trim();
}

export function findHerdrAgentInfo(
  connector: ConnectorStatus | undefined,
  agentId: string | undefined,
): HerdrAgentInfo | undefined {
  const key = (agentId ?? "").trim().toLowerCase();
  if (!key || !connector?.herdr) return undefined;
  return (
    connector.herdr.agents.find((a) => a.id.toLowerCase() === key) ??
    connector.herdr.agents.find((a) => a.name.toLowerCase() === key)
  );
}

export function herdrRuleAgentOptions(
  connector: ConnectorStatus | undefined,
  currentAgent?: string,
): SelectOption[] {
  const options: SelectOption[] = [{ value: "", title: "自动（默认）" }];
  const agents = connector?.herdr?.agents ?? [];
  const remote = Boolean(connector?.herdr?.machine);
  const installed = agents.filter((a) => a.installed);
  const uninstalled = agents.filter((a) => !a.installed);
  const ordered = remote && installed.length === 0 ? agents : [...installed, ...uninstalled];
  const seen = new Set<string>();
  for (const agent of ordered) {
    const lower = agent.id.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    const suffix = !remote && !agent.installed ? "（未安装）" : "";
    options.push({ value: agent.id, title: `${agent.name}${suffix}` });
  }
  const saved = currentAgent?.trim();
  if (saved && !seen.has(saved.toLowerCase())) {
    options.push({ value: saved, title: `${saved}（自定义）` });
  }
  return options;
}

export type HerdrRuleModelControl = {
  mode: "hidden" | "select" | "text" | "unsupported";
  options: SelectOption[];
  reason?: string;
  selectedEfforts?: readonly string[];
};

export function herdrRuleModelControl(
  connector: ConnectorStatus | undefined,
  agentId: string | undefined,
  currentModel: string | undefined,
): HerdrRuleModelControl {
  const cleanAgent = agentId?.trim() ?? "";
  if (!cleanAgent) {
    return { mode: "hidden", options: [] };
  }
  const agent = findHerdrAgentInfo(connector, cleanAgent);
  if (agent?.supportsModel === false) {
    return {
      mode: "unsupported",
      options: [],
      reason: `${agent.name} 在 Herdr 中不支持通过启动参数指定模型`,
    };
  }
  const catalog = agent?.modelCatalog ?? [];
  const flatModels = agent?.models ?? [];
  const saved = currentModel?.trim() ?? "";

  if (catalog.length > 0) {
    const options: SelectOption[] = [{ value: "", title: "跟随默认" }];
    const seen = new Set<string>();
    let selectedEfforts: readonly string[] | undefined;
    for (const item of catalog) {
      const lower = item.id.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      options.push({
        value: item.id,
        title: item.label && item.label !== item.id ? `${item.label} (${item.id})` : item.id,
      });
      if (saved && (lower === saved.toLowerCase() || item.label?.toLowerCase() === saved.toLowerCase())) {
        selectedEfforts = item.efforts;
      }
    }
    if (saved && !seen.has(saved.toLowerCase())) {
      options.push({ value: saved, title: `${saved}（自定义）` });
    }
    return { mode: "select", options, ...(selectedEfforts !== undefined ? { selectedEfforts } : {}) };
  }

  if (flatModels.length > 0) {
    const options: SelectOption[] = [{ value: "", title: "跟随默认" }];
    const seen = new Set<string>();
    for (const id of flatModels) {
      const lower = id.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      options.push({ value: id, title: id });
    }
    if (saved && !seen.has(saved.toLowerCase())) {
      options.push({ value: saved, title: `${saved}（自定义）` });
    }
    return { mode: "select", options };
  }

  return { mode: "text", options: [] };
}

export type HerdrRuleThinkingControl = {
  mode: "hidden" | "select" | "unsupported";
  options: SelectOption[];
  reason?: string;
};

export function herdrRuleThinkingControl(
  connector: ConnectorStatus | undefined,
  agentId: string | undefined,
  modelId: string | undefined,
  currentThinking: string | undefined,
): HerdrRuleThinkingControl {
  const cleanAgent = agentId?.trim() ?? "";
  if (!cleanAgent) return { mode: "hidden", options: [] };
  const agent = findHerdrAgentInfo(connector, cleanAgent);
  if (agent?.supportsThinkingLevel === false) {
    return {
      mode: "unsupported",
      options: [],
      reason: `${agent.name} 在 Herdr 中不支持通过启动参数指定思考等级`,
    };
  }
  const modelCtrl = herdrRuleModelControl(connector, cleanAgent, modelId);
  if (modelCtrl.selectedEfforts !== undefined) {
    if (modelCtrl.selectedEfforts.length === 0) {
      return {
        mode: "unsupported",
        options: [],
        reason: "所选模型不支持指定思考等级",
      };
    }
    const saved = currentThinking?.trim().toLowerCase() ?? "";
    const options: SelectOption[] = [
      { value: "", title: "跟随默认" },
      ...modelCtrl.selectedEfforts.map((level) => ({
        value: level,
        title: formatHerdrThinkingLabel(level),
      })),
    ];
    if (saved && !modelCtrl.selectedEfforts.includes(saved)) {
      options.push({ value: saved, title: `${formatHerdrThinkingLabel(saved)}（当前值）` });
    }
    return { mode: "select", options };
  }

  const agentEfforts = agent?.efforts ?? [];
  if (agentEfforts.length === 0) {
    return { mode: "hidden", options: [] };
  }
  const saved = currentThinking?.trim().toLowerCase() ?? "";
  const options: SelectOption[] = [
    { value: "", title: "跟随默认" },
    ...agentEfforts.map((level) => ({
      value: level,
      title: formatHerdrThinkingLabel(level),
    })),
  ];
  if (saved && !agentEfforts.includes(saved)) {
    options.push({ value: saved, title: `${formatHerdrThinkingLabel(saved)}（当前值）` });
  }
  return { mode: "select", options };
}

export function herdrRuleSpaceOptions(
  workspaces: readonly HerdrWorkspaceGroup[],
  assignee: string | undefined,
  currentSpace?: string,
): SelectOption[] {
  const machine = herdrRuleMachine(assignee);
  const scoped = workspaces.filter((ws) => (machine ? ws.machine_id === machine : !ws.machine_id));
  const options: SelectOption[] = [{ value: "", title: "按目录自动匹配" }];
  const seen = new Set<string>();
  for (const ws of scoped) {
    if (seen.has(ws.workspace_id)) continue;
    seen.add(ws.workspace_id);
    const extraHint = ws.extraDirs?.length ? ` (+${ws.extraDirs.length})` : "";
    const cwdHint = ws.cwd ? ` (${ws.cwd})` : "";
    options.push({
      value: ws.workspace_id,
      title: `${ws.name}${extraHint}${cwdHint}`,
    });
  }
  const saved = currentSpace?.trim();
  if (saved && !seen.has(saved)) {
    const byName = scoped.find((ws) => ws.name.toLowerCase() === saved.toLowerCase());
    if (!byName) {
      options.push({ value: saved, title: `${saved}（已配置）` });
    }
  }
  return options;
}

export function resolveHerdrSpaceValue(
  workspaces: readonly HerdrWorkspaceGroup[],
  assignee: string | undefined,
  rawSpace?: string,
): string {
  const saved = rawSpace?.trim() ?? "";
  if (!saved) return "";
  const machine = herdrRuleMachine(assignee);
  const scoped = workspaces.filter((ws) => (machine ? ws.machine_id === machine : !ws.machine_id));
  const byId = scoped.find((ws) => ws.workspace_id === saved || ws.workspace_id === `hc:${saved}`);
  if (byId) return byId.workspace_id;
  const byName = scoped.find((ws) => ws.name.toLowerCase() === saved.toLowerCase());
  return byName ? byName.workspace_id : saved;
}

export function resolveHerdrSpaceLabel(
  workspaces: readonly HerdrWorkspaceGroup[],
  rawSpace?: string,
): string | undefined {
  const saved = rawSpace?.trim();
  if (!saved) return undefined;
  const hit = workspaces.find(
    (ws) =>
      ws.workspace_id === saved ||
      ws.workspace_id === `hc:${saved}` ||
      ws.name.toLowerCase() === saved.toLowerCase(),
  );
  return hit?.name ?? saved;
}

export function sanitizeHerdrRulePatch(
  rule: RouteRule,
  connectors: readonly ConnectorStatus[],
): RouteRule {
  const {
    herdrAgent: rawAgent,
    herdrModel: rawModel,
    herdrThinkingLevel: rawThinking,
    herdrSpace: rawSpace,
    herdrWorktree: rawWorktree,
    ...base
  } = rule;
  if (!isHerdrRuleAssignee(rule.assignee)) {
    return base;
  }
  const connector = herdrConnectorForAssignee(connectors, rule.assignee);
  const herdrAgent = rawAgent?.trim() || undefined;
  const modelCtrl = herdrRuleModelControl(connector, herdrAgent, rawModel);
  const herdrModel = herdrAgent && modelCtrl.mode !== "unsupported" ? (rawModel?.trim() || undefined) : undefined;
  const thinkingCtrl = herdrRuleThinkingControl(connector, herdrAgent, herdrModel, rawThinking);
  const candidateThinking = rawThinking?.trim().toLowerCase() || undefined;
  const herdrThinkingLevel =
    herdrAgent &&
    thinkingCtrl.mode === "select" &&
    candidateThinking &&
    thinkingCtrl.options.some((opt) => opt.value === candidateThinking)
      ? candidateThinking
      : undefined;
  const herdrSpace = rawSpace?.trim() || undefined;
  const herdrWorktree = rawWorktree === true ? true : undefined;
  return {
    ...base,
    ...(herdrAgent ? { herdrAgent } : {}),
    ...(herdrModel ? { herdrModel } : {}),
    ...(herdrThinkingLevel ? { herdrThinkingLevel } : {}),
    ...(herdrSpace ? { herdrSpace } : {}),
    ...(herdrWorktree ? { herdrWorktree } : {}),
  };
}

export function formatHerdrRuleDescription(
  rule: RouteRule,
  connectors: readonly ConnectorStatus[],
  workspaces: readonly HerdrWorkspaceGroup[],
): string {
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
  return [
    rule.match.keywords?.join("、"),
    rule.match.directory,
    rule.match.category,
    agentLabel,
    modelLabel,
    thinkingLabel,
    spaceLabel ? `空间 ${spaceLabel}` : undefined,
    rule.herdrWorktree ? "独立 worktree" : undefined,
    rule.confirmed ? "已确认" : "待确认",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function formatHerdrWorkAssigneeDetail(
  work: Work,
  assignment: Assignment | undefined,
  assigneeTitle: string,
  connectors: readonly ConnectorStatus[],
  workspaces: readonly HerdrWorkspaceGroup[],
  terminal?: string,
): string {
  const assignee = assignment?.assignee ?? work.herdrLaunch?.assignee;
  const connector = herdrConnectorForAssignee(connectors, assignee);
  const agentId = work.herdrLaunch?.agent ?? assignment?.brief.herdrAgent;
  const modelId = work.herdrLaunch?.model ?? assignment?.brief.herdrModel;
  const thinking = work.herdrLaunch?.thinkingLevel ?? assignment?.brief.herdrThinkingLevel;
  const spaceRef = work.herdrLaunch?.spaceName ?? resolveHerdrSpaceLabel(workspaces, work.herdrLaunch?.space ?? assignment?.brief.herdrSpace);
  const worktree = work.herdrLaunch?.worktree ?? assignment?.brief.herdrWorktree;

  const agentInfo = findHerdrAgentInfo(connector, agentId);
  const agentLabel = agentInfo?.name ?? agentId;
  const modelEntry = agentInfo?.modelCatalog?.find(
    (m) => m.id.toLowerCase() === (modelId ?? "").toLowerCase(),
  );
  const modelLabel = modelEntry?.label ?? modelId;
  const agentModelPart = agentLabel && modelLabel
    ? `${agentLabel} / ${modelLabel}`
    : agentLabel || modelLabel;

  return [
    assigneeTitle,
    agentModelPart,
    thinking ? formatHerdrThinkingLabel(thinking) : undefined,
    spaceRef ? `空间「${spaceRef}」` : undefined,
    worktree ? "worktree" : undefined,
    terminal ? `终端 ${terminal}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}
