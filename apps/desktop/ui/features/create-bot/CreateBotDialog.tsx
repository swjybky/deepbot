import { computed, Scroll, signal, View, windowSize, type ViewProps } from "nsh";
import type { BotAgentConfig, ExecutorSettings } from "../../../../../packages/agent/src/protocol";
import { BotAvatar, BotAvatarEditor, BotModelSelector, Button, DirectionalPane, Modal, ModalBody, ModalFooter, ModalHeader, MOTION_MS, SegmentedTabs, TextField, type BotAvatarMode } from "../../components";
import { runtime } from "../../state/runtime";
import { createBot } from "../../state/bots";
import { dismissFeedback } from "../../state/feedback";
import { ensureLocalAgentModelsLoaded, localAgentRefreshing, refreshLocalAgentModels } from "../../state/local-agents";
import { closeModal, modal, openBot } from "../../state/ui";
import { DEFAULT_AVATAR_STYLE, DEFAULT_BLOUB_COLOR, DEFAULT_BLOUB_SHAPE, type AvatarShapeId, type AvatarStyleId } from "../../theme/avatar";
import { ImportBot } from "./ImportBot";

const tabs = [
  { value: "create", label: "创建新 Bot", testID: "create-bot-tab-create" },
  { value: "import", label: "导入 Bot", testID: "create-bot-tab-import" },
] as const;

/** 创建新 Bot: a name, a built-in cute 2D avatar or custom local image, and a theme color. */
export function CreateBotDialog(props: { onLayout?: ViewProps["onLayout"] }) {
  const tab = signal<"create" | "import">("create");
  const open = computed(() => modal() === "createBot");
  const name = signal("");
  const modelConfigId = signal("");
  const agentConfig = signal<BotAgentConfig | undefined>(undefined);
  const thinkingLevel = signal<ExecutorSettings["thinkingLevel"] | undefined>(undefined);
  const selectedModel = () => modelConfigId() || runtime().defaultModelConfigId;
  const avatarMode = signal<BotAvatarMode>("builtin");
  const shape = signal<AvatarShapeId>(DEFAULT_BLOUB_SHAPE);
  const avatarStyle = signal<AvatarStyleId>(DEFAULT_AVATAR_STYLE);
  const avatarImage = signal<string | undefined>(undefined);
  const color = signal<string>(DEFAULT_BLOUB_COLOR);
  const activeImage = () => (avatarMode() === "image" ? avatarImage() : undefined);
  const canCreate = () => name().trim().length > 0 && (Boolean(agentConfig()) || runtime().modelConfigs.some(c => c.id === selectedModel()));

  const close = () => {
    closeModal();
    tab.set("create");
    name.set("");
    modelConfigId.set("");
    agentConfig.set(undefined);
    thinkingLevel.set(undefined);
    avatarMode.set("builtin");
    shape.set(DEFAULT_BLOUB_SHAPE);
    avatarStyle.set(DEFAULT_AVATAR_STYLE);
    avatarImage.set(undefined);
    color.set(DEFAULT_BLOUB_COLOR);
  };
  const submit = () => {
    if (!canCreate()) return;
    const customImage = activeImage();
    createBot({
      name: name().trim(),
      shape: shape(),
      color: color(),
      avatarStyle: avatarStyle(),
      ...(customImage ? { avatarImage: customImage } : {}),
      modelConfigId: selectedModel(),
      ...(agentConfig() ? { agentConfig: agentConfig()! } : {}),
      ...(thinkingLevel() !== undefined ? { thinkingLevel: thinkingLevel()! } : {}),
    });
    close();
  };

  return (
    <Modal open={open()} onClose={close} width={440} height={Math.min(696, windowSize().height - 28)} feedbackWithinCard testID="create-bot">
      <View class="min-h-0 flex-1" onLayout={props.onLayout}>
      <ModalHeader tabs={<SegmentedTabs items={tabs} value={tab()} align="start" onChange={value => {
        dismissFeedback("import-bot");
        tab.set(value);
      }} />} onClose={close} />
      <DirectionalPane keyValue={tab()} direction={tab() === "import" ? 1 : -1} distance={18} duration={MOTION_MS.desktop.tab} class="min-h-0 flex-1">
      <If when={open() && tab() === "create"}>
      <Scroll class="min-h-0 flex-1">
      <ModalBody>
        <View class="items-center gap-3.5">
          <BotAvatar
            shape={shape()}
            color={color()}
            style={avatarStyle()}
            image={activeImage()}
            size={96}
          />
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

          <BotAvatarEditor
            layout="dialog"
            testIdPrefix="create-bot"
            mode={avatarMode()}
            onModeChange={(next) => avatarMode.set(next)}
            shape={shape()}
            onShapeChange={(next) => {
              shape.set(next);
              avatarMode.set("builtin");
            }}
            style={avatarStyle()}
            onStyleChange={(next) => {
              avatarStyle.set(next);
              avatarMode.set("builtin");
            }}
            color={color()}
            onColorChange={(next) => color.set(next)}
            image={avatarImage()}
            onImageSelect={(dataUri) => {
              avatarImage.set(dataUri);
              avatarMode.set("image");
            }}
            onResetBuiltin={() => {
              avatarImage.set(undefined);
              avatarMode.set("builtin");
            }}
          />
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
