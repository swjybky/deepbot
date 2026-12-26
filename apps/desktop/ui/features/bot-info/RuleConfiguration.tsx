import { signal, Text, View } from "nsh";
import { Button, FormField, Group, IconButton, ListRow, SectionLabel, SelectField, Switch, TextField } from "../../components";
import { pickFolder } from "../../services/folder-picker";
import { notify } from "../../state/feedback";
import { herdrWorkspaces } from "../../state/herdr";
import { assigneeOptions, command, requestId, runtime, type RouteRule } from "../../state/runtime";
import { focusAfterAdd } from "./focus-after-add";
import {
  formatHerdrRuleDescription,
  herdrConnectorForAssignee,
  herdrRuleAgentOptions,
  herdrRuleModelControl,
  herdrRuleSpaceOptions,
  herdrRuleThinkingControl,
  isHerdrRuleAssignee,
  resolveHerdrSpaceValue,
  sanitizeHerdrRulePatch,
} from "./herdr-rule-model";

type HerdrRulePatch = {
  herdrAgent: string | undefined;
  herdrModel: string | undefined;
  herdrThinkingLevel: string | undefined;
  herdrSpace: string | undefined;
  herdrWorktree: boolean | undefined;
};

function applyHerdrPatch(rule: RouteRule, patch: HerdrRulePatch): RouteRule {
  const {
    herdrAgent: _a,
    herdrModel: _m,
    herdrThinkingLevel: _t,
    herdrSpace: _s,
    herdrWorktree: _w,
    ...base
  } = rule;
  return {
    ...base,
    ...(patch.herdrAgent ? { herdrAgent: patch.herdrAgent } : {}),
    ...(patch.herdrModel ? { herdrModel: patch.herdrModel } : {}),
    ...(patch.herdrThinkingLevel ? { herdrThinkingLevel: patch.herdrThinkingLevel } : {}),
    ...(patch.herdrSpace ? { herdrSpace: patch.herdrSpace } : {}),
    ...(patch.herdrWorktree === true ? { herdrWorktree: true } : {}),
  };
}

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
  const thinkingCtrl = () => herdrRuleThinkingControl(connector(), props.agent(), props.model(), props.thinkingLevel());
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
    const nextThinkingCtrl = herdrRuleThinkingControl(connector(), props.agent(), cleanModel, props.thinkingLevel());
    const keepThinking =
      nextThinkingCtrl.mode === "select" &&
      nextThinkingCtrl.options.some((opt) => opt.value === props.thinkingLevel().trim().toLowerCase());
    props.onChange({
      herdrAgent: props.agent().trim() || undefined,
      herdrModel: cleanModel || undefined,
      herdrThinkingLevel: keepThinking ? (props.thinkingLevel().trim().toLowerCase() || undefined) : undefined,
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
    <View class="gap-2" testID={`${props.idPrefix}-herdr-fields`}>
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

      <View class="flex-row items-center justify-between gap-2 py-1">
        <Text class="text-label text-foreground">在独立 Git Worktree 中运行</Text>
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

export function RuleConfiguration(props: { botId: string }) {
  const keywords = signal("");
  const directory = signal("");
  const category = signal("");
  const assignee = signal("self");
  const askFirst = signal(false);
  const newHerdrAgent = signal("");
  const newHerdrModel = signal("");
  const newHerdrThinkingLevel = signal("");
  const newHerdrSpace = signal("");
  const newHerdrWorktree = signal(false);

  const rules = () => runtime().rules.filter((rule) => rule.botId === props.botId);
  const { inputRef, afterAdd } = focusAfterAdd(rules);
  const options = () => assigneeOptions().map(({ value, title }) => ({ value, title }));
  const matches = () => keywords().split(/[,，]/).map((value) => value.trim()).filter(Boolean);
  const valid = () => !!(matches().length || directory().trim() || category().trim());

  const update = (rule: RouteRule) => {
    const cleaned = sanitizeHerdrRulePatch(rule, runtime().connectors);
    command({ type: "rule.upsert", rule: cleaned });
  };

  const resetNewHerdr = () => {
    newHerdrAgent.set("");
    newHerdrModel.set("");
    newHerdrThinkingLevel.set("");
    newHerdrSpace.set("");
    newHerdrWorktree.set(false);
  };

  const browseDirectory = async () => {
    try {
      const picked = await pickFolder("选择规矩限定目录");
      if (picked) directory.set(picked);
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    }
  };

  const add = () => {
    if (!valid()) return;
    const id = `rule-${requestId()}`;
    afterAdd(id);
    const draft: RouteRule = {
      id,
      botId: props.botId,
      name: matches().length ? keywords().trim() : directory().trim() || category().trim(),
      match: {
        ...(matches().length ? { keywords: matches() } : {}),
        ...(directory().trim() ? { directory: directory().trim() } : {}),
        ...(category().trim() ? { category: category().trim() } : {}),
      },
      assignee: assignee(),
      ...(isHerdrRuleAssignee(assignee()) && newHerdrAgent().trim() ? { herdrAgent: newHerdrAgent().trim() } : {}),
      ...(isHerdrRuleAssignee(assignee()) && newHerdrModel().trim() ? { herdrModel: newHerdrModel().trim() } : {}),
      ...(isHerdrRuleAssignee(assignee()) && newHerdrThinkingLevel().trim()
        ? { herdrThinkingLevel: newHerdrThinkingLevel().trim().toLowerCase() }
        : {}),
      ...(isHerdrRuleAssignee(assignee()) && newHerdrSpace().trim() ? { herdrSpace: newHerdrSpace().trim() } : {}),
      ...(isHerdrRuleAssignee(assignee()) && newHerdrWorktree() ? { herdrWorktree: true } : {}),
      askFirst: askFirst(),
      enabled: true,
      confirmed: true,
    };
    update(draft);
    keywords.set("");
    directory.set("");
    category.set("");
    resetNewHerdr();
  };

  return <>
    <Each of={rules()} key={(r) => r.id}>{(rule) => <Group density="compact">
      <ListRow
        title={rule().name}
        description={formatHerdrRuleDescription(rule(), runtime().connectors, herdrWorkspaces())}
        trailing={
          <Switch
            label={`启用 ${rule().name}`}
            checked={rule().enabled && rule().confirmed}
            onChange={(enabled) => update({ ...rule(), enabled })}
          />
        }
      />
      <View class="gap-2 px-3.5 pb-1">
        <FormField label="派活对象">
          <SelectField
            form
            accessibilityLabel={`修改 ${rule().name} 派活对象`}
            value={rule().assignee}
            options={options()}
            onChange={(nextAssignee) => update({ ...rule(), assignee: nextAssignee })}
            testID={`rule-assignee-${rule().id}`}
          />
        </FormField>
        <If when={isHerdrRuleAssignee(rule().assignee)}>
          <HerdrRuleFields
            idPrefix={`rule-${rule().id}`}
            assignee={() => rule().assignee}
            agent={() => rule().herdrAgent ?? ""}
            model={() => rule().herdrModel ?? ""}
            thinkingLevel={() => rule().herdrThinkingLevel ?? ""}
            space={() => rule().herdrSpace ?? ""}
            worktree={() => rule().herdrWorktree === true}
            onChange={(patch) => update(applyHerdrPatch(rule(), patch))}
          />
        </If>
      </View>
      <ListRow
        title="每次派工先问我"
        trailing={
          <Switch
            label={`确认 ${rule().name} 派工`}
            checked={rule().askFirst}
            onChange={(askFirst) => update({ ...rule(), askFirst })}
          />
        }
      />
    </Group>}</Each>
    {rules().length === 0 ? <Group density="compact"><ListRow title="暂无规矩" /></Group> : null}
    <SectionLabel title="添加规矩" />
    <TextField value={keywords()} onChange={(v) => keywords.set(v)} onSubmit={add} inputRef={inputRef} accessibilityLabel="规矩关键词" placeholder="匹配关键词，用逗号分隔" testID="rule-keywords" />
    <View class="flex-row items-center gap-2">
      <View class="min-w-0 flex-1">
        <TextField value={directory()} onChange={(v) => directory.set(v)} onSubmit={add} accessibilityLabel="规矩目录" placeholder="限定目录，可留空" testID="rule-directory" />
      </View>
      <Button label="选择目录" variant="secondary" size="sm" onPress={() => void browseDirectory()} testID="rule-directory-browse" />
    </View>
    <TextField value={category()} onChange={(v) => category.set(v)} onSubmit={add} accessibilityLabel="动作类别" placeholder="动作类别，可留空" testID="rule-category" />
    <Group density="compact">
      <ListRow title="每次派工先问我" trailing={<Switch label="每次派工先问我" checked={askFirst()} onChange={(v) => askFirst.set(v)} />} />
    </Group>
    <View class="flex-row items-end gap-2">
      <FormField label="派活对象">
        <SelectField
          form
          accessibilityLabel="新规矩的派活对象"
          value={assignee()}
          options={options()}
          onChange={(v) => {
            assignee.set(v);
            if (!isHerdrRuleAssignee(v)) resetNewHerdr();
          }}
          testID="rule-new-assignee"
        />
      </FormField>
      <IconButton icon="plus" label="添加规矩" onPress={add} disabled={!valid()} testID="rule-add" />
    </View>
    <If when={isHerdrRuleAssignee(assignee())}>
      <Group density="compact">
        <View class="px-3.5 py-2.5">
          <HerdrRuleFields
            idPrefix="rule-new"
            assignee={assignee}
            agent={newHerdrAgent}
            model={newHerdrModel}
            thinkingLevel={newHerdrThinkingLevel}
            space={newHerdrSpace}
            worktree={newHerdrWorktree}
            onChange={(patch) => {
              newHerdrAgent.set(patch.herdrAgent ?? "");
              newHerdrModel.set(patch.herdrModel ?? "");
              newHerdrThinkingLevel.set(patch.herdrThinkingLevel ?? "");
              newHerdrSpace.set(patch.herdrSpace ?? "");
              newHerdrWorktree.set(patch.herdrWorktree === true);
            }}
          />
        </View>
      </Group>
    </If>
  </>;
}
