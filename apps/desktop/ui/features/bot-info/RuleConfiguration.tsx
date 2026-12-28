import { computed, effect, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import {
  Button,
  EmptyState,
  FormField,
  Group,
  ListRow,
  Modal,
  ModalFooter,
  ModalHeader,
  Pressable,
  SectionLabel,
  SelectField,
  Switch,
  TextField,
  type SelectOption,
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
  createEmptyRuleDraft,
  draftToRule,
  formatRuleTargetSummary,
  formatRuleTriggerSummary,
  isRuleDraftValid,
  ruleToDraft,
  type RuleDraft,
} from "./rule-draft";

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

  return (
    <View class="gap-3.5" testID={`${props.idPrefix}-herdr-fields`}>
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
            placeholder="留空跟随默认，例如 gpt-6.2-sol"
            accessibilityLabel="填写 Herdr 模型"
            testID={`${props.idPrefix}-herdr-model-input`}
          />
        </FormField>
      </If>

      <If when={modelCtrl().mode === "unsupported" && Boolean(modelCtrl().reason)}>
        <Text class="text-caption text-muted-foreground" testID={`${props.idPrefix}-herdr-model-note`}>
          {modelCtrl().reason!}
        </Text>
      </If>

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
        <Text class="text-caption text-muted-foreground" testID={`${props.idPrefix}-herdr-thinking-note`}>
          {thinkingCtrl().reason!}
        </Text>
      </If>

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

      <View class="flex-row items-center justify-between gap-3 pt-1">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-body text-foreground">在独立 Git Worktree 中运行</Text>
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

export type RuleEditorController = {
  draft: () => RuleDraft | null;
  saving: () => boolean;
  openCreate: (botId: string) => void;
  openEdit: (rule: RouteRule, effectiveEnabled: boolean) => void;
  patch: (patch: Partial<RuleDraft>) => void;
  save: () => void;
  close: () => void;
  onBeforeSave: (listener: ((ruleId: string) => void) | null) => void;
};

export function createRuleEditorController(): RuleEditorController {
  const draft = signal<RuleDraft | null>(null);
  const pendingSave = signal<{ requestId: string; ruleId: string } | null>(null);
  let beforeSaveListener: ((ruleId: string) => void) | null = null;

  effect(() => {
    const op = pendingSave();
    if (!op) return;
    const status = requestStatus(op.requestId);
    if (!status || status.status === "pending") return;
    untracked(() => {
      pendingSave.set(null);
      if (status.status === "succeeded") {
        draft.set(null);
      }
    });
  });

  const openCreate = (botId: string) => {
    draft.set(createEmptyRuleDraft(botId, `rule-${requestId()}`));
  };

  const openEdit = (rule: RouteRule, effectiveEnabled: boolean) => {
    draft.set({
      ...ruleToDraft(rule),
      enabled: effectiveEnabled,
    });
  };

  const patch = (next: Partial<RuleDraft>) => {
    const current = untracked(draft);
    if (!current) return;
    draft.set({ ...current, ...next });
  };

  const save = () => {
    const current = untracked(draft);
    if (!current || !isRuleDraftValid(current) || untracked(pendingSave)) return;
    const nextRule = draftToRule(current, runtime().connectors);
    const reqId = requestId();
    beforeSaveListener?.(nextRule.id);
    pendingSave.set({ requestId: reqId, ruleId: nextRule.id });
    command({ type: "rule.upsert", rule: nextRule }, reqId);
  };

  const close = () => {
    if (untracked(pendingSave)) return;
    draft.set(null);
  };

  return {
    draft,
    saving: () => pendingSave() !== null,
    openCreate,
    openEdit,
    patch,
    save,
    close,
    onBeforeSave: (listener) => {
      beforeSaveListener = listener;
    },
  };
}

export function RuleEditorModal(props: { editor: RuleEditorController }) {
  const options = computed(() => assigneeOptions().map(({ value, title }) => ({ value, title })));
  const open = () => props.editor.draft() !== null;
  const current = () => props.editor.draft();
  const valid = () => {
    const d = current();
    return d ? isRuleDraftValid(d) : false;
  };
  const assigneeOpts = () => {
    const base = options();
    const cur = current()?.assignee ?? "";
    if (cur && !base.some((o) => o.value === cur)) {
      return [...base, { value: cur, title: `${cur}（当前配置）` }];
    }
    return base;
  };

  const browseDirectory = async () => {
    try {
      const picked = await pickFolder("选择规矩限定目录");
      if (picked) props.editor.patch({ directory: picked });
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    }
  };

  const handleAssigneeChange = (nextAssignee: string) => {
    if (!isHerdrRuleAssignee(nextAssignee)) {
      props.editor.patch({
        assignee: nextAssignee,
        herdrAgent: "",
        herdrModel: "",
        herdrThinkingLevel: "",
        herdrSpace: "",
        herdrWorktree: false,
      });
      return;
    }
    const prevAssignee = current()?.assignee ?? "";
    props.editor.patch({
      assignee: nextAssignee,
      ...(prevAssignee !== nextAssignee ? { herdrSpace: "" } : {}),
    });
  };

  return (
    <Modal
      open={open()}
      onClose={props.editor.close}
      width={Math.min(620, windowSize().width - 32)}
      height={Math.min(680, windowSize().height - 32)}
      feedbackWithinCard
      testID="rule-editor-dialog"
    >
      <ModalHeader
        title={current()?.isNew ? "新建规矩" : "编辑规矩"}
        onClose={props.editor.close}
      />
      <If when={current()}>{(entry) => (
        <>
          <Scroll class="min-h-0 flex-1" contentClass="gap-4 px-6 py-4" testID="rule-editor-form">
            <View class="gap-3">
              <SectionLabel title="基本信息与触发条件" first />
              <FormField label="规矩名称" hint="可留空，保存时将自动使用触发条件命名">
                <TextField
                  value={entry().name}
                  onChange={(name) => props.editor.patch({ name })}
                  onSubmit={props.editor.save}
                  accessibilityLabel="规矩名称"
                  placeholder="例如：代码重构交给 Herdr"
                  testID="rule-name"
                />
              </FormField>

              <FormField label="匹配关键词" hint="多个关键词用逗号分隔，输入 * 表示匹配全部任务">
                <TextField
                  value={entry().keywords}
                  onChange={(keywords) => props.editor.patch({ keywords })}
                  onSubmit={props.editor.save}
                  accessibilityLabel="规矩关键词"
                  placeholder="匹配关键词，用逗号分隔"
                  testID="rule-keywords"
                />
              </FormField>

              <FormField label="限定目录">
                <View class="flex-row items-center gap-2.5">
                  <View class="min-w-0 flex-1">
                    <TextField
                      value={entry().directory}
                      onChange={(directory) => props.editor.patch({ directory })}
                      onSubmit={props.editor.save}
                      accessibilityLabel="规矩目录"
                      placeholder="限定目录，可留空"
                      testID="rule-directory"
                    />
                  </View>
                  <Button
                    label="选择目录"
                    variant="secondary"
                    size="md"
                    onPress={() => void browseDirectory()}
                    testID="rule-directory-browse"
                  />
                </View>
              </FormField>

              <FormField label="动作类别">
                <TextField
                  value={entry().category}
                  onChange={(category) => props.editor.patch({ category })}
                  onSubmit={props.editor.save}
                  accessibilityLabel="动作类别"
                  placeholder="动作类别，可留空（例如 code）"
                  testID="rule-category"
                />
              </FormField>

              <If when={!valid()}>
                <Text class="text-caption text-muted-foreground" testID="rule-editor-validation">
                  请至少填写匹配关键词、限定目录或动作类别中的一项
                </Text>
              </If>
            </View>

            <View class="gap-3">
              <SectionLabel title="派活目标与执行配置" first />
              <FormField label="派活对象">
                <SelectField
                  form
                  accessibilityLabel="派活对象"
                  value={entry().assignee}
                  options={assigneeOpts()}
                  onChange={handleAssigneeChange}
                  testID="rule-editor-assignee"
                />
              </FormField>

              <If when={isHerdrRuleAssignee(entry().assignee)}>
                <View class="rounded-card border border-border bg-secondary p-4">
                  <HerdrRuleFields
                    idPrefix="rule-editor"
                    assignee={() => entry().assignee}
                    agent={() => entry().herdrAgent}
                    model={() => entry().herdrModel}
                    thinkingLevel={() => entry().herdrThinkingLevel}
                    space={() => entry().herdrSpace}
                    worktree={() => entry().herdrWorktree}
                    onChange={(patch) =>
                      props.editor.patch({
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

              <Group density="compact">
                <ListRow
                  title="每次派工先问我"
                  description="命中此规矩时，派发前先弹出确认"
                  trailing={
                    <Switch
                      label="每次派工先问我"
                      checked={entry().askFirst}
                      onChange={(askFirst) => props.editor.patch({ askFirst })}
                      testID="rule-editor-ask-first"
                    />
                  }
                />
                <ListRow
                  title="启用此规矩"
                  description="停用后保留配置，不会自动匹配派工"
                  trailing={
                    <Switch
                      label="启用此规矩"
                      checked={entry().enabled}
                      onChange={(enabled) => props.editor.patch({ enabled })}
                      testID="rule-editor-enabled"
                    />
                  }
                />
              </Group>
            </View>
          </Scroll>
          <ModalFooter>
            <Button
              label="取消"
              variant="secondary"
              size="md"
              onPress={props.editor.close}
              disabled={props.editor.saving()}
              testID="rule-editor-cancel"
            />
            <Button
              label={props.editor.saving() ? "保存中…" : "保存"}
              variant="primary"
              size="md"
              onPress={props.editor.save}
              disabled={!valid() || props.editor.saving()}
              testID="rule-editor-save"
            />
          </ModalFooter>
        </>
      )}</If>
    </Modal>
  );
}

export function RuleConfiguration(props: { botId: string; editor?: RuleEditorController }) {
  const localEditor = props.editor ? null : createRuleEditorController();
  const editor = props.editor ?? localEditor!;
  const pendingDelete = signal<{ requestId: string; ruleId: string; name: string } | null>(null);
  const confirmDeleteId = signal<string | null>(null);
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

  const enabledCount = computed(() => rules().filter((rule) => isRuleEnabled(rule)).length);

  // Clear stale optimistic toggle when full edits for a rule are saved via modal.
  editor.onBeforeSave((ruleId) => {
    const toggles = untracked(pendingToggles);
    if (Object.hasOwn(toggles, ruleId)) {
      const rest = { ...toggles };
      delete rest[ruleId];
      pendingToggles.set(rest);
    }
  });

  // Reset transient UI state when switching to another Bot.
  let lastBotId = props.botId;
  effect(() => {
    const id = props.botId;
    if (id !== lastBotId) {
      lastBotId = id;
      editor.close();
      confirmDeleteId.set(null);
      pendingDelete.set(null);
      pendingToggles.set({});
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
        notify(
          "error",
          `切换规矩${target ? `「${target.name}」` : ""}失败：${status.message}`,
          entry.requestId,
        );
      }
    }
    if (dirty) untracked(() => pendingToggles.set(next));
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
        if (confirmDeleteId() === op.ruleId) confirmDeleteId.set(null);
        notify("success", `已删除规矩「${op.name}」`, op.requestId);
      }
    });
  });

  const openCreate = () => {
    confirmDeleteId.set(null);
    editor.openCreate(props.botId);
  };

  const openEdit = (rule: RouteRule) => {
    confirmDeleteId.set(null);
    editor.openEdit(rule, isRuleEnabled(rule));
  };

  const toggleRuleEnabled = (rule: RouteRule, nextEnabled: boolean) => {
    const reqId = requestId();
    pendingToggles.set({
      ...untracked(pendingToggles),
      [rule.id]: { enabled: nextEnabled, requestId: reqId },
    });
    const nextRule = sanitizeHerdrRulePatch(
      { ...rule, enabled: nextEnabled, confirmed: true },
      runtime().connectors,
    );
    command({ type: "rule.upsert", rule: nextRule }, reqId);
  };

  const executeDelete = (rule: RouteRule) => {
    if (untracked(pendingDelete)) return;
    const reqId = requestId();
    const toggles = untracked(pendingToggles);
    if (Object.hasOwn(toggles, rule.id)) {
      const rest = { ...toggles };
      delete rest[rule.id];
      pendingToggles.set(rest);
    }
    pendingDelete.set({ requestId: reqId, ruleId: rule.id, name: rule.name });
    command({ type: "rule.delete", botId: props.botId, ruleId: rule.id }, reqId);
  };

  return (
    <View class="w-full min-w-0 gap-3" testID="rule-list-view">
      <View class="flex-row items-center justify-between gap-3" testID="rule-list-header">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-body font-semibold text-foreground">派工规矩</Text>
          <Text class="text-caption text-muted-foreground" testID="rule-list-summary">
            {rules().length === 0
              ? "按关键词、目录或类别自动指定默认派活对象"
              : `共 ${rules().length} 条规矩 · ${enabledCount()} 条已启用`}
          </Text>
        </View>
        <Button
          label="新建规矩"
          icon="plus"
          variant="primary"
          size="md"
          onPress={openCreate}
          testID="rule-create"
        />
      </View>

      <If when={rules().length === 0}>
        <EmptyState text="暂无规矩，点击右上角「新建规矩」添加第一条" />
      </If>

      <View class="w-full min-w-0 gap-2.5" testID="rule-cards">
        <Each of={rules()} key={(r) => r.id}>{(rule) => {
          const enabled = () => isRuleEnabled(rule());
          const confirming = () => confirmDeleteId() === rule().id;
          const deleting = () => pendingDelete()?.ruleId === rule().id;
          return (
            <View
              testID={`rule-card-${rule().id}`}
              class={`w-full min-w-0 gap-2 rounded-card border border-border px-4 py-3 ${
                enabled() ? "bg-card" : "bg-secondary"
              }`}
            >
              <View class="flex-row items-center justify-between gap-3">
                <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                  <Text
                    testID={`rule-card-title-${rule().id}`}
                    class={`text-body font-semibold ${enabled() ? "text-foreground" : "text-muted-foreground"}`}
                  >
                    {rule().name}
                  </Text>
                  <If when={!enabled()}>
                    <Text class="rounded-full bg-chip px-2 py-0.5 text-caption text-muted-foreground">
                      已停用
                    </Text>
                  </If>
                  <If when={rule().askFirst}>
                    <Text class="rounded-full bg-chip px-2 py-0.5 text-caption text-muted-foreground">
                      派前先问
                    </Text>
                  </If>
                  <If when={!rule().confirmed}>
                    <Text class="rounded-full bg-feedback-warning-bg px-2 py-0.5 text-caption text-feedback-warning">
                      待确认
                    </Text>
                  </If>
                </View>
                <View class="shrink-0 pl-1">
                  <Switch
                    label={`启用 ${rule().name}`}
                    checked={enabled()}
                    onChange={(next) => toggleRuleEnabled(rule(), next)}
                    testID={`rule-toggle-${rule().id}`}
                  />
                </View>
              </View>

              <View class="gap-1">
                <Text class="text-caption text-muted-foreground" testID={`rule-trigger-${rule().id}`}>
                  {formatRuleTriggerSummary(rule())}
                </Text>
                <Text
                  class={`text-caption ${enabled() ? "text-foreground" : "text-muted-foreground"}`}
                  testID={`rule-target-${rule().id}`}
                >
                  {formatRuleTargetSummary(
                    rule(),
                    assigneeTitle(rule().assignee),
                    runtime().connectors,
                    herdrWorkspaces(),
                  )}
                </Text>
              </View>

              <If
                when={confirming()}
                else={
                  <View class="flex-row items-center justify-end gap-2 border-t border-divider pt-2">
                    <Button
                      label="编辑"
                      size="sm"
                      variant="secondary"
                      onPress={() => openEdit(rule())}
                      accessibilityLabel={`编辑 ${rule().name}`}
                      testID={`rule-edit-${rule().id}`}
                    />
                    <Button
                      label="删除"
                      icon="trash"
                      size="sm"
                      variant="ghost"
                      onPress={() => confirmDeleteId.set(rule().id)}
                      accessibilityLabel={`删除 ${rule().name}`}
                      testID={`rule-delete-${rule().id}`}
                    />
                  </View>
                }
              >
                <View
                  class="flex-row items-center justify-between gap-2 border-t border-divider pt-2"
                  testID={`rule-delete-confirm-bar-${rule().id}`}
                >
                  <Text class="min-w-0 flex-1 text-caption text-feedback-error">
                    确认删除这条规矩？
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <Button
                      label="取消"
                      size="sm"
                      variant="secondary"
                      disabled={deleting()}
                      onPress={() => confirmDeleteId.set(null)}
                      testID={`rule-delete-cancel-${rule().id}`}
                    />
                    <Pressable
                      onPress={() => executeDelete(rule())}
                      disabled={deleting()}
                      accessibilityLabel={`确认删除 ${rule().name}`}
                      testID={`rule-delete-confirm-${rule().id}`}
                      class="h-[34px] flex-row items-center justify-center rounded-full border border-feedback-error bg-feedback-error-bg px-3.5 hover:opacity-90 active:opacity-80 disabled:opacity-50"
                    >
                      <Text class="text-label font-medium text-feedback-error">
                        {deleting() ? "删除中…" : "确认删除"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </If>
            </View>
          );
        }}</Each>
      </View>

      {localEditor ? <RuleEditorModal editor={localEditor} /> : null}
    </View>
  );
}
