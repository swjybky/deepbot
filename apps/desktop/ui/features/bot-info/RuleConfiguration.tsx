import { computed, effect, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import {
  Button,
  FormField,
  Icon,
  ModalFooter,
  Pressable,
  SelectField,
  Switch,
  TextField,
} from "../../components";
import { pickFolder } from "../../services/folder-picker";
import { notify } from "../../state/feedback";
import { herdrWorkspaces } from "../../state/herdr";
import {
  assigneeOptions,
  command,
  requestId,
  requestStatus,
  runtime,
  type RouteRule,
} from "../../state/runtime";
import {
  herdrConnectorForAssignee,
  herdrRuleAgentOptions,
  herdrRuleModelControl,
  herdrRuleSpaceOptions,
  herdrRuleThinkingControl,
  isHerdrRuleAssignee,
  resolveHerdrSpaceValue,
  sanitizeHerdrRulePatch,
} from "./herdr-rule-model";
import {
  addRuleKeywords,
  createEmptyRuleDraft,
  draftToRule,
  formatRuleCompactTarget,
  formatRuleCompactTrigger,
  formatRuleLivePreview,
  isRuleDraftValid,
  mergeDraftKeywords,
  parseRuleKeywords,
  removeRuleKeyword,
  ruleToDraft,
  type RuleDraft,
} from "./rule-draft";

const tabular = { fontVariant: "tabular-nums" } as const;
const CATEGORY_PRESETS = ["code", "docs", "test", "review"] as const;

type HerdrRulePatch = {
  herdrAgent: string | undefined;
  herdrModel: string | undefined;
  herdrThinkingLevel: string | undefined;
  herdrSpace: string | undefined;
  herdrWorktree: boolean | undefined;
};

type OptimisticToggle = {
  enabled: boolean;
  requestId: string;
};

function HerdrRuleFields(props: {
  idPrefix: string;
  twoColumn: () => boolean;
  assignee: () => string;
  agent: () => string;
  model: () => string;
  thinkingLevel: () => string;
  space: () => string;
  worktree: () => boolean;
  onChange: (patch: HerdrRulePatch) => void;
}) {
  const connector = () => herdrConnectorForAssignee(runtime().connectors, props.assignee());
  const agentOpts = () => herdrRuleAgentOptions(connector(), props.agent());
  const modelCtrl = () => herdrRuleModelControl(connector(), props.agent(), props.model());
  const thinkingCtrl = () =>
    herdrRuleThinkingControl(connector(), props.agent(), props.model(), props.thinkingLevel());
  const spaceValue = () => resolveHerdrSpaceValue(herdrWorkspaces(), props.assignee(), props.space());
  const spaceOpts = () => herdrRuleSpaceOptions(herdrWorkspaces(), props.assignee(), props.space());

  const handleAgentChange = (nextAgent: string) => {
    const cleanAgent = nextAgent.trim();
    const sameAgent = cleanAgent.toLowerCase() === props.agent().trim().toLowerCase();
    props.onChange({
      herdrAgent: cleanAgent || undefined,
      herdrModel: sameAgent ? (props.model().trim() || undefined) : undefined,
      herdrThinkingLevel: sameAgent ? (props.thinkingLevel().trim() || undefined) : undefined,
      herdrSpace: props.space().trim() || undefined,
      herdrWorktree: props.worktree() ? true : undefined,
    });
  };

  const handleModelChange = (nextModel: string) => {
    const cleanModel = nextModel.trim();
    const nextThinkingCtrl = herdrRuleThinkingControl(
      connector(),
      props.agent(),
      cleanModel,
      props.thinkingLevel(),
    );
    const keepThinking =
      nextThinkingCtrl.mode === "select" &&
      nextThinkingCtrl.options.some((opt) => opt.value === props.thinkingLevel().trim().toLowerCase());
    props.onChange({
      herdrAgent: props.agent().trim() || undefined,
      herdrModel: cleanModel || undefined,
      herdrThinkingLevel: keepThinking
        ? (props.thinkingLevel().trim().toLowerCase() || undefined)
        : undefined,
      herdrSpace: props.space().trim() || undefined,
      herdrWorktree: props.worktree() ? true : undefined,
    });
  };

  const handleThinkingChange = (nextThinking: string) => {
    props.onChange({
      herdrAgent: props.agent().trim() || undefined,
      herdrModel: props.model().trim() || undefined,
      herdrThinkingLevel: nextThinking.trim().toLowerCase() || undefined,
      herdrSpace: props.space().trim() || undefined,
      herdrWorktree: props.worktree() ? true : undefined,
    });
  };

  const handleSpaceChange = (nextSpace: string) => {
    props.onChange({
      herdrAgent: props.agent().trim() || undefined,
      herdrModel: props.model().trim() || undefined,
      herdrThinkingLevel: props.thinkingLevel().trim() || undefined,
      herdrSpace: nextSpace.trim() || undefined,
      herdrWorktree: props.worktree() ? true : undefined,
    });
  };

  const handleWorktreeChange = (nextWorktree: boolean) => {
    props.onChange({
      herdrAgent: props.agent().trim() || undefined,
      herdrModel: props.model().trim() || undefined,
      herdrThinkingLevel: props.thinkingLevel().trim() || undefined,
      herdrSpace: props.space().trim() || undefined,
      herdrWorktree: nextWorktree ? true : undefined,
    });
  };

  const rowClass = () => (props.twoColumn() ? "flex-row items-start gap-3" : "gap-3");
  const colClass = () => (props.twoColumn() ? "min-w-0 flex-1" : "min-w-0");

  return (
    <View class="gap-3" testID={`${props.idPrefix}-herdr-fields`}>
      <View class={rowClass()} testID={`${props.idPrefix}-herdr-row-1`}>
        <View class={colClass()}>
          <FormField label="Herdr 智能体">
            <SelectField
              form
              accessibilityLabel="选择 Herdr 智能体"
              value={props.agent()}
              options={agentOpts()}
              onChange={handleAgentChange}
              testID={`${props.idPrefix}-herdr-agent`}
            />
          </FormField>
        </View>

        <View class={colClass()}>
          <If when={modelCtrl().mode === "select"}>
            <FormField label="模型">
              <SelectField
                form
                accessibilityLabel="选择 Herdr 模型"
                value={props.model()}
                options={modelCtrl().options}
                onChange={handleModelChange}
                testID={`${props.idPrefix}-herdr-model`}
              />
            </FormField>
          </If>

          <If when={modelCtrl().mode === "text"}>
            <FormField label="模型（可选）">
              <TextField
                value={props.model()}
                onChange={handleModelChange}
                placeholder="留空跟随默认"
                accessibilityLabel="填写 Herdr 模型"
                testID={`${props.idPrefix}-herdr-model-input`}
              />
            </FormField>
          </If>

          <If when={modelCtrl().mode === "unsupported" && Boolean(modelCtrl().reason)}>
            <FormField label="模型">
              <View class="min-h-[38px] justify-center rounded-field border border-border-subtle bg-card/70 px-3 py-2">
                <Text class="text-caption text-muted-foreground" testID={`${props.idPrefix}-herdr-model-note`}>
                  {modelCtrl().reason!}
                </Text>
              </View>
            </FormField>
          </If>

          <If when={modelCtrl().mode === "hidden"}>
            <FormField label="模型">
              <View class="min-h-[38px] justify-center rounded-field border border-border-subtle bg-card/50 px-3 py-2">
                <Text class="text-caption text-faint-foreground">选择智能体后可指定模型</Text>
              </View>
            </FormField>
          </If>
        </View>
      </View>

      <View class={rowClass()} testID={`${props.idPrefix}-herdr-row-2`}>
        <View class={colClass()}>
          <If when={thinkingCtrl().mode === "select"}>
            <FormField label="思考等级">
              <SelectField
                form
                accessibilityLabel="选择 Herdr 思考等级"
                value={props.thinkingLevel()}
                options={thinkingCtrl().options}
                onChange={handleThinkingChange}
                testID={`${props.idPrefix}-herdr-thinking`}
              />
            </FormField>
          </If>

          <If when={thinkingCtrl().mode === "unsupported" && Boolean(thinkingCtrl().reason)}>
            <FormField label="思考等级">
              <View class="min-h-[38px] justify-center rounded-field border border-border-subtle bg-card/70 px-3 py-2">
                <Text class="text-caption text-muted-foreground" testID={`${props.idPrefix}-herdr-thinking-note`}>
                  {thinkingCtrl().reason!}
                </Text>
              </View>
            </FormField>
          </If>

          <If when={thinkingCtrl().mode === "hidden"}>
            <FormField label="思考等级">
              <View class="min-h-[38px] justify-center rounded-field border border-border-subtle bg-card/50 px-3 py-2">
                <Text class="text-caption text-faint-foreground">选择智能体后可指定</Text>
              </View>
            </FormField>
          </If>
        </View>

        <View class={colClass()}>
          <FormField label="Herdr 空间">
            <SelectField
              form
              accessibilityLabel="选择 Herdr 空间"
              value={spaceValue()}
              options={spaceOpts()}
              onChange={handleSpaceChange}
              testID={`${props.idPrefix}-herdr-space`}
            />
          </FormField>
        </View>
      </View>

      <View class="flex-row items-center justify-between gap-3 border-t border-divider pt-2.5">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-label font-medium text-foreground">在独立 Git Worktree 中运行</Text>
          <Text class="text-caption text-muted-foreground">为任务隔离工作树，避免影响当前分支</Text>
        </View>
        <Switch
          label="在独立 Git Worktree 中运行"
          checked={props.worktree()}
          onChange={handleWorktreeChange}
          testID={`${props.idPrefix}-herdr-worktree`}
        />
      </View>
    </View>
  );
}

export interface RuleConfigurationProps {
  botId: string;
  initialRuleId?: string | undefined;
  initialCreateNew?: boolean | undefined;
  onClose?: (() => void) | undefined;
}

export function RuleConfiguration(props: RuleConfigurationProps) {
  const search = signal("");
  const keywordInput = signal("");
  const confirmDelete = signal(false);
  const compactView = signal<"list" | "editor">("editor");
  const pendingSave = signal<{ requestId: string; rule: RouteRule; wasNew: boolean } | null>(null);
  const pendingDelete = signal<{ requestId: string; ruleId: string; name: string } | null>(null);
  const pendingToggles = signal<Record<string, OptimisticToggle>>({});

  const rules = computed(() => runtime().rules.filter((rule) => rule.botId === props.botId));
  const options = computed(() => assigneeOptions().map(({ value, title }) => ({ value, title })));
  const assigneeTitle = (assignee: string) =>
    options().find((opt) => opt.value === assignee)?.title ?? assignee;

  const isRuleEnabled = (rule: RouteRule): boolean => {
    const optimistic = pendingToggles()[rule.id];
    if (optimistic) return optimistic.enabled;
    return rule.enabled && rule.confirmed;
  };

  const makeInitialDraft = (): RuleDraft => {
    const ownRules = untracked(rules);
    if (props.initialCreateNew || ownRules.length === 0) {
      return createEmptyRuleDraft(props.botId, `rule-${requestId()}`);
    }
    const target = (props.initialRuleId
      ? ownRules.find((r) => r.id === props.initialRuleId)
      : undefined) ?? ownRules[0]!;
    return { ...ruleToDraft(target), enabled: isRuleEnabled(target) };
  };

  const draft = signal<RuleDraft>(makeInitialDraft());

  const isCompact = computed(() => windowSize().width < 720);
  const enabledCount = computed(() => rules().filter((rule) => isRuleEnabled(rule)).length);
  const filteredRules = computed(() => {
    const q = search().trim().toLowerCase();
    if (!q) return rules();
    return rules().filter((rule) => {
      const trigger = formatRuleCompactTrigger(rule).toLowerCase();
      const target = formatRuleCompactTarget(
        rule,
        assigneeTitle(rule.assignee),
        runtime().connectors,
        herdrWorkspaces(),
      ).toLowerCase();
      return (
        rule.name.toLowerCase().includes(q) ||
        trigger.includes(q) ||
        target.includes(q)
      );
    });
  });

  const effectiveDraft = computed((): RuleDraft => {
    const cur = draft();
    const pendingKw = keywordInput().trim();
    if (!pendingKw) return cur;
    return {
      ...cur,
      keywords: mergeDraftKeywords(cur.keywords, pendingKw).join(", "),
    };
  });

  const keywordChips = computed(() => parseRuleKeywords(draft().keywords));
  const valid = computed(() => isRuleDraftValid(effectiveDraft()));
  const livePreview = computed(() =>
    formatRuleLivePreview(
      draft(),
      assigneeTitle(draft().assignee),
      runtime().connectors,
      herdrWorkspaces(),
      keywordInput(),
    ),
  );

  const assigneeOpts = computed(() => {
    const base = options();
    const cur = draft().assignee;
    if (cur && !base.some((o) => o.value === cur)) {
      return [...base, { value: cur, title: `${cur}（当前配置）` }];
    }
    return base;
  });

  // Reset workbench state when switching Bots or re-targeting via props.
  let lastScope = `${props.botId}:${props.initialRuleId ?? ""}:${props.initialCreateNew ? "1" : "0"}`;
  effect(() => {
    const nextScope = `${props.botId}:${props.initialRuleId ?? ""}:${props.initialCreateNew ? "1" : "0"}`;
    if (nextScope !== lastScope) {
      lastScope = nextScope;
      untracked(() => {
        search.set("");
        keywordInput.set("");
        confirmDelete.set(false);
        pendingSave.set(null);
        pendingDelete.set(null);
        pendingToggles.set({});
        draft.set(makeInitialDraft());
        compactView.set(props.initialCreateNew || props.initialRuleId ? "editor" : "list");
      });
    }
  });

  // Reconcile optimistic enable/disable switches once each request resolves.
  effect(() => {
    const current = pendingToggles();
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
        const target = untracked(rules).find((r) => r.id === ruleId);
        const currentDraft = untracked(draft);
        if (target && !currentDraft.isNew && currentDraft.id === ruleId) {
          draft.set({ ...currentDraft, enabled: target.enabled && target.confirmed });
        }
        notify(
          "error",
          `切换规矩${target ? `「${target.name}」` : ""}失败：${status.message}`,
          entry.requestId,
        );
      }
    }
    if (dirty) untracked(() => pendingToggles.set(next));
  });

  // Reconcile rule save request.
  effect(() => {
    const op = pendingSave();
    if (!op) return;
    const status = requestStatus(op.requestId);
    if (!status || status.status === "pending") return;
    untracked(() => {
      pendingSave.set(null);
      if (status.status === "succeeded") {
        keywordInput.set("");
        confirmDelete.set(false);
        const latest = rules().find((r) => r.id === op.rule.id) ?? op.rule;
        draft.set(ruleToDraft(latest));
        notify("success", op.wasNew ? `已创建规矩「${latest.name}」` : `已保存规矩「${latest.name}」`, op.requestId);
      }
    });
  });

  // Reconcile rule deletion request.
  effect(() => {
    const op = pendingDelete();
    if (!op) return;
    const status = requestStatus(op.requestId);
    if (!status || status.status === "pending") return;
    untracked(() => {
      pendingDelete.set(null);
      if (status.status === "succeeded") {
        confirmDelete.set(false);
        keywordInput.set("");
        const remaining = rules().filter((r) => r.id !== op.ruleId);
        if (remaining.length > 0) {
          const nextTarget = remaining[0]!;
          draft.set({ ...ruleToDraft(nextTarget), enabled: isRuleEnabled(nextTarget) });
        } else {
          draft.set(createEmptyRuleDraft(props.botId, `rule-${requestId()}`));
        }
        notify("success", `已删除规矩「${op.name}」`, op.requestId);
      }
    });
  });

  const patchDraft = (patch: Partial<RuleDraft>) => {
    draft.set({ ...untracked(draft), ...patch });
  };

  const startCreate = () => {
    confirmDelete.set(false);
    keywordInput.set("");
    draft.set(createEmptyRuleDraft(props.botId, `rule-${requestId()}`));
    compactView.set("editor");
  };

  const selectRule = (rule: RouteRule) => {
    confirmDelete.set(false);
    keywordInput.set("");
    draft.set({ ...ruleToDraft(rule), enabled: isRuleEnabled(rule) });
    compactView.set("editor");
  };

  const commitKeywordInput = () => {
    const raw = untracked(keywordInput).trim();
    if (!raw) return;
    patchDraft({ keywords: addRuleKeywords(untracked(draft).keywords, raw) });
    keywordInput.set("");
  };

  const removeChip = (kw: string) => {
    patchDraft({ keywords: removeRuleKeyword(untracked(draft).keywords, kw) });
  };

  const browseDirectory = async () => {
    try {
      const picked = await pickFolder("选择规矩限定目录");
      if (picked) patchDraft({ directory: picked });
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    }
  };

  const handleAssigneeChange = (nextAssignee: string) => {
    if (!isHerdrRuleAssignee(nextAssignee)) {
      patchDraft({
        assignee: nextAssignee,
        herdrAgent: "",
        herdrModel: "",
        herdrThinkingLevel: "",
        herdrSpace: "",
        herdrWorktree: false,
      });
      return;
    }
    const prevAssignee = untracked(draft).assignee;
    patchDraft({
      assignee: nextAssignee,
      ...(prevAssignee !== nextAssignee ? { herdrSpace: "" } : {}),
    });
  };

  const toggleRuleEnabled = (rule: RouteRule, nextEnabled: boolean) => {
    const reqId = requestId();
    pendingToggles.set({
      ...untracked(pendingToggles),
      [rule.id]: { enabled: nextEnabled, requestId: reqId },
    });
    const currentDraft = untracked(draft);
    if (!currentDraft.isNew && currentDraft.id === rule.id) {
      draft.set({ ...currentDraft, enabled: nextEnabled });
    }
    const nextRule = sanitizeHerdrRulePatch(
      { ...rule, enabled: nextEnabled, confirmed: true },
      runtime().connectors,
    );
    command({ type: "rule.upsert", rule: nextRule }, reqId);
  };

  const save = () => {
    const current = untracked(effectiveDraft);
    if (!isRuleDraftValid(current) || untracked(pendingSave)) return;
    const nextRule = draftToRule(current, runtime().connectors);
    const reqId = requestId();
    const toggles = untracked(pendingToggles);
    if (Object.hasOwn(toggles, nextRule.id)) {
      const rest = { ...toggles };
      delete rest[nextRule.id];
      pendingToggles.set(rest);
    }
    pendingSave.set({ requestId: reqId, rule: nextRule, wasNew: current.isNew });
    command({ type: "rule.upsert", rule: nextRule }, reqId);
  };

  const executeDelete = () => {
    const current = untracked(draft);
    if (current.isNew || untracked(pendingDelete)) return;
    const reqId = requestId();
    const toggles = untracked(pendingToggles);
    if (Object.hasOwn(toggles, current.id)) {
      const rest = { ...toggles };
      delete rest[current.id];
      pendingToggles.set(rest);
    }
    pendingDelete.set({
      requestId: reqId,
      ruleId: current.id,
      name: current.name || current.id,
    });
    command({ type: "rule.delete", botId: props.botId, ruleId: current.id }, reqId);
  };

  const handleCancel = () => {
    if (props.onClose) {
      props.onClose();
      return;
    }
    const ownRules = untracked(rules);
    confirmDelete.set(false);
    keywordInput.set("");
    if (ownRules.length > 0) {
      const target = ownRules.find((r) => r.id === untracked(draft).id) ?? ownRules[0]!;
      draft.set({ ...ruleToDraft(target), enabled: isRuleEnabled(target) });
    } else {
      draft.set(createEmptyRuleDraft(props.botId, `rule-${requestId()}`));
    }
  };

  const showListPane = () => !isCompact() || compactView() === "list";
  const showEditorPane = () => !isCompact() || compactView() === "editor";

  return (
    <View
      class={`min-h-0 flex-1 ${isCompact() ? "" : "flex-row"}`}
      testID="rule-workbench"
    >
      {/* Left Master List Pane */}
      <If when={showListPane()}>
        <View
          class={`${isCompact() ? "min-h-0 flex-1" : "w-[256px] shrink-0 border-r border-divider"} bg-panel`}
          testID="rule-list-view"
        >
          <View class="gap-2.5 border-b border-divider p-3.5" testID="rule-list-header">
            <Button
              label="新建规矩"
              icon="plus"
              variant="primary"
              size="md"
              onPress={startCreate}
              testID="rule-create"
            />
            <View
              class="h-9 flex-row items-center gap-2 rounded-field border border-border-subtle bg-card px-2.5 focus-within:border-ring"
              testID="rule-workbench-search-box"
            >
              <Icon name="search" size={14} color={token("faint-foreground")} />
              <Input
                value={search()}
                onChange={({ value }) => search.set(value)}
                placeholder="筛选规矩…"
                accessibilityLabel="筛选规矩"
                testID="rule-workbench-search"
                class="h-full min-w-0 flex-1 text-label text-foreground placeholder:text-faint-foreground"
              />
              <If when={Boolean(search())}>
                <Pressable
                  onPress={() => search.set("")}
                  accessibilityLabel="清空规矩筛选"
                  testID="rule-workbench-search-clear"
                  class="size-5 shrink-0 items-center justify-center rounded-full hover:bg-chip active:bg-nav-active"
                >
                  <Icon name="close" size={12} color={token("muted-foreground")} />
                </Pressable>
              </If>
            </View>
            <Text style={tabular} class="px-0.5 text-[11px] text-muted-foreground" testID="rule-list-summary">
              {rules().length === 0
                ? "暂无规矩 · 按匹配顺序生效"
                : `共 ${rules().length} 条规矩 · ${enabledCount()} 条已启用`}
            </Text>
          </View>

          <Scroll class="min-h-0 flex-1" contentClass="gap-1.5 p-2.5" testID="rule-cards">
            <If when={draft().isNew}>
              <Pressable
                onPress={() => compactView.set("editor")}
                testID="rule-draft-item"
                class="gap-1 rounded-row border border-ring bg-card px-3 py-2.5"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="min-w-0 flex-1 line-clamp-1 text-label font-semibold text-foreground">
                    {draft().name.trim() || "新建未命名规矩"}
                  </Text>
                  <View class="shrink-0 rounded-full bg-feedback-info-bg px-1.5 py-0.5">
                    <Text class="text-[10px] font-semibold text-feedback-info">草稿</Text>
                  </View>
                </View>
                <Text class="line-clamp-1 text-[11px] text-muted-foreground">
                  填写右侧表单后点击创建
                </Text>
              </Pressable>
            </If>

            <Each of={filteredRules()} key={(r) => r.id}>
              {(rule) => {
                const enabled = () => isRuleEnabled(rule());
                const selected = () => !draft().isNew && draft().id === rule().id;
                const triggerText = () => formatRuleCompactTrigger(rule());
                const targetText = () =>
                  formatRuleCompactTarget(
                    rule(),
                    assigneeTitle(rule().assignee),
                    runtime().connectors,
                    herdrWorkspaces(),
                  );
                return (
                  <View
                    testID={`rule-card-${rule().id}`}
                    class={`flex-row items-center gap-2 rounded-row border px-2.5 py-2 ${
                      selected()
                        ? "border-ring bg-card"
                        : enabled()
                          ? "border-border-subtle bg-card/85"
                          : "border-border-subtle bg-surface-subtle/60"
                    }`}
                  >
                    <Pressable
                      onPress={() => selectRule(rule())}
                      accessibilityLabel={`编辑 ${rule().name}`}
                      testID={`rule-edit-${rule().id}`}
                      class="min-w-0 flex-1 gap-0.5 rounded-control px-0.5 py-0.5 hover:bg-secondary/60 active:bg-chip"
                    >
                      <View class="flex-row flex-wrap items-center gap-1">
                        <Text
                          testID={`rule-card-title-${rule().id}`}
                          class={`line-clamp-1 text-label font-semibold ${
                            enabled() ? "text-foreground" : "text-muted-foreground"
                          }`}
                        >
                          {rule().name}
                        </Text>
                        <If when={!enabled()}>
                          <View class="rounded-full bg-chip px-1.5 py-0.5">
                            <Text class="text-[10px] font-medium text-muted-foreground">已停用</Text>
                          </View>
                        </If>
                        <If when={rule().askFirst}>
                          <View class="rounded-full bg-feedback-warning-bg px-1.5 py-0.5">
                            <Text class="text-[10px] font-medium text-feedback-warning">先问</Text>
                          </View>
                        </If>
                        <If when={!rule().confirmed}>
                          <View class="rounded-full bg-feedback-warning-bg px-1.5 py-0.5">
                            <Text class="text-[10px] font-medium text-feedback-warning">待确认</Text>
                          </View>
                        </If>
                      </View>
                      <Text
                        class="line-clamp-1 text-[11px] text-muted-foreground"
                        testID={`rule-trigger-${rule().id}`}
                      >
                        {triggerText()}
                      </Text>
                      <Text
                        class={`line-clamp-1 text-[11px] ${enabled() ? "text-foreground" : "text-faint-foreground"}`}
                        testID={`rule-target-${rule().id}`}
                      >
                        {`→ ${targetText()}`}
                      </Text>
                    </Pressable>
                    <View class="shrink-0">
                      <Switch
                        label={`启用 ${rule().name}`}
                        checked={enabled()}
                        onChange={(next) => toggleRuleEnabled(rule(), next)}
                        testID={`rule-toggle-${rule().id}`}
                      />
                    </View>
                  </View>
                );
              }}
            </Each>

            <If when={filteredRules().length === 0 && !draft().isNew}>
              <View class="rounded-row border border-dashed border-input bg-card px-3 py-4">
                <Text class="text-center text-caption text-muted-foreground">
                  {search().trim() ? "没有匹配的规矩" : "暂无规矩，点上方「新建规矩」添加"}
                </Text>
              </View>
            </If>
          </Scroll>
        </View>
      </If>

      {/* Right Detail Editor Pane */}
      <If when={showEditorPane()}>
        <View class="min-h-0 min-w-0 flex-1 bg-card" testID="rule-editor-pane">
          <If when={isCompact()}>
            <View class="flex-row items-center justify-between border-b border-divider px-4 py-2">
              <Pressable
                onPress={() => compactView.set("list")}
                testID="rule-workbench-back-list"
                class="flex-row items-center gap-1 rounded-control px-2 py-1 hover:bg-chip"
              >
                <Icon name="arrowLeft" size={14} color={token("foreground")} />
                <Text class="text-label font-medium text-foreground">返回规矩列表</Text>
              </Pressable>
            </View>
          </If>

          {/* Sticky real-time natural language rule preview */}
          <View
            class="gap-1 border-b border-divider bg-surface-subtle/75 px-5 py-2.5"
            testID="rule-live-preview"
          >
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-[11px] font-semibold text-faint-foreground">实时规则预览</Text>
              <View
                class={`rounded-full px-2 py-0.5 ${
                  !valid()
                    ? "bg-feedback-warning-bg"
                    : draft().enabled
                      ? "bg-feedback-success-bg"
                      : "bg-chip"
                }`}
              >
                <Text
                  class={`text-[10px] font-semibold ${
                    !valid()
                      ? "text-feedback-warning"
                      : draft().enabled
                        ? "text-feedback-success"
                        : "text-muted-foreground"
                  }`}
                >
                  {!valid() ? "待补触发条件" : draft().isNew ? "新建草稿" : draft().enabled ? "生效中" : "已停用"}
                </Text>
              </View>
            </View>
            <Text class="text-label leading-relaxed text-foreground" testID="rule-live-preview-text">
              {livePreview()}
            </Text>
          </View>

          <Scroll class="min-h-0 flex-1" contentClass="gap-4 px-5 py-4" testID="rule-editor-form">
            {/* Section 1: 触发条件 (IF) */}
            <View class="gap-3" testID="rule-section-if">
              <View class="flex-row items-center justify-between gap-2">
                <Text role="header" class="text-caption font-semibold text-faint-foreground">
                  1. 触发条件（IF）
                </Text>
                <Text class="text-[11px] text-faint-foreground">至少填写关键词、目录或类别之一</Text>
              </View>

              <View class="min-w-0">
                <FormField label="规矩名称" hint="可留空，保存时将自动使用触发条件命名">
                  <TextField
                    value={draft().name}
                    onChange={(name) => patchDraft({ name })}
                    onSubmit={save}
                    accessibilityLabel="规矩名称"
                    placeholder="例如：代码重构交给 Herdr"
                    testID="rule-name"
                  />
                </FormField>
              </View>

              <View class="min-w-0">
                <FormField label="匹配关键词" hint="输入关键词后回车或点「添加」转为芯片，也支持逗号分隔或输入 * 匹配全部">
                  <View class="gap-2">
                    <View class="flex-row items-center gap-2">
                      <View class="min-w-0 flex-1">
                        <TextField
                          value={keywordInput()}
                          onChange={(v) => keywordInput.set(v)}
                          onSubmit={commitKeywordInput}
                          accessibilityLabel="规矩关键词"
                          placeholder="输入关键词，回车或点添加（例如：重构, 架构）"
                          testID="rule-keywords"
                        />
                      </View>
                      <Button
                        label="添加"
                        icon="plus"
                        variant="secondary"
                        size="md"
                        disabled={!keywordInput().trim()}
                        onPress={commitKeywordInput}
                        testID="rule-keyword-add"
                      />
                    </View>

                    <If when={keywordChips().length > 0}>
                      <View class="flex-row flex-wrap items-center gap-1.5" testID="rule-keyword-chips">
                        <Each of={keywordChips()} key={(kw) => kw}>
                          {(kw) => (
                            <View
                              class="flex-row items-center gap-1 rounded-full border border-border-subtle bg-surface-subtle pl-2.5 pr-1 py-0.5"
                              testID={`rule-keyword-chip-${kw()}`}
                            >
                              <Text class="text-caption font-medium text-foreground">{kw()}</Text>
                              <Pressable
                                onPress={() => removeChip(kw())}
                                accessibilityLabel={`移除关键词 ${kw()}`}
                                testID={`rule-keyword-remove-${kw()}`}
                                class="size-5 items-center justify-center rounded-full hover:bg-chip active:bg-nav-active"
                              >
                                <Icon name="close" size={11} color={token("muted-foreground")} />
                              </Pressable>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                </FormField>
              </View>

              <View class={isCompact() ? "gap-3" : "flex-row items-start gap-3"}>
                <View class={isCompact() ? "min-w-0" : "min-w-0 flex-1"}>
                  <FormField label="限定目录">
                    <View class="flex-row items-center gap-2">
                      <View class="min-w-0 flex-1">
                        <TextField
                          value={draft().directory}
                          onChange={(directory) => patchDraft({ directory })}
                          onSubmit={save}
                          accessibilityLabel="规矩目录"
                          placeholder="留空不限目录"
                          testID="rule-directory"
                        />
                      </View>
                      <Button
                        label="选目录"
                        variant="secondary"
                        size="md"
                        onPress={() => void browseDirectory()}
                        testID="rule-directory-browse"
                      />
                    </View>
                  </FormField>
                </View>

                <View class={isCompact() ? "min-w-0" : "min-w-0 flex-1"}>
                  <FormField label="动作类别">
                    <View class="gap-1.5">
                      <TextField
                        value={draft().category}
                        onChange={(category) => patchDraft({ category })}
                        onSubmit={save}
                        accessibilityLabel="动作类别"
                        placeholder="留空不限（例如 code）"
                        testID="rule-category"
                      />
                      <View class="flex-row flex-wrap items-center gap-1.5" testID="rule-category-presets">
                        {CATEGORY_PRESETS.map((preset) => {
                          const active = () => draft().category.trim() === preset;
                          return (
                            <Pressable
                              onPress={() => patchDraft({ category: active() ? "" : preset })}
                              accessibilityLabel={`动作类别快捷项 ${preset}`}
                              testID={`rule-category-preset-${preset}`}
                              class={`rounded-full px-2 py-0.5 ${
                                active() ? "bg-primary" : "bg-surface-subtle hover:bg-chip"
                              }`}
                            >
                              <Text
                                class={`text-[11px] font-medium ${
                                  active() ? "text-primary-foreground" : "text-muted-foreground"
                                }`}
                              >
                                {preset}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                  </FormField>
                </View>
              </View>

              <If when={!valid()}>
                <Text class="text-caption text-feedback-warning" testID="rule-editor-validation">
                  请至少填写匹配关键词、限定目录或动作类别中的一项
                </Text>
              </If>
            </View>

            {/* Section 2: 派活目标 (THEN) */}
            <View class="gap-3" testID="rule-section-then">
              <Text role="header" class="text-caption font-semibold text-faint-foreground">
                2. 派活目标与执行配置（THEN）
              </Text>

              <View class="min-w-0">
                <FormField label="派活对象">
                  <SelectField
                    form
                    accessibilityLabel="派活对象"
                    value={draft().assignee}
                    options={assigneeOpts()}
                    onChange={handleAssigneeChange}
                    testID="rule-editor-assignee"
                  />
                </FormField>
              </View>

              <If when={isHerdrRuleAssignee(draft().assignee)}>
                <View class="rounded-row border border-border-subtle bg-surface-subtle/65 p-3.5">
                  <HerdrRuleFields
                    idPrefix="rule-editor"
                    twoColumn={() => !isCompact()}
                    assignee={() => draft().assignee}
                    agent={() => draft().herdrAgent}
                    model={() => draft().herdrModel}
                    thinkingLevel={() => draft().herdrThinkingLevel}
                    space={() => draft().herdrSpace}
                    worktree={() => draft().herdrWorktree}
                    onChange={(patch) =>
                      patchDraft({
                        herdrAgent: patch.herdrAgent ?? "",
                        herdrModel: patch.herdrModel ?? "",
                        herdrThinkingLevel: patch.herdrThinkingLevel ?? "",
                        herdrSpace: patch.herdrSpace ?? "",
                        herdrWorktree: patch.herdrWorktree === true,
                      })
                    }
                  />
                </View>
              </If>

              <View class="rounded-row border border-border-subtle bg-card">
                <View class="flex-row items-center justify-between gap-3 px-3.5 py-2.5">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-label font-medium text-foreground">每次派工先问我</Text>
                    <Text class="text-caption text-muted-foreground">命中此规矩时，实际派发前先弹出确认</Text>
                  </View>
                  <Switch
                    label="每次派工先问我"
                    checked={draft().askFirst}
                    onChange={(askFirst) => patchDraft({ askFirst })}
                    testID="rule-editor-ask-first"
                  />
                </View>

                <View class="flex-row items-center justify-between gap-3 border-t border-divider px-3.5 py-2.5">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-label font-medium text-foreground">启用此规矩</Text>
                    <Text class="text-caption text-muted-foreground">停用后保留配置，不参与自动派工匹配</Text>
                  </View>
                  <Switch
                    label="启用此规矩"
                    checked={draft().enabled}
                    onChange={(enabled) => patchDraft({ enabled })}
                    testID="rule-editor-enabled"
                  />
                </View>
              </View>
            </View>
          </Scroll>

          <ModalFooter
            leading={
              <If
                when={!draft().isNew}
                else={<Text class="text-caption text-muted-foreground">正在新建规矩</Text>}
              >
                <If
                  when={confirmDelete()}
                  else={
                    <Pressable
                      onPress={() => confirmDelete.set(true)}
                      disabled={Boolean(pendingDelete())}
                      accessibilityLabel={`删除 ${draft().name}`}
                      testID="rule-editor-delete"
                      class="h-8 flex-row items-center gap-1.5 rounded-full px-2.5 hover:bg-feedback-error-bg active:bg-feedback-error-bg disabled:opacity-50"
                    >
                      <Icon name="trash" size={14} color={token("feedback-error")} />
                      <Text class="text-label font-medium text-feedback-error">删除规矩</Text>
                    </Pressable>
                  }
                >
                  <View class="flex-row items-center gap-2" testID="rule-editor-delete-confirm-bar">
                    <Text class="text-caption font-medium text-feedback-error">确认删除这条规矩？</Text>
                    <Button
                      label="取消"
                      size="sm"
                      variant="secondary"
                      disabled={Boolean(pendingDelete())}
                      onPress={() => confirmDelete.set(false)}
                      testID="rule-editor-delete-cancel"
                    />
                    <Pressable
                      onPress={executeDelete}
                      disabled={Boolean(pendingDelete())}
                      accessibilityLabel={`确认删除 ${draft().name}`}
                      testID="rule-editor-delete-confirm"
                      class="h-8 flex-row items-center justify-center rounded-full border border-feedback-error bg-feedback-error-bg px-3 hover:opacity-90 active:opacity-80 disabled:opacity-50"
                    >
                      <Text class="text-caption font-semibold text-feedback-error">
                        {pendingDelete() ? "删除中…" : "确认删除"}
                      </Text>
                    </Pressable>
                  </View>
                </If>
              </If>
            }
          >
            <Button
              label={props.onClose ? "关闭" : "重置"}
              variant="secondary"
              size="md"
              onPress={handleCancel}
              disabled={Boolean(pendingSave())}
              testID="rule-editor-cancel"
            />
            <Button
              label={pendingSave() ? "保存中…" : draft().isNew ? "创建规矩" : "保存修改"}
              variant="primary"
              size="md"
              onPress={save}
              disabled={!valid() || Boolean(pendingSave())}
              testID="rule-editor-save"
            />
          </ModalFooter>
        </View>
      </If>
    </View>
  );
}
