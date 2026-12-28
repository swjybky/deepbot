import { computed, effect, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { DEFAULT_BOT_MAX_CONCURRENT } from "../../../../../packages/agent/src/defaults";
import type {
  BloubExpressionId,
  BloubMaterialId,
  BloubViewId,
  BotAgentConfig,
  ExecutorSettings,
} from "../../../../../packages/agent/src/protocol";
import { AutoField, BotAvatar, BotAvatarEditor, BotModelSelector, Button, IconButton, Group, ListRow, Modal, ModalHeader, Pressable, SectionLabel, Switch, TextField, type BotAvatarMode } from "../../components";
import { botDutySummary, currentRuntimeBot, shapeOf } from "../../state/bots";
import { notify } from "../../state/feedback";
import { ensureLocalAgentModelsLoaded, localAgentRefreshing, refreshLocalAgentModels } from "../../state/local-agents";
import { command, runtime, type RuntimeBot } from "../../state/runtime";
import { botConfiguration, closeModal, modal, openBotConfiguration, openModal, openSupervisorMembers, settingsSection } from "../../state/ui";
import { resolveBotBloub, type BloubPhase1MaterialId } from "../../theme/avatar";
import { createRuleEditorController, RuleConfiguration, RuleEditorModal } from "./RuleConfiguration";
import { RoutineConfiguration } from "./RoutineConfiguration";

export function BotConfiguration() {
  const update = (
    patch: Partial<Pick<RuntimeBot, "name" | "shape" | "color" | "instructions" | "modelConfigId" | "maxConcurrent" | "folders">> & {
      avatarStyle?: string | null;
      avatarExpression?: BloubExpressionId | null;
      avatarMaterial?: BloubMaterialId | null;
      avatarView?: BloubViewId | null;
      avatarImage?: string | null;
      agentConfig?: BotAgentConfig | null;
      thinkingLevel?: ExecutorSettings["thinkingLevel"] | null;
    },
  ) => {
    const bot = currentRuntimeBot();
    if (bot) command({ type: "bot.upsert", bot: { id: bot.id, name: bot.name, ...patch } });
  };
  const avatarMode = signal<BotAvatarMode>(untracked(currentRuntimeBot)?.avatarImage ? "image" : "builtin");
  let lastBotId = untracked(currentRuntimeBot)?.id ?? "";
  effect(() => {
    const bot = currentRuntimeBot();
    const id = bot?.id ?? "";
    if (id !== lastBotId) {
      lastBotId = id;
      avatarMode.set(bot?.avatarImage ? "image" : "builtin");
    }
  });
  const validateConcurrency = (value: string) => {
    if (/^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) return true;
    notify("error", "事项并发上限必须是正整数");
    return false;
  };
  const folder = signal("");
  const folders = () => currentRuntimeBot()?.folders ?? [];
  const members = computed(() => {
    const list = runtime().bots;
    return (currentRuntimeBot()?.memberBotIds ?? []).flatMap((id) => {
      const member = list.find((b) => b.id === id);
      return member ? [member] : [];
    });
  });
  const addFolder = () => { const path = folder().trim(); if (!path) return; update({ folders: [...new Set([...folders(), path])] }); folder.set(""); };
  return <View class="w-full min-w-0 self-stretch gap-2.5" testID="bot-configuration">
    <If when={currentRuntimeBot()}>{(bot) => <>
      <If when={!!bot().supervisor}>
        <View class="w-full min-w-0 self-stretch gap-1.5" testID="supervisor-group">
          <SectionLabel title="主管" first />
          <Group density="compact">
            <Each of={members()} key={(member) => member.id}>{(member) =>
              <ListRow testID={`supervisor-member-${member().id}`}
                leading={
                  <BotAvatar
                    shape={shapeOf(member().shape, member().id)}
                    color={member().color}
                    style={member().avatarStyle}
                    expression={member().avatarExpression}
                    material={member().avatarMaterial}
                    view={member().avatarView}
                    image={member().avatarImage}
                    size={30}
                    mood="resting"
                    seed={member().id}
                  />
                }
                title={member().name} description={botDutySummary(member())} singleLineDescription />
            }</Each>
            <Pressable onPress={() => openSupervisorMembers(bot().id)} testID="manage-members"
              accessibilityLabel={members().length > 0 ? `管理成员，共 ${members().length} 个 Bot` : "暂无成员，管理成员"}
              tooltip="管理成员" class="mx-1 flex-row items-center justify-between gap-2 rounded-field px-2.5 py-2.5 hover:bg-secondary active:bg-chip">
              <Text class="min-w-0 flex-1 line-clamp-1 text-body text-foreground">{members().length > 0 ? "管理成员" : "暂无成员"}</Text>
              <If when={members().length > 0}>
                <Text testID="supervisor-member-count" class="shrink-0 text-caption text-muted-foreground">{`${members().length} 个 Bot`}</Text>
              </If>
            </Pressable>
          </Group>
        </View>
      </If>
      <AutoField identity={bot().id} label="名字" value={bot().name} onCommit={(name) => update({ name })} testID="bot-config-name" />
      <View class="w-full gap-2 pt-1" testID="bot-config-avatar-section">
        <SectionLabel title="头像与主题色" first />
        <View class="w-full rounded-card border border-edge bg-card p-3">
          {(() => {
            const resolved = () => resolveBotBloub(bot());
            const editorMaterial = (): BloubPhase1MaterialId => {
              const mat = resolved().material;
              return mat === "sticker" || mat === "matrix" ? mat : "flat";
            };
            return (
              <BotAvatarEditor
                layout="panel"
                testIdPrefix="bot-config"
                mode={avatarMode()}
                onModeChange={(next) => avatarMode.set(next)}
                shape={resolved().shape}
                onShapeChange={(shape) => {
                  avatarMode.set("builtin");
                  update({ shape, ...(bot().avatarImage ? { avatarImage: null } : {}) });
                }}
                expression={resolved().expression}
                onExpressionChange={(avatarExpression) => {
                  avatarMode.set("builtin");
                  update({ avatarExpression, ...(bot().avatarImage ? { avatarImage: null } : {}) });
                }}
                material={editorMaterial()}
                onMaterialChange={(avatarMaterial) => {
                  avatarMode.set("builtin");
                  update({ avatarMaterial, ...(bot().avatarImage ? { avatarImage: null } : {}) });
                }}
                color={bot().color}
                onColorChange={(color) => update({ color })}
                onRandomize={(next) => {
                  avatarMode.set("builtin");
                  update({
                    shape: next.shape,
                    color: next.color,
                    avatarExpression: next.expression,
                    avatarMaterial: next.material,
                    ...(bot().avatarImage ? { avatarImage: null } : {}),
                  });
                }}
                image={bot().avatarImage}
                onImageSelect={(avatarImage) => {
                  avatarMode.set("image");
                  update({ avatarImage });
                }}
                onResetBuiltin={() => {
                  avatarMode.set("builtin");
                  update({ avatarImage: null });
                }}
              />
            );
          })()}
        </View>
      </View>
      <AutoField identity={bot().id} label="人设与工作要求" value={bot().instructions} allowEmpty onCommit={(instructions) => update({ instructions })} testID="bot-config-instructions" />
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
      <AutoField identity={bot().id} label="事项并发上限" value={String(bot().maxConcurrent ?? DEFAULT_BOT_MAX_CONCURRENT)} allowEmpty validate={validateConcurrency} onCommit={(value) => update({ maxConcurrent: Number(value) })} testID="bot-config-max-concurrent" />
      <Pressable
        onPress={() => openBotConfiguration("rules")}
        testID="bot-config-rules"
        accessibilityLabel="规矩"
        class="flex-row items-center justify-between gap-2 rounded-card border border-border bg-card px-3.5 py-[13px] hover:bg-secondary active:bg-chip"
      >
        <Text class="min-w-0 flex-1 line-clamp-1 text-body text-foreground">规矩</Text>
        <If when={runtime().rules.some((r) => r.botId === bot().id)}>
          <Text testID="bot-config-rules-count" class="shrink-0 text-caption text-muted-foreground">
            {`${runtime().rules.filter((r) => r.botId === bot().id).length} 条`}
          </Text>
        </If>
      </Pressable>
      <View class="flex-row items-center justify-between gap-2 pt-2">
        <SectionLabel title="技能" first />
        <Button
          size="sm"
          variant="ghost"
          label="管理技能库"
          onPress={() => {
            settingsSection.set("skills");
            openModal("settings");
          }}
          testID="bot-config-skills-manage"
        />
      </View>
      <Group density="compact" testID="bot-config-skills">
        <Each of={runtime().skills ?? []} key={(skill) => skill.id}>{(skill) => {
          const enabled = () => Boolean(bot().skillIds?.includes(skill().id));
          return (
            <If
              when={skill().health === "ready"}
              else={
                <ListRow
                  title={skill().name}
                  description={skill().reason ?? "技能目录异常"}
                  singleLineDescription
                  trailing={
                    <If
                      when={enabled()}
                      else={
                        <Switch
                          label={`启用技能 ${skill().name}`}
                          checked={false}
                          disabled
                          onChange={() => {}}
                          testID={`bot-skill-switch-${skill().id}`}
                        />
                      }
                    >
                      <IconButton
                        icon="trash"
                        variant="ghost"
                        label={`移除异常技能 ${skill().name}`}
                        onPress={() => command({ type: "bot.skill.set", botId: bot().id, skillId: skill().id, enabled: false })}
                        testID={`bot-skill-remove-stale-${skill().id}`}
                      />
                    </If>
                  }
                />
              }
            >
              <ListRow
                title={skill().name}
                description={skill().description}
                singleLineDescription
                trailing={
                  <Switch
                    label={`启用技能 ${skill().name}`}
                    checked={enabled()}
                    onChange={(next) => command({ type: "bot.skill.set", botId: bot().id, skillId: skill().id, enabled: next })}
                    testID={`bot-skill-switch-${skill().id}`}
                  />
                }
              />
            </If>
          );
        }}</Each>
        <Each of={(bot().skillIds ?? []).filter((id) => !(runtime().skills ?? []).some((s) => s.id === id))} key={(id: string) => id}>{(id) =>
          <ListRow
            testID={`bot-skill-stale-${id()}`}
            title={`已移除的技能：${id()}`}
            description="共享目录中已找不到该技能，不会加载到对话"
            trailing={
              <IconButton
                icon="trash"
                variant="ghost"
                label={`移除失效技能 ${id()}`}
                onPress={() => command({ type: "bot.skill.set", botId: bot().id, skillId: id(), enabled: false })}
                testID={`bot-skill-remove-stale-${id()}`}
              />
            }
          />
        }</Each>
        <If when={(runtime().skills ?? []).length === 0 && (bot().skillIds ?? []).length === 0}>
          <ListRow
            title="暂无共享技能"
            description="在「设置 → 技能」中导入后，可在此为当前 Bot 单独启停"
            testID="bot-skills-empty"
          />
        </If>
      </Group>
      <SectionLabel title="文件夹" />
      <Group density="compact">
        <ListRow title="工作区" description={bot().workspace} />
        <ListRow title="公共文件夹" description={runtime().sharedFolder} />
        {bot().detachedFolders?.length ? <ListRow title="已分离原主机目录（仅参考）" description={bot().detachedFolders!.join("，")} testID="bot-detached-folders" /> : null}
        <Each of={bot().folders} key={(path: string) => path}>{(path) => <ListRow title={path().split("/").filter(Boolean).at(-1) ?? path()} description={path()} trailing={<IconButton icon="trash" variant="ghost" label={`移除 ${path()}`} onPress={() => update({ folders: folders().filter((p) => p !== path()) })} testID={`bot-folder-remove-${path()}`} />} />}</Each>
        {bot().folders.length === 0 ? <ListRow title="暂无关联文件夹" description="让 Bot 记住你的工作文件夹，或在下面添加" /> : null}
      </Group>
      <View class="flex-row items-center gap-2"><View class="min-w-0 flex-1"><TextField value={folder()} onChange={(v) => folder.set(v)} onSubmit={addFolder} accessibilityLabel="关联文件夹路径" placeholder="关联一个绝对路径" testID="bot-folder-input" /></View><IconButton icon="plus" label="关联文件夹" disabled={!folder().trim()} onPress={addFolder} testID="bot-folder-add" /></View>
    </>}</If>
  </View>;
}

export function BotConfigurationDialog() {
  const selection = () => modal() === "botConfiguration" ? botConfiguration() : null;
  const owner = () => runtime().bots.find((bot) => bot.id === selection()?.botId);
  const title = () => selection()?.section === "rules" ? "规矩" : "例行";
  const ruleEditor = createRuleEditorController();
  effect(() => {
    const entry = selection();
    if (!entry || entry.section !== "rules") {
      untracked(() => ruleEditor.close());
    }
  });
  return <>
    <Modal
      open={!!owner() && !ruleEditor.draft()}
      onClose={closeModal}
      width={Math.min(selection()?.section === "rules" ? 600 : 560, windowSize().width - 32)}
      height={Math.min(selection()?.section === "rules" ? 640 : 620, windowSize().height - 32)}
      feedbackWithinCard
      testID="bot-configuration-dialog"
    >
      <ModalHeader title={`${owner()?.name ?? ""} · ${title()}`} onClose={closeModal} />
      <If when={selection()}>{(entry) =>
        <Scroll class="min-h-0 flex-1" contentClass="gap-2.5 px-6 py-5" testID={`bot-config-${entry().section}-editor`}>
          {entry().section === "rules" ? <RuleConfiguration botId={entry().botId} editor={ruleEditor} /> : <RoutineConfiguration botId={entry().botId} />}
        </Scroll>
      }</If>
    </Modal>
    <RuleEditorModal editor={ruleEditor} />
  </>;
}
