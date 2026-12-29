import { computed, effect, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import type {
  BloubExpressionId,
  BloubMaterialId,
  BloubViewId,
  BotAgentConfig,
  ExecutorSettings,
} from "../../../../../packages/agent/src/protocol";
import { errorMessage } from "../../../../../packages/agent/src/wire-values";
import { AutoField, BotAvatar, BotModelSelector, Button, Icon, IconButton, Modal, ModalHeader, Pressable, Switch, TextField } from "../../components";
import { pickFolder } from "../../services/folder-picker";
import { botDutySummary, currentBot, currentRuntimeBot, setTaskEnabled, shapeOf, teams, teamsOfBot } from "../../state/bots";
import { notify } from "../../state/feedback";
import { herdrWorkspaces } from "../../state/herdr";
import { ensureLocalAgentModelsLoaded, localAgentRefreshing, refreshLocalAgentModels } from "../../state/local-agents";
import { assigneeOptions, command, requestId, requestStatus, runtime, type RouteRule, type RuntimeBot, type Work } from "../../state/runtime";
import { sharedBotLabel } from "../../state/sharing";
import { botConfiguration, closeModal, modal, openBotConfiguration, openShareBot, openSupervisorMembers, openTeamManagement } from "../../state/ui";
import { BotAvatarModal } from "./BotAvatarModal";
import { BotInstructionsModal } from "./BotInstructionsModal";
import { BotSkillsModal } from "./BotSkillsModal";
import {
  canStepBotConcurrency,
  folderDisplayName,
  stepBotConcurrency,
  summarizeAutomation,
  summarizeBotModel,
  summarizeBotSkills,
  summarizeInstructions,
} from "./config-model";
import { sanitizeHerdrRulePatch } from "./herdr-rule-model";
import { formatRoutineCompactCard } from "./routine-draft";
import { RoutineConfiguration } from "./RoutineConfiguration";
import { formatRuleCompactTarget, formatRuleCompactTrigger } from "./rule-draft";
import { RuleConfiguration } from "./RuleConfiguration";

const tabular = { fontVariant: "tabular-nums" } as const;

type BotPatch = Partial<Pick<RuntimeBot, "name" | "shape" | "color" | "instructions" | "modelConfigId" | "maxConcurrent" | "folders">> & {
  avatarStyle?: string | null;
  avatarExpression?: BloubExpressionId | null;
  avatarMaterial?: BloubMaterialId | null;
  avatarView?: BloubViewId | null;
  avatarImage?: string | null;
  agentConfig?: BotAgentConfig | null;
  thinkingLevel?: ExecutorSettings["thinkingLevel"] | null;
};

function updateBotById(botId: string, patch: BotPatch) {
  const bot = runtime().bots.find((item) => item.id === botId);
  if (bot) command({ type: "bot.upsert", bot: { id: bot.id, name: bot.name, ...patch } });
}

export function BotConfiguration() {
  const update = (patch: BotPatch) => {
    const bot = currentRuntimeBot();
    if (bot) command({ type: "bot.upsert", bot: { id: bot.id, name: bot.name, ...patch } });
  };

  const modelExpanded = signal(false);
  const folder = signal("");
  const pickingFolder = signal(false);
  const pendingRuleToggles = signal<Record<string, { enabled: boolean; requestId: string }>>({});
  let lastBotId = untracked(currentRuntimeBot)?.id ?? "";
  effect(() => {
    const id = currentRuntimeBot()?.id ?? "";
    if (id !== lastBotId) {
      lastBotId = id;
      modelExpanded.set(false);
      folder.set("");
      pendingRuleToggles.set({});
    }
  });

  effect(() => {
    const current = pendingRuleToggles();
    const ruleIds = Object.keys(current);
    if (ruleIds.length === 0) return;
    let dirty = false;
    const next = { ...current };
    for (const ruleId of ruleIds) {
      const entry = current[ruleId]!;
      const status = requestStatus(entry.requestId);
      if (!status || status.status === "pending") continue;
      delete next[ruleId];
      dirty = true;
      if (status.status === "failed") {
        const target = untracked(() => runtime().rules.find((r) => r.id === ruleId));
        notify(
          "error",
          `切换规矩${target ? `「${target.name}」` : ""}失败：${status.message}`,
          entry.requestId,
        );
      }
    }
    if (dirty) untracked(() => pendingRuleToggles.set(next));
  });

  const folders = () => currentRuntimeBot()?.folders ?? [];
  const addFolderPath = (raw: string) => {
    const path = raw.trim();
    if (!path) return;
    update({ folders: [...new Set([...folders(), path])] });
  };
  const addFolder = () => {
    const path = folder().trim();
    if (!path) return;
    addFolderPath(path);
    folder.set("");
  };
  const pickAndAddFolder = async () => {
    if (pickingFolder()) return;
    pickingFolder.set(true);
    try {
      const selected = await pickFolder("选择关联文件夹");
      if (selected?.trim()) addFolderPath(selected);
    } catch (error) {
      notify("error", errorMessage(error, "无法打开文件夹选择器"));
    } finally {
      pickingFolder.set(false);
    }
  };

  const members = computed(() => {
    const list = runtime().bots;
    return (currentRuntimeBot()?.memberBotIds ?? []).flatMap((id) => {
      const member = list.find((b) => b.id === id);
      return member ? [member] : [];
    });
  });

  const botTeams = computed(() => {
    const bot = currentRuntimeBot();
    return bot ? teamsOfBot(teams(), bot.id) : [];
  });

  const shareSummary = computed(() => sharedBotLabel(currentBot()) || "未对外分享");

  const instructionsSummary = computed(() => summarizeInstructions(currentRuntimeBot()?.instructions));

  const modelSummary = computed(() => {
    const bot = currentRuntimeBot();
    return summarizeBotModel({
      modelConfigId: bot?.modelConfigId ?? "",
      modelConfigs: runtime().modelConfigs,
      localAgents: runtime().localAgents ?? [],
      agentConfig: bot?.agentConfig,
      thinkingLevel: bot?.thinkingLevel,
    });
  });

  const concurrency = computed(() => canStepBotConcurrency(currentRuntimeBot()?.maxConcurrent));

  const skillsSummary = computed(() =>
    summarizeBotSkills(runtime().skills ?? [], currentRuntimeBot()?.skillIds),
  );

  const automation = computed(() => {
    const bot = currentRuntimeBot();
    return summarizeAutomation(runtime().rules, runtime().routines, bot?.id ?? "");
  });

  const botRules = computed(() => {
    const id = currentRuntimeBot()?.id ?? "";
    return runtime().rules.filter((rule) => rule.botId === id);
  });

  const previewRules = computed(() => botRules().slice(0, 3));

  const botRoutines = computed(() => {
    const id = currentRuntimeBot()?.id ?? "";
    const own = runtime().routines.filter((routine) => routine.botId === id);
    const active = own.filter((r) => !r.settlement);
    const settled = own.filter((r) => Boolean(r.settlement));
    return [...active, ...settled];
  });

  const previewRoutines = computed(() => botRoutines().slice(0, 3));

  const worksById = computed(() => {
    const id = currentRuntimeBot()?.id ?? "";
    const map = new Map<string, Work>();
    for (const work of runtime().works) {
      if (work.ownerBotId === id) map.set(work.id, work);
    }
    return map;
  });

  const assigneeTitle = (assignee: string) =>
    assigneeOptions().find((opt) => opt.value === assignee)?.title ?? assignee;

  const isRuleEffectiveEnabled = (rule: RouteRule): boolean => {
    const optimistic = pendingRuleToggles()[rule.id];
    if (optimistic) return optimistic.enabled;
    return rule.enabled && rule.confirmed;
  };

  const toggleRuleQuick = (rule: RouteRule, nextEnabled: boolean) => {
    const reqId = requestId();
    pendingRuleToggles.set({
      ...untracked(pendingRuleToggles),
      [rule.id]: { enabled: nextEnabled, requestId: reqId },
    });
    const nextRule = sanitizeHerdrRulePatch(
      { ...rule, enabled: nextEnabled, confirmed: true },
      runtime().connectors,
    );
    command({ type: "rule.upsert", rule: nextRule }, reqId);
  };

  return (
    <View class="w-full min-w-0 self-stretch gap-3.5" testID="bot-configuration">
      <If when={currentRuntimeBot()}>
        {(bot) => (
          <>
            {/* Group 1: 身份与基础 */}
            <View class="gap-2" testID="bot-config-group-identity">
              <View class="flex-row items-center justify-between gap-2 px-0.5">
                <Text role="header" class="text-caption font-semibold text-faint-foreground">身份与基础</Text>
                <Pressable
                  onPress={() => openBotConfiguration("avatar")}
                  testID="bot-config-avatar-open"
                  accessibilityLabel="打开形象工坊"
                  class="flex-row items-center gap-0.5 rounded-control px-1.5 py-0.5 hover:bg-chip active:bg-nav-active"
                >
                  <Text class="text-caption font-medium text-muted-foreground">形象工坊</Text>
                  <Icon name="chevronRight" size={12} color={token("muted-foreground")} />
                </Pressable>
              </View>

              <View class="rounded-row border border-border-subtle bg-card">
                <View class="flex-row items-center gap-2.5 px-3 py-2.5" testID="bot-config-identity-card">
                  <Pressable
                    onPress={() => openBotConfiguration("avatar")}
                    testID="bot-config-avatar-trigger"
                    accessibilityLabel="定制 Bot 形象与主题色"
                    tooltip="点击打开形象工坊"
                    class="relative shrink-0 rounded-full p-0.5 hover:bg-secondary active:bg-chip"
                  >
                    <BotAvatar
                      shape={shapeOf(bot().shape, bot().id)}
                      color={bot().color}
                      style={bot().avatarStyle}
                      expression={bot().avatarExpression}
                      material={bot().avatarMaterial}
                      view={bot().avatarView}
                      image={bot().avatarImage}
                      size={40}
                      mood="awake"
                      seed={bot().id}
                    />
                    <View
                      testID="bot-config-color-dot"
                      class="absolute bottom-0 right-0 size-3 rounded-full border-2 border-card"
                      style={{ backgroundColor: bot().color }}
                    />
                  </Pressable>
                  <View class="min-w-0 flex-1">
                    <AutoField
                      hideLabel
                      identity={bot().id}
                      label="名字"
                      value={bot().name}
                      onCommit={(name) => update({ name })}
                      testID="bot-config-name"
                    />
                  </View>
                </View>

                <Pressable
                  onPress={() => openBotConfiguration("instructions")}
                  testID="bot-config-instructions"
                  accessibilityLabel="编辑人设与工作要求"
                  class="gap-1 border-t border-divider px-3 py-2.5 hover:bg-secondary active:bg-chip"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 line-clamp-1 text-label font-medium text-foreground">
                      人设与工作要求
                    </Text>
                    <View class="shrink-0 flex-row items-center gap-1">
                      <Text
                        style={tabular}
                        class="text-[11px] text-faint-foreground"
                        testID="bot-config-instructions-summary-count"
                      >
                        {instructionsSummary().empty ? "未设置" : `${instructionsSummary().charCount} 字`}
                      </Text>
                      <Icon name="chevronRight" size={13} color={token("faint-foreground")} />
                    </View>
                  </View>
                  <Text
                    class="line-clamp-3 text-caption text-muted-foreground"
                    testID="bot-config-instructions-preview"
                  >
                    {instructionsSummary().empty
                      ? "未设置人设，点击编写 Bot 的职责与工作要求"
                      : instructionsSummary().preview}
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* Group 2: 模型与执行 */}
            <View class="gap-2" testID="bot-config-group-execution">
              <View class="flex-row items-center justify-between gap-2 px-0.5">
                <Text role="header" class="text-caption font-semibold text-faint-foreground">模型与执行</Text>
              </View>

              <View class="rounded-row border border-border-subtle bg-card">
                <Pressable
                  onPress={() => modelExpanded.set(!modelExpanded())}
                  testID="bot-config-model-summary"
                  accessibilityLabel="切换模型来源、模型与思考等级"
                  class="flex-row items-center gap-2.5 px-3 py-2.5 hover:bg-secondary active:bg-chip"
                >
                  <View class="size-8 shrink-0 items-center justify-center rounded-field bg-surface-subtle">
                    <Icon name="model" size={15} color={token("icon-foreground")} />
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text
                      class={`line-clamp-1 text-label font-medium ${modelSummary().unavailable ? "text-destructive" : "text-foreground"}`}
                      testID="bot-config-model-summary-title"
                    >
                      {modelSummary().modelLabel}
                    </Text>
                    <Text
                      class="line-clamp-1 text-caption text-muted-foreground"
                      testID="bot-config-model-summary-meta"
                    >
                      {modelSummary().thinkingLabel
                        ? `${modelSummary().engineLabel} · 思考 ${modelSummary().thinkingLabel}`
                        : modelSummary().engineLabel}
                    </Text>
                  </View>
                  <View class="shrink-0">
                    <Icon
                      name={modelExpanded() ? "chevronUp" : "chevronDown"}
                      size={14}
                      color={token("faint-foreground")}
                    />
                  </View>
                </Pressable>

                <If when={!modelExpanded() && (modelSummary().unavailable || modelSummary().degraded)}>
                  <View
                    class={`gap-1.5 border-t border-divider px-3 py-2 ${modelSummary().unavailable ? "bg-feedback-error-bg/60" : "bg-surface-subtle/50"}`}
                  >
                    <If
                      when={modelSummary().unavailable}
                      else={
                        <Text class="text-caption text-muted-foreground" testID="bot-config-catalog-degraded">
                          {modelSummary().degradedReason ?? "模型列表刷新异常，暂时沿用上次可用列表"}
                        </Text>
                      }
                    >
                      <Text class="text-caption text-destructive" testID="bot-config-model-warning">
                        当前模型不可用或已下线，请刷新或切换其他模型
                      </Text>
                    </If>
                    <If when={Boolean(modelSummary().agentId)}>
                      <View class="flex-row justify-end">
                        <Button
                          size="sm"
                          variant="ghost"
                          label={localAgentRefreshing(modelSummary().agentId) ? "刷新中" : "刷新模型"}
                          disabled={localAgentRefreshing(modelSummary().agentId)}
                          onPress={() => {
                            const id = modelSummary().agentId;
                            if (id) refreshLocalAgentModels(id);
                          }}
                          testID="bot-config-model-refresh"
                        />
                      </View>
                    </If>
                  </View>
                </If>

                <If when={modelExpanded()}>
                  <View
                    class="gap-2.5 border-t border-divider bg-surface-subtle/55 px-3 py-3"
                    testID="bot-config-model-drawer"
                  >
                    <BotModelSelector
                      layout="form"
                      testIdPrefix="bot-config"
                      modelConfigId={bot().modelConfigId}
                      defaultModelConfigId={runtime().defaultModelConfigId}
                      modelConfigs={runtime().modelConfigs}
                      localAgents={runtime().localAgents ?? []}
                      agentConfig={bot().agentConfig}
                      thinkingLevel={bot().thinkingLevel}
                      modelAccessibilityLabel="Bot 模型配置"
                      refreshing={localAgentRefreshing(bot().agentConfig?.agentId)}
                      onAutoRefresh={ensureLocalAgentModelsLoaded}
                      onManualRefresh={refreshLocalAgentModels}
                      onChange={(patch) => update(patch)}
                    />
                  </View>
                </If>

                <View
                  class="flex-row items-center justify-between gap-2 border-t border-divider px-3 py-2.5"
                  testID="bot-config-max-concurrent"
                >
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="line-clamp-1 text-label font-medium text-foreground">事项并发上限</Text>
                    <Text class="line-clamp-1 text-caption text-muted-foreground">同时运行的最大事项数</Text>
                  </View>
                  <View class="shrink-0 flex-row items-center rounded-field border border-border-subtle bg-surface-subtle p-0.5">
                    <Pressable
                      disabled={!concurrency().canDec}
                      onPress={() => update({ maxConcurrent: stepBotConcurrency(bot().maxConcurrent, -1) })}
                      accessibilityLabel="减少事项并发上限"
                      testID="bot-config-max-concurrent-dec"
                      class="size-7 items-center justify-center rounded-control hover:bg-card active:bg-chip disabled:opacity-40"
                    >
                      <Text class="text-body font-medium text-foreground">−</Text>
                    </Pressable>
                    <Text
                      style={tabular}
                      class="min-w-[28px] text-center text-label font-semibold text-foreground"
                      testID="bot-config-max-concurrent-value"
                    >
                      {String(concurrency().value)}
                    </Text>
                    <Pressable
                      disabled={!concurrency().canInc}
                      onPress={() => update({ maxConcurrent: stepBotConcurrency(bot().maxConcurrent, 1) })}
                      accessibilityLabel="增加事项并发上限"
                      testID="bot-config-max-concurrent-inc"
                      class="size-7 items-center justify-center rounded-control hover:bg-card active:bg-chip disabled:opacity-40"
                    >
                      <Text class="text-body font-medium text-foreground">+</Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            </View>

            {/* Group 3: 能力与目录 */}
            <View class="gap-2" testID="bot-config-group-capabilities">
              <View class="flex-row items-center justify-between gap-2 px-0.5">
                <Text role="header" class="text-caption font-semibold text-faint-foreground">能力与目录</Text>
              </View>

              <View class="rounded-row border border-border-subtle bg-card">
                <Pressable
                  onPress={() => openBotConfiguration("skills")}
                  testID="bot-config-skills"
                  accessibilityLabel="配置 Bot 共享技能"
                  class="gap-2 px-3 py-2.5 hover:bg-secondary active:bg-chip"
                >
                  <View class="flex-row items-center gap-2.5">
                    <View class="size-8 shrink-0 items-center justify-center rounded-field bg-surface-subtle">
                      <Icon name="skill" size={15} color={token("icon-foreground")} />
                    </View>
                    <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                      <Text class="text-label font-medium text-foreground">共享技能</Text>
                      <View class="rounded-full bg-surface-subtle px-1.5 py-0.5" testID="bot-config-skills-count">
                        <Text
                          style={tabular}
                          class="text-[11px] font-medium text-muted-foreground"
                        >
                          {`${skillsSummary().enabledCount}/${skillsSummary().totalCount}`}
                        </Text>
                      </View>
                      <If when={skillsSummary().issueCount > 0}>
                        <View class="rounded-full bg-feedback-warning-bg px-1.5 py-0.5" testID="bot-config-skills-issues">
                          <Text
                            style={tabular}
                            class="text-[11px] font-medium text-feedback-warning"
                          >
                            {`${skillsSummary().issueCount} 异常`}
                          </Text>
                        </View>
                      </If>
                    </View>
                    <View class="shrink-0">
                      <Icon name="chevronRight" size={14} color={token("faint-foreground")} />
                    </View>
                  </View>

                  <If
                    when={skillsSummary().enabledChips.length > 0}
                    else={
                      <Text class="line-clamp-1 text-caption text-muted-foreground">
                        {skillsSummary().emptyCatalog
                          ? "暂无共享技能，点击管理技能库"
                          : skillsSummary().issueCount > 0
                            ? "存在异常或失效技能，点击处理"
                            : "未启用技能，点击配置"}
                      </Text>
                    }
                  >
                    <View class="flex-row flex-wrap items-center gap-1.5" testID="bot-config-skills-chips">
                      <Each of={skillsSummary().enabledChips} key={(skill) => skill.id}>
                        {(skill) => (
                          <View
                            class="max-w-full rounded-md bg-surface-subtle px-2 py-0.5"
                            testID={`bot-config-skill-chip-${skill().id}`}
                          >
                            <Text class="line-clamp-1 text-[11px] text-foreground">{skill().name}</Text>
                          </View>
                        )}
                      </Each>
                      <If when={skillsSummary().overflowCount > 0}>
                        <View
                          class="rounded-md bg-surface-subtle px-1.5 py-0.5"
                          testID="bot-config-skills-overflow"
                        >
                          <Text style={tabular} class="text-[11px] font-medium text-muted-foreground">
                            {`+${skillsSummary().overflowCount}`}
                          </Text>
                        </View>
                      </If>
                    </View>
                  </If>
                </Pressable>
              </View>

              <View class="gap-1.5 pt-0.5">
                <View class="flex-row items-center justify-between gap-2 px-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-caption font-medium text-faint-foreground">关联文件夹</Text>
                    <Text style={tabular} class="text-[11px] font-medium text-faint-foreground">
                      {String(bot().folders.length)}
                    </Text>
                  </View>
                  <Pressable
                    onPress={() => { void pickAndAddFolder(); }}
                    disabled={pickingFolder()}
                    testID="bot-folder-pick"
                    accessibilityLabel="添加关联文件夹"
                    class="flex-row items-center gap-1 rounded-control px-1.5 py-0.5 hover:bg-chip active:bg-nav-active disabled:opacity-50"
                  >
                    <Icon name="plus" size={12} color={token("muted-foreground")} />
                    <Text class="text-caption font-medium text-muted-foreground">
                      {pickingFolder() ? "选择中…" : "添加"}
                    </Text>
                  </Pressable>
                </View>

                <View class="rounded-row border border-border-subtle bg-card" testID="bot-config-folders">
                  {/* 只读系统目录 */}
                  <View testID="bot-config-system-folders">
                    <View class="flex-row items-center gap-2.5 px-3 py-2">
                      <View class="size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
                        <Icon name="lock" size={13} color={token("muted-foreground")} />
                      </View>
                      <View class="min-w-0 flex-1 gap-0.5">
                        <View class="flex-row items-center gap-1.5">
                          <Text class="text-label font-medium text-foreground">工作区</Text>
                          <View class="rounded-md bg-surface-subtle px-1.5 py-0.5">
                            <Text class="text-[10px] font-medium text-muted-foreground">只读</Text>
                          </View>
                        </View>
                        <Text class="line-clamp-1 font-mono text-[11px] text-muted-foreground">{bot().workspace}</Text>
                      </View>
                    </View>

                    <View class="flex-row items-center gap-2.5 border-t border-divider px-3 py-2">
                      <View class="size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
                        <Icon name="lock" size={13} color={token("muted-foreground")} />
                      </View>
                      <View class="min-w-0 flex-1 gap-0.5">
                        <View class="flex-row items-center gap-1.5">
                          <Text class="text-label font-medium text-foreground">公共文件夹</Text>
                          <View class="rounded-md bg-surface-subtle px-1.5 py-0.5">
                            <Text class="text-[10px] font-medium text-muted-foreground">只读</Text>
                          </View>
                        </View>
                        <Text class="line-clamp-1 font-mono text-[11px] text-muted-foreground">
                          {runtime().sharedFolder}
                        </Text>
                      </View>
                    </View>
                  </View>

                  <If when={Boolean(bot().detachedFolders?.length)}>
                    <View
                      class="gap-0.5 border-t border-divider bg-feedback-warning-bg/75 px-3 py-2"
                      testID="bot-detached-folders"
                    >
                      <Text class="text-caption font-medium text-feedback-warning">已分离原主机目录（仅参考）</Text>
                      <Text class="line-clamp-2 font-mono text-[11px] text-feedback-warning">
                        {bot().detachedFolders!.join("，")}
                      </Text>
                    </View>
                  </If>

                  {/* 关联项目目录 */}
                  <View class="border-t border-divider" testID="bot-config-project-folders">
                    <Each of={bot().folders} key={(path: string) => path}>
                      {(path, index) => (
                        <View
                          class={`flex-row items-center gap-2.5 px-3 py-2 ${index() > 0 ? "border-t border-divider" : ""}`}
                        >
                          <View class="size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
                            <Icon name="folder" size={13} color={token("icon-foreground")} />
                          </View>
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="line-clamp-1 text-label font-medium text-foreground">
                              {folderDisplayName(path())}
                            </Text>
                            <Text class="line-clamp-1 font-mono text-[11px] text-muted-foreground">{path()}</Text>
                          </View>
                          <IconButton
                            icon="trash"
                            variant="ghost"
                            label={`移除 ${path()}`}
                            onPress={() => update({ folders: folders().filter((p) => p !== path()) })}
                            testID={`bot-folder-remove-${path()}`}
                          />
                        </View>
                      )}
                    </Each>
                    <If when={bot().folders.length === 0}>
                      <View class="px-3 py-2.5">
                        <Text class="text-caption text-muted-foreground">
                          暂无关联文件夹，点右上角「添加」选择或下方手填路径
                        </Text>
                      </View>
                    </If>
                  </View>

                  {/* 手动输入路径回退入口 */}
                  <View class="flex-row items-center gap-1.5 border-t border-divider bg-surface-subtle/40 px-2.5 py-2">
                    <View class="min-w-0 flex-1">
                      <TextField
                        value={folder()}
                        onChange={(v) => folder.set(v)}
                        onSubmit={addFolder}
                        accessibilityLabel="关联文件夹路径"
                        placeholder="或手动输入绝对路径"
                        testID="bot-folder-input"
                      />
                    </View>
                    <IconButton
                      icon="plus"
                      label="关联文件夹"
                      disabled={!folder().trim()}
                      onPress={addFolder}
                      testID="bot-folder-add"
                    />
                  </View>
                </View>
              </View>
            </View>

            {/* Group 4: 派工自动化、协作与权限 */}
            <View class="gap-3" testID="bot-config-group-automation-collab">
              {/* 派工规矩紧凑摘要卡片组 */}
              <View class="gap-1.5" testID="bot-config-rules-section">
                <View class="flex-row items-center justify-between gap-2 px-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text role="header" class="text-caption font-semibold text-faint-foreground">派工规矩</Text>
                    <If when={botRules().length > 0}>
                      <Text
                        style={tabular}
                        testID="bot-config-rules-count"
                        class="text-[11px] font-medium text-faint-foreground"
                      >
                        {`${automation().rulesEnabled}/${automation().rulesTotal} 启用`}
                      </Text>
                    </If>
                  </View>
                  <Pressable
                    onPress={() => openBotConfiguration("rules", { createNew: true })}
                    testID="bot-config-rules-new"
                    accessibilityLabel="新建派工规矩"
                    class="flex-row items-center gap-1 rounded-control px-1.5 py-0.5 hover:bg-chip active:bg-nav-active"
                  >
                    <Icon name="plus" size={12} color={token("muted-foreground")} />
                    <Text class="text-caption font-medium text-muted-foreground">新建</Text>
                  </Pressable>
                </View>

                <If
                  when={botRules().length > 0}
                  else={
                    <View class="items-start gap-2 rounded-row border border-dashed border-input bg-card px-3 py-3">
                      <Text class="text-caption text-muted-foreground">
                        按关键词、目录或类别自动指定默认派活对象
                      </Text>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="plus"
                        label="新建第一条规矩"
                        onPress={() => openBotConfiguration("rules", { createNew: true })}
                        testID="bot-config-rules"
                      />
                    </View>
                  }
                >
                  <View class="rounded-row border border-border-subtle bg-card" testID="bot-config-rules-card">
                    <Each of={previewRules()} key={(r) => r.id}>
                      {(rule, index) => {
                        const enabled = () => isRuleEffectiveEnabled(rule());
                        const trigger = () => formatRuleCompactTrigger(rule());
                        const target = () =>
                          formatRuleCompactTarget(
                            rule(),
                            assigneeTitle(rule().assignee),
                            runtime().connectors,
                            herdrWorkspaces(),
                          );
                        return (
                          <View
                            class={`${index() > 0 ? "border-t border-divider" : ""} flex-row items-center gap-2 px-3 py-2.5`}
                            testID={`bot-config-rule-row-${rule().id}`}
                          >
                            <Pressable
                              onPress={() => openBotConfiguration("rules", { itemId: rule().id })}
                              testID={`bot-config-rule-item-${rule().id}`}
                              accessibilityLabel={`编辑规矩 ${rule().name}`}
                              class="min-w-0 flex-1 gap-0.5 rounded-control hover:bg-secondary/60 active:bg-chip"
                            >
                              <View class="flex-row flex-wrap items-center gap-1.5">
                                <Text
                                  class={`line-clamp-1 text-label font-medium ${
                                    enabled() ? "text-foreground" : "text-muted-foreground"
                                  }`}
                                >
                                  {rule().name}
                                </Text>
                                <If when={rule().askFirst}>
                                  <View class="rounded-full bg-feedback-warning-bg px-1.5 py-0.5">
                                    <Text class="text-[10px] font-medium text-feedback-warning">先问</Text>
                                  </View>
                                </If>
                                <If when={!enabled()}>
                                  <View class="rounded-full bg-surface-subtle px-1.5 py-0.5">
                                    <Text class="text-[10px] font-medium text-muted-foreground">已停用</Text>
                                  </View>
                                </If>
                              </View>
                              <Text class="line-clamp-1 text-caption text-muted-foreground">
                                {`${trigger()} → ${target()}`}
                              </Text>
                            </Pressable>
                            <View class="shrink-0">
                              <Switch
                                label={`快捷启用规矩 ${rule().name}`}
                                checked={enabled()}
                                onChange={(next) => toggleRuleQuick(rule(), next)}
                                testID={`bot-config-rule-toggle-${rule().id}`}
                              />
                            </View>
                          </View>
                        );
                      }}
                    </Each>
                    <Pressable
                      onPress={() => openBotConfiguration("rules")}
                      testID="bot-config-rules"
                      accessibilityLabel="规矩"
                      class="flex-row items-center justify-between gap-2 border-t border-divider px-3 py-2 hover:bg-secondary active:bg-chip"
                    >
                      <Text style={tabular} class="text-caption font-medium text-muted-foreground">
                        {`管理全部 ${botRules().length} 条规矩`}
                      </Text>
                      <Icon name="chevronRight" size={13} color={token("faint-foreground")} />
                    </Pressable>
                  </View>
                </If>
              </View>

              {/* 例行任务紧凑摘要卡片组 */}
              <View class="gap-1.5" testID="bot-config-routines-section">
                <View class="flex-row items-center justify-between gap-2 px-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text role="header" class="text-caption font-semibold text-faint-foreground">例行任务</Text>
                    <If when={botRoutines().length > 0}>
                      <Text
                        style={tabular}
                        testID="bot-config-routines-count"
                        class="text-[11px] font-medium text-faint-foreground"
                      >
                        {`${automation().routinesEnabled}/${automation().routinesActive} 活跃`}
                      </Text>
                    </If>
                  </View>
                  <Pressable
                    onPress={() => openBotConfiguration("routines", { createNew: true })}
                    testID="bot-config-routines-new"
                    accessibilityLabel="新建例行任务"
                    class="flex-row items-center gap-1 rounded-control px-1.5 py-0.5 hover:bg-chip active:bg-nav-active"
                  >
                    <Icon name="plus" size={12} color={token("muted-foreground")} />
                    <Text class="text-caption font-medium text-muted-foreground">新建</Text>
                  </Pressable>
                </View>

                <If
                  when={botRoutines().length > 0}
                  else={
                    <View class="items-start gap-2 rounded-row border border-dashed border-input bg-card px-3 py-3">
                      <Text class="text-caption text-muted-foreground">
                        定时巡检或上游事项完成后自动接力
                      </Text>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="plus"
                        label="新建例行任务"
                        onPress={() => openBotConfiguration("routines", { createNew: true })}
                        testID="bot-config-routines"
                      />
                    </View>
                  }
                >
                  <View class="rounded-row border border-border-subtle bg-card" testID="bot-config-routines-card">
                    <Each of={previewRoutines()} key={(r) => r.id}>
                      {(routine, index) => {
                        const card = () => formatRoutineCompactCard(routine(), worksById());
                        const isSchedule = () => card().mode === "schedule";
                        return (
                          <View
                            class={`${index() > 0 ? "border-t border-divider" : ""} flex-row items-center gap-2 px-3 py-2.5`}
                            testID={`bot-config-routine-row-${routine().id}`}
                          >
                            <Pressable
                              onPress={() => openBotConfiguration("routines", { itemId: routine().id })}
                              testID={`bot-config-routine-item-${routine().id}`}
                              accessibilityLabel={`编辑例行 ${routine().name}`}
                              class="min-w-0 flex-1 flex-row items-center gap-2 rounded-control hover:bg-secondary/60 active:bg-chip"
                            >
                              <View class="size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
                                <Icon
                                  name={isSchedule() ? "clock" : "gitBranch"}
                                  size={13}
                                  color={token(routine().enabled && !card().settled ? "icon-foreground" : "faint-foreground")}
                                />
                              </View>
                              <View class="min-w-0 flex-1 gap-0.5">
                                <View class="flex-row flex-wrap items-center gap-1">
                                  <Text
                                    class={`line-clamp-1 text-label font-medium ${
                                      routine().enabled && !card().settled ? "text-foreground" : "text-muted-foreground"
                                    }`}
                                  >
                                    {routine().name}
                                  </Text>
                                  <View
                                    class={`rounded-full px-1.5 py-0.5 ${
                                      isSchedule() ? "bg-surface-subtle" : "bg-feedback-info-bg"
                                    }`}
                                  >
                                    <Text
                                      class={`text-[10px] font-medium ${
                                        isSchedule() ? "text-muted-foreground" : "text-feedback-info"
                                      }`}
                                    >
                                      {card().modeLabel}
                                    </Text>
                                  </View>
                                </View>
                                <Text class="line-clamp-1 text-caption text-muted-foreground">{card().summary}</Text>
                              </View>
                            </Pressable>
                            <View class="shrink-0">
                              <Switch
                                label={`快捷启用例行 ${routine().name}`}
                                checked={routine().enabled}
                                disabled={!card().canToggle}
                                onChange={(on) => setTaskEnabled(bot().id, routine().id, on)}
                                testID={`bot-config-routine-toggle-${routine().id}`}
                              />
                            </View>
                          </View>
                        );
                      }}
                    </Each>
                    <Pressable
                      onPress={() => openBotConfiguration("routines")}
                      testID="bot-config-routines"
                      accessibilityLabel="例行任务"
                      class="flex-row items-center justify-between gap-2 border-t border-divider px-3 py-2 hover:bg-secondary active:bg-chip"
                    >
                      <Text style={tabular} class="text-caption font-medium text-muted-foreground">
                        {`管理全部 ${botRoutines().length} 条例行`}
                      </Text>
                      <Icon name="chevronRight" size={13} color={token("faint-foreground")} />
                    </Pressable>
                  </View>
                </If>
              </View>

              <View class="gap-1.5">
                <View class="px-0.5">
                  <Text role="header" class="text-caption font-semibold text-faint-foreground">协作与权限</Text>
                </View>

                <View class="rounded-row border border-border-subtle bg-card" testID="bot-config-collab-card">
                  <If when={Boolean(bot().supervisor)}>
                    <View testID="supervisor-group">
                      <Pressable
                        onPress={() => openSupervisorMembers(bot().id)}
                        testID="manage-members"
                        accessibilityLabel={
                          members().length > 0 ? `管理成员，共 ${members().length} 个 Bot` : "暂无成员，管理成员"
                        }
                        tooltip="管理成员"
                        class="flex-row items-center gap-2.5 px-3 py-2.5 hover:bg-secondary active:bg-chip"
                      >
                        <View class="size-8 shrink-0 items-center justify-center rounded-field bg-surface-subtle">
                          <Icon name="users" size={15} color={token("icon-foreground")} />
                        </View>
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="line-clamp-1 text-label font-medium text-foreground">主管成员</Text>
                          <Text class="line-clamp-1 text-caption text-muted-foreground">
                            {members().length > 0 ? "管理成员" : "暂无成员"}
                          </Text>
                        </View>
                        <View class="shrink-0 flex-row items-center gap-1">
                          <If when={members().length > 0}>
                            <Text
                              style={tabular}
                              testID="supervisor-member-count"
                              class="text-caption text-muted-foreground"
                            >
                              {`${members().length} 个 Bot`}
                            </Text>
                          </If>
                          <Icon name="chevronRight" size={14} color={token("faint-foreground")} />
                        </View>
                      </Pressable>

                      <If when={members().length > 0}>
                        <View class="border-t border-divider bg-surface-subtle/35 px-3 py-1.5">
                          <Each of={members()} key={(member) => member.id}>
                            {(member, index) => (
                              <View
                                testID={`supervisor-member-${member().id}`}
                                class={`flex-row items-center gap-2 py-1 ${index() > 0 ? "border-t border-divider" : ""}`}
                              >
                                <BotAvatar
                                  shape={shapeOf(member().shape, member().id)}
                                  color={member().color}
                                  style={member().avatarStyle}
                                  expression={member().avatarExpression}
                                  material={member().avatarMaterial}
                                  view={member().avatarView}
                                  image={member().avatarImage}
                                  size={22}
                                  mood="resting"
                                  seed={member().id}
                                />
                                <View class="min-w-0 flex-1">
                                  <Text class="line-clamp-1 text-caption font-medium text-foreground">
                                    {member().name}
                                  </Text>
                                  <If when={Boolean(botDutySummary(member()))}>
                                    <Text class="line-clamp-1 text-[11px] text-muted-foreground">
                                      {botDutySummary(member())}
                                    </Text>
                                  </If>
                                </View>
                              </View>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </If>

                  <Pressable
                    onPress={() => openTeamManagement({ focusBotId: bot().id })}
                    testID="bot-config-team"
                    accessibilityLabel="管理所属团队"
                    class={`flex-row items-center gap-2.5 px-3 py-2.5 hover:bg-secondary active:bg-chip ${bot().supervisor ? "border-t border-divider" : ""}`}
                  >
                    <View class="size-8 shrink-0 items-center justify-center rounded-field bg-surface-subtle">
                      <Icon name="apps" size={15} color={token("icon-foreground")} />
                    </View>
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="line-clamp-1 text-label font-medium text-foreground">所属团队</Text>
                      <Text class="line-clamp-1 text-caption text-muted-foreground">
                        {botTeams().length > 0 ? botTeams().map((t) => t.name).join("、") : "未加入团队"}
                      </Text>
                    </View>
                    <View class="shrink-0 flex-row items-center gap-1">
                      <If when={botTeams().length > 0}>
                        <Text style={tabular} class="text-caption text-muted-foreground">
                          {`${botTeams().length} 个`}
                        </Text>
                      </If>
                      <Icon name="chevronRight" size={14} color={token("faint-foreground")} />
                    </View>
                  </Pressable>

                  <Pressable
                    onPress={() => openShareBot(bot().id)}
                    testID="bot-config-share"
                    accessibilityLabel="管理 Bot 分享"
                    class="flex-row items-center gap-2.5 border-t border-divider px-3 py-2.5 hover:bg-secondary active:bg-chip"
                  >
                    <View class="size-8 shrink-0 items-center justify-center rounded-field bg-surface-subtle">
                      <Icon name="share" size={15} color={token("icon-foreground")} />
                    </View>
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="line-clamp-1 text-label font-medium text-foreground">对外分享</Text>
                      <Text class="line-clamp-1 text-caption text-muted-foreground">{shareSummary()}</Text>
                    </View>
                    <View class="shrink-0">
                      <Icon name="chevronRight" size={14} color={token("faint-foreground")} />
                    </View>
                  </Pressable>

                  <Pressable
                    onPress={() =>
                      notify("info", "Bot 级权限代批将在后续版本开放，当前所有执行器权限请求均需人工审批")
                    }
                    testID="bot-config-approval"
                    accessibilityLabel="权限代批（预留入口）"
                    class="flex-row items-center gap-2.5 border-t border-divider px-3 py-2.5 hover:bg-secondary active:bg-chip"
                  >
                    <View class="size-8 shrink-0 items-center justify-center rounded-field bg-surface-subtle">
                      <Icon name="shield" size={15} color={token("icon-foreground")} />
                    </View>
                    <View class="min-w-0 flex-1 gap-0.5">
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <Text class="text-label font-medium text-foreground">权限代批</Text>
                        <View class="rounded-full bg-surface-subtle px-1.5 py-0.5">
                          <Text class="text-[10px] font-medium text-muted-foreground">全部人工</Text>
                        </View>
                      </View>
                      <Text class="line-clamp-1 text-caption text-muted-foreground">
                        执行器权限均需人工确认 · 分级代批即将上线
                      </Text>
                    </View>
                    <View class="shrink-0 rounded-full bg-surface-subtle px-2 py-0.5">
                      <Text class="text-[10px] font-medium text-faint-foreground">即将上线</Text>
                    </View>
                  </Pressable>
                </View>
              </View>
            </View>
          </>
        )}
      </If>
    </View>
  );
}

export function BotConfigurationDialog() {
  const selection = () => (modal() === "botConfiguration" ? botConfiguration() : null);
  const owner = () => runtime().bots.find((bot) => bot.id === selection()?.botId);
  const isRuleOrRoutine = () => selection()?.section === "rules" || selection()?.section === "routines";
  const title = () => (selection()?.section === "rules" ? "派工规矩工作台" : "例行任务工作台");

  return (
    <>
      <Modal
        open={Boolean(owner()) && isRuleOrRoutine()}
        onClose={closeModal}
        width={Math.min(selection()?.section === "rules" ? 840 : 820, windowSize().width - 32)}
        height={Math.min(660, windowSize().height - 32)}
        feedbackWithinCard
        testID="bot-configuration-dialog"
      >
        <ModalHeader title={`${owner()?.name ?? ""} · ${title()}`} onClose={closeModal} />
        <If when={selection() && isRuleOrRoutine() ? selection() : null}>
          {(entry) => (
            <View
              class="min-h-0 flex-1"
              testID={entry().section === "rules" ? "bot-config-rules-editor" : undefined}
            >
              {entry().section === "rules" ? (
                <RuleConfiguration
                  botId={entry().botId}
                  initialRuleId={entry().itemId}
                  initialCreateNew={entry().createNew}
                  onClose={closeModal}
                />
              ) : (
                <RoutineConfiguration
                  botId={entry().botId}
                  initialRoutineId={entry().itemId}
                  initialCreateNew={entry().createNew}
                  onClose={closeModal}
                />
              )}
            </View>
          )}
        </If>
      </Modal>
      <BotAvatarModal
        open={selection()?.section === "avatar"}
        bot={owner()}
        onUpdate={(patch) => {
          const bot = owner();
          if (bot) updateBotById(bot.id, patch);
        }}
        onClose={closeModal}
      />
      <BotInstructionsModal
        open={selection()?.section === "instructions"}
        bot={owner()}
        onSave={(instructions) => {
          const bot = owner();
          if (bot) updateBotById(bot.id, { instructions });
        }}
        onClose={closeModal}
      />
      <BotSkillsModal open={selection()?.section === "skills"} bot={owner()} onClose={closeModal} />
    </>
  );
}
