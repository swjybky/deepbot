import { computed, Scroll, signal, token, View, type ViewProps } from "nsh";
import type { BotAgentConfig, ExecutorSettings } from "../../../../../packages/agent/src/protocol";
import { avatarHover, BotAvatar, BotModelSelector, Button, DirectionalPane, Modal, ModalBody, ModalFooter, ModalHeader, MOTION_MS, Pressable, SegmentedTabs, TextField } from "../../components";
import { runtime } from "../../state/runtime";
import { createBot } from "../../state/bots";
import { dismissFeedback } from "../../state/feedback";
import { ensureLocalAgentModelsLoaded, localAgentRefreshing, refreshLocalAgentModels } from "../../state/local-agents";
import { closeModal, modal, openBot } from "../../state/ui";
import { avatarShapes, botColors, type AvatarShapeId } from "../../theme/avatar";
import { ImportBot } from "./ImportBot";

const tabs = [
  { value: "create", label: "创建新 Bot", testID: "create-bot-tab-create" },
  { value: "import", label: "导入 Bot", testID: "create-bot-tab-import" },
] as const;

/** 创建新 Bot: a name, a shape and a color, previewed as the avatar on top. */
export function CreateBotDialog(props: { onLayout?: ViewProps["onLayout"] }) {
  const tab = signal<"create" | "import">("create");
  const open = computed(() => modal() === "createBot");
  const name = signal("");
  const modelConfigId = signal("");
  const agentConfig = signal<BotAgentConfig | undefined>(undefined);
  const thinkingLevel = signal<ExecutorSettings["thinkingLevel"] | undefined>(undefined);
  const selectedModel = () => modelConfigId() || runtime().defaultModelConfigId;
  const shape = signal<AvatarShapeId>("jelly");
  const color = signal<string>(botColors[2].hex);
  const canCreate = () => name().trim().length > 0 && (Boolean(agentConfig()) || runtime().modelConfigs.some(c => c.id === selectedModel()));

  const close = () => {
    closeModal();
    tab.set("create");
    name.set("");
    modelConfigId.set("");
    agentConfig.set(undefined);
    thinkingLevel.set(undefined);
  };
  const submit = () => {
    if (!canCreate()) return;
    createBot({
      name: name().trim(),
      shape: shape(),
      color: color(),
      modelConfigId: selectedModel(),
      ...(agentConfig() ? { agentConfig: agentConfig()! } : {}),
      ...(thinkingLevel() !== undefined ? { thinkingLevel: thinkingLevel()! } : {}),
    });
    close();
  };

  return (
    <Modal open={open()} onClose={close} width={440} height={706} feedbackWithinCard testID="create-bot">
      <View class="min-h-0 flex-1" onLayout={props.onLayout}>
      <ModalHeader tabs={<SegmentedTabs items={tabs} value={tab()} align="start" onChange={value => {
        dismissFeedback("import-bot");
        tab.set(value);
      }} />} onClose={close} />
      <DirectionalPane keyValue={tab()} direction={tab() === "import" ? 1 : -1} distance={18} duration={MOTION_MS.desktop.tab} class="min-h-0 flex-1">
      <If when={open() && tab() === "create"}>
      <Scroll class="min-h-0 flex-1">
      <ModalBody>
        <View class="items-center gap-5">
          <BotAvatar shape={shape()} color={color()} size={120} />
          <TextField
            value={name()}
            onChange={(v) => name.set(v)}
            onSubmit={submit}
            placeholder="给你的 Bot 起个名字"
            accessibilityLabel="Bot 名字"
            align="center"
            maxLength={24}
            autoFocus
            testID="create-bot-name"
          />

          {/* 形状: a radio grid of avatar previews */}
          <View role="radiogroup" accessibilityLabel="形状" class="w-[300px] flex-row flex-wrap justify-center gap-1.5">
            {avatarShapes.map((s) => {
              const hover = avatarHover();
              return (
                <View {...hover.handlers}>
                  <Pressable
                    role="radio"
                    selected={shape() === s.id}
                    accessibilityLabel={`形状 ${s.label}`}
                    onPress={() => shape.set(s.id)}
                    class="size-[50px] items-center justify-center rounded-full border-[1.5px] border-transparent bg-card hover:bg-secondary selected:border-ring"
                  >
                    <BotAvatar shape={s.id} color={color()} size={40} mood={shape() === s.id ? "awake" : "resting"} seed={s.id} hover={hover} />
                  </Pressable>
                </View>
              );
            })}
          </View>

          {/* 颜色: a radio grid of swatches */}
          <View
            role="radiogroup"
            accessibilityLabel="颜色"
            class="w-[260px] flex-row flex-wrap justify-center"
            style={{ rowGap: 12, columnGap: 14 }}
          >
            {botColors.map((c) => (
              <Pressable
                role="radio"
                selected={color() === c.hex}
                accessibilityLabel={c.label}
                onPress={() => color.set(c.hex)}
                class="size-[26px] rounded-full hover:opacity-90 active:opacity-80"
                style={[
                  { backgroundColor: c.hex },
                  color() === c.hex && { boxShadow: `0 0 0 2px ${token("card")}, 0 0 0 3.5px ${token("ring")}` },
                ]}
              />
            ))}
          </View>
        </View>
        <BotModelSelector
          layout="group"
          testIdPrefix="create-bot"
          modelConfigId={selectedModel()}
          defaultModelConfigId={runtime().defaultModelConfigId}
          modelConfigs={runtime().modelConfigs}
          localAgents={runtime().localAgents ?? []}
          agentConfig={agentConfig()}
          thinkingLevel={thinkingLevel()}
          showDefaultModelTag
          modelAccessibilityLabel="新 Bot 模型配置"
          refreshing={localAgentRefreshing(agentConfig()?.agentId)}
          onAutoRefresh={ensureLocalAgentModelsLoaded}
          onManualRefresh={refreshLocalAgentModels}
          onChange={(patch) => {
            if (patch.modelConfigId !== undefined) modelConfigId.set(patch.modelConfigId);
            if (patch.agentConfig === null) agentConfig.set(undefined);
            else if (patch.agentConfig !== undefined) agentConfig.set(patch.agentConfig);
            if (patch.thinkingLevel === null) thinkingLevel.set(undefined);
            else if (patch.thinkingLevel !== undefined) thinkingLevel.set(patch.thinkingLevel);
          }}
        />
      </ModalBody>
      </Scroll>
      <ModalFooter>
        <Button label="取消" onPress={close} />
        <Button variant="primary" label="创建" disabled={!canCreate()} onPress={submit} testID="create-bot-submit" />
      </ModalFooter>
      </If>
      <If when={open() && tab() === "import"}>
        <ImportBot onClose={close} onImported={id => { close(); openBot(id); }} />
      </If>
      </DirectionalPane>
      </View>
    </Modal>
  );
}
