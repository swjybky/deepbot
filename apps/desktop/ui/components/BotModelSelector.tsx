import { Text, View } from "nsh";
import type { BotAgentConfig, ExecutorSettings, LocalAgentId, LocalAgentStatus, ModelConfig, ReadonlyDeep } from "../../../../packages/agent/src/protocol";
import { Button } from "./Button";
import { FormField } from "./FormField";
import { Group, ListRow } from "./List";
import { SelectField, type SelectOption } from "./SelectField";

type ThinkingLevel = ExecutorSettings["thinkingLevel"];
const AGENT_THINKING_ORDER = ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AgentThinkingLevel = typeof AGENT_THINKING_ORDER[number];

const AGENT_THINKING_SET = new Set<string>(AGENT_THINKING_ORDER);
const AGENT_THINKING_TITLE: Record<AgentThinkingLevel, string> = {
  none: "关闭",
  off: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
};
const CUSTOM_THINKING_OPTIONS: SelectOption[] = [
  { value: "", title: "跟随默认" },
  { value: "off", title: "关闭" },
  { value: "minimal", title: "最低" },
  { value: "low", title: "低" },
  { value: "medium", title: "中" },
  { value: "high", title: "高" },
  { value: "xhigh", title: "很高" },
  { value: "max", title: "最高" },
];

export interface AgentModelFamily {
  id: string;
  title: string;
  levels: AgentThinkingLevel[];
  /** Exact concrete model ID per thinking level (preserves `-level` vs `[level]` syntax). */
  variants: Partial<Record<AgentThinkingLevel, string>>;
  /** Exact model ID when no thinking level is applied (e.g. `"default"` or bare `"opus"`). */
  baseModelId?: string;
}

export function parseAgentModelId(modelId: string): {
  familyId: string;
  level?: AgentThinkingLevel;
  format?: "dash" | "bracket";
} {
  const trimmed = modelId.trim();
  if (!trimmed || trimmed === "default") return { familyId: "default" };
  const bracketMatch = /^(.+)\[([A-Za-z0-9_-]+)\]$/.exec(trimmed);
  if (bracketMatch && bracketMatch[1] && bracketMatch[2] && AGENT_THINKING_SET.has(bracketMatch[2])) {
    return {
      familyId: bracketMatch[1],
      level: bracketMatch[2] as AgentThinkingLevel,
      format: "bracket",
    };
  }
  const lastDash = trimmed.lastIndexOf("-");
  if (lastDash > 0) {
    const suffix = trimmed.slice(lastDash + 1);
    if (AGENT_THINKING_SET.has(suffix)) {
      return {
        familyId: trimmed.slice(0, lastDash),
        level: suffix as AgentThinkingLevel,
        format: "dash",
      };
    }
  }
  return { familyId: trimmed };
}

function formatFamilySegment(segment: string): string {
  const parts = segment.split("-");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i]!;
    if (/^\d+$/.test(token) && i + 1 < parts.length && /^\d+$/.test(parts[i + 1]!) && out.length > 0 && !/gemini/i.test(parts[0]!)) {
      out.push(`${token}.${parts[i + 1]!}`);
      i++;
      continue;
    }
    if (/^gpt$/i.test(token)) {
      out.push("GPT");
    } else if (/^[a-z]/.test(token)) {
      out.push(token[0]!.toUpperCase() + token.slice(1));
    } else {
      out.push(token);
    }
  }
  return out.join(" ");
}

function formatFamilyTitle(familyId: string): string {
  if (familyId === "default") return "默认（跟随本机）";
  if (familyId.includes("/")) {
    const slash = familyId.indexOf("/");
    return `${familyId.slice(0, slash)} / ${formatFamilySegment(familyId.slice(slash + 1))}`;
  }
  return formatFamilySegment(familyId);
}

export function groupAgentModels(models: readonly string[], currentModel?: string): AgentModelFamily[] {
  const all = [...models];
  if (!all.includes("default")) all.unshift("default");
  if (currentModel?.trim() && !all.includes(currentModel.trim())) all.push(currentModel.trim());

  const byFamily = new Map<
    string,
    {
      id: string;
      levels: Set<AgentThinkingLevel>;
      variants: Partial<Record<AgentThinkingLevel, string>>;
      baseModelId?: string;
    }
  >();
  for (const raw of all) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const { familyId, level } = parseAgentModelId(trimmed);
    let entry = byFamily.get(familyId);
    if (!entry) {
      entry = { id: familyId, levels: new Set<AgentThinkingLevel>(), variants: {} };
      byFamily.set(familyId, entry);
    }
    if (level) {
      entry.levels.add(level);
      entry.variants[level] ??= trimmed;
    } else {
      entry.baseModelId ??= trimmed;
    }
  }

  return [...byFamily.values()].map((entry) => ({
    id: entry.id,
    title: formatFamilyTitle(entry.id),
    levels: AGENT_THINKING_ORDER.filter((lvl) => entry.levels.has(lvl)),
    variants: entry.variants,
    ...(entry.baseModelId !== undefined ? { baseModelId: entry.baseModelId } : {}),
  }));
}

function preferredLevel(levels: readonly AgentThinkingLevel[], current?: AgentThinkingLevel): AgentThinkingLevel | undefined {
  if (!levels.length) return undefined;
  if (current && levels.includes(current)) return current;
  if (levels.includes("high")) return "high";
  if (levels.includes("medium")) return "medium";
  return levels[0];
}

function resolveFamilyVariantId(family: AgentModelFamily, level: AgentThinkingLevel): string {
  return family.variants[level] ?? `${family.id}-${level}`;
}

export function isAgentModelUnavailable(
  agent: ReadonlyDeep<LocalAgentStatus> | undefined,
  modelId: string | undefined,
): boolean {
  const trimmed = modelId?.trim() ?? "";
  if (!trimmed || trimmed === "default" || !agent) return false;
  if (agent.unavailableModels?.includes(trimmed)) return true;
  const hasConcreteCatalog = agent.models.some((id) => id !== "default");
  if (hasConcreteCatalog && !agent.models.includes(trimmed)) return true;
  return false;
}

function isFamilyFullyUnavailable(
  agent: ReadonlyDeep<LocalAgentStatus> | undefined,
  family: AgentModelFamily,
): boolean {
  if (!agent || family.id === "default") return false;
  const candidates: string[] = [];
  if (family.baseModelId) candidates.push(family.baseModelId);
  for (const lvl of family.levels) candidates.push(resolveFamilyVariantId(family, lvl));
  if (candidates.length === 0) return isAgentModelUnavailable(agent, family.id);
  return candidates.every((id) => isAgentModelUnavailable(agent, id));
}

export interface BotModelSelectionPatch {
  modelConfigId?: string;
  agentConfig?: BotAgentConfig | null;
  thinkingLevel?: ThinkingLevel | null;
}

/**
 * Layered model/agent + thinking selector shared by Bot Configuration and Create Bot.
 * Layer 1: Custom models vs each supported local CLI agent (Antigravity, Claude Code, Codex) as peers.
 * Layer 2: Model list (custom API models or auto-loaded CLI agent model families).
 * Layer 3: Thinking level (per-Bot override for custom models, or model-supported levels for CLI agents).
 */
export function BotModelSelector(props: {
  layout: "form" | "group";
  testIdPrefix: string;
  modelConfigId: string;
  defaultModelConfigId: string;
  modelConfigs: readonly ReadonlyDeep<ModelConfig>[];
  localAgents: readonly ReadonlyDeep<LocalAgentStatus>[];
  agentConfig?: ReadonlyDeep<BotAgentConfig> | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
  showDefaultModelTag?: boolean;
  modelAccessibilityLabel?: string;
  refreshing?: boolean;
  onAutoRefresh?: (agentId: LocalAgentId) => void;
  onManualRefresh?: (agentId: LocalAgentId) => void;
  onChange: (patch: BotModelSelectionPatch) => void;
}) {
  const supportedAgents = () => props.localAgents.filter((a) => a.supported);
  const activeAgentId = (): LocalAgentId | undefined => props.agentConfig?.agentId;
  const activeAgent = () => {
    const id = activeAgentId();
    return id ? props.localAgents.find((a) => a.id === id) : undefined;
  };
  const engineValue = () => (activeAgentId() ? `agent:${activeAgentId()}` : "custom");

  const engineOptions = (): SelectOption[] => {
    const list: SelectOption[] = [{ value: "custom", title: "自定义模型" }];
    for (const agent of supportedAgents()) {
      list.push({
        value: `agent:${agent.id}`,
        title: agent.installed ? agent.name : `${agent.name}（未安装）`,
      });
    }
    const currentId = activeAgentId();
    if (currentId && !list.some((opt) => opt.value === `agent:${currentId}`)) {
      list.push({ value: `agent:${currentId}`, title: currentId === "antigravity" ? "反重力" : currentId });
    }
    return list;
  };

  const agentFamilies = () => {
    const agent = activeAgent();
    return groupAgentModels(agent?.models ?? ["default"], props.agentConfig?.model);
  };

  const parsedCurrentAgentModel = () => parseAgentModelId(props.agentConfig?.model ?? "default");
  const currentAgentFamily = () =>
    agentFamilies().find((f) => f.id === parsedCurrentAgentModel().familyId) ?? agentFamilies()[0];
  const currentModelUnavailable = () =>
    Boolean(activeAgentId()) && isAgentModelUnavailable(activeAgent(), props.agentConfig?.model);
  const catalogDegraded = () => Boolean(activeAgentId() && activeAgent()?.catalogDegraded);
  const canRefreshCatalog = () => Boolean(activeAgentId() && (props.onManualRefresh || props.onAutoRefresh));

  const triggerManualRefresh = () => {
    const id = activeAgentId();
    if (!id) return;
    if (props.onManualRefresh) props.onManualRefresh(id);
    else props.onAutoRefresh?.(id);
  };

  const modelOptions = (): SelectOption[] => {
    if (activeAgentId()) {
      const agent = activeAgent();
      const selectedFamilyId = parsedCurrentAgentModel().familyId;
      const currentBad = currentModelUnavailable();
      return agentFamilies().map((f) => {
        const unavailable =
          (currentBad && f.id === selectedFamilyId) || isFamilyFullyUnavailable(agent, f);
        return {
          value: f.id,
          title: unavailable ? `${f.title}（当前不可用）` : f.title,
        };
      });
    }
    return props.modelConfigs.map((c) => ({
      value: c.id,
      title: c.name + (props.showDefaultModelTag && c.id === props.defaultModelConfigId ? "（默认）" : ""),
    }));
  };

  const modelValue = () => (activeAgentId() ? (currentAgentFamily()?.id ?? "default") : props.modelConfigId);

  const thinkingOptions = (): SelectOption[] => {
    if (activeAgentId()) {
      const agent = activeAgent();
      const family = currentAgentFamily();
      if (!family) return [];
      const opts: SelectOption[] = [];
      if (family.baseModelId !== undefined && family.levels.length > 0) {
        const baseUnavailable = family.baseModelId !== "default" && isAgentModelUnavailable(agent, family.baseModelId);
        opts.push({
          value: "",
          title: baseUnavailable ? "默认（当前不可用）" : "默认（跟随本机）",
        });
      }
      for (const lvl of family.levels) {
        const variantId = resolveFamilyVariantId(family, lvl);
        const unavailable = isAgentModelUnavailable(agent, variantId);
        opts.push({
          value: lvl,
          title: unavailable ? `${AGENT_THINKING_TITLE[lvl]}（当前不可用）` : AGENT_THINKING_TITLE[lvl],
        });
      }
      return opts;
    }
    return CUSTOM_THINKING_OPTIONS;
  };

  const thinkingValue = () => {
    if (activeAgentId()) {
      const parsed = parsedCurrentAgentModel();
      const family = currentAgentFamily();
      const levels = family?.levels ?? [];
      if (!parsed.level && family?.baseModelId !== undefined) return "";
      return preferredLevel(levels, parsed.level) ?? "";
    }
    return props.thinkingLevel ?? "";
  };

  const showThinking = () => !activeAgentId() || (currentAgentFamily()?.levels.length ?? 0) > 0;

  const onEngineChange = (next: string) => {
    if (next === "custom") {
      props.onChange({ agentConfig: null });
      return;
    }
    if (next.startsWith("agent:")) {
      const agentId = next.slice("agent:".length) as LocalAgentId;
      const target = props.localAgents.find((a) => a.id === agentId);
      const families = groupAgentModels(target?.models ?? ["default"]);
      const firstConcrete = families.find((f) => f.id !== "default");
      let nextModel = "default";
      if (firstConcrete) {
        const lvl = preferredLevel(firstConcrete.levels);
        nextModel = lvl
          ? resolveFamilyVariantId(firstConcrete, lvl)
          : (firstConcrete.baseModelId ?? firstConcrete.id);
      }
      props.onChange({ agentConfig: { agentId, model: nextModel } });
    }
  };

  const onModelChange = (next: string) => {
    const agentId = activeAgentId();
    if (!agentId) {
      props.onChange({ modelConfigId: next, agentConfig: null });
      return;
    }
    const family = agentFamilies().find((f) => f.id === next);
    if (!family) {
      props.onChange({ agentConfig: { agentId, model: next } });
      return;
    }
    const currentLevel = parsedCurrentAgentModel().level;
    if (currentLevel && family.variants[currentLevel]) {
      props.onChange({ agentConfig: { agentId, model: family.variants[currentLevel]! } });
      return;
    }
    if (family.id === "default" && family.baseModelId !== undefined) {
      props.onChange({ agentConfig: { agentId, model: family.baseModelId } });
      return;
    }
    const lvl = preferredLevel(family.levels, currentLevel);
    const resolved = lvl ? resolveFamilyVariantId(family, lvl) : (family.baseModelId ?? family.id);
    props.onChange({ agentConfig: { agentId, model: resolved } });
  };

  const onThinkingChange = (next: string) => {
    const agentId = activeAgentId();
    if (!agentId) {
      props.onChange({ thinkingLevel: next ? (next as ThinkingLevel) : null });
      return;
    }
    const family = currentAgentFamily();
    if (!family) return;
    if (!next) {
      if (family.baseModelId !== undefined) {
        props.onChange({ agentConfig: { agentId, model: family.baseModelId } });
      }
      return;
    }
    const resolved = resolveFamilyVariantId(family, next as AgentThinkingLevel);
    props.onChange({ agentConfig: { agentId, model: resolved } });
  };

  const renderRefreshButton = () => (
    <If when={canRefreshCatalog() && (currentModelUnavailable() || catalogDegraded())}>
      <Button
        size="sm"
        variant="ghost"
        label={props.refreshing ? "刷新中" : "刷新模型"}
        disabled={props.refreshing}
        onPress={triggerManualRefresh}
        testID={`${props.testIdPrefix}-model-refresh`}
      />
    </If>
  );

  const renderStatusText = () => (
    <If when={currentModelUnavailable() || catalogDegraded()}>
      <If
        when={currentModelUnavailable()}
        else={
          <Text class="text-caption text-muted-foreground" testID={`${props.testIdPrefix}-catalog-degraded`}>
            {activeAgent()?.reason ?? "模型列表刷新异常，暂时沿用上次可用列表"}
          </Text>
        }
      >
        <Text class="text-caption text-destructive" testID={`${props.testIdPrefix}-model-warning`}>
          当前模型不可用或已下线，请刷新或切换其他模型
        </Text>
      </If>
    </If>
  );

  const isForm = props.layout === "form";
  const engineSelect = () => (
    <SelectField
      form={isForm}
      accessibilityLabel={isForm ? "Bot 模型来源" : "模型来源"}
      value={engineValue()}
      options={engineOptions()}
      onChange={onEngineChange}
      testID={`${props.testIdPrefix}-engine`}
    />
  );
  const modelSelect = () => (
    <SelectField
      form={isForm}
      accessibilityLabel={props.modelAccessibilityLabel ?? (isForm ? "Bot 模型配置" : "选择模型")}
      value={modelValue()}
      options={modelOptions()}
      onChange={onModelChange}
      testID={`${props.testIdPrefix}-model`}
    />
  );
  const thinkingSelect = () => (
    <SelectField
      form={isForm}
      accessibilityLabel={isForm ? "Bot 思考等级" : "思考等级"}
      value={thinkingValue()}
      options={thinkingOptions()}
      onChange={onThinkingChange}
      testID={`${props.testIdPrefix}-thinking`}
    />
  );

  if (!isForm) {
    return (
      <Group>
        <ListRow title="模型来源" trailing={engineSelect()} />
        <ListRow title="模型" trailing={modelSelect()} />
        <If when={currentModelUnavailable() || catalogDegraded()}>
          <View
            class="w-full min-w-0 gap-1 px-[18px] pb-2 pt-0.5"
            testID={currentModelUnavailable() ? `${props.testIdPrefix}-model-warning-row` : `${props.testIdPrefix}-catalog-degraded-row`}
          >
            {renderStatusText()}
            <If when={canRefreshCatalog()}>
              <View class="flex-row justify-end">{renderRefreshButton()}</View>
            </If>
          </View>
        </If>
        <If when={showThinking()}>
          <ListRow title="思考等级" trailing={thinkingSelect()} />
        </If>
      </Group>
    );
  }

  return (
    <>
      <FormField label="模型来源">{engineSelect()}</FormField>
      <View class="w-full min-w-0 gap-1.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-caption text-muted-foreground">
            {activeAgentId() ? `${activeAgent()?.name ?? "智能体"}模型` : "自定义模型"}
          </Text>
          {renderRefreshButton()}
        </View>
        {modelSelect()}
        {renderStatusText()}
      </View>
      <If when={showThinking()}>
        <FormField label="思考等级">{thinkingSelect()}</FormField>
      </If>
    </>
  );
}
